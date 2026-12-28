/**
 * AcceptanceDecision — authority-graded acceptance of a pipeline run (R2).
 *
 * Rules (first hit wins, tech design §5.1):
 * 1. recorded operator decision (`humanDecision`) → outcome from the decision, authority "human";
 * 2. hard verifier fail → "reject" (authority "hard-verifier");
 * 3. hard verifier inconclusive → "inconclusive" (authority "hard-verifier");
 * 4. soft verifier fail → "needs_human" (authority "soft-veto");
 * 5. otherwise accept: "hard-verifier" when a hard verifier judged, "soft-veto" when only
 *    soft verifiers judged, "none" when no verifier judged (no config / all skipped).
 *
 * `kind: "llm"` results are always soft; hard `skip` results are not applicable and are
 * excluded from the acceptance input.
 */

import type { VerifierConfigEntry } from "../core/config.js";
import type { VerifierResult } from "./types.js";

export type AcceptanceOutcome = "accept" | "reject" | "needs_human" | "inconclusive";
export type AcceptanceAuthority = "hard-verifier" | "soft-veto" | "human" | "none";

export interface AcceptanceDecision {
  schemaVersion: 1;
  outcome: AcceptanceOutcome;
  authority: AcceptanceAuthority;
  reasons: string[];
  evidenceRefs: string[];
  decidedAt: string;
  /** 操作员对 needs_human / inconclusive 的 approve/reject（§5.2）。 */
  humanDecision?: { decision: "approve" | "reject"; decidedAt: string };
}

/** Outcomes that park the run at `awaiting_approval` for an operator decision. */
export function isAcceptanceParkedOutcome(outcome: AcceptanceOutcome): boolean {
  return outcome === "needs_human" || outcome === "inconclusive";
}

/**
 * Record an operator's approve/reject decision on a parked acceptance decision.
 * Returns undefined when the acceptance is absent or not parked.
 */
export function applyHumanAcceptanceDecision(
  acceptance: AcceptanceDecision | undefined,
  decision: "approve" | "reject",
): AcceptanceDecision | undefined {
  if (!acceptance) return undefined;
  if (!isAcceptanceParkedOutcome(acceptance.outcome)) return undefined;
  return {
    ...acceptance,
    outcome: decision === "approve" ? "accept" : "reject",
    authority: "human",
    reasons: [...acceptance.reasons, `human decision: ${decision}`],
    humanDecision: { decision, decidedAt: new Date().toISOString() },
  };
}

export function evaluateAcceptance(input: {
  verifierResults: VerifierResult[];
  verifierConfigs: VerifierConfigEntry[];
  humanDecision?: AcceptanceDecision["humanDecision"];
}): AcceptanceDecision {
  const { verifierResults, verifierConfigs } = input;
  const configById = new Map(verifierConfigs.map((entry) => [entry.id, entry]));
  const evidenceRefs = [...new Set(verifierResults.flatMap((result) => result.evidenceRefs))];
  const decidedAt = new Date().toISOString();

  if (input.humanDecision) {
    const approved = input.humanDecision.decision === "approve";
    return {
      schemaVersion: 1,
      outcome: approved ? "accept" : "reject",
      authority: "human",
      reasons: [`human decision: ${input.humanDecision.decision}`],
      evidenceRefs,
      decidedAt,
      humanDecision: input.humanDecision,
    };
  }

  // Hard `skip` means the verifier does not apply to this change — excluded from acceptance input.
  const considered = verifierResults.filter((result) => result.verdict !== "skip");

  const hardFailures: string[] = [];
  const hardInconclusive: string[] = [];
  const softFailures: string[] = [];
  let hardCount = 0;

  for (const result of considered) {
    const config = configById.get(result.verifierId);
    const isHard = result.kind === "deterministic" && config?.required === true;
    if (isHard) {
      hardCount += 1;
      if (result.verdict === "fail") hardFailures.push(result.verifierId);
      else if (result.verdict === "inconclusive") hardInconclusive.push(result.verifierId);
    } else if (result.verdict === "fail") {
      softFailures.push(result.verifierId);
    }
  }

  if (hardFailures.length > 0) {
    return {
      schemaVersion: 1,
      outcome: "reject",
      authority: "hard-verifier",
      reasons: hardFailures.map((id) => `hard verifier ${id} failed`),
      evidenceRefs,
      decidedAt,
    };
  }

  if (hardInconclusive.length > 0) {
    return {
      schemaVersion: 1,
      outcome: "inconclusive",
      authority: "hard-verifier",
      reasons: hardInconclusive.map((id) => `hard verifier ${id} inconclusive`),
      evidenceRefs,
      decidedAt,
    };
  }

  if (softFailures.length > 0) {
    return {
      schemaVersion: 1,
      outcome: "needs_human",
      authority: "soft-veto",
      reasons: softFailures.map((id) => `soft verifier ${id} failed`),
      evidenceRefs,
      decidedAt,
    };
  }

  if (considered.length === 0) {
    return {
      schemaVersion: 1,
      outcome: "accept",
      authority: "none",
      reasons: [],
      evidenceRefs,
      decidedAt,
    };
  }

  return {
    schemaVersion: 1,
    outcome: "accept",
    authority: hardCount > 0 ? "hard-verifier" : "soft-veto",
    reasons: [],
    evidenceRefs,
    decidedAt,
  };
}
