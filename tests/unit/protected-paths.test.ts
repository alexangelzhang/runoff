import assert from "node:assert/strict";
import test from "node:test";
import { emptyCandidate } from "../../src/core/candidate.ts";
import type { PipelineConfig } from "../../src/core/config.ts";
import type { StepResult } from "../../src/core/state.ts";
import { runPipelineExecution } from "../../src/orchestration/pipeline-execution.ts";
import type { SchedulerContext, StepOutcome } from "../../src/orchestration/step-execution.ts";
import { CostTracker } from "../../src/routing/pricing.ts";
import {
  PROTECTED_PATHS_VERIFIER_CONFIG,
  checkProtectedPaths,
  collectDiffPaths,
  matchesProtectedPattern,
} from "../../src/verification/protected-paths.ts";

test("matchesProtectedPattern supports prefix match and simple globs", () => {
  assert.equal(matchesProtectedPattern("src/auth/login.ts", "src/auth/"), true);
  assert.equal(matchesProtectedPattern("src/auth/login.ts", "src/auth/*"), true);
  assert.equal(matchesProtectedPattern("src/auth/login.ts", "pipeline.config.json"), false);
  assert.equal(matchesProtectedPattern("pipeline.config.json", "pipeline.config.json"), true);
  assert.equal(matchesProtectedPattern("./src/auth/login.ts", "src/auth/"), true);
});

test("collectDiffPaths extracts paths from unified diffs", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 123..456 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "diff --git a/src/secret/s.ts b/src/secret/s.ts",
    "+++ b/src/secret/s.ts",
  ].join("\n");
  const paths = collectDiffPaths(diff);
  assert.ok(paths.includes("src/a.ts"));
  assert.ok(paths.includes("src/secret/s.ts"));
});

test("checkProtectedPaths returns undefined without patterns or matches", () => {
  assert.equal(checkProtectedPaths({ files: ["src/x.ts"] }), undefined);
  assert.equal(
    checkProtectedPaths({ protectedPaths: ["src/secret/"], files: ["src/x.ts"] }),
    undefined,
  );
});

test("checkProtectedPaths returns a hard fail when a protected path is touched", () => {
  const byFiles = checkProtectedPaths({
    protectedPaths: ["src/secret/"],
    files: ["src/secret/key.ts"],
  });
  assert.ok(byFiles);
  assert.equal(byFiles?.verifierId, "protected-paths");
  assert.equal(byFiles?.kind, "deterministic");
  assert.equal(byFiles?.verdict, "fail");
  assert.ok(byFiles?.evidenceRefs.includes("file:src/secret/key.ts"));
  assert.ok(byFiles?.evidenceRefs.includes("protectedPaths"));
  assert.equal(PROTECTED_PATHS_VERIFIER_CONFIG.required, true);

  const byDiff = checkProtectedPaths({
    protectedPaths: ["*.config.json"],
    diff: "diff --git a/pipeline.config.json b/pipeline.config.json\n+++ b/pipeline.config.json",
  });
  assert.equal(byDiff?.verdict, "fail");
});

function makeTrace(stepName: string, round: number) {
  return { name: stepName, provider: "mock", durationMs: 1, round };
}

function buildStepRunner(): {
  executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome>;
} {
  return {
    async executeStep(stepName: string, ctx: SchedulerContext): Promise<StepOutcome> {
      if (stepName === "generate") {
        return {
          stepName,
          usedProvider: "mock",
          upgraded: false,
          durationMs: 1,
          trace: makeTrace(stepName, ctx.round),
          response: {
            kind: "agent",
            summary: "changed secret key",
            changes: "diff --git a/src/secret/key.ts b/src/secret/key.ts\n+secret",
            filesModified: ["src/secret/key.ts"],
            diffStat: "1 file changed, 1 insertion(+)",
            model: "mock",
          },
          candidateSnapshot: {
            summary: "changed secret key",
            changes: "diff --git a/src/secret/key.ts b/src/secret/key.ts\n+secret",
            filesModified: ["src/secret/key.ts"],
            diffStat: "1 file changed, 1 insertion(+)",
            isAgent: true,
          },
        };
      }
      return {
        stepName,
        usedProvider: "mock",
        upgraded: false,
        durationMs: 1,
        trace: makeTrace(stepName, ctx.round),
        response: {
          kind: "text",
          content: "VERDICT: APPROVED",
          code: "",
          explanation: "",
          model: "mock",
        },
        verdict: { approved: true, feedback: "" },
      };
    },
  };
}

function makeConfig(protectedPaths: string[]): PipelineConfig {
  return {
    providers: { mock: { type: "mock" } },
    pipeline: { generate: ["mock"], review: ["mock", "generate"] },
    retry: { maxRounds: 1, reviewStep: "review" },
    completion: { protectedPaths },
  };
}

function makeState() {
  return {
    stepResults: {} as Record<string, StepResult>,
    stepTraces: [],
    globalKnowledge: {},
    candidate: emptyCandidate(),
    approved: false,
    lastReviewFeedback: "",
  };
}

test("runPipelineExecution rejects a change that touches completion.protectedPaths", async () => {
  const state = makeState();
  const result = await runPipelineExecution({
    runtimeConfig: makeConfig(["src/secret/"]),
    stepRunner: buildStepRunner() as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "sess-protected",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-protected",
    prompt: "p",
    workDir: process.cwd(),
    onRoundComplete: async () => {},
  });

  assert.equal(result.finalStatus, "failed");
  assert.equal(result.acceptance?.outcome, "reject");
  assert.equal(result.acceptance?.authority, "hard-verifier");
  assert.ok(result.acceptance?.reasons.includes("hard verifier protected-paths failed"));
  const protectedResult = result.verifierResults?.find((entry) => entry.verifierId === "protected-paths");
  assert.equal(protectedResult?.verdict, "fail");
});

test("runPipelineExecution keeps approval when protectedPaths do not match", async () => {
  const state = makeState();
  const result = await runPipelineExecution({
    runtimeConfig: makeConfig(["src/other/"]),
    stepRunner: buildStepRunner() as never,
    costTracker: new CostTracker(),
    state,
    pipelineSessionId: "sess-protected-ok",
    startRound: 1,
    maxRounds: 1,
    reviewStepName: "review",
    traceId: "trace-protected-ok",
    prompt: "p",
    workDir: process.cwd(),
    onRoundComplete: async () => {},
  });

  assert.equal(result.finalStatus, "approved");
  assert.equal(result.acceptance?.outcome, "accept");
  assert.equal(
    result.verifierResults?.some((entry) => entry.verifierId === "protected-paths"),
    false,
  );
});
