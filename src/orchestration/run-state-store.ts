/**
 * PipelineRunStateStore — single write path for a pipeline run's mutable state.
 *
 * `runPipelineDAGLoop` is the only writer of `MutablePipelineRunState`. Every
 * mutation goes through a named operation here so that:
 * - step status transitions are validated in one place (`assertStepTransition`);
 * - derived views (knowledge / candidate / review feedback / failure counters)
 *   have one owner instead of ad-hoc assignments across the runner;
 * - readers (checkpoint snapshot, observation builders, host callbacks) can
 *   keep holding the same `state` object reference and treat it as read-only.
 *
 * `snapshot` is intentionally exposed for those read-only consumers; do not
 * mutate it directly outside this class.
 */

import {
  assertStepTransition,
  type CompletionContract,
  type ResumeReusePlanReport,
  type StepResult,
  type StepStatus,
} from "../core/state.js";
import type { Candidate } from "../core/candidate.js";
import type { FailureReason } from "../routing/retry-strategy.js";
import type { StepTrace } from "../observability/trace.js";
import type { RaceCandidateSnapshot } from "../runtime/candidate-registry.js";
import type { AgentId } from "./multi-agent-types.js";
import type { LastRecovery } from "./round-control.js";
import { SharedContext } from "./shared-context.js";

export type MutablePipelineRunState = {
  stepResults: Record<string, StepResult>;
  stepTraces: StepTrace[];
  globalKnowledge: Record<string, string>;
  candidate: Candidate;
  approved: boolean;
  lastReviewFeedback: string;
  /** Phase 5.5: drives retry provider selection on round > 1. */
  lastRetryFailure?: { reason: FailureReason; error?: string; provider?: string };
  /** Last orchestrator recovery decision for this run (audit / observation). */
  lastRecovery?: LastRecovery;
  /** 1-based failed-execution count per step. */
  stepFailureCounts?: Record<string, number>;
  /** Next-round agent identity overrides from fallback / retry withAgent. */
  pendingAgentOverrides?: Record<string, AgentId>;
  pendingCandidateTraceId?: string;
  candidateSnapshots?: RaceCandidateSnapshot[];
  /** Resume planner report applied at DAG-loop start. */
  resumeReusePlan?: ResumeReusePlanReport;
  /** Parallel-stage branch/merge (Phase 7.4); recreated each round. */
  sharedContext?: SharedContext;
  /** Session completion contract; updated after generator/evaluator steps. */
  completionContract?: CompletionContract;
  /** R0: run-level verifier results (run-scoped entries). */
  verifierResults?: import("../verification/types.js").VerifierResult[];
  /** H1: latest verifier failure feedback (fed into the next round's prompt). */
  verificationFeedback?: import("../verification/feedback.js").VerificationFeedback;
  /** R0: minimal acceptance judgment derived from verifier results. */
  acceptance?: import("../verification/acceptance.js").AcceptanceDecision;
  /** R1: frozen acceptance criteria for this run (written at run start). */
  criteriaSnapshot?: import("../verification/criteria-snapshot.js").CriteriaSnapshot;
  /** R3: commit-gate counter for a gate-parked run. */
  commitGate?: import("../verification/stamp.js").CommitGateState;
  /** R4: rollback record (applied / not_applied / rolled_back / failed). */
  rollback?: import("../verification/rollback.js").RollbackRecord;
};

export class PipelineRunStateStore {
  constructor(private readonly state: MutablePipelineRunState) {}

  /** Underlying state object — read-only for consumers (checkpoint snapshot, hooks). */
  get snapshot(): MutablePipelineRunState {
    return this.state;
  }

  // --- Read accessors (loop hot path) ---

  get stepResults(): Record<string, StepResult> {
    return this.state.stepResults;
  }

  get globalKnowledge(): Record<string, string> {
    return this.state.globalKnowledge;
  }

  get candidate(): Candidate {
    return this.state.candidate;
  }

  get approved(): boolean {
    return this.state.approved;
  }

  get lastReviewFeedback(): string {
    return this.state.lastReviewFeedback;
  }

  // --- Run-level writes ---

