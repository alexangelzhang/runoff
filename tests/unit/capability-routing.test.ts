import assert from "node:assert/strict";
import test from "node:test";
import { validateConfig, type PipelineConfig } from "../../src/core/config.ts";
import type { AgentGraph } from "../../src/orchestration/agent-graph.ts";
import {
  declaredCapabilities,
  isImplementCapableStep,
  isReviewCapableStep,
  resolveFallbackAgent,
} from "../../src/orchestration/capability-routing.ts";
import { agentId } from "../../src/orchestration/multi-agent-types.ts";
import {
  DAGOrchestrator,
  LLMOrchestrator,
  type OrchestrationContext,
} from "../../src/orchestration/orchestrator.ts";
import { AgentRegistry } from "../../src/orchestration/registry.ts";

function declaredConfig(): PipelineConfig {
  return {
    providers: { mock: { type: "mock" } },
    pipeline: { stepA: ["mock"], stepB: ["mock", "stepA"] },
    retry: { maxRounds: 2 },
    agents: {
      stepA: { role: "worker", provider: "mock", capabilities: ["implement"] },
      stepB: { role: "worker", provider: "mock", capabilities: ["review", "verify"] },
    },
    orchestration: { mode: "llm-driven" },
  };
}

function baseContext(overrides: Partial<OrchestrationContext> = {}): OrchestrationContext {
  return {
    runId: "run-cap",
    sessionId: "sess-cap",
    steps: ["stepA", "stepB"],
    assignments: new Map([
      ["stepA", agentId("stepA")],
      ["stepB", agentId("stepB")],
    ]),
    results: new Map(),
    round: 1,
    sharedKnowledge: {},
    ...overrides,
  };
}

test("declaredCapabilities returns declared list or undefined", () => {
  const cfg = declaredConfig();
  assert.deepEqual(declaredCapabilities(cfg, "stepA"), ["implement"]);
  assert.deepEqual(declaredCapabilities(cfg, "stepB"), ["review", "verify"]);
  assert.equal(declaredCapabilities(cfg, "missing"), undefined);
});

test("isReviewCapableStep: declaration wins over step-name heuristic", () => {
  const cfg = declaredConfig();
  // stepB has review capability even though its name matches no regex.
  assert.equal(isReviewCapableStep(cfg, "stepB", "review"), true);
  assert.equal(isReviewCapableStep(cfg, "stepA", "review"), false);
  // Explicit reviewStepName always wins.
  assert.equal(isReviewCapableStep(cfg, "stepA", "stepA"), true);
  // Without declarations the legacy regex heuristic still applies.
  const legacy: PipelineConfig = { providers: { mock: { type: "mock" } }, pipeline: { review: ["mock"] } };
  assert.equal(isReviewCapableStep(legacy, "review", "review"), true);
  assert.equal(isReviewCapableStep(legacy, "generate", "review"), false);
});

test("isImplementCapableStep uses declared capabilities", () => {
  const cfg = declaredConfig();
  assert.equal(isImplementCapableStep(cfg, "stepA", "review"), true);
  assert.equal(isImplementCapableStep(cfg, "stepB", "review"), false);
});

test("resolveFallbackAgent reads agents.<step>.fallback", () => {
  const cfg = declaredConfig();
  cfg.agents!.stepA!.fallback = "stepB";
  assert.equal(resolveFallbackAgent(cfg, "stepA"), agentId("stepB"));
  assert.equal(resolveFallbackAgent(cfg, "stepB"), undefined);
});

test("validateConfig accepts agent fallback and rejects invalid values", () => {
  const valid = declaredConfig();
  valid.agents!.stepA!.fallback = "stepB";
  assert.equal(validateConfig(valid), true);

  const badType = declaredConfig() as unknown as { agents: Record<string, Record<string, unknown>> };
  badType.agents.stepA!.fallback = 5;
  assert.throws(() => validateConfig(badType), /fallback must be a non-empty agent name string/);

  const selfRef = declaredConfig();
  selfRef.agents!.stepA!.fallback = "stepA";
  assert.throws(() => validateConfig(selfRef), /fallback cannot reference itself/);
});

