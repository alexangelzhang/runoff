import assert from "node:assert/strict";
import test from "node:test";
import { emptyCandidate } from "../../src/core/candidate.ts";
import type { PipelineConfig } from "../../src/core/config.ts";
import { runPipelineDAGLoop } from "../../src/orchestration/pipeline-runner.ts";
import { DAGOrchestrator } from "../../src/orchestration/orchestrator.ts";
import { CostTracker } from "../../src/routing/pricing.ts";
import type { StepResult } from "../../src/core/state.ts";
import type { SchedulerContext, StepOutcome } from "../../src/orchestration/step-execution.ts";
import { artifactsFromStepResponse } from "../../src/orchestration/artifact-bridge.ts";
import { isCodeArtifact } from "../../src/orchestration/artifacts.ts";
import { applyResumeStepReusePlan } from "../../src/orchestration/pipeline-runner-helpers.ts";
import { agentId } from "../../src/orchestration/multi-agent-types.ts";
import { AgentRegistry } from "../../src/orchestration/registry.ts";

function makeConfig(): PipelineConfig {
  return {
    providers: { mock: { type: "mock" } },
    pipeline: {
      generate: ["mock"],
      review: ["mock", "generate"],
    },
    retry: { maxRounds: 2, reviewStep: "review" },
  };
}

function makeTrace(stepName: string, round: number) {
  return {
    name: stepName,
    provider: "mock",
    durationMs: 1,
    round,
  };
}

test("runPipelineDAGLoop reruns steps in a new round after review rejection", async () => {
  const calls: string[] = [];
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      calls.push(`${stepName}@${ctx.round}`);
      if (stepName === "generate") {
        const response = {
          kind: "text" as const,
          content: `generated-${ctx.round}`,
          code: `generated-${ctx.round}`,
          explanation: "",
          model: "mock",
        };
        return {
          stepName,
          usedProvider: "mock",
          upgraded: false,
          routedFrom: undefined,
          durationMs: 1,
          trace: makeTrace(stepName, ctx.round),
          response,
          candidateSnapshot: { code: `generated-${ctx.round}`, isAgent: false },
          verdict: { approved: false, feedback: "" },
          artifacts: artifactsFromStepResponse(response, { stepName }),
        };
      }

      const approved = ctx.round >= 2;
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        routedFrom: undefined,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response: {
          kind: "text",
          content: approved ? "VERDICT: APPROVED" : "VERDICT: NEEDS_REVISION: fix it",
          code: "",
          explanation: "",
          model: "mock",
        },
        verdict: {
          approved,
          feedback: approved ? "" : "fix it",
        },
      };
    },
  } as const;

  const state = {
    stepResults: {} as Record<string, StepResult>,
    stepTraces: [],
    globalKnowledge: {},
    candidate: emptyCandidate(),
    approved: false,
    lastReviewFeedback: "",
  };

  const result = await runPipelineDAGLoop({
    runtimeConfig: makeConfig(),
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-1",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-1",
    prompt: "implement feature",
    onRoundComplete: async () => {},
  });

  assert.equal(result.finalStatus, "approved");
  assert.deepEqual(calls, ["generate@1", "review@1", "generate@2", "review@2"]);
  assert.equal(state.stepResults.generate.round, 2);
  assert.equal(state.stepResults.review.round, 2);
  assert.equal(state.approved, true);
  assert.equal(state.stepResults.generate.observation?.status, "success");
  assert.equal(state.stepResults.generate.observation?.schemaVersion, 1);
  assert.equal(state.stepResults.generate.observation?.artifactRefs[0]?.artifactId, "generate:code:0");
  assert.equal(state.stepResults.generate.observation?.artifactRefs[0]?.stepName, "generate");
  assert.equal(state.stepResults.generate.observation?.artifactRefs[0]?.artifactIndex, 0);
  assert.equal(state.stepResults.generate.observation?.artifactRefs[0]?.ref, "stepResults.generate.artifacts[0]");
  assert.ok(state.stepResults.generate.artifacts?.length);
  assert.equal(state.stepResults.generate.artifacts?.[0]?.artifactId, "generate:code:0");
  assert.ok(isCodeArtifact(state.stepResults.generate.artifacts![0]!));
});

