import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryMessageBus } from "../../src/orchestration/bus.ts";
import {
  EventDrivenStepDispatcher,
  dispatchStepsEventDriven,
} from "../../src/orchestration/event-driven-dispatch.ts";
import { agentId } from "../../src/orchestration/multi-agent-types.ts";
import type { StepOutcome } from "../../src/orchestration/step-execution.ts";

function okOutcome(stepName: string, round: number, content = "ok"): StepOutcome {
  return {
    stepName,
    usedProvider: "mock",
    upgraded: false,
    durationMs: 1,
    trace: { name: stepName, provider: "mock", durationMs: 1, round },
    response: {
      kind: "text",
      content,
      code: content,
      explanation: "",
      model: "mock",
    },
  };
}

function failedOutcome(stepName: string, round: number, error = "boom"): StepOutcome {
  return {
    stepName,
    usedProvider: "mock",
    upgraded: false,
    durationMs: 1,
    trace: { name: stepName, provider: "mock", durationMs: 1, round },
    response: {
      kind: "text",
      content: "",
      code: "",
      explanation: "",
      model: "mock",
      failed: true,
      error,
    },
  };
}

test("dispatchStepsEventDriven publishes task_delegation and collects result_report", async () => {
  const bus = new InMemoryMessageBus();
  const executed: string[] = [];
  const result = await dispatchStepsEventDriven({
    bus,
    runId: "run-ed-1",
    round: 1,
    steps: ["generate", "validate"],
    describeTask: (stepName) => ({ prompt: `run ${stepName}`, context: "ctx" }),
    executeStep: async (stepName) => {
      executed.push(stepName);
      return okOutcome(stepName, 1);
    },
  });

  assert.deepEqual(executed.sort(), ["generate", "validate"]);
  assert.deepEqual(result.outcomes.map((o) => o.stepName), ["generate", "validate"]);
  assert.equal(result.dispatched, 2);
  assert.equal(result.reported, 2);

  const delegations = bus.query({ type: "task_delegation" });
  const reports = bus.query({ type: "result_report" });
  assert.equal(delegations.length, 2);
  assert.equal(reports.length, 2);
  // correlationId is the deterministic taskId (`runId:round:step`).
  assert.deepEqual(
    delegations.map((m) => m.correlationId).sort(),
    ["run-ed-1:1:generate", "run-ed-1:1:validate"],
  );

  const delegation = delegations.find((m) => m.to === agentId("generate"));
  assert.ok(delegation && delegation.type === "task_delegation");
  assert.equal(delegation.payload.stepName, "generate");
  assert.equal(delegation.payload.round, 1);
  assert.equal(delegation.payload.prompt, "run generate");
});

test("dispatchStepsEventDriven preserves input step order in outcomes", async () => {
  const bus = new InMemoryMessageBus();
  const result = await dispatchStepsEventDriven({
    bus,
    runId: "run-ed-order",
    round: 1,
    steps: ["slow", "fast"],
    describeTask: (stepName) => ({ prompt: stepName }),
    executeStep: async (stepName) => {
      if (stepName === "slow") await new Promise((r) => setTimeout(r, 15));
      return okOutcome(stepName, 1);
    },
  });
  assert.deepEqual(result.outcomes.map((o) => o.stepName), ["slow", "fast"]);
});

test("dispatchStepsEventDriven runs ready steps concurrently", async () => {
  const bus = new InMemoryMessageBus();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started: string[] = [];
  const pending = dispatchStepsEventDriven({
    bus,
    runId: "run-ed-parallel",
    round: 1,
    steps: ["a", "b"],
    describeTask: (stepName) => ({ prompt: stepName }),
    executeStep: async (stepName) => {
      started.push(stepName);
      if (started.length === 2) release();
      await gate;
      return okOutcome(stepName, 1);
    },
  });
  const result = await pending;
  assert.deepEqual(started.sort(), ["a", "b"]);
  assert.equal(result.outcomes.length, 2);
});

test("dispatchStepsEventDriven reports failed outcomes without rejecting", async () => {
  const bus = new InMemoryMessageBus();
  const result = await dispatchStepsEventDriven({
    bus,
    runId: "run-ed-failed",
    round: 2,
    steps: ["generate"],
    describeTask: () => ({ prompt: "p" }),
    executeStep: async (stepName) => failedOutcome(stepName, 2, "provider down"),
  });
  assert.equal(result.outcomes[0]?.response.failed, true);
  const report = bus.query({ correlationId: "run-ed-failed:2:generate", type: "result_report" })[0];
  assert.ok(report && report.type === "result_report");
  assert.equal(report.payload.success, false);
  assert.equal(report.payload.error, "provider down");
});

