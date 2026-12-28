import assert from "node:assert/strict";
import test from "node:test";
import type { PipelineConfig } from "../../src/core/config.ts";
import type { CompletionContract } from "../../src/core/state.ts";
import { buildCriteriaSnapshot } from "../../src/verification/criteria-snapshot.ts";
import {
  buildHarnessSnapshot,
  harnessVersionFor,
} from "../../src/verification/harness-snapshot.ts";
import { buildEvidenceBundle } from "../../src/verification/evidence-bundle.ts";

function contract(): CompletionContract {
  return {
    schemaVersion: 1,
    sessionId: "sess-h2",
    specSummary: "spec",
    assertions: [],
    assertionCount: 0,
  };
}

function makeConfig(overrides: Partial<PipelineConfig> = {}): PipelineConfig {
  return {
    providers: { mock: { type: "mock" } },
    pipeline: { generate: ["mock"] },
    completion: {
      verifiers: [
        { id: "unit-tests", type: "command", command: "npm test", required: true },
        { id: "syntax", type: "syntax" },
      ],
      protectedPaths: ["pipeline.config.json", "scripts/check.ts"],
      rubric: "Check quality",
    },
    orchestration: { mode: "dag" },
    runtime: { commitGate: "observe", candidateFinalize: "defer" },
    ...overrides,
  };
}

test("buildHarnessSnapshot returns undefined without config or criteria snapshot", () => {
  assert.equal(buildHarnessSnapshot({}), undefined);
});

test("buildHarnessSnapshot captures structural harness fields (no command text)", () => {
  const snapshot = buildHarnessSnapshot({
    config: makeConfig(),
    configHash: "abc123",
    criteriaSnapshot: buildCriteriaSnapshot({ contract: contract(), verifiers: [] }),
  });
  assert.ok(snapshot);
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.configHash, "abc123");
  assert.equal(snapshot.orchestrationMode, "dag");
  assert.equal(snapshot.hasRubric, true);
  assert.equal(snapshot.commitGate, "observe");
  assert.equal(snapshot.candidateFinalize, "defer");
  assert.deepEqual(snapshot.verifiers, [
    { id: "syntax", type: "syntax" },
    { id: "unit-tests", type: "command", required: true },
  ]);
  assert.deepEqual(snapshot.protectedPaths, ["pipeline.config.json", "scripts/check.ts"]);
  const json = JSON.stringify(snapshot);
  assert.ok(!json.includes("npm test"));
});

test("harnessVersionFor is stable for identical configs and unaffected by command text/order", () => {
  const base = buildHarnessSnapshot({ config: makeConfig(), configHash: "h" });
  const again = buildHarnessSnapshot({ config: makeConfig(), configHash: "h" });
  assert.ok(base && again);
  assert.equal(harnessVersionFor(base), harnessVersionFor(again));

  const reorderedCommands = makeConfig({
    completion: {
      verifiers: [
        { id: "syntax", type: "syntax" },
        { id: "unit-tests", type: "command", command: "exit 0", required: true },
      ],
      protectedPaths: ["scripts/check.ts", "pipeline.config.json"],
      rubric: "Check quality",
    },
  });
  const reorderedSnapshot = buildHarnessSnapshot({ config: reorderedCommands, configHash: "h" });
  assert.ok(reorderedSnapshot);
  assert.equal(harnessVersionFor(reorderedSnapshot), harnessVersionFor(base));
});

test("harnessVersionFor changes when the harness changes", () => {
  const base = buildHarnessSnapshot({ config: makeConfig(), configHash: "h" });
  assert.ok(base);

  const addedVerifier = buildHarnessSnapshot({
    config: makeConfig({
      completion: {
        verifiers: [
          { id: "unit-tests", type: "command", command: "npm test", required: true },
          { id: "syntax", type: "syntax" },
          { id: "guard", type: "guardrail-scan" },
        ],
      },
    }),
    configHash: "h",
  });
  assert.ok(addedVerifier);
  assert.notEqual(harnessVersionFor(addedVerifier), harnessVersionFor(base));

  const gateChanged = buildHarnessSnapshot({
    config: makeConfig({ runtime: { commitGate: "enforce", candidateFinalize: "defer" } }),
    configHash: "h",
  });
  assert.ok(gateChanged);
  assert.notEqual(harnessVersionFor(gateChanged), harnessVersionFor(base));

  const rubricRemoved = buildHarnessSnapshot({
    config: makeConfig({
      completion: {
        verifiers: [
          { id: "unit-tests", type: "command", command: "npm test", required: true },
          { id: "syntax", type: "syntax" },
        ],
      },
    }),
    configHash: "h",
  });
  assert.ok(rubricRemoved);
  assert.notEqual(harnessVersionFor(rubricRemoved), harnessVersionFor(base));
});

test("harness snapshot from a minimal config computes a version without throwing", () => {
  const minimal: PipelineConfig = {
    providers: { mock: { type: "mock" } },
    pipeline: { generate: ["mock"] },
  };
  const snapshot = buildHarnessSnapshot({ config: minimal });
  assert.ok(snapshot);
  assert.equal(typeof harnessVersionFor(snapshot), "string");
  assert.equal(harnessVersionFor(snapshot).length, 16);
});

test("buildEvidenceBundle keeps harnessSnapshot/harnessVersion in provenance", () => {
  const snapshot = buildHarnessSnapshot({ config: makeConfig(), configHash: "h" });
  assert.ok(snapshot);
  const version = harnessVersionFor(snapshot);
  const bundle = buildEvidenceBundle({
    runId: "run-h2",
    sessionId: "sess-h2",
    traceId: "run-h2",
    criteriaSnapshot: buildCriteriaSnapshot({ contract: contract(), verifiers: [] }),
    stepResults: {},
    budgets: { rounds: 1, tokens: 0, costUSD: 0 },
    provenance: {
      configHash: "h",
      providers: ["mock"],
      models: [],
      harnessSnapshot: snapshot,
      harnessVersion: version,
    },
  });
  assert.deepEqual(bundle.provenance.harnessSnapshot, snapshot);
  assert.equal(bundle.provenance.harnessVersion, version);
});
