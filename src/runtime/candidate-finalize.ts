/**
 * Race session finalization (apply winner / abort) — shared by MCP and CLI.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync, realpathSync, appendFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCheckpoint, saveCheckpoint, type PipelineState } from "../core/state.js";
import { logger } from "../core/logger.js";
import { updateTrace } from "../observability/trace.js";
import {
  deleteRaceSession,
  getRaceSession,
  type RaceCandidateSnapshot,
  type RaceSession,
} from "./candidate-registry.js";
import { SessionWorkspace } from "./workspace.js";
import { getPipelineMemory } from "../memory/pipeline-memory.js";
import { runDreamifyTune } from "../dreamify/dreamify-tuner.js";
import { buildCandidateContrast, writeCandidateContrast } from "../verification/candidate-contrast.js";

const GIT_APPLY_TIMEOUT_MS = 120_000;
const PICKS_RETUNE_EVERY = 10;

/**
 * P1-b: append pick to ~/.runoff/picks.jsonl; every PICKS_RETUNE_EVERY picks,
 * fire an async dreamify retune so retrieval weights stay data-driven.
 * Fire-and-forget — never throws, never delays applyRaceSession return.
 */
function recordRacePickAndMaybeTune(opts: {
  traceId: string;
  winnerIndex: number;
  winnerProvider: string;
  providers: string[];
}): void {
  try {
    const home = process.env.RUNOFF_HOME ?? join(
      (process.env.HOME ?? process.env.USERPROFILE ?? "/tmp"),
      ".runoff",
    );
    const picksDir = join(home, "picks");
    mkdirSync(picksDir, { recursive: true });
    const picksPath = join(picksDir, "picks.jsonl");

    const entry = JSON.stringify({
      ts: new Date().toISOString(),
      traceId: opts.traceId,
      winnerIndex: opts.winnerIndex,
      winnerProvider: opts.winnerProvider,
      providers: opts.providers,
    });
    appendFileSync(picksPath, entry + "\n", "utf8");

    // Count lines to decide whether to retune
    const lines = readFileSync(picksPath, "utf8").trim().split("\n").filter(Boolean);
    if (lines.length % PICKS_RETUNE_EVERY !== 0) return;

    // Async retune — don't block apply return
    setImmediate(() => {
      try {
        const memory = getPipelineMemory();
        const report = runDreamifyTune({ experimentId: "race-picks", memory, dryRun: false });
        if (report.improved) {
          logger.info("race-picks-tune", `Retune improved score: ${report.baseline.breakdown.score.toFixed(3)} → ${report.best.breakdown.score.toFixed(3)}`);
        }
      } catch (tuneErr: unknown) {
        logger.warn("race-picks-tune", `Retune failed (non-fatal): ${tuneErr instanceof Error ? tuneErr.message : String(tuneErr)}`);
      }
    });
  } catch (err: unknown) {
    // Never surface pick-recording errors to the caller
    logger.warn("race-picks", `Pick record failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
}

function applyPatchText(applyTargetPath: string, patchText: string): void {
  if (!patchText.trim()) {
    throw new Error("Winning candidate did not include a patch diff to apply.");
  }

  const tempDir = mkdtempSync(join(tmpdir(), "llm-race-"));
  const patchPath = join(tempDir, "winner.patch");
  writeFileSync(patchPath, patchText, "utf-8");

  try {
    try {
      // --3way handles conflicts gracefully for modified files; it fails for new files
      // that have no base in the index.  Fall back to plain apply in that case.
      execFileSync("git", ["apply", "--3way", "--binary", patchPath], {
        cwd: applyTargetPath,
        stdio: "pipe",
        timeout: GIT_APPLY_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024,
      });
    } catch {
      execFileSync("git", ["apply", "--binary", patchPath], {
        cwd: applyTargetPath,
        stdio: "pipe",
        timeout: GIT_APPLY_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024,
      });
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function hasWorkspaceArtifact(candidate: RaceCandidateSnapshot): boolean {
  return Boolean(candidate.workspacePath && candidate.workspaceRepoRoot && candidate.workspaceBaseRef);
}

function sameWorkspacePath(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  try {
    if (!existsSync(a) || !existsSync(b)) return false;
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

async function resumeCandidateWorkspace(candidate: RaceCandidateSnapshot): Promise<SessionWorkspace> {
  if (!hasWorkspaceArtifact(candidate)) {
    throw new Error(`Candidate ${candidate.providerName} does not have workspace metadata.`);
  }
  return SessionWorkspace.resume(
    candidate.workspacePath!,
    candidate.workspaceRepoRoot!,
    candidate.workspaceBaseRef!,
    candidate.providerName,
    candidate.workspaceSharedLockKey,
    { registerActive: false },
  );
}

async function applyCheckpointSessionWorkspace(
  session: RaceSession,
): Promise<{ cleaned: number; error?: string }> {
  if (!session.sessionId) return { cleaned: 0 };
  const checkpoint = await loadCheckpoint(session.sessionId);
  if (!checkpoint?.workspacePath || !checkpoint.workspaceRepoRoot || !checkpoint.workspaceBaseRef) {
    return { cleaned: 0 };
  }
  const sharedWithRace = session.candidates.some((candidate) =>
    sameWorkspacePath(candidate.workspacePath, checkpoint.workspacePath),
  );
  if (sharedWithRace) return { cleaned: 0 };

  try {
    const workspace = await SessionWorkspace.resume(
      checkpoint.workspacePath,
      checkpoint.workspaceRepoRoot,
      checkpoint.workspaceBaseRef,
      checkpoint.traceId ?? session.sessionId,
      undefined,
      { registerActive: false },
    );
    await workspace.releaseLock();
    return { cleaned: 1 };
  } catch (err: unknown) {
    return {
      cleaned: 0,
      error: `checkpoint workspace: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function cleanupCandidateWorkspace(candidate: RaceCandidateSnapshot): Promise<boolean> {
  if (!hasWorkspaceArtifact(candidate)) return false;
  const workspace = await resumeCandidateWorkspace(candidate);
  await workspace.destroy();
  return true;
}

async function updateCheckpointAfterRaceDecision(
  session: RaceSession,
  status: "approved" | "aborted",
): Promise<string[]> {
  const warnings: string[] = [];
  if (!session.sessionId) return warnings;

  const checkpoint = await loadCheckpoint(session.sessionId);
  if (!checkpoint) {
    warnings.push(`checkpoint not found for session ${session.sessionId}`);
    return warnings;
  }

  let workspaceCleared = false;
  if (checkpoint.workspacePath && checkpoint.workspaceRepoRoot && checkpoint.workspaceBaseRef) {
    try {
      const workspace = await SessionWorkspace.resume(
        checkpoint.workspacePath,
        checkpoint.workspaceRepoRoot,
        checkpoint.workspaceBaseRef,
        checkpoint.traceId,
        undefined,
        { registerActive: false },
      );
      await workspace.destroy();
      workspaceCleared = true;
    } catch (err: unknown) {
      warnings.push(`pipeline workspace: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const nextState: PipelineState = {
    ...checkpoint,
    approved: status === "approved",
    status,
    timestamp: new Date().toISOString(),
    pendingCandidateTraceId: undefined,
    candidateSnapshots: undefined,
    ...(workspaceCleared
      ? {
          workspacePath: undefined,
          workspaceRepoRoot: undefined,
          workspaceBaseRef: undefined,
        }
      : {}),
  };

  const saved = await saveCheckpoint(session.sessionId, nextState);
  if (!saved) {
    warnings.push(`failed to save checkpoint for session ${session.sessionId}`);
  }
  return warnings;
}

/** Clear race fields after apply failure so checkpoint/session are not stuck awaiting judge. */
async function clearRaceCheckpointAfterApplyFailure(session: RaceSession): Promise<string[]> {
  const warnings: string[] = [];
  if (!session.sessionId) return warnings;

  const checkpoint = await loadCheckpoint(session.sessionId);
  if (!checkpoint) {
    warnings.push(`checkpoint not found for session ${session.sessionId}`);
    return warnings;
  }

  const saved = await saveCheckpoint(session.sessionId, {
    ...checkpoint,
    pendingCandidateTraceId: undefined,
    candidateSnapshots: undefined,
    timestamp: new Date().toISOString(),
  });
  if (!saved) {
    warnings.push(`failed to save checkpoint after race apply failure for session ${session.sessionId}`);
  }
  return warnings;
}

async function releaseRaceSessionAfterApplyFailure(
  traceId: string,
  session: RaceSession,
  cleanupErrors: string[],
): Promise<number> {
  let workspacesCleaned = 0;
  const cleanup = await cleanupCandidateWorkspaces(session.candidates);
  workspacesCleaned += cleanup.cleaned;
  cleanupErrors.push(...cleanup.errors);

  cleanupErrors.push(...(await clearRaceCheckpointAfterApplyFailure(session)));

  const traceUpdated = updateTrace(traceId, { finalStatus: "failed" });
  if (!traceUpdated) {
    cleanupErrors.push("Failed to persist trace finalStatus=failed after race apply failure");
    logger.warn("race-finalize", `Trace update failed after race apply failure: ${traceId}`);
  }

  deleteRaceSession(traceId);
  return workspacesCleaned;
}

async function cleanupCandidateWorkspaces(
  candidates: RaceCandidateSnapshot[],
  excludeIndex?: number,
): Promise<{ cleaned: number; errors: string[] }> {
  let cleaned = 0;
  const errors: string[] = [];
  for (let idx = 0; idx < candidates.length; idx++) {
    if (idx === excludeIndex) continue;
    const candidate = candidates[idx]!;
    if (!hasWorkspaceArtifact(candidate)) continue;
    try {
      if (await cleanupCandidateWorkspace(candidate)) cleaned += 1;
    } catch (err: unknown) {
      errors.push(`${candidate.providerName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { cleaned, errors };
}

export async function resolveRaceTraceId(opts: {
  traceId?: string;
  sessionId?: string;
}): Promise<string> {
  if (opts.traceId?.trim()) return opts.traceId.trim();
  if (opts.sessionId?.trim()) {
    const checkpoint = await loadCheckpoint(opts.sessionId.trim());
    if (!checkpoint?.pendingCandidateTraceId) {
      throw new Error(
        `Checkpoint ${opts.sessionId} has no pendingCandidateTraceId (not awaiting judge or already finalized)`,
      );
    }
    return checkpoint.pendingCandidateTraceId;
  }
  throw new Error("Provide traceId or sessionId");
}

export async function applyRaceSession(traceId: string, winnerIndex: number): Promise<{
  status: "applied";
  traceId: string;
  winnerIndex: number;
  winnerProvider: string;
  appliedVia: "workspace" | "patch";
  filesModified?: string[];
  diffStat?: string;
  workspacesCleaned: number;
  cleanupErrors: string[];
}> {
  const session = getRaceSession(traceId);
  if (!session) {
    throw new Error(
      `No active race session found for traceId "${traceId}". It may have expired or already been applied.`,
    );
  }
  if (winnerIndex < 0 || winnerIndex >= session.candidates.length) {
    throw new Error(`Invalid winnerIndex ${winnerIndex}. Must be 0-${session.candidates.length - 1}.`);
  }

  const winner = session.candidates[winnerIndex];
  let appliedVia: "workspace" | "patch" = "workspace";
  const cleanupErrors: string[] = [];
  const checkpointCleanup = await applyCheckpointSessionWorkspace(session);
  let workspacesCleaned = checkpointCleanup.cleaned;
  if (checkpointCleanup.error) cleanupErrors.push(checkpointCleanup.error);

  try {
    if (hasWorkspaceArtifact(winner)) {
      const workspace = await resumeCandidateWorkspace(winner);
      try {
        const patch = await workspace.collectPatch();
        await workspace.applyToSource(patch.patch);
      } finally {
        try {
          await workspace.destroy();
          workspacesCleaned += 1;
        } catch (destroyErr: unknown) {
          cleanupErrors.push(
            `${winner.providerName} workspace destroy: ${destroyErr instanceof Error ? destroyErr.message : String(destroyErr)}`,
          );
        }
      }
    } else if (winner.patchText) {
      appliedVia = "patch";
      applyPatchText(session.applyTargetPath, winner.patchText);
    } else {
      throw new Error("Winning candidate did not include workspace metadata or a patch diff to apply.");
    }

    const loserCleanup = await cleanupCandidateWorkspaces(session.candidates, winnerIndex);
    workspacesCleaned += loserCleanup.cleaned;
    cleanupErrors.push(...loserCleanup.errors);

    const traceUpdated = updateTrace(traceId, {
      finalStatus: "approved",
      candidates: session.candidates.map((candidate, idx) => ({
        provider: candidate.providerName,
        durationMs: 0,
        filesModified: candidate.filesModified,
        diffStat: candidate.diffStat,
        isWinner: idx === winnerIndex,
      })),
    });
    if (!traceUpdated) {
      cleanupErrors.push("Failed to persist trace finalStatus=approved");
      logger.warn("race-finalize", `Trace update failed after race apply: ${traceId}`);
      cleanupErrors.push(...(await clearRaceCheckpointAfterApplyFailure(session)));
      deleteRaceSession(traceId);
      throw new Error(
        `Candidate winner applied to repo but trace persist failed for ${traceId}; repo may contain winner changes — do not call runoff_candidate_select again`,
      );
    }

    cleanupErrors.push(...(await updateCheckpointAfterRaceDecision(session, "approved")));
    try {
      writeCandidateContrast(
        buildCandidateContrast({ traceId, candidates: session.candidates, decision: "applied", winnerIndex }),
      );
    } catch (contrastErr: unknown) {
      logger.warn(
        "candidate-contrast",
        `Failed to record candidate contrast for ${traceId}: ${contrastErr instanceof Error ? contrastErr.message : String(contrastErr)}`,
      );
    }
    deleteRaceSession(traceId);

    recordRacePickAndMaybeTune({
      traceId,
      winnerIndex,
      winnerProvider: winner.providerName,
      providers: session.candidates.map((c) => c.providerName),
    });

    return {
      status: "applied",
      traceId,
      winnerIndex,
      winnerProvider: winner.providerName,
      appliedVia,
      filesModified: winner.filesModified,
      diffStat: winner.diffStat,
      workspacesCleaned,
      cleanupErrors,
    };
  } catch (applyErr: unknown) {
    const applyMsg = applyErr instanceof Error ? applyErr.message : String(applyErr);
    cleanupErrors.push(`race apply failed: ${applyMsg}`);
    workspacesCleaned += await releaseRaceSessionAfterApplyFailure(traceId, session, cleanupErrors);
    throw applyErr;
  }
}

export async function abortRaceSession(traceId: string, reason?: string): Promise<{
  status: "aborted";
  traceId: string;
  reason?: string;
  workspacesCleaned: number;
  cleanupErrors: string[];
}> {
  const session = getRaceSession(traceId);
  if (!session) {
    throw new Error(`No active race session found for traceId "${traceId}". It may have expired.`);
  }

  let workspacesCleaned = 0;
  const cleanupErrors: string[] = [];

  const cleanup = await cleanupCandidateWorkspaces(session.candidates);
  workspacesCleaned += cleanup.cleaned;
  cleanupErrors.push(...cleanup.errors);

  cleanupErrors.push(...(await updateCheckpointAfterRaceDecision(session, "aborted")));

  const traceUpdated = updateTrace(traceId, { finalStatus: "aborted" });
  if (!traceUpdated) {
    cleanupErrors.push("Failed to persist trace finalStatus=aborted");
    logger.warn("race-finalize", `Trace update failed after race abort: ${traceId}`);
  }
  try {
    writeCandidateContrast(
      buildCandidateContrast({ traceId, candidates: session.candidates, decision: "aborted" }),
    );
  } catch (contrastErr: unknown) {
    logger.warn(
      "candidate-contrast",
      `Failed to record candidate contrast for ${traceId}: ${contrastErr instanceof Error ? contrastErr.message : String(contrastErr)}`,
    );
  }
  deleteRaceSession(traceId);

  return {
    status: "aborted",
    traceId,
    reason,
    workspacesCleaned,
    cleanupErrors,
  };
}
