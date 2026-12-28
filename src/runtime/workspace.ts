/**
 * Session-level workspace isolation using Python Workspace Manager backend.
 * Manages a git worktree that persists across all rounds of a pipeline run,
 * with repo-level locking managed exclusively on the Python side.
 *
 * Locking: omit `sharedLockKey` for **exclusive** repo access (default). Set `sharedLockKey` to the
 * same string only when multiple workspaces must share a lock (e.g. race participants). See
 * `scripts/python/workspace_manager.py` module docstring.
 */

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { logger } from "../core/logger.js";
import { getWorkspaceManagerScriptPath } from "../core/paths.js";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = getWorkspaceManagerScriptPath();

function formatWorkspacePythonError(raw: string): string {
  const m = raw.match(/REPO_LOCK_TIMEOUT repo=(\S+) waited_ms=(\d+) lock_dir=(\S+)/);
  if (m) {
    return (
      `Repository lock timeout after ${m[2]}ms (repo=${m[1]}). ` +
      `Another pipeline session may hold the repo lock. Lock dir: ${m[3]}`
    );
  }
  return raw;
}

// --- Git helpers ---

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf-8" });
  return stdout.trim();
}

export async function resolveRepoRoot(dir: string): Promise<string | null> {
  try {
    return await git(["rev-parse", "--show-toplevel"], dir);
  } catch {
    return null;
  }
}

export async function isInsideWorktree(dir: string): Promise<boolean> {
  try {
    const gitDir = await git(["rev-parse", "--git-dir"], dir);
    return gitDir.includes("/worktrees/") || gitDir.includes(".git/worktrees");
  } catch {
    return false;
  }
}

// --- SessionWorkspace ---

export interface SessionWorkspaceOptions {
  repoRoot: string;
  baseRef?: string;
  sessionId?: string;
  sharedLockKey?: string;
}

export interface PatchResult {
  patch: Buffer;
  filesModified: string[];
  diffStat: string;
}

export const activeWorkspaces = new Set<SessionWorkspace>();

export class SessionWorkspace {
  readonly repoRoot: string;
  readonly baseRef: string;
  readonly worktreePath: string;
  readonly sessionId: string;
  readonly sharedLockKey?: string;
  private destroyed = false;

  private constructor(repoRoot: string, baseRef: string, worktreePath: string, sessionId: string, sharedLockKey?: string) {
    this.repoRoot = repoRoot;
    this.baseRef = baseRef;
    this.worktreePath = worktreePath;
    this.sessionId = sessionId;
    this.sharedLockKey = sharedLockKey;
  }

