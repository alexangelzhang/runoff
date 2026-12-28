/**
 * R5 — Re-evaluate: re-run verifiers against a recorded evidence bundle.
 *
 * No new model calls: default only deterministic verifiers are re-run; `includeLlm` adds
 * `review-verdict` (re-parses stored review output). Compares the run's frozen criteria
 * snapshot hash against the current config to report "the yardstick changed".
 */

import { existsSync, readFileSync } from "node:fs";
import type { PipelineConfig, VerifierConfigEntry } from "../core/config.js";
import type { StepResult } from "../core/state.js";
import type { EventLog } from "../orchestration/event-log.js";
import { reconstructRunStateFromEventLog } from "../orchestration/replay.js";
import { loadTraceById, type PipelineTrace } from "../observability/trace.js";
import { buildCriteriaSnapshot } from "./criteria-snapshot.js";
import {
  loadEvidenceBundle,
  rebuildEvidenceBundleFromTrace,
  type EvidenceBundle,
} from "./evidence-bundle.js";
import { configuredVerifiers, runConfiguredVerifiers } from "./run-verifiers.js";
import type { VerifierResult, VerifierVerdict } from "./types.js";

export interface ReevaluationDrift {
  verifierId: string;
  before: VerifierVerdict;
  after: VerifierVerdict;
}

export interface ReevaluationReport {
  schemaVersion: 1;
  runId: string;
  criteriaSnapshotMatch: boolean;
  before: VerifierResult[];
  after: VerifierResult[];
  drift: ReevaluationDrift[];
}

/** Verifier types re-run by default (deterministic); `review-verdict` needs `--include-llm`. */
const DETERMINISTIC_TYPES: ReadonlySet<string> = new Set([
  "command",
  "syntax",
  "contract-assertion",
  "guardrail-scan",
]);
const LLM_REPLAY_TYPES: ReadonlySet<string> = new Set(["review-verdict"]);

export function selectReevaluateVerifiers(
  entries: VerifierConfigEntry[],
  includeLlm: boolean,
): VerifierConfigEntry[] {
  return entries.filter(
    (entry) =>
      DETERMINISTIC_TYPES.has(entry.type) || (includeLlm && LLM_REPLAY_TYPES.has(entry.type)),
  );
}

function resolveBundle(runId: string, bundle?: EvidenceBundle): EvidenceBundle | null {
  if (bundle) return bundle;
  const stored = loadEvidenceBundle(runId);
  if (stored) return stored;
  const trace = loadTraceById(runId);
  return trace ? rebuildEvidenceBundleFromTrace(trace) : null;
}

function buildStepResultsFromTrace(trace: PipelineTrace | null): Record<string, StepResult> {
  const stepResults: Record<string, StepResult> = {};
  for (const step of trace?.steps ?? []) {
    stepResults[step.name] = {
      status: "success",
      round: step.round,
      ...(step.observation ? { observation: step.observation } : {}),
      ...(step.observation?.summary ? { summary: step.observation.summary } : {}),
    };
  }
  return stepResults;
}

function computeCriteriaSnapshotMatch(bundle: EvidenceBundle, config?: PipelineConfig): boolean {
  const snapshot = bundle.criteriaSnapshot;
  const verifiers = config ? (config.completion?.verifiers ?? []) : snapshot.verifiers;
  const rubric = config ? config.completion?.rubric : snapshot.rubric;
  const current = buildCriteriaSnapshot({
    contract: snapshot.contract,
    verifiers,
    rubric,
    baseDir: bundle.change.repoRoot,
  });
  return current.hash === snapshot.hash;
}

export async function reevaluateRun(input: {
  runId: string;
  bundle?: EvidenceBundle;
  config?: PipelineConfig;
  includeLlm?: boolean;
  eventLog?: EventLog;
  signal?: AbortSignal;
}): Promise<ReevaluationReport> {
  const { runId } = input;
  const bundle = resolveBundle(runId, input.bundle);
  if (!bundle) {
    throw new Error(
      `No evidence bundle for run "${runId}" (and it could not be rebuilt from a trace).`,
    );
  }

  const criteriaSnapshotMatch = computeCriteriaSnapshotMatch(bundle, input.config);

  const trace = loadTraceById(runId);
  const stepResults = buildStepResultsFromTrace(trace);
  if (input.eventLog) {
    const replayed = reconstructRunStateFromEventLog(input.eventLog, runId);
    for (const [stepName, state] of Object.entries(replayed.steps)) {
      const existing: StepResult = stepResults[stepName] ?? { status: "success" };
      stepResults[stepName] = {
        ...existing,
        status:
          state.status === "unknown" ? existing.status : (state.status as StepResult["status"]),
        round: state.round ?? existing.round,
      };
    }
  }

  let diff: string | undefined;
  const patchPath = bundle.change.patchRef;
  if (patchPath && existsSync(patchPath)) {
    try {
      diff = readFileSync(patchPath, "utf8");
    } catch {
      diff = undefined;
    }
  }

  const entries = selectReevaluateVerifiers(
    input.config ? configuredVerifiers(input.config) : bundle.criteriaSnapshot.verifiers,
    input.includeLlm === true,
  );
  const baseConfig: PipelineConfig =
    input.config ??
    ({
      providers: {},
      pipeline: {},
      completion: {
        verifiers: bundle.criteriaSnapshot.verifiers,
        ...(bundle.criteriaSnapshot.rubric ? { rubric: bundle.criteriaSnapshot.rubric } : {}),
      },
    } as PipelineConfig);
  const config: PipelineConfig = {
    ...baseConfig,
    completion: { ...baseConfig.completion, verifiers: entries },
  };

  const after =
    entries.length === 0
      ? []
      : await runConfiguredVerifiers({
          config,
          runId,
          stepResults,
          completionContract: bundle.criteriaSnapshot.contract,
          reviewStepName: baseConfig.retry?.reviewStep ?? "review",
          ...(bundle.change.repoRoot ? { workDir: bundle.change.repoRoot } : {}),
          change: {
            ...(diff !== undefined ? { diff } : {}),
            files: bundle.change.filesModified,
            ...(bundle.change.repoRoot ? { workDir: bundle.change.repoRoot } : {}),
            ...(bundle.change.baseRef ? { baseRef: bundle.change.baseRef } : {}),
          },
          prompt: bundle.criteriaSnapshot.contract.specSummary,
          signal: input.signal,
        });

  const before = bundle.checks ?? [];
  const beforeById = new Map(before.map((result) => [result.verifierId, result]));
  const drift: ReevaluationDrift[] = [];
  for (const result of after) {
    const prior = beforeById.get(result.verifierId);
    if (prior && prior.verdict !== result.verdict) {
      drift.push({ verifierId: result.verifierId, before: prior.verdict, after: result.verdict });
    }
  }

  return { schemaVersion: 1, runId, criteriaSnapshotMatch, before, after, drift };
}
