/**
 * `command` verifier — runs a shell command in the change workdir and maps exit code to a verdict.
 *
 * exit 0 → pass; non-zero → fail; timeout / abort / spawn error → inconclusive.
 */

import { spawn } from "node:child_process";
import type { Verifier, VerifierCheck, VerifierResult, VerifierRunInput } from "../types.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const TAIL_CHARS = 2000;

function tail(text: string): string {
  return text.length > TAIL_CHARS ? text.slice(-TAIL_CHARS) : text;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function runShellCheck(args: {
  id: string;
  command: string;
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<VerifierCheck> {
  const { id, command, cwd, timeoutMs, signal } = args;
  const startedAt = Date.now();
  const finish = (status: VerifierCheck["status"], detail?: string, exitCode?: number): VerifierCheck => ({
    id,
    status,
    detail,
    command,
    exitCode,
    durationMs: Date.now() - startedAt,
    evidenceRefs: [
      `check:${id}`,
      `command=${command}`,
      ...(exitCode !== undefined ? [`exitCode=${exitCode}`] : []),
    ],
  });

  if (!command) return Promise.resolve(finish("inconclusive", "command verifier has no command configured"));
  if (!cwd) return Promise.resolve(finish("inconclusive", "no workDir available for command verifier"));
  if (signal?.aborted) return Promise.resolve(finish("inconclusive", "aborted before start"));

  return new Promise<VerifierCheck>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("bash", ["-lc", command], {
        cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
      });
    } catch (err: unknown) {
      resolve(finish("inconclusive", `spawn failed: ${errorMessage(err)}`));
      return;
    }

    const killTree = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // best-effort kill
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      // CR: do not wait for `close` — a detached grandchild may keep the pipes open forever.
      settle(finish("inconclusive", `timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      killTree();
      settle(finish("inconclusive", "aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    if (child.stdout) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout = tail(stdout + chunk);
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = tail(stderr + chunk);
      });
    }

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const settle = (check: VerifierCheck) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(check);
    };

    child.on("error", (err: Error) => {
      settle(finish("inconclusive", `spawn error: ${err.message}`));
    });

    child.on("close", (code, sig) => {
      if (timedOut) {
        settle(finish("inconclusive", `timed out after ${timeoutMs}ms`));
        return;
      }
      if (aborted) {
        settle(finish("inconclusive", "aborted"));
        return;
      }
      const exitCode = typeof code === "number" ? code : undefined;
      const output = [
        stdout.trim() ? `stdout:\n${stdout.trim()}` : "",
        stderr.trim() ? `stderr:\n${stderr.trim()}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      if (exitCode === 0) {
        settle(finish("pass", undefined, 0));
        return;
      }
      settle(
        finish(
          "fail",
          `exitCode=${exitCode ?? sig ?? "null"}${output ? `\n${output}` : ""}`,
          exitCode,
        ),
      );
    });
  });
}

export function createCommandVerifier(entry: {
  id: string;
  command?: string;
  timeoutMs?: number;
}): Verifier {
  const command = (entry.command ?? "").trim();
  const rawTimeoutMs = entry.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeoutMs =
    Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
      ? Math.min(Math.max(1, rawTimeoutMs), MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS;
  return {
    id: entry.id,
    kind: "deterministic",
    async run(input: VerifierRunInput): Promise<VerifierResult> {
      const started = Date.now();
      const check = await runShellCheck({
        id: entry.id,
        command,
        cwd: input.change.workDir,
        timeoutMs,
        signal: input.signal,
      });
      return {
        verifierId: entry.id,
        kind: "deterministic",
        verdict: check.status,
        checks: [check],
        evidenceRefs: check.evidenceRefs,
        durationMs: Date.now() - started,
      };
    },
  };
}
