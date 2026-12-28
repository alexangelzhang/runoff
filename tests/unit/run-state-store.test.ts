import assert from "node:assert/strict";
import test from "node:test";
import { emptyCandidate } from "../../src/core/candidate.ts";
import {
  PipelineRunStateStore,
  type MutablePipelineRunState,
} from "../../src/orchestration/run-state-store.ts";
import { SharedContext } from "../../src/orchestration/shared-context.ts";
import { agentId } from "../../src/orchestration/multi-agent-types.ts";

function makeState(): MutablePipelineRunState {
  return {
    stepResults: {},
    stepTraces: [],
    globalKnowledge: {},
    candidate: emptyCandidate(),
    approved: false,
    lastReviewFeedback: "",
  };
}

test("beginStep transitions queued → running and records the round", () => {
  const store = new PipelineRunStateStore(makeState());
  const { prior, fromStatus } = store.beginStep("generate", 1);
  assert.equal(prior, undefined);
  assert.equal(fromStatus, "queued");
  assert.equal(store.snapshot.stepResults.generate?.status, "running");
  assert.equal(store.snapshot.stepResults.generate?.round, 1);
});

test("beginStep reruns a failed step in a new round (failed → running)", () => {
  const store = new PipelineRunStateStore(makeState());
  store.snapshot.stepResults.generate = { status: "failed", round: 1, error: "boom" };
  const { prior, fromStatus } = store.beginStep("generate", 2);
  assert.equal(prior?.status, "failed");
  assert.equal(fromStatus, "failed");
  assert.equal(store.snapshot.stepResults.generate?.status, "running");
  assert.equal(store.snapshot.stepResults.generate?.round, 2);
});

test("beginStep leaves a completed step in the same round untouched", () => {
  const store = new PipelineRunStateStore(makeState());
  store.snapshot.stepResults.generate = { status: "success", round: 1 };
  const { fromStatus } = store.beginStep("generate", 1);
  assert.equal(fromStatus, "success");
  assert.equal(store.snapshot.stepResults.generate?.status, "success");
});

test("applyStepResult validates step status transitions", () => {
  const store = new PipelineRunStateStore(makeState());
  store.beginStep("generate", 1);
  store.applyStepResult("generate", { status: "success", round: 1 });
  assert.equal(store.snapshot.stepResults.generate?.status, "success");
  assert.throws(
    () => store.applyStepResult("generate", { status: "running", round: 1 }),
    /Invalid step status transition/,
  );
});

test("applyStepResult allows running → skipped (recovery skip)", () => {
  const store = new PipelineRunStateStore(makeState());
  store.beginStep("generate", 1);
  store.applyStepResult("generate", { status: "skipped", round: 1, reason: "skipped by orchestrator" });
  assert.equal(store.snapshot.stepResults.generate?.status, "skipped");
});

test("mergeKnowledge mutates globalKnowledge in place so live references stay in sync", () => {
  const store = new PipelineRunStateStore(makeState());
  const before = store.globalKnowledge;
  store.mergeKnowledge({ review: "needs revision" });
  assert.equal(store.globalKnowledge, before);
  assert.equal(store.snapshot.globalKnowledge.review, "needs revision");
});

test("recordStepFailure increments per-step 1-based attempt counters", () => {
  const store = new PipelineRunStateStore(makeState());
  assert.equal(store.recordStepFailure("generate"), 1);
  assert.equal(store.recordStepFailure("generate"), 2);
  assert.equal(store.recordStepFailure("review"), 1);
});

test("beginRound resets shared context and race leftovers", () => {
  const store = new PipelineRunStateStore(makeState());
  const previous = new SharedContext();
  store.snapshot.sharedContext = previous;
  store.snapshot.pendingCandidateTraceId = "trace-x";
  store.snapshot.candidateSnapshots = [];
  store.beginRound();
  assert.notEqual(store.snapshot.sharedContext, previous);
  assert.ok(store.snapshot.sharedContext instanceof SharedContext);
  assert.equal(store.snapshot.pendingCandidateTraceId, undefined);
  assert.equal(store.snapshot.candidateSnapshots, undefined);
});

test("setReviewOutcome writes approval flag and feedback together", () => {
  const store = new PipelineRunStateStore(makeState());
  store.setReviewOutcome(false, "fix edge cases");
  assert.equal(store.approved, false);
  assert.equal(store.lastReviewFeedback, "fix edge cases");
  store.setReviewOutcome(true, "");
  assert.equal(store.approved, true);
  assert.equal(store.lastReviewFeedback, "");
});

test("setAgentOverride merges overrides without dropping earlier steps", () => {
  const store = new PipelineRunStateStore(makeState());
  store.setAgentOverride("generate", agentId("fallback-a"));
  store.setAgentOverride("review", agentId("fallback-b"));
  assert.deepEqual(store.snapshot.pendingAgentOverrides, {
    generate: agentId("fallback-a"),
    review: agentId("fallback-b"),
  });
});

test("setLastRetryFailure / clearRetryFailure toggle the retry context", () => {
  const store = new PipelineRunStateStore(makeState());
  store.setLastRetryFailure({ reason: "provider_error", error: "timeout", provider: "mock" });
  assert.equal(store.snapshot.lastRetryFailure?.reason, "provider_error");
  store.clearRetryFailure();
  assert.equal(store.snapshot.lastRetryFailure, undefined);
});

test("ensureCompletionContract seeds only when state has none", () => {
  const store = new PipelineRunStateStore(makeState());
  const first = {
    schemaVersion: 1 as const,
    sessionId: "s1",
    specSummary: "spec",
    assertions: [],
    assertionCount: 0,
  };
  store.ensureCompletionContract(first);
  assert.equal(store.snapshot.completionContract, first);
  store.ensureCompletionContract({ ...first, sessionId: "s2" });
  assert.equal(store.snapshot.completionContract, first);
});
