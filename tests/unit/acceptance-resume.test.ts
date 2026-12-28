import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyCandidate } from "../../src/core/candidate.ts";
import {
  calculateConfigHash,
  clearConfigCache,
  loadConfigFromPath,
  type PipelineConfig,
} from "../../src/core/config.ts";
import { buildResumeMetadata, saveCheckpoint } from "../../src/core/state.ts";
import { buildPipelineCheckpointState } from "../../src/orchestration/pipeline-mcp-checkpoint.ts";
import { executePipelineRun } from "../../src/orchestration/pipeline-mcp-run.ts";
import { evaluateAcceptance } from "../../src/verification/acceptance.ts";

const CONFIG: PipelineConfig = {
  providers: { mock: { type: "mock" } },
  pipeline: { generate: ["mock"], review: ["mock", "generate"] },
  retry: { maxRounds: 1, reviewStep: "review" },
};

function parkedAcceptance() {
  const acceptance = evaluateAcceptance({
    verifierResults: [
      {
        verifierId: "review",
        kind: "llm",
        verdict: "fail",
        checks: [{ id: "review", status: "fail", evidenceRefs: ["check:review"] }],
        evidenceRefs: ["check:review"],
      },
    ],
    verifierConfigs: [{ id: "review", type: "review-verdict" }],
  });
  assert.equal(acceptance.outcome, "needs_human");
  return acceptance;
}

async function seedAwaitingCheckpoint(dir: string, sessionId: string, traceId: string): Promise<void> {
  const config = loadConfigFromPath(join(dir, "pipeline.config.json"));
  const resumeRequest = {
    mode: "pipeline" as const,
    prompt: "p",
    configHash: calculateConfigHash(config),
  };
  const state = buildPipelineCheckpointState({
    sessionId,
    prompt: "p",
    currentRound: 1,
    maxRounds: 1,
    status: "awaiting_approval",
    resumeMetadata: buildResumeMetadata(resumeRequest),
    traceId,
    candidate: emptyCandidate(),
    lastReviewFeedback: "",
    approved: true,
    stepResults: {
      generate: { status: "success", round: 1 },
      review: { status: "success", round: 1 },
    },
    stepTraces: [],
    globalKnowledge: {},
    runtimePipeline: config.pipeline,
    acceptance: parkedAcceptance(),
  });
  await saveCheckpoint(sessionId, state);
}

async function withResumeEnv(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "acceptance-resume-"));
  const oldCwd = process.cwd();
  const oldHome = process.env.RUNOFF_HOME;
  try {
    writeFileSync(join(dir, "pipeline.config.json"), JSON.stringify(CONFIG));
    process.env.RUNOFF_HOME = join(dir, "home");
    process.chdir(dir);
    clearConfigCache();
    await fn(dir);
  } finally {
    process.chdir(oldCwd);
    clearConfigCache();
    if (oldHome !== undefined) process.env.RUNOFF_HOME = oldHome;
    else delete process.env.RUNOFF_HOME;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("resume approve records humanDecision on the parked acceptance and finalizes as approved", async () => {
  await withResumeEnv(async (dir) => {
    const sessionId = "sess-accept-resume-approve";
    const traceId = "trace-accept-resume-approve";
    await seedAwaitingCheckpoint(dir, sessionId, traceId);

    const result = await executePipelineRun({
      prompt: "p",
      sessionId,
      approvalDecision: "approve",
    });

    assert.equal(result.status, "approved");
    assert.equal(result.acceptance?.outcome, "accept");
    assert.equal(result.acceptance?.authority, "human");
    assert.equal(result.acceptance?.humanDecision?.decision, "approve");
  });
});

test("resume reject records humanDecision and finalizes as failed", async () => {
  await withResumeEnv(async (dir) => {
    const sessionId = "sess-accept-resume-reject";
    const traceId = "trace-accept-resume-reject";
    await seedAwaitingCheckpoint(dir, sessionId, traceId);

    const result = await executePipelineRun({
      prompt: "p",
      sessionId,
      approvalDecision: "reject",
      approvalReason: "not acceptable",
    });

    assert.equal(result.status, "failed");
    assert.equal(result.acceptance?.outcome, "reject");
    assert.equal(result.acceptance?.authority, "human");
    assert.equal(result.acceptance?.humanDecision?.decision, "reject");
  });
});
