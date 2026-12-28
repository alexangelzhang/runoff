import assert from "node:assert/strict";
import test from "node:test";
import type { StepResult } from "../../src/core/state.ts";
import { createReviewVerdictVerifier } from "../../src/verification/builtin/review-verdict.ts";

function runWithReview(stepResult: StepResult | undefined) {
  const verifier = createReviewVerdictVerifier({ id: "review" });
  return verifier.run({
    runId: "r",
    change: {},
    reviewStepName: "review",
    stepResults: stepResult ? { review: stepResult } : {},
  });
}

test("review-verdict passes when the review step approved", async () => {
  const result = await runWithReview({
    status: "success",
    explanation: "VERDICT: APPROVED",
  });
  assert.equal(result.verdict, "pass");
});

test("review-verdict fails when the review step asked for revision", async () => {
  const result = await runWithReview({
    status: "success",
    explanation: "VERDICT: NEEDS_REVISION: missing unit test",
  });
  assert.equal(result.verdict, "fail");
  assert.match(result.checks[0]?.detail ?? "", /missing unit test/);
});

test("review-verdict fails unstructured review text that mentions NEEDS_REVISION", async () => {
  const result = await runWithReview({
    status: "success",
    explanation: "The implementation NEEDS_REVISION before merging.",
  });
  assert.equal(result.verdict, "fail");
});

test("review-verdict skips unparseable review text and empty output", async () => {
  const unstructured = await runWithReview({
    status: "success",
    explanation: "Looks fine to me.",
  });
  assert.equal(unstructured.verdict, "skip");
  assert.equal(unstructured.checks[0]?.detail, "verdict-unparseable");

  const empty = await runWithReview({ status: "success" });
  assert.equal(empty.verdict, "skip");
});

test("review-verdict skips when there is no review step result", async () => {
  const result = await runWithReview(undefined);
  assert.equal(result.verdict, "skip");
});
