/**
 * RollbackRecord — formal rollback semantics for a pipeline run (R4).
 *
 * - `not_applied`  — terminal run never applied a patch to the source repo
 *                    (reject / failed / aborted / no workspace change).
 * - `applied`      — approved run applied its patch; `appliedPatchRef` points at the recorded
 *                    patch (`~/.runoff/evidence/<runId>.patch`).
 * - `rolled_back`  — `runoff rollback <runId>` reverted the patch (or cleaned up a no-op run).
 * - `failed`       — rollback attempt failed (missing patch / sha mismatch / conflicts).
 *
 * See docs/design/tech-design-verifiable-orchestration.md §7.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

export type RollbackStatus = "not_applied" | "applied" | "rolled_back" | "failed";

export interface RollbackRecord {
  schemaVersion: 1;
  runId: string;
  status: RollbackStatus;
  baseRef?: string;
  appliedPatchRef?: string;
  reason: string;
  at: string;
}

export function buildRollbackRecord(input: {
  runId: string;
  status: RollbackStatus;
  baseRef?: string;
  appliedPatchRef?: string;
  reason: string;
  at?: string;
}): RollbackRecord {
  return {
    schemaVersion: 1,
    runId: input.runId,
    status: input.status,
    ...(input.baseRef ? { baseRef: input.baseRef } : {}),
    ...(input.appliedPatchRef ? { appliedPatchRef: input.appliedPatchRef } : {}),
    reason: input.reason,
    at: input.at ?? new Date().toISOString(),
  };
}

/** sha256 hex digest of a file, or null when it cannot be read. */
export function sha256File(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}
