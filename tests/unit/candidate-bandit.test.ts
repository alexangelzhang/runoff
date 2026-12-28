import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateConfig } from "../../src/core/config-validate.ts";
import { resolveCandidateSelection, type PipelineConfig } from "../../src/core/config.ts";
import { loadPickHistory, providerWinStats, type PickHistoryEntry } from "../../src/runtime/pick-history.ts";
import { sampleBanditWinner, sampleGamma } from "../../src/verification/candidate-selection.ts";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(winnerProvider: string, providers: string[]): PickHistoryEntry {
  return {
    ts: "2026-01-01T00:00:00.000Z",
    traceId: `t-${Math.random()}`,
    winnerIndex: providers.indexOf(winnerProvider),
    winnerProvider,
    providers,
  };
}

test("providerWinStats aggregates wins/races/winRate", () => {
  const picks = [pick("a", ["a", "b"]), pick("a", ["a", "b"]), pick("b", ["a", "b"])];
  const stats = providerWinStats(picks);
  assert.deepEqual(stats.a, { wins: 2, races: 3, winRate: 0.67 });
  assert.deepEqual(stats.b, { wins: 1, races: 3, winRate: 0.33 });
});

test("loadPickHistory tolerates missing file and bad lines, and reads written entries", () => {
  const prev = process.env.RUNOFF_HOME;
  const home = mkdtempSync(join(tmpdir(), "runoff-picks-"));
  process.env.RUNOFF_HOME = home;
  try {
    assert.deepEqual(loadPickHistory(), []);

    mkdirSync(join(home, "picks"), { recursive: true });
    writeFileSync(
      join(home, "picks", "picks.jsonl"),
      [
        JSON.stringify({ ts: "t", traceId: "tr", winnerIndex: 0, winnerProvider: "a", providers: ["a", "b"] }),
        "not-json",
        JSON.stringify({ ts: "t", traceId: "tr", winnerIndex: 0, winnerProvider: "a" }),
      ].join("\n"),
    );
    const picks = loadPickHistory();
    assert.equal(picks.length, 1);
    assert.equal(picks[0]?.winnerProvider, "a");
  } finally {
    if (prev === undefined) delete process.env.RUNOFF_HOME;
    else process.env.RUNOFF_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test("sampleGamma stays finite and positive", () => {
  const rng = mulberry32(7);
  for (let i = 0; i < 50; i++) {
    const value = sampleGamma(2, rng);
    assert.ok(Number.isFinite(value) && value >= 0);
  }
  assert.ok(Number.isFinite(sampleGamma(1, rng)));
});

test("sampleBanditWinner handles empty/single candidate lists", () => {
  assert.equal(sampleBanditWinner([], []), -1);
  assert.equal(sampleBanditWinner(["only"], []), 0);
});

test("sampleBanditWinner favours the provider with a stronger win history", () => {
  const picks: PickHistoryEntry[] = [];
  for (let i = 0; i < 10; i++) picks.push(pick("strong", ["strong", "weak"]));
  const rng = mulberry32(2026);
  let strongWins = 0;
  for (let i = 0; i < 2000; i++) {
    if (sampleBanditWinner(["strong", "weak"], picks, rng) === 0) strongWins += 1;
  }
  assert.ok(strongWins / 2000 > 0.6, `expected > 60% strong wins, got ${strongWins}/2000`);
});

test("sampleBanditWinner explores both candidates without history and tolerates odd picks", () => {
  const rng = mulberry32(42);
  let first = 0;
  for (let i = 0; i < 200; i++) {
    if (sampleBanditWinner(["x", "y"], [], rng) === 0) first += 1;
  }
  assert.ok(first > 30 && first < 170, `expected both explored, got ${first}/200`);

  const oddPicks: PickHistoryEntry[] = [
    { ts: "t", traceId: "x", winnerIndex: 0, winnerProvider: "ghost", providers: ["a"] },
  ];
  const idx = sampleBanditWinner(["a", "b"], oddPicks, mulberry32(1));
  assert.ok(idx === 0 || idx === 1);
});

test("runtime.candidateSelection validates and resolves (default human)", () => {
  const base = {
    providers: { mock: { type: "mock" } },
    pipeline: { generate: ["mock"] },
  };
  assert.doesNotThrow(() => validateConfig({ ...base, runtime: { candidateSelection: "bandit" } }));
  assert.doesNotThrow(() => validateConfig({ ...base, runtime: { candidateSelection: "human" } }));
  assert.throws(
    () => validateConfig({ ...base, runtime: { candidateSelection: "auto" } }),
    /candidateSelection/,
  );

  const withBandit = { ...base, runtime: { candidateSelection: "bandit" } } as unknown as PipelineConfig;
  assert.equal(resolveCandidateSelection(withBandit), "bandit");
  assert.equal(resolveCandidateSelection(base as unknown as PipelineConfig), "human");
});
