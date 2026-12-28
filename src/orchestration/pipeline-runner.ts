import type { PipelineConfig } from "../core/config.js";
import {
  getDagStages,
  clearDagStagesCache,
  resolveCandidateBudgetUSD,
  resolveCandidateEarlyTermination,
  resolveCandidateFinalize,
  resolveCandidateSelection,
} from "../core/config.js";
import {
  type ResumeReusePlanReport,
  type StepResult,
  type PipelineStatus,
} from "../core/state.js";
import type { StepTrace } from "../observability/trace.js";
import { recordPipelineStepCost, type PipelineCostAccumulator } from "../routing/pricing.js";
import { ensureWorkDirForStep } from "../runtime/pipeline-workdir.js";
import { logger } from "../core/logger.js";
import { hasStepScopedVerifiers, runConfiguredVerifiers } from "../verification/run-verifiers.js";
import {
  collectVerificationFeedback,
  formatVerificationFeedback,
  selectVerificationFeedbackForStep,
} from "../verification/feedback.js";
import { sampleBanditWinner } from "../verification/candidate-selection.js";
import { loadPickHistory } from "../runtime/pick-history.js";
import { applyRaceSession, abortRaceSession } from "../runtime/candidate-finalize.js";
import type { SchedulerContext, StepOutcome } from "./step-execution.js";
import type { ExecutionGovernance } from "./execution-governance.js";
import {
  PipelineAwaitingApprovalError,
  PolicyDenialError,
  roleForStep,
  schedulerContextToAgentTask,
} from "./execution-governance.js";
import { TripwireError } from "./guardrails.js";
import { agentId } from "./multi-agent-types.js";
import type { AgentResult } from "./agent.js";
import {
  createParallelBranches,
  mergeParallelStageBranchesAsync,
  recordOutcomeOnBranch,
  resolveStageMergeMode,
} from "./context-integration.js";
import { WorkspaceOwnershipRegistry } from "./ownership.js";
import type { AgentRegistry } from "./registry.js";
import type { AgentToolRegistry } from "./agent-tools.js";
import { executeWorkflowParallelStage, useWorkflowAgents } from "./workflow-bridge.js";
import { classifyStepFailure, type FailureReason } from "../routing/retry-strategy.js";
import type { ExecutionPlan, OrchestrationContext, Orchestrator, RecoveryAction } from "./orchestrator.js";
import type { ReflectTrigger } from "./reflect-planner.js";
import {
  mergeRoundControl,
  resolveFailedStepRecovery,
  type RoundControl,
} from "./round-control.js";
import {
  appendNodeToAgentGraph,
  agentGraphToStages,
  syncExecutionPlanFromAgentGraph,
  type AgentGraph,
} from "./agent-graph.js";
import {
  appendStepToExecutionPlan,
  executionPlanToStages,
} from "./plan-scheduler.js";
import { resolveStepRunner, type StepRunner } from "./step-runner.js";
import { PipelineRunStateStore, type MutablePipelineRunState } from "./run-state-store.js";
import { emitStepHandoff } from "./agent-lifecycle.js";
import { InMemoryMessageBus, type MessageBus } from "./bus.js";
import { EventDrivenStepDispatcher } from "./event-driven-dispatch.js";
import { OrchestrationEventEmitter } from "./events.js";
import type { EventLog } from "./event-log.js";
import { applyReflectReplan, shouldReflectOnTrigger } from "./reflect.js";
import { buildStepObservation } from "./observation.js";
import { evaluateLoopControl } from "./loop-control.js";
import { updateHarnessStateAfterStep } from "./contract-negotiation.js";
import { assignArtifactIds } from "./artifacts.js";
import {
  buildStepResumeMetadata,
  hashStepInput,
  resolveWorkspaceAttachment,
} from "./step-resume-metadata.js";

export type { MutablePipelineRunState } from "./run-state-store.js";