test("runPipelineDAGLoop with DAGOrchestrator retries after review NEEDS_REVISION", async () => {
  const calls: string[] = [];
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      calls.push(`${stepName}@${ctx.round}`);
      if (stepName === "generate") {
        const response = {
          kind: "text" as const,
          content: `generated-${ctx.round}`,
          code: `generated-${ctx.round}`,
          explanation: "",
          model: "mock",
        };
        return {
          stepName,
          usedProvider: "mock",
          upgraded: false,
          routedFrom: undefined,
          durationMs: 1,
          trace: makeTrace(stepName, ctx.round),
          response,
          candidateSnapshot: { code: `generated-${ctx.round}`, isAgent: false },
          verdict: { approved: false, feedback: "" },
          artifacts: artifactsFromStepResponse(response, { stepName }),
        };
      }

      const approved = ctx.round >= 2;
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        routedFrom: undefined,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response: {
          kind: "text",
          content: approved ? "VERDICT: APPROVED" : "VERDICT: NEEDS_REVISION: fix it",
          code: "",
          explanation: "",
          model: "mock",
        },
        verdict: {
          approved,
          feedback: approved ? "" : "fix it",
        },
      };
    },
  } as const;

  const state = {
    stepResults: {} as Record<string, StepResult>,
    stepTraces: [],
    globalKnowledge: {},
    candidate: emptyCandidate(),
    approved: false,
    lastReviewFeedback: "",
  };

  const steps = ["generate", "review"];
  const result = await runPipelineDAGLoop({
    runtimeConfig: makeConfig(),
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-dag-orch",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-dag-orch",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: new DAGOrchestrator(makeConfig().pipeline, 2),
    orchestrationContext: {
      runId: "run-dag-orch",
      sessionId: "session-dag-orch",
      steps,
      assignments: new Map(steps.map((s) => [s, agentId(s)])),
      results: new Map(),
      round: 1,
      sharedKnowledge: {},
    },
  });

  assert.equal(result.finalStatus, "approved");
  assert.deepEqual(calls, ["generate@1", "review@1", "generate@2", "review@2"]);
  assert.equal(state.approved, true);
  assert.equal(state.lastReviewFeedback, "");
});

test("runPipelineDAGLoop honors orchestrator retry for failed step on next round", async () => {
  const calls: string[] = [];
  const completions: string[] = [];
  const orchestrator = {
    async onStepComplete(_context: unknown, result: { stepName: string }) {
      completions.push(result.stepName);
      return { type: "done" as const, success: true };
    },
    async onStepFailed() {
      return { type: "retry" as const, stepName: "generate" };
    },
  };
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      calls.push(`${stepName}@${ctx.round}`);
      if (ctx.round === 1) {
        return {
          stepName,
          usedProvider: "mock",
          upgraded: false,
          routedFrom: undefined,
          durationMs: 1,
          trace: makeTrace(stepName, ctx.round),
          response: {
            kind: "text",
            content: "",
            code: "",
            explanation: "",
            model: "mock",
            failed: true,
            error: "transient",
          },
        };
      }
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        routedFrom: undefined,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response: {
          kind: "text",
          content: "ok",
          code: "ok",
          explanation: "",
          model: "mock",
        },
      };
    },
  } as const;

  const state = {
    stepResults: {} as Record<string, StepResult>,
    stepTraces: [],
    globalKnowledge: {},
    candidate: emptyCandidate(),
    approved: false,
    lastReviewFeedback: "",
  };

  const result = await runPipelineDAGLoop({
    runtimeConfig: {
      providers: { mock: { type: "mock" } },
      pipeline: { generate: ["mock"] },
      retry: { maxRounds: 2, reviewStep: "review" },
    },
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-retry-failed",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-retry-failed",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: orchestrator as never,
    orchestrationContext: {
      runId: "run-retry-failed",
      sessionId: "session-retry-failed",
      steps: ["generate"],
      assignments: new Map([["generate", agentId("generate")]]),
      results: new Map(),
      round: 1,
      sharedKnowledge: {},
    },
  });

  assert.equal(result.finalStatus, "approved");
  assert.deepEqual(calls, ["generate@1", "generate@2"]);
  assert.deepEqual(completions, ["generate"]);
  assert.equal(state.stepResults.generate.status, "success");
  assert.equal(state.lastRetryFailure, undefined);
});

test("runPipelineDAGLoop resume reruns failed step without rerunning successful upstream step", async () => {
  const calls: string[] = [];
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      calls.push(`${stepName}@${ctx.round}`);
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        routedFrom: undefined,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response: {
          kind: "text",
          content: "VERDICT: APPROVED",
          code: "",
          explanation: "",
          model: "mock",
        },
        verdict: { approved: true, feedback: "" },
      };
    },
  } as const;

  const state = {
    stepResults: {
      generate: {
        round: 1,
        status: "success",
        provider: "mock",
        candidateSnapshot: { code: "generated-1", isAgent: false },
      },
      review: {
        round: 1,
        status: "failed",
        provider: "mock",
        error: "review crashed",
      },
    } as Record<string, StepResult>,
    stepTraces: [],
    globalKnowledge: {},
    candidate: { code: "generated-1", isAgent: false },
    approved: false,
    lastReviewFeedback: "",
  };

  const result = await runPipelineDAGLoop({
    runtimeConfig: makeConfig(),
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-2",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-2",
    prompt: "resume failed review",
    onRoundComplete: async () => {},
  });

  assert.equal(result.finalStatus, "approved");
  assert.deepEqual(calls, ["review@1"]);
  assert.equal(state.stepResults.generate.round, 1);
  assert.equal(state.stepResults.review.status, "success");
});

