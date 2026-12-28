import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getSessionsDir } from "./paths.js";
import { StepTrace } from "../observability/trace.js";
import type { Candidate } from "./candidate.js";
import type { PipelineConfig } from "./config.js";
import { calculateConfigHash } from "./config.js";
import { logger } from "./logger.js";
import type { RaceCandidateSnapshot } from "../runtime/candidate-registry.js";

export const CHECKPOINT_SCHEMA_VERSION = 5;
/** Oldest schema version that can be safely loaded without migration. v3→v4 only added optional fields; v4→v5 renames state fields (mapped on read). */
const OLDEST_COMPATIBLE_SCHEMA_VERSION = 3;

export type StepStatus = "queued" | "running" | "success" | "failed" | "skipped" | "cancelled";
export type PipelineStatus =
  | "queued"
  | "running"
  | "needs_clarification"
  | "approved"
  | "failed"
  | "aborted"
  | "max_rounds"
  | "awaiting_judge"
  | "awaiting_approval"
  | "awaiting_plan_approval";

/** Shared MCP/query filter list for pipeline terminal and in-flight statuses. */
export const PIPELINE_STATUS_FILTERS = [
  "approved",
  "failed",
  "max_rounds",
  "running",
  "queued",
  "needs_clarification",
  "aborted",
  "awaiting_judge",
  "awaiting_approval",
  "awaiting_plan_approval",
] as const satisfies readonly PipelineStatus[];

/** Terminal failure statuses — MCP isError and query filters. */
export const PIPELINE_TERMINAL_FAILURE_STATUSES = [
  "failed",
  "aborted",
  "max_rounds",
] as const satisfies readonly PipelineStatus[];

const STEP_TRANSITIONS: Record<StepStatus, StepStatus[]> = {
  queued: ["running", "skipped", "cancelled"],
  running: ["success", "failed", "skipped", "cancelled"],
  success: [],
  failed: ["running"],
  skipped: [],
  cancelled: [],
};

const PIPELINE_TRANSITIONS: Record<PipelineStatus, PipelineStatus[]> = {
  queued: ["running", "needs_clarification"],
  running: [
    "approved",
    "failed",
    "aborted",
    "max_rounds",
    "awaiting_judge",
    "awaiting_approval",
    "awaiting_plan_approval",
    // Scope preflight runs again on resume and can re-enter clarification.
    "needs_clarification",
  ],
  needs_clarification: ["running", "failed", "aborted"],
  approved: [],
  failed: ["running", "needs_clarification"],
  aborted: ["running", "needs_clarification"],
  max_rounds: ["running", "needs_clarification"],
  awaiting_judge: ["approved", "failed", "aborted"],
  awaiting_approval: ["running", "failed", "aborted", "needs_clarification"],
  awaiting_plan_approval: ["running", "failed", "aborted", "needs_clarification"],
};

/** Runtime guard: unknown status strings are not validated by {@link assertPipelineTransition}. */
export function isPipelineStatus(value: unknown): value is PipelineStatus {
  return (
    typeof value === "string" &&
    (PIPELINE_STATUS_FILTERS as readonly string[]).includes(value)
  );
}

export function assertStepTransition(from: StepStatus, to: StepStatus, stepName?: string): void {
  const allowed = STEP_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    const label = stepName ? ` for step "${stepName}"` : "";
    throw new Error(`Invalid step status transition${label}: "${from}" → "${to}"`);
  }
}

export function assertPipelineTransition(from: PipelineStatus, to: PipelineStatus, sessionId?: string): void {
  const allowed = PIPELINE_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    const label = sessionId ? ` for session "${sessionId}"` : "";
    throw new Error(`Invalid pipeline status transition${label}: "${from}" → "${to}"`);
  }
}

