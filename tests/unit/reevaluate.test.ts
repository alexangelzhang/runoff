import assert from "node:assert/strict";
import test from "node:test";
import type { PipelineConfig } from "../../src/core/config.ts";
import type { CompletionContract } from "../../src/core/state.ts";
import { buildCriteriaSnapshot } from "../../src/verification/criteria-snapshot.ts";
import { buildEvidenceBundle } from "../../src/verification/evidence-bundle.ts";
import { reevaluateRun } from "../../src/verification/reevaluate.ts";

function contract(): CompletionContract {
  return {
    schemaVersion: 1,
    sessionId: "sess-re",
    specSummary: "spec",
    assertions: [],
    assertionCount: 0,
  };
}

type Verifiers = NonNullable<PipelineConfig["completion"]>["verifiers"];

function makeConfig(verifiers: Verifiers): PipelineConfig {
  return {
    providers: { mock: { type: "mock" } },
    pipeline: { generate: ["mock"] },
    completion: { verifiers },
  };
}

function makeBundle(runId: string, verifiers: Verifiers, extra: Partial<Parameters<typeof buildEvidenceBundle>[0]> = {}) {
  return buildEvidenceBundle({
    runId,
    sessionId: "sess-re",
    traceId: runId,
    createdAt: "2026-01-01T00:00:00.000Z",
    criteriaSnapshot: buildCriteriaSnapshot({ contract: contract(), verifiers }),
    stepResults: {},
    budgets: { rounds: 1, tokens: 0, costUSD: 0 },
    provenance: { providers: [], models: [] },
    ...extra,
  });
}

test("criteriaSnapshotMatch compares the frozen criteria snapshot with the current config", async () => {
  const verifiers: Verifiers = [{ id: "syntax", type: "syntax" }];
  const bundle = makeBundle("run-re-crit", verifiers);

  const same = await reevaluateRun({ runId: "run-re-crit", bundle, config: makeConfig(verifiers) });
  assert.equal(same.criteriaSnapshotMatch, true);

  const changed = await reevaluateRun({
    runId: "run-re-crit",
    bundle,
    config: makeConfig([{ id: "syntax", type: "syntax", required: true }]),
  });
  assert.equal(changed.criteriaSnapshotMatch, false);

  // Without a config the bundle's own snapshot is used → match.
  const noConfig = await reevaluateRun({ runId: "run-re-crit", bundle });
  assert.equal(noConfig.criteriaSnapshotMatch, true);
});

test("reevaluateRun reports drift between recorded checks and re-run verifiers", async () => {
  const verifiers: Verifiers = [{ id: "gate", type: "command", command: "exit 1", required: true }];
  const bundle = makeBundle("run-re-drift", verifiers, {
    change: { repoRoot: process.cwd(), filesModified: [] },
    checks: [
      {
        verifierId: "gate",
        kind: "deterministic",
        verdict: "pass",
        checks: [{ id: "gate", status: "pass", evidenceRefs: [] }],
        evidenceRefs: [],
      },
    ],
  });

  const report = await reevaluateRun({ runId: "run-re-drift", bundle, config: makeConfig(verifiers) });
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.runId, "run-re-drift");
  assert.equal(report.before.length, 1);
  assert.equal(report.after.length, 1);
  assert.equal(report.after[0]?.verdict, "fail");
  assert.deepEqual(report.drift, [{ verifierId: "gate", before: "pass", after: "fail" }]);
});

test("default re-runs deterministic verifiers only; --include-llm adds review-verdict", async () => {
  const verifiers: Verifiers = [
    { id: "syntax", type: "syntax" },
    { id: "review", type: "review-verdict" },
  ];
  const bundle = makeBundle("run-re-llm", verifiers, {
    change: { filesModified: ["README.md"] },
  });

  const deterministic = await reevaluateRun({
    runId: "run-re-llm",
    bundle,
    config: makeConfig(verifiers),
  });
  assert.deepEqual(deterministic.after.map((result) => result.verifierId), ["syntax"]);
  assert.equal(deterministic.after[0]?.verdict, "skip");

  const withLlm = await reevaluateRun({
    runId: "run-re-llm",
    bundle,
    config: makeConfig(verifiers),
    includeLlm: true,
  });
  assert.deepEqual(
    withLlm.after.map((result) => result.verifierId).sort(),
    ["review", "syntax"],
  );
});
