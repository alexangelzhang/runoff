/**
 * Pipeline execution entry — orchestrator plan gate + AgentRegistry-wrapped DAG loop.
 */

import type { PipelineConfig } from "../core/config.js";
import { CostGovernor, CostTracker } from "../routing/pricing.js";
import type { PipelineStatus } from "../core/state.js";
import { compileAgentGraphFromPipeline } from "./agent-graph.js";
import { createOrchestrator } from "./orchestrator.js";
import { createAgentStepRunner } from "./step-runner.js";
import type { ExecutionPlan, OrchestrationContext, Orchestrator } from "./orchestrator.js";
import { AgentRegistry } from "./registry.js";
import type { RunStore } from "./run-store.js";
import {
  runPipelineDAGLoop,
  type PipelineDAGLoopOptions,
} from "./pipeline-runner.js";
import { agentId } from "./multi-agent-types.js";
import {
  enforcePlanApproval,
  isPlanApproved,
  PipelineAwaitingPlanApprovalError,
  requirePlanApproval,
} from "./plan-control.js";
import { resolveReviewStepName } from "./runtime-pipeline.js";
import type { EventLog } from "./event-log.js";
import { OrchestrationEventEmitter } from "./events.js";
import { disposeRegistryTracked, emitRegistryRegistered } from "./agent-lifecycle.js";
import { buildAgentToolRegistry, type AgentToolRegistry } from "./agent-tools.js";
import { normalizeAgentConfig } from "./compat.js";
import { logger } from "../core/logger.js";
import type { SessionWorkspace } from "../runtime/workspace.js";
import { evaluateAcceptance, type AcceptanceDecision } from "../verification/acceptance.js";
import {
  configuredVerifiers,
  hasConfiguredVerifiers,
  runConfiguredVerifiers,
} from "../verification/run-verifiers.js";
import type { VerifierChange, VerifierResult } from "../verification/types.js";
import { collectVerificationFeedback } from "../verification/feedback.js";
import { buildCriteriaSnapshot } from "../verification/criteria-snapshot.js";
import {
  PROTECTED_PATHS_VERIFIER_CONFIG,
  checkProtectedPaths,
} from "../verification/protected-paths.js";

export function createPipelineCostTracker(config: PipelineConfig): CostTracker | CostGovernor {
  const budget = config.runtime?.costBudgetUSD;
  if (typeof budget === "number" && budget > 0) {
    return new CostGovernor(budget);
  }
  return new CostTracker();
}

export type PipelineExecutionOptions = PipelineDAGLoopOptions & {
  runtimeConfig: PipelineConfig;
  runStore?: RunStore;
  eventLog?: EventLog;
  /** Skip plan gate when resuming after plan was approved. */
  skipPlanApproval?: boolean;
  /** Populated when `orchestration.useAgentTools` is true. */
  agentTools?: AgentToolRegistry;
  /** Session worktree (when agent-write steps run) — read by run-level verifiers before apply. */
  workspace?: SessionWorkspace;
};

export type PlanGateResult = {
  finalStatus: PipelineStatus;
  completedRounds: number;
  endRound: number;
  pendingExecutionPlan?: ExecutionPlan;
};

/** `runPipelineExecution` result: plan-gate fields plus R0 verifier/acceptance outputs. */
export type PipelineExecutionResult = PlanGateResult & {
  verifierResults?: VerifierResult[];
  acceptance?: AcceptanceDecision;
};

function buildOrchestrationContext(opts: PipelineExecutionOptions): OrchestrationContext {
  const steps = Object.keys(opts.runtimeConfig.pipeline);
  const assignments = new Map<string, ReturnType<typeof agentId>>();
  for (const step of steps) {
    assignments.set(step, agentId(step));
  }
  return {
    runId: opts.traceId,
    sessionId: opts.pipelineSessionId,
    steps,
    assignments,
    results: new Map(),
    round: opts.startRound,
    sharedKnowledge: { ...opts.state.globalKnowledge },
    signal: opts.signal,
    agentGraph: compileAgentGraphFromPipeline(opts.runtimeConfig.pipeline),
  };
}

function bootstrapRegistry(config: PipelineConfig, reviewStepName: string): AgentRegistry {
  return AgentRegistry.fromPipelineSteps(config, reviewStepName);
}

export type ExecutionResolvedPlan = {
  plan: ExecutionPlan;
  orchestrator: Orchestrator;
  context: OrchestrationContext;
};

