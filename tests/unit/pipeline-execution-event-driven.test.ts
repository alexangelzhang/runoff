import assert from "node:assert/strict";
import test from "node:test";
import { emptyCandidate } from "../../src/core/candidate.ts";
import type { PipelineConfig } from "../../src/core/config.ts";
import { runPipelineExecution } from "../../src/orchestration/pipeline-execution.ts";
import { InMemoryMessageBus } from "../../src/orchestration/bus.ts";
import { agentId } from "../../src/orchestration/multi-agent-types.ts";
import { CostTracker } from "../../src/routing/pricing.ts";
import type { StepResult } from "../../src/core/state.ts";
import type { SchedulerContext, StepOutcome } from "../../src/orchestration/step-execution.ts";

function makeConfig(dispatch?: "direct" | "event-driven"): PipelineConfig {
  return {
    providers: { mock: { type: "mock" } },
    pipeline: {
      generate: ["mock"],
      review: ["mock", "generate"],
    },
    retry: { maxRounds: 1, reviewStep: "review" },
    ...(dispatch ? { orchestration: { mode: "dag", dispatch } } : {}),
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
        const response = {
          kind: "text" as const,
          content: "code",
          code: "code",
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

test("runPipelineExecution dispatches steps through the MessageBus in event-driven mode", async () => {
  const bus = new InMemoryMessageBus();
  const calls: string[] = [];
  const state = makeState();
  const result = await runPipelineExecution({
    runtimeConfig: makeConfig("event-driven"),
    stepRunner: buildStepRunner(calls) as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "sess-ed",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-ed",
    prompt: "p",
    onRoundComplete: async () => {},
    messageBus: bus,
  });

  assert.equal(result.finalStatus, "approved");
  assert.deepEqual(calls, ["generate@1", "review@1"]);
  const delegations = bus.query({ type: "task_delegation" });
  assert.deepEqual(
    delegations.map((m) => m.to),
    [agentId("generate"), agentId("review")],
  );
  assert.equal(bus.query({ type: "result_report" }).length, 2);
});

test("runPipelineExecution keeps the direct path (no bus traffic) when dispatch is default", async () => {
  const bus = new InMemoryMessageBus();
  const calls: string[] = [];
  const state = makeState();
  const result = await runPipelineExecution({
    runtimeConfig: makeConfig(),
    stepRunner: buildStepRunner(calls) as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "sess-direct",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-direct",
    prompt: "p",
    onRoundComplete: async () => {},
    messageBus: bus,
  });

  assert.equal(result.finalStatus, "approved");
  assert.deepEqual(calls, ["generate@1", "review@1"]);
  assert.equal(bus.messageCount, 0);
});
