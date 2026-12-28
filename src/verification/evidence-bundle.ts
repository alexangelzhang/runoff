/**
 * EvidenceBundle — structured, self-contained evidence for a pipeline run (R1).
 *
 * Built for every terminal run and written to `~/.runoff/evidence/<runId>.json`.
 * The bundle never inlines large diffs or full artifacts: it references steps/artifacts by
 * stable refs and points at the recorded patch file. Secrets are redacted before writing.
 * See docs/design/tech-design-verifiable-orchestration.md §4.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getEvidenceBundlePath, getEvidenceDir, isValidRunId } from "../core/paths.js";
import type { StepResult } from "../core/state.js";
import { redactSecretsInText } from "../orchestration/guardrail-scan.js";
import type { PipelineTrace } from "../observability/trace.js";
import type { AcceptanceDecision } from "./acceptance.js";
import { buildCriteriaSnapshot, canonicalJson, type CriteriaSnapshot } from "./criteria-snapshot.js";
import type { VerificationStamp } from "./stamp.js";
import type { RollbackRecord } from "./rollback.js";
import type { VerifierResult } from "./types.js";

export interface EvidenceBundleChange {
  baseRef?: string;
  /** R4: source repo root (needed by `runoff rollback` to revert the applied patch). */
  repoRoot?: string;
  filesModified: string[];
  diffStat?: string;
  patchRef?: string;
  patchSha256?: string;
}

export interface EvidenceBundleStep {
  stepName: string;
  round?: number;
  status: string;
  observationRef: string;
  artifactRefs: string[];
  verifierResults?: VerifierResult[];
}

export interface EvidenceBundleBudgets {
  rounds: number;
  tokens: number;
  costUSD: number;
}

export interface EvidenceBundleProvenance {
  configHash?: string;
  providers: string[];
  models: string[];
  harnessVersion?: string;
  /** H2: reproducible harness snapshot used for this run. */
  harnessSnapshot?: import("./harness-snapshot.js").HarnessSnapshot;
}

export interface EvidenceBundleIntegrity {
  missingRefs: string[];
}

export interface EvidenceBundle {
  schemaVersion: 1;
  runId: string;
  sessionId: string;
  traceId: string;
  createdAt: string;
  criteriaSnapshot: CriteriaSnapshot;
  change: EvidenceBundleChange;
  steps: EvidenceBundleStep[];
  checks: VerifierResult[];
  acceptance?: AcceptanceDecision;
  budgets: EvidenceBundleBudgets;
  traceRef: { traceId: string };
  eventLogCursor?: number;
  provenance: EvidenceBundleProvenance;
  integrity?: EvidenceBundleIntegrity;
  /** R3: verification stamp for this run (mirrors `~/.runoff/verification/<runId>.json`). */
  verificationStamp?: VerificationStamp;
  /** R4: rollback record (applied / not_applied / rolled_back / failed). */
  rollback?: RollbackRecord;
  /** H3: candidate-parallel contrast (present only for candidate runs). */
  candidateContrast?: import("./candidate-contrast.js").CandidateContrast;
}

export interface BuildEvidenceBundleInput {
  runId: string;
  sessionId: string;
  traceId: string;
  createdAt?: string;
  criteriaSnapshot: CriteriaSnapshot;
  change?: Partial<EvidenceBundleChange>;
  stepResults: Record<string, StepResult>;
  checks?: VerifierResult[];
  acceptance?: AcceptanceDecision;
  budgets: EvidenceBundleBudgets;
  eventLogCursor?: number;
  provenance: EvidenceBundleProvenance;
  verificationStamp?: VerificationStamp;
  rollback?: RollbackRecord;
  candidateContrast?: import("./candidate-contrast.js").CandidateContrast;
}

function redactValue<T>(value: T): T {
  if (typeof value === "string") return redactSecretsInText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => redactValue(item)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(entry);
    }
    return out as T;
  }
  return value;
}

