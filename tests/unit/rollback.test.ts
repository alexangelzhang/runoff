import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionWorkspace, revertWorkspacePatch } from "../../src/runtime/workspace.ts";
import { buildRollbackRecord, sha256File } from "../../src/verification/rollback.ts";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

function createTestRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "runoff-rb-test-"));
  git(["init"], dir);
  git(["config", "user.email", "test@test.com"], dir);
  git(["config", "user.name", "Test"], dir);
  writeFileSync(join(dir, "file.txt"), "initial content\n");
  git(["add", "."], dir);
  git(["commit", "-m", "init"], dir);
  return dir;
}

test("buildRollbackRecord keeps optional fields and defaults the timestamp", () => {
  const record = buildRollbackRecord({
    runId: "run-1",
    status: "applied",
    baseRef: "abc123",
    appliedPatchRef: "/tmp/x.patch",
    reason: "workspace applied to source repo",
    at: "2026-01-01T00:00:00.000Z",
  });
  assert.deepEqual(record, {
    schemaVersion: 1,
    runId: "run-1",
    status: "applied",
    baseRef: "abc123",
    appliedPatchRef: "/tmp/x.patch",
    reason: "workspace applied to source repo",
    at: "2026-01-01T00:00:00.000Z",
  });

  const minimal = buildRollbackRecord({ runId: "run-2", status: "not_applied", reason: "r" });
  assert.equal(minimal.baseRef, undefined);
  assert.equal(minimal.appliedPatchRef, undefined);
  assert.ok(minimal.at.length > 0);
});

test("sha256File hashes file content and returns null for missing files", () => {
  const dir = mkdtempSync(join(tmpdir(), "rollback-sha-"));
  try {
    const file = join(dir, "a.txt");
    writeFileSync(file, "hello\n");
    assert.match(sha256File(file) ?? "", /^[0-9a-f]{64}$/);
    assert.equal(sha256File(join(dir, "missing.txt")), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("revertWorkspacePatch reverses an applied patch (restore + delete new files)", async () => {
  const previousHome = process.env.RUNOFF_HOME;
  const homeDir = mkdtempSync(join(tmpdir(), "runoff-ws-revert-"));
  process.env.RUNOFF_HOME = homeDir;
  const repo = createTestRepo();
  try {
    const ws = await SessionWorkspace.create({ repoRoot: repo, sessionId: "test-revert" });
    writeFileSync(join(ws.worktreePath, "file.txt"), "modified content\n");
    writeFileSync(join(ws.worktreePath, "new-file.txt"), "new file\n");
    const patch = await ws.collectPatch();
    await ws.applyToSource(patch.patch);
    await ws.destroy();

    const patchPath = join(homeDir, "run.patch");
    writeFileSync(patchPath, patch.patch);
    assert.equal(readFileSync(join(repo, "file.txt"), "utf-8"), "modified content\n");
    assert.ok(existsSync(join(repo, "new-file.txt")));

    const result = await revertWorkspacePatch({ repoRoot: repo, patchPath });
    assert.equal(result.ok, true);
    assert.equal(readFileSync(join(repo, "file.txt"), "utf-8"), "initial content\n");
    assert.equal(existsSync(join(repo, "new-file.txt")), false);
  } finally {
    if (previousHome === undefined) delete process.env.RUNOFF_HOME;
    else process.env.RUNOFF_HOME = previousHome;
    rmSync(repo, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("revertWorkspacePatch fails with conflicts when the source changed after apply", async () => {
  const previousHome = process.env.RUNOFF_HOME;
  const homeDir = mkdtempSync(join(tmpdir(), "runoff-ws-revert-conflict-"));
  process.env.RUNOFF_HOME = homeDir;
  const repo = createTestRepo();
  try {
    const ws = await SessionWorkspace.create({ repoRoot: repo, sessionId: "test-revert-conflict" });
    writeFileSync(join(ws.worktreePath, "file.txt"), "modified content\n");
    const patch = await ws.collectPatch();
    await ws.applyToSource(patch.patch);
    await ws.destroy();

    // The user edited the file after the patch was applied.
    writeFileSync(join(repo, "file.txt"), "user changed later\n");
    const patchPath = join(homeDir, "run.patch");
    writeFileSync(patchPath, patch.patch);

    const result = await revertWorkspacePatch({ repoRoot: repo, patchPath });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /file\.txt/);
    assert.ok(result.conflicts?.includes("file.txt"));
    assert.equal(readFileSync(join(repo, "file.txt"), "utf-8"), "user changed later\n");
  } finally {
    if (previousHome === undefined) delete process.env.RUNOFF_HOME;
    else process.env.RUNOFF_HOME = previousHome;
    rmSync(repo, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  }
});