test("runPipelineDAGLoop resume reruns incomplete success and downstream completed steps", async () => {
  const calls: string[] = [];
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      calls.push(`${stepName}@${ctx.round}`);
      const response = {
        kind: "text" as const,
        content: stepName === "review" ? "VERDICT: APPROVED" : `${stepName}-${ctx.round}`,
        code: `${stepName}-${ctx.round}`,
        explanation: "",
        model: "mock",
      };
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        routedFrom: undefined,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response,
        candidateSnapshot: stepName === "review" ? undefined : { code: `${stepName}-${ctx.round}`, isAgent: false },
        verdict: stepName === "review" ? { approved: true, feedback: "" } : undefined,
        artifacts: artifactsFromStepResponse(response, { stepName }),
      };
    },
  } as const;

  const state = {
    stepResults: {
      generate: {
        round: 1,
        status: "success",
        provider: "mock",
        kind: "text",
        code: "stale",
        candidateSnapshot: { code: "stale", isAgent: false },
        resumeMetadata: {
          schemaVersion: 1,
          stepName: "generate",
          round: 1,
          inputHash: "hash-generate",
          artifactCompleteness: "partial",
          providerResultPresent: true,
          workspaceAttachment: "none",
          canSkipOnResume: false,
          evidenceRefs: ["stepResults.generate.status"],
          mustRerunReason: "artifact completeness is partial",
        },
      },
      review: {
        round: 1,
        status: "success",
        provider: "mock",
        kind: "text",
        code: "VERDICT: APPROVED",
        resumeMetadata: {
          schemaVersion: 1,
          stepName: "review",
          round: 1,
          inputHash: "hash-review",
          artifactCompleteness: "complete",
          providerResultPresent: true,
          workspaceAttachment: "none",
          canSkipOnResume: true,
          evidenceRefs: ["stepResults.review.status"],
        },
      },
    } as Record<string, StepResult>,
    stepTraces: [],
    globalKnowledge: {},
    candidate: { code: "stale", isAgent: false },
    approved: false,
    lastReviewFeedback: "",
  };

  const result = await runPipelineDAGLoop({
    runtimeConfig: makeConfig(),
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-3",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-3",
    prompt: "resume incomplete generate",
    onRoundComplete: async () => {},
  });

  assert.equal(result.finalStatus, "approved");
  assert.deepEqual(calls, ["generate@1", "review@1"]);
  assert.equal(state.stepResults.generate.status, "success");
  assert.equal(state.stepResults.review.status, "success");
  assert.equal(state.stepResults.generate.resumeMetadata?.canSkipOnResume, true);
  assert.equal(state.stepResults.review.resumeMetadata?.canSkipOnResume, true);
  assert.match(state.stepResults.generate.resumeMetadata?.rerunReason ?? "", /artifact completeness is partial/);
  assert.match(state.stepResults.review.resumeMetadata?.rerunReason ?? "", /downstream dependency generate/);
  assert.equal(result.resumeReusePlan?.summary.rerun, 2);
  assert.equal(state.resumeReusePlan?.summary.skipped, 0);
  assert.deepEqual(
    result.resumeReusePlan?.entries.map((entry) => [entry.stepName, entry.decision]),
    [
      ["generate", "rerun"],
      ["review", "rerun"],
    ],
  );
  assert.equal(
    result.resumeReusePlan?.entries.find((entry) => entry.stepName === "review")?.downstreamOf,
    "generate",
  );
});

test("applyResumeStepReusePlan keeps legacy completed results skippable", () => {
  const stepResults = {
    generate: {
      round: 1,
      status: "success",
      provider: "mock",
    },
    review: {
      round: 1,
      status: "success",
      provider: "mock",
      resumeMetadata: {
        schemaVersion: 1,
        stepName: "review",
        round: 1,
        inputHash: "hash-review",
        artifactCompleteness: "complete",
        providerResultPresent: true,
        workspaceAttachment: "none",
        canSkipOnResume: true,
        evidenceRefs: ["stepResults.review.status"],
      },
    },
  } as Record<string, StepResult>;

  const plan = applyResumeStepReusePlan({
    stepResults,
    pipeline: makeConfig().pipeline,
    round: 1,
  });

  assert.deepEqual(plan.rerunSteps, []);
  assert.equal(stepResults.generate.status, "success");
  assert.equal(stepResults.review.status, "success");
  assert.ok(plan.skippedSteps.some((step) => step.stepName === "generate"));
  assert.ok(plan.skippedSteps.some((step) => step.stepName === "review"));
  assert.deepEqual(plan.report.summary, { skipped: 2, rerun: 0 });
  assert.ok(plan.report.entries.every((entry) => entry.decision === "skipped"));
});

