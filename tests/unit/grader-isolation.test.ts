import assert from "node:assert/strict";
import test from "node:test";
import { emptyCandidate } from "../../src/core/candidate.ts";
import {
  applyHarnessRoleIsolation,
  forbiddenPromptInputsForRole,
} from "../../src/orchestration/harness-role.ts";
import { buildStructuredPromptForStep } from "../../src/orchestration/step-strategy.ts";
import { buildReviewPrompt } from "../../src/pipeline/prompt.ts";

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    stepName: "review",
    reviewStepName: "review",
    spec: "spec text",
    round: 1,
    globalKnowledge: { generatorNote: "generator wrote this insight" },
    candidate: { ...emptyCandidate(), code: "export const x = 1;" },
    ...overrides,
  };
}

test("evaluator role forbids shared knowledge", () => {
  assert.ok(forbiddenPromptInputsForRole("evaluator").includes("knowledge"));
  const isolated = applyHarnessRoleIsolation(baseInput(), "evaluator");
  assert.ok(isolated.omittedInputs.includes("knowledge"));
  assert.deepEqual(isolated.input.globalKnowledge, {});
});

test("review prompt excludes generator-written shared knowledge", () => {
  const structured = buildStructuredPromptForStep(baseInput());
  const text = `${structured.system}\n${structured.staticContext}\n${structured.dynamicContext}`;
  assert.equal(text.includes("generator wrote this insight"), false);
  assert.equal(text.includes("Shared Knowledge"), false);
});

test("review prompt renders the rubric section when configured", () => {
  const structured = buildStructuredPromptForStep({
    ...baseInput(),
    rubric: "Must add a unit test.",
  });
  assert.match(structured.staticContext, /## Rubric/);
  assert.match(structured.staticContext, /Must add a unit test\./);
});

test("buildReviewPrompt renders the rubric; generator prompts do not", () => {
  const review = buildReviewPrompt({
    spec: "s",
    candidateContent: "x",
    candidateLabel: "Code",
    rubric: "Rubric line",
  });
  assert.match(review.staticContext, /## Rubric\nRubric line/);

  const generated = buildStructuredPromptForStep({
    ...baseInput({ stepName: "generate" }),
    rubric: "Must add a unit test.",
  });
  assert.equal(generated.staticContext.includes("## Rubric"), false);
});
