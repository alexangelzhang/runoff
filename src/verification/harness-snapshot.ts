/**
 * H2 — Harness snapshot: a reproducible, hash-addressed view of the harness
 * configuration a run used (stored under `EvidenceBundle.provenance`).
 *
 * The snapshot is intentionally structural (no command text, paths, timestamps or secrets)
 * and canonicalized (sorted arrays) so `harnessVersionFor` is stable across identical configs.
 * See docs/design/harness-feedback-tech-design.md §3.
 */

import { createHash } from "node:crypto";
import type { PipelineConfig } from "../core/config.js";
import { resolveCandidateFinalize, resolveCandidateSelection } from "../core/config.js";
import { canonicalJson, type CriteriaSnapshot } from "./criteria-snapshot.js";

export interface HarnessSnapshotVerifier {
  id: string;
  type: string;
  required?: boolean;
  step?: string;
}

export interface HarnessSnapshot {
  schemaVersion: 1;
  configHash?: string;
  criteriaHash?: string;
  orchestrationMode?: string;
  dispatch?: string;
  verifiers?: HarnessSnapshotVerifier[];
  hasRubric: boolean;
  protectedPaths?: string[];
  commitGate?: string;
  candidateFinalize?: string;
  candidateSelection?: string;
}

export function buildHarnessSnapshot(input: {
  config?: PipelineConfig;
  configHash?: string;
  criteriaSnapshot?: CriteriaSnapshot;
}): HarnessSnapshot | undefined {
  const { config, configHash, criteriaSnapshot } = input;
  if (!config && !criteriaSnapshot) return undefined;

  const sourceVerifiers = config?.completion?.verifiers ?? criteriaSnapshot?.verifiers ?? [];
  const verifiers: HarnessSnapshotVerifier[] = sourceVerifiers
    .map((entry) => ({
      id: entry.id,
      type: entry.type,
      ...(entry.required !== undefined ? { required: entry.required } : {}),
      ...(entry.step !== undefined ? { step: entry.step } : {}),
    }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));

  const protectedPaths = [...(config?.completion?.protectedPaths ?? [])].sort();
  const hasRubric = Boolean(criteriaSnapshot?.rubric ?? config?.completion?.rubric);
  const orchestrationMode = config?.orchestration?.mode;
  const dispatch = config?.orchestration?.dispatch;
  const commitGate = config?.runtime?.commitGate;
  const candidateFinalize = config ? resolveCandidateFinalize(config) : undefined;
  const candidateSelection = config ? resolveCandidateSelection(config) : undefined;

  return {
    schemaVersion: 1,
    ...(configHash !== undefined ? { configHash } : {}),
    ...(criteriaSnapshot?.hash !== undefined ? { criteriaHash: criteriaSnapshot.hash } : {}),
    ...(orchestrationMode !== undefined ? { orchestrationMode } : {}),
    ...(dispatch !== undefined ? { dispatch } : {}),
    ...(verifiers.length > 0 ? { verifiers } : {}),
    hasRubric,
    ...(protectedPaths.length > 0 ? { protectedPaths } : {}),
    ...(commitGate !== undefined ? { commitGate } : {}),
    ...(candidateFinalize !== undefined ? { candidateFinalize } : {}),
    ...(candidateSelection !== undefined ? { candidateSelection } : {}),
  };
}

export function harnessVersionFor(snapshot: HarnessSnapshot): string {
  return createHash("sha256").update(canonicalJson(snapshot)).digest("hex").slice(0, 16);
}
