/**
 * `review-verdict` verifier — re-parses the review step's stored output (no new model call).
 *
 * structured + approved → pass; structured + needs_revision → fail;
 * unstructured but mentions NEEDS_REVISION → fail; any other unstructured / empty → skip
 * (`verdict-unparseable`; a format drift is not a verdict and must not park the run).
 */

import { parseVerdict } from "../../core/verdict.js";
import type { StepResult } from "../../core/state.js";
import type { Verifier, VerifierCheck, VerifierResult, VerifierRunInput } from "../types.js";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Reconstruct the review text from a StepResult (artifacts + text fields). */
function reviewTextFromStepResult(stepResult: StepResult): string {
  const parts: string[] = [];
  for (const artifact of stepResult.artifacts ?? []) {
    if (artifact.kind === "verdict") parts.push(artifact.feedback);
    else if (artifact.kind === "review") parts.push(artifact.reviewText);
  }
  parts.push(stepResult.explanation ?? "", stepResult.summary ?? "", stepResult.code ?? "", stepResult.reason ?? "");
  return parts.filter((part) => part && part.length > 0).join("\n");
}

export function createReviewVerdictVerifier(entry: { id: string }): Verifier {
  return {
    id: entry.id,
    kind: "llm",
    async run(input: VerifierRunInput): Promise<VerifierResult> {
      const started = Date.now();
      const checkId = `${entry.id}:review-verdict`;
      const reviewName = input.reviewStepName;
      const stepResult = reviewName ? input.stepResults?.[reviewName] : undefined;
      const baseRefs = reviewName ? [`stepResults.${reviewName}.artifacts[verdict]`] : [];

      if (!stepResult) {
        const check: VerifierCheck = {
          id: checkId,
          status: "skip",
          detail: reviewName
            ? `no review step result for "${reviewName}"`
            : "no review step name available",
          evidenceRefs: baseRefs,
        };
        return {
          verifierId: entry.id,
          kind: "llm",
          verdict: "skip",
          checks: [check],
          evidenceRefs: check.evidenceRefs,
          durationMs: Date.now() - started,
        };
      }

      let parsed: ReturnType<typeof parseVerdict>;
      try {
        parsed = parseVerdict(reviewTextFromStepResult(stepResult));
      } catch (err: unknown) {
        const check: VerifierCheck = {
          id: checkId,
          status: "inconclusive",
          detail: `verdict parse failed: ${errorMessage(err)}`,
          evidenceRefs: baseRefs,
        };
        return {
          verifierId: entry.id,
          kind: "llm",
          verdict: "inconclusive",
          checks: [check],
          evidenceRefs: check.evidenceRefs,
          durationMs: Date.now() - started,
        };
      }

      let status: VerifierCheck["status"];
      let detail: string | undefined;
      if (parsed.format === "structured") {
        status = parsed.approved ? "pass" : "fail";
        detail = parsed.approved ? undefined : parsed.feedback || "review verdict needs revision";
      } else if (/\bNEEDS_REVISION\b/i.test(reviewTextFromStepResult(stepResult))) {
        status = "fail";
        detail = "unstructured review text mentions NEEDS_REVISION";
      } else {
        status = "skip";
        detail = "verdict-unparseable";
      }

      const check: VerifierCheck = { id: checkId, status, detail, evidenceRefs: baseRefs };
      return {
        verifierId: entry.id,
        kind: "llm",
        verdict: status,
        checks: [check],
        evidenceRefs: check.evidenceRefs,
        durationMs: Date.now() - started,
      };
    },
  };
}