export interface StepResult {
  status: StepStatus;
  provider?: string;
  routedFrom?: string;
  round?: number;
  kind?: "text" | "agent";
  model?: string;
  /** Contract describing the context that should have been supplied to this step. */
  contextContract?: StepContextContract;
  code?: string;
  explanation?: string;
  summary?: string;
  changes?: string;
  filesModified?: string[];
  diffStat?: string;
  reason?: string;
  error?: string;
  usage?: { promptTokens: number; completionTokens: number };
  candidateSnapshot?: Partial<Candidate>;
  durationMs?: number;
  /** Runtime-shaped work memory for the next host/model turn. */
  observation?: StepObservation;
  /** Step-level resume contract: input hash, artifact completeness, workspace attachment, skip/rerun hints. */
  resumeMetadata?: StepResumeMetadata;
  /** Typed artifacts for this step (Wave 7.5 / Gate 2.7). */
  artifacts?: import("../orchestration/artifacts.js").Artifact[];
  /** How context was composed and bounded before prompt render. */
  contextComposition?: ContextCompositionReport;
  /** Per-assertion verdict mapping after review/evaluator steps. */
  contractAssertionCoverage?: ContractAssertionCoverage;
  /** Review-step worktree integrity: mutation is reverted and cannot verify claims. */
  workspaceIntegrity?: "clean" | "violation";
  /** R0: step-scoped verifier results (`verifier.step === this step`). */
  verifierResults?: import("../verification/types.js").VerifierResult[];
}

export interface StepObservationArtifactRef {
  artifactId?: string;
  stepName: string;
  artifactIndex: number;
  kind: string;
  ref: string;
  summary?: string;
  producedBy?: string;
}

export type StepContextKind =
  | "analyze"
  | "implement"
  | "review"
  | "test"
  | "final_summary"
  | "generate"
  | "pipeline"
  | "other";

/** Stable URI or path reference for host-side re-fetch (MFS cat, file read). */
export interface ContextEvidenceRef {
  ref: string;
  scheme: "file" | "mfs" | "http" | "https" | "relative" | "unknown";
  label?: string;
}

export interface ContextCompositionReport {
  schemaVersion: 1;
  suppliedInputs: string[];
  omittedForbidden: string[];
  warnings: string[];
  originalContextChars?: number;
  boundedContextChars?: number;
  /** URIs extracted from host context (file://, mfs://, paths) for Observation / re-cat. */
  contextRefs?: ContextEvidenceRef[];
}

export type StageMetricStatus = "pass" | "fail" | "partial" | "unknown";

export interface StageEvaluationMetricResult {
  name: string;
  description: string;
  status: StageMetricStatus;
  evidenceRefs: string[];
  detail?: string;
}

export interface StageEvaluationResult {
  stepName: string;
  kind: string;
  metrics: StageEvaluationMetricResult[];
  overallStatus: StageMetricStatus;
}
export type ObservationReflectionKind = "process" | "evidence" | "draft";

/** Whether a claim may be treated as durable task state. Executor self-reports stay untrusted. */
export type ObservationClaimTrust = "untrusted" | "verified";

export interface ObservationClaim {
  claim: string;
  evidenceRefs: string[];
  /**
   * Write gate: generator/planner claims are always `untrusted`.
   * Evaluator claims are `verified` only when inspection artifacts exist.
   */
  trust?: ObservationClaimTrust;
}

export interface ObservationCoverageGap {
  kind: ObservationReflectionKind;
  detail: string;
  evidenceRefs?: string[];
}

export type ScopePreflightDecision = "proceed" | "needs_clarification";
export type ScopePreflightRisk = "low" | "medium" | "high";
export type ScopePreflightCheckStatus = "pass" | "warn" | "block";

export interface ScopePreflightCheck {
  name: string;
  status: ScopePreflightCheckStatus;
  detail: string;
  evidenceRefs?: string[];
  assumption?: string;
  clarificationQuestion?: string;
}

export interface ScopePreflightReport {
  schemaVersion: 1;
  decision: ScopePreflightDecision;
  risk: ScopePreflightRisk;
  checks: ScopePreflightCheck[];
  assumptions: string[];
  warnings: string[];
  blockers: string[];
  clarificationQuestions: string[];
  evidenceRefs: string[];
  safeDefaults: string[];
}

export type StepArtifactCompleteness = "complete" | "partial" | "missing";
export type StepWorkspaceAttachment =
  | "none"
  | "source_workdir"
  | "session_workspace"
  | "race_candidate_workspace";

export interface StepResumeMetadata {
  schemaVersion: 1;
  stepName: string;
  round: number;
  inputHash: string;
  artifactCompleteness: StepArtifactCompleteness;
  providerResultPresent: boolean;
  workspaceAttachment: StepWorkspaceAttachment;
  canSkipOnResume: boolean;
  evidenceRefs: string[];
  promptVersionId?: string;
  skipReason?: string;
  rerunReason?: string;
  mustRerunReason?: string;
}

