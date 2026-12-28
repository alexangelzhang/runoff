import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { CompletionContract } from "../../src/core/state.ts";
import { buildCriteriaSnapshot } from "../../src/verification/criteria-snapshot.ts";
import { buildEvidenceBundle, writeEvidenceBundle } from "../../src/verification/evidence-bundle.ts";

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
    sessionId: "sess-re-cli",
    specSummary: "spec",
    assertions: [],
    assertionCount: 0,
  };
}

test("runoff reevaluate <runId> --json reports criteriaSnapshotMatch and drift", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reevaluate-cli-"));
  try {
    const home = join(dir, "home");
    const runId = "run-re-cli";
    const verifiers = [{ id: "gate", type: "command" as const, command: "exit 0", required: true }];
    const bundle = buildEvidenceBundle({
      runId,
      sessionId: "sess-re-cli",
      traceId: runId,
      createdAt: "2026-01-01T00:00:00.000Z",
      criteriaSnapshot: buildCriteriaSnapshot({ contract: contract(), verifiers }),
      change: { repoRoot: process.cwd(), filesModified: [] },
      stepResults: {},
      checks: [
        {
          verifierId: "gate",
          kind: "deterministic",
          verdict: "fail",
          checks: [{ id: "gate", status: "fail", evidenceRefs: [] }],
          evidenceRefs: [],
        },
      ],
      budgets: { rounds: 1, tokens: 0, costUSD: 0 },
      provenance: { providers: [], models: [] },
    });
    withHome(home, () => writeEvidenceBundle(bundle));

    const configPath = join(dir, "pipeline.config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        providers: { mock: { type: "mock" } },
        pipeline: { generate: ["mock"] },
        completion: { verifiers },
      }),
    );

    const res = await runCli(["reevaluate", runId, "--json", "--config", configPath], {
      RUNOFF_HOME: home,
    });
    assert.equal(res.code, 0);
    const report = JSON.parse(res.stdout);
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.runId, runId);
    assert.equal(report.criteriaSnapshotMatch, true);
    assert.equal(report.before.length, 1);
    assert.equal(report.after.length, 1);
    assert.equal(report.after[0].verdict, "pass");
    assert.deepEqual(report.drift, [{ verifierId: "gate", before: "fail", after: "pass" }]);

    const differingConfig = join(dir, "other.config.json");
    writeFileSync(
      differingConfig,
      JSON.stringify({
        providers: { mock: { type: "mock" } },
        pipeline: { generate: ["mock"] },
        completion: { verifiers: [{ id: "gate", type: "command", command: "exit 1", required: true }] },
      }),
    );
    const changed = await runCli(["reevaluate", runId, "--json", "--config", differingConfig], {
      RUNOFF_HOME: home,
    });
    assert.equal(changed.code, 0);
    const changedReport = JSON.parse(changed.stdout);
    assert.equal(changedReport.criteriaSnapshotMatch, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runoff reevaluate exits non-zero for an unknown run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reevaluate-cli-missing-"));
  try {
    const res = await runCli(["reevaluate", "no-such-run", "--json"], {
      RUNOFF_HOME: join(dir, "home"),
    });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /No evidence bundle/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
