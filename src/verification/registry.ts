/**
 * Verifier registry — maps configured `VerifierConfigEntry` objects to verifier implementations.
 */

import type { VerifierConfigEntry } from "../core/config.js";
import type { Verifier, VerifierKind } from "./types.js";
import { createCommandVerifier } from "./builtin/command.js";
import { createSyntaxVerifier } from "./builtin/syntax.js";
import { createContractAssertionVerifier } from "./builtin/contract-assertion.js";
import { createGuardrailScanVerifier } from "./builtin/guardrail-scan.js";
import { createReviewVerdictVerifier } from "./builtin/review-verdict.js";

export function verifierKindForType(type: VerifierConfigEntry["type"]): VerifierKind {
  return type === "review-verdict" || type === "rubric" ? "llm" : "deterministic";
}

export function createVerifier(entry: VerifierConfigEntry): Verifier {
  switch (entry.type) {
    case "command":
      return createCommandVerifier({ id: entry.id, command: entry.command, timeoutMs: entry.timeoutMs });
    case "syntax":
      return createSyntaxVerifier({ id: entry.id });
    case "contract-assertion":
      return createContractAssertionVerifier({ id: entry.id });
    case "guardrail-scan":
      return createGuardrailScanVerifier({ id: entry.id });
    case "review-verdict":
      return createReviewVerdictVerifier({ id: entry.id });
    case "rubric":
      // R3 deliverable — until then report inconclusive instead of silently passing.
      return {
        id: entry.id,
        kind: "llm",
        async run() {
          return {
            verifierId: entry.id,
            kind: "llm" as const,
            verdict: "inconclusive" as const,
            checks: [
              {
                id: entry.id,
                status: "inconclusive" as const,
                detail: "rubric grader is not implemented yet (R3)",
                evidenceRefs: [],
              },
            ],
            evidenceRefs: [],
          };
        },
      };
    default: {
      const unexpected: never = entry.type;
      throw new Error(`unknown verifier type: ${String(unexpected)}`);
    }
  }
}

export function createVerifiers(entries: VerifierConfigEntry[] | undefined): Verifier[] {
  return (entries ?? []).map((entry) => createVerifier(entry));
}
