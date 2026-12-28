import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcceptanceDecision } from "../../src/verification/acceptance.ts";
import {
  buildVerificationStamp,
  evaluateCommitGate,
  getVerificationStampPath,
  stampStateFromAcceptance,
  writeVerificationStamp,
} from "../../src/verification/stamp.ts";

function acceptance(
  outcome: AcceptanceDecision["outcome"],
  authority: AcceptanceDecision["authority"],
): AcceptanceDecision {
  return {
    schemaVersion: 1,
    outcome,
    authority,
    reasons: [],
    evidenceRefs: [],
    decidedAt: "2026-01-01T00:00:00.000Z",
  };
}

test("stampStateFromAcceptance maps outcome/authority to stamp state", () => {
  assert.equal(stampStateFromAcceptance(undefined), "none");
  assert.equal(stampStateFromAcceptance(acceptance("accept", "hard-verifier")), "verified");
  assert.equal(stampStateFromAcceptance(acceptance("accept", "soft-veto")), "verified");
  assert.equal(stampStateFromAcceptance(acceptance("accept", "human")), "verified");
  assert.equal(stampStateFromAcceptance(acceptance("accept", "none")), "none");
  assert.equal(stampStateFromAcceptance(acceptance("reject", "hard-verifier")), "failed");
  assert.equal(stampStateFromAcceptance(acceptance("needs_human", "soft-veto")), "inconclusive");
  assert.equal(stampStateFromAcceptance(acceptance("inconclusive", "hard-verifier")), "inconclusive");
});

test("buildVerificationStamp carries the mapped state and authority", () => {
  const stamp = buildVerificationStamp({
    runId: "run-1",
    acceptance: acceptance("accept", "hard-verifier"),
    decidedAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(stamp.schemaVersion, 1);
  assert.equal(stamp.state, "verified");
  assert.equal(stamp.authority, "hard-verifier");
  assert.equal(stamp.runId, "run-1");
});

test("commit gate off / observe never change the final status", () => {
  for (const mode of ["off", "observe"] as const) {
    const result = evaluateCommitGate({ mode, finalStatus: "approved", stampState: "none" });
    assert.equal(result.finalStatus, "approved");
    assert.equal(result.blocked, false);
    assert.equal(result.bypassed, false);
  }
});

test("commit gate enforce does not block a verified stamp", () => {
  const result = evaluateCommitGate({ mode: "enforce", finalStatus: "approved", stampState: "verified" });
  assert.equal(result.finalStatus, "approved");
  assert.equal(result.blocked, false);
});

test("commit gate enforce blocks none/inconclusive twice, then bypasses with a recorded flag", () => {
  const first = evaluateCommitGate({ mode: "enforce", finalStatus: "approved", stampState: "none" });
  assert.equal(first.finalStatus, "awaiting_approval");
  assert.equal(first.blocked, true);
  assert.equal(first.commitGate?.blockedCount, 1);

  const second = evaluateCommitGate({
    mode: "enforce",
    finalStatus: "approved",
    stampState: "none",
    commitGate: first.commitGate,
  });
  assert.equal(second.finalStatus, "awaiting_approval");
  assert.equal(second.blocked, true);
  assert.equal(second.commitGate?.blockedCount, 2);

  const third = evaluateCommitGate({
    mode: "enforce",
    finalStatus: "approved",
    stampState: "none",
    commitGate: second.commitGate,
  });
  assert.equal(third.finalStatus, "approved");
  assert.equal(third.blocked, false);
  assert.equal(third.bypassed, true);
  assert.equal(third.commitGate?.gateBypassed, true);

  const inconclusive = evaluateCommitGate({
    mode: "enforce",
    finalStatus: "approved",
    stampState: "inconclusive",
    commitGate: second.commitGate,
  });
  assert.equal(inconclusive.bypassed, true);
  assert.equal(inconclusive.finalStatus, "approved");
});

test("a failed stamp keeps blocking past the bypass count unless explicitly overridden", () => {
  const blocked = evaluateCommitGate({
    mode: "enforce",
    finalStatus: "approved",
    stampState: "failed",
    commitGate: { blockedCount: 2 },
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.finalStatus, "awaiting_approval");
  assert.equal(blocked.bypassed, false);
  assert.equal(blocked.commitGate?.blockedCount, 3);

  const overridden = evaluateCommitGate({
    mode: "enforce",
    finalStatus: "approved",
    stampState: "failed",
    commitGate: blocked.commitGate,
    overrideReason: "operator accepts risk",
  });
  assert.equal(overridden.blocked, false);
  assert.equal(overridden.overridden, true);
  assert.equal(overridden.finalStatus, "approved");
  assert.equal(overridden.commitGate?.overrideReason, "operator accepts risk");
});

test("writeVerificationStamp writes ~/.runoff/verification/<runId>.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "verification-stamp-"));
  const oldHome = process.env.RUNOFF_HOME;
  process.env.RUNOFF_HOME = join(dir, "home");
  try {
    const stamp = buildVerificationStamp({
      runId: "run-stamp",
      acceptance: acceptance("accept", "hard-verifier"),
      decidedAt: "2026-01-01T00:00:00.000Z",
    });
    const path = writeVerificationStamp(stamp);
    assert.equal(path, getVerificationStampPath("run-stamp"));
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { state: string; runId: string };
    assert.equal(parsed.state, "verified");
    assert.equal(parsed.runId, "run-stamp");
  } finally {
    if (oldHome !== undefined) process.env.RUNOFF_HOME = oldHome;
    else delete process.env.RUNOFF_HOME;
    rmSync(dir, { recursive: true, force: true });
  }
});
