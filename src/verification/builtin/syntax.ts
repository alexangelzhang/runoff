/**
 * `syntax` verifier — parses changed TS/JS files with the TypeScript compiler API.
 *
 * No matching files → `skip`; any file with parse diagnostics → `fail`.
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { isSyntaxValid } from "../../infra/ast_utils.js";
import {
  aggregateVerifierVerdict,
  collectVerifierEvidenceRefs,
  type Verifier,
  type VerifierCheck,
  type VerifierResult,
  type VerifierRunInput,
} from "../types.js";

const SYNTAX_EXTENSIONS = /\.(ts|tsx|js|jsx)$/i;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createSyntaxVerifier(entry: { id: string }): Verifier {
  return {
    id: entry.id,
    kind: "deterministic",
    async run(input: VerifierRunInput): Promise<VerifierResult> {
      const started = Date.now();
      const files = (input.change.files ?? []).filter((file) => SYNTAX_EXTENSIONS.test(file));
      const baseDir = input.change.workDir ?? process.cwd();

      if (files.length === 0) {
        const check: VerifierCheck = {
          id: entry.id,
          status: "skip",
          detail: "no TS/JS files in change",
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

      const checks: VerifierCheck[] = [];
      for (const file of files) {
        const abs = isAbsolute(file) ? file : resolve(baseDir, file);
        const evidenceRefs = [`file://${abs}`, `file=${file}`];
        let code: string;
        try {
          code = await readFile(abs, "utf8");
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue; // deleted file — nothing to parse
          checks.push({
            id: `${entry.id}:${file}`,
            status: "fail",
            detail: `cannot read ${file}: ${errorMessage(err)}`,
            evidenceRefs,
          });
          continue;
        }
        const ok = isSyntaxValid(code, file);
        checks.push({
          id: `${entry.id}:${file}`,
          status: ok ? "pass" : "fail",
          detail: ok ? undefined : `syntax error in ${file}`,
          evidenceRefs,
        });
      }

      if (checks.length === 0) {
        return {
          verifierId: entry.id,
          kind: "deterministic",
          verdict: "skip",
          checks: [
            {
              id: entry.id,
              status: "skip",
              detail: "all matching files were deleted",
              evidenceRefs: [],
            },
          ],
          evidenceRefs: [],
          durationMs: Date.now() - started,
        };
      }

      return {
        verifierId: entry.id,
        kind: "deterministic",
        verdict: aggregateVerifierVerdict(checks),
        checks,
        evidenceRefs: collectVerifierEvidenceRefs(checks),
        durationMs: Date.now() - started,
      };
    },
  };
}
