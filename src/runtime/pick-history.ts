/**
 * Pick history — shared reader for `~/.runoff/picks/picks.jsonl` (written by candidate finalize).
 *
 * Used by `runoff_query_candidates` and by H4 bandit candidate selection.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getPipelineHomeDir } from "../core/paths.js";

export interface PickHistoryEntry {
  ts: string;
  traceId: string;
  winnerIndex: number;
  winnerProvider: string;
  providers: string[];
}

export interface ProviderWinStats {
  wins: number;
  races: number;
  winRate: number;
}

export function getPickHistoryPath(): string {
  return join(getPipelineHomeDir(), "picks", "picks.jsonl");
}

/** Parse picks.jsonl tolerantly: missing file → [], bad lines / bad shapes skipped. */
export function loadPickHistory(): PickHistoryEntry[] {
  const path = getPickHistoryPath();
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const entry = JSON.parse(line) as PickHistoryEntry;
        if (!entry || typeof entry !== "object") return [];
        if (typeof entry.winnerProvider !== "string" || !Array.isArray(entry.providers)) return [];
        return [entry];
      } catch {
        return [];
      }
    });
}

/** Per-provider wins / races / win-rate, sorted by win-rate (same shape as query-picks output). */
export function providerWinStats(picks: PickHistoryEntry[]): Record<string, ProviderWinStats> {
  const stats: Record<string, { wins: number; races: number }> = {};
  for (const pick of picks) {
    if (!pick || !Array.isArray(pick.providers)) continue;
    for (const provider of pick.providers) {
      if (typeof provider !== "string") continue;
      stats[provider] ??= { wins: 0, races: 0 };
      stats[provider]!.races += 1;
      if (provider === pick.winnerProvider) {
        stats[provider]!.wins += 1;
      }
    }
  }
  return Object.fromEntries(
    Object.entries(stats)
      .sort((a, b) => b[1].wins / b[1].races - a[1].wins / a[1].races)
      .map(([name, s]) => [name, { ...s, winRate: Math.round((s.wins / s.races) * 100) / 100 }]),
  );
}