export function buildEvidenceBundle(input: BuildEvidenceBundleInput): EvidenceBundle {
  const missingRefs: string[] = [];

  const stepNames = Object.keys(input.stepResults).sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  const steps: EvidenceBundleStep[] = [];
  for (const stepName of stepNames) {
    const result = input.stepResults[stepName];
    if (!result) continue;
    const observationRef = `stepResults.${stepName}.observation`;
    if (!result.observation) missingRefs.push(observationRef);
    const artifactRefs = (result.artifacts ?? []).map(
      (_artifact, index) => `stepResults.${stepName}.artifacts[${index}]`,
    );
    const step: EvidenceBundleStep = {
      stepName,
      ...(result.round !== undefined ? { round: result.round } : {}),
      status: result.status,
      observationRef,
      artifactRefs,
    };
    if (result.verifierResults?.length) step.verifierResults = result.verifierResults;
    steps.push(step);
  }

  const derivedFiles = new Set<string>();
  for (const result of Object.values(input.stepResults)) {
    for (const file of result.filesModified ?? []) derivedFiles.add(file);
  }
  const filesModified = [...(input.change?.filesModified ?? [...derivedFiles])].sort();
  const change: EvidenceBundleChange = {
    ...(input.change?.baseRef !== undefined ? { baseRef: input.change.baseRef } : {}),
    ...(input.change?.repoRoot !== undefined ? { repoRoot: input.change.repoRoot } : {}),
    filesModified,
    ...(input.change?.diffStat !== undefined ? { diffStat: input.change.diffStat } : {}),
    ...(input.change?.patchRef !== undefined ? { patchRef: input.change.patchRef } : {}),
    ...(input.change?.patchSha256 !== undefined ? { patchSha256: input.change.patchSha256 } : {}),
  };
  if (change.patchRef && !existsSync(change.patchRef)) missingRefs.push(change.patchRef);

  const bundle: EvidenceBundle = {
    schemaVersion: 1,
    runId: input.runId,
    sessionId: input.sessionId,
    traceId: input.traceId,
    createdAt: input.createdAt ?? new Date().toISOString(),
    criteriaSnapshot: input.criteriaSnapshot,
    change,
    steps,
    checks: input.checks ?? [],
    ...(input.acceptance ? { acceptance: input.acceptance } : {}),
    budgets: input.budgets,
    traceRef: { traceId: input.traceId },
    ...(input.eventLogCursor !== undefined ? { eventLogCursor: input.eventLogCursor } : {}),
    provenance: input.provenance,
    ...(input.verificationStamp ? { verificationStamp: input.verificationStamp } : {}),
    ...(input.rollback ? { rollback: input.rollback } : {}),
    ...(input.candidateContrast ? { candidateContrast: input.candidateContrast } : {}),
    ...(missingRefs.length > 0 ? { integrity: { missingRefs: [...missingRefs].sort() } } : {}),
  };
  return redactValue(bundle);
}

/** Deterministic hash over the canonical JSON of the bundle. */
export function evidenceBundleHash(bundle: EvidenceBundle): string {
  return createHash("sha256").update(Buffer.from(canonicalJson(bundle), "utf8")).digest("hex");
}

export function writeEvidenceBundle(bundle: EvidenceBundle, outPath?: string): string {
  const target = outPath ?? getEvidenceBundlePath(bundle.runId);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(bundle, null, 2), "utf8");
  return target;
}

export function loadEvidenceBundle(runId: string): EvidenceBundle | null {
  const path = getEvidenceBundlePath(runId);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as EvidenceBundle;
  } catch {
    return null;
  }
}

/**
 * Best-effort rebuild from a stored pipeline trace when the bundle file is missing.
 * Returns null when the trace has no completion contract to rebuild the criteria snapshot from.
 */
export function rebuildEvidenceBundleFromTrace(trace: PipelineTrace): EvidenceBundle | null {
  const criteriaSnapshot =
    trace.verification?.criteriaSnapshot ??
    (() => {
      const contract = trace.observation?.completionContract;
      if (!contract) return null;
      return buildCriteriaSnapshot({ contract, verifiers: [] });
    })();
  if (!criteriaSnapshot) return null;
  const steps: EvidenceBundleStep[] = trace.steps.map((step, index) => ({
    stepName: step.name,
    round: step.round,
    status: step.error ? "failed" : "success",
    observationRef: `trace.steps[${index}]`,
    artifactRefs: [],
  }));
  const providers = [...new Set(trace.steps.map((step) => step.provider).filter(Boolean))].sort();
  const filesModified = [
    ...new Set(trace.steps.flatMap((step) => step.filesModified ?? [])),
  ].sort();
  const bundle: EvidenceBundle = {
    schemaVersion: 1,
    runId: trace.id,
    sessionId: trace.sessionId ?? "",
    traceId: trace.id,
    createdAt: trace.timestamp,
    criteriaSnapshot,
    change: { filesModified },
    steps,
    checks: [],
    ...(trace.observation?.acceptance ? { acceptance: trace.observation.acceptance } : {}),
    budgets: {
      rounds: trace.totalRounds ?? 0,
      tokens: trace.totalUsage?.promptTokens ?? 0,
      costUSD: 0,
    },
    traceRef: { traceId: trace.id },
    provenance: { providers, models: [] },
  };
  return redactValue(bundle);
}

/** Stable path of the recorded patch for a run (`~/.runoff/evidence/<runId>.patch`). */
export function getEvidencePatchPath(runId: string): string {
  if (!isValidRunId(runId)) throw new Error(`Invalid runId: ${runId}`);
  return join(getEvidenceDir(), `${runId}.patch`);
}

export function writeEvidencePatch(runId: string, patch: Buffer | string): { path: string; sha256: string } {
  const path = getEvidencePatchPath(runId);
  const buffer = typeof patch === "string" ? Buffer.from(patch, "utf8") : patch;
  mkdirSync(getEvidenceDir(), { recursive: true });
  writeFileSync(path, buffer);
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  return { path, sha256 };
}
