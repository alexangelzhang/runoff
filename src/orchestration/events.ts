/**
 * Orchestration Event Emitter (Wave 7.6).
 *
 * Bridges agent lifecycle events to the EventLog and optional external listeners.
 * Provides a typed emit API that the orchestrator and agents use to record events.
 */

import type { AgentId, AgentRole, OrchestrationEvent } from "./multi-agent-types.js";
import type { EventLog } from "./event-log.js";

export type EventListener = (event: OrchestrationEvent, seq: number) => void;

export class OrchestrationEventEmitter {
  private log: EventLog;
  private runId: string;
  private listeners = new Set<EventListener>();

  constructor(log: EventLog, runId: string) {
    this.log = log;
    this.runId = runId;
  }

  /** Add an external listener (for UI, trace, logging). */
  addListener(listener: EventListener): void {
    this.listeners.add(listener);
  }

  removeListener(listener: EventListener): void {
    this.listeners.delete(listener);
  }

  private emit(event: OrchestrationEvent): number {
    const seq = this.log.append(this.runId, event);
    for (const l of this.listeners) l(event, seq);
    return seq;
  }

  /** Append an arbitrary orchestration event (used by dispatch / loop-control layers). */
  emitEvent(event: OrchestrationEvent): number {
    return this.emit(event);
  }

  // --- Typed emit methods ---

  agentRegistered(agentId: AgentId, role: AgentRole): number {
    return this.emit({ type: "agent_registered", agentId, role });
  }

  agentDisposed(agentId: AgentId): number {
    return this.emit({ type: "agent_disposed", agentId });
  }

  stepStarted(
    agentId: AgentId,
    stepId: string,
    span?: { spanId?: string; parentSpanId?: string },
  ): number {
    return this.emit({
      type: "step_started",
      agentId,
      stepId,
      spanId: span?.spanId,
      parentSpanId: span?.parentSpanId,
    });
  }

  stepFinished(
    agentId: AgentId,
    stepId: string,
    ok: boolean,
    durationMs?: number,
    span?: { spanId?: string; parentSpanId?: string },
    details?: { round?: number; status?: "success" | "failed" | "skipped"; error?: string },
  ): number {
    return this.emit({
      type: "step_finished",
      agentId,
      stepId,
      ok,
      durationMs,
      round: details?.round,
      status: details?.status,
      error: details?.error,
      spanId: span?.spanId,
      parentSpanId: span?.parentSpanId,
    });
  }

  graphPatched(patchId: string, summary?: string): number {
    return this.emit({ type: "graph_patched", patchId, summary });
  }

  handoff(from: AgentId, to: AgentId, reason?: string): number {
    return this.emit({ type: "handoff", from, to, reason });
  }

  knowledgeShared(from: AgentId, to: AgentId, keys: string[]): number {
    return this.emit({ type: "knowledge_shared", from, to, keys });
  }

  planCreated(agentId: AgentId, steps: Array<string | string[]>): number {
    return this.emit({ type: "plan_created", agentId, steps });
  }

  planRevision(
    agentId: AgentId,
    steps: Array<string | string[]>,
    trigger: "review_revision" | "step_failure",
  ): number {
    return this.emit({ type: "plan_revision", agentId, steps, trigger });
  }

  approvalRequested(
    requestId: string,
    agentId: AgentId,
    action: string,
    phase: "plan" | "action",
    description: string,
    requestedAt: number,
    risk?: "low" | "medium" | "high",
  ): number {
    return this.emit({
      type: "approval_requested",
      requestId,
      agentId,
      action,
      phase,
      description,
      requestedAt,
      risk,
    });
  }

  approvalResolved(
    requestId: string,
    agentId: AgentId,
    action: string,
    phase: "plan" | "action",
    decision: string,
    respondedAt: number,
    respondedBy?: string,
    reason?: string,
  ): number {
    return this.emit({
      type: "approval_resolved",
      requestId,
      agentId,
      action,
      phase,
      decision,
      respondedAt,
      respondedBy,
      reason,
    });
  }

  taskDispatched(agentId: AgentId, stepId: string, round: number, taskId: string): number {
    return this.emit({ type: "task_dispatched", taskId, agentId, stepId, round });
  }

  taskCompleted(
    agentId: AgentId,
    stepId: string,
    taskId: string,
    ok: boolean,
    details?: { status?: "success" | "failed" | "skipped"; durationMs?: number; error?: string },
  ): number {
    return this.emit({
      type: "task_completed",
      taskId,
      agentId,
      stepId,
      ok,
      status: details?.status,
      durationMs: details?.durationMs,
      error: details?.error,
    });
  }

  loopControl(
    agentId: AgentId,
    action: "continue" | "stop_loop" | "escalate_human",
    rule: string,
    reason: string,
    round?: number,
  ): number {
    return this.emit({ type: "loop_control", agentId, action, rule, reason, round });
  }
}
