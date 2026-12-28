import assert from "node:assert/strict";
import test from "node:test";
import { createCommandVerifier } from "../../src/verification/builtin/command.ts";

test("command verifier passes on exit 0", async () => {
  const verifier = createCommandVerifier({ id: "cmd", command: "exit 0" });
  const result = await verifier.run({ runId: "r", change: { workDir: process.cwd() } });
  assert.equal(result.verdict, "pass");
  assert.equal(result.checks[0]?.status, "pass");
  assert.ok(result.evidenceRefs.includes("exitCode=0"));
});

test("command verifier fails on non-zero exit and reports the exit code", async () => {
  const verifier = createCommandVerifier({ id: "cmd", command: "echo boom >&2; exit 3" });
  const result = await verifier.run({ runId: "r", change: { workDir: process.cwd() } });
  assert.equal(result.verdict, "fail");
  assert.equal(result.checks[0]?.exitCode, 3);
  assert.match(result.checks[0]?.detail ?? "", /boom/);
  assert.ok(result.evidenceRefs.includes("exitCode=3"));
});

test("command verifier reports inconclusive on timeout", async () => {
  const verifier = createCommandVerifier({ id: "cmd", command: "sleep 5", timeoutMs: 200 });
  const result = await verifier.run({ runId: "r", change: { workDir: process.cwd() } });
  assert.equal(result.verdict, "inconclusive");
  assert.match(result.checks[0]?.detail ?? "", /timed out/);
});

test("command verifier reports inconclusive when aborted", async () => {
  const controller = new AbortController();
  const verifier = createCommandVerifier({ id: "cmd", command: "sleep 5", timeoutMs: 5000 });
  const pending = verifier.run({
    runId: "r",
    change: { workDir: process.cwd() },
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 100);
  const result = await pending;
  assert.equal(result.verdict, "inconclusive");
  assert.match(result.checks[0]?.detail ?? "", /aborted/);
});

test("command verifier reports inconclusive without a workDir", async () => {
  const verifier = createCommandVerifier({ id: "cmd", command: "exit 0" });
  const result = await verifier.run({ runId: "r", change: {} });
  assert.equal(result.verdict, "inconclusive");
  assert.match(result.checks[0]?.detail ?? "", /workDir/);
});
