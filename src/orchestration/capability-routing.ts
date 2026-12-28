/**
 * Capability-aware step classification + fallback routing.
 *
 * `config.agents.<step>.capabilities` is the declaration source (K8s-style
 * capability declaration). When a step has no declared capabilities we fall
 * back to the legacy step-name heuristic (`review|audit|verdict`).
 */

import type { PipelineConfig } from "../core/config.js";
import type { AgentId } from "./multi-agent-types.js";
import { agentId } from "./multi-agent-types.js";

const REVIEW_CAPABILITIES = new Set(["review", "verify", "audit"]);
const IMPLEMENT_CAPABILITIES = new Set(["implement", "refactor", "plan"]);

/** Declared capabilities for a step, or undefined when the config declares none. */
export function declaredCapabilities(
  config: PipelineConfig,
  stepName: string,
): string[] | undefined {
  const caps = config.agents?.[stepName]?.capabilities;
  return caps && caps.length ? [...caps] : undefined;
}

/**
 * True when `stepName` should be treated as the reviewer/verifier.
 * Precedence: explicit `reviewStepName` → declared capabilities → step-name regex.
 */
export function isReviewCapableStep(
  config: PipelineConfig,
  stepName: string,
  reviewStepName: string,
): boolean {
  if (stepName === reviewStepName) return true;
  const caps = declaredCapabilities(config, stepName);
  if (caps) {
    return caps.some((cap) => REVIEW_CAPABILITIES.has(cap.toLowerCase()));
  }
  return /review|audit|verdict/i.test(stepName);
}

/**
 * True when `stepName` should be treated as a generator/implementer.
 * Precedence: declared capabilities → step-name heuristic (non-review).
 */
export function isImplementCapableStep(
  config: PipelineConfig,
  stepName: string,
  reviewStepName: string,
): boolean {
  if (stepName === reviewStepName) return false;
  const caps = declaredCapabilities(config, stepName);
  if (caps) {
    if (caps.some((cap) => REVIEW_CAPABILITIES.has(cap.toLowerCase()))) return false;
    return caps.some((cap) => IMPLEMENT_CAPABILITIES.has(cap.toLowerCase()));
  }
  return !/review|audit|verdict/i.test(stepName);
}

/**
 * Declared fallback agent for a step (`agents.<step>.fallback`), used by
 * orchestrators to return `RecoveryAction.fallback` on step failure.
 */
export function resolveFallbackAgent(
  config: PipelineConfig,
  stepName: string,
): AgentId | undefined {
  const fallback = config.agents?.[stepName]?.fallback;
  return fallback ? agentId(fallback) : undefined;
}