  private static async runPython(
    cmd: string,
    args: Record<string, string | number>
  ): Promise<Record<string, unknown>> {
    const cliArgs = [SCRIPT_PATH, cmd];
    for (const [k, v] of Object.entries(args)) {
      if (v !== undefined && v !== "") {
        cliArgs.push(`--${k}`, String(v));
      }
    }

    let stdout = "";
    try {
      const result = await execFileAsync("python3", cliArgs, { maxBuffer: 10 * 1024 * 1024 });
      stdout = typeof result.stdout === "string" ? result.stdout : "";
    } catch (e: unknown) {
      if (typeof e === "object" && e !== null && "stdout" in e) {
        const o = (e as { stdout?: unknown }).stdout;
        if (typeof o === "string") stdout = o;
      }
      if (!stdout) {
        const stderr =
          typeof e === "object" && e !== null && "stderr" in e
            ? String((e as { stderr?: unknown }).stderr ?? "")
            : "";
        const message = e instanceof Error ? e.message : String(e);
        throw new Error(
          formatWorkspacePythonError(stderr || message) ||
            `Workspace Python crashed: ${stderr || message}`,
        );
      }
    }

    const text = stdout.trim();
    if (!text) throw new Error(`Empty response from python workspace_${cmd}`);

    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed: unknown = JSON.parse(lines[i]);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const result = parsed as Record<string, unknown>;
          if (result.error != null) {
            throw new Error(formatWorkspacePythonError(String(result.error)));
          }
          return result;
        }
      } catch (err) {
        if (err instanceof SyntaxError) continue;
        throw err;
      }
    }

    throw new Error(`Failed to parse Python response: ${text.slice(-500)}`);
  }

  static async create(opts: SessionWorkspaceOptions): Promise<SessionWorkspace> {
    const sessionId = opts.sessionId ?? randomUUID().slice(0, 8);
    const args: Record<string, string | number> = {
      repo: opts.repoRoot,
      session: sessionId,
      "owner-pid": process.pid,
    };
    if (opts.baseRef) args["base-ref"] = opts.baseRef;
    if (opts.sharedLockKey) args["shared-lock-key"] = opts.sharedLockKey;

    const result = await SessionWorkspace.runPython("create", args);
    if (typeof result.baseRef !== "string" || typeof result.worktreePath !== "string") {
      throw new Error(`Workspace create returned invalid shape: missing baseRef or worktreePath`);
    }
    const ws = new SessionWorkspace(opts.repoRoot, result.baseRef, result.worktreePath, sessionId, opts.sharedLockKey);
    activeWorkspaces.add(ws);
    return ws;
  }

  static async resume(
    worktreePath: string,
    repoRoot: string,
    baseRef: string,
    sessionId: string,
    sharedLockKey?: string,
    options?: { registerActive?: boolean },
  ): Promise<SessionWorkspace> {
    if (!existsSync(worktreePath)) {
      throw new Error(`Session workspace not found: ${worktreePath}`);
    }
    if (!(await isInsideWorktree(worktreePath))) {
      throw new Error(`Path is not a git worktree: ${worktreePath}`);
    }

    const ws = new SessionWorkspace(repoRoot, baseRef, worktreePath, sessionId, sharedLockKey);
    const lockArgs: Record<string, string | number> = {
      repo: repoRoot,
      "owner-pid": process.pid,
    };
    if (sharedLockKey) lockArgs["shared-lock-key"] = sharedLockKey;
    await SessionWorkspace.runPython("lock", lockArgs);

    if (options?.registerActive !== false) {
      activeWorkspaces.add(ws);
    }
    return ws;
  }

  async resolveWorkDir(originalWorkDir?: string): Promise<string> {
    if (!originalWorkDir) return this.worktreePath;
    
    const { resolve, relative, isAbsolute } = await import("node:path");
    const { mkdir } = await import("node:fs/promises");
    const absWorkDir = resolve(originalWorkDir);
    const absRepoRoot = resolve(this.repoRoot);
    
    const rel = relative(absRepoRoot, absWorkDir);
    if (!rel.startsWith("..") && !isAbsolute(rel)) {
      const resolved = rel ? join(this.worktreePath, rel) : this.worktreePath;
      await mkdir(resolved, { recursive: true });
      return resolved;
    }

    return this.worktreePath;
  }

  async collectPatch(): Promise<PatchResult> {
    const result = await SessionWorkspace.runPython("collect", {
      worktree: this.worktreePath,
      "base-ref": this.baseRef
    });
    const patchB64 = result.patch;
    const patch =
      typeof patchB64 === "string" && patchB64.length > 0
        ? Buffer.from(patchB64, "base64")
        : Buffer.alloc(0);
    const fm = result.filesModified;
    const filesModified = Array.isArray(fm) ? fm.filter((x): x is string => typeof x === "string") : [];
    const diffStat = typeof result.diffStat === "string" ? result.diffStat : "";
    return { patch, filesModified, diffStat };
  }

  async applyToSource(patch?: Buffer): Promise<void> {
    const patchData = patch ?? (await this.collectPatch()).patch;
    if (!patchData || patchData.length === 0) return;

    const { writeFile, unlink } = await import("node:fs/promises");
    const { getPipelineHomeDir } = await import("../core/paths.js");
    const tmpPatchPath = join(getPipelineHomeDir(), `patch-${randomUUID()}.patch`);
    await writeFile(tmpPatchPath, patchData);

    try {
      const args: Record<string, string | number> = {
        repo: this.repoRoot,
        "patch-file": tmpPatchPath,
        "owner-pid": process.pid,
      };
      if (this.sharedLockKey) args["shared-lock-key"] = this.sharedLockKey;
      await SessionWorkspace.runPython("apply", args);
    } finally {
      await unlink(tmpPatchPath).catch(() => {});
    }
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;

    try {
      const args: Record<string, string | number> = {
        repo: this.repoRoot,
        worktree: this.worktreePath,
        "owner-pid": process.pid,
      };
      if (this.sharedLockKey) args["shared-lock-key"] = this.sharedLockKey;
      await SessionWorkspace.runPython("destroy", args);
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      logger.error("workspace", `workspace destroy failed: ${message}`);
    }

    activeWorkspaces.delete(this);
  }

  async releaseLock(): Promise<void> {
    const args: Record<string, string | number> = {
      repo: this.repoRoot,
      "owner-pid": process.pid,
    };
    if (this.sharedLockKey) args["shared-lock-key"] = this.sharedLockKey;
    try {
      await SessionWorkspace.runPython("release", args);
    } catch {
      // best-effort release
    }
    activeWorkspaces.delete(this);
  }

  destroySync(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    try {
      const args = [
        SCRIPT_PATH,
        "destroy",
        "--repo", this.repoRoot,
        "--worktree", this.worktreePath,
        "--owner-pid", String(process.pid),
      ];
      if (this.sharedLockKey) {
        args.push("--shared-lock-key", this.sharedLockKey);
      }
      execFileSync("python3", args, { stdio: "ignore" });
    } catch { /* ignore */ }
    activeWorkspaces.delete(this);
  }

  static async snapshotReadOnly(workDir: string): Promise<WorktreeReadOnlySnapshot> {
    const result = await SessionWorkspace.runPython("snapshot", { worktree: workDir });
    if (typeof result.head !== "string" || typeof result.fingerprint !== "string") {
      throw new Error("Workspace snapshot returned invalid shape");
    }
    return {
      head: result.head,
      stashSha: typeof result.stashSha === "string" ? result.stashSha : "",
      fingerprint: result.fingerprint,
    };
  }

  static async enforceReadOnly(
    workDir: string,
    snapshot: WorktreeReadOnlySnapshot,
  ): Promise<EvaluatorReadOnlyResult> {
    const args: Record<string, string | number> = {
      worktree: workDir,
      head: snapshot.head,
      fingerprint: snapshot.fingerprint,
    };
    if (snapshot.stashSha) args["stash-sha"] = snapshot.stashSha;
    const result = await SessionWorkspace.runPython("enforce-readonly", args);
    const files = Array.isArray(result.files)
      ? result.files.filter((item): item is string => typeof item === "string")
      : [];
    return {
      mutated: result.mutated === true,
      restored: result.restored === true,
      files,
    };
  }
}