test("applyResumeStepReusePlan does not report invalidated downstream as skipped", () => {
  const stepResults = {
    generate: {
      round: 1,
      status: "success",
      provider: "mock",
      resumeMetadata: {
        schemaVersion: 1,
        stepName: "generate",
        round: 1,
        inputHash: "hash-generate",
        artifactCompleteness: "partial",
        providerResultPresent: true,
        workspaceAttachment: "none",
        canSkipOnResume: false,
        evidenceRefs: ["stepResults.generate.status"],
        mustRerunReason: "artifact completeness is partial",
      },
    },
    review: {
      round: 1,
      status: "success",
      provider: "mock",
      resumeMetadata: {
        schemaVersion: 1,
        stepName: "review",
        round: 1,
        inputHash: "hash-review",
        artifactCompleteness: "complete",
        providerResultPresent: true,
        workspaceAttachment: "none",
        canSkipOnResume: true,
        evidenceRefs: ["stepResults.review.status"],
      },
    },
  } as Record<string, StepResult>;

  const plan = applyResumeStepReusePlan({
    stepResults,
    pipeline: makeConfig().pipeline,
    round: 1,
  });

  assert.deepEqual(
    plan.rerunSteps.map((step) => step.stepName),
    ["generate", "review"],
  );
  assert.deepEqual(plan.skippedSteps, []);
  assert.deepEqual(plan.report.summary, { skipped: 0, rerun: 2 });
  assert.equal(plan.report.entries.find((entry) => entry.stepName === "review")?.downstreamOf, "generate");
});

function emptyRunState() {
  return {
    stepResults: {} as Record<string, StepResult>,
    stepTraces: [],
    globalKnowledge: {},
    candidate: emptyCandidate(),
    approved: false,
    lastReviewFeedback: "",
  };
}

function failedOutcome(stepName: string, round: number, error = "transient"): StepOutcome {
  return {
    stepName,
    usedProvider: "mock",
    upgraded: false,
    routedFrom: undefined,
    durationMs: 1,
    trace: makeTrace(stepName, round),
    response: {
      kind: "text",
      content: "",
      code: "",
      explanation: "",
      model: "mock",
      failed: true,
      error,
    },
  };
}

function okOutcome(stepName: string, round: number, extra?: Partial<StepOutcome>): StepOutcome {
  return {
    stepName,
    usedProvider: "mock",
    upgraded: false,
    routedFrom: undefined,
    durationMs: 1,
    trace: makeTrace(stepName, round),
    response: {
      kind: "text",
      content: "ok",
      code: "ok",
      explanation: "",
      model: "mock",
    },
    ...extra,
  };
}

test("runPipelineDAGLoop does not run downstream in the same round after retry", async () => {
  const calls: string[] = [];
  const orchestrator = {
    async onStepComplete() {
      return { type: "continue" as const, nextSteps: ["review"] };
    },
    async onStepFailed() {
      return { type: "retry" as const, stepName: "generate" };
    },
  };
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      calls.push(`${stepName}@${ctx.round}`);
      if (stepName === "generate" && ctx.round === 1) {
        return failedOutcome(stepName, ctx.round);
      }
      if (stepName === "review") {
        return {
          ...okOutcome(stepName, ctx.round),
          response: {
            kind: "text",
            content: "VERDICT: APPROVED",
            code: "",
            explanation: "",
            model: "mock",
          },
          verdict: { approved: true, feedback: "" },
        };
      }
      return okOutcome(stepName, ctx.round);
    },
  } as const;

  const result = await runPipelineDAGLoop({
    runtimeConfig: makeConfig(),
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state: emptyRunState(),
    pipelineSessionId: "session-no-downstream",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-no-downstream",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: orchestrator as never,
    orchestrationContext: {
      runId: "run-no-downstream",
      sessionId: "session-no-downstream",
      steps: ["generate", "review"],
      assignments: new Map([
        ["generate", agentId("generate")],
        ["review", agentId("review")],
      ]),
      results: new Map(),
      round: 1,
      sharedKnowledge: {},
    },
  });

  assert.equal(result.finalStatus, "approved");
  assert.deepEqual(calls, ["generate@1", "generate@2", "review@2"]);
});

test("runPipelineDAGLoop skip keeps downstream in the same round", async () => {
  const calls: string[] = [];
  const orchestrator = {
    async onStepComplete() {
      return { type: "continue" as const, nextSteps: ["review"] };
    },
    async onStepFailed() {
      return { type: "skip" as const, stepName: "generate", reason: "optional generate" };
    },
  };
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      calls.push(`${stepName}@${ctx.round}`);
      if (stepName === "generate") return failedOutcome(stepName, ctx.round);
      return {
        ...okOutcome(stepName, ctx.round),
        response: {
          kind: "text",
          content: "VERDICT: APPROVED",
          code: "",
          explanation: "",
          model: "mock",
        },
        verdict: { approved: true, feedback: "" },
      };
    },
  } as const;

  const state = emptyRunState();
  const result = await runPipelineDAGLoop({
    runtimeConfig: makeConfig(),
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-skip",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-skip",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: orchestrator as never,
    orchestrationContext: {
      runId: "run-skip",
      sessionId: "session-skip",
      steps: ["generate", "review"],
      assignments: new Map([
        ["generate", agentId("generate")],
        ["review", agentId("review")],
      ]),
      results: new Map(),
      round: 1,
      sharedKnowledge: {},
    },
  });

  assert.equal(result.finalStatus, "approved");
  assert.deepEqual(calls, ["generate@1", "review@1"]);
  assert.equal(state.stepResults.generate.status, "skipped");
  assert.equal(state.lastRetryFailure, undefined);
  assert.equal(state.lastRecovery?.type, "skip");
});

