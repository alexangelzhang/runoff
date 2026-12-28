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
import { buildResumeMetadata, loadCheckpoint, saveCheckpoint } from "../../src/core/state.ts";
import { buildPipelineCheckpointState } from "../../src/orchestration/pipeline-mcp-checkpoint.ts";
import { executePipelineRun } from "../../src/orchestration/pipeline-mcp-run.ts";
import { evaluateAcceptance } from "../../src/verification/acceptance.ts";

const CONFIG: PipelineConfig = {
  providers: { mock: { type: "mock" } },
  pipeline: { generate: ["mock"], review: ["mock", "generate"] },
  retry: { maxRounds: 1, reviewStep: "review" },
  runtime: { commitGate: "enforce" },
};

async function seedGateCheckpoint(dir: string, sessionId: string, traceId: string): Promise<void> {
  const config = loadConfigFromPath(join(dir, "pipeline.config.json"));
  const resumeRequest = {
    mode: "pipeline" as const,
    prompt: "p",
    configHash: calculateConfigHash(config),
  };
  const acceptance = evaluateAcceptance({ verifierResults: [], verifierConfigs: [] });
  assert.equal(acceptance.outcome, "accept");
  assert.equal(acceptance.authority, "none");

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
    acceptance,
    commitGate: { blockedCount: 1 },
  });
  await saveCheckpoint(sessionId, state);
}

test("commit gate re-entry: resume blocked once more, then bypassed on the next resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "commit-gate-resume-"));
  const oldCwd = process.cwd();
  const oldHome = process.env.RUNOFF_HOME;
  try {
    writeFileSync(join(dir, "pipeline.config.json"), JSON.stringify(CONFIG));
    process.env.RUNOFF_HOME = join(dir, "home");
    process.chdir(dir);
    clearConfigCache();

    const sessionId = "sess-gate-resume";
    const traceId = "trace-gate-resume";
    await seedGateCheckpoint(dir, sessionId, traceId);

    const second = await executePipelineRun({
      prompt: "p",
      sessionId,
      approvalDecision: "approve",
    });
    assert.equal(second.status, "awaiting_approval");

    const afterSecond = await loadCheckpoint(sessionId);
    assert.equal(afterSecond?.commitGate?.blockedCount, 2);

    const third = await executePipelineRun({
      prompt: "p",
      sessionId,
      approvalDecision: "approve",
    });
    assert.equal(third.status, "approved");

    const afterThird = await loadCheckpoint(sessionId);
    assert.equal(afterThird?.commitGate?.gateBypassed, true);
  } finally {
    process.chdir(oldCwd);
    clearConfigCache();
    if (oldHome !== undefined) process.env.RUNOFF_HOME = oldHome;
    else delete process.env.RUNOFF_HOME;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("commit gate re-entry: a rejected resume fails and never approves the run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "commit-gate-reject-"));
  const oldCwd = process.cwd();
  const oldHome = process.env.RUNOFF_HOME;
  try {
    writeFileSync(join(dir, "pipeline.config.json"), JSON.stringify(CONFIG));
    process.env.RUNOFF_HOME = join(dir, "home");
    process.chdir(dir);
    clearConfigCache();

    const sessionId = "sess-gate-reject";
    const traceId = "trace-gate-reject";
    await seedGateCheckpoint(dir, sessionId, traceId);

    const rejected = await executePipelineRun({
      prompt: "p",
      sessionId,
      approvalDecision: "reject",
      approvalReason: "not ready",
    });
    assert.equal(rejected.status, "failed");
    assert.match(rejected.error ?? "", /not ready|rejected/);

    const checkpoint = await loadCheckpoint(sessionId);
    assert.notEqual(checkpoint?.status, "approved");
  } finally {
    process.chdir(oldCwd);
    clearConfigCache();
    if (oldHome !== undefined) process.env.RUNOFF_HOME = oldHome;
    else delete process.env.RUNOFF_HOME;
    rmSync(dir, { recursive: true, force: true });
  }
});
