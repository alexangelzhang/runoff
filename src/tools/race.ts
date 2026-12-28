/**
 * runoff_candidate_select / runoff_candidate_abort — candidate session finalization tools.
 *
 * The old names `runoff_race_apply` / `runoff_race_abort` remain registered as deprecated
 * aliases until the next major (docs/migration/candidate-tools.md).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { applyRaceSession, abortRaceSession } from "../runtime/candidate-finalize.js";
import { mcpJson, mcpErrorFrom } from "./mcp-response.js";

const SELECT_DESCRIPTION =
  "Finalize a candidate-parallel run: apply the selected candidate's changes to the source repo, clean up all candidate workspaces, and update the trace status.";
const ABORT_DESCRIPTION =
  "Abort a candidate session, reject all candidates, and clean up all candidate workspaces without applying anything.";

export function register(server: McpServer) {
  const selectShape = {
    traceId: z.string().describe("The traceId returned by runoff_run_pipeline for a candidate-parallel run"),
    winnerIndex: z.number().describe("The index of the selected candidate (0-based)"),
  };
  const abortShape = {
    traceId: z.string().describe("The traceId returned by runoff_run_pipeline for a candidate-parallel run"),
    reason: z.string().optional().describe("Reason for aborting the candidate session"),
  };

  const select = async ({ traceId, winnerIndex }: { traceId: string; winnerIndex: number }) => {
    try {
      const result = await applyRaceSession(traceId, winnerIndex);
      return mcpJson(result);
    } catch (err: unknown) {
      return mcpErrorFrom("Candidate select error", err);
    }
  };
  const abort = async ({ traceId, reason }: { traceId: string; reason?: string }) => {
    try {
      const result = await abortRaceSession(traceId, reason);
      return mcpJson(result);
    } catch (err: unknown) {
      return mcpErrorFrom("Candidate abort error", err);
    }
  };

  server.tool("runoff_candidate_select", SELECT_DESCRIPTION, selectShape, select);
  server.tool(
    "runoff_race_apply",
    `[deprecated — use runoff_candidate_select] ${SELECT_DESCRIPTION}`,
    selectShape,
    select,
  );
  server.tool("runoff_candidate_abort", ABORT_DESCRIPTION, abortShape, abort);
  server.tool(
    "runoff_race_abort",
    `[deprecated — use runoff_candidate_abort] ${ABORT_DESCRIPTION}`,
    abortShape,
    abort,
  );
}
