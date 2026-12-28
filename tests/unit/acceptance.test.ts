import assert from "node:assert/strict";
import test from "node:test";
import type { VerifierConfigEntry } from "../../src/core/config.ts";
import type { VerifierResult, VerifierVerdict } from "../../src/verification/types.ts";
import {
  applyHumanAcceptanceDecision,
  evaluateAcceptance,
  isAcceptanceParkedOutcome,
} from "../../src/verification/acceptance.ts";

function result(
  verifierId: string,
  verdict: VerifierVerdict,
  kind: "deterministic" | "llm" = "deterministic",
): VerifierResult {
  return {
    verifierId,
    kind,
    verdict,
    checks: [{ id: verifierId, status: verdict, evidenceRefs: [`check:${verifierId}`] }],
    evidenceRefs: [`check:${verifierId}`],
  };
}

const hardVerifier: VerifierConfigEntry = {
  id: "unit-tests",
  type: "command",
  command: "npm test",
  required: true,
};
const softVerifier: VerifierConfigEntry = { id: "review", type: "review-verdict" };

test("hard fail → reject (hard-verifier)", () => {
  const decision = evaluateAcceptance({
    verifierResults: [result("unit-tests", "fail")],
    verifierConfigs: [hardVerifier],
  });
  assert.equal(decision.outcome, "reject");
  assert.equal(decision.authority, "hard-verifier");
  assert.deepEqual(decision.reasons, ["hard verifier unit-tests failed"]);
  assert.deepEqual(decision.evidenceRefs, ["check:unit-tests"]);
});

test("hard inconclusive → inconclusive (hard-verifier)", () => {
  const decision = evaluateAcceptance({
    verifierResults: [result("unit-tests", "inconclusive")],
    verifierConfigs: [hardVerifier],
  });
  assert.equal(decision.outcome, "inconclusive");
  assert.equal(decision.authority, "hard-verifier");
  assert.deepEqual(decision.reasons, ["hard verifier unit-tests inconclusive"]);
});

test("hard fail wins over hard inconclusive and soft fail", () => {
  const decision = evaluateAcceptance({
    verifierResults: [
      result("unit-tests", "inconclusive"),
      result("review", "fail", "llm"),
      result("unit-tests", "fail"),
    ],
    verifierConfigs: [hardVerifier, softVerifier],
  });
  assert.equal(decision.outcome, "reject");
  assert.equal(decision.authority, "hard-verifier");
});

test("hard skip is not counted as an acceptance input", () => {
  const decision = evaluateAcceptance({
    verifierResults: [result("unit-tests", "skip")],
    verifierConfigs: [hardVerifier],
  });
  assert.equal(decision.outcome, "accept");
  assert.equal(decision.authority, "none");
});

test("soft fail → needs_human (soft-veto)", () => {
  const decision = evaluateAcceptance({
    verifierResults: [result("review", "fail", "llm")],
    verifierConfigs: [softVerifier],
  });
  assert.equal(decision.outcome, "needs_human");
  assert.equal(decision.authority, "soft-veto");
  assert.deepEqual(decision.reasons, ["soft verifier review failed"]);
});

test("llm verifier stays soft even when configured required: true", () => {
  const decision = evaluateAcceptance({
    verifierResults: [result("review", "fail", "llm")],
    verifierConfigs: [{ id: "review", type: "review-verdict", required: true }],
  });
  assert.equal(decision.outcome, "needs_human");
  assert.equal(decision.authority, "soft-veto");

  const passDecision = evaluateAcceptance({
    verifierResults: [result("review", "pass", "llm")],
    verifierConfigs: [{ id: "review", type: "review-verdict", required: true }],
  });
  assert.equal(passDecision.outcome, "accept");
  assert.equal(passDecision.authority, "soft-veto");
});

test("hard pass → accept (hard-verifier); soft-only pass → accept (soft-veto)", () => {
  const hardPass = evaluateAcceptance({
    verifierResults: [result("unit-tests", "pass")],
    verifierConfigs: [hardVerifier],
  });
  assert.equal(hardPass.outcome, "accept");
  assert.equal(hardPass.authority, "hard-verifier");

  const softPass = evaluateAcceptance({
    verifierResults: [result("review", "pass", "llm")],
    verifierConfigs: [softVerifier],
  });
  assert.equal(softPass.outcome, "accept");
  assert.equal(softPass.authority, "soft-veto");
});

test("no verifier results → accept (none)", () => {
  const decision = evaluateAcceptance({ verifierResults: [], verifierConfigs: [] });
  assert.equal(decision.outcome, "accept");
  assert.equal(decision.authority, "none");
});

test("humanDecision approve/reject sets outcome and authority human", () => {
  const configs = [hardVerifier];
  const approve = evaluateAcceptance({
    verifierResults: [result("unit-tests", "inconclusive")],
    verifierConfigs: configs,
    humanDecision: { decision: "approve", decidedAt: "2026-01-01T00:00:00.000Z" },
  });
  assert.equal(approve.outcome, "accept");
  assert.equal(approve.authority, "human");
  assert.equal(approve.humanDecision?.decision, "approve");

  const reject = evaluateAcceptance({
    verifierResults: [],
    verifierConfigs: configs,
    humanDecision: { decision: "reject", decidedAt: "2026-01-01T00:00:00.000Z" },
  });
  assert.equal(reject.outcome, "reject");
  assert.equal(reject.authority, "human");
  assert.equal(reject.humanDecision?.decision, "reject");
});

test("applyHumanAcceptanceDecision records the decision only for parked outcomes", () => {
  const parked = evaluateAcceptance({
    verifierResults: [result("review", "fail", "llm")],
    verifierConfigs: [softVerifier],
  });
  const approved = applyHumanAcceptanceDecision(parked, "approve");
  assert.equal(approved?.outcome, "accept");
  assert.equal(approved?.authority, "human");
  assert.equal(approved?.humanDecision?.decision, "approve");

  const rejected = applyHumanAcceptanceDecision(parked, "reject");
  assert.equal(rejected?.outcome, "reject");
  assert.equal(rejected?.authority, "human");

  const accepted = evaluateAcceptance({
    verifierResults: [result("unit-tests", "pass")],
    verifierConfigs: [hardVerifier],
  });
  assert.equal(applyHumanAcceptanceDecision(accepted, "approve"), undefined);
  assert.equal(applyHumanAcceptanceDecision(undefined, "approve"), undefined);

  assert.equal(isAcceptanceParkedOutcome("needs_human"), true);
  assert.equal(isAcceptanceParkedOutcome("inconclusive"), true);
  assert.equal(isAcceptanceParkedOutcome("accept"), false);
  assert.equal(isAcceptanceParkedOutcome("reject"), false);
});
