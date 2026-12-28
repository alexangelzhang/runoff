/**
 * Map review verdict text to per-assertion pass/fail coverage.
 */

import type {
  CompletionContract,
  ContractAssertion,
  ContractAssertionCoverage,
  ContractAssertionMapping,
  ContractAssertionVerdictStatus,
} from "../core/state.js";

const FAIL_PATTERN =
  /\b(fail(?:ed|ure|s)?|missing|not met|unmet|violate[ds]?|incorrect|broken|absent|without)\b/i;
const PASS_PATTERN =
  /\b(pass(?:ed|es)?|met|satisf(?:ied|ies)|correct|complete|verified|ok)\b/i;
const STRUCTURED_MARKER_RE = /^[ \t]*CONTRACT_(PASS|FAIL|PARTIAL)[ \t]*:[ \t]*(.+)$/gim;

export interface StructuredAssertionVerdict {
  status: "pass" | "fail" | "partial";
  detail: string;
}

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((token) => token.length > 2);
}

function findIdIndex(text: string, id: string): number {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|[^A-Za-z0-9_-])(${escaped})(?=$|[^A-Za-z0-9_-])`).exec(text);
  if (!match) return -1;
  return match.index + match[0].indexOf(match[1]!);
}

function idAppearsIn(text: string, id: string): boolean {
  return findIdIndex(text, id) >= 0;
}

/**
 * Deterministic per-assertion verdicts from explicit review markers:
 *   CONTRACT_PASS: ac-1
 *   CONTRACT_FAIL: ac-2 missing unit test
 *   CONTRACT_PARTIAL: ac-3
 * Later markers win over earlier ones. Takes precedence over text heuristics.
 */
export function parseStructuredAssertionVerdicts(
  assertions: ContractAssertion[],
  reviewText: string,
): Map<string, StructuredAssertionVerdict> {
  const verdicts = new Map<string, StructuredAssertionVerdict>();
  for (const match of reviewText.matchAll(STRUCTURED_MARKER_RE)) {
    const marker = match[1]!.toUpperCase();
    const status: StructuredAssertionVerdict["status"] =
      marker === "PASS" ? "pass" : marker === "FAIL" ? "fail" : "partial";
    const payload = match[2]!.trim();
    for (const assertion of assertions) {
      if (!idAppearsIn(payload, assertion.id)) continue;
      verdicts.set(assertion.id, {
        status,
        detail: `Structured marker CONTRACT_${marker}: ${payload.slice(0, 200)}`,
      });
    }
  }
  return verdicts;
}

function assertionMentioned(assertion: ContractAssertion, text: string): boolean {
  if (idAppearsIn(text, assertion.id)) return true;
  const assertionTokens = new Set(tokenize(assertion.assertion));
  const textTokens = new Set(tokenize(text));
  let overlap = 0;
  for (const token of assertionTokens) {
    if (textTokens.has(token)) overlap += 1;
  }
  const threshold = Math.max(2, Math.ceil(assertionTokens.size * 0.35));
  return overlap >= threshold;
}

function snippetAroundAssertion(assertion: ContractAssertion, text: string): string {
  const idIndex = findIdIndex(text, assertion.id);
  if (idIndex >= 0) {
    return text.slice(Math.max(0, idIndex - 120), Math.min(text.length, idIndex + 200));
  }
  const firstToken = tokenize(assertion.assertion).find((token) => text.toLowerCase().includes(token));
  if (!firstToken) return text.slice(0, 240);
  const index = text.toLowerCase().indexOf(firstToken);
  return text.slice(Math.max(0, index - 80), Math.min(text.length, index + 180));
}

function mapAssertionStatus(
  assertion: ContractAssertion,
  reviewText: string,
  verdictApproved: boolean,
  stepName: string,
  structured?: StructuredAssertionVerdict,
): ContractAssertionMapping {
  const evidenceRefs = [`stepResults.${stepName}.observation.contractAssertionCoverage`];
  if (structured) {
    return {
      assertionId: assertion.id,
      assertion: assertion.assertion,
      status: structured.status,
      evidenceRefs,
      detail: structured.detail,
    };
  }
  const mentioned = assertionMentioned(assertion, reviewText);
  const snippet = snippetAroundAssertion(assertion, reviewText);

  if (!mentioned) {
    const status: ContractAssertionVerdictStatus = verdictApproved ? "pass" : "unknown";
    return {
      assertionId: assertion.id,
      assertion: assertion.assertion,
      status,
      evidenceRefs,
      detail: mentioned ? undefined : verdictApproved
        ? "Not cited explicitly; overall verdict approved."
        : "Not cited in review feedback.",
    };
  }

  if (FAIL_PATTERN.test(snippet)) {
    return {
      assertionId: assertion.id,
      assertion: assertion.assertion,
      status: "fail",
      evidenceRefs,
      detail: "Review text cites a failure signal for this assertion.",
    };
  }

  if (PASS_PATTERN.test(snippet)) {
    return {
      assertionId: assertion.id,
      assertion: assertion.assertion,
      status: "pass",
      evidenceRefs,
      detail: "Review text cites satisfaction for this assertion.",
    };
  }

  return {
    assertionId: assertion.id,
    assertion: assertion.assertion,
    status: verdictApproved ? "partial" : "fail",
    evidenceRefs,
    detail: verdictApproved
      ? "Mentioned without explicit pass/fail wording."
      : "Mentioned while overall verdict needs revision.",
  };
}

function countStatus(mappings: ContractAssertionMapping[], status: ContractAssertionVerdictStatus): number {
  return mappings.filter((row) => row.status === status).length;
}

export function mapVerdictToContractAssertions(input: {
  contract: CompletionContract;
  stepName: string;
  round: number;
  reviewText: string;
  verdictApproved: boolean;
}): ContractAssertionCoverage {
  const structured = parseStructuredAssertionVerdicts(
    input.contract.assertions,
    input.reviewText,
  );
  const mappings = input.contract.assertions.map((assertion) =>
    mapAssertionStatus(
      assertion,
      input.reviewText,
      input.verdictApproved,
      input.stepName,
      structured.get(assertion.id),
    ),
  );
  return {
    schemaVersion: 1,
    stepName: input.stepName,
    round: input.round,
    verdictApproved: input.verdictApproved,
    mappings,
    passCount: countStatus(mappings, "pass"),
    failCount: countStatus(mappings, "fail"),
    partialCount: countStatus(mappings, "partial"),
    unknownCount: countStatus(mappings, "unknown"),
  };
}

export interface ContractCoverageEvaluation {
  /** Approved overall verdict and every assertion pass. */
  complete: boolean;
  failing: string[];
  partial: string[];
  unknown: string[];
}

/** Structured completion check over a contract assertion coverage snapshot. */
export function evaluateContractCoverage(
  coverage: ContractAssertionCoverage | undefined,
): ContractCoverageEvaluation {
  if (!coverage) {
    return { complete: false, failing: [], partial: [], unknown: [] };
  }
  const failing = coverage.mappings
    .filter((row) => row.status === "fail")
    .map((row) => row.assertionId);
  const partial = coverage.mappings
    .filter((row) => row.status === "partial")
    .map((row) => row.assertionId);
  const unknown = coverage.mappings
    .filter((row) => row.status === "unknown" || row.status === "pending")
    .map((row) => row.assertionId);
  return {
    complete:
      coverage.verdictApproved &&
      failing.length === 0 &&
      partial.length === 0 &&
      unknown.length === 0,
    failing,
    partial,
    unknown,
  };
}

export function formatAssertionCoverageSummary(coverage: ContractAssertionCoverage): string {
  const failed = coverage.mappings.filter((row) => row.status === "fail" || row.status === "partial");
  if (!failed.length) {
    return `All ${coverage.passCount} mapped assertion(s) pass or are implicitly approved.`;
  }
  return failed
    .map((row) => `[${row.assertionId}] ${row.status}: ${row.detail ?? row.assertion}`)
    .join("\n");
}