test("dispatchStepsEventDriven rethrows executor errors and reports them on the bus", async () => {
  const bus = new InMemoryMessageBus();
  const boom = new Error("kaboom");
  await assert.rejects(
    () =>
      dispatchStepsEventDriven({
        bus,
        runId: "run-ed-error",
        round: 1,
        steps: ["generate"],
        describeTask: () => ({ prompt: "p" }),
        executeStep: async () => {
          throw boom;
        },
      }),
    (err: unknown) => err === boom,
  );
  const report = bus.query({ correlationId: "run-ed-error:1:generate", type: "result_report" })[0];
  assert.ok(report && report.type === "result_report");
  assert.equal(report.payload.success, false);
  assert.match(report.payload.error ?? "", /kaboom/);
});

test("dispatchStepsEventDriven cleans up subscriptions between batches", async () => {
  const bus = new InMemoryMessageBus();
  const executed: string[] = [];
  const runBatch = () =>
    dispatchStepsEventDriven({
      bus,
      runId: "run-ed-cleanup",
      round: 1,
      steps: ["generate"],
      describeTask: () => ({ prompt: "p" }),
      executeStep: async (stepName) => {
        executed.push(stepName);
        return okOutcome(stepName, 1);
      },
    });

  await runBatch();
  await runBatch();
  // Each batch must execute the step exactly once (no stale worker subscriptions firing again).
  assert.deepEqual(executed, ["generate", "generate"]);
});

test("EventDrivenStepDispatcher reuses subscriptions across batches and is idempotent per taskId", async () => {
  const bus = new InMemoryMessageBus();
  const executed: string[] = [];
  const dispatcher = new EventDrivenStepDispatcher({ bus, runId: "run-ed-idem" });
  try {
    const first = await dispatcher.dispatchBatch({
      round: 1,
      steps: ["generate"],
      describeTask: () => ({ prompt: "p" }),
      executeStep: async (stepName) => {
        executed.push(`${stepName}@1`);
        return okOutcome(stepName, 1);
      },
    });
    assert.equal(first.dispatched, 1);
    assert.equal(first.reported, 1);

    // Same (round, step) again: taskId already completed → cached outcome, no re-execution.
    const second = await dispatcher.dispatchBatch({
      round: 1,
      steps: ["generate"],
      describeTask: () => ({ prompt: "p" }),
      executeStep: async (stepName) => {
        executed.push(`${stepName}@duplicate`);
        return okOutcome(stepName, 1);
      },
    });
    assert.equal(second.dispatched, 0);
    assert.equal(second.reported, 0);
    assert.equal(second.outcomes[0]?.stepName, "generate");
    assert.deepEqual(executed, ["generate@1"]);

    // A new round reuses the persisted worker subscription with a new taskId.
    const third = await dispatcher.dispatchBatch({
      round: 2,
      steps: ["generate"],
      describeTask: () => ({ prompt: "p" }),
      executeStep: async (stepName) => {
        executed.push(`${stepName}@2`);
        return okOutcome(stepName, 2);
      },
    });
    assert.equal(third.dispatched, 1);
    assert.deepEqual(executed, ["generate@1", "generate@2"]);
  } finally {
    dispatcher.close();
  }
});

test("EventDrivenStepDispatcher emits task_dispatched and task_completed audit events", async () => {
  const bus = new InMemoryMessageBus();
  const events: Array<{ type: string; taskId?: string; stepId?: string; status?: string }> = [];
  const dispatcher = new EventDrivenStepDispatcher({
    bus,
    runId: "run-ed-audit",
    onEvent: (event) => {
      if (event.type === "task_dispatched") {
        events.push({ type: event.type, taskId: event.taskId, stepId: event.stepId });
      } else if (event.type === "task_completed") {
        events.push({
          type: event.type,
          taskId: event.taskId,
          stepId: event.stepId,
          status: event.status,
        });
      }
    },
  });
  try {
    await dispatcher.dispatchBatch({
      round: 1,
      steps: ["generate"],
      describeTask: () => ({ prompt: "p" }),
      executeStep: async (stepName) => okOutcome(stepName, 1),
    });
  } finally {
    dispatcher.close();
  }
  assert.deepEqual(events, [
    { type: "task_dispatched", taskId: "run-ed-audit:1:generate", stepId: "generate" },
    { type: "task_completed", taskId: "run-ed-audit:1:generate", stepId: "generate", status: "success" },
  ]);
});

test("EventDrivenStepDispatcher.close fails pending tasks and rejects further dispatch", async () => {
  const bus = new InMemoryMessageBus();
  const dispatcher = new EventDrivenStepDispatcher({ bus, runId: "run-ed-close" });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = dispatcher.dispatchBatch({
    round: 1,
    steps: ["generate"],
    describeTask: () => ({ prompt: "p" }),
    executeStep: async (stepName) => {
      await gate;
      return okOutcome(stepName, 1);
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  dispatcher.close();
  await assert.rejects(() => pending, /closed before task run-ed-close:1:generate completed/);
  await assert.rejects(
    () =>
      dispatcher.dispatchBatch({
        round: 2,
        steps: ["generate"],
        describeTask: () => ({ prompt: "p" }),
        executeStep: async (stepName) => okOutcome(stepName, 2),
      }),
    /EventDrivenStepDispatcher is closed/,
  );
  release();
});
