import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { CompletionContract, StepResult } from "../../src/core/state.ts";
import { recordTrace, type PipelineTrace } from "../../src/observability/trace.ts";
import { buildCriteriaSnapshot } from "../../src/verification/criteria-snapshot.ts";
import {
  buildEvidenceBundle,
  writeEvidenceBundle,
} from "../../src/verification/evidence-bundle.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = join(ROOT, "scripts", "ts", "dev", "pipeline-cli.ts");

function runCli(
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("npx", ["tsx", CLI, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d.toString()));
    child.stderr?.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function withHome<T>(home: string, fn: () => T): T {
  const old = process.env.RUNOFF_HOME;
  process.env.RUNOFF_HOME = home;
  try {
    return fn();
  } finally {
    if (old !== undefined) process.env.RUNOFF_HOME = old;
    else delete process.env.RUNOFF_HOME;
  }
}

function contract(): CompletionContract {
  return {
    schemaVersion: 1,
    sessionId: "sess-cli",
    specSummary: "Add retry policy",
    assertions: [
      { id: "ac-1", assertion: "Must keep public API", source: "acceptance_criteria", testable: true },
    ],
    assertionCount: 1,
  };
}

function stepResults(): Record<string, StepResult> {
  return {
    generate: {
      status: "success",
      round: 1,
      observation: {
        schemaVersion: 1,
        action: "pipeline_step_result",
        purpose: "p",
        status: "success",
        summary: "done",
        evidence: [],
        coverageGaps: [],
        artifactRefs: [],
      },
    },
  };
}

test("runoff evidence <runId> --json prints the stored bundle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evidence-cli-"));
  try {
    const home = join(dir, "home");
    const bundle = buildEvidenceBundle({
      runId: "run-cli-1",
      sessionId: "sess-cli",
      traceId: "run-cli-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      criteriaSnapshot: buildCriteriaSnapshot({ contract: contract(), verifiers: [] }),
      stepResults: stepResults(),
      budgets: { rounds: 1, tokens: 10, costUSD: 0.001 },
      provenance: { providers: ["mock"], models: ["mock"] },
    });
    withHome(home, () => writeEvidenceBundle(bundle));

    const res = await runCli(["evidence", "run-cli-1", "--json"], { RUNOFF_HOME: home });
    assert.equal(res.code, 0);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.runId, "run-cli-1");
    assert.equal(parsed.criteriaSnapshot.hash, bundle.criteriaSnapshot.hash);
    assert.deepEqual(parsed.checks, []);

    const outFile = join(dir, "out.json");
    const outRes = await runCli(["evidence", "run-cli-1", "--out", outFile], {
      RUNOFF_HOME: home,
    });
    assert.equal(outRes.code, 0);
    assert.ok(existsSync(outFile));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runoff evidence rebuilds the bundle from a trace when the bundle file is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evidence-cli-trace-"));
  try {
    const home = join(dir, "home");
    const runId = "run-cli-trace";
    const trace: PipelineTrace = {
      id: runId,
      sessionId: "sess-cli",
      prompt: "p",
      promptLength: 1,
      mode: "pipeline",
      steps: [{ name: "generate", provider: "mock", durationMs: 1, round: 1 }],
      totalRounds: 1,
      finalStatus: "approved",
      totalDurationMs: 5,
      hasVerifyResults: false,
      timestamp: "2026-01-01T00:00:00.000Z",
      observation: {
        schemaVersion: 1,
        action: "pipeline_result",
        purpose: "p",
        status: "approved",
        summary: "s",
        evidence: [],
        coverageGaps: [],
        stepRefs: [],
        traceRef: { traceId: runId },
        completionContract: contract(),
      },
    };
    withHome(home, () => recordTrace(trace));

    const res = await runCli(["evidence", runId, "--json"], { RUNOFF_HOME: home });
    assert.equal(res.code, 0);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.runId, runId);
    assert.match(parsed.criteriaSnapshot.hash, /^[0-9a-f]{64}$/);
    assert.equal(parsed.steps.length, 1);
    assert.equal(parsed.steps[0].stepName, "generate");
    assert.ok(existsSync(join(home, "evidence", `${runId}.json`)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runoff evidence exits non-zero for an unknown run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evidence-cli-missing-"));
  try {
    const res = await runCli(["evidence", "no-such-run"], {
      RUNOFF_HOME: join(dir, "home"),
    });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /No evidence bundle/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