export interface WorktreeReadOnlySnapshot {
  head: string;
  stashSha: string;
  fingerprint: string;
}

export interface EvaluatorReadOnlyResult {
  mutated: boolean;
  restored: boolean;
  files: string[];
}

export async function snapshotWorktreeForReadOnly(
  workDir: string,
): Promise<WorktreeReadOnlySnapshot | null> {
  if (!(await resolveRepoRoot(workDir))) return null;
  return SessionWorkspace.snapshotReadOnly(workDir);
}

export async function enforceWorktreeReadOnly(
  workDir: string,
  snapshot: WorktreeReadOnlySnapshot,
): Promise<EvaluatorReadOnlyResult> {
  return SessionWorkspace.enforceReadOnly(workDir, snapshot);
}

export interface RevertPatchResult {
  ok: boolean;
  error?: string;
  conflicts?: string[];
}

/**
 * R4: reverse a previously applied patch in the source repo (`git apply --reverse`).
 * Delegates to `workspace_manager.py revert` (repo lock + reverse `--check` + apply).
 */
export async function revertWorkspacePatch(args: {
  repoRoot: string;
  patchPath: string;
  sharedLockKey?: string;
}): Promise<RevertPatchResult> {
  const cliArgs = [
    SCRIPT_PATH,
    "revert",
    "--repo",
    args.repoRoot,
    "--patch-file",
    args.patchPath,
    "--owner-pid",
    String(process.pid),
  ];
  if (args.sharedLockKey) cliArgs.push("--shared-lock-key", args.sharedLockKey);

  let stdout = "";
  try {
    const result = await execFileAsync("python3", cliArgs, { maxBuffer: 10 * 1024 * 1024 });
    stdout = typeof result.stdout === "string" ? result.stdout : "";
  } catch (e: unknown) {
    if (typeof e === "object" && e !== null && "stdout" in e) {
      const o = (e as { stdout?: unknown }).stdout;
      if (typeof o === "string") stdout = o;
    }
    if (!stdout) {
      const stderr =
        typeof e === "object" && e !== null && "stderr" in e
          ? String((e as { stderr?: unknown }).stderr ?? "")
          : "";
      const message = e instanceof Error ? e.message : String(e);
      return { ok: false, error: formatWorkspacePythonError(stderr || message) };
    }
  }

  const text = stdout.trim();
  if (!text) return { ok: false, error: "Empty response from python workspace_revert" };
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed: unknown = JSON.parse(lines[i]!);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      if (rec.status === "ok") return { ok: true };
      const conflicts = Array.isArray(rec.conflicts)
        ? rec.conflicts.filter((item): item is string => typeof item === "string")
        : undefined;
      return {
        ok: false,
        error: typeof rec.error === "string" ? rec.error : "revert failed",
        ...(conflicts && conflicts.length > 0 ? { conflicts } : {}),
      };
    } catch {
      // try the previous line
    }
  }
  return { ok: false, error: text };
}
