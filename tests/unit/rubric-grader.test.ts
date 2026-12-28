import assert from "node:assert/strict";
import test from "node:test";
import type { PipelineConfig } from "../../src/core/config.ts";
import type { RubricScore } from "../../src/orchestration/rubric-judge.ts";
import {
  DEFAULT_RUBRIC_THRESHOLD,
  createRubricVerifier,
  evaluateRubricScore,
  parseRubricScoreJson,
} from "../../src/verification/rubric-grader.ts";

function scoreOf(items: Array<{ weight: 1 | 2 | 3; pass: boolean }>): RubricScore {
  const totalWeight = items.reduce((sum, item) => sum + item.weight, 0);
  const passedWeight = items.reduce((sum, item) => sum + (item.pass ? item.weight : 0), 0);
  return {
    score: totalWeight > 0 ? passedWeight / totalWeight : 0,
    items: items.map((item, index) => ({
      criterion: `criterion-${index}`,
      axis: "spec_alignment" as const,
      weight: item.weight,
      pass: item.pass,
      reasoning: "reason",
    })),
  };
}

test("must-have items decide the rubric verdict", () => {
  const allPass = evaluateRubricScore(scoreOf([{ weight: 3, pass: true }, { weight: 1, pass: false }]));
  assert.equal(allPass.verdict, "pass");
  assert.match(allPass.detail, /must-have satisfied/);

  const oneFail = evaluateRubricScore(scoreOf([{ weight: 3, pass: false }, { weight: 3, pass: true }]));
  assert.equal(oneFail.verdict, "fail");
  assert.match(oneFail.detail, /must-have failed/);
});

test("weighted threshold applies when there is no must-have item", () => {
  assert.equal(DEFAULT_RUBRIC_THRESHOLD, 0.8);
  const low = evaluateRubricScore(
    scoreOf([
      { weight: 1, pass: true },
      { weight: 1, pass: true },
      { weight: 1, pass: true },
      { weight: 1, pass: false },
    ]),
  );
  assert.equal(low.verdict, "fail");
  assert.match(low.detail, /score 0\.75 < threshold 0\.8/);

  const high = evaluateRubricScore(
    scoreOf([
      { weight: 1, pass: true },
      { weight: 1, pass: true },
      { weight: 1, pass: true },
      { weight: 1, pass: true },
      { weight: 1, pass: true },
      { weight: 1, pass: true },
      { weight: 1, pass: true },
      { weight: 1, pass: true },
      { weight: 1, pass: true },
      { weight: 1, pass: false },
    ]),
  );
  assert.equal(high.verdict, "pass");

  // detail carries per-item weight / pass / reasoning for audit.
  assert.match(high.detail, /\[weight=1\] pass criterion-0/);
  assert.match(high.detail, /reason/);
});

test("parseRubricScoreJson parses judge JSON and rejects garbage", () => {
  const good = parseRubricScoreJson(
    'prefix {"scores":[{"criterion":"tests added","axis":"spec_alignment","weight":3,"pass":true,"reasoning":"yes"}]} suffix',
  );
  assert.equal(good?.items.length, 1);
  assert.equal(good?.items[0]?.weight, 3);
  assert.equal(good?.score, 1);
  assert.equal(parseRubricScoreJson("VERDICT: APPROVED"), null);
  assert.equal(parseRubricScoreJson('{"scores": []}'), null);
});

test("rubric verifier skips when no rubric is configured", async () => {
  const verifier = createRubricVerifier({ id: "rubric" });
  const result = await verifier.run({ runId: "r", change: { diff: "diff --git a/x b/x\n+1" } });
  assert.equal(result.verdict, "skip");
  assert.match(result.checks[0]?.detail ?? "", /no rubric configured/);
});

test("rubric verifier reports inconclusive when judge output cannot be parsed", async () => {
  const config: PipelineConfig = {
    providers: { mock: { type: "mock" } },
    pipeline: { generate: ["mock"] },
    completion: { rubric: "Must add a unit test." },
  };
  const verifier = createRubricVerifier({ id: "rubric" });
  const result = await verifier.run({
    runId: "r",
    change: { diff: "diff --git a/x b/x\n+1", workDir: process.cwd() },
    config,
  });
  assert.equal(result.verdict, "inconclusive");
  assert.match(result.checks[0]?.detail ?? "", /unparseable/);
});
