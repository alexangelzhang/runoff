import assert from "node:assert/strict";
import test from "node:test";
import type { CompletionContract, ContractAssertionCoverage } from "../../src/core/state.ts";
import { createContractAssertionVerifier } from "../../src/verification/builtin/contract-assertion.ts";

function coverage(overrides: Partial<ContractAssertionCoverage> = {}): ContractAssertionCoverage {
  return {
    schemaVersion: 1,
    stepName: "review",
    round: 1,
    verdictApproved: true,
    mappings: [
      { assertionId: "ac-1", assertion: "a", status: "pass", evidenceRefs: [] },
      { assertionId: "ac-2", assertion: "b", status: "pass", evidenceRefs: [] },
    ],
    passCount: 2,
    failCount: 0,
    partialCount: 0,
    unknownCount: 0,
    ...overrides,
  };
}

function contractWith(latestAssertionCoverage?: ContractAssertionCoverage): CompletionContract {
  return {
    schemaVersion: 1,
    sessionId: "sess",
    specSummary: "s",
    assertionCount: 2,
    assertions: [
      { id: "ac-1", assertion: "a", source: "acceptance_criteria", testable: true },
      { id: "ac-2", assertion: "b", source: "acceptance_criteria", testable: true },
    ],
    latestAssertionCoverage,
  };
}

test("contract-assertion passes on complete coverage", async () => {
  const verifier = createContractAssertionVerifier({ id: "contract" });
  const result = await verifier.run({
    runId: "r",
    change: {},
    contract: contractWith(coverage()),
  });
  assert.equal(result.verdict, "pass");
  assert.ok(result.evidenceRefs.includes("contract.latestAssertionCoverage"));
});

test("contract-assertion fails when an assertion fails or is partial", async () => {
  const verifier = createContractAssertionVerifier({ id: "contract" });
  const failing = await verifier.run({
    runId: "r",
    change: {},
    contract: contractWith(
      coverage({
        mappings: [
          { assertionId: "ac-1", assertion: "a", status: "pass", evidenceRefs: [] },
          { assertionId: "ac-2", assertion: "b", status: "fail", evidenceRefs: [] },
        ],
        passCount: 1,
        failCount: 1,
      }),
    ),
  });
  assert.equal(failing.verdict, "fail");
  assert.match(failing.checks[0]?.detail ?? "", /failing: ac-2/);

  const partial = await verifier.run({
    runId: "r",
    change: {},
    contract: contractWith(
      coverage({
        mappings: [
          { assertionId: "ac-1", assertion: "a", status: "partial", evidenceRefs: [] },
          { assertionId: "ac-2", assertion: "b", status: "pass", evidenceRefs: [] },
        ],
        passCount: 1,
        partialCount: 1,
      }),
    ),
  });
  assert.equal(partial.verdict, "fail");
});

test("contract-assertion is inconclusive without coverage or with unknown assertions", async () => {
  const verifier = createContractAssertionVerifier({ id: "contract" });

  const none = await verifier.run({ runId: "r", change: {}, contract: contractWith(undefined) });
  assert.equal(none.verdict, "inconclusive");

  const unknown = await verifier.run({
    runId: "r",
    change: {},
    contract: contractWith(
      coverage({
        mappings: [
          { assertionId: "ac-1", assertion: "a", status: "pass", evidenceRefs: [] },
          { assertionId: "ac-2", assertion: "b", status: "unknown", evidenceRefs: [] },
        ],
        passCount: 1,
        unknownCount: 1,
      }),
    ),
  });
  assert.equal(unknown.verdict, "inconclusive");
  assert.match(unknown.checks[0]?.detail ?? "", /unknown assertions: ac-2/);
});
