/**
 * CriteriaSnapshot — frozen acceptance criteria for a run (R1).
 *
 * `stableCriteria` is a whitelist (not an exclusion list) built from the initial contract
 * assertions, verifier config, resolved rubric text and the acceptance policy. Runtime-mutated
 * fields (negotiated assertions, timestamps, coverage, session ids) stay out of the hash.
 * See docs/design/tech-design-verifiable-orchestration.md §4.1.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { VerifierConfigEntry } from "../core/config.js";
import type { CompletionContract } from "../core/state.js";

export type AcceptancePolicy = "deterministic-first";

export interface CriteriaSnapshot {
  schemaVersion: 1;
  createdAt: string;
  contract: CompletionContract;
  verifiers: VerifierConfigEntry[];
  rubric?: string;
  acceptancePolicy: AcceptancePolicy;
  /** Runtime record only — never hashed (see §4.1). */
  negotiatedAssertions?: Array<{ id: string; text: string }>;
  hash: string;
}

export interface StableCriteria {
  version: "criteria/v1";
  acceptancePolicy: AcceptancePolicy;
  assertions: Array<{ id: string; text: string }>;
  rubric?: string;
  verifiers: Array<StableVerifierConfig>;
}

export interface StableVerifierConfig {
  id: string;
  type: VerifierConfigEntry["type"];
  required?: boolean;
  command?: string;
  timeoutMs?: number;
  step?: string;
  rubric?: string;
}

/** NFC + LF line endings; applied to every string in canonical JSON. */
export function normalizeText(text: string): string {
  return text.normalize("NFC").replace(/\r\n/g, "\n");
}

function sortedById<T extends { id: string }>(items: T[]): T[] {
  return [...items].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/**
 * `rubric: "@file:<path>"` loads the file's text (resolved relative to `baseDir` / cwd).
 * Falls back to the literal string when the file cannot be read.
 */
export function resolveRubricText(rubric: string | undefined, baseDir?: string): string | undefined {
  if (rubric === undefined) return undefined;
  const trimmed = rubric.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("@file:")) {
    const pathPart = trimmed.slice("@file:".length).trim();
    const abs = isAbsolute(pathPart) ? pathPart : resolve(baseDir ?? process.cwd(), pathPart);
    try {
      return normalizeText(readFileSync(abs, "utf8"));
    } catch {
      // CR: an unreadable @file rubric must not be hashed/graded as the literal path string.
      return undefined;
    }
  }
  return normalizeText(rubric);
}

/**
 * Canonical JSON: object keys sorted by UTF-16 code unit, `undefined` skipped, no whitespace,
 * strings NFC-normalized with LF newlines, NaN / Infinity rejected.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(normalizeText(value));
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`canonicalJson: non-finite number ${String(value)}`);
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  throw new Error(`canonicalJson: unsupported value of type ${typeof value}`);
}

export function buildStableCriteria(input: {
  contract: CompletionContract;
  verifiers: VerifierConfigEntry[];
  rubric?: string;
  baseDir?: string;
  /** When true, `rubric` is already resolved text (do not re-read `@file:`). */
  rubricResolved?: boolean;
}): StableCriteria {
  const { contract, verifiers } = input;
  const assertions = sortedById(
    contract.assertions
      .filter((row) => row.source !== "negotiated")
      .map((row) => ({ id: row.id, text: row.assertion.trim() })),
  );
  const stableVerifiers = sortedById(
    verifiers.map((entry) => ({
      id: entry.id,
      type: entry.type,
      required: entry.required,
      command: entry.command,
      timeoutMs: entry.timeoutMs,
      step: entry.step,
      rubric: entry.rubric,
    })),
  );
  const rubric = input.rubricResolved ? input.rubric : resolveRubricText(input.rubric, input.baseDir);
  return {
    version: "criteria/v1",
    acceptancePolicy: "deterministic-first",
    assertions,
    ...(rubric !== undefined ? { rubric } : {}),
    verifiers: stableVerifiers,
  };
}

export function hashStableCriteria(stable: StableCriteria): string {
  return createHash("sha256").update(Buffer.from(canonicalJson(stable), "utf8")).digest("hex");
}

export function buildCriteriaSnapshot(input: {
  contract: CompletionContract;
  verifiers: VerifierConfigEntry[];
  rubric?: string;
  baseDir?: string;
  createdAt?: string;
}): CriteriaSnapshot {
  const { contract, verifiers } = input;
  const rubric = resolveRubricText(input.rubric, input.baseDir);
  // Already-resolved text: never re-read a rubric whose content starts with "@file:".
  const stable = buildStableCriteria({ contract, verifiers, rubric, baseDir: input.baseDir, rubricResolved: true });
  const hash = hashStableCriteria(stable);
  const negotiatedAssertions = contract.assertions
    .filter((row) => row.source === "negotiated")
    .map((row) => ({ id: row.id, text: row.assertion }));

  return {
    schemaVersion: 1,
    createdAt: input.createdAt ?? new Date().toISOString(),
    contract,
    verifiers: verifiers.map((entry) => ({ ...entry })),
    ...(rubric !== undefined ? { rubric } : {}),
    acceptancePolicy: "deterministic-first",
    ...(negotiatedAssertions.length > 0 ? { negotiatedAssertions } : {}),
    hash,
  };
}
