/**
 * MCP pipeline run session — checkpoint/resume, workspace, hooks, execution loop.
 * Keeps `src/tools/run-pipeline.ts` thin (tool registration + global timeout only).
 */

import { randomUUID } from "node:crypto";
import { loadConfig, calculateConfigHash } from "../core/config.js";
import { forkPipelineForRun, resolveReviewStepName } from "./runtime-pipeline.js";
import { createControlPlane } from "./control-plane.js";
import { createPipelineCostTracker, runPipelineExecution, type PipelineExecutionResult } from "./pipeline-execution.js";
import { createExecutionGovernance } from "./execution-governance.js";
import { syncRunStoreFromPipeline, realignRunStoreStatusFromCheckpoint, pauseRunForApproval } from "./run-control.js";
import type { MutablePipelineRunState } from "./pipeline-runner.js";
import {
  saveCheckpoint,
  buildResumeMetadata,
  type PipelineStatus,
  type ScopePreflightReport,
  type StepResult,
} from "../core/state.js";
import type { PipelineResult, PipelineParams } from "../core/pipeline-run-types.js";
import { pipelineUsesGlobalSessionWorkspace } from "../runtime/pipeline-workdir.js";
import { persistRunningPipelineTrace, recordTrace } from "../observability/trace.js";
import { PipelineHooks } from "../pipeline/pipeline-hooks.js";
import { composeEffectivePipelineContext } from "../pipeline/pipeline-context.js";
import { buildPipelineCheckpointState } from "./pipeline-mcp-checkpoint.js";
import { loadPipelineResumeState } from "./pipeline-mcp-resume.js";
import { finalizePipelineRunResult } from "./pipeline-mcp-finalize.js";
import {
  applyApprovedPipelineWorkspace,
  cleanupPipelineWorkspaceInFinally,
  openPipelineSessionWorkspace,
  recordWorkspaceApplyFailure,
  releasePausedPipelineWorkspace,
} from "./pipeline-mcp-workspace.js";
import type { SessionWorkspace } from "../runtime/workspace.js";
import { PatternCache } from "./pattern-cache.js";
import { getPipelineMemory } from "../memory/pipeline-memory.js";
import type { HistoricalPattern } from "../core/pipeline-run-types.js";
import { buildPipelineObservation } from "./observation.js";
import { ensureCompletionContract } from "./completion-contract.js";
import { appendHarnessLog } from "./harness-disk-state.js";
import { runScopePreflight } from "./scope-preflight.js";
import { logger } from "../core/logger.js";
import { agentId } from "./multi-agent-types.js";
import { isAcceptanceParkedOutcome } from "../verification/acceptance.js";
import { buildCriteriaSnapshot } from "../verification/criteria-snapshot.js";
import { buildHarnessSnapshot, harnessVersionFor } from "../verification/harness-snapshot.js";
import { loadCandidateContrast } from "../verification/candidate-contrast.js";
import {
  buildEvidenceBundle,
  evidenceBundleHash,
  writeEvidenceBundle,
  writeEvidencePatch,
  type EvidenceBundleChange,
} from "../verification/evidence-bundle.js";
import { getEvidenceBundlePath } from "../core/paths.js";
import {
  buildVerificationStamp,
  evaluateCommitGate,
  writeCommitGateMirror,
  writeVerificationStamp,
  type VerificationStamp,
} from "../verification/stamp.js";
import { buildRollbackRecord } from "../verification/rollback.js";

export type PipelineRunParams = PipelineParams & { signal?: AbortSignal };

/**
 * R1: capture the change snapshot (files + recorded patch) before the session worktree is
 * destroyed. The patch lands at `~/.runoff/evidence/<runId>.patch` so later bundle/rollback
 * readers never depend on the worktree.
 */
