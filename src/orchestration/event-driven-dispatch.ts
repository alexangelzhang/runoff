/**
 * Event-driven step dispatch (Watch-style scheduling).
 *
 * Instead of the runner calling step executors directly, the orchestrator
 * publishes one `task_delegation` message per ready step on the MessageBus.
 * Each step's worker subscribes to its own mailbox, executes the step, and
 * replies with a `result_report`. The orchestrator mailbox collects reports and
 * resolves the batch in the original step order; the runner stays the only
 * writer of pipeline state (see `run-state-store.ts`).
 *
 * Durability / idempotency contract:
 * - task identity is deterministic: `taskId = `${runId}:${round}:${stepName}``;
 *   `correlationId` on both `task_delegation` and `result_report` is the taskId;
 * - a taskId executes at most once per dispatcher (duplicate deliveries are
 *   ignored), and a completed taskId returns its cached outcome instead of
 *   re-running the step;
 * - `EventDrivenStepDispatcher` keeps its subscriptions for the whole run
 *   (`close()` unsubscribes and fails any still-pending task).
 *
 * Enabled via `orchestration.dispatch: "event-driven"`. Default is `"direct"`
 * (the synchronous `Promise.all` path), so existing behavior is unchanged.
 */

import type { MessageBus, MessageSubscription } from "./bus.js";
import type { AgentMessage } from "./messages.js";
import type { OrchestrationEvent } from "./multi-agent-types.js";
import { agentId, type AgentId } from "./multi-agent-types.js";
import type { StepOutcome } from "./step-execution.js";

export interface EventDrivenDispatcherOptions {
  bus: MessageBus;
  /** Run identifier used to build deterministic task ids. */
  runId: string;
  /** Sender/recipient identity of the orchestrator mailbox (default: "orchestrator"). */
  orchestratorId?: AgentId;
  /** Optional audit sink for `task_dispatched` / `task_completed` events. */
  onEvent?: (event: OrchestrationEvent) => void;
}

export interface EventDrivenDispatchBatchInput {
  round: number;
  /** Ready steps to dispatch (order preserved in the returned outcomes). */
  steps: string[];
  /** Compact task description placed in the `task_delegation` payload. */
  describeTask: (stepName: string) => { prompt: string; context?: string };
  /** Executes one step (governance + step runner); invoked from the worker subscription. */
  executeStep: (stepName: string) => Promise<StepOutcome>;
}

export interface EventDrivenDispatchResult {
  /** Outcomes ordered like `batch.steps`. */
  outcomes: StepOutcome[];
  /** Number of `task_delegation` messages published in this batch. */
  dispatched: number;
  /** Number of `result_report` messages observed in this batch. */
  reported: number;
}

interface PendingTask {
  taskId: string;
  stepName: string;
  round: number;
  executeStep: () => Promise<StepOutcome>;
  resolve: (outcome: StepOutcome) => void;
  reject: (err: unknown) => void;
}

/**
 * Long-lived dispatcher for one run: one orchestrator mailbox subscription and
 * one persisted worker subscription per step, reused across rounds/batches.
 */
export class EventDrivenStepDispatcher {
  private readonly bus: MessageBus;
  private readonly runId: string;
  private readonly orchestrator: AgentId;
  private readonly onEvent?: (event: OrchestrationEvent) => void;
  private readonly subscriptions = new Map<string, MessageSubscription>();
  private readonly pending = new Map<string, PendingTask>();
  private readonly inFlight = new Set<string>();
  private readonly completedOutcomes = new Map<string, StepOutcome>();
  private readonly failures = new Map<string, unknown>();
  private reportCount = 0;
  private closed = false;

  constructor(options: EventDrivenDispatcherOptions) {
    this.bus = options.bus;
    this.runId = options.runId;
    this.orchestrator = options.orchestratorId ?? agentId("orchestrator");
    this.onEvent = options.onEvent;
    this.subscribeOnce(this.orchestrator, (message) => this.handleOrchestratorMessage(message));
  }

  /** Deterministic task identity (idempotency key) for a round/step pair. */
  taskIdFor(round: number, stepName: string): string {
    return `${this.runId}:${round}:${stepName}`;
  }

  private subscribeOnce(mailbox: AgentId, handler: (message: AgentMessage) => void): void {
    if (this.subscriptions.has(mailbox)) return;
    this.subscriptions.set(mailbox, this.bus.subscribe(mailbox, handler));
  }

  private handleOrchestratorMessage(message: AgentMessage): void {
    if (message.type !== "result_report") return;
    this.reportCount += 1;
    const taskId = message.correlationId;
    if (!taskId) return;
    const task = this.pending.get(taskId);
    if (!task) return;
    const outcome = this.completedOutcomes.get(taskId);
    this.onEvent?.({
      type: "task_completed",
      taskId,
      agentId: agentId(task.stepName),
      stepId: task.stepName,
      ok: message.payload.success,
      status: outcome ? (outcome.response.failed ? "failed" : "success") : "failed",
      durationMs: message.payload.durationMs,
      error: message.payload.error,
    });
    this.pending.delete(taskId);
    this.inFlight.delete(taskId);
    if (outcome) {
      task.resolve(outcome);
      return;
    }
    const failure = this.failures.get(taskId);
    task.reject(
      failure ?? new Error(message.payload.error ?? `Step ${task.stepName} reported failure`),
    );
  }