test("runPipelineDAGLoop last-round retry fails instead of max_rounds", async () => {
  const orchestrator = {
    async onStepComplete() {
      return { type: "done" as const, success: true };
    },
    async onStepFailed() {
      return { type: "retry" as const, stepName: "generate" };
    },
  };
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      return failedOutcome(stepName, ctx.round);
    },
  } as const;

  const state = emptyRunState();
  const result = await runPipelineDAGLoop({
    runtimeConfig: {
      providers: { mock: { type: "mock" } },
      pipeline: { generate: ["mock"] },
      retry: { maxRounds: 1, reviewStep: "review" },
    },
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-last-round",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-last-round",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: orchestrator as never,
    orchestrationContext: {
      runId: "run-last-round",
      sessionId: "session-last-round",
      steps: ["generate"],
      assignments: new Map([["generate", agentId("generate")]]),
      results: new Map(),
      round: 1,
      sharedKnowledge: {},
    },
  });

  assert.equal(result.finalStatus, "failed");
  assert.match(state.lastRecovery?.reason ?? "", /last round/);
});

test("runPipelineDAGLoop abort persists recovery reason", async () => {
  const orchestrator = {
    async onStepComplete() {
      return { type: "done" as const, success: true };
    },
    async onStepFailed() {
      return { type: "abort" as const, reason: "policy denied" };
    },
  };
  const state = emptyRunState();
  const result = await runPipelineDAGLoop({
    runtimeConfig: {
      providers: { mock: { type: "mock" } },
      pipeline: { generate: ["mock"] },
      retry: { maxRounds: 2, reviewStep: "review" },
    },
    stepRunner: {
      async executeStep(stepName: string, ctx: SchedulerContext) {
        return failedOutcome(stepName, ctx.round);
      },
    } as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-abort",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-abort",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: orchestrator as never,
    orchestrationContext: {
      runId: "run-abort",
      sessionId: "session-abort",
      steps: ["generate"],
      assignments: new Map([["generate", agentId("generate")]]),
      results: new Map(),
      round: 1,
      sharedKnowledge: {},
    },
  });

  assert.equal(result.finalStatus, "failed");
  assert.equal(state.lastRecovery?.type, "abort");
  assert.equal(state.lastRecovery?.reason, "policy denied");
});

test("runPipelineDAGLoop fallback override is visible on the next round", async () => {
  const overrides: Array<string | undefined> = [];
  const orchestrator = {
    async onStepComplete() {
      return { type: "done" as const, success: true };
    },
    async onStepFailed() {
      return {
        type: "fallback" as const,
        stepName: "generate",
        fallbackAgent: agentId("other"),
      };
    },
  };
  const result = await runPipelineDAGLoop({
    runtimeConfig: {
      providers: { mock: { type: "mock" } },
      pipeline: { generate: ["mock"] },
      retry: { maxRounds: 2, reviewStep: "review" },
    },
    stepRunner: {
      async executeStep(stepName: string, ctx: SchedulerContext) {
        overrides.push(ctx.agentOverride);
        if (ctx.round === 1) return failedOutcome(stepName, ctx.round);
        return okOutcome(stepName, ctx.round);
      },
    } as never,
    costTracker: new CostTracker(),
    state: emptyRunState(),
    pipelineSessionId: "session-fallback",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-fallback",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: orchestrator as never,
    orchestrationContext: {
      runId: "run-fallback",
      sessionId: "session-fallback",
      steps: ["generate"],
      assignments: new Map([["generate", agentId("generate")]]),
      results: new Map(),
      round: 1,
      sharedKnowledge: {},
    },
  });

  assert.equal(result.finalStatus, "approved");
  assert.equal(overrides[0], undefined);
  assert.equal(overrides[1], "other");
});

