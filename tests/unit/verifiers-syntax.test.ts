import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSyntaxVerifier } from "../../src/verification/builtin/syntax.ts";

test("syntax verifier passes valid TS and fails invalid TS", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runoff-syntax-"));
  try {
    await writeFile(join(dir, "ok.ts"), "export const a: number = 1;\n");
    await writeFile(join(dir, "bad.ts"), "export const a: number = ;\n");
    const verifier = createSyntaxVerifier({ id: "syntax" });

    const pass = await verifier.run({ runId: "r", change: { workDir: dir, files: ["ok.ts"] } });
    assert.equal(pass.verdict, "pass");

    const fail = await verifier.run({ runId: "r", change: { workDir: dir, files: ["bad.ts"] } });
    assert.equal(fail.verdict, "fail");
    assert.match(fail.checks[0]?.detail ?? "", /syntax error in bad\.ts/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("syntax verifier parses JSX in .tsx and .jsx files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runoff-syntax-jsx-"));
  try {
    await writeFile(
      join(dir, "App.tsx"),
      'export const App = () => <div className="x">hi</div>;\n',
    );
    await writeFile(join(dir, "Legacy.jsx"), "export const Legacy = () => <span>y</span>;\n");
    const verifier = createSyntaxVerifier({ id: "syntax" });

    const tsx = await verifier.run({ runId: "r", change: { workDir: dir, files: ["App.tsx"] } });
    assert.equal(tsx.verdict, "pass");

    const jsx = await verifier.run({ runId: "r", change: { workDir: dir, files: ["Legacy.jsx"] } });
    assert.equal(jsx.verdict, "pass");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("syntax verifier skips when the change has no matching files", async () => {
  const verifier = createSyntaxVerifier({ id: "syntax" });
  const result = await verifier.run({
    runId: "r",
    change: { workDir: process.cwd(), files: ["README.md"] },
  });
  assert.equal(result.verdict, "skip");
});

test("syntax verifier skips deleted files (ENOENT)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runoff-syntax-missing-"));
  try {
    const verifier = createSyntaxVerifier({ id: "syntax" });
    const result = await verifier.run({
      runId: "r",
      change: { workDir: dir, files: ["gone.ts"] },
    });
    assert.equal(result.verdict, "skip");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