async function captureEvidenceChange(
  runId: string,
  workspace: SessionWorkspace | null,
  stepResults: Record<string, StepResult>,
): Promise<EvidenceBundleChange> {
  if (workspace) {
    try {
      const patch = await workspace.collectPatch();
      const written = writeEvidencePatch(runId, patch.patch);
      return {
        baseRef: workspace.baseRef,
        repoRoot: workspace.repoRoot,
        filesModified: [...patch.filesModified].sort(),
        diffStat: patch.diffStat,
        patchRef: written.path,
        patchSha256: written.sha256,
      };
    } catch (err: unknown) {
      logger.warn(
        "verification",
        `evidence patch capture failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const files = new Set<string>();
  for (const stepResult of Object.values(stepResults)) {
    for (const file of stepResult.filesModified ?? []) files.add(file);
  }
  return { filesModified: [...files].sort() };
}

export async function executePipelineRun(args: PipelineRunParams): Promise<PipelineResult> {
  const baseConfig = loadConfig();
  const currentConfigHash = calculateConfigHash(baseConfig);
  const runtimeConfig = forkPipelineForRun(baseConfig);

  const {
    prompt,
    language,
    context,
    workDir,
    acceptanceCriteria,
    verifyResults,
    scopePreflight: scopePreflightOverrides,
    sessionId: originalSessionId,
    maxRounds: requestedMaxRounds,
    setPipelineTraceId,
    signal,
    approvalDecision,
    approvalReason,
    overrideCommitGate,
  } = args;

  const sessionId = originalSessionId ?? (randomUUID() as string);
  let traceId = randomUUID() as string;
  const startTime = Date.now();

  const maxRounds = requestedMaxRounds ?? runtimeConfig.retry?.maxRounds ?? 1;
  const reviewStepName = resolveReviewStepName(runtimeConfig);

  const costTracker = createPipelineCostTracker(runtimeConfig);
  const controlPlane = createControlPlane(runtimeConfig);

  const resumeRequest = {
    mode: "pipeline" as const,
    prompt,
    language,
    context,
    workDir,
    acceptanceCriteria,
    verifyResults,
    configHash: currentConfigHash,
  };
  const resumeMetadata = buildResumeMetadata(resumeRequest);

  const resumeState = await loadPipelineResumeState({
    originalSessionId,
    initialTraceId: traceId,
    approvalDecision,
    approvalReason,
    resumeRequest,
    controlPlane,
    runtimeConfig,
    startTime,
  });
  if (resumeState.earlyResult) {
    return resumeState.earlyResult;
  }

  traceId = resumeState.traceId;
  let stepResults = resumeState.stepResults;
  let candidate = resumeState.candidate;
  let lastReviewFeedback = resumeState.lastReviewFeedback;
  let approved = resumeState.approved;
  let startRound = resumeState.startRound;
  let stepTraces = resumeState.stepTraces;
  let globalKnowledge = resumeState.globalKnowledge;
  let pendingCandidateTraceId = resumeState.pendingCandidateTraceId;
  let candidateSnapshots = resumeState.candidateSnapshots;
  const skipPlanApproval = resumeState.skipPlanApproval;
  const resumedState = resumeState.resumedState;
  if (resumedState) {
    // Checkpoint is authoritative for pipeline status: realign a stale RunStore
    // projection (operator-repaired checkpoint, workspace apply failure) before
    // the resume transition is validated.
    realignRunStoreStatusFromCheckpoint(controlPlane.runStore, {
      runId: traceId,
      checkpointStatus: resumedState.status,
    });
  }
  let scopePreflight: ScopePreflightReport | undefined = resumedState?.scopePreflight;

  if (setPipelineTraceId) setPipelineTraceId(traceId);

  const completionContract =
    resumedState?.completionContract ??
    (await ensureCompletionContract({ sessionId, spec: prompt, acceptanceCriteria }));
  if (!resumedState?.completionContract) {
    await appendHarnessLog(
      sessionId,
      "contract",
      "seeded",
      `${completionContract.assertionCount} assertion(s) from spec and acceptanceCriteria`,
    );
  }

  scopePreflight = runScopePreflight({
    config: runtimeConfig,
    prompt,
    context,
    workDir,
    acceptanceCriteria,
    verifyResults,
    configHash: currentConfigHash,
    overrides: scopePreflightOverrides,
  });

  if (scopePreflight.decision === "needs_clarification") {
    const clarificationResult: PipelineResult = {
      status: "needs_clarification",
      rounds: 0,
      totalDurationMs: Date.now() - startTime,
      totalCostUSD: 0,
      checkpointFile: sessionId,
      traceId,
      stepResults,
      usage: { promptTokens: 0, completionTokens: 0 },
      costBreakdown: {},
      scopePreflight,
      warnings: scopePreflight.warnings,
    };
    clarificationResult.observation = buildPipelineObservation({
      status: clarificationResult.status,
      traceId: clarificationResult.traceId,
      checkpointFile: clarificationResult.checkpointFile,
      stepResults: clarificationResult.stepResults,
      rounds: clarificationResult.rounds,
      totalDurationMs: clarificationResult.totalDurationMs,
      scopePreflight,
      completionContract,
    });
    const clarificationState = buildPipelineCheckpointState({
      sessionId,
      prompt,
      currentRound: startRound,
      maxRounds,
      status: "needs_clarification",
      resumeMetadata,
      traceId,
      candidate,
      lastReviewFeedback,
      approved,
      stepResults,
      stepTraces,
      globalKnowledge,
      runtimePipeline: runtimeConfig.pipeline,
      pendingCandidateTraceId,
      candidateSnapshots,
      scopePreflight,
      completionContract,
    });
    await saveCheckpoint(sessionId, clarificationState);
    syncRunStoreFromPipeline(controlPlane.runStore, {
      runId: traceId,
      sessionId,
      round: startRound,
      pipelineStatus: "needs_clarification",
      resumeToken: sessionId,
    });
    recordTrace({
      id: traceId,
      sessionId,
      prompt,
      promptLength: prompt.length,
      mode: "pipeline",
      steps: stepTraces,
      totalRounds: 0,
      finalStatus: "needs_clarification",
      totalDurationMs: clarificationResult.totalDurationMs,
      timestamp: new Date().toISOString(),
      hasVerifyResults: !!verifyResults,
      lifecycle: "final",
      observation: clarificationResult.observation,
      scopePreflight,
    });
    return clarificationResult;
  }

  const governance = createExecutionGovernance(runtimeConfig, {
    runStore: controlPlane.runStore,
    runId: traceId,
    eventLog: controlPlane.eventLog,
  });
  const hooks = new PipelineHooks(runtimeConfig, traceId, sessionId, controlPlane.eventLog);
  const { patternContext } = await hooks.onPipelineStart({
    prompt,
    config: runtimeConfig,
    traceId,
    sessionId,
  });
  const effectiveContext = composeEffectivePipelineContext(context, patternContext);

  syncRunStoreFromPipeline(controlPlane.runStore, {
    runId: traceId,
    sessionId,
    round: startRound,
    pipelineStatus: "running",
    resumeToken: sessionId,
  });

  let workspace: SessionWorkspace | null = null;
  let effectiveWorkDir = workDir;
  let lastFinalStatus: PipelineStatus = "running";
  const shouldUseGlobalSessionWorkspace = !!workDir && pipelineUsesGlobalSessionWorkspace(runtimeConfig);

  const runState: MutablePipelineRunState = {
    stepResults,
    stepTraces,
    globalKnowledge,
    candidate,
    approved,
    lastReviewFeedback,
    pendingCandidateTraceId,
    candidateSnapshots,
    ...(resumeState.verificationFeedback
      ? { verificationFeedback: resumeState.verificationFeedback }
      : {}),
    resumeReusePlan: resumedState?.resumeReusePlan,
    completionContract,
    ...(resumedState?.criteriaSnapshot ? { criteriaSnapshot: resumedState.criteriaSnapshot } : {}),
    ...(resumedState?.acceptance ? { acceptance: resumedState.acceptance } : {}),
    ...(resumedState?.verifierResults ? { verifierResults: resumedState.verifierResults } : {}),
    ...(resumedState?.commitGate ? { commitGate: resumedState.commitGate } : {}),
  };

  const checkpointSnapshot = (currentRound: number, status: PipelineStatus = "running") =>
    buildPipelineCheckpointState({
      sessionId,
      prompt,
      currentRound,
      maxRounds,
      status,
      resumeMetadata,
      traceId,
      candidate: runState.candidate,
      lastReviewFeedback: runState.lastReviewFeedback,
      approved: runState.approved,
      stepResults: runState.stepResults,
      stepTraces: runState.stepTraces,
      globalKnowledge: runState.globalKnowledge,
      runtimePipeline: runtimeConfig.pipeline,
      pendingCandidateTraceId: runState.pendingCandidateTraceId,
      candidateSnapshots: runState.candidateSnapshots,
      workspace,
      scopePreflight,
      resumeReusePlan: runState.resumeReusePlan,
      completionContract: runState.completionContract ?? completionContract,
      criteriaSnapshot: runState.criteriaSnapshot,
      acceptance: runState.acceptance,
      verifierResults: runState.verifierResults,
      verificationFeedback: runState.verificationFeedback,
      commitGate: runState.commitGate,
      rollback: runState.rollback,
    });

  try {
    const opened = await openPipelineSessionWorkspace({
      shouldUseGlobalSessionWorkspace,
      workDir,
      resumedState,
      traceId,
    });
    workspace = opened.workspace;
    effectiveWorkDir = opened.effectiveWorkDir ?? workDir;

    // R2: an operator decision on a parked acceptance finalizes the run directly — the verifier
    // and the DAG loop are not re-run.
    const resumedAcceptance = resumedState?.acceptance?.humanDecision
      ? resumedState.acceptance
      : undefined;
    // R3: resuming a commit-gate-blocked run re-evaluates the gate without re-running the loop.
    const gateReentry =
      !resumedAcceptance && (resumedState?.commitGate?.blockedCount ?? 0) > 0;
    const loopResult: PipelineExecutionResult = resumedAcceptance
      ? {
          finalStatus: resumedAcceptance.outcome === "accept" ? "approved" : "failed",
          completedRounds: resumedState?.round ?? startRound,
          endRound: resumedState?.round ?? startRound,
          acceptance: resumedAcceptance,
          verifierResults: resumedState?.verifierResults,
        }
      : gateReentry
        ? {
            finalStatus: "approved",
            completedRounds: resumedState?.round ?? startRound,
            endRound: resumedState?.round ?? startRound,
            acceptance: resumedState?.acceptance,
            verifierResults: resumedState?.verifierResults,
          }
        : await runPipelineExecution({
      runtimeConfig,
      costTracker,
      governance,
      runStore: controlPlane.runStore,
      eventLog: controlPlane.eventLog,
      messageBus: controlPlane.messageBus,
      skipPlanApproval,
      state: runState,
      pipelineSessionId: sessionId,
      startRound,
      maxRounds,
      reviewStepName,
      traceId,
      prompt,
      language,
      context: effectiveContext,
      workDir,
      effectiveWorkDir,
      workspace: workspace ?? undefined,
      acceptanceCriteria,
      verifyResults,
      completionContract,
      signal,
      onStepComplete: (ctx) => hooks.onStepComplete(ctx),
      // Step-level checkpoint: a crash mid-round keeps the steps already finished.
      onStepOutcome: async ({ round: stepRound }) => {
        await saveCheckpoint(sessionId, checkpointSnapshot(stepRound));
      },
      onRoundComplete: async (currentRound) => {
        syncRunStoreFromPipeline(controlPlane.runStore, {
          runId: traceId,
          sessionId,
          round: currentRound,
          pipelineStatus: "running",
          resumeToken: sessionId,
          resumeReusePlan: runState.resumeReusePlan,
        });
        await saveCheckpoint(sessionId, checkpointSnapshot(currentRound));
        const snap = costTracker.getSummary();
        persistRunningPipelineTrace({
          id: traceId,
          sessionId,
          prompt,
          promptLength: prompt.length,
          mode: "pipeline",
          steps: [...runState.stepTraces],
          totalRounds: currentRound,
          finalStatus: "running",
          totalDurationMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          hasVerifyResults: !!verifyResults,
          totalUsage: { promptTokens: snap.totalTokens, completionTokens: 0 },
          resumeReusePlan: runState.resumeReusePlan,
        });
      },
    });

    let finalStatus = loopResult.finalStatus;
    lastFinalStatus = finalStatus;
    const completedRounds = loopResult.completedRounds;
    const endRound = loopResult.endRound;

    if (finalStatus === "awaiting_plan_approval" && loopResult.pendingExecutionPlan) {
      await saveCheckpoint(sessionId, {
        ...checkpointSnapshot(startRound, "awaiting_plan_approval"),
        pendingExecutionPlan: loopResult.pendingExecutionPlan,
      });
      syncRunStoreFromPipeline(controlPlane.runStore, {
        runId: traceId,
        sessionId,
        round: startRound,
        pipelineStatus: "awaiting_plan_approval",
        resumeToken: sessionId,
        resumeReusePlan: runState.resumeReusePlan,
      });
      const pausedResult: PipelineResult = {
        status: "awaiting_plan_approval",
        rounds: 0,
        totalDurationMs: Date.now() - startTime,
        totalCostUSD: costTracker.getSummary().totalCostUSD,
        checkpointFile: sessionId,
        traceId,
        stepResults: runState.stepResults,
        usage: { promptTokens: 0, completionTokens: 0 },
        costBreakdown: {},
        resumeReusePlan: runState.resumeReusePlan,
      };
      pausedResult.observation = buildPipelineObservation({
        status: pausedResult.status,
        traceId: pausedResult.traceId,
        checkpointFile: pausedResult.checkpointFile,
          stepResults: pausedResult.stepResults,
          rounds: pausedResult.rounds,
          totalDurationMs: pausedResult.totalDurationMs,
          scopePreflight,
      resumeReusePlan: runState.resumeReusePlan,
      completionContract: runState.completionContract ?? completionContract,
      verificationFeedback: runState.verificationFeedback,
    });
      return pausedResult;
    }

    // R3: commit gate — evaluated from the acceptance decision before any RunStore sync / apply.
    const commitGateMode = runtimeConfig.runtime?.commitGate ?? "off";
    let verificationStamp: VerificationStamp | undefined;
    let gateBlocked = false;
    let gateBlockedReason: string | undefined;
    if (commitGateMode !== "off" || runState.acceptance !== undefined) {
      verificationStamp = buildVerificationStamp({ runId: traceId, acceptance: runState.acceptance });
      const gate = evaluateCommitGate({
        mode: commitGateMode,
        finalStatus,
        stampState: verificationStamp.state,
        commitGate: runState.commitGate,
        overrideReason: overrideCommitGate,
      });
      finalStatus = gate.finalStatus;
      lastFinalStatus = finalStatus;
      if (gate.commitGate) runState.commitGate = gate.commitGate;
      gateBlocked = gate.blocked;
      gateBlockedReason = gate.reason;
    }

    syncRunStoreFromPipeline(controlPlane.runStore, {
      runId: traceId,
      sessionId,
      round: Math.min(loopResult.endRound, maxRounds),
      pipelineStatus: finalStatus,
      resumeToken: sessionId,
      resumeReusePlan: runState.resumeReusePlan,
    });

    // R2: acceptance-parked runs need an explicit RunStore awaiting_approval + pendingApproval;
    // syncRunStoreFromPipeline maps awaiting_approval to RunStore "paused".
    if (
      finalStatus === "awaiting_approval" &&
      runState.acceptance &&
      isAcceptanceParkedOutcome(runState.acceptance.outcome)
    ) {
      const parkedRun = controlPlane.runStore.load(traceId);
      if (parkedRun) {
        pauseRunForApproval(controlPlane.runStore, parkedRun, {
          agentId: agentId("acceptance"),
          action: "acceptance",
          description: `Acceptance requires operator decision: ${
            runState.acceptance.reasons.join("; ") || runState.acceptance.outcome
          }`,
          requestedAt: Date.now(),
          phase: "action",
        });
      }
    }

    // R3: a commit-gate-blocked run parks the same way, with its own pendingApproval action.
    if (gateBlocked) {
      const parkedRun = controlPlane.runStore.load(traceId);
      if (parkedRun) {
        pauseRunForApproval(controlPlane.runStore, parkedRun, {
          agentId: agentId("commit-gate"),
          action: "commit-gate",
          description: gateBlockedReason ?? "Commit gate blocked the run pending verification",
          requestedAt: Date.now(),
          phase: "action",
        });
      }
    }

    stepResults = runState.stepResults;
    stepTraces = runState.stepTraces;
    globalKnowledge = runState.globalKnowledge;
    candidate = runState.candidate;
    approved = runState.approved;
    lastReviewFeedback = runState.lastReviewFeedback;
    pendingCandidateTraceId = runState.pendingCandidateTraceId;
    candidateSnapshots = runState.candidateSnapshots;

    // R1: capture the change snapshot (files + recorded patch) before the worktree is destroyed.
    const evidenceChange = await captureEvidenceChange(traceId, workspace, runState.stepResults);
    const preApplyStatus = finalStatus;

    if (workspace) {
      const applyResult = await applyApprovedPipelineWorkspace({
        workspace,
        finalStatus,
        runState,
      });
      finalStatus = applyResult.finalStatus;
      lastFinalStatus = finalStatus;
      workspace = applyResult.workspace;

      if ("errorMessage" in applyResult) {
        await saveCheckpoint(sessionId, checkpointSnapshot(Math.min(endRound, maxRounds), finalStatus));
        await recordWorkspaceApplyFailure({
          traceId,
          sessionId,
          prompt,
          verifyResults,
          stepTraces,
          completedRounds,
          startTime,
          costTracker,
          runtimeConfig,
          globalKnowledge,
          eventLog: controlPlane.eventLog,
          controlPlaneMode: controlPlane.mode,
          hooks,
        });
        throw new Error(`Failed to apply approved workspace to source repo: ${applyResult.errorMessage}`);
      }

      if (workspace) {
        await releasePausedPipelineWorkspace(workspace, signal);
      }
    }

    // R4: rollback record — `applied` when an approved run applied its patch to the source repo.
    const appliedToRepo =
      preApplyStatus === "approved" &&
      finalStatus === "approved" &&
      evidenceChange.patchRef !== undefined;
    runState.rollback = buildRollbackRecord({
      runId: traceId,
      status: appliedToRepo ? "applied" : "not_applied",
      ...(evidenceChange.baseRef ? { baseRef: evidenceChange.baseRef } : {}),
      ...(appliedToRepo && evidenceChange.patchRef ? { appliedPatchRef: evidenceChange.patchRef } : {}),
      reason: appliedToRepo
        ? "workspace applied to source repo"
        : `run ended ${finalStatus}; no workspace change applied`,
    });

    const finalResult = await finalizePipelineRunResult({
      traceId,
      sessionId,
      prompt,
      verifyResults,
      stepTraces,
      completedRounds,
      finalStatus,
      startTime,
      costTracker,
      stepResults,
      globalKnowledge,
      scopePreflight,
      resumeReusePlan: runState.resumeReusePlan,
      completionContract: runState.completionContract ?? completionContract,
      runtimeConfig,
      controlPlaneMode: controlPlane.mode,
      eventLog: controlPlane.eventLog,
      hooks,
      verifierResults: runState.verifierResults,
      acceptance: runState.acceptance,
      verificationFeedback: runState.verificationFeedback,
      criteriaSnapshot: runState.criteriaSnapshot,
      verificationStamp,
    });

    // R1: write the evidence bundle for every terminal run (self-contained refs + patch).
    try {
      const summary = costTracker.getSummary();
      const providers = new Set<string>();
      const models = new Set<string>();
      for (const stepResult of Object.values(stepResults)) {
        if (stepResult.provider) providers.add(stepResult.provider);
        if (stepResult.model) models.add(stepResult.model);
      }
      const criteriaSnapshot =
        runState.criteriaSnapshot ??
        buildCriteriaSnapshot({
          contract: runState.completionContract ?? completionContract,
          verifiers: runtimeConfig.completion?.verifiers ?? [],
          rubric: runtimeConfig.completion?.rubric,
          baseDir: effectiveWorkDir ?? workDir,
        });
      const harnessSnapshot = buildHarnessSnapshot({
        config: runtimeConfig,
        configHash: currentConfigHash,
        criteriaSnapshot,
      });
      const candidateContrast = loadCandidateContrast(traceId);
      const bundle = buildEvidenceBundle({
        runId: traceId,
        sessionId,
        traceId,
        criteriaSnapshot,
        change: evidenceChange,
        stepResults,
        checks: runState.verifierResults ?? [],
        acceptance: runState.acceptance,
        ...(candidateContrast ? { candidateContrast } : {}),
        budgets: {
          rounds: completedRounds,
          tokens: summary.totalTokens,
          costUSD: summary.totalCostUSD,
        },
        provenance: {
          configHash: currentConfigHash,
          providers: [...providers].sort(),
          models: [...models].sort(),
          ...(harnessSnapshot
            ? { harnessSnapshot, harnessVersion: harnessVersionFor(harnessSnapshot) }
            : {}),
        },
        verificationStamp,
        rollback: runState.rollback,
      });
      writeEvidenceBundle(bundle);
      runState.criteriaSnapshot = runState.criteriaSnapshot ?? criteriaSnapshot;
      if (verificationStamp) {
        writeVerificationStamp({
          ...verificationStamp,
          evidenceBundleRef: {
            path: getEvidenceBundlePath(traceId),
            hash: evidenceBundleHash(bundle),
          },
        });
        writeCommitGateMirror(traceId, runState.commitGate);
      }
    } catch (err: unknown) {
      logger.warn(
        "verification",
        `evidence bundle write failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    await saveCheckpoint(sessionId, checkpointSnapshot(Math.min(endRound, maxRounds), finalStatus));

    // P0: surface evidence-grounded historical patterns at judge-pause time
    if (finalStatus === "awaiting_judge") {
      try {
        const memory = getPipelineMemory();
        const cache = new PatternCache(memory);
        const entries = await cache.matchPatternEntriesAsync(prompt, 5);
        if (entries.length > 0) {
          const patterns: HistoricalPattern[] = entries
            .flatMap((e) => {
              const meta = e.metadata as Record<string, unknown> | undefined;
              const evidenceTraceId = typeof meta?.evidenceTraceId === "string" ? meta.evidenceTraceId : "";
              if (!evidenceTraceId) return [];
              const hp: HistoricalPattern = {
                summary: e.content.slice(0, 200),
                evidenceTraceId,
              };
              if (typeof meta?.winnerProvider === "string") {
                hp.winnerProvider = meta.winnerProvider;
              }
              return [hp];
            });
          if (patterns.length > 0) {
            finalResult.historicalPatterns = patterns;
            finalResult.observation = buildPipelineObservation({
              status: finalResult.status,
              traceId: finalResult.traceId,
              checkpointFile: finalResult.checkpointFile,
              stepResults: finalResult.stepResults,
              rounds: finalResult.rounds,
              totalDurationMs: finalResult.totalDurationMs,
              error: finalResult.error,
              scopePreflight,
              resumeReusePlan: finalResult.resumeReusePlan,
              completionContract,
              verificationFeedback: runState.verificationFeedback,
            });
          }
        }
      } catch {
        // Non-fatal — never delay or block judge response
      }
    }

    return finalResult;
  } finally {
    await cleanupPipelineWorkspaceInFinally({
      workspace,
      signal,
      lastFinalStatus,
      runState,
      stepResults,
    });
  }
}