test("runPipelineDAGLoop records both parallel outcomes when one retries", async () => {
  const calls: string[] = [];
  const orchestrator = {
    async onStepComplete() {
      return { type: "continue" as const, nextSteps: [] };
    },
    async onStepFailed() {
      return { type: "retry" as const, stepName: "left" };
    },
  };
  const config: PipelineConfig = {
    providers: { mock: { type: "mock" } },
    pipeline: {
      left: ["mock"],
      right: ["mock"],
    },
    retry: { maxRounds: 2, reviewStep: "review" },
  };
  const state = emptyRunState();
  await runPipelineDAGLoop({
    runtimeConfig: config,
    stepRunner: {
      async executeStep(stepName: string, ctx: SchedulerContext) {
        calls.push(`${stepName}@${ctx.round}`);
        if (stepName === "left" && ctx.round === 1) return failedOutcome(stepName, ctx.round);
        return okOutcome(stepName, ctx.round);
      },
    } as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-parallel",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-parallel",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: orchestrator as never,
    orchestrationContext: {
      runId: "run-parallel",
      sessionId: "session-parallel",
      steps: ["left", "right"],
      assignments: new Map([
        ["left", agentId("left")],
        ["right", agentId("right")],
      ]),
      results: new Map(),
      round: 1,
      sharedKnowledge: {},
    },
  });

  assert.ok(calls.includes("left@1"));
  assert.ok(calls.includes("right@1"));
  assert.equal(state.stepResults.left.status, "success");
  assert.equal(state.stepResults.right.status, "success");
});

test("runPipelineDAGLoop unregistered fallback fails the pipeline", async () => {
  const state = emptyRunState();
  const result = await runPipelineDAGLoop({
    runtimeConfig: {
      providers: { mock: { type: "mock" } },
      pipeline: { generate: ["mock"] },
      retry: { maxRounds: 2, reviewStep: "review" },
    },
    stepRunner: {
      async executeStep(stepName: string, ctx: SchedulerContext) {
        return failedOutcome(stepName, ctx.round);
      },
    } as never,
    agentRegistry: new AgentRegistry(),
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-unregistered",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-unregistered",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: {
      async onStepComplete() {
        return { type: "done" as const, success: true };
      },
      async onStepFailed() {
        return {
          type: "fallback" as const,
          stepName: "generate",
          fallbackAgent: agentId("missing"),
        };
      },
    } as never,
    orchestrationContext: {
      runId: "run-unregistered",
      sessionId: "session-unregistered",
      steps: ["generate"],
      assignments: new Map([["generate", agentId("generate")]]),
      results: new Map(),
      round: 1,
      sharedKnowledge: {},
    },
  });

  assert.equal(result.finalStatus, "failed");
  assert.match(state.lastRecovery?.reason ?? "", /not registered/);
});


test("runPipelineDAGLoop calls onStepOutcome after each step result is written", async () => {
  const seen: string[] = [];
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      const response = {
        kind: "text" as const,
        content: stepName === "review" ? "VERDICT: APPROVED" : "done",
        code: "done",
        explanation: "",
        model: "mock",
      };
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response,
        ...(stepName === "review" ? { verdict: { approved: true, feedback: "" } } : {}),
      };
    },
  } as const;

  const state = emptyRunState();
  const result = await runPipelineDAGLoop({
    runtimeConfig: makeConfig(),
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-step-outcome",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-step-outcome",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    onStepOutcome: async ({ stepName, round, stepResult }) => {
      // State already contains the result when the durability hook runs.
      assert.equal(state.stepResults[stepName], stepResult);
      seen.push(`${stepName}:${stepResult.status}:${round}:${Boolean(stepResult.observation)}`);
    },
  });

  assert.equal(result.finalStatus, "approved");
  assert.deepEqual(seen, ["generate:success:1:true", "review:success:1:true"]);
});

test("runPipelineDAGLoop feeds the live globalKnowledge object to the orchestrator", async () => {
  const observedKnowledge: Array<Record<string, string>> = [];
  const orchestrationContext = {
    runId: "run-live-knowledge",
    sessionId: "session-live-knowledge",
    steps: ["generate", "review"],
    assignments: new Map([
      ["generate", agentId("generate")],
      ["review", agentId("review")],
    ]),
    results: new Map(),
    round: 1,
    sharedKnowledge: {},
  };
  const orchestrator = {
    async plan() {
      return { steps: ["generate", "review"] };
    },
    async onStepComplete(context: typeof orchestrationContext, result: { stepName: string }) {
      observedKnowledge.push({ ...context.sharedKnowledge, _step: result.stepName });
      return { type: "continue" as const, nextSteps: [] };
    },
    async onStepFailed() {
      return { type: "abort" as const, reason: "unexpected" };
    },
  };
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      const isReview = stepName === "review";
      const response = {
        kind: "text" as const,
        content: isReview ? "VERDICT: APPROVED" : "done",
        code: "done",
        explanation: "",
        model: "mock",
        ...(isReview ? {} : { insights: { topic: "live-object" } }),
      };
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response,
        ...(isReview ? { verdict: { approved: true, feedback: "" } } : {}),
      };
    },
  } as const;

  const state = emptyRunState();
  await runPipelineDAGLoop({
    runtimeConfig: makeConfig(),
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-live-knowledge",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-live-knowledge",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: orchestrator as never,
    orchestrationContext,
  });

  // Same object reference: no per-step copy that can drift from state.
  assert.equal(orchestrationContext.sharedKnowledge, state.globalKnowledge);
  assert.equal(state.globalKnowledge.topic, "live-object");
  assert.equal(observedKnowledge[0]?.topic, "live-object");
  assert.equal(observedKnowledge[1]?.topic, "live-object");
  assert.equal(observedKnowledge[1]?._step, "review");
});

