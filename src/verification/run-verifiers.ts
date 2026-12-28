/**
 * Run configured verifiers — run-level (entries without `step`) or step-level
 * (entries whose `step === stepName`).
 */

import type { PipelineConfig, VerifierConfigEntry } from "../core/config.js";
import type { CompletionContract, StepResult } from "../core/state.js";
import { createVerifier, verifierKindForType } from "./registry.js";
import type { VerifierCheck, VerifierResult, VerifierRunInput } from "./types.js";

export interface RunConfiguredVerifiersInput {
  config: PipelineConfig;
  runId: string;
  stepResults: Record<string, StepResult>;
  completionContract?: CompletionContract;
  reviewStepName?: string;
  workDir?: string;
  change?: VerifierRunInput["change"];
  round?: number;
  /** When set: only step-scoped entries for this step run. */
  stepName?: string;
  /** R3: task description / prompt for rubric grading. */
  prompt?: string;
  signal?: AbortSignal;
}

export function configuredVerifiers(config: PipelineConfig): VerifierConfigEntry[] {
  return config.completion?.verifiers ?? [];
}

export function hasConfiguredVerifiers(config: PipelineConfig): boolean {
  return configuredVerifiers(config).length > 0;
}

/** True when at least one verifier entry is scoped to `stepName`. */
export function hasStepScopedVerifiers(config: PipelineConfig, stepName: string): boolean {
  return configuredVerifiers(config).some((entry) => entry.step === stepName);
}

/** Concatenated step output text scanned by `guardrail-scan`. */
export function collectObservationText(stepResults: Record<string, StepResult>): string {
  const parts: string[] = [];
  for (const [stepName, stepResult] of Object.entries(stepResults)) {
    const bits = [stepResult.summary, stepResult.explanation, stepResult.code, stepResult.changes].filter(
      (bit): bit is string => Boolean(bit && bit.length > 0),
    );
    if (bits.length > 0) parts.push(`# ${stepName}\n${bits.join("\n")}`);
  }
  return parts.join("\n\n");
}

function crashResult(entry: VerifierConfigEntry, err: unknown): VerifierResult {
  const message = err instanceof Error ? err.message : String(err);
  const check: VerifierCheck = {
    id: entry.id,
    status: "inconclusive",
    detail: `verifier crashed: ${message}`,
    evidenceRefs: [],
  };
  return {
    verifierId: entry.id,
    kind: verifierKindForType(entry.type),
    verdict: "inconclusive",
    checks: [check],
    evidenceRefs: [],
  };
}

export async function runConfiguredVerifiers(
  input: RunConfiguredVerifiersInput,
): Promise<VerifierResult[]> {
  const entries = configuredVerifiers(input.config);
  if (entries.length === 0) return [];
  const selected = input.stepName
    ? entries.filter((entry) => entry.step === input.stepName)
    : entries.filter((entry) => !entry.step);
  if (selected.length === 0) return [];

  const observationText = collectObservationText(input.stepResults);
  const runInput: VerifierRunInput = {
    runId: input.runId,
    stepName: input.stepName,
    round: input.round,
    change: {
      ...(input.change ?? {}),
      ...(input.workDir ? { workDir: input.workDir } : {}),
    },
    contract: input.completionContract,
    reviewStepName: input.reviewStepName,
    stepResults: input.stepResults,
    observationText,
    config: input.config,
    taskDescription: input.prompt,
    signal: input.signal,
  };

  const results: VerifierResult[] = [];
  for (const entry of selected) {
    const verifier = createVerifier(entry);
    try {
      results.push(await verifier.run(runInput));
    } catch (err: unknown) {
      results.push(crashResult(entry, err));
    }
  }
  return results;
}
