/**
 * Event-log replay for audit / regression (Phase 7.6).
 */

import type { EventLog, EventLogEntry } from "./event-log.js";
import type { OrchestrationEvent } from "./multi-agent-types.js";
import type {
  ApprovalTraceRecord,
  HandoffTraceRecord,
  OrchestrationTraceRecord,
  PipelineTrace,
} from "../observability/trace.js";

export interface ReplaySummary {
  runId: string;
  eventCount: number;
  stepStarted: number;
  stepFinished: number;
  handoffs: number;
  agentRegistered: number;
  taskDispatched: number;
  taskCompleted: number;
  loopControls: number;
}

export function eventToTraceRecord(entry: EventLogEntry): OrchestrationTraceRecord {
  const e = entry.event;
  return {
    seq: entry.seq,
    timestamp: entry.timestamp,
    type: e.type,
    detail: eventToDetail(e),
  };
}

function eventToDetail(event: OrchestrationEvent): Record<string, unknown> {
  switch (event.type) {
    case "agent_registered":
      return { agentId: event.agentId, role: event.role };
    case "agent_disposed":
      return { agentId: event.agentId };
    case "step_started":
      return { agentId: event.agentId, stepId: event.stepId };
    case "step_finished":
      return {
        agentId: event.agentId,
        stepId: event.stepId,
        ok: event.ok,
        durationMs: event.durationMs,
      };
    case "graph_patched":
      return { patchId: event.patchId, summary: event.summary };
    case "handoff":
      return { from: event.from, to: event.to, reason: event.reason };
    case "knowledge_shared":
      return { from: event.from, to: event.to, keys: event.keys };
    case "plan_created":
      return { agentId: event.agentId, steps: event.steps };
    case "plan_revision":
      return { agentId: event.agentId, steps: event.steps, trigger: event.trigger };
    case "approval_requested":
      return {
        requestId: event.requestId,
        agentId: event.agentId,
        action: event.action,
        phase: event.phase,
        description: event.description,
        requestedAt: event.requestedAt,
      };
    case "approval_resolved":
      return {
        requestId: event.requestId,
        agentId: event.agentId,
        action: event.action,
        phase: event.phase,
        decision: event.decision,
        respondedAt: event.respondedAt,
        respondedBy: event.respondedBy,
        reason: event.reason,
      };
    case "task_dispatched":
      return {
        taskId: event.taskId,
        agentId: event.agentId,
        stepId: event.stepId,
        round: event.round,
      };
    case "task_completed":
      return {
        taskId: event.taskId,
        agentId: event.agentId,
        stepId: event.stepId,
        ok: event.ok,
        status: event.status,
        durationMs: event.durationMs,
        error: event.error,
      };
    case "loop_control":
      return {
        agentId: event.agentId,
        action: event.action,
        rule: event.rule,
        reason: event.reason,
        round: event.round,
      };
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

export function extractApprovalsFromEventLog(entries: EventLogEntry[]): ApprovalTraceRecord[] {
  const requested = new Map<string, ApprovalTraceRecord>();
  const resolved: ApprovalTraceRecord[] = [];

  for (const entry of entries) {
    if (entry.event.type === "approval_requested") {
      const ev = entry.event;
      requested.set(ev.requestId, {
        requestId: ev.requestId,
        agentId: ev.agentId,
        action: ev.action,
        phase: ev.phase,
        requestedAt: ev.requestedAt,
        decision: "pending",
        respondedAt: entry.timestamp,
      });
    }
    if (entry.event.type === "approval_resolved") {
      const ev = entry.event;
      resolved.push({
        requestId: ev.requestId,
        agentId: ev.agentId,
        action: ev.action,
        phase: ev.phase,
        requestedAt: requested.get(ev.requestId)?.requestedAt,
        decision: ev.decision,
        respondedAt: ev.respondedAt,
        respondedBy: ev.respondedBy,
        reason: ev.reason,
      });
      requested.delete(ev.requestId);
    }
  }

  return [...resolved, ...requested.values()];
}

function mergeApprovalTraces(
  fromLog: ApprovalTraceRecord[],
  explicit?: ApprovalTraceRecord[],
): ApprovalTraceRecord[] {
  const byId = new Map<string, ApprovalTraceRecord>();
  for (const a of fromLog) byId.set(a.requestId, a);
  for (const a of explicit ?? []) {
    const prev = byId.get(a.requestId);
    byId.set(a.requestId, prev ? { ...prev, ...a } : a);
  }
  return [...byId.values()].sort((a, b) => a.respondedAt - b.respondedAt);
}

export function extractHandoffs(entries: EventLogEntry[]): HandoffTraceRecord[] {
  return entries
    .filter((e) => e.event.type === "handoff")
    .map((e) => {
      const ev = e.event as Extract<OrchestrationEvent, { type: "handoff" }>;
      return {
        from: ev.from,
        to: ev.to,
        reason: ev.reason,
        timestamp: e.timestamp,
        seq: e.seq,
      };
    });
}

export function replayRunFromEventLog(eventLog: EventLog, runId: string): {
  records: OrchestrationTraceRecord[];
  handoffs: HandoffTraceRecord[];
  summary: ReplaySummary;
} {
  const entries = eventLog.replay(runId);
  const records = entries.map(eventToTraceRecord);
  const handoffs = extractHandoffs(entries);

  let stepStarted = 0;
  let stepFinished = 0;
  let agentRegistered = 0;
  let taskDispatched = 0;
  let taskCompleted = 0;
  let loopControls = 0;
  for (const e of entries) {
    if (e.event.type === "step_started") stepStarted++;
    if (e.event.type === "step_finished") stepFinished++;
    if (e.event.type === "agent_registered") agentRegistered++;
    if (e.event.type === "task_dispatched") taskDispatched++;
    if (e.event.type === "task_completed") taskCompleted++;
    if (e.event.type === "loop_control") loopControls++;
  }

  return {
    records,
    handoffs,
    summary: {
      runId,
      eventCount: entries.length,
      stepStarted,
      stepFinished,
      handoffs: handoffs.length,
      agentRegistered,
      taskDispatched,
      taskCompleted,
      loopControls,
    },
  };
}

export function enrichTraceWithEventLog(
  trace: PipelineTrace,
  eventLog: EventLog,
  runId: string,
  approvals?: ApprovalTraceRecord[],
): PipelineTrace {
  const entries = eventLog.replay(runId);
  const { records, handoffs } = replayRunFromEventLog(eventLog, runId);
  const fromLog = extractApprovalsFromEventLog(entries);
  return {
    ...trace,
    orchestrationEvents: records,
    handoffs,
    approvals: mergeApprovalTraces(fromLog, approvals ?? trace.approvals),
  };
}

// --- State reconstruction from the event log ---

export interface ReplayedStepState {
  stepName: string;
  status: "success" | "failed" | "skipped" | "unknown";
  ok: boolean;
  round?: number;
  durationMs?: number;
  error?: string;
  /** Sequence number of the `step_finished` event that produced this state. */
  seq: number;
}

export interface ReplayedTaskState {
  taskId: string;
  stepId: string;
  agentId?: string;
  round?: number;
  dispatchedSeq: number;
  completedSeq?: number;
  status: "dispatched" | "completed";
  ok?: boolean;
  durationMs?: number;
  error?: string;
}

export interface ReplayedLoopControl {
  seq: number;
  action: "continue" | "stop_loop" | "escalate_human";
  rule: string;
  reason: string;
  round?: number;
}

export interface ReplayedRunState {
  runId: string;
  lastSeq: number;
  eventCount: number;
  /** Latest replayed status per pipeline step (from `step_finished` events). */
  steps: Record<string, ReplayedStepState>;
  /** Dispatch lifecycle per taskId (`task_dispatched` → `task_completed`). */
  tasks: Record<string, ReplayedTaskState>;
  /** Loop-control decisions recorded during the run. */
  loopControls: ReplayedLoopControl[];
  planCreated: number;
  planRevisions: Array<{
    seq: number;
    trigger: "review_revision" | "step_failure";
    steps: Array<string | string[]>;
  }>;
  handoffs: HandoffTraceRecord[];
  approvals: ApprovalTraceRecord[];
}

/**
 * Rebuild a run-level state summary from the append-only event log.
 * Complements `replayRunFromEventLog` (trace records only) with step outcomes.
 */
export function reconstructRunStateFromEventLog(
  eventLog: EventLog,
  runId: string,
): ReplayedRunState {
  const entries = eventLog.replay(runId);
  const steps: Record<string, ReplayedStepState> = {};
  const tasks: Record<string, ReplayedTaskState> = {};
  const loopControls: ReplayedLoopControl[] = [];
  const planRevisions: ReplayedRunState["planRevisions"] = [];
  let planCreated = 0;

  for (const entry of entries) {
    const event = entry.event;
    switch (event.type) {
      case "step_finished": {
        const status: ReplayedStepState["status"] =
          event.status ?? (event.ok ? "success" : "failed");
        steps[event.stepId] = {
          stepName: event.stepId,
          status,
          ok: event.ok,
          round: event.round,
          durationMs: event.durationMs,
          error: event.error,
          seq: entry.seq,
        };
        break;
      }
      case "task_dispatched":
        tasks[event.taskId] = {
          taskId: event.taskId,
          stepId: event.stepId,
          agentId: event.agentId,
          round: event.round,
          dispatchedSeq: entry.seq,
          status: "dispatched",
        };
        break;
      case "task_completed": {
        const previous = tasks[event.taskId];
        tasks[event.taskId] = {
          taskId: event.taskId,
          stepId: event.stepId,
          agentId: event.agentId,
          round: previous?.round,
          dispatchedSeq: previous?.dispatchedSeq ?? entry.seq,
          completedSeq: entry.seq,
          status: "completed",
          ok: event.ok,
          durationMs: event.durationMs,
          error: event.error,
        };
        break;
      }
      case "loop_control":
        loopControls.push({
          seq: entry.seq,
          action: event.action,
          rule: event.rule,
          reason: event.reason,
          round: event.round,
        });
        break;
      case "plan_created":
        planCreated += 1;
        break;
      case "plan_revision":
        planRevisions.push({
          seq: entry.seq,
          trigger: event.trigger,
          steps: event.steps,
        });
        break;
      default:
        break;
    }
  }

  return {
    runId,
    lastSeq: entries.length ? entries[entries.length - 1]!.seq : 0,
    eventCount: entries.length,
    steps,
    tasks,
    loopControls,
    planCreated,
    planRevisions,
    handoffs: extractHandoffs(entries),
    approvals: extractApprovalsFromEventLog(entries),
  };
}

export interface ReplayDriftEntry {
  stepName: string;
  replayStatus: ReplayedStepState["status"];
  checkpointStatus: string;
  replayRound?: number;
  checkpointRound?: number;
}

/**
 * Compare event-log-replayed step state with a checkpoint's `stepResults`.
 * Non-empty output means event log and checkpoint disagree for that step.
 */
export function diffReplayedStepState(
  replayed: ReplayedRunState,
  stepResults: Record<string, { status?: string; round?: number }>,
): ReplayDriftEntry[] {
  const drift: ReplayDriftEntry[] = [];
  const names = new Set([...Object.keys(replayed.steps), ...Object.keys(stepResults)]);
  for (const stepName of names) {
    const replayStep = replayed.steps[stepName];
    const checkpoint = stepResults[stepName];
    if (!replayStep) {
      drift.push({
        stepName,
        replayStatus: "unknown",
        checkpointStatus: checkpoint?.status ?? "missing",
        checkpointRound: checkpoint?.round,
      });
      continue;
    }
    if (!checkpoint) {
      drift.push({
        stepName,
        replayStatus: replayStep.status,
        checkpointStatus: "missing",
        replayRound: replayStep.round,
      });
      continue;
    }
    if (
      replayStep.status !== checkpoint.status ||
      (replayStep.round !== undefined &&
        checkpoint.round !== undefined &&
        replayStep.round !== checkpoint.round)
    ) {
      drift.push({
        stepName,
        replayStatus: replayStep.status,
        checkpointStatus: checkpoint.status ?? "unknown",
        replayRound: replayStep.round,
        checkpointRound: checkpoint.round,
      });
    }
  }
  return drift;
}
