/**
 * H3 — Candidate contrast: a structured comparison of candidate-parallel candidates
 * (provider, files/diffStat, patch ref/sha, winner) attached to the EvidenceBundle.
 *
 * See docs/design/harness-feedback-tech-design.md §4.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getEvidenceDir } from "../core/paths.js";
import type { RaceCandidateSnapshot } from "../runtime/candidate-registry.js";
import { loadEvidenceBundle, writeEvidenceBundle } from "./evidence-bundle.js";

const TRACE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** Guard against path traversal in evidence file names. */
export function isValidTraceId(traceId: string): boolean {
  return TRACE_ID_RE.test(traceId) && !traceId.includes("..");
}

export interface CandidateContrastEntry {
  index: number;
  providerName: string;
  filesModified: string[];
  diffStat?: string;
  hasPatch: boolean;
  isWinner: boolean;
  patchRef?: string;
  patchSha256?: string;
}

export interface CandidateContrast {
  schemaVersion: 1;
  traceId: string;
  decision: "applied" | "aborted";
  winnerIndex?: number;
  winnerProvider?: string;
  candidates: CandidateContrastEntry[];
  decidedAt: string;
}

export function getCandidateContrastPath(traceId: string): string {
  if (!isValidTraceId(traceId)) {
    throw new Error(`Invalid traceId for candidate contrast: ${traceId}`);
  }
  return join(getEvidenceDir(), `${traceId}.candidates.json`);
}

export function getCandidatePatchPath(traceId: string, index: number): string {
  if (!isValidTraceId(traceId)) {
    throw new Error(`Invalid traceId for candidate patch: ${traceId}`);
  }
  return join(getEvidenceDir(), `${traceId}.candidate-${index}.patch`);
}

/**
 * Build the contrast for a candidate decision. When a candidate has `patchText`, the patch is
 * persisted beside the evidence bundle and referenced by `patchRef` + `patchSha256`.
 */
export function buildCandidateContrast(input: {
  traceId: string;
  candidates: RaceCandidateSnapshot[];
  decision: "applied" | "aborted";
  winnerIndex?: number;
  decidedAt?: string;
}): CandidateContrast {
  const { traceId, candidates, decision } = input;
  mkdirSync(getEvidenceDir(), { recursive: true });

  const entries: CandidateContrastEntry[] = candidates.map((candidate, index) => {
    const entry: CandidateContrastEntry = {
      index,
      providerName: candidate.providerName,
      filesModified: [...(candidate.filesModified ?? [])].sort(),
      ...(candidate.diffStat !== undefined ? { diffStat: candidate.diffStat } : {}),
      hasPatch: Boolean(candidate.patchText),
      isWinner: decision === "applied" && input.winnerIndex === index,
    };
    if (candidate.patchText) {
      const patchPath = getCandidatePatchPath(traceId, index);
      const buffer = Buffer.from(candidate.patchText, "utf8");
      writeFileSync(patchPath, buffer);
      entry.patchRef = patchPath;
      entry.patchSha256 = createHash("sha256").update(buffer).digest("hex");
    }
    return entry;
  });

  const winner =
    decision === "applied" && input.winnerIndex !== undefined
      ? candidates[input.winnerIndex]
      : undefined;

  return {
    schemaVersion: 1,
    traceId,
    decision,
    ...(winner ? { winnerIndex: input.winnerIndex, winnerProvider: winner.providerName } : {}),
    candidates: entries,
    decidedAt: input.decidedAt ?? new Date().toISOString(),
  };
}

/** Write contrast JSON; also refreshes an existing evidence bundle with `candidateContrast`. */
export function writeCandidateContrast(contrast: CandidateContrast): string {
  const path = getCandidateContrastPath(contrast.traceId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(contrast, null, 2), "utf8");
  const bundle = loadEvidenceBundle(contrast.traceId);
  if (bundle) {
    writeEvidenceBundle({ ...bundle, candidateContrast: contrast });
  }
  return path;
}

export function loadCandidateContrast(traceId: string): CandidateContrast | null {
  if (!isValidTraceId(traceId)) return null;
  const path = getCandidateContrastPath(traceId);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as CandidateContrast;
  } catch {
    return null;
  }
}