  private ensureWorkerSubscription(stepName: string): void {
    const worker = agentId(stepName);
    this.subscribeOnce(worker, (message) => {
      if (message.type !== "task_delegation") return;
      const taskId = message.correlationId;
      if (!taskId) return;
      // Duplicate delivery of a finished task: ignore (idempotent consumer).
      if (this.completedOutcomes.has(taskId)) return;
      const task = this.pending.get(taskId);
      if (!task) return;
      if (this.inFlight.has(taskId)) return; // at-most-once execution per taskId
      this.inFlight.add(taskId);
      void (async () => {
        try {
          const outcome = await task.executeStep();
          this.completedOutcomes.set(taskId, outcome);
          this.bus.send({
            type: "result_report",
            from: worker,
            to: this.orchestrator,
            correlationId: taskId,
            payload: {
              stepName,
              success: !outcome.response.failed,
              durationMs: outcome.durationMs,
              error: outcome.response.error,
            },
          });
          // Fallback for buses that do not notify synchronously.
          if (this.pending.has(taskId)) {
            this.pending.delete(taskId);
            this.inFlight.delete(taskId);
            task.resolve(outcome);
          }
        } catch (err: unknown) {
          this.failures.set(taskId, err);
          this.bus.send({
            type: "result_report",
            from: worker,
            to: this.orchestrator,
            correlationId: taskId,
            payload: {
              stepName,
              success: false,
              durationMs: 0,
              error: err instanceof Error ? err.message : String(err),
            },
          });
          if (this.pending.has(taskId)) {
            this.pending.delete(taskId);
            this.inFlight.delete(taskId);
            task.reject(err);
          }
        }
      })();
    });
  }

  /** Dispatch one batch of ready steps over the MessageBus. */
  async dispatchBatch(batch: EventDrivenDispatchBatchInput): Promise<EventDrivenDispatchResult> {
    if (this.closed) throw new Error("EventDrivenStepDispatcher is closed");
    const reportStart = this.reportCount;
    const outcomePromises: Array<Promise<StepOutcome>> = [];
    const toPublish: Array<{ stepName: string; taskId: string }> = [];

    for (const stepName of batch.steps) {
      const taskId = this.taskIdFor(batch.round, stepName);
      const cached = this.completedOutcomes.get(taskId);
      if (cached) {
        outcomePromises.push(Promise.resolve(cached));
        continue;
      }
      this.ensureWorkerSubscription(stepName);
      const promise = new Promise<StepOutcome>((resolve, reject) => {
        this.pending.set(taskId, {
          taskId,
          stepName,
          round: batch.round,
          executeStep: () => batch.executeStep(stepName),
          resolve,
          reject,
        });
      });
      outcomePromises.push(promise);
      toPublish.push({ stepName, taskId });
    }

    for (const { stepName, taskId } of toPublish) {
      const task = batch.describeTask(stepName);
      this.onEvent?.({
        type: "task_dispatched",
        taskId,
        agentId: agentId(stepName),
        stepId: stepName,
        round: batch.round,
      });
      this.bus.send({
        type: "task_delegation",
        from: this.orchestrator,
        to: agentId(stepName),
        correlationId: taskId,
        payload: {
          stepName,
          prompt: task.prompt,
          round: batch.round,
          context: task.context,
        },
      });
    }

    const outcomes = await Promise.all(outcomePromises);
    return {
      outcomes,
      dispatched: toPublish.length,
      reported: this.reportCount - reportStart,
    };
  }

  /** Unsubscribe all mailboxes and fail any still-pending task. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [taskId, task] of this.pending) {
      task.reject(new Error(`EventDrivenStepDispatcher closed before task ${taskId} completed`));
    }
    this.pending.clear();
    this.inFlight.clear();
    for (const subscription of this.subscriptions.values()) subscription.unsubscribe();
    this.subscriptions.clear();
  }
}

export interface EventDrivenDispatchInput extends EventDrivenDispatchBatchInput {
  bus: MessageBus;
  runId: string;
  orchestratorId?: AgentId;
  /** Optional audit sink for task_dispatched / task_completed events. */
  onEvent?: (event: OrchestrationEvent) => void;
}

/**
 * One-shot convenience wrapper: run one batch on a fresh dispatcher and close it.
 * Long-lived runs should keep an `EventDrivenStepDispatcher` for the whole run.
 */
export async function dispatchStepsEventDriven(
  input: EventDrivenDispatchInput,
): Promise<EventDrivenDispatchResult> {
  const dispatcher = new EventDrivenStepDispatcher({
    bus: input.bus,
    runId: input.runId,
    orchestratorId: input.orchestratorId,
    onEvent: input.onEvent,
  });
  try {
    return await dispatcher.dispatchBatch({
      round: input.round,
      steps: input.steps,
      describeTask: input.describeTask,
      executeStep: input.executeStep,
    });
  } finally {
    dispatcher.close();
  }
}