  /** Seed the session completion contract when the caller supplied one and state lacks it. */
  ensureCompletionContract(contract: CompletionContract | undefined): void {
    if (contract && !this.state.completionContract) {
      this.state.completionContract = contract;
    }
  }

  setCompletionContract(contract: CompletionContract): void {
    this.state.completionContract = contract;
  }

  setResumeReusePlan(report: ResumeReusePlanReport): void {
    this.state.resumeReusePlan = report;
  }

  setCandidate(candidate: Candidate): void {
    this.state.candidate = candidate;
  }

  /** Review step outcome: approval flag + latest feedback in one write. */
  setReviewOutcome(approved: boolean, feedback: string): void {
    this.state.approved = approved;
    this.state.lastReviewFeedback = feedback;
  }

  setApproved(approved: boolean): void {
    this.state.approved = approved;
  }

  /** Merge agent insights into global knowledge in place (keeps the reference stable). */
  mergeKnowledge(insights: Record<string, string>): void {
    const target = this.state.globalKnowledge;
    for (const [key, value] of Object.entries(insights)) {
      target[key] = value;
    }
  }

  /** Round start: fresh shared-context branches, cleared candidate/judge leftovers. */
  beginRound(): void {
    this.state.pendingCandidateTraceId = undefined;
    this.state.candidateSnapshots = undefined;
    this.state.sharedContext = new SharedContext();
  }

  setCandidateState(pendingCandidateTraceId: string | undefined, candidateSnapshots: RaceCandidateSnapshot[] | undefined): void {
    this.state.pendingCandidateTraceId = pendingCandidateTraceId;
    this.state.candidateSnapshots = candidateSnapshots;
  }

  clearCandidateState(): void {
    this.state.pendingCandidateTraceId = undefined;
    this.state.candidateSnapshots = undefined;
  }

  // --- Step-level writes ---

  /**
   * Transition a step into `running` for this round. Returns the prior result
   * (for rerun-reason computation) and the transition source status.
   */
  beginStep(stepName: string, round: number): { prior?: StepResult; fromStatus: StepStatus } {
    const prior = this.state.stepResults[stepName];
    const fromStatus: StepStatus =
      prior?.status === "failed"
        ? "failed"
        : prior && prior.round === round
          ? prior.status
          : "queued";
    if (fromStatus === "queued" || fromStatus === "failed") {
      assertStepTransition(fromStatus, "running", stepName);
      this.state.stepResults[stepName] = { ...prior, round, status: "running" };
    }
    return { prior, fromStatus };
  }

  /** Validate and record a step result. */
  applyStepResult(stepName: string, result: StepResult): void {
    const from = this.state.stepResults[stepName]?.status ?? "running";
    assertStepTransition(from, result.status, stepName);
    this.state.stepResults[stepName] = result;
  }

  /** R0: attach step-scoped verifier results to an already-applied step result. */
  setStepVerifierResults(stepName: string, results: import("../verification/types.js").VerifierResult[]): void {
    const existing = this.state.stepResults[stepName];
    if (existing) existing.verifierResults = results;
  }

  /** H1: store (or clear) the latest verifier failure feedback. */
  setVerificationFeedback(feedback: import("../verification/feedback.js").VerificationFeedback | undefined): void {
    this.state.verificationFeedback = feedback;
  }

  pushTrace(trace: StepTrace): void {
    this.state.stepTraces.push(trace);
  }

  /** Increment the per-step failure counter and return the new 1-based attempt. */
  recordStepFailure(stepName: string): number {
    this.state.stepFailureCounts = this.state.stepFailureCounts ?? {};
    const attempt = (this.state.stepFailureCounts[stepName] ?? 0) + 1;
    this.state.stepFailureCounts[stepName] = attempt;
    return attempt;
  }

  setLastRecovery(recovery: LastRecovery): void {
    this.state.lastRecovery = recovery;
  }

  setLastRetryFailure(failure: { reason: FailureReason; error?: string; provider?: string }): void {
    this.state.lastRetryFailure = failure;
  }

  clearRetryFailure(): void {
    this.state.lastRetryFailure = undefined;
  }

  setAgentOverride(stepName: string, agent: AgentId): void {
    this.state.pendingAgentOverrides = {
      ...this.state.pendingAgentOverrides,
      [stepName]: agent,
    };
  }
}
