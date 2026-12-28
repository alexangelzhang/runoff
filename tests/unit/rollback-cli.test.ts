import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { CompletionContract } from "../../src/core/state.ts";
import { buildCriteriaSnapshot } from "../../src/verification/criteria-snapshot.ts";
import {
  buildEvidenceBundle,
  loadEvidenceBundle,
  writeEvidenceBundle,
} from "../../src/verification/evidence-bundle.ts";
import { buildRollbackRecord, sha256File } from "../../src/verification/rollback.ts";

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
    sessionId: "sess-rb",
    specSummary: "s",
    assertions: [],
    assertionCount: 0,
  };
}

function makeBundle(
  runId: string,
  change: Parameters<typeof buildEvidenceBundle>[0]["change"],
  rollback: ReturnType<typeof buildRollbackRecord>,
) {
  return buildEvidenceBundle({
    runId,
    sessionId: "sess-rb",
    traceId: runId,
    createdAt: "2026-01-01T00:00:00.000Z",
    criteriaSnapshot: buildCriteriaSnapshot({ contract: contract(), verifiers: [] }),
    change,
    stepResults: {},
    budgets: { rounds: 1, tokens: 0, costUSD: 0 },
    provenance: { providers: ["mock"], models: ["mock"] },
    rollback,
  });
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

function createRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "runoff-rb-cli-repo-"));
  git(["init"], dir);
  git(["config", "user.email", "test@test.com"], dir);
  git(["config", "user.name", "Test"], dir);
  writeFileSync(join(dir, "file.txt"), "initial content\n");
  git(["add", "."], dir);
  git(["commit", "-m", "init"], dir);
  return dir;
}

test("runoff rollback marks a not_applied run as rolled_back (no-op)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rollback-cli-noop-"));
  try {
    const home = join(dir, "home");
    const runId = "run-rb-noop";
    const bundle = makeBundle(
      runId,
      { filesModified: [] },
      buildRollbackRecord({ runId, status: "not_applied", reason: "run ended failed; no workspace change applied" }),
    );
    withHome(home, () => writeEvidenceBundle(bundle));

    const res = await runCli(["rollback", runId], { RUNOFF_HOME: home });
    assert.equal(res.code, 0);
    assert.match(res.stdout, /Rolled back run/);

    const after = withHome(home, () => loadEvidenceBundle(runId));
    assert.equal(after?.rollback?.status, "rolled_back");
    assert.match(after?.rollback?.reason ?? "", /nothing to revert/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runoff rollback reverts an applied patch in the source repo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rollback-cli-applied-"));
  const repo = createRepo();
  try {
    const home = join(dir, "home");
    const runId = "run-rb-applied";

    writeFileSync(join(repo, "file.txt"), "modified content\n");
    const patchText = git(["diff"], repo) + "\n";
    git(["checkout", "--", "."], repo);
    const patchPath = join(dir, "run.patch");
    writeFileSync(patchPath, patchText);
    git(["apply", patchPath], repo);
    assert.equal(readFileSync(join(repo, "file.txt"), "utf-8"), "modified content\n");

    const bundle = makeBundle(
      runId,
      {
        baseRef: git(["rev-parse", "HEAD"], repo),
        repoRoot: repo,
        filesModified: ["file.txt"],
        patchRef: patchPath,
        patchSha256: sha256File(patchPath) ?? "",
      },
      buildRollbackRecord({
        runId,
        status: "applied",
        baseRef: git(["rev-parse", "HEAD"], repo),
        appliedPatchRef: patchPath,
        reason: "workspace applied to source repo",
      }),
    );
    withHome(home, () => writeEvidenceBundle(bundle));

    const res = await runCli(["rollback", runId], { RUNOFF_HOME: home });
    assert.equal(res.code, 0);
    assert.equal(readFileSync(join(repo, "file.txt"), "utf-8"), "initial content\n");
    const after = withHome(home, () => loadEvidenceBundle(runId));
    assert.equal(after?.rollback?.status, "rolled_back");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runoff rollback marks the record failed when the patch is missing or tampered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rollback-cli-failed-"));
  try {
    const home = join(dir, "home");
    const runId = "run-rb-missing";
    const missingPatch = join(dir, "missing.patch");
    const bundle = makeBundle(
      runId,
      { filesModified: ["file.txt"], patchRef: missingPatch, patchSha256: "deadbeef" },
      buildRollbackRecord({
        runId,
        status: "applied",
        appliedPatchRef: missingPatch,
        reason: "workspace applied to source repo",
      }),
    );
    withHome(home, () => writeEvidenceBundle(bundle));

    const res = await runCli(["rollback", runId], { RUNOFF_HOME: home });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /Rollback failed/);
    const after = withHome(home, () => loadEvidenceBundle(runId));
    assert.equal(after?.rollback?.status, "failed");
    assert.match(after?.rollback?.reason ?? "", /patch file missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
