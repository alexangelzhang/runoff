/**
 * `guardrail-scan` verifier — scans the change diff and step observation text for secrets,
 * PII, prompt-injection phrases, and forbidden paths.
 */

import {
  scanForForbiddenPaths,
  scanForPii,
  scanForPromptInjection,
  scanForSecrets,
  type ContentFinding,
} from "../../orchestration/guardrail-scan.js";
import type { Verifier, VerifierCheck, VerifierResult, VerifierRunInput } from "../types.js";

const SCANNERS: Array<(text: string) => ContentFinding | undefined> = [
  scanForSecrets,
  scanForPii,
  scanForPromptInjection,
  scanForForbiddenPaths,
];

export function createGuardrailScanVerifier(entry: { id: string }): Verifier {
  return {
    id: entry.id,
    kind: "deterministic",
    async run(input: VerifierRunInput): Promise<VerifierResult> {
      const started = Date.now();
      const parts = [input.change.diff ?? "", input.observationText ?? ""].filter((part) => part.length > 0);
      if (parts.length === 0) {
        const check: VerifierCheck = {
          id: entry.id,
          status: "skip",
          detail: "no diff or step text to scan",
          evidenceRefs: [],
        };
        return {
          verifierId: entry.id,
          kind: "deterministic",
          verdict: "skip",
          checks: [check],
          evidenceRefs: [],
          durationMs: Date.now() - started,
        };
      }

      const findings: ContentFinding[] = [];
      const seen = new Set<string>();
      for (const part of parts) {
        for (const scanner of SCANNERS) {
          const finding = scanner(part);
          if (!finding) continue;
          const key = `${finding.category}:${finding.label}`;
          if (seen.has(key)) continue;
          seen.add(key);
          findings.push(finding);
        }
      }

      if (findings.length > 0) {
        const labels = findings.map((f) => `${f.category}:${f.label}`);
        const check: VerifierCheck = {
          id: entry.id,
          status: "fail",
          detail: labels.join("; "),
          evidenceRefs: ["change.diff", ...labels.map((label) => `finding=${label}`)],
        };
        return {
          verifierId: entry.id,
          kind: "deterministic",
          verdict: "fail",
          checks: [check],
          evidenceRefs: check.evidenceRefs,
          durationMs: Date.now() - started,
        };
      }

      const check: VerifierCheck = {
        id: entry.id,
        status: "pass",
        evidenceRefs: ["change.diff"],
      };
      return {
        verifierId: entry.id,
        kind: "deterministic",
        verdict: "pass",
        checks: [check],
        evidenceRefs: check.evidenceRefs,
        durationMs: Date.now() - started,
      };
    },
  };
}
