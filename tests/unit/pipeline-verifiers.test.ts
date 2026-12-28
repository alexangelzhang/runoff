import assert from "node:assert/strict";
import test from "node:test";
import { emptyCandidate } from "../../src/core/candidate.ts";
import type { PipelineConfig, VerifierConfigEntry } from "../../src/core/config.ts";
import { runPipelineExecution } from "../../src/orchestration/pipeline-execution.ts";
import { CostTracker } from "../../src/routing/pricing.ts";
import type { StepResult } from "../../src/core/state.ts";
import type { SchedulerContext, StepOutcome } from "../../src/orchestration/step-execution.ts";

function makeConfig(verifiers?: VerifierConfigEntry[]): PipelineConfig {
  return {
    providers: { mock: { type: "mock" } },
    pipeline: {
      generate: ["mock"],
      review: ["mock", "generate"],
    },
    retry: { maxRounds: 1, reviewStep: "review" },
    ...(verifiers ? { completion: { verifiers } } : {}),
  };
}

function makeTrace(stepName: string, round: number) {
  return { name: stepName, provider: "mock", durationMs: 1, round };
}

function buildStepRunner(calls: string[]) {
  return {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      calls.push(`${stepName}@${ctx.round}`);
      if (stepName === "generate") {
        return {
          stepName,
          usedProvider: "mock",
          upgraded: false,
          durationMs: 1,
          trace: makeTrace(stepName, ctx.round),
          response: {
            kind: "text",
            content: "code",
            code: "code",
            explanation: "",
            model: "mock",
          },
          candidateSnapshot: { code: "code", isAgent: false },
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
          content: "VERDICT: APPROVED",
          code: "",
          explanation: "",
          model: "mock",
        },
        verdict: { approved: true, feedback: "" },
      };
    },
  } as const;
}

function makeState() {
  return {
    stepResults: {} as Record<string, StepResult>,
    stepTraces: [],
    globalKnowledge: {},
    candidate: emptyCandidate(),
    approved: false,
    lastReviewFeedback: "",
  };
}

test("runPipelineExecution without completion.verifiers keeps legacy behavior", async () => {
  const calls: string[] = [];
  const state = makeState();
  const result = await runPipelineExecution({
    runtimeConfig: makeConfig(),
    stepRunner: buildStepRunner(calls) as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "sess-verifier-legacy",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-verifier-legacy",
    prompt: "p",
    workDir: process.cwd(),
    onRoundComplete: async () => {},
  });

  assert.equal(result.finalStatus, "approved");
  assert.equal(result.acceptance, undefined);
  assert.equal(result.verifierResults, undefined);
  assert.equal(state.verifierResults, undefined);
});

test("runPipelineExecution passes a required hard command verifier and records acceptance", async () => {
  const calls: string[] = [];
  const state = makeState();
  const result = await runPipelineExecution({
    runtimeConfig: makeConfig([{ id: "gate", type: "command", command: "exit 0", required: true }]),
    stepRunner: buildStepRunner(calls) as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "sess-verifier-pass",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-verifier-pass",
    prompt: "p",
    workDir: process.cwd(),
    onRoundComplete: async () => {},
  });

  assert.equal(result.finalStatus, "approved");
  assert.equal(result.verifierResults?.length, 1);
  assert.equal(result.verifierResults?.[0]?.verdict, "pass");
  assert.equal(result.acceptance?.outcome, "accept");
  assert.equal(result.acceptance?.authority, "hard-verifier");
  assert.equal(state.verifierResults?.length, 1);
  assert.equal(state.acceptance?.outcome, "accept");
});

test("runPipelineExecution rejects the run when a required hard verifier fails", async () => {
  const calls: string[] = [];
  const state = makeState();
  const result = await runPipelineExecution({
    runtimeConfig: makeConfig([{ id: "gate", type: "command", command: "exit 1", required: true }]),
    stepRunner: buildStepRunner(calls) as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "sess-verifier-reject",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-verifier-reject",
    prompt: "p",
    workDir: process.cwd(),
    onRoundComplete: async () => {},
  });

  assert.equal(result.finalStatus, "failed");
  assert.equal(result.acceptance?.outcome, "reject");
  assert.equal(result.acceptance?.authority, "hard-verifier");
  assert.match(result.acceptance?.reasons.join(" ") ?? "", /hard verifier gate failed/);
});

test("runPipelineExecution parks a soft verifier failure at awaiting_approval (needs_human)", async () => {
  const calls: string[] = [];
  const state = makeState();
  const result = await runPipelineExecution({
    runtimeConfig: makeConfig([{ id: "soft", type: "command", command: "exit 1" }]),
    stepRunner: buildStepRunner(calls) as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "sess-verifier-soft",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-verifier-soft",
    prompt: "p",
    workDir: process.cwd(),
    onRoundComplete: async () => {},
  });

  assert.equal(result.finalStatus, "awaiting_approval");
  assert.equal(result.acceptance?.outcome, "needs_human");
  assert.equal(result.acceptance?.authority, "soft-veto");
  assert.equal(state.acceptance?.outcome, "needs_human");
});

test("runPipelineExecution parks a hard inconclusive verifier at awaiting_approval", async () => {
  const calls: string[] = [];
  const state = makeState();
  const result = await runPipelineExecution({
    runtimeConfig: makeConfig([
      { id: "slow", type: "command", command: "sleep 5", timeoutMs: 100, required: true },
    ]),
    stepRunner: buildStepRunner(calls) as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "sess-verifier-inconclusive",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-verifier-inconclusive",
    prompt: "p",
    workDir: process.cwd(),
    onRoundComplete: async () => {},
  });

  assert.equal(result.finalStatus, "awaiting_approval");
  assert.equal(result.acceptance?.outcome, "inconclusive");
  assert.equal(result.acceptance?.authority, "hard-verifier");
});

test("runPipelineExecution treats a hard skip (syntax on a non-file change) as no acceptance input", async () => {
  const calls: string[] = [];
  const state = makeState();
  const result = await runPipelineExecution({
    runtimeConfig: makeConfig([{ id: "syntax", type: "syntax", required: true }]),
    stepRunner: buildStepRunner(calls) as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "sess-verifier-skip",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-verifier-skip",
    prompt: "p",
    workDir: process.cwd(),
    onRoundComplete: async () => {},
  });

  assert.equal(result.finalStatus, "approved");
  assert.equal(result.acceptance?.outcome, "accept");
  assert.equal(result.acceptance?.authority, "none");
});
