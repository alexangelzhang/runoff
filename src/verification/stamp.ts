/**
 * VerificationStamp + CommitGate (R3).
 *
 * A verification stamp records whether a run's acceptance is verified (accept → verified,
 * reject → failed, inconclusive/needs_human → inconclusive, no verifier configured → none).
 * The commit gate (`runtime.commitGate`) can block an `approved` run whose stamp is not
 * `verified` before its workspace is applied.
 *
 * See docs/design/tech-design-verifiable-orchestration.md §6.3.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getVerificationDir, isValidRunId } from "../core/paths.js";
import type { PipelineStatus } from "../core/state.js";
import type { AcceptanceAuthority, AcceptanceDecision } from "./acceptance.js";

export type VerificationStampState = "verified" | "failed" | "inconclusive" | "none";
export type CommitGateMode = "off" | "observe" | "enforce";

export interface VerificationStamp {
  schemaVersion: 1;
  runId: string;
  sha?: string;
  state: VerificationStampState;
  evidenceBundleRef?: { path: string; hash: string };
  authority?: AcceptanceAuthority;
  decidedAt: string;
}

export interface CommitGateState {
  blockedCount: number;
  lastBlockedAt?: string;
  gateBypassed?: boolean;
  overrideReason?: string;
}

/** `AcceptanceDecision.outcome → VerificationStamp.state` mapping (§6.3). */
export function stampStateFromAcceptance(acceptance?: AcceptanceDecision): VerificationStampState {
  if (!acceptance) return "none";
  switch (acceptance.outcome) {
    case "accept":
      return acceptance.authority === "none" ? "none" : "verified";
    case "reject":
      return "failed";
    case "needs_human":
    case "inconclusive":
      return "inconclusive";
  }
}

export function buildVerificationStamp(input: {
  runId: string;
  acceptance?: AcceptanceDecision;
  evidenceBundleRef?: { path: string; hash: string };
  sha?: string;
  decidedAt?: string;
}): VerificationStamp {
  return {
    schemaVersion: 1,
    runId: input.runId,
    ...(input.sha !== undefined ? { sha: input.sha } : {}),
    state: stampStateFromAcceptance(input.acceptance),
    ...(input.evidenceBundleRef ? { evidenceBundleRef: input.evidenceBundleRef } : {}),
    ...(input.acceptance ? { authority: input.acceptance.authority } : {}),
    decidedAt: input.decidedAt ?? new Date().toISOString(),
  };
}

export interface CommitGateEvaluation {
  finalStatus: PipelineStatus;
  blocked: boolean;
  bypassed: boolean;
  overridden: boolean;
  commitGate?: CommitGateState;
  stampState: VerificationStampState;
  reason?: string;
}

/**
 * Evaluate the commit gate for a run.
 *
 * - `off` / `observe` never change finalStatus;
 * - `enforce`: an `approved` run with `stampState !== "verified"` is blocked
 *   (`finalStatus: "awaiting_approval"`). None/inconclusive stamps are released after two blocks
 *   (`blockedCount >= 2`, recorded `gateBypassed: true`); `failed` stamps always block unless an
 *   explicit override reason is supplied.
 */
export function evaluateCommitGate(input: {
  mode: CommitGateMode;
  finalStatus: PipelineStatus;
  stampState: VerificationStampState;
  commitGate?: CommitGateState;
  overrideReason?: string;
}): CommitGateEvaluation {
  const { mode, stampState, overrideReason } = input;
  const previous = input.commitGate;

  if (mode !== "enforce" || input.finalStatus !== "approved" || stampState === "verified") {
    return {
      finalStatus: input.finalStatus,
      blocked: false,
      bypassed: false,
      overridden: false,
      commitGate: previous,
      stampState,
    };
  }

  if (stampState === "failed") {
    if (overrideReason) {
      return {
        finalStatus: input.finalStatus,
        blocked: false,
        bypassed: false,
        overridden: true,
        commitGate: {
          ...(previous ?? { blockedCount: 0 }),
          blockedCount: previous?.blockedCount ?? 0,
          overrideReason,
        },
        stampState,
        reason: `commit gate overridden: ${overrideReason}`,
      };
    }
    return {
      finalStatus: "awaiting_approval",
      blocked: true,
      bypassed: false,
      overridden: false,
      commitGate: {
        ...(previous ?? { blockedCount: 0 }),
        blockedCount: (previous?.blockedCount ?? 0) + 1,
        lastBlockedAt: new Date().toISOString(),
      },
      stampState,
      reason: "commit gate: stamp state failed",
    };
  }

  const blockedCount = previous?.blockedCount ?? 0;
  if (blockedCount >= 2) {
    return {
      finalStatus: input.finalStatus,
      blocked: false,
      bypassed: true,
      overridden: false,
      commitGate: { ...(previous ?? { blockedCount }), blockedCount, gateBypassed: true },
      stampState,
      reason: "commit gate bypassed after two blocks",
    };
  }
  return {
    finalStatus: "awaiting_approval",
    blocked: true,
    bypassed: false,
    overridden: false,
    commitGate: { blockedCount: blockedCount + 1, lastBlockedAt: new Date().toISOString() },
    stampState,
    reason: `commit gate: stamp state ${stampState}`,
  };
}

export function getVerificationStampPath(runId: string): string {
  if (!isValidRunId(runId)) throw new Error(`Invalid runId: ${runId}`);
  return join(getVerificationDir(), `${runId}.json`);
}

export function writeVerificationStamp(stamp: VerificationStamp): string {
  const path = getVerificationStampPath(stamp.runId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(stamp, null, 2), "utf8");
  return path;
}

/** CLI-inspection mirror of `state.commitGate` (`~/.runoff/verification/gate/<runId>.json`). */
export function getCommitGateMirrorPath(runId: string): string {
  return join(getVerificationDir(), "gate", `${runId}.json`);
}

export function writeCommitGateMirror(runId: string, commitGate: CommitGateState | undefined): string | undefined {
  if (!commitGate) return undefined;
  const path = getCommitGateMirrorPath(runId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(commitGate, null, 2), "utf8");
  return path;
}