test("runPipelineDAGLoop honors orchestrator NextAction.retry by ending the round and rerunning", async () => {
  const calls: string[] = [];
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      calls.push(`${stepName}@${ctx.round}`);
      const isReview = stepName === "review";
      const response = {
        kind: "text" as const,
        content: isReview ? "VERDICT: APPROVED" : "done",
        code: "done",
        explanation: "",
        model: "mock",
      };
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response,
        ...(isReview ? { verdict: { approved: true, feedback: "" } } : {}),
      };
    },
  } as const;

  const orchestrationContext = {
    runId: "run-next-retry",
    sessionId: "session-next-retry",
    steps: ["generate", "review"],
    assignments: new Map([
      ["generate", agentId("generate")],
      ["review", agentId("review")],
    ]),
    results: new Map(),
    round: 1,
    sharedKnowledge: {},
  };
  const orchestrator = {
    async onStepComplete(ctx: { round: number }, result: { stepName: string }) {
      if (result.stepName === "generate" && ctx.round === 1) {
        return { type: "retry" as const, stepName: "generate", withAgent: agentId("generate") };
      }
      return { type: "continue" as const, nextSteps: [] };
    },
    async onStepFailed() {
      return { type: "abort" as const, reason: "unexpected" };
    },
  };

  const state = emptyRunState();
  const result = await runPipelineDAGLoop({
    runtimeConfig: makeConfig(),
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-next-retry",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-next-retry",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: orchestrator as never,
    orchestrationContext,
  });

  assert.equal(result.finalStatus, "approved");
  // Round 1 ended after generate (retry requested); round 2 reran both steps.
  assert.deepEqual(calls, ["generate@1", "generate@2", "review@2"]);
  assert.equal(state.stepResults.generate.round, 2);
});

test("runPipelineDAGLoop records orchestration handoff events from NextAction.handoff", async () => {
  const { InMemoryEventLog } = await import("../../src/orchestration/event-log.ts");
  const eventLog = new InMemoryEventLog();
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      const isReview = stepName === "review";
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response: {
          kind: "text",
          content: isReview ? "VERDICT: APPROVED" : "done",
          code: "done",
          explanation: "",
          model: "mock",
        },
        ...(isReview ? { verdict: { approved: true, feedback: "" } } : {}),
      };
    },
  } as const;

  const orchestrator = {
    async onStepComplete(_ctx: unknown, result: { stepName: string }) {
      if (result.stepName === "generate") {
        return {
          type: "handoff" as const,
          from: agentId("generate"),
          to: agentId("review"),
          reason: "implementation done",
        };
      }
      return { type: "continue" as const, nextSteps: [] };
    },
    async onStepFailed() {
      return { type: "abort" as const, reason: "unexpected" };
    },
  };

  const state = emptyRunState();
  await runPipelineDAGLoop({
    runtimeConfig: makeConfig(),
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-handoff",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-handoff",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: orchestrator as never,
    orchestrationContext: {
      runId: "run-handoff",
      sessionId: "session-handoff",
      steps: ["generate", "review"],
      assignments: new Map([
        ["generate", agentId("generate")],
        ["review", agentId("review")],
      ]),
      results: new Map(),
      round: 1,
      sharedKnowledge: {},
    },
    eventLog,
  });

  const handoffs = eventLog.query({ runId: "trace-handoff", eventType: "handoff" });
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0]?.event.type, "handoff");
});

test("runPipelineDAGLoop dispatches ready steps over the MessageBus when dispatch=event-driven", async () => {
  const { InMemoryMessageBus } = await import("../../src/orchestration/bus.ts");
  const bus = new InMemoryMessageBus();
  const calls: string[] = [];
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      calls.push(`${stepName}@${ctx.round}`);
      const isReview = stepName === "review";
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response: {
          kind: "text",
          content: isReview ? "VERDICT: APPROVED" : "done",
          code: "done",
          explanation: "",
          model: "mock",
        },
        ...(isReview ? { verdict: { approved: true, feedback: "" } } : {}),
      };
    },
  } as const;

  const cfg = makeConfig();
  cfg.orchestration = { mode: "dag", dispatch: "event-driven" };
  const state = emptyRunState();
  const result = await runPipelineDAGLoop({
    runtimeConfig: cfg,
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-event-driven",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-event-driven",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    messageBus: bus,
  });

  assert.equal(result.finalStatus, "approved");
  assert.deepEqual(calls, ["generate@1", "review@1"]);
  const delegations = bus.query({ type: "task_delegation" });
  const reports = bus.query({ type: "result_report" });
  assert.equal(delegations.length, 2);
  assert.equal(reports.length, 2);
  assert.deepEqual(
    delegations.map((m) => m.correlationId).sort(),
    ["trace-event-driven:1:generate", "trace-event-driven:1:review"],
  );
  assert.deepEqual(
    delegations.map((m) => m.to),
    [agentId("generate"), agentId("review")],
  );
});