export type PipelineDAGLoopOptions = {
  runtimeConfig: PipelineConfig;
  /** B8: orchestration-layer step execution (required unless `agentRegistry` is set). */
  stepRunner?: StepRunner;
  costTracker: PipelineCostAccumulator;
  state: MutablePipelineRunState;
  pipelineSessionId: string;
  startRound: number;
  maxRounds: number;
  /** Defaults to "review" when omitted. */
  reviewStepName?: string;
  traceId: string;
  prompt: string;
  language?: string;
  context?: string;
  workDir?: string;
  effectiveWorkDir?: string;
  acceptanceCriteria?: string[];
  verifyResults?: string;
  completionContract?: import("../core/state.js").CompletionContract;
  signal?: AbortSignal;
  onRoundComplete: (round: number) => Promise<void>;
  /** Called after each step completes (for cost tracking, event logging). */
  onStepComplete?: (ctx: {
    stepTrace: StepTrace;
    stepName: string;
    provider: string;
    model: string;
    usage: { promptTokens: number; completionTokens: number };
    /** Resolved step status for this outcome (success | failed | skipped). */
    status?: StepResult["status"];
  }) => void;
  /** Called after each step result is written to state (step-level durability / checkpoint hook). */
  onStepOutcome?: (ctx: { stepName: string; round: number; stepResult: StepResult }) => void | Promise<void>;
  governance?: ExecutionGovernance;
  agentRegistry?: AgentRegistry;
  agentTools?: AgentToolRegistry;
  /** Backlog B3: orchestrator-owned execution plan (replaces getDagStages for wave order). */
  executionPlan?: ExecutionPlan;
  /** B7: runtime agent topology; when set, wave order follows `agentGraph.waves`. */
  agentGraph?: AgentGraph;
  orchestrator?: Orchestrator;
  orchestrationContext?: OrchestrationContext;
  /** Optional event log for plan_revision events after reflect. */
  eventLog?: EventLog;
  /** MessageBus used when `orchestration.dispatch: "event-driven"` (defaults to in-memory). */
  messageBus?: MessageBus;
};

import {
  applyResumeStepReusePlan,
  failedStepOutcome,
  isStepCompletedForRound,
  latestCandidateFromCompletedSteps,
  outcomeToAgentResult,
  resolvePipelineStages,
} from "./pipeline-runner-helpers.js";

/** Attempt reflect-driven replan after a round. Returns true if the plan was updated. */
async function tryReflectReplan(opts: {
  runtimeConfig: PipelineConfig;
  orchestrator: Orchestrator;
  orchestrationContext: OrchestrationContext;
  executionPlan: ExecutionPlan;
  agentGraph: AgentGraph;
  state: MutablePipelineRunState;
  round: number;
  trigger: ReflectTrigger;
  failedStepName?: string;
  eventLog?: EventLog;
  traceId: string;
}): Promise<boolean> {
  const { runtimeConfig, orchestrator, orchestrationContext, executionPlan, agentGraph, state, round, trigger, failedStepName, eventLog, traceId } = opts;
  if (!shouldReflectOnTrigger(runtimeConfig, trigger)) return false;

  orchestrationContext.round = round + 1;
  orchestrationContext.sharedKnowledge = state.globalKnowledge;
  const failedStep = trigger === "step_failure"
    ? (failedStepName
      ?? Object.entries(state.stepResults).find(([, sr]) => sr.status === "failed")?.[0])
    : failedStepName;
  try {
    const replanned = await applyReflectReplan({
      config: runtimeConfig,
      orchestrator,
      context: orchestrationContext,
      executionPlan,
      agentGraph,
      trigger,
      details: {
        focusStep: failedStep,
        errorMessage: state.lastRetryFailure?.error,
        reviewFeedback: state.lastReviewFeedback,
      },
      eventLog,
      traceId,
    });
    if (replanned) {
      logger.info("orchestrator", `Reflect re-plan applied (${trigger})`);
      return true;
    }
  } catch {
    // non-critical
  }
  return false;
}

/**
 * Round-based DAG execution: parallel stages within each wave, dynamic step injection, review gating.
 * When `executionPlan` + `orchestrator` are set, waves follow the plan and callbacks drive next actions (B3).
 */
