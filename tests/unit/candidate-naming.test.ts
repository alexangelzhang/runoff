import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { validateConfig } from "../../src/core/config-validate.ts";
import {
  resolveCandidateBudgetUSD,
  resolveCandidateEarlyTermination,
  resolveCandidateFinalize,
  type PipelineConfig,
} from "../../src/core/config.ts";
import {
  CHECKPOINT_SCHEMA_VERSION,
  buildResumeMetadata,
  createConfigHash,
  loadCheckpoint,
  saveCheckpoint,
  type PipelineState,
} from "../../src/core/state.ts";
import { normalizeInitProfile, pipelineInit } from "../../src/pipeline/pipeline-init.ts";
import { register as registerRaceTools } from "../../src/tools/race.ts";
import { register as registerRaceJudge } from "../../src/tools/race-judge.ts";
import { register as registerQueryPicks } from "../../src/tools/query-picks.ts";

function baseConfig(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    providers: { mock: { type: "mock" } },
    pipeline: { generate: ["mock"] },
    ...extra,
  };
}

test("candidate config fields validate and legacy race fields stay accepted", () => {
  assert.doesNotThrow(() =>
    validateConfig(
      baseConfig({
        orchestration: { mode: "dag", candidateBudgetUSD: 0.5, candidateEarlyTermination: false },
        runtime: { candidateFinalize: "auto-pick" },
      }),
    ),
  );
  assert.doesNotThrow(() =>
    validateConfig(
      baseConfig({
        orchestration: { mode: "dag", raceBudgetUSD: 0.5, raceEarlyTermination: true },
        runtime: { raceFinalize: "defer" },
      }),
    ),
  );
  assert.throws(
    () => validateConfig(baseConfig({ orchestration: { mode: "dag", candidateBudgetUSD: -1 } })),
    /candidateBudgetUSD must be a positive number/,
  );
  assert.throws(
    () =>
      validateConfig(
        baseConfig({ orchestration: { mode: "dag", candidateEarlyTermination: "yes" } }),
      ),
    /candidateEarlyTermination must be a boolean/,
  );
  assert.throws(
    () => validateConfig(baseConfig({ runtime: { candidateFinalize: "never" } })),
    /candidateFinalize must be "defer" or "auto-pick"/,
  );
});

test("candidate resolvers prefer the new names and fall back to race aliases", () => {
  const cfg = (orchestration?: unknown, runtime?: unknown) =>
    ({ providers: {}, pipeline: {}, orchestration, runtime }) as unknown as PipelineConfig;

  assert.equal(resolveCandidateBudgetUSD(cfg({ candidateBudgetUSD: 2, raceBudgetUSD: 1 })), 2);
  assert.equal(resolveCandidateBudgetUSD(cfg({ raceBudgetUSD: 1 })), 1);
  assert.equal(resolveCandidateBudgetUSD(cfg()), undefined);

  assert.equal(
    resolveCandidateEarlyTermination(
      cfg({ candidateEarlyTermination: false, raceEarlyTermination: true }),
    ),
    false,
  );
  assert.equal(resolveCandidateEarlyTermination(cfg({ raceEarlyTermination: false })), false);
  assert.equal(resolveCandidateEarlyTermination(cfg()), undefined);

  assert.equal(
    resolveCandidateFinalize(
      cfg(undefined, { candidateFinalize: "auto-pick", raceFinalize: "defer" }),
    ),
    "auto-pick",
  );
  assert.equal(resolveCandidateFinalize(cfg(undefined, { raceFinalize: "defer" })), "defer");
  assert.equal(resolveCandidateFinalize(cfg()), undefined);
});

test("checkpoint v4 field names are mapped to candidate names on read and saved as v5", async () => {
  const prevHome = process.env.RUNOFF_HOME;
  const home = mkdtempSync(join(tmpdir(), "runoff-candidate-v4-"));
  process.env.RUNOFF_HOME = home;
  try {
    mkdirSync(join(home, "sessions"), { recursive: true });
    const legacyState = {
      schemaVersion: 4,
      sessionId: "legacy-v4",
      prompt: "implement feature",
      round: 1,
      maxRounds: 2,
      lastCode: "",
      lastReviewFeedback: "",
      approved: false,
      stepResults: {},
      stepTraces: [],
      globalKnowledge: {},
      traceId: "trace-v4",
      timestamp: "2026-01-01T00:00:00.000Z",
      status: "awaiting_judge",
      resume: buildResumeMetadata({
        mode: "pipeline",
        prompt: "implement feature",
        language: "typescript",
        context: "existing context",
        workDir: "/tmp/project-a",
        acceptanceCriteria: ["criterion 1"],
        verifyResults: "tests passed",
        configHash: createConfigHash({ pipeline: ["generate", "review"] }),
      }),
      pendingRaceTraceId: "trace-v4",
      raceCandidates: [{ providerName: "mock-a", diffStat: "1 file" }],
    };
    const file = join(home, "sessions", "legacy-v4.checkpoint.json");
    writeFileSync(file, JSON.stringify(legacyState, null, 2));

    const loaded = await loadCheckpoint("legacy-v4");
    assert.ok(loaded);
    assert.equal(loaded?.schemaVersion, 4);
    assert.equal(loaded?.pendingCandidateTraceId, "trace-v4");
    assert.deepEqual(loaded?.candidateSnapshots, [{ providerName: "mock-a", diffStat: "1 file" }]);
    const rawLoaded = loaded as unknown as Record<string, unknown>;
    assert.equal(rawLoaded.pendingRaceTraceId, undefined);
    assert.equal(rawLoaded.raceCandidates, undefined);

    await saveCheckpoint("legacy-v4", loaded as PipelineState);
    const raw = JSON.parse(readFileSync(file, "utf-8"));
    assert.equal(CHECKPOINT_SCHEMA_VERSION, 5);
    assert.equal(raw.schemaVersion, 5);
    assert.equal(raw.pendingCandidateTraceId, "trace-v4");
    assert.ok(Array.isArray(raw.candidateSnapshots));
  } finally {
    if (prevHome === undefined) delete process.env.RUNOFF_HOME;
    else process.env.RUNOFF_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});

function captureTools(register: (server: McpServer) => void): string[] {
  const names: string[] = [];
  const fake = {
    tool: (name: string) => {
      names.push(name);
    },
  } as unknown as McpServer;
  register(fake);
  return names;
}

test("candidate MCP tools register new names alongside deprecated race aliases", () => {
  assert.deepEqual(captureTools(registerRaceTools).sort(), [
    "runoff_candidate_abort",
    "runoff_candidate_select",
    "runoff_race_abort",
    "runoff_race_apply",
  ]);

  const judge = captureTools(registerRaceJudge);
  assert.ok(judge.includes("runoff_candidate_judge"));
  assert.ok(judge.includes("runoff_race_judge"));

  const picks = captureTools(registerQueryPicks);
  assert.ok(picks.includes("runoff_query_candidates"));
  assert.ok(picks.includes("runoff_query_picks"));
});

test("candidate-pr-babysitter profile replaces the race-pr-babysitter alias", () => {
  assert.equal(normalizeInitProfile("race-pr-babysitter"), "candidate-pr-babysitter");
  assert.equal(normalizeInitProfile("pr-babysitter"), "pr-babysitter");

  const dir = mkdtempSync(join(tmpdir(), "runoff-candidate-init-"));
  try {
    const result = pipelineInit(dir, "race-pr-babysitter");
    assert.equal(result.profile, "candidate-pr-babysitter");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