export type ResumeReuseDecision = "skipped" | "rerun";

export interface ResumeReusePlanEntry {
  stepName: string;
  decision: ResumeReuseDecision;
  reason: string;
  round: number;
  downstreamOf?: string;
  evidenceRefs: string[];
}

export interface ResumeReusePlanReport {
  schemaVersion: 1;
  round: number;
  entries: ResumeReusePlanEntry[];
  summary: {
    skipped: number;
    rerun: number;
  };
  evidenceRefs: string[];
}

export interface StepContextContract {
  kind: StepContextKind;
  inputs: string[];
  forbidden: string[];
  requiredEvidence: string[];
  scopeNotes?: string[];
  /** Loop harness role for planner / generator / evaluator isolation. */
  harnessRole?: import("../orchestration/harness-role.js").LoopHarnessRole;
  /** Prompt inputs omitted because of harness role isolation. */
  roleOmittedInputs?: string[];
}

export type ContractAssertionSource = "spec" | "acceptance_criteria" | "negotiated";

export interface ContractAssertion {
  id: string;
  assertion: string;
  source: ContractAssertionSource;
  testable: boolean;
}

export type ContractNegotiationStatus = "draft" | "proposed" | "challenged" | "agreed";

export interface ContractDebateEntry {
  round: number;
  role: "generator" | "evaluator";
  stepName: string;
  timestamp: string;
  message: string;
  assertionIds?: string[];
}

export type ContractAssertionVerdictStatus = "pass" | "fail" | "partial" | "unknown" | "pending";

export interface ContractAssertionMapping {
  assertionId: string;
  assertion: string;
  status: ContractAssertionVerdictStatus;
  evidenceRefs: string[];
  detail?: string;
}

export interface ContractAssertionCoverage {
  schemaVersion: 1;
  stepName: string;
  round: number;
  verdictApproved: boolean;
  mappings: ContractAssertionMapping[];
  passCount: number;
  failCount: number;
  partialCount: number;
  unknownCount: number;
}

export interface CompletionContract {
  schemaVersion: 1;
  sessionId: string;
  specSummary: string;
  assertions: ContractAssertion[];
  assertionCount: number;
  negotiatedAt?: string;
  diskRef?: string;
  negotiationStatus?: ContractNegotiationStatus;
  negotiationRound?: number;
  debateRef?: string;
  lastDebateAt?: string;
  latestAssertionCoverage?: ContractAssertionCoverage;
}

export interface StepObservation {
  schemaVersion: 1;
  action: string;
  purpose: string;
  status: StepStatus;
  summary: string;
  evidence: string[];
  coverageGaps: string[];
  typedCoverageGaps?: ObservationCoverageGap[];
  artifactRefs: StepObservationArtifactRef[];
  claims?: ObservationClaim[];
  contextContract?: StepContextContract;
  contextComposition?: ContextCompositionReport;
  stageEvaluation?: StageEvaluationResult;
  contractAssertionCoverage?: ContractAssertionCoverage;
  resumeMetadata?: StepResumeMetadata;
  nextHint?: string;
}

export interface ResumeMetadata {
  mode: "pipeline";
  language?: string;
  workDir?: string;
  promptHash: string;
  contextHash: string;
  acceptanceCriteriaHash: string;
  verifyResultsHash: string;
  configHash: string;
}

export interface ResumeRequest {
  mode: "pipeline";
  prompt: string;
  language?: string;
  context?: string;
  workDir?: string;
  acceptanceCriteria?: string[];
  verifyResults?: string;
  configHash: string;
}

