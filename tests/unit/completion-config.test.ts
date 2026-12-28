import assert from "node:assert/strict";
import test from "node:test";
import { validateConfig } from "../../src/core/config-validate.ts";

function baseConfig(completion: unknown) {
  return {
    providers: { mock: { type: "mock" } },
    pipeline: { generate: ["mock"] },
    completion,
  };
}

test("completion config accepts valid verifier entries", () => {
  assert.doesNotThrow(() =>
    validateConfig(
      baseConfig({
        verifiers: [
          { id: "cmd", type: "command", command: "exit 0", required: true, timeoutMs: 5000 },
          { id: "syntax", type: "syntax" },
          { id: "review", type: "review-verdict" },
        ],
        rubric: "Check quality",
        rubricThreshold: 0.8,
        protectedPaths: ["pipeline.config.json"],
      }),
    ),
  );
});

test("completion config rejects command verifier without command", () => {
  assert.throws(
    () => validateConfig(baseConfig({ verifiers: [{ id: "cmd", type: "command" }] })),
    /command is required for type "command"/,
  );
});

test("completion config rejects duplicate ids and the reserved protected-paths id", () => {
  assert.throws(
    () =>
      validateConfig(
        baseConfig({
          verifiers: [
            { id: "dup", type: "syntax" },
            { id: "dup", type: "syntax" },
          ],
        }),
      ),
    /duplicated/,
  );
  assert.throws(
    () => validateConfig(baseConfig({ verifiers: [{ id: "protected-paths", type: "syntax" }] })),
    /reserved/,
  );
});

test("completion config rejects unknown verifier types and invalid timeoutMs", () => {
  assert.throws(
    () => validateConfig(baseConfig({ verifiers: [{ id: "x", type: "doctor" }] })),
    /type must be one of/,
  );
  assert.throws(
    () =>
      validateConfig(
        baseConfig({ verifiers: [{ id: "cmd", type: "command", command: "exit 0", timeoutMs: 700000 }] }),
      ),
    /timeoutMs/,
  );
});

test("completion config rejects required: true on llm verifier types", () => {
  assert.throws(
    () =>
      validateConfig(
        baseConfig({ verifiers: [{ id: "review", type: "review-verdict", required: true }] }),
      ),
    /llm verifier and cannot be hard/,
  );
  assert.throws(
    () => validateConfig(baseConfig({ verifiers: [{ id: "rubric", type: "rubric", required: true }] })),
    /llm verifier and cannot be hard/,
  );
});

test("completion config rejects out-of-range rubricThreshold and invalid protectedPaths", () => {
  assert.throws(() => validateConfig(baseConfig({ rubricThreshold: 1.5 })), /rubricThreshold/);
  assert.throws(() => validateConfig(baseConfig({ protectedPaths: "x" })), /protectedPaths/);
});
