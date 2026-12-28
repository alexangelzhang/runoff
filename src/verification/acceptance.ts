/**
 * AcceptanceDecision — authority-graded acceptance of a pipeline run.
 *
 * R0 最小判定（tech design §5.1）：
 * - `kind: "llm"` 的结果一律 soft（即使配置 required）；
 * - 任一 hard `fail` → outcome "reject"（authority "hard-verifier"）；
 * - 未配置任何 verifier → outcome "accept"（authority "none"，保证旧行为）；
 * - 其余 → outcome "accept"。
 *
 * R2 在此之上补齐 inconclusive / needs_human / humanDecision 路由。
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
  /** 操作员对 needs_human 的 approve/reject（§5.2，R2）。 */
  humanDecision?: { decision: "approve" | "reject"; decidedAt: string };
}

export function evaluateAcceptance(input: {
  verifierResults: VerifierResult[];
  verifierConfigs: VerifierConfigEntry[];
}): AcceptanceDecision {
  const { verifierResults, verifierConfigs } = input;
  const configById = new Map(verifierConfigs.map((entry) => [entry.id, entry]));
  const hardFailures: string[] = [];
  let hardCount = 0;

  for (const result of verifierResults) {
    const config = configById.get(result.verifierId);
    const isHard = result.kind === "deterministic" && config?.required === true;
    if (!isHard) continue;
    hardCount += 1;
    if (result.verdict === "fail") hardFailures.push(result.verifierId);
  }

  const evidenceRefs = [...new Set(verifierResults.flatMap((result) => result.evidenceRefs))];
  const decidedAt = new Date().toISOString();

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

  if (verifierResults.length === 0) {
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
