import assert from "node:assert/strict";
import test from "node:test";
import { agentId } from "../../src/orchestration/multi-agent-types.ts";
import { InMemoryEventLog } from "../../src/orchestration/event-log.ts";
import {
  enrichTraceWithEventLog,
  replayRunFromEventLog,
} from "../../src/orchestration/replay.ts";
import type { PipelineTrace } from "../../src/observability/trace.ts";

const A = agentId("worker");

test("replayRunFromEventLog preserves order and counts", () => {
  const log = new InMemoryEventLog();
  const runId = "run-replay";
  for (let i = 0; i < 50; i++) {
    log.append(runId, { type: "step_started", agentId: A, stepId: `s${i}` });
    log.append(runId, { type: "step_finished", agentId: A, stepId: `s${i}`, ok: true, durationMs: 10 });
  }
  log.append(runId, { type: "handoff", from: A, to: agentId("reviewer"), reason: "review" });

  const { records, summary } = replayRunFromEventLog(log, runId);
  assert.equal(records.length, 101);
  assert.equal(summary.stepStarted, 50);
  assert.equal(summary.stepFinished, 50);
  assert.equal(summary.handoffs, 1);
  assert.equal(records[0]!.seq, 1);
  assert.equal(records[records.length - 1]!.seq, 101);
});

test("enrichTraceWithEventLog attaches orchestrationEvents", () => {
  const log = new InMemoryEventLog();
  const runId = "t1";
  log.append(runId, { type: "plan_created", agentId: agentId("orchestrator"), steps: ["a", "b"] });
  log.append(runId, { type: "step_started", agentId: A, stepId: "a" });

  const base: PipelineTrace = {
    id: runId,
    prompt: "p",
    promptLength: 1,
    mode: "pipeline",
    steps: [],
    totalRounds: 0,
    finalStatus: "running",
    totalDurationMs: 0,
    hasVerifyResults: false,
    timestamp: new Date().toISOString(),
  };

  const enriched = enrichTraceWithEventLog(base, log, runId);
  assert.equal(enriched.orchestrationEvents?.length, 2);
  assert.equal(enriched.orchestrationEvents?.[0]?.type, "plan_created");
});

test("event log entries carry schemaVersion 1", () => {
  const log = new InMemoryEventLog();
  log.append("run-schema", { type: "step_started", agentId: A, stepId: "a" });
  const [entry] = log.replay("run-schema");
  assert.equal(entry?.schemaVersion, 1);
});

test("reconstructRunStateFromEventLog rebuilds step outcomes from step_finished events", async () => {
  const { reconstructRunStateFromEventLog } = await import("../../src/orchestration/replay.ts");
  const log = new InMemoryEventLog();
  const runId = "run-reconstruct";
  log.append(runId, { type: "plan_created", agentId: agentId("orchestrator"), steps: ["generate", "review"] });
  log.append(runId, {
    type: "step_finished",
    agentId: A,
    stepId: "generate",
    ok: true,
    durationMs: 12,
    round: 1,
    status: "success",
  });
  log.append(runId, {
    type: "step_finished",
    agentId: A,
    stepId: "review",
    ok: false,
    durationMs: 5,
    round: 1,
    status: "failed",
    error: "VERDICT: NEEDS_REVISION",
  });
  log.append(runId, {
    type: "step_finished",
    agentId: A,
    stepId: "generate",
    ok: true,
    durationMs: 9,
    round: 2,
    status: "success",
  });
  log.append(runId, {
    type: "plan_revision",
    agentId: agentId("orchestrator"),
    steps: ["generate", "review"],
    trigger: "review_revision",
  });

  const replayed = reconstructRunStateFromEventLog(log, runId);
  assert.equal(replayed.eventCount, 5);
  assert.equal(replayed.lastSeq, 5);
  assert.equal(replayed.planCreated, 1);
  assert.equal(replayed.planRevisions.length, 1);
  assert.equal(replayed.planRevisions[0]?.trigger, "review_revision");

  assert.equal(replayed.steps.generate?.status, "success");
  assert.equal(replayed.steps.generate?.round, 2);
  assert.equal(replayed.steps.review?.status, "failed");
  assert.equal(replayed.steps.review?.error, "VERDICT: NEEDS_REVISION");
});

