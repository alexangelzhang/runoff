/**
 * `protected-paths` — synthetic hard verifier: the generated change must not touch protected paths.
 *
 * Not configured via `completion.verifiers` (that id is reserved); it is derived from
 * `completion.protectedPaths` and injected into acceptance as a deterministic hard result
 * together with `PROTECTED_PATHS_VERIFIER_CONFIG`. See tech design §6.1.
 */

import type { VerifierConfigEntry } from "../core/config.js";
import type { VerifierResult } from "./types.js";

export const PROTECTED_PATHS_VERIFIER_ID = "protected-paths";

/** Synthetic config injected into `evaluateAcceptance` so a match is a hard fail (never soft). */
export const PROTECTED_PATHS_VERIFIER_CONFIG: VerifierConfigEntry = {
  id: PROTECTED_PATHS_VERIFIER_ID,
  type: "syntax",
  required: true,
};

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Prefix match, or a simple glob where `*` becomes `.*`. */
export function matchesProtectedPattern(path: string, pattern: string): boolean {
  const normalizedPath = normalizePath(path);
  const normalizedPattern = normalizePath(pattern);
  if (!normalizedPattern) return false;
  if (normalizedPattern.includes("*")) {
    const regex = new RegExp(`^${normalizedPattern.split("*").map(escapeRegExp).join(".*")}$`);
    return regex.test(normalizedPath);
  }
  return normalizedPath === normalizedPattern || normalizedPath.startsWith(normalizedPattern);
}

/** Extract touched paths from a unified diff (`diff --git a/... b/...` + `+++ b/...` lines). */
export function collectDiffPaths(diff: string | undefined): string[] {
  if (!diff) return [];
  const paths = new Set<string>();
  for (const line of diff.split("\n")) {
    const git = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (git) {
      if (git[1] && git[1] !== "/dev/null") paths.add(normalizePath(git[1]));
      if (git[2] && git[2] !== "/dev/null") paths.add(normalizePath(git[2]));
      continue;
    }
    const plus = line.match(/^\+\+\+ b\/(.+)$/);
    if (plus && plus[1] !== "/dev/null") paths.add(normalizePath(plus[1]));
  }
  return [...paths];
}

/**
 * Returns a synthetic `protected-paths` hard fail result when the change touches a protected
 * path; undefined when no protected path is configured or nothing matched.
 */
export function checkProtectedPaths(input: {
  protectedPaths?: string[];
  files?: string[];
  diff?: string;
}): VerifierResult | undefined {
  const patterns = (input.protectedPaths ?? []).map((pattern) => pattern.trim()).filter(Boolean);
  if (patterns.length === 0) return undefined;

  const paths = new Set<string>();
  for (const file of input.files ?? []) {
    if (file) paths.add(normalizePath(file));
  }
  for (const path of collectDiffPaths(input.diff)) paths.add(path);

  const matched: string[] = [];
  for (const path of paths) {
    if (patterns.some((pattern) => matchesProtectedPattern(path, pattern))) matched.push(path);
  }
  if (matched.length === 0) return undefined;

  const sorted = [...new Set(matched)].sort();
  const evidenceRefs = [...sorted.map((path) => `file:${path}`), "protectedPaths"];
  return {
    verifierId: PROTECTED_PATHS_VERIFIER_ID,
    kind: "deterministic",
    verdict: "fail",
    checks: [
      {
        id: PROTECTED_PATHS_VERIFIER_ID,
        status: "fail",
        detail: `protected path touched: ${sorted.join(", ")}`,
        evidenceRefs,
      },
    ],
    evidenceRefs,
  };
}