export async function runPipelineDAGLoop(
  opts: PipelineDAGLoopOptions
): Promise<{
  finalStatus: PipelineStatus;
  completedRounds: number;
  endRound: number;
  resumeReusePlan?: ResumeReusePlanReport;
}> {
  const {
    runtimeConfig,
    costTracker,
    state,
    pipelineSessionId,
    startRound,
    maxRounds,
    reviewStepName: reviewStepNameOpt,
    traceId,
    prompt,
    language,
    context,
    workDir,
    effectiveWorkDir,
    acceptanceCriteria,
    verifyResults,
    signal,
    onRoundComplete,
    onStepComplete,
    governance,
    agentRegistry,
    executionPlan,
    agentGraph,
    orchestrator,
    orchestrationContext,
    eventLog,
  } = opts;

  const stepRunner = resolveStepRunner(opts);
  const store = new PipelineRunStateStore(state);

  const reviewStepName = reviewStepNameOpt ?? "review";
  const workflowMode = useWorkflowAgents(runtimeConfig);
  const initialPipelineSize = Object.keys(runtimeConfig.pipeline).length;
  store.ensureCompletionContract(opts.completionContract);
  // Orchestrator reads the same live knowledge object the store mutates in place.
  if (orchestrationContext) orchestrationContext.sharedKnowledge = state.globalKnowledge;

  // Dispatch mode: `direct` (Promise.all) is the default; `event-driven` routes
  // ready steps through the MessageBus (`task_delegation` → worker → `result_report`).
  const dispatchMode = runtimeConfig.orchestration?.dispatch ?? "direct";
  const eventBus =
    dispatchMode === "event-driven" ? (opts.messageBus ?? new InMemoryMessageBus()) : undefined;
  const taskPromptPreview = prompt.length > 500 ? `${prompt.slice(0, 500)}…` : prompt;
  const eventEmitter = eventLog ? new OrchestrationEventEmitter(eventLog, traceId) : undefined;
  // One dispatcher per run: orchestrator + worker mailbox subscriptions persist
  // across rounds/batches; taskIds (`run:round:step`) make dispatch idempotent.
  const eventDispatcher = eventBus
    ? new EventDrivenStepDispatcher({
        bus: eventBus,
        runId: traceId,
        onEvent: eventEmitter ? (event) => eventEmitter.emitEvent(event) : undefined,
      })
    : undefined;

  let round = startRound;
  let finalStatus: PipelineStatus = "running";
  let pausedForApproval = false;
  let completedRounds = 0;
  let failedStepNameForReplan: string | undefined;
  // Fingerprint of the previous round for loop-control no-progress detection.
  let previousLoopFingerprint: string | undefined;
  const workspaceLeases = new WorkspaceOwnershipRegistry();
  const stageMergeMode = resolveStageMergeMode(runtimeConfig);
  if (startRound > 0) {
    const reusePlan = applyResumeStepReusePlan({
      stepResults: state.stepResults,
      pipeline: runtimeConfig.pipeline,
      round: startRound,
    });
    store.setResumeReusePlan(reusePlan.report);
    if (reusePlan.rerunSteps.length) {
      store.setCandidate(latestCandidateFromCompletedSteps(state.stepResults));
      logger.info(
        "orchestrator",
        `Resume planner marked ${reusePlan.rerunSteps.length} step(s) for rerun: ${reusePlan.rerunSteps
          .map((item) => `${item.stepName} (${item.reason})`)
          .join(", ")}`,
      );
    }
  }

  try {
    for (; round <= maxRounds; round++) {
      let roundControl: RoundControl = { kind: "continue_stages" };
      failedStepNameForReplan = undefined;
      const completedThisRound = new Set<string>();
      store.beginRound();
      orchestrationContext?.results.clear();

      while (true) {
        if (roundControl.kind !== "continue_stages") break;

        const allStages = resolvePipelineStages(runtimeConfig, executionPlan, agentGraph);
        const nextStage = allStages.find((stage) =>
          stage.some((step) => !isStepCompletedForRound(state.stepResults, step, round) && !completedThisRound.has(step))
        );

        if (!nextStage) break;

        const pendingInStage = nextStage.filter(
          (stepName) => !isStepCompletedForRound(state.stepResults, stepName, round) && !completedThisRound.has(stepName)
        );
        if (pendingInStage.length === 0) break;

        const isParallelStage = pendingInStage.length > 1;
        const parallelBranches = isParallelStage
          ? createParallelBranches(state.sharedContext!, pendingInStage)
          : undefined;
        const branchIdByStep = new Map<string, string>();
        if (parallelBranches) {
          for (const [stepName, { branchId }] of parallelBranches) {
            branchIdByStep.set(stepName, branchId);
          }
        }

        let stageOutcomes: StepOutcome[];
        try {
          const runStageSteps = async (): Promise<StepOutcome[]> => {
            if (workflowMode && agentRegistry && isParallelStage) {
              const baseTask = schedulerContextToAgentTask(
                pendingInStage[0]!,
                {
                  prompt,
                  language,
                  context,
                  workDir: effectiveWorkDir,
                  sessionId: traceId,
                  pipelineSessionId,
                  round,
                  globalKnowledge: state.globalKnowledge,
                  candidate: { ...state.candidate },
                  acceptanceCriteria,
                  verifyResults,
                  completionContract: state.completionContract,
                  signal,
                  reviewStepName,
                  lastReviewFeedback: state.lastReviewFeedback,
                },
                reviewStepName,
                runtimeConfig,
              );
              return executeWorkflowParallelStage({
                registry: agentRegistry,
                stepRunner,
                stepNames: pendingInStage,
                reviewStepName,
                baseTask,
                buildContext: (stepName, task) => ({
                  prompt: task.prompt,
                  language: task.language,
                  context: task.context,
                  workDir: task.workDir,
                  sessionId: traceId,
                  pipelineSessionId,
                  round: task.round,
                  globalKnowledge: state.globalKnowledge,
                  candidate: { ...state.candidate },
                  acceptanceCriteria,
                  verifyResults,
                  completionContract: state.completionContract,
                  signal: task.signal,
                  reviewStepName,
                  lastReviewFeedback: task.reviewFeedback ?? state.lastReviewFeedback,
                  lastRetryFailure: state.lastRetryFailure,
                  agentOverride: state.pendingAgentOverrides?.[stepName],
                }),
              });
            }

            if (eventDispatcher) {
              // Event-driven dispatch: publish task_delegation per ready step;
              // worker subscriptions execute steps and reply with result_report.
              const dispatched = await eventDispatcher.dispatchBatch({
                round,
                steps: pendingInStage,
                describeTask: () => ({ prompt: taskPromptPreview }),
                executeStep: executeSingleStep,
              });
              return dispatched.outcomes;
            }

            return Promise.all(pendingInStage.map((stepName) => executeSingleStep(stepName)));
          };

          const executeSingleStep = async (stepName: string): Promise<StepOutcome> => {
              ensureWorkDirForStep(stepName, runtimeConfig, workDir);

              const prior = state.stepResults[stepName];
              const plannerRerunReason =
                prior?.round === round && prior.status === "queued"
                  ? prior.resumeMetadata?.rerunReason ?? prior.reason
                  : undefined;
              const rerunReason =
                prior?.status === "failed"
                  ? `Retrying after failed result from round ${prior.round ?? "unknown"}.`
                  : plannerRerunReason
                    ? plannerRerunReason
                  : prior?.round !== undefined && prior.round < round
                    ? `Executing new round ${round} after prior ${prior.status} result from round ${prior.round}.`
                    : undefined;
              store.beginStep(stepName, round);

              if (effectiveWorkDir) {
                const leaseKey = effectiveWorkDir;
                const holder = stepName;
                const acquired = workspaceLeases.acquire(
                  leaseKey,
                  holder,
                  isParallelStage ? "shared" : "exclusive",
                );
                if (!acquired) {
                  return failedStepOutcome(
                    stepName,
                    round,
                    `Workspace lease denied for ${leaseKey}`,
                  );
                }
              }

              const ctx: SchedulerContext = {
                prompt,
                language,
                context,
                workDir: effectiveWorkDir,
                sessionId: traceId,
                pipelineSessionId,
                round,
                globalKnowledge: state.globalKnowledge,
                candidate: isParallelStage ? { ...state.candidate } : state.candidate,
                acceptanceCriteria,
                verifyResults,
                completionContract: state.completionContract,
                signal,
                reviewStepName,
                lastReviewFeedback: state.lastReviewFeedback,
                verificationFeedback: selectVerificationFeedbackForStep(state.verificationFeedback, {
                  stepName,
                  round,
                }),
                lastRetryFailure: state.lastRetryFailure,
                agentOverride: state.pendingAgentOverrides?.[stepName],
                costTracker,
                raceBudgetUSD: resolveCandidateBudgetUSD(runtimeConfig),
                raceEarlyTermination: resolveCandidateEarlyTermination(runtimeConfig),
                promptVersionStore: runtimeConfig.runtime?.promptVersionStore,
              };

              if (governance) {
                const task = schedulerContextToAgentTask(stepName, ctx, reviewStepName, runtimeConfig);
                const id = ctx.agentOverride ?? agentId(stepName);
                try {
                  await governance.beforeStep({
                    agentId: id,
                    role: roleForStep(stepName, reviewStepName),
                    task,
                    action: "execute_step",
                    targetPath: effectiveWorkDir,
                  });
                } catch (err: unknown) {
                  if (err instanceof PolicyDenialError) {
                    return failedStepOutcome(stepName, round, err.message);
                  }
                  if (err instanceof TripwireError) {
                    return failedStepOutcome(stepName, round, err.message);
                  }
                  throw err;
                }
              }

              const outcome = await stepRunner.executeStep(stepName, ctx);
              outcome.rerunReason = rerunReason;

              if (governance) {
                await governance.afterStep(outcomeToAgentResult(outcome));
              }

              return outcome;
          };

          stageOutcomes = await runStageSteps();
        } catch (err: unknown) {
          if (err instanceof PipelineAwaitingApprovalError) {
            pausedForApproval = true;
            roundControl = { kind: "end_pipeline", status: "awaiting_approval" };
            finalStatus = "awaiting_approval";
            break;
          }
          throw err;
        }

        for (const outcome of stageOutcomes) {
          const {
            stepName,
            response,
            trace,
            verdict,
            candidateSnapshot,
            artifacts,
            awaitingJudge,
            raceSession,
            inputHash,
          } = outcome;

          let recovery: RecoveryAction | undefined;
          let resolvedStatus: StepResult["status"] = response.failed ? "failed" : "success";
          let skipReason: string | undefined;
          if (response.failed) {
            const attempt = store.recordStepFailure(stepName);
            const currentAgentId =
              orchestrationContext?.assignments.get(stepName) ?? agentId(stepName);
            if (orchestrator && orchestrationContext) {
              orchestrationContext.round = round;
              orchestrationContext.sharedKnowledge = state.globalKnowledge;
              try {
                recovery = await orchestrator.onStepFailed(orchestrationContext, {
                  stepName,
                  agentId: currentAgentId,
                  error: new Error(response.error ?? "step failed"),
                  attempt,
                });
              } catch {
                // non-critical
              }
            }
            const resolved = resolveFailedStepRecovery({
              recovery,
              stepName,
              currentAgentId,
              round,
              maxRounds,
              isAgentRegistered: agentRegistry
                ? (id) => agentRegistry.get(id) !== undefined
                : undefined,
            });
            resolvedStatus = resolved.stepStatus;
            skipReason = resolved.lastRecovery.type === "skip" ? resolved.lastRecovery.reason : undefined;
            store.setLastRecovery(resolved.lastRecovery);
            failedStepNameForReplan = stepName;
            if (resolved.clearRetryFailure) {
              store.clearRetryFailure();
            } else {
              store.setLastRetryFailure({
                reason: classifyStepFailure({
                  failed: true,
                  error: response.error,
                  response,
                  stepName,
                  reviewStepName,
                }),
                error: resolved.lastRecovery.reason ?? response.error,
                provider: outcome.usedProvider,
              });
            }
            if (resolved.agentOverride) {
              store.setAgentOverride(stepName, resolved.agentOverride);
              orchestrationContext?.assignments.set(stepName, resolved.agentOverride);
            }
            roundControl = mergeRoundControl(roundControl, resolved.roundControl);
          }

          const stepResult: StepResult = {
            round,
            status: resolvedStatus,
            provider: outcome.usedProvider,
            routedFrom: outcome.routedFrom,
            kind: response.kind,
            model: response.model,
            contextContract: outcome.contextContract,
            contextComposition: outcome.contextComposition,
            durationMs: outcome.durationMs,
            error: resolvedStatus === "skipped" ? undefined : response.error,
            reason: skipReason,
            usage: response.usage,
            ...(response.kind === "text"
              ? {
                  code: response.code,
                  explanation: response.explanation,
                }
              : {
                  summary: response.summary,
                  changes: response.changes,
                  filesModified: response.filesModified,
                  diffStat: response.diffStat,
                }),
            workspaceIntegrity: outcome.workspaceIntegrity,
          };

          const artifactsForStep = artifacts?.length ? assignArtifactIds(stepName, artifacts) : undefined;
          if (artifactsForStep?.length) {
            stepResult.artifacts = artifactsForStep;
          }
          stepResult.resumeMetadata = buildStepResumeMetadata({
            stepName,
            round,
            inputHash:
              inputHash ??
              hashStepInput({
                stepName,
                round,
                prompt,
                context,
                workDir: effectiveWorkDir,
                fallback: "missing-step-input-hash",
              }),
            stepResult,
            artifacts: artifactsForStep,
            promptVersionId: trace.promptVersionId,
            workspaceAttachment: resolveWorkspaceAttachment({
              effectiveWorkDir,
              sourceWorkDir: workDir,
              raceCandidateWorkspace: Boolean(awaitingJudge && raceSession),
            }),
            rerunReason: outcome.rerunReason,
          });

          if (state.completionContract && pipelineSessionId) {
            const harnessUpdate = await updateHarnessStateAfterStep({
              sessionId: pipelineSessionId,
              stepName,
              round,
              reviewStepName,
              stepResult,
              contract: state.completionContract,
              stepResults: { ...state.stepResults, [stepName]: stepResult },
              verdict: outcome.verdict,
            });
            store.setCompletionContract(harnessUpdate.contract);
            if (harnessUpdate.assertionCoverage) {
              stepResult.contractAssertionCoverage = harnessUpdate.assertionCoverage;
            }
          }

          stepResult.observation = buildStepObservation(stepName, stepResult);
          stepResult.contextComposition = stepResult.observation.contextComposition;
          trace.observation = stepResult.observation;
          trace.resumeMetadata = stepResult.resumeMetadata;

          if (isParallelStage) {
            const branchId = branchIdByStep.get(stepName);
            if (branchId && artifactsForStep?.length) {
              recordOutcomeOnBranch(
                state.sharedContext!,
                branchId,
                artifactsForStep,
                stepResult.filesModified,
              );
            }
          } else if (!response.failed && candidateSnapshot) {
            store.setCandidate({ ...candidateSnapshot });
            stepResult.candidateSnapshot = { ...state.candidate };
          }

          if (effectiveWorkDir) {
            workspaceLeases.release(effectiveWorkDir, stepName);
          }

          store.applyStepResult(stepName, stepResult);
          store.pushTrace(trace);
          recordPipelineStepCost(
            costTracker,
            stepName,
            "unknown",
            response.model,
            response.usage || { promptTokens: 0, completionTokens: 0 },
          );
          onStepComplete?.({
            stepTrace: trace,
            stepName,
            provider: "unknown",
            model: response.model,
            usage: response.usage || { promptTokens: 0, completionTokens: 0 },
            status: resolvedStatus,
          });
          if (resolvedStatus === "success" || resolvedStatus === "skipped") {
            completedThisRound.add(stepName);
          }
          // Step-level durability hook: state already includes this step result.
          if (opts.onStepOutcome) {
            await opts.onStepOutcome({ stepName, round, stepResult });
          }

          // R0: step-scoped verifiers (`verifier.step === stepName`).
          if (hasStepScopedVerifiers(runtimeConfig, stepName)) {
            const scopedResults = await runConfiguredVerifiers({
              config: runtimeConfig,
              runId: traceId,
              stepResults: state.stepResults,
              completionContract: state.completionContract,
              reviewStepName,
              workDir: effectiveWorkDir,
              change: {
                workDir: effectiveWorkDir,
                files: stepResult.filesModified ? [...stepResult.filesModified] : undefined,
              },
              round,
              stepName,
              prompt,
              signal,
            });
            if (scopedResults.length > 0) {
              store.setStepVerifierResults(stepName, scopedResults);
              const feedback = collectVerificationFeedback(scopedResults, { round, stepName });
              if (feedback) {
                store.setVerificationFeedback(feedback);
              } else if (state.verificationFeedback?.stepName === stepName) {
                store.setVerificationFeedback(undefined);
              }
            }
          }

          if (!response.failed && outcome.nextSteps && Array.isArray(outcome.nextSteps)) {
            for (const ns of outcome.nextSteps) {
              if (!runtimeConfig.pipeline[ns.name]) {
                const dynamicSteps = Object.keys(runtimeConfig.pipeline).length - initialPipelineSize;
                const maxHandoffs = runtimeConfig.orchestration?.maxHandoffs;
                if (typeof maxHandoffs === "number" && dynamicSteps >= maxHandoffs) {
                  throw new Error(`Dynamic step limit exceeded (orchestration.maxHandoffs=${maxHandoffs})`);
                }
                logger.info("orchestrator", `Injecting dynamic step: ${ns.name} (from ${stepName})`);
                const deps = ns.dependsOn || [stepName];
                runtimeConfig.pipeline[ns.name] = [ns.provider, ...deps];
                clearDagStagesCache();
                if (agentGraph) {
                  appendNodeToAgentGraph(
                    agentGraph,
                    ns.name,
                    { providers: ns.provider, dependsOn: deps },
                    runtimeConfig.pipeline,
                  );
                  if (executionPlan) {
                    syncExecutionPlanFromAgentGraph(executionPlan, agentGraph);
                  }
                } else if (executionPlan) {
                  appendStepToExecutionPlan(executionPlan, ns.name);
                }
              }
            }
          }

          if (response.insights && !response.failed) {
            store.mergeKnowledge(response.insights);
          }

          if (awaitingJudge && !response.failed) {
            const raceFinalize = resolveCandidateFinalize(runtimeConfig) ?? "defer";
            const banditSelected = resolveCandidateSelection(runtimeConfig) === "bandit";
            if (raceFinalize === "auto-pick" && raceSession) {
              const banditWinner = banditSelected
                ? sampleBanditWinner(
                    raceSession.candidates.map((candidate) => candidate.providerName),
                    loadPickHistory(),
                  )
                : -1;
              const winnerIndex = banditWinner >= 0 ? banditWinner : outcome.raceWinnerIndex ?? 0;
              logger.info("orchestrator", `Race auto-pick: applying winner index ${winnerIndex}`);
              try {
                await applyRaceSession(raceSession.traceId, winnerIndex);
                if (candidateSnapshot) store.setCandidate(candidateSnapshot);
                store.clearCandidateState();
              } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                logger.error("orchestrator", `Race auto-pick failed: ${message}`);
                try {
                  await abortRaceSession(raceSession.traceId, `auto-pick failed: ${message}`);
                } catch {
                  // best-effort cleanup
                }
                store.clearCandidateState();
                roundControl = mergeRoundControl(roundControl, { kind: "end_pipeline", status: "failed" });
              }
            } else {
              store.setCandidateState(
                raceSession?.traceId ?? traceId,
                raceSession?.candidates.map((candidate) => ({ ...candidate })),
              );
              roundControl = mergeRoundControl(roundControl, {
                kind: "end_pipeline",
                status: "awaiting_judge",
              });
            }
          }

          if (response.failed) {
            continue;
          }

          store.clearRetryFailure();

          if (orchestrator && orchestrationContext) {
            const agentResult = outcomeToAgentResult(outcome);
            orchestrationContext.results.set(stepName, agentResult);
            orchestrationContext.round = round;
            orchestrationContext.sharedKnowledge = state.globalKnowledge;
            try {
              const next = await orchestrator.onStepComplete(orchestrationContext, agentResult);
              if (next.type === "continue" && next.nextSteps.length > 0) {
                logger.info(
                  "orchestrator",
                  `onStepComplete continue is next-round intent only (${next.nextSteps.join(", ")})`,
                );
              }
              if (next.type === "retry") {
                // Same-round re-execution is not supported: end the round and rerun
                // `stepName` next round (optional `withAgent` identity override).
                const retryAgent =
                  next.withAgent ??
                  orchestrationContext.assignments.get(next.stepName) ??
                  agentId(next.stepName);
                if (next.withAgent) {
                  store.setAgentOverride(next.stepName, next.withAgent);
                  orchestrationContext.assignments.set(next.stepName, next.withAgent);
                }
                if (round < maxRounds) {
                  logger.info(
                    "orchestrator",
                    `onStepComplete retry: ending round ${round}; ${next.stepName} reruns with ${retryAgent}`,
                  );
                  roundControl = mergeRoundControl(roundControl, {
                    kind: "end_round_retry",
                    trigger: "review_revision",
                    stepName: next.stepName,
                  });
                } else {
                  logger.warn(
                    "orchestrator",
                    `onStepComplete retry requested for ${next.stepName} on last round; failing pipeline`,
                  );
                  roundControl = mergeRoundControl(roundControl, {
                    kind: "end_pipeline",
                    status: "failed",
                  });
                }
              }
              if (next.type === "handoff") {
                logger.info(
                  "orchestrator",
                  `onStepComplete handoff ${next.from} → ${next.to}${next.reason ? ` (${next.reason})` : ""}; recorded as audit event (DAG loop does not transfer control)`,
                );
                if (eventLog && traceId) {
                  emitStepHandoff(eventLog, traceId, next.from, next.to, next.reason);
                }
              }
              if (next.type === "delegate") {
                logger.warn(
                  "orchestrator",
                  `onStepComplete delegate is not executed by the DAG loop (agent=${next.agentId}, step=${next.task.stepName}); plan a step instead`,
                );
              }
              if (next.type === "done") {
                if (!next.success) {
                  roundControl = mergeRoundControl(roundControl, { kind: "end_pipeline", status: "failed" });
                } else {
                  const reviewNeedsVerdict = stepName === reviewStepName && Boolean(verdict);
                  if (!reviewNeedsVerdict) {
                    store.setApproved(true);
                    roundControl = mergeRoundControl(roundControl, {
                      kind: "end_pipeline",
                      status: "approved",
                    });
                  }
                }
              }
            } catch {
              // non-critical
            }
          }

          if (stepName === reviewStepName && verdict) {
            store.setReviewOutcome(verdict.approved, verdict.feedback);
            if (!verdict.approved) {
              store.setLastRetryFailure({
                reason: classifyStepFailure({
                  failed: false,
                  response,
                  stepName,
                  reviewStepName,
                }),
                provider: outcome.usedProvider,
              });
              roundControl = mergeRoundControl(roundControl, {
                kind: "end_round_retry",
                trigger: "review_revision",
                stepName,
              });
            } else {
              store.clearRetryFailure();
              roundControl = mergeRoundControl(roundControl, {
                kind: "end_pipeline",
                status: "approved",
              });
            }
          }
        }

        if (isParallelStage && roundControl.kind === "continue_stages") {
          const mergeOutcome = await mergeParallelStageBranchesAsync(
            state.sharedContext!,
            branchIdByStep,
            stageMergeMode,
            { prompt, config: runtimeConfig },
          );
          if (!mergeOutcome.success) {
            logger.warn(
              "orchestrator",
              `Parallel stage merge failed (${mergeOutcome.strategy}): ${mergeOutcome.conflicts.join(", ")}`,
            );
            roundControl = { kind: "end_pipeline", status: "failed" };
          } else {
            store.setCandidate(mergeOutcome.candidate);
            for (const stepName of branchIdByStep.keys()) {
              const sr = state.stepResults[stepName];
              if (sr) sr.candidateSnapshot = { ...state.candidate };
            }
          }
        }
      }

      completedRounds++;
      if (roundControl.kind === "end_pipeline") {
        finalStatus = roundControl.status;
        if (roundControl.status === "approved") store.setApproved(true);
        break;
      }
      if (pausedForApproval) {
        break;
      }
      if (state.approved) {
        finalStatus = "approved";
        break;
      }

      // Loop control — same evaluator as `PipelineObservation.loopAction`, applied
      // inside the loop: stop a stuck loop before spending another round.
      if (round < maxRounds) {
        const loopDecision = evaluateLoopControl({
          status: "running",
          round,
          maxRounds,
          stepResults: state.stepResults,
          lastReviewFeedback: state.lastReviewFeedback,
          verificationFeedback: state.verificationFeedback
            ? formatVerificationFeedback(state.verificationFeedback)
            : undefined,
          candidate: state.candidate,
          contractCoverage: state.completionContract?.latestAssertionCoverage,
          previousFingerprint: previousLoopFingerprint,
        });
        previousLoopFingerprint = loopDecision.fingerprint;
        if (loopDecision.action !== "continue") {
          eventEmitter?.loopControl(
            agentId("orchestrator"),
            loopDecision.action,
            loopDecision.rule,
            loopDecision.reason,
            round,
          );
        }
        if (loopDecision.action === "stop_loop") {
          logger.warn(
            "orchestrator",
            `Loop control stop_loop (${loopDecision.rule}): ${loopDecision.reason}`,
          );
          finalStatus = "max_rounds";
          break;
        }
        if (loopDecision.action === "escalate_human") {
          logger.warn(
            "orchestrator",
            `Loop control escalate_human (${loopDecision.rule}): ${loopDecision.reason}`,
          );
          finalStatus = "awaiting_approval";
          break;
        }
      }

      if (
        orchestrator &&
        orchestrationContext &&
        executionPlan &&
        agentGraph &&
        !state.approved &&
        round < maxRounds
      ) {
        const reflectTrigger =
          roundControl.kind === "end_round_retry" ? roundControl.trigger : "review_revision";
        const replanned = await tryReflectReplan({
          runtimeConfig,
          orchestrator,
          orchestrationContext,
          executionPlan,
          agentGraph,
          state,
          round,
          trigger: reflectTrigger,
          failedStepName: failedStepNameForReplan,
          eventLog,
          traceId,
        });
        if (replanned) {
          finalStatus = "running";
        }
      }

      await onRoundComplete(round);
    }


    if (finalStatus === "running") {
      finalStatus = round > maxRounds ? "max_rounds" : "approved";
    }

    return { finalStatus, completedRounds, endRound: round, resumeReusePlan: state.resumeReusePlan };
  } finally {
    eventDispatcher?.close();
  }
}

/** Alias: orchestrator `executionPlan` drives stage waves (Backlog B3). */
export const runOrchestratorDrivenLoop = runPipelineDAGLoop;
