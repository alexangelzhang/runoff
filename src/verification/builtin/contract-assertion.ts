/**
 * `contract-assertion` verifier — checks the completion contract assertion coverage snapshot.
 *
 * complete → pass; failing / partial non-empty → fail; no coverage / unknown → inconclusive.
 */

import { evaluateContractCoverage } from "../../orchestration/contract-verdict-mapping.js";
import type { Verifier, VerifierCheck, VerifierResult, VerifierRunInput } from "../types.js";

const EVIDENCE_REFS = ["contract.latestAssertionCoverage"];

export function createContractAssertionVerifier(entry: { id: string }): Verifier {
  return {
    id: entry.id,
    kind: "deterministic",
    async run(input: VerifierRunInput): Promise<VerifierResult> {
      const started = Date.now();
      const coverage = input.contract?.latestAssertionCoverage;
      const checkId = `${entry.id}:contract-assertion`;

      let check: VerifierCheck;
      if (!coverage) {
        check = {
          id: checkId,
          status: "inconclusive",
          detail: "no contract assertion coverage available",
          evidenceRefs: EVIDENCE_REFS,
        };
      } else {
        const evaluation = evaluateContractCoverage(coverage);
        if (evaluation.failing.length > 0 || evaluation.partial.length > 0) {
          check = {
            id: checkId,
            status: "fail",
            detail: [
              evaluation.failing.length ? `failing: ${evaluation.failing.join(", ")}` : "",
              evaluation.partial.length ? `partial: ${evaluation.partial.join(", ")}` : "",
            ]
              .filter(Boolean)
              .join("; "),
            evidenceRefs: EVIDENCE_REFS,
          };
        } else if (evaluation.unknown.length > 0) {
          check = {
            id: checkId,
            status: "inconclusive",
            detail: `unknown assertions: ${evaluation.unknown.join(", ")}`,
            evidenceRefs: EVIDENCE_REFS,
          };
        } else if (evaluation.complete) {
          check = {
            id: checkId,
            status: "pass",
            evidenceRefs: EVIDENCE_REFS,
          };
        } else {
          check = {
            id: checkId,
            status: "fail",
            detail: "contract verdict not approved",
            evidenceRefs: EVIDENCE_REFS,
          };
        }
      }

      return {
        verifierId: entry.id,
        kind: "deterministic",
        verdict: check.status,
        checks: [check],
        evidenceRefs: check.evidenceRefs,
        durationMs: Date.now() - started,
      };
    },
  };
}
