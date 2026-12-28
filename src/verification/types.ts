/**
 * Verifier abstraction — deterministic-first acceptance checks for a pipeline run (R0).
 *
 * See docs/design/tech-design-verifiable-orchestration.md §3.1.
 */

import type { CompletionContract, StepResult } from "../core/state.js";
import type { PipelineConfig } from "../core/config.js";

export type VerifierVerdict = "pass" | "fail" | "inconclusive" | "skip";
export type VerifierKind = "deterministic" | "llm" | "human";

export interface VerifierCheck {
  id: string;
  status: VerifierVerdict;
  detail?: string;
  evidenceRefs: string[];
  command?: string;
  exitCode?: number;
  durationMs?: number;
}

export interface VerifierResult {
  verifierId: string;
  kind: VerifierKind;
  verdict: VerifierVerdict;
  checks: VerifierCheck[];
  evidenceRefs: string[];
  durationMs?: number;
}

/**
 * The change a verifier judges. Run-level verifiers receive the session worktree
 * as `workDir` and a patch-derived `diff` / `files` snapshot captured before apply.
 */
export interface VerifierChange {
  diff?: string;
  files?: string[];
  workDir?: string;
  baseRef?: string;
}

export interface VerifierRunInput {
  runId: string;
  stepName?: string;
  round?: number;
  change: VerifierChange;
  contract?: CompletionContract;
  /** Review step name (R0: lets `review-verdict` locate the review output). */
  reviewStepName?: string;
  /** Step results snapshot (R0: read by `review-verdict` / `guardrail-scan`). */
  stepResults?: Record<string, StepResult>;
  /** Concatenated step observation text (R0: scanned by `guardrail-scan`). */
  observationText?: string;
  /** R3: pipeline config (rubric grader resolves judge provider + rubric config from it). */
  config?: PipelineConfig;
  /** R3: task description / prompt for rubric grading. */
  taskDescription?: string;
  signal?: AbortSignal;
  // R1 extends this with `criteriaSnapshot` / `evidence`.
}

export interface Verifier {
  id: string;
  kind: VerifierKind;
  run(input: VerifierRunInput): Promise<VerifierResult>;
}

const VERDICT_RANK: Record<VerifierVerdict, number> = {
  skip: 0,
  pass: 1,
  inconclusive: 2,
  fail: 3,
};

/**
 * Worst-of aggregation: fail > inconclusive > pass > skip; empty checks → skip.
 * A result's `verdict` is always derived from its checks, never set independently.
 */
export function aggregateVerifierVerdict(checks: VerifierCheck[]): VerifierVerdict {
  let worst: VerifierVerdict = "skip";
  for (const check of checks) {
    if (VERDICT_RANK[check.status] > VERDICT_RANK[worst]) worst = check.status;
  }
  return worst;
}

/** Collect the deduplicated evidence refs of a result from its checks. */
export function collectVerifierEvidenceRefs(checks: VerifierCheck[]): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const check of checks) {
    for (const ref of check.evidenceRefs) {
      if (seen.has(ref)) continue;
      seen.add(ref);
      refs.push(ref);
    }
  }
  return refs;
}
