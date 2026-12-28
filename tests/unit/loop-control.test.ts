import assert from "node:assert/strict";
import test from "node:test";
import type { ContractAssertionCoverage, StepResult } from "../../src/core/state.ts";
import {
  computeLoopFingerprint,
  evaluateLoopControl,
  type LoopControlContext,
} from "../../src/orchestration/loop-control.ts";

const ok: StepResult = { status: "success", round: 1 };
const failed: StepResult = { status: "failed", round: 1, error: "boom" };

test("human gate statuses escalate to human", () => {
  for (const status of [
    "awaiting_approval",
    "awaiting_plan_approval",
    "awaiting_judge",
    "needs_clarification",
  ] as const) {
    const decision = evaluateLoopControl({ status, stepResults: {} });
    assert.equal(decision.action, "escalate_human");
    assert.equal(decision.rule, "human-gate");
    assert.ok(decision.evidenceRefs.includes(`status=${status}`));
  }
});

test("terminal statuses stop the loop", () => {
  for (const status of ["failed", "aborted", "max_rounds"] as const) {
    const decision = evaluateLoopControl({ status, stepResults: {} });
    assert.equal(decision.action, "stop_loop");
    assert.equal(decision.rule, "terminal-status");
  }
});

test("approved pipeline continues (host may schedule the next tick)", () => {
  const decision = evaluateLoopControl({ status: "approved", stepResults: { generate: ok } });
  assert.equal(decision.action, "continue");
  assert.equal(decision.rule, "approved");
});

test("running with no previous fingerprint continues", () => {
  const decision = evaluateLoopControl({ status: "running", round: 1, stepResults: { generate: ok } });
  assert.equal(decision.action, "continue");
  assert.equal(decision.rule, "default-continue");
});

test("no-progress: identical fingerprint across rounds stops the loop", () => {
  const context: LoopControlContext = {
    status: "running",
    round: 2,
    maxRounds: 4,
    stepResults: { generate: ok },
    lastReviewFeedback: "fix the edge case",
    candidate: { code: "same-output", isAgent: false },
  };
  const previousFingerprint = computeLoopFingerprint(context);
  const decision = evaluateLoopControl({ ...context, previousFingerprint });
  assert.equal(decision.action, "stop_loop");
  assert.equal(decision.rule, "no-progress");
  assert.ok(decision.evidenceRefs.includes("loop.fingerprint"));
  assert.equal(decision.fingerprint, previousFingerprint);
});

test("changed candidate, feedback, status or coverage counts as progress", () => {
  const base: LoopControlContext = {
    status: "running",
    round: 2,
    stepResults: { generate: ok },
    lastReviewFeedback: "fix it",
    candidate: { code: "v1", isAgent: false },
  };
  const previousFingerprint = computeLoopFingerprint(base);

  const changedCandidate = evaluateLoopControl({
    ...base,
    candidate: { code: "v2", isAgent: false },
    previousFingerprint,
  });
  assert.equal(changedCandidate.action, "continue");

  const changedFeedback = evaluateLoopControl({
    ...base,
    lastReviewFeedback: "different feedback",
    previousFingerprint,
  });
  assert.equal(changedFeedback.action, "continue");

  const changedSteps = evaluateLoopControl({
    ...base,
    stepResults: { generate: failed },
    previousFingerprint,
  });
  assert.equal(changedSteps.action, "continue");
});

test("round number is excluded from the fingerprint", () => {
  const a = computeLoopFingerprint({
    stepResults: { generate: { status: "success", round: 1 } },
  });
  const b = computeLoopFingerprint({
    stepResults: { generate: { status: "success", round: 9 } },
  });
  assert.equal(a, b);
  assert.notEqual(
    computeLoopFingerprint({ stepResults: { generate: { status: "success", round: 1 }, review: { status: "success", round: 1 } } }),
    computeLoopFingerprint({ stepResults: { generate: { status: "success", round: 1 } } }),
  );
});

test("contract coverage is part of the progress fingerprint", () => {
  const coverage = (fail: number): ContractAssertionCoverage => ({
    schemaVersion: 1,
    stepName: "review",
    round: 1,
    verdictApproved: fail === 0,
    mappings: [
      { assertionId: "ac-1", assertion: "A", status: fail === 0 ? "pass" : "fail", evidenceRefs: [] },
    ],
    passCount: fail === 0 ? 1 : 0,
    failCount: fail,
    partialCount: 0,
    unknownCount: 0,
  });
  const a = computeLoopFingerprint({ stepResults: {}, contractCoverage: coverage(1) });
  const b = computeLoopFingerprint({ stepResults: {}, contractCoverage: coverage(0) });
  assert.notEqual(a, b);
});

test("approved beats a repeated fingerprint", () => {
  const base: LoopControlContext = {
    status: "approved",
    stepResults: { generate: ok },
  };
  const previousFingerprint = computeLoopFingerprint(base);
  const decision = evaluateLoopControl({ ...base, previousFingerprint });
  assert.equal(decision.rule, "approved");
  assert.equal(decision.action, "continue");
});

test("custom rules can replace the default policy", () => {
  const decision = evaluateLoopControl(
    { status: "running", stepResults: {} },
    [
      () => ({
        action: "escalate_human",
        rule: "custom-budget",
        reason: "custom rule won",
        evidenceRefs: ["budget=0"],
      }),
    ],
  );
  assert.equal(decision.action, "escalate_human");
  assert.equal(decision.rule, "custom-budget");
  assert.ok(decision.fingerprint.length > 0);
});
