import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildCandidateContrast,
  getCandidateContrastPath,
  isValidTraceId,
  loadCandidateContrast,
  writeCandidateContrast,
} from "../../src/verification/candidate-contrast.ts";
import {
  buildEvidenceBundle,
  loadEvidenceBundle,
  writeEvidenceBundle,
} from "../../src/verification/evidence-bundle.ts";
import { buildCriteriaSnapshot } from "../../src/verification/criteria-snapshot.ts";
import type { CompletionContract } from "../../src/core/state.ts";
import type { RaceCandidateSnapshot } from "../../src/runtime/candidate-registry.ts";

function contract(): CompletionContract {
  return {
    schemaVersion: 1,
    sessionId: "sess-h3",
    specSummary: "spec",
    assertions: [],
    assertionCount: 0,
  };
}

function candidate(overrides: Partial<RaceCandidateSnapshot> = {}): RaceCandidateSnapshot {
  return {
    providerName: "mock-a",
    ...overrides,
  };
}

function withHome<T>(fn: (home: string) => T): T {
  const prev = process.env.RUNOFF_HOME;
  const home = mkdtempSync(join(tmpdir(), "runoff-contrast-test-"));
  process.env.RUNOFF_HOME = home;
  try {
    return fn(home);
  } finally {
    if (prev === undefined) delete process.env.RUNOFF_HOME;
    else process.env.RUNOFF_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
}

test("buildCandidateContrast records entries, winner and patch files", () => {
  withHome(() => {
    const contrast = buildCandidateContrast({
      traceId: "trace-1",
      candidates: [
        candidate({
          providerName: "mock-a",
          patchText: "diff --git a/a.ts b/a.ts\n",
          filesModified: ["a.ts"],
          diffStat: "1 file changed",
        }),
        candidate({ providerName: "mock-b", workspacePath: "/tmp/ws" }),
      ],
      decision: "applied",
      winnerIndex: 0,
      decidedAt: "2026-01-01T00:00:00.000Z",
    });

    assert.equal(contrast.schemaVersion, 1);
    assert.equal(contrast.traceId, "trace-1");
    assert.equal(contrast.decision, "applied");
    assert.equal(contrast.winnerIndex, 0);
    assert.equal(contrast.winnerProvider, "mock-a");
    assert.equal(contrast.decidedAt, "2026-01-01T00:00:00.000Z");
    assert.equal(contrast.candidates.length, 2);

    const first = contrast.candidates[0]!;
    assert.equal(first.hasPatch, true);
    assert.equal(first.isWinner, true);
    assert.equal(first.diffStat, "1 file changed");
    assert.deepEqual(first.filesModified, ["a.ts"]);
    assert.ok(first.patchRef && existsSync(first.patchRef));
    assert.equal(first.patchSha256?.length, 64);
    assert.match(first.patchRef!, /\.candidate-0\.patch$/);

    const second = contrast.candidates[1]!;
    assert.equal(second.hasPatch, false);
    assert.equal(second.isWinner, false);
    assert.equal(second.patchRef, undefined);
  });
});

test("aborted contrast has no winner", () => {
  withHome(() => {
    const contrast = buildCandidateContrast({
      traceId: "trace-aborted",
      candidates: [candidate()],
      decision: "aborted",
    });
    assert.equal(contrast.decision, "aborted");
    assert.equal(contrast.winnerIndex, undefined);
    assert.equal(contrast.winnerProvider, undefined);
    assert.equal(contrast.candidates[0]?.isWinner, false);
  });
});

test("writeCandidateContrast persists JSON, loads back, and refreshes an existing bundle", () => {
  withHome((home) => {
    const contrast = buildCandidateContrast({
      traceId: "trace-2",
      candidates: [candidate({ providerName: "mock-a", patchText: "x" })],
      decision: "applied",
      winnerIndex: 0,
    });
    writeCandidateContrast(contrast);

    const path = getCandidateContrastPath("trace-2");
    assert.ok(existsSync(path));
    assert.ok(path.startsWith(join(home, "evidence")));
    assert.deepEqual(loadCandidateContrast("trace-2"), contrast);

    // Bundle written earlier (e.g. when the run paused at awaiting_judge) gets refreshed.
    const bundle = buildEvidenceBundle({
      runId: "trace-2",
      sessionId: "sess-h3",
      traceId: "trace-2",
      criteriaSnapshot: buildCriteriaSnapshot({ contract: contract(), verifiers: [] }),
      stepResults: {},
      budgets: { rounds: 1, tokens: 0, costUSD: 0 },
      provenance: { providers: ["mock-a", "mock-b"], models: [] },
    });
    writeEvidenceBundle(bundle);
    assert.equal(loadEvidenceBundle("trace-2")?.candidateContrast, undefined);

    writeCandidateContrast(contrast);
    assert.deepEqual(loadEvidenceBundle("trace-2")?.candidateContrast, contrast);
    const raw = JSON.parse(readFileSync(join(home, "evidence", "trace-2.json"), "utf-8"));
    assert.equal(raw.candidateContrast.traceId, "trace-2");
  });
});

test("candidate contrast rejects invalid traceIds (path traversal)", () => {
  withHome(() => {
    assert.equal(isValidTraceId("trace-ok_1.2"), true);
    assert.equal(isValidTraceId("../evil"), false);
    assert.equal(isValidTraceId("a/b"), false);
    assert.equal(isValidTraceId(""), false);

    assert.equal(loadCandidateContrast("../evil"), null);
    assert.throws(() => getCandidateContrastPath("../evil"), /Invalid traceId/);
  });
});

test("buildEvidenceBundle carries candidateContrast when supplied", () => {
  withHome(() => {
    const contrast = buildCandidateContrast({
      traceId: "trace-3",
      candidates: [candidate()],
      decision: "aborted",
    });
    const bundle = buildEvidenceBundle({
      runId: "trace-3",
      sessionId: "sess-h3",
      traceId: "trace-3",
      criteriaSnapshot: buildCriteriaSnapshot({ contract: contract(), verifiers: [] }),
      stepResults: {},
      budgets: { rounds: 1, tokens: 0, costUSD: 0 },
      provenance: { providers: ["mock-a"], models: [] },
      candidateContrast: contrast,
    });
    assert.deepEqual(bundle.candidateContrast, contrast);

    const without = buildEvidenceBundle({
      runId: "trace-4",
      sessionId: "sess-h3",
      traceId: "trace-4",
      criteriaSnapshot: buildCriteriaSnapshot({ contract: contract(), verifiers: [] }),
      stepResults: {},
      budgets: { rounds: 1, tokens: 0, costUSD: 0 },
      provenance: { providers: [], models: [] },
    });
    assert.equal(without.candidateContrast, undefined);
  });
});