test("runPipelineDAGLoop event-driven keeps recovery semantics for failed steps", async () => {
  const { InMemoryMessageBus } = await import("../../src/orchestration/bus.ts");
  const bus = new InMemoryMessageBus();
  const calls: string[] = [];
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      calls.push(`${stepName}@${ctx.round}`);
      if (stepName === "generate" && ctx.round === 1) {
        return failedOutcome(stepName, ctx.round, "transient");
      }
      const isReview = stepName === "review";
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response: {
          kind: "text",
          content: isReview ? "VERDICT: APPROVED" : "done",
          code: "done",
          explanation: "",
          model: "mock",
        },
        ...(isReview ? { verdict: { approved: true, feedback: "" } } : {}),
      };
    },
  } as const;

  const cfg = makeConfig();
  cfg.orchestration = { mode: "dag", dispatch: "event-driven" };
  const state = emptyRunState();
  const result = await runPipelineDAGLoop({
    runtimeConfig: cfg,
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-event-driven-recovery",
    startRound: 1,
    maxRounds: 2,
    reviewStepName: "review",
    traceId: "trace-event-driven-recovery",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    orchestrator: new DAGOrchestrator(cfg.pipeline, 2, cfg),
    orchestrationContext: {
      runId: "run-event-driven-recovery",
      sessionId: "session-event-driven-recovery",
      steps: ["generate", "review"],
      assignments: new Map([
        ["generate", agentId("generate")],
        ["review", agentId("review")],
      ]),
      results: new Map(),
      round: 1,
      sharedKnowledge: {},
    },
    messageBus: bus,
  });

  assert.equal(result.finalStatus, "approved");
  assert.deepEqual(calls, ["generate@1", "generate@2", "review@2"]);
  const reports = bus.query({ type: "result_report" });
  assert.equal(reports.length, 3);
  assert.deepEqual(
    reports.map((m) => m.correlationId).sort(),
    [
      "trace-event-driven-recovery:1:generate",
      "trace-event-driven-recovery:2:generate",
      "trace-event-driven-recovery:2:review",
    ],
  );
  const firstGenerate = reports.find(
    (m) => m.type === "result_report" && m.payload.stepName === "generate",
  );
  assert.ok(firstGenerate && firstGenerate.type === "result_report");
  assert.equal(firstGenerate.payload.success, false);
});

test("runPipelineDAGLoop stops on no-progress at the round boundary (loop control)", async () => {
  const calls: string[] = [];
  const stepRunner = {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      calls.push(`${stepName}@${ctx.round}`);
      if (stepName === "generate") {
        const response = {
          kind: "text" as const,
          content: "identical output",
          code: "identical output",
          explanation: "",
          model: "mock",
        };
        return {
          stepName,
          usedProvider: "mock",
          upgraded: false,
          durationMs: 1,
          trace: makeTrace(stepName, ctx.round),
          response,
          candidateSnapshot: { code: "identical output", isAgent: false },
        };
      }
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response: {
          kind: "text",
          content: "VERDICT: NEEDS_REVISION: same feedback",
          code: "",
          explanation: "",
          model: "mock",
        },
        verdict: { approved: false, feedback: "same feedback" },
      };
    },
  } as const;

  const state = emptyRunState();
  const { InMemoryEventLog } = await import("../../src/orchestration/event-log.ts");
  const eventLog = new InMemoryEventLog();
  const result = await runPipelineDAGLoop({
    runtimeConfig: makeConfig(),
    stepRunner: stepRunner as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "session-loop-stall",
    startRound: 1,
    maxRounds: 4,
    reviewStepName: "review",
    traceId: "trace-loop-stall",
    prompt: "implement feature",
    onRoundComplete: async () => {},
    eventLog,
  });

  // Round 1 records the fingerprint; round 2 repeats the identical state → stop_loop,
  // so rounds 3/4 are never spent.
  assert.equal(result.finalStatus, "max_rounds");
  assert.equal(result.completedRounds, 2);
  assert.deepEqual(calls, ["generate@1", "review@1", "generate@2", "review@2"]);
  assert.equal(state.lastReviewFeedback, "same feedback");
  const decisions = eventLog.query({ runId: "trace-loop-stall", eventType: "loop_control" });
  assert.equal(decisions.length, 1);
  const decisionEvent = decisions[0]?.event;
  assert.ok(decisionEvent && decisionEvent.type === "loop_control");
  assert.equal(decisionEvent.action, "stop_loop");
  assert.equal(decisionEvent.rule, "no-progress");
  assert.equal(decisionEvent.round, 2);
});
