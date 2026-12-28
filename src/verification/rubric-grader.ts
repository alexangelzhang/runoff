/**
 * `rubric` verifier — grades the change against a rubric markdown (R3).
 *
 * Reuses the rubric-judge data shapes (RubricScore / RubricWeight); the LLM judge only scores,
 * the pass/fail threshold is deterministic (tech design §6.2):
 *  - any must-have (weight 3) item failed → fail; all must-haves passed → pass;
 *  - no must-have → weighted score >= `completion.rubricThreshold` (default 0.8) → pass, else fail;
 *  - unparseable / missing score → inconclusive; no rubric configured → skip.
 */

import { resolveJudgeProvider, type RubricAxis, type RubricScore, type RubricWeight } from "../orchestration/rubric-judge.js";
import { isTextResponse } from "../providers/types.js";
import { resolveRubricText } from "./criteria-snapshot.js";
import type { Verifier, VerifierResult, VerifierRunInput } from "./types.js";

export const DEFAULT_RUBRIC_THRESHOLD = 0.8;

const AXES: readonly RubricAxis[] = ["file_change", "spec_alignment", "integrity", "runtime"];

function normalizeAxis(value: unknown): RubricAxis {
  return typeof value === "string" && (AXES as readonly string[]).includes(value)
    ? (value as RubricAxis)
    : "spec_alignment";
}

function normalizeWeight(value: unknown): RubricWeight {
  return value === 1 || value === 2 || value === 3 ? value : 2;
}

/** Parse the judge's JSON output (`{ scores: [{ criterion, axis, weight, pass, reasoning }] }`). */
export function parseRubricScoreJson(text: string): RubricScore | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const rawScores = (parsed as { scores?: unknown })?.scores;
  if (!Array.isArray(rawScores) || rawScores.length === 0) return null;
  const items: RubricScore["items"] = [];
  for (const raw of rawScores) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    if (typeof row.criterion !== "string" || !row.criterion.trim()) continue;
    if (typeof row.pass !== "boolean") continue;
    items.push({
      criterion: row.criterion,
      axis: normalizeAxis(row.axis),
      weight: normalizeWeight(row.weight),
      pass: row.pass,
      reasoning: typeof row.reasoning === "string" ? row.reasoning : "",
    });
  }
  if (items.length === 0) return null;
  const totalWeight = items.reduce((sum, item) => sum + item.weight, 0);
  const passedWeight = items.reduce((sum, item) => sum + (item.pass ? item.weight : 0), 0);
  return { score: totalWeight > 0 ? passedWeight / totalWeight : 0, items };
}

export interface RubricOutcome {
  verdict: "pass" | "fail";
  detail: string;
}

function formatRubricDetail(score: RubricScore, threshold: number): string {
  const lines = score.items.map(
    (item) =>
      `- [weight=${item.weight}] ${item.pass ? "pass" : "fail"} ${item.criterion}${
        item.reasoning ? ` — ${item.reasoning}` : ""
      }`,
  );
  return [`score=${score.score.toFixed(2)} threshold=${threshold}`, ...lines].join("\n");
}

/** Deterministic threshold evaluation (must-have first, weighted score fallback). */
export function evaluateRubricScore(
  score: RubricScore,
  threshold: number = DEFAULT_RUBRIC_THRESHOLD,
): RubricOutcome {
  const detail = formatRubricDetail(score, threshold);
  const mustHaves = score.items.filter((item) => item.weight === 3);
  if (mustHaves.length > 0) {
    const failed = mustHaves.filter((item) => !item.pass);
    if (failed.length > 0) {
      return {
        verdict: "fail",
        detail: `must-have failed: ${failed.map((item) => item.criterion).join("; ")}\n${detail}`,
      };
    }
    return { verdict: "pass", detail: `must-have satisfied (${mustHaves.length})\n${detail}` };
  }
  if (score.score >= threshold) {
    return { verdict: "pass", detail };
  }
  return { verdict: "fail", detail: `score ${score.score.toFixed(2)} < threshold ${threshold}\n${detail}` };
}

function buildRubricGradingPrompt(input: {
  rubric: string;
  taskDescription: string;
  diff: string;
}): string {
  return `You are a code review expert scoring a patch against a rubric.

## Task
${input.taskDescription}

## Rubric
${input.rubric}

## Patch to evaluate
\`\`\`diff
${input.diff.slice(0, 8000)}
\`\`\`

## Instructions
For each rubric item, determine whether the patch satisfies it (pass: true/false).
Weights: 1 = nice-to-have, 2 = important, 3 = must-have.
Provide a one-sentence reasoning per item.

Output valid JSON only — no markdown, no explanation:
{
  "scores": [
    { "criterion": "...", "axis": "spec_alignment", "weight": 2, "pass": true, "reasoning": "..." }
  ]
}`;
}

export function createRubricVerifier(entry: { id: string; rubric?: string }): Verifier {
  return {
    id: entry.id,
    kind: "llm",
    async run(input: VerifierRunInput): Promise<VerifierResult> {
      const started = Date.now();
      const checkId = `${entry.id}:rubric`;
      const make = (
        status: VerifierResult["verdict"],
        detail: string,
        evidenceRefs: string[] = ["rubric"],
      ): VerifierResult => ({
        verifierId: entry.id,
        kind: "llm",
        verdict: status,
        checks: [{ id: checkId, status, detail, evidenceRefs }],
        evidenceRefs,
        durationMs: Date.now() - started,
      });

      const config = input.config;
      const rubricText = resolveRubricText(entry.rubric ?? config?.completion?.rubric, input.change.workDir);
      const threshold = config?.completion?.rubricThreshold ?? DEFAULT_RUBRIC_THRESHOLD;

      if (!rubricText) return make("skip", "no rubric configured");
      if (!config) return make("inconclusive", "no pipeline config available for rubric grading");
      const diff = input.change.diff ?? "";
      if (!diff.trim()) return make("inconclusive", "no change diff available for rubric grading");
      const judge = resolveJudgeProvider(config);
      if (!judge) return make("inconclusive", "no judge provider available for rubric grading");

      let response;
      try {
        response = await judge.provider.execute({
          prompt: buildRubricGradingPrompt({
            rubric: rubricText,
            taskDescription: input.taskDescription ?? input.runId,
            diff,
          }),
          signal: input.signal,
        });
      } catch (err: unknown) {
        return make(
          "inconclusive",
          `rubric grading failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!isTextResponse(response) || response.failed) {
        return make("inconclusive", `rubric grading failed: ${response.error ?? "unknown error"}`);
      }
      const parsed = parseRubricScoreJson(response.content ?? "");
      if (!parsed) return make("inconclusive", "rubric grading returned unparseable output");
      const outcome = evaluateRubricScore(parsed, threshold);
      return make(outcome.verdict, outcome.detail, ["rubric", `judge=${judge.name}`]);
    },
  };
}
