import assert from "node:assert/strict";
import test from "node:test";
import { agentId } from "../../src/orchestration/multi-agent-types.ts";
import {
  mergeRoundControl,
  resolveFailedStepRecovery,
} from "../../src/orchestration/round-control.ts";

const step = "generate";
const current = agentId("generate");

test("mergeRoundControl: end_pipeline beats end_round_retry", () => {
  const merged = mergeRoundControl(
    { kind: "end_round_retry", trigger: "step_failure", stepName: step },
    { kind: "end_pipeline", status: "failed" },
  );
  assert.equal(merged.kind, "end_pipeline");
});

test("resolveFailedStepRecovery skip continues stages", () => {
  const resolved = resolveFailedStepRecovery({
    recovery: { type: "skip", stepName: step, reason: "optional" },
    stepName: step,
    currentAgentId: current,
    round: 1,
    maxRounds: 2,
  });
  assert.equal(resolved.stepStatus, "skipped");
  assert.equal(resolved.roundControl.kind, "continue_stages");
  assert.equal(resolved.clearRetryFailure, true);
});

test("resolveFailedStepRecovery abort fails the pipeline", () => {
  const resolved = resolveFailedStepRecovery({
    recovery: { type: "abort", reason: "hard stop" },
    stepName: step,
    currentAgentId: current,
    round: 1,
    maxRounds: 2,
  });
  assert.equal(resolved.stepStatus, "failed");
  assert.deepEqual(resolved.roundControl, { kind: "end_pipeline", status: "failed" });
  assert.equal(resolved.lastRecovery.reason, "hard stop");
});

test("resolveFailedStepRecovery retry ends the round", () => {
  const resolved = resolveFailedStepRecovery({
    recovery: { type: "retry", stepName: step },
    stepName: step,
    currentAgentId: current,
    round: 1,
    maxRounds: 2,
  });
  assert.equal(resolved.roundControl.kind, "end_round_retry");
  if (resolved.roundControl.kind === "end_round_retry") {
    assert.equal(resolved.roundControl.trigger, "step_failure");
  }
});

test("resolveFailedStepRecovery retry on last round fails the pipeline", () => {
  const resolved = resolveFailedStepRecovery({
    recovery: { type: "retry", stepName: step },
    stepName: step,
    currentAgentId: current,
    round: 2,
    maxRounds: 2,
  });
  assert.deepEqual(resolved.roundControl, { kind: "end_pipeline", status: "failed" });
  assert.match(resolved.lastRecovery.reason ?? "", /last round/);
});

test("resolveFailedStepRecovery same-agent fallback is coerced to retry", () => {
  const resolved = resolveFailedStepRecovery({
    recovery: { type: "fallback", stepName: step, fallbackAgent: current },
    stepName: step,
    currentAgentId: current,
    round: 1,
    maxRounds: 2,
  });
  assert.equal(resolved.lastRecovery.type, "retry");
  assert.equal(resolved.agentOverride, undefined);
  assert.equal(resolved.roundControl.kind, "end_round_retry");
});

test("resolveFailedStepRecovery unregistered fallback aborts", () => {
  const other = agentId("other");
  const resolved = resolveFailedStepRecovery({
    recovery: { type: "fallback", stepName: step, fallbackAgent: other },
    stepName: step,
    currentAgentId: current,
    round: 1,
    maxRounds: 2,
    isAgentRegistered: () => false,
  });
  assert.deepEqual(resolved.roundControl, { kind: "end_pipeline", status: "failed" });
  assert.match(resolved.lastRecovery.reason ?? "", /not registered/);
});

test("resolveFailedStepRecovery registered fallback sets override", () => {
  const other = agentId("other");
  const resolved = resolveFailedStepRecovery({
    recovery: { type: "fallback", stepName: step, fallbackAgent: other },
    stepName: step,
    currentAgentId: current,
    round: 1,
    maxRounds: 2,
    isAgentRegistered: (id) => id === other,
  });
  assert.equal(resolved.lastRecovery.type, "fallback");
  assert.equal(resolved.agentOverride, other);
  assert.equal(resolved.roundControl.kind, "end_round_retry");
});

test("resolveFailedStepRecovery missing recovery aborts", () => {
  const resolved = resolveFailedStepRecovery({
    recovery: undefined,
    stepName: step,
    currentAgentId: current,
    round: 1,
    maxRounds: 2,
  });
  assert.deepEqual(resolved.roundControl, { kind: "end_pipeline", status: "failed" });
});
