/**
 * Loop control — generic, deterministic loop-convergence policy.
 *
 * One evaluator is shared by two callers so they cannot drift:
 * - `observation.ts` → `PipelineObservation.loopAction` (host-facing)
 * - `pipeline-runner.ts` → round-boundary control (runner stops / escalates)
 *
 * Rules are ordered pure functions over `LoopControlContext`; the first hit
 * wins. Add a rule instead of special-casing the runner. Every decision carries
 * a stable `rule` id, a human-readable `reason` and `evidenceRefs` for audit.
 */

import { createHash } from "node:crypto";
import type { ContractAssertionCoverage, PipelineStatus, StepResult } from "../core/state.js";

export type LoopAction = "continue" | "stop_loop" | "escalate_human";

export interface LoopControlContext {
  status: PipelineStatus;
  /** Current round (1-based) or completed round count for final observations. */
  round?: number;
  maxRounds?: number;
  stepResults: Record<string, StepResult>;
  /** Latest review feedback — identical feedback across rounds is stagnation. */
  lastReviewFeedback?: string;
  /** H1: formatted verifier failure feedback (when present, included in the loop fingerprint). */
  verificationFeedback?: string;
  /** Latest candidate content — changed output counts as progress. */
  candidate?: { code?: string; isAgent?: boolean };
  /** Latest completion-contract assertion coverage, when negotiated. */
  contractCoverage?: ContractAssertionCoverage;
  /** Fingerprint captured at the previous round boundary (enables no-progress). */
  previousFingerprint?: string;
}

export interface LoopControlDecision {
  action: LoopAction;
  /** Stable rule id for logs / audit / tests. */
  rule: string;
  reason: string;
  evidenceRefs: string[];
  /** Deterministic fingerprint of the presented state (compare next round). */
  fingerprint: string;
}

export interface LoopRuleInput extends LoopControlContext {
  fingerprint: string;
}

/** A rule returns a decision without the fingerprint, or undefined to skip. */
export type LoopRule = (
  input: LoopRuleInput,
) => Omit<LoopControlDecision, "fingerprint"> | undefined;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Deterministic fingerprint of the state that matters for progress:
 * step statuses/errors/skip reasons, review feedback, candidate content and
 * contract coverage. The `round` number is intentionally excluded so a round
 * that only bumped counters still compares equal.
 */
export function computeLoopFingerprint(input: {
  stepResults: Record<string, StepResult>;
  lastReviewFeedback?: string;
  verificationFeedback?: string;
  candidate?: { code?: string; isAgent?: boolean };
  contractCoverage?: ContractAssertionCoverage;
}): string {
  const steps = Object.entries(input.stepResults)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([stepName, result]) => [
      stepName,
      result.status,
      result.error ?? "",
      result.reason ?? "",
    ]);
  const coverage = input.contractCoverage
    ? [
        input.contractCoverage.verdictApproved ? "approved" : "not_approved",
        ...input.contractCoverage.mappings
          .map((mapping) => `${mapping.assertionId}:${mapping.status}`)
          .sort(),
      ]
    : null;
  const payload: Record<string, unknown> = {
    steps,
    review: input.lastReviewFeedback ?? null,
    candidate: input.candidate?.code ? digest(input.candidate.code) : null,
    coverage,
  };
  // H1: only add the key when feedback is present so runs without verifier feedback
  // keep the exact same fingerprint as before this feature.
  if (input.verificationFeedback) payload.verification = input.verificationFeedback;
  return digest(JSON.stringify(payload));
}

const HUMAN_GATE_STATUSES: ReadonlySet<PipelineStatus> = new Set([
  "awaiting_approval",
  "awaiting_plan_approval",
  "awaiting_judge",
  "needs_clarification",
]);

const TERMINAL_STATUSES: ReadonlySet<PipelineStatus> = new Set([
  "failed",
  "aborted",
  "max_rounds",
]);

const humanGateRule: LoopRule = (input) =>
  HUMAN_GATE_STATUSES.has(input.status)
    ? {
        action: "escalate_human",
        rule: "human-gate",
        reason: `Pipeline is ${input.status}; human decision required before the next loop tick.`,
        evidenceRefs: [`status=${input.status}`],
      }
    : undefined;

const terminalStatusRule: LoopRule = (input) =>
  TERMINAL_STATUSES.has(input.status)
    ? {
        action: "stop_loop",
        rule: "terminal-status",
        reason: `Pipeline reached ${input.status}; loop stops.`,
        evidenceRefs: [`status=${input.status}`],
      }
    : undefined;

const approvedRule: LoopRule = (input) =>
  input.status === "approved"
    ? {
        action: "continue",
        rule: "approved",
        reason: "Pipeline is approved; host may schedule the next loop tick.",
        evidenceRefs: ["status=approved"],
      }
    : undefined;

const noProgressRule: LoopRule = (input) => {
  if (!input.previousFingerprint || input.previousFingerprint !== input.fingerprint) {
    return undefined;
  }
  return {
    action: "stop_loop",
    rule: "no-progress",
    reason: `State fingerprint did not change since the previous round (${input.fingerprint.slice(0, 12)}); stopping before spending another round.`,
    evidenceRefs: ["loop.fingerprint"],
  };
};

const defaultContinueRule: LoopRule = (input) => ({
  action: "continue",
  rule: "default-continue",
  reason: `No loop stop condition matched (status=${input.status}).`,
  evidenceRefs: [`status=${input.status}`],
});

export const DEFAULT_LOOP_RULES: LoopRule[] = [
  humanGateRule,
  terminalStatusRule,
  approvedRule,
  noProgressRule,
  defaultContinueRule,
];

/**
 * Evaluate loop control for a run state. Deterministic: same input → same decision.
 * Handles final/observation states (terminal + approved) and mid-loop
 * `running` states (no-progress detection).
 */
export function evaluateLoopControl(
  context: LoopControlContext,
  rules: LoopRule[] = DEFAULT_LOOP_RULES,
): LoopControlDecision {
  const fingerprint = computeLoopFingerprint(context);
  const input: LoopRuleInput = { ...context, fingerprint };
  for (const rule of rules) {
    const hit = rule(input);
    if (hit) return { ...hit, fingerprint };
  }
  return {
    action: "continue",
    rule: "default-continue",
    reason: "No loop rule matched.",
    evidenceRefs: [],
    fingerprint,
  };
}
