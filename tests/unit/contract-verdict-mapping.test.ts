import assert from "node:assert/strict";
import test from "node:test";
import type { CompletionContract } from "../../src/core/state.ts";
import {
  evaluateContractCoverage,
  mapVerdictToContractAssertions,
  parseStructuredAssertionVerdicts,
} from "../../src/orchestration/contract-verdict-mapping.ts";

const contract: CompletionContract = {
  schemaVersion: 1,
  sessionId: "sess-struct",
  specSummary: "Add retry policy",
  assertionCount: 3,
  assertions: [
    { id: "ac-1", assertion: "Must preserve public API", source: "acceptance_criteria", testable: true },
    { id: "ac-2", assertion: "Must add unit test", source: "acceptance_criteria", testable: true },
    { id: "ac-10", assertion: "Must log retry attempts", source: "acceptance_criteria", testable: true },
  ],
};

test("parseStructuredAssertionVerdicts matches ids on token boundaries", () => {
  const text = [
    "CONTRACT_PASS: ac-1",
    "CONTRACT_FAIL: ac-2 missing unit test",
    "CONTRACT_PARTIAL: ac-10",
  ].join("\n");
  const verdicts = parseStructuredAssertionVerdicts(contract.assertions, text);
  assert.equal(verdicts.get("ac-1")?.status, "pass");
  assert.equal(verdicts.get("ac-2")?.status, "fail");
  assert.equal(verdicts.get("ac-10")?.status, "partial");
  assert.match(verdicts.get("ac-2")?.detail ?? "", /CONTRACT_FAIL/);

  // ac-1 must not match inside ac-10.
  const onlyTen = parseStructuredAssertionVerdicts(contract.assertions, "CONTRACT_PASS: ac-10");
  assert.equal(onlyTen.has("ac-1"), false);
  assert.equal(onlyTen.get("ac-10")?.status, "pass");
});

test("structured markers win over text heuristics in coverage mapping", () => {
  const coverage = mapVerdictToContractAssertions({
    contract,
    stepName: "review",
    round: 1,
    verdictApproved: true,
    reviewText: [
      "Overall looks good.",
      "CONTRACT_FAIL: ac-2 unit test was not added",
      "VERDICT: APPROVED",
    ].join("\n"),
  });
  const ac2 = coverage.mappings.find((row) => row.assertionId === "ac-2");
  assert.equal(ac2?.status, "fail");
  assert.match(ac2?.detail ?? "", /Structured marker CONTRACT_FAIL/);
  // Non-marked assertions keep the overall-approval heuristic.
  assert.equal(coverage.mappings.find((row) => row.assertionId === "ac-1")?.status, "pass");
  assert.equal(coverage.failCount, 1);
});

test("later structured markers override earlier ones", () => {
  const coverage = mapVerdictToContractAssertions({
    contract,
    stepName: "review",
    round: 1,
    verdictApproved: false,
    reviewText: "CONTRACT_FAIL: ac-2\nCONTRACT_PASS: ac-2",
  });
  assert.equal(coverage.mappings.find((row) => row.assertionId === "ac-2")?.status, "pass");
});

test("evaluateContractCoverage reports complete coverage", () => {
  const coverage = mapVerdictToContractAssertions({
    contract,
    stepName: "review",
    round: 1,
    verdictApproved: true,
    reviewText: [
      "CONTRACT_PASS: ac-1",
      "CONTRACT_PASS: ac-2",
      "CONTRACT_PASS: ac-10",
    ].join("\n"),
  });
  const evaluation = evaluateContractCoverage(coverage);
  assert.equal(evaluation.complete, true);
  assert.deepEqual(evaluation.failing, []);
  assert.deepEqual(evaluation.partial, []);
  assert.deepEqual(evaluation.unknown, []);
});

test("evaluateContractCoverage reports failing, partial and unknown assertions", () => {
  const coverage = mapVerdictToContractAssertions({
    contract,
    stepName: "review",
    round: 1,
    verdictApproved: false,
    reviewText: [
      "CONTRACT_FAIL: ac-2 missing unit test",
      "CONTRACT_PARTIAL: ac-10",
    ].join("\n"),
  });
  const evaluation = evaluateContractCoverage(coverage);
  assert.equal(evaluation.complete, false);
  assert.deepEqual(evaluation.failing, ["ac-2"]);
  assert.deepEqual(evaluation.partial, ["ac-10"]);
  // ac-1 not cited while verdict is NEEDS_REVISION → unknown.
  assert.deepEqual(evaluation.unknown, ["ac-1"]);
});

test("evaluateContractCoverage treats missing coverage as incomplete", () => {
  const evaluation = evaluateContractCoverage(undefined);
  assert.equal(evaluation.complete, false);
  assert.deepEqual(evaluation.failing, []);
});