export interface PipelineState {
  schemaVersion?: number;
  sessionId: string;
  prompt: string;
  round: number;
  maxRounds: number;
  lastCode: string;
  lastReviewFeedback: string;
  approved: boolean;
  stepResults: Record<string, StepResult>;
  stepTraces: StepTrace[];
  dynamicPipeline?: PipelineConfig["pipeline"];
  traceId: string;
  globalKnowledge: Record<string, string>;
  timestamp: string;
  status: PipelineStatus;
  resume: ResumeMetadata;
  workspacePath?: string;
  workspaceRepoRoot?: string;
  workspaceBaseRef?: string;
  /** R6 (checkpoint v5): renamed from `pendingRaceTraceId`. */
  pendingCandidateTraceId?: string;
  /** R6 (checkpoint v5): renamed from `raceCandidates`. */
  candidateSnapshots?: RaceCandidateSnapshot[];
  /** Last scope preflight report for this pipeline session. */
  scopePreflight?: ScopePreflightReport;
  /** Disk-backed completion contract (contract.md / contract.json under sessions/<id>/harness/). */
  completionContract?: CompletionContract;
  /** Resume planner decisions applied before the current run continued. */
  resumeReusePlan?: ResumeReusePlanReport;
  /** Experiment metadata carried through checkpoint/resume. */
  experimentId?: string;
  experimentVariant?: string;
  /** Plan awaiting operator approval (Phase 7.8 A). */
  pendingExecutionPlan?: { steps: Array<string | string[]>; maxRounds?: number };
  /** R1: frozen acceptance criteria for this run (criteria/v1 hash + snapshot). */
  criteriaSnapshot?: import("../verification/criteria-snapshot.js").CriteriaSnapshot;
  /** R2: acceptance decision for the run (parked runs resume with it). */
  acceptance?: import("../verification/acceptance.js").AcceptanceDecision;
  /** R0/R2: run-level verifier results (persisted so resume keeps the evidence). */
  verifierResults?: import("../verification/types.js").VerifierResult[];
  /** H1: latest verifier failure feedback, fed into the next round's prompt. */
  verificationFeedback?: import("../verification/feedback.js").VerificationFeedback;
  /** R3: commit-gate counter for a gate-parked run. */
  commitGate?: import("../verification/stamp.js").CommitGateState;
  /** R4: rollback record (applied / not_applied / rolled_back / failed). */
  rollback?: import("../verification/rollback.js").RollbackRecord;
}

function getCheckpointFile(sessionId: string): string {
  return join(getSessionsDir(), `${sessionId}.checkpoint.json`);
}