export type ResolvedPlan = PlanGateResult | ExecutionResolvedPlan;

function isExecutionResolvedPlan(resolved: ResolvedPlan): resolved is ExecutionResolvedPlan {
  return "orchestrator" in resolved;
}

async function createAndGatePlan(opts: PipelineExecutionOptions): Promise<ResolvedPlan> {
  const reviewStepName = opts.reviewStepName ?? resolveReviewStepName(opts.runtimeConfig);
  const orchestrator = createOrchestrator(opts.runtimeConfig);
  const context = buildOrchestrationContext(opts);
  const plan = await orchestrator.plan(context);

  if (opts.eventLog) {
    try {
      const emitter = new OrchestrationEventEmitter(opts.eventLog, opts.traceId);
      emitter.planCreated(agentId("orchestrator"), plan.steps);
    } catch {
      // non-critical
    }
  }

  const resolved = { plan, orchestrator, context };

  if (!requirePlanApproval(opts.runtimeConfig) || opts.skipPlanApproval) {
    return resolved;
  }

  const store = opts.runStore;
  if (!store) {
    return resolved;
  }

  const run = store.load(opts.traceId);
  if (isPlanApproved(run)) {
    return resolved;
  }

  try {
    await enforcePlanApproval({
      config: opts.runtimeConfig,
      runStore: store,
      runId: opts.traceId,
      plan,
      eventLog: opts.eventLog,
    });
    return resolved;
  } catch (err: unknown) {
    if (err instanceof PipelineAwaitingPlanApprovalError) {
      return {
        finalStatus: "awaiting_plan_approval",
        completedRounds: 0,
        endRound: opts.startRound,
        pendingExecutionPlan: err.plan,
      };
    }
    throw err;
  }
}

/**
 * Legacy entry: orchestrator loop without the plan gate.
 *
 * @unwired — no in-repo caller; prefer `runPipelineExecution` (which gates the
 * plan and wires `ExecutionPlan` / `AgentGraph` into the DAG loop).
 */
export async function runPipelineOrchestratorLoop(
  opts: PipelineExecutionOptions,
): Promise<{ finalStatus: PipelineStatus; completedRounds: number; endRound: number }> {
  const reviewStepName = opts.reviewStepName ?? resolveReviewStepName(opts.runtimeConfig);
  const registry = bootstrapRegistry(opts.runtimeConfig, reviewStepName);
  if (opts.eventLog) {
    emitRegistryRegistered(registry, opts.eventLog, opts.traceId);
  }
  const stepRunner = opts.stepRunner ?? createAgentStepRunner(registry, opts.runtimeConfig);
  try {
    return await runPipelineDAGLoop({
      ...opts,
      agentRegistry: registry,
      stepRunner,
    });
  } finally {
    if (opts.eventLog) {
      disposeRegistryTracked(registry, opts.eventLog, opts.traceId);
    } else {
      registry.disposeAll();
    }
  }
}

type PipelineLoopResult = Awaited<ReturnType<typeof runPipelineDAGLoop>>;

/** R1: freeze the acceptance criteria at run start (before the DAG loop). */
function ensureCriteriaSnapshot(opts: PipelineExecutionOptions): void {
  if (opts.state.criteriaSnapshot) return;
  const contract = opts.state.completionContract ?? opts.completionContract;
  if (!contract) return;
  opts.state.criteriaSnapshot = buildCriteriaSnapshot({
    contract,
    verifiers: opts.runtimeConfig.completion?.verifiers ?? [],
    rubric: opts.runtimeConfig.completion?.rubric,
    baseDir: opts.effectiveWorkDir ?? opts.workDir,
  });
}