test("reconstructRunStateFromEventLog falls back to ok when status is absent", async () => {
  const { reconstructRunStateFromEventLog } = await import("../../src/orchestration/replay.ts");
  const log = new InMemoryEventLog();
  log.append("run-legacy", {
    type: "step_finished",
    agentId: A,
    stepId: "generate",
    ok: false,
    durationMs: 3,
  });
  const replayed = reconstructRunStateFromEventLog(log, "run-legacy");
  assert.equal(replayed.steps.generate?.status, "failed");
  assert.equal(replayed.steps.generate?.round, undefined);
});

test("diffReplayedStepState reports drift between event log and checkpoint", async () => {
  const {
    reconstructRunStateFromEventLog,
    diffReplayedStepState,
  } = await import("../../src/orchestration/replay.ts");
  const log = new InMemoryEventLog();
  log.append("run-drift", {
    type: "step_finished",
    agentId: A,
    stepId: "generate",
    ok: true,
    round: 1,
    status: "success",
  });
  log.append("run-drift", {
    type: "step_finished",
    agentId: A,
    stepId: "review",
    ok: true,
    round: 1,
    status: "success",
  });

  const replayed = reconstructRunStateFromEventLog(log, "run-drift");
  const drift = diffReplayedStepState(replayed, {
    generate: { status: "success", round: 1 },
    review: { status: "failed", round: 1 },
    extra: { status: "success", round: 1 },
  });
  assert.deepEqual(
    drift.map((d) => `${d.stepName}:${d.replayStatus}->${d.checkpointStatus}`).sort(),
    ["extra:unknown->success", "review:success->failed"],
  );

  const noDrift = diffReplayedStepState(replayed, {
    generate: { status: "success", round: 1 },
    review: { status: "success", round: 1 },
  });
  assert.deepEqual(noDrift, []);
});

test("task dispatch and loop control events round-trip through replay", async () => {
  const {
    reconstructRunStateFromEventLog,
    replayRunFromEventLog,
  } = await import("../../src/orchestration/replay.ts");
  const log = new InMemoryEventLog();
  const runId = "run-task-events";
  const taskId = `${runId}:1:generate`;
  log.append(runId, {
    type: "task_dispatched",
    taskId,
    agentId: A,
    stepId: "generate",
    round: 1,
  });
  log.append(runId, {
    type: "task_completed",
    taskId,
    agentId: A,
    stepId: "generate",
    ok: true,
    status: "success",
    durationMs: 10,
  });
  log.append(runId, {
    type: "loop_control",
    agentId: agentId("orchestrator"),
    action: "stop_loop",
    rule: "no-progress",
    reason: "fingerprint unchanged",
    round: 2,
  });

  const replayed = reconstructRunStateFromEventLog(log, runId);
  assert.equal(replayed.tasks[taskId]?.status, "completed");
  assert.equal(replayed.tasks[taskId]?.ok, true);
  assert.equal(replayed.tasks[taskId]?.round, 1);
  assert.ok((replayed.tasks[taskId]?.completedSeq ?? 0) > (replayed.tasks[taskId]?.dispatchedSeq ?? 0));
  assert.deepEqual(
    replayed.loopControls.map((decision) => [decision.action, decision.rule, decision.round]),
    [["stop_loop", "no-progress", 2]],
  );

  const { summary, records } = replayRunFromEventLog(log, runId);
  assert.equal(summary.taskDispatched, 1);
  assert.equal(summary.taskCompleted, 1);
  assert.equal(summary.loopControls, 1);
  assert.equal(records.length, 3);
  assert.equal(records[0]?.type, "task_dispatched");
  assert.deepEqual(records[2]?.detail, {
    agentId: agentId("orchestrator"),
    action: "stop_loop",
    rule: "no-progress",
    reason: "fingerprint unchanged",
    round: 2,
  });
});
