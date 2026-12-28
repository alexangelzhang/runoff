/**
 * H4 — Bandit candidate selection: Thompson sampling over per-provider win history
 * (`picks.jsonl`) to pick a winner among parallel candidates when configured with
 * `runtime.candidateSelection: "bandit"` (only honoured together with
 * `runtime.candidateFinalize: "auto-pick"`; `human` stays the default).
 *
 * See docs/design/harness-feedback-tech-design.md §5.
 */

import { providerWinStats, type PickHistoryEntry } from "../runtime/pick-history.js";

function normalSample(u1: number, u2: number): number {
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** Marsaglia & Tsang (2000) gamma sampler; `shape` is clamped to >= 1 by the caller. */
export function sampleGamma(shape: number, rng: () => number = Math.random): number {
  if (!(shape > 0) || !Number.isFinite(shape)) return 1;
  if (shape < 1) {
    const u = rng() || Number.EPSILON;
    return sampleGamma(shape + 1, rng) * Math.pow(u, 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let i = 0; i < 100; i++) {
    let x: number;
    let v: number;
    do {
      const u1 = rng() || Number.EPSILON;
      const u2 = rng();
      x = normalSample(u1, u2);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng() || Number.EPSILON;
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return d;
}

/**
 * Sample the winning candidate index via Thompson sampling:
 * each provider's score ~ Beta(alpha, beta), alpha = wins + 1, beta = losses + 1
 * (both clamped >= 1 so corrupted picks data cannot produce invalid parameters).
 *
 * Returns the index of the highest sample; `-1` for an empty candidate list;
 * `0` when only one candidate exists.
 */
export function sampleBanditWinner(
  providerNames: string[],
  picks: PickHistoryEntry[],
  rng: () => number = Math.random,
): number {
  if (providerNames.length === 0) return -1;
  if (providerNames.length === 1) return 0;

  const stats = providerWinStats(picks);
  let bestIndex = 0;
  let bestScore = -Infinity;
  for (let i = 0; i < providerNames.length; i++) {
    const provider = providerNames[i]!;
    const stat = stats[provider];
    const wins = Math.max(0, stat?.wins ?? 0);
    const races = Math.max(0, stat?.races ?? 0);
    const alpha = Math.max(1, wins + 1);
    const beta = Math.max(1, races - wins + 1);
    const ga = sampleGamma(alpha, rng);
    const gb = sampleGamma(beta, rng);
    const score = ga + gb > 0 ? ga / (ga + gb) : 0.5;
    const safeScore = Number.isFinite(score) ? score : 0.5;
    if (safeScore > bestScore) {
      bestScore = safeScore;
      bestIndex = i;
    }
  }
  return bestIndex;
}
