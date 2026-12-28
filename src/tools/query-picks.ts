/**
 * runoff_query_candidates — Query candidate pick history from ~/.runoff/picks/picks.jsonl.
 *
 * Returns per-provider win statistics and recent pick entries, so users can
 * verify what the system has learned from their candidate decisions.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadPickHistory, providerWinStats } from "../runtime/pick-history.js";
import { mcpJson, mcpErrorFrom } from "./mcp-response.js";

const PICKS_DESCRIPTION = [
  "Query candidate pick history (~/.runoff/picks/picks.jsonl).",
  "Returns provider win statistics and recent picks so you can verify what the system",
  "learned from your candidate decisions. Use format='stats' for win rates, 'entries' for raw picks.",
].join(" ");

export function register(server: McpServer) {
  const registerAs = (name: string, description: string) => {
  server.tool(
    name,
    description,
    {
      format: z
        .enum(["stats", "entries", "both"])
        .optional()
        .describe("Response shape — stats (win rates per provider), entries (raw picks), both (default)"),
      provider: z.string().optional().describe("Filter entries by provider name (winner or participant)"),
      limit: z.number().optional().describe("Max entries to return (most recent first, default 20)"),
      since: z.string().optional().describe("ISO timestamp — entries on or after"),
    },
    async ({ format = "both", provider, limit = 20, since }) => {
      try {
        let picks = loadPickHistory();

        if (since) {
          const sinceMs = new Date(since).getTime();
          picks = picks.filter((p) => new Date(p.ts).getTime() >= sinceMs);
        }
        if (provider) {
          picks = picks.filter(
            (p) => p.winnerProvider === provider || p.providers.includes(provider),
          );
        }

        const recentEntries = [...picks].reverse().slice(0, limit);
        const stats = providerWinStats(picks);

        const result: Record<string, unknown> = {
          totalPicks: picks.length,
        };

        if (format === "stats" || format === "both") {
          result.providerStats = stats;
          result.nextRetune = picks.length > 0
            ? `after ${10 - (picks.length % 10)} more picks`
            : "after 10 picks";
        }
        if (format === "entries" || format === "both") {
          result.entries = recentEntries;
        }

        return mcpJson(result);
      } catch (err: unknown) {
        return mcpErrorFrom("query-picks error", err);
      }
    },
  );
  };
  registerAs("runoff_query_candidates", PICKS_DESCRIPTION);
  registerAs(
    "runoff_query_picks",
    `[deprecated — use runoff_query_candidates] ${PICKS_DESCRIPTION}`,
  );
}