test("AgentRegistry.fromPipelineSteps adopts declared role, capabilities and maxRounds", () => {
  const cfg = declaredConfig();
  cfg.agents!.stepA!.maxRounds = 4;
  const registry = AgentRegistry.fromPipelineSteps(cfg, "review");
  const stepA = registry.get(agentId("stepA"));
  const stepB = registry.get(agentId("stepB"));
  assert.deepEqual(stepA?.capabilities, ["implement"]);
  assert.equal(stepA?.role, "worker");
  assert.deepEqual(stepB?.capabilities, ["review", "verify"]);
  assert.equal(registry.findByCapability("implement").length, 1);
  assert.equal(registry.findByCapability("review").length, 1);
});

test("LLMOrchestrator classifies review step from declared capabilities", async () => {
  const orch = new LLMOrchestrator(declaredConfig(), 2);
  const ctx = baseContext({
    results: new Map([
      [
        "stepA",
        {
          agentId: agentId("stepA"),
          stepName: "stepA",
          durationMs: 1,
          response: { kind: "text", model: "mock", content: "done", code: "", explanation: "" },
        },
      ],
    ]),
  });
  const next = await orch.onStepComplete(ctx, {
    agentId: agentId("stepB"),
    stepName: "stepB",
    durationMs: 1,
    response: {
      kind: "text",
      model: "mock",
      content: "VERDICT: NEEDS_REVISION: fix stepA",
      code: "",
      explanation: "",
    },
  });
  // stepA is the implement-capable step per declared capabilities.
  assert.deepEqual(next, { type: "continue", nextSteps: ["stepA"] });
});

test("LLMOrchestrator revision plan reorders by declared capabilities", async () => {
  const cfg = declaredConfig();
  const orch = new LLMOrchestrator(cfg, 2);
  const graph: AgentGraph = {
    nodes: new Map(),
    waves: [["stepB"], ["stepA"]],
    source: "config",
  };
  const ctx = baseContext({
    round: 2,
    agentGraph: graph,
    sharedKnowledge: { stepB: "needs revision on edge cases" },
  });
  const plan = await orch.plan(ctx);
  assert.deepEqual(plan.steps, ["stepA", "stepB"]);
});

test("LLMOrchestrator returns fallback recovery when the step declares one", async () => {
  const cfg = declaredConfig();
  cfg.agents!.stepA!.fallback = "stepB";
  const orch = new LLMOrchestrator(cfg, 2);
  const result = await orch.onStepFailed(baseContext(), {
    stepName: "stepA",
    agentId: agentId("stepA"),
    error: new Error("timeout"),
    attempt: 1,
  });
  assert.deepEqual(result, {
    type: "fallback",
    stepName: "stepA",
    fallbackAgent: agentId("stepB"),
  });

  const lastAttempt = await orch.onStepFailed(baseContext(), {
    stepName: "stepA",
    agentId: agentId("stepA"),
    error: new Error("timeout"),
    attempt: 2,
  });
  assert.equal(lastAttempt.type, "abort");
});

test("DAGOrchestrator returns fallback recovery when config is supplied and step declares one", async () => {
  const cfg = declaredConfig();
  cfg.agents!.stepA!.fallback = "stepB";
  const orch = new DAGOrchestrator(cfg.pipeline, 2, cfg);
  const result = await orch.onStepFailed(baseContext(), {
    stepName: "stepA",
    agentId: agentId("stepA"),
    error: new Error("provider down"),
    attempt: 1,
  });
  assert.deepEqual(result, {
    type: "fallback",
    stepName: "stepA",
    fallbackAgent: agentId("stepB"),
  });
});

test("orchestrators keep retry semantics when no fallback is declared", async () => {
  const cfg = declaredConfig();
  const dag = new DAGOrchestrator(cfg.pipeline, 2, cfg);
  const dagResult = await dag.onStepFailed(baseContext(), {
    stepName: "stepA",
    agentId: agentId("stepA"),
    error: new Error("provider down"),
    attempt: 1,
  });
  assert.deepEqual(dagResult, { type: "retry", stepName: "stepA" });
});