async function collectVerifierChange(opts: PipelineExecutionOptions): Promise<VerifierChange> {
  let change: VerifierChange = { workDir: opts.effectiveWorkDir ?? opts.workDir };
  const workspace = opts.workspace;
  if (workspace) {
    try {
      const patch = await workspace.collectPatch();
      change = {
        ...change,
        diff: patch.patch.toString("utf8"),
        files: [...patch.filesModified],
        baseRef: workspace.baseRef,
      };
    } catch (err: unknown) {
      logger.warn(
        "orchestrator",
        `verifier change snapshot failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (!change.files || change.files.length === 0) {
    const files = new Set<string>();
    for (const stepResult of Object.values(opts.state.stepResults)) {
      for (const file of stepResult.filesModified ?? []) files.add(file);
    }
    change.files = [...files];
  }
  return change;
}

/**
 * R0 post-loop gate: run run-level verifiers on an approved run and evaluate the minimal
 * acceptance decision. Hard fail → `finalStatus: "failed"`; no verifier config → trace untouched.
 */
async function applyConfiguredVerifiersAndAcceptance(
  opts: PipelineExecutionOptions,
  loopResult: PipelineLoopResult,
): Promise<PipelineExecutionResult> {
  const protectedPaths = opts.runtimeConfig.completion?.protectedPaths ?? [];
  if (
    loopResult.finalStatus !== "approved" ||
    (!hasConfiguredVerifiers(opts.runtimeConfig) && protectedPaths.length === 0)
  ) {
    return loopResult;
  }
  const change = await collectVerifierChange(opts);
  const verifierResults = await runConfiguredVerifiers({
    config: opts.runtimeConfig,
    runId: opts.traceId,
    stepResults: opts.state.stepResults,
    completionContract: opts.state.completionContract ?? opts.completionContract,
    reviewStepName: opts.reviewStepName ?? resolveReviewStepName(opts.runtimeConfig),
    workDir: change.workDir,
    change,
    round: loopResult.endRound,
    prompt: opts.prompt,
    signal: opts.signal,
  });
  // R3: `protectedPaths` → synthetic hard fail injected with its own synthetic hard config.
  const protectedResult = checkProtectedPaths({
    protectedPaths,
    files: change.files,
    diff: change.diff,
  });
  const allVerifierResults = protectedResult ? [...verifierResults, protectedResult] : verifierResults;
  const acceptance = evaluateAcceptance({
    verifierResults: allVerifierResults,
    verifierConfigs: [
      ...configuredVerifiers(opts.runtimeConfig),
      ...(protectedResult ? [PROTECTED_PATHS_VERIFIER_CONFIG] : []),
    ],
  });
  opts.state.verifierResults = allVerifierResults;
  opts.state.acceptance = acceptance;
  opts.state.verificationFeedback = collectVerificationFeedback(allVerifierResults, {
    round: loopResult.endRound,
  });
  const finalStatus =
    acceptance.outcome === "reject"
      ? "failed"
      : acceptance.outcome === "needs_human" || acceptance.outcome === "inconclusive"
        ? "awaiting_approval"
        : loopResult.finalStatus;
  return { ...loopResult, finalStatus, verifierResults: allVerifierResults, acceptance };
}

export async function runPipelineExecution(
  opts: PipelineExecutionOptions,
): Promise<PipelineExecutionResult> {
  const resolved = await createAndGatePlan(opts);
  if (!isExecutionResolvedPlan(resolved)) {
    return resolved;
  }

  const { plan, orchestrator, context } = resolved;
  ensureCriteriaSnapshot(opts);
  const registry = bootstrapRegistry(opts.runtimeConfig, opts.reviewStepName ?? resolveReviewStepName(opts.runtimeConfig));
  const stepRunner = opts.stepRunner ?? createAgentStepRunner(registry, opts.runtimeConfig);
  const loopOpts: PipelineExecutionOptions = {
    ...opts,
    agentRegistry: registry,
    executionPlan: plan,
    agentGraph: context.agentGraph,
    orchestrator,
    orchestrationContext: context,
    stepRunner,
    eventLog: opts.eventLog,
  };
  if (opts.runtimeConfig.orchestration?.useAgentTools) {
    const normalized = normalizeAgentConfig(opts.runtimeConfig);
    loopOpts.agentTools = buildAgentToolRegistry(registry, normalized.agents);
    logger.info(
      "orchestrator",
      `Agent-as-tool registry ready (${loopOpts.agentTools.size} tools); reserved — the DAG loop does not invoke it yet`,
    );
  }
  if (opts.eventLog) {
    emitRegistryRegistered(registry, opts.eventLog, opts.traceId);
  }
  try {
    const loopResult = await runPipelineDAGLoop(loopOpts);
    return await applyConfiguredVerifiersAndAcceptance(opts, loopResult);
  } finally {
    if (opts.eventLog) {
      disposeRegistryTracked(registry, opts.eventLog, opts.traceId);
    } else {
      registry.disposeAll();
    }
  }
}
