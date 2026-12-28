import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VerifierConfigEntry } from "../../src/core/config.ts";
import type { CompletionContract, StepResult } from "../../src/core/state.ts";
import { buildCriteriaSnapshot } from "../../src/verification/criteria-snapshot.ts";
import {
  buildEvidenceBundle,
  evidenceBundleHash,
  writeEvidencePatch,
  type EvidenceBundle,
} from "../../src/verification/evidence-bundle.ts";

function contract(): CompletionContract {
  return {
    schemaVersion: 1,
    sessionId: "sess-e",
    specSummary: "Add retry policy",
    assertions: [
      { id: "ac-1", assertion: "Must keep public API", source: "acceptance_criteria", testable: true },
    ],
    assertionCount: 1,
  };
}

const verifiers: VerifierConfigEntry[] = [{ id: "syntax", type: "syntax" }];

function criteria() {
  return buildCriteriaSnapshot({ contract: contract(), verifiers, createdAt: "2026-01-01T00:00:00.000Z" });
}

function stepResults(): Record<string, StepResult> {
  return {
    generate: {
      status: "success",
      round: 1,
      filesModified: ["src/a.ts"],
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
    review: {
      status: "success",
      round: 1,
      observation: {
        schemaVersion: 1,
        action: "pipeline_step_result",
        purpose: "p",
        status: "success",
        summary: "ok",
        evidence: [],
        coverageGaps: [],
        artifactRefs: [],
      },
    },
  };
}

function baseInput() {
  return {
    runId: "run-e1",
    sessionId: "sess-e",
    traceId: "run-e1",
    createdAt: "2026-01-01T00:00:10.000Z",
    criteriaSnapshot: criteria(),
    stepResults: stepResults(),
    budgets: { rounds: 1, tokens: 100, costUSD: 0.01 },
    provenance: { configHash: "abc", providers: ["mock"], models: ["mock"] },
  };
}

test("buildEvidenceBundle is deterministic for the same input", () => {
  const first = buildEvidenceBundle(baseInput());
  const second = buildEvidenceBundle(baseInput());
  assert.equal(evidenceBundleHash(first), evidenceBundleHash(second));
  assert.equal(first.schemaVersion, 1);
  assert.equal(first.traceRef.traceId, "run-e1");
  assert.deepEqual(first.steps.map((step) => step.stepName), ["generate", "review"]);
  assert.deepEqual(first.change.filesModified, ["src/a.ts"]);
  assert.equal(first.integrity, undefined);
});

test("evidence bundle schema keys are pinned (top-level)", () => {
  const bundle = buildEvidenceBundle(baseInput());
  assert.deepEqual(Object.keys(bundle).sort(), [
    "budgets",
    "change",
    "checks",
    "createdAt",
    "criteriaSnapshot",
    "provenance",
    "runId",
    "schemaVersion",
    "sessionId",
    "steps",
    "traceId",
    "traceRef",
  ]);
});

test("evidence bundle redacts secrets from all strings", () => {
  const input = baseInput();
  input.criteriaSnapshot = buildCriteriaSnapshot({
    contract: { ...contract(), specSummary: "leaked key sk-abcdefghijklmnopqrstuvwxyz123456" },
    verifiers,
  });
  const bundle = buildEvidenceBundle(input);
  const json = JSON.stringify(bundle);
  assert.equal(json.includes("sk-abcdefghijklmnopqrstuvwxyz123456"), false);
  assert.match(json, /\[REDACTED\]/);
});

test("missing patch file and missing observation are reported in integrity.missingRefs", () => {
  const dir = mkdtempSync(join(tmpdir(), "evidence-bundle-"));
  try {
    const missingPatch = join(dir, "missing.patch");
    const input = baseInput();
    input.change = { patchRef: missingPatch } as never;
    delete (input.stepResults.review as Partial<StepResult>).observation;
    const bundle = buildEvidenceBundle(input);
    assert.ok(bundle.integrity);
    assert.ok(bundle.integrity.missingRefs.includes(missingPatch));
    assert.ok(bundle.integrity.missingRefs.includes("stepResults.review.observation"));

    const patchPath = join(dir, "ok.patch");
    writeFileSync(patchPath, "diff --git a/x b/x\n");
    const okInput = baseInput();
    okInput.change = { patchRef: patchPath } as never;
    const ok = buildEvidenceBundle(okInput);
    assert.equal(ok.integrity, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeEvidencePatch records the patch and its sha256", () => {
  const dir = mkdtempSync(join(tmpdir(), "evidence-patch-"));
  const oldHome = process.env.RUNOFF_HOME;
  process.env.RUNOFF_HOME = join(dir, "home");
  try {
    const written = writeEvidencePatch("run-p1", "diff --git a/x b/x\n");
    assert.equal(written.path, join(dir, "home", "evidence", "run-p1.patch"));
    assert.match(written.sha256, /^[0-9a-f]{64}$/);
  } finally {
    if (oldHome !== undefined) process.env.RUNOFF_HOME = oldHome;
    else delete process.env.RUNOFF_HOME;
    rmSync(dir, { recursive: true, force: true });
  }
});
