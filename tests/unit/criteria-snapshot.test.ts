import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VerifierConfigEntry } from "../../src/core/config.ts";
import type { CompletionContract } from "../../src/core/state.ts";
import {
  buildCriteriaSnapshot,
  buildStableCriteria,
  canonicalJson,
  hashStableCriteria,
  resolveRubricText,
} from "../../src/verification/criteria-snapshot.ts";

function makeContract(overrides: Partial<CompletionContract> = {}): CompletionContract {
  return {
    schemaVersion: 1,
    sessionId: "sess-a",
    specSummary: "spec",
    assertions: [
      { id: "ac-2", assertion: "must add tests", source: "acceptance_criteria", testable: true },
      { id: "ac-1", assertion: "must keep API", source: "acceptance_criteria", testable: true },
    ],
    assertionCount: 2,
    ...overrides,
  };
}

const verifiers: VerifierConfigEntry[] = [
  { id: "unit-tests", type: "command", command: "npm test", required: true, timeoutMs: 120000 },
  { id: "syntax", type: "syntax" },
];

test("criteria snapshot hash is stable across timestamps, session and negotiation fields", () => {
  const base = buildCriteriaSnapshot({
    contract: makeContract(),
    verifiers,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const drifted = buildCriteriaSnapshot({
    contract: makeContract({
      sessionId: "sess-b",
      negotiatedAt: "2030-01-01T00:00:00.000Z",
      negotiationRound: 7,
      lastDebateAt: "2030-01-02T00:00:00.000Z",
      latestAssertionCoverage: {
        schemaVersion: 1,
        stepName: "review",
        round: 7,
        verdictApproved: true,
        mappings: [],
        passCount: 0,
        failCount: 0,
        partialCount: 0,
        unknownCount: 0,
      },
      assertions: [
        ...makeContract().assertions,
        { id: "ac-3", assertion: "negotiated rule", source: "negotiated", testable: true },
      ],
    }),
    verifiers,
    createdAt: "2031-01-01T00:00:00.000Z",
  });

  assert.equal(base.hash, drifted.hash);
  assert.equal(drifted.negotiatedAssertions?.length, 1);
  assert.equal(drifted.negotiatedAssertions?.[0]?.id, "ac-3");
  assert.equal(base.negotiatedAssertions, undefined);
});

test("criteria snapshot hash changes when the yardstick changes", () => {
  const base = buildCriteriaSnapshot({ contract: makeContract(), verifiers });
  const changedAssertion = buildCriteriaSnapshot({
    contract: makeContract({
      assertions: [
        { id: "ac-1", assertion: "must keep API v2", source: "acceptance_criteria", testable: true },
        { id: "ac-2", assertion: "must add tests", source: "acceptance_criteria", testable: true },
      ],
    }),
    verifiers,
  });
  const changedCommand = buildCriteriaSnapshot({
    contract: makeContract(),
    verifiers: [
      { id: "unit-tests", type: "command", command: "npm run test:unit", required: true, timeoutMs: 120000 },
      { id: "syntax", type: "syntax" },
    ],
  });
  const withRubric = buildCriteriaSnapshot({
    contract: makeContract(),
    verifiers,
    rubric: "Keep it simple.",
  });

  assert.notEqual(base.hash, changedAssertion.hash);
  assert.notEqual(base.hash, changedCommand.hash);
  assert.notEqual(base.hash, withRubric.hash);
});

test("criteria snapshot hash is insensitive to assertion input order", () => {
  const ordered = buildCriteriaSnapshot({ contract: makeContract(), verifiers });
  const reordered = buildCriteriaSnapshot({
    contract: makeContract({
      assertions: [
        { id: "ac-1", assertion: "must keep API", source: "acceptance_criteria", testable: true },
        { id: "ac-2", assertion: "must add tests", source: "acceptance_criteria", testable: true },
      ],
    }),
    verifiers,
  });
  assert.equal(ordered.hash, reordered.hash);
});

test("golden fixture hash is pinned", () => {
  const snapshot = buildCriteriaSnapshot({
    contract: {
      schemaVersion: 1,
      sessionId: "sess-golden",
      specSummary: "Add retry policy",
      assertions: [
        { id: "ac-1", assertion: "Must keep public API", source: "acceptance_criteria", testable: true },
        { id: "ac-2", assertion: "Must add unit test", source: "acceptance_criteria", testable: true },
      ],
      assertionCount: 2,
    },
    verifiers,
    rubric: "Keep it simple.",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(snapshot.hash, "ac0c2675ae2c4f516ff9db6fe7c803d9a16ae33a0f6d48da3361f029506360f5");
  assert.equal(
    hashStableCriteria(
      buildStableCriteria({
        contract: snapshot.contract,
        verifiers,
        rubric: "Keep it simple.",
      }),
    ),
    snapshot.hash,
  );
});

test("@file rubric uses the resolved file text (and changes the hash when the file changes)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runoff-rubric-"));
  try {
    const file = join(dir, "rubric.md");
    await writeFile(file, "Check naming.\r\nKeep diffs small.\r\n");
    const fromFile = buildCriteriaSnapshot({
      contract: makeContract(),
      verifiers,
      rubric: `@file:${file}`,
    });
    const inline = buildCriteriaSnapshot({
      contract: makeContract(),
      verifiers,
      rubric: "Check naming.\nKeep diffs small.\n",
    });
    assert.equal(fromFile.rubric, "Check naming.\nKeep diffs small.\n");
    assert.equal(fromFile.hash, inline.hash);
    assert.equal(resolveRubricText(`@file:${file}`), "Check naming.\nKeep diffs small.\n");

    await writeFile(file, "Check naming.\nKeep diffs tiny.\n");
    const changed = buildCriteriaSnapshot({
      contract: makeContract(),
      verifiers,
      rubric: `@file:${file}`,
    });
    assert.notEqual(fromFile.hash, changed.hash);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("canonicalJson sorts keys, skips undefined and rejects non-finite numbers", () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson({ a: undefined, b: null }), '{"b":null}');
  assert.equal(canonicalJson([3, 1, 2]), "[3,1,2]");
  assert.equal(canonicalJson({ s: "a\r\nb" }), '{"s":"a\\nb"}');
  assert.throws(() => canonicalJson({ n: Number.NaN }), /non-finite/);
  assert.throws(() => canonicalJson({ n: Number.POSITIVE_INFINITY }), /non-finite/);
});