function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;

  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${stableStringify(entryValue)}`);

  return `{${entries.join(",")}}`;
}

function hashValue(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function assertCheckpointSchemaVersion(state: Partial<PipelineState>): number {
  const schemaVersion = state.schemaVersion;
  if (schemaVersion === undefined) {
    throw new Error("Checkpoint was created by an older pipeline version and cannot be safely resumed");
  }
  if (!Number.isInteger(schemaVersion) || Number(schemaVersion) < 1) {
    throw new Error("Checkpoint schemaVersion must be a positive integer");
  }
  if (schemaVersion < OLDEST_COMPATIBLE_SCHEMA_VERSION) {
    throw new Error("Checkpoint was created by an older pipeline version and cannot be safely resumed");
  }
  if (schemaVersion > CHECKPOINT_SCHEMA_VERSION) {
    throw new Error("Checkpoint was created by a newer pipeline version and cannot be safely resumed");
  }
  return Number(schemaVersion);
}

function parseCheckpoint(raw: string): PipelineState {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Checkpoint payload must be an object");
  }
  const obj = parsed as Record<string, unknown>;
  assertCheckpointSchemaVersion(obj as Partial<PipelineState>);

  // R6 (v4 → v5): state field renames — map legacy names on read; the next save writes v5.
  if (obj.pendingCandidateTraceId === undefined && typeof obj.pendingRaceTraceId === "string") {
    obj.pendingCandidateTraceId = obj.pendingRaceTraceId;
    delete obj.pendingRaceTraceId;
  }
  if (obj.candidateSnapshots === undefined && Array.isArray(obj.raceCandidates)) {
    obj.candidateSnapshots = obj.raceCandidates;
    delete obj.raceCandidates;
  }

  // Validate critical fields
  if (typeof obj.sessionId !== "string") throw new Error("Checkpoint missing sessionId");
  if (typeof obj.prompt !== "string") throw new Error("Checkpoint missing prompt");
  if (typeof obj.round !== "number") throw new Error("Checkpoint missing round");
  if (typeof obj.status !== "string") throw new Error("Checkpoint missing status");

  // Validate dynamicPipeline shape if present
  if (obj.dynamicPipeline !== undefined) {
    if (typeof obj.dynamicPipeline !== "object" || obj.dynamicPipeline === null || Array.isArray(obj.dynamicPipeline)) {
      throw new Error("Checkpoint dynamicPipeline must be a Record<string, [...]>");
    }
    for (const [step, val] of Object.entries(obj.dynamicPipeline as Record<string, unknown>)) {
      if (!Array.isArray(val)) {
        throw new Error(`Checkpoint dynamicPipeline["${step}"] must be an array`);
      }
    }
  }

  return {
    ...(obj as unknown as PipelineState),
    schemaVersion: assertCheckpointSchemaVersion(obj as Partial<PipelineState>),
  };
}

/** @deprecated Use {@link calculateConfigHash} from config.ts instead. */
export const createConfigHash = calculateConfigHash;

export function buildResumeMetadata(input: ResumeRequest): ResumeMetadata {
  return {
    mode: input.mode,
    language: input.language,
    workDir: input.workDir,
    promptHash: hashValue(input.prompt),
    contextHash: hashValue(input.context ?? ""),
    acceptanceCriteriaHash: hashValue(input.acceptanceCriteria ?? []),
    verifyResultsHash: hashValue(input.verifyResults ?? ""),
    configHash: input.configHash,
  };
}

export function assertResumeCompatible(state: PipelineState, request: ResumeRequest): void {
  assertCheckpointSchemaVersion(state);

  if (!state.resume || !state.status) {
    throw new Error("Checkpoint was created by an older pipeline version and cannot be safely resumed");
  }

  if (state.status === "approved") {
    throw new Error(`Checkpoint ${state.sessionId} is already approved and cannot be resumed`);
  }

  if (state.status === "awaiting_judge") {
    throw new Error(`Checkpoint ${state.sessionId} is awaiting judge; use runoff_candidate_select or runoff_candidate_abort instead of resume`);
  }

  if (state.status === "awaiting_approval" || state.status === "awaiting_plan_approval") {
    throw new Error(`Checkpoint ${state.sessionId} is awaiting operator approval; approve or abort before resuming`);
  }

  const expected = buildResumeMetadata(request);
  const mismatches: string[] = [];

  if (state.resume.mode !== expected.mode) mismatches.push("mode");
  if ((state.resume.language ?? "") !== (expected.language ?? "")) mismatches.push("language");
  if ((state.resume.workDir ?? "") !== (expected.workDir ?? "")) mismatches.push("workDir");
  if (state.resume.promptHash !== expected.promptHash) mismatches.push("prompt");
  if (state.resume.contextHash !== expected.contextHash) mismatches.push("context");
  if (state.resume.acceptanceCriteriaHash !== expected.acceptanceCriteriaHash) mismatches.push("acceptanceCriteria");
  if (state.resume.verifyResultsHash !== expected.verifyResultsHash) mismatches.push("verifyResults");
  if (state.resume.configHash !== expected.configHash) mismatches.push("pipelineConfig");

  if (mismatches.length > 0) {
    throw new Error(`Checkpoint resume context mismatch for session ${state.sessionId}: ${mismatches.join(", ")}`);
  }
}

export async function saveCheckpoint(sessionId: string, state: PipelineState): Promise<boolean> {
  try {
    const sessionsDir = getSessionsDir();
    if (!existsSync(sessionsDir)) await mkdir(sessionsDir, { recursive: true });

    const file = getCheckpointFile(sessionId);
    const tmpFile = `${file}.${process.pid}.tmp`;
    const payload: PipelineState = {
      ...state,
      globalKnowledge: state.globalKnowledge || {},
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    };
    await writeFile(tmpFile, JSON.stringify(payload, null, 2));
    await rename(tmpFile, file);
    return true;
  } catch (err) {
    logger.error("state", `Failed to save checkpoint for session ${sessionId}`, { err });
    return false;
  }
}

export async function loadCheckpoint(sessionId: string): Promise<PipelineState | null> {
  try {
    const file = getCheckpointFile(sessionId);
    if (!existsSync(file)) return null;
    const raw = await readFile(file, "utf-8");
    return parseCheckpoint(raw);
  } catch (err) {
    logger.error("state", `Failed to load checkpoint for session ${sessionId}`, { err });
    return null;
  }
}

export async function deleteCheckpoint(sessionId: string): Promise<void> {
  try {
    const file = getCheckpointFile(sessionId);
    if (existsSync(file)) await unlink(file);
  } catch (err) {
    logger.error("state", `Failed to delete checkpoint for session ${sessionId}`, { err });
  }
}
