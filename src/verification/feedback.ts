/**
 * H1 — Verifier failure feedback: turn failing/inconclusive verifier checks into a
 * compact, redacted, instruction-neutralized structure fed back into the next round's prompt.
 *
 * See docs/design/harness-feedback-tech-design.md §2.
 */

import { redactSecretsInText } from "../orchestration/guardrail-scan.js";
import { collectVerifierEvidenceRefs, type VerifierResult } from "./types.js";

export interface VerificationFeedbackItem {
  verifierId: string;
  kind: VerifierResult["kind"];
  verdict: "fail" | "inconclusive";
  checkId?: string;
  detail?: string;
  exitCode?: number;
  evidenceRefs?: string[];
}

export interface VerificationFeedback {
  schemaVersion: 1;
  round?: number;
  stepName?: string;
  items: VerificationFeedbackItem[];
}

export const VERIFICATION_FEEDBACK_MAX_ITEMS = 8;
export const VERIFICATION_FEEDBACK_MAX_DETAIL_CHARS = 600;

/**
 * Treat verifier output (command stderr, test logs, etc.) as untrusted data:
 * redact secrets, drop control characters, neutralize markdown headings / code fences
 * that could open a new prompt section, and truncate.
 */
export function sanitizeVerifierDetail(raw: string, maxChars: number): string {
  let text = redactSecretsInText(raw);
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  text = text.replace(/\r\n?/g, "\n");
  text = text.replace(/<\/?verification_feedback>/gi, "[verification_feedback]");
  text = text.replace(/```/g, "'''");
  text = text.replace(/(^|\n)([ \t]*)#{1,6}/g, "$1$2\\#");
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}…`;
  }
  return text;
}

/**
 * Collect failing (`fail`) and `inconclusive` verifier checks. Returns `undefined` when
 * every result is `pass` / `skip` (or the list is empty).
 *
 * `verdict` is always derived from checks (`aggregateVerifierVerdict`), so a failing result
 * always has at least one non-pass check.
 */
export function collectVerificationFeedback(
  results: VerifierResult[],
  opts: { round?: number; stepName?: string; maxItems?: number; maxDetailChars?: number } = {},
): VerificationFeedback | undefined {
  const maxItems = opts.maxItems ?? VERIFICATION_FEEDBACK_MAX_ITEMS;
  const maxDetailChars = opts.maxDetailChars ?? VERIFICATION_FEEDBACK_MAX_DETAIL_CHARS;
  const items: VerificationFeedbackItem[] = [];

  for (const result of results) {
    if (result.verdict !== "fail" && result.verdict !== "inconclusive") continue;
    const refs = collectVerifierEvidenceRefs(result.checks);
    for (const check of result.checks) {
      if (check.status !== "fail" && check.status !== "inconclusive") continue;
      if (items.length >= maxItems) break;
      const item: VerificationFeedbackItem = {
        verifierId: result.verifierId,
        kind: result.kind,
        verdict: check.status,
        checkId: check.id,
      };
      if (check.detail !== undefined) item.detail = sanitizeVerifierDetail(check.detail, maxDetailChars);
      if (check.exitCode !== undefined) item.exitCode = check.exitCode;
      if (refs.length > 0) {
        item.evidenceRefs = refs.map((ref) => sanitizeVerifierDetail(ref, maxDetailChars));
      }
      items.push(item);
    }
    if (items.length >= maxItems) break;
  }

  if (items.length === 0) return undefined;
  return {
    schemaVersion: 1,
    ...(opts.round !== undefined ? { round: opts.round } : {}),
    ...(opts.stepName !== undefined ? { stepName: opts.stepName } : {}),
    items,
  };
}

/** Deterministic plain-text rendering used for prompt injection and observation. */
export function formatVerificationFeedback(feedback: VerificationFeedback): string {
  const scopeBits: string[] = [];
  if (feedback.round !== undefined) scopeBits.push(`round ${feedback.round}`);
  if (feedback.stepName) scopeBits.push(`step ${feedback.stepName}`);
  const scope = scopeBits.length > 0 ? ` (${scopeBits.join(", ")})` : "";
  const lines = [`Verification feedback${scope}: ${feedback.items.length} finding(s)`];
  for (const item of feedback.items) {
    const label = sanitizeVerifierDetail(
      item.checkId ? `${item.verifierId}/${item.checkId}` : item.verifierId,
      200,
    );
    const meta: string[] = [];
    if (item.exitCode !== undefined) meta.push(`exitCode=${item.exitCode}`);
    if (item.evidenceRefs?.length) {
      meta.push(`refs=${item.evidenceRefs.map((ref) => sanitizeVerifierDetail(ref, 300)).join(",")}`);
    }
    const suffix = meta.length > 0 ? ` (${meta.join("; ")})` : "";
    lines.push(`- [${item.verdict}] ${label}: ${item.detail ?? "(no detail)"}${suffix}`);
  }
  return lines.join("\n");
}

/**
 * H1: pick the formatted feedback for a step/round — only when it was produced for the same step
 * in the immediately preceding round (no stale replay, no cross-step injection).
 */
export function selectVerificationFeedbackForStep(
  feedback: VerificationFeedback | undefined,
  opts: { stepName: string; round: number },
): string | undefined {
  if (!feedback) return undefined;
  if (feedback.stepName !== opts.stepName) return undefined;
  if (feedback.round === undefined || feedback.round !== opts.round - 1) return undefined;
  return formatVerificationFeedback(feedback);
}
