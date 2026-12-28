/**
 * Round-level control after a step outcome.
 *
 * RecoveryAction decides whether this round ends, how the failed step is
 * recorded, and whether a later round may rerun. Unsupported capabilities
 * (missing fallback agent) must hard-fail rather than masquerade as retry.
 */
import type { PipelineStatus } from "../core/state.js";
import type { AgentId } from "./multi-agent-types.js";
import type { RecoveryAction } from "./orchestrator.js";
import type { ReflectTrigger } from "./reflect-planner.js";

export type RoundControl =
  | { kind: "continue_stages" }
  | { kind: "end_round_retry"; trigger: ReflectTrigger; stepName?: string }
  | {
      kind: "end_pipeline";
      status: Extract<
        PipelineStatus,
        "failed" | "approved" | "awaiting_judge" | "awaiting_approval"
      >;
    };

export interface LastRecovery {
  type: RecoveryAction["type"];
  stepName: string;
  reason?: string;
  fallbackAgent?: AgentId;
}

const RANK: Record<RoundControl["kind"], number> = {
  continue_stages: 0,
  end_round_retry: 1,
  end_pipeline: 2,
};

export function mergeRoundControl(current: RoundControl, next: RoundControl): RoundControl {
  return RANK[next.kind] >= RANK[current.kind] ? next : current;
}

export function resolveFailedStepRecovery(input: {
  recovery: RecoveryAction | undefined;
  stepName: string;
  currentAgentId: AgentId;
  round: number;
  maxRounds: number;
  isAgentRegistered?: (id: AgentId) => boolean;
}): {
  stepStatus: "failed" | "skipped";
  roundControl: RoundControl;
  lastRecovery: LastRecovery;
  agentOverride?: AgentId;
  clearRetryFailure: boolean;
} {
  const { recovery, stepName, currentAgentId, round, maxRounds, isAgentRegistered } = input;

  if (recovery?.type === "skip") {
    return {
      stepStatus: "skipped",
      roundControl: { kind: "continue_stages" },
      lastRecovery: { type: "skip", stepName, reason: recovery.reason },
      clearRetryFailure: true,
    };
  }

  if (recovery?.type === "abort") {
    return {
      stepStatus: "failed",
      roundControl: { kind: "end_pipeline", status: "failed" },
      lastRecovery: { type: "abort", stepName, reason: recovery.reason },
      clearRetryFailure: false,
    };
  }

  let retryType: "retry" | "fallback" | undefined;
  let agentOverride: AgentId | undefined;

  if (recovery?.type === "retry") {
    retryType = "retry";
    if (recovery.withAgent && recovery.withAgent !== currentAgentId) {
      if (isAgentRegistered && !isAgentRegistered(recovery.withAgent)) {
        return {
          stepStatus: "failed",
          roundControl: { kind: "end_pipeline", status: "failed" },
          lastRecovery: {
            type: "retry",
            stepName,
            reason: `Retry withAgent not registered: ${recovery.withAgent}`,
            fallbackAgent: recovery.withAgent,
          },
          clearRetryFailure: false,
        };
      }
      agentOverride = recovery.withAgent;
    }
  } else if (recovery?.type === "fallback") {
    if (recovery.fallbackAgent === currentAgentId) {
      retryType = "retry";
    } else if (isAgentRegistered && !isAgentRegistered(recovery.fallbackAgent)) {
      return {
        stepStatus: "failed",
        roundControl: { kind: "end_pipeline", status: "failed" },
        lastRecovery: {
          type: "fallback",
          stepName,
          reason: `Fallback agent not registered: ${recovery.fallbackAgent}`,
          fallbackAgent: recovery.fallbackAgent,
        },
        clearRetryFailure: false,
      };
    } else {
      retryType = "fallback";
      agentOverride = recovery.fallbackAgent;
    }
  }

  if (retryType) {
    if (round >= maxRounds) {
      return {
        stepStatus: "failed",
        roundControl: { kind: "end_pipeline", status: "failed" },
        lastRecovery: {
          type: retryType,
          stepName,
          reason: `${retryType} requested on last round`,
          fallbackAgent: agentOverride,
        },
        clearRetryFailure: false,
      };
    }
    return {
      stepStatus: "failed",
      roundControl: { kind: "end_round_retry", trigger: "step_failure", stepName },
      lastRecovery: { type: retryType, stepName, fallbackAgent: agentOverride },
      agentOverride,
      clearRetryFailure: false,
    };
  }

  return {
    stepStatus: "failed",
    roundControl: { kind: "end_pipeline", status: "failed" },
    lastRecovery: { type: "abort", stepName, reason: "no recovery action" },
    clearRetryFailure: false,
  };
}
