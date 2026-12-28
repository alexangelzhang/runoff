# runoff Roadmap

> Last updated: 2026-12-28 · Positioning: [docs/reference/positioning.md](docs/reference/positioning.md) ·
> Phase 0–8 detail: [docs/history/roadmap-delivered-phases.md](docs/history/roadmap-delivered-phases.md)

## Status at a glance

| Area                      | State                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Phase 0–8 + Backlog B2–B8 | **Delivered** (Gate 1/2/3 passed)                                                                            |
| CI                        | `npm run ci:gates` — ipc-sync + gate2 + gate3 + full test suite                                              |
| Tests                     | 1129 pass / 0 fail (`npm run ci:gates`, 2026-12-28)                                                          |
| Open engineering          | **[issues/OPEN-BACKLOG.md](issues/OPEN-BACKLOG.md)** — Codex vendor ENOENT on smoke runners (precheck in place) |
| Unscheduled product/tech  | **Future** table below (not committed dates)                                                                |

**Docs hub:** [docs/README.md](docs/README.md) · **Repo root files:** [docs/repo-root.md](docs/repo-root.md)

---

## Vision (short)

**North Star:** runoff = **可验证的多 agent 编排基础设施** (verifiable multi-agent
orchestration substrate):

> execution isolation → contract constraints → deterministic verification →
> structured evidence → recoverable, auditable run state.

**Positioning (2026-12):** runoff = execution + evidence substrate; **host** =
loop scheduler; **agent-evolution** = improvement loop (`propose → evaluate →
accept`, datasets, held-in/held-out, promotion bundles); optional MFS/Mem0/Zep =
context or memory planes — see [positioning.md](docs/reference/positioning.md),
[harness-vs-loop.md](docs/guides/harness-vs-loop.md),
[memory-layers.md](docs/architecture/memory-layers.md).
`pipeline.config.json` remains the declaration SoT; physical worktree/IPC stays
in Python.

**Current runtime (verified):**

```
pipeline.config.json → compileAgentGraphFromPipeline → runPipelineExecution
  → AgentRegistry → runPipelineDAGLoop → AgentStepRunner → PipelineStepAgent
  → executePipelineStep → Provider → task_runner.py → workspace_manager.py
```

Anchors: `agent-graph.ts` → `pipeline-execution.ts` → `pipeline-runner.ts` →
`step-runner.ts` → `step-execution.ts`. Wired vs reserved modules:
[orchestration-wiring.md](docs/architecture/orchestration-wiring.md).

---

## Delivered (no open phase backlog)

All Phase 0–8 checklist items and B2–B8 are **DONE**. Per-phase notes, dependency
graph, quality gates, and industry benchmark tables:
**[docs/history/roadmap-delivered-phases.md](docs/history/roadmap-delivered-phases.md)**.

### Orchestration hardening (2026-12)

- **Run state** — `PipelineRunStateStore` single write path; step-level checkpoint
  (`onStepOutcome`); enforced pipeline status transitions; checkpoint→RunStore
  realign on resume.
- **Loop control** — generic `evaluateLoopControl` policy shared by
  `observation.loopAction` and the runner round boundary (`human-gate`,
  `terminal-status`, `approved`, `no-progress`); `loop_control` events.
- **Event model** — EventLog entry `schemaVersion`; `step_finished` outcome fields;
  `task_dispatched` / `task_completed` / `loop_control`; replay reconstruction
  (`tasks`, `loopControls`, `diffReplayedStepState`).
- **Event-driven dispatch** (opt-in, `orchestration.dispatch: "event-driven"`) —
  run-scoped `EventDrivenStepDispatcher`, deterministic `taskId = runId:round:step`
  idempotency, persisted subscriptions, audit events.
- **Capability routing** — `config.agents.capabilities` drive registry/orchestrator;
  `agents.<step>.fallback` drives `RecoveryAction.fallback`.
- **Structured contract verdict** — `CONTRACT_PASS` / `CONTRACT_FAIL` /
  `CONTRACT_PARTIAL` markers + `evaluateContractCoverage`.

---

## Shipped extensions (pointers)

| Capability                  | Doc                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Orchestration wiring        | [docs/architecture/orchestration-wiring.md](docs/architecture/orchestration-wiring.md) — wired vs reserved modules, loop control, event-driven dispatch, run state store |
| Harness control plane       | `runoff_query_runs` · `src/orchestration/run-query.ts` · durable RunStore/EventLog status, pending approvals, resume hints, event cursors                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Harness evolution substrate | **Extracted to the standalone `agent-evolution` project** (host-agnostic `propose → evaluate → accept` loop: trigger scans, failure signature mining, taskset/verifier registry, trajectory/replay, training export, paddock/sandbox/rollout/reward/rule/feedback/GC/autonomy/context-topology, dataset splits, orchestrated runs, role policy, isolated proposer, observed variant diff, leakage audit, held-in/out gate, skill patch gate, rank/frontier, acceptance guard, promotion bundle). No longer part of runoff. |
| Local observability         | [docs/features/observability.md](docs/features/observability.md) · `src/observability/trace.ts` · `StepResult.observation` / `PipelineResult.observation` work-memory layer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Memory / Dream / Dreamify   | [docs/features/memory-production.md](docs/features/memory-production.md), [dream.md](docs/features/dream.md), [dreamify.md](docs/features/dreamify.md) · hot-path formation queue + B6 forget: **shipped**; graph query/export: **Future** in [ROADMAP.md](../ROADMAP.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Reflect re-plan (MVP)       | [docs/features/deerflow-reflect.md](docs/features/deerflow-reflect.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Open source pack            | [docs/reference/OPEN_SOURCE.md](docs/reference/OPEN_SOURCE.md), [differentiation.md](docs/reference/differentiation.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| A2A federation (MVP)        | [docs/features/a2a-federation.md](docs/features/a2a-federation.md) · `src/experimental/a2a/` (optional/experimental — not the main line)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Hooks runtime               | [docs/architecture/pipeline-hooks-runtime.md](docs/architecture/pipeline-hooks-runtime.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

### Capability maturity

| Layer                 | Status                            | Boundary                                                                                                                                                         |
| --------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core runtime          | Production-ready local path       | `npm run ci:gates` covers IPC sync, typecheck, gate2/gate3, example doctor, and full tests.                                                                      |
| Contracts & evidence  | Shipped                           | context/completion contracts, structured verdict markers, assertion coverage, Observation layer (`loopAction`, coverage gaps, claims, evidenceRefs).             |
| Loop control          | Shipped                           | `evaluateLoopControl` (`human-gate`/`terminal-status`/`approved`/`no-progress`) shared by observation and runner.                                                |
| Event-driven dispatch | Shipped (opt-in)                  | `orchestration.dispatch: "event-driven"` — deterministic `taskId`, idempotency, audit events; default `direct` path unchanged.                                   |
| Verifier abstraction  | **Open gap**                      | first-class `Verifier` interface, `EvidenceBundle` schema, replay-driven re-evaluate — see [reposition proposal](docs/design/reposition-verifiable-orchestration.md) §4. |
| Harness control plane | Implemented local audit artifacts | Artifact creation, reports, gates, decisions, rollback records, promotion bundles, artifact indexes, and doctor reports live in the standalone `agent-evolution` project (formerly `~/.runoff/harness-evolution/`). |
| Adapter contracts     | Contract-ready                    | Paddock, sandbox, rollout, training export, and connector objects are stable contracts; remote lifecycle and blackbox execution remain behind explicit adapters. |
| Optional systems      | Opt-in                            | A2A, external memory, Dream/Dreamify, OTel collector, and real-provider smoke are not required for the core path.                                                |

---

## Future (unscheduled)

Not a commitment backlog — single issues or ROADMAP rows when scoped.

| Theme                            | Notes                                                                                                                                                | Doc / code                                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **Verifier + EvidenceBundle**    | First-class Verifier interface (syntax / command / contract assertion / review verdict), schema-versioned evidence bundle, replay-driven re-evaluate   | [reposition proposal](docs/design/reposition-verifiable-orchestration.md) §4                   |
| **Codex smoke env**              | `codex` binary missing on some runners; precheck fails fast                                                                                          | [issues/OPEN-BACKLOG.md](issues/OPEN-BACKLOG.md)                                               |
| **Pipeline hooks deepen**        | Durable CP + listener ergonomics                                                                                                                     | [pipeline-hooks-runtime.md](docs/architecture/pipeline-hooks-runtime.md)                       |
| **A2A federation HA**            | Optional/experimental: multi-node directory, auth federation, CRDT-style conflict                                                                    | [a2a-federation.md](docs/features/a2a-federation.md)                                           |
| **AgentGraph viz**               | JSON / Mermaid / HTML export polish                                                                                                                  | `agent-graph-viz.ts`                                                                           |
| **Memory graph route**           | `entity_relation` 现为扁平 upsert（`trace-entities.ts`），无多跳查询；待做轻量邻域索引 / provider×file 聚合查询层，可选 MCP `llm_query_entity_graph` | [memory-dream-roadmap.md](docs/features/memory-dream-roadmap.md) §2 边界 · `trace-entities.ts` |
| **Memory graph export (M4)**     | 可选单向文件导出（如 `lessons.jsonl` / triples NDJSON）供外部 KG（Cognee/vault）人工 ingest — **非实时双写、非 API 耦合**                            | [memory-dream-roadmap.md](docs/features/memory-dream-roadmap.md) §2                            |
| **Industry pins**                | `npm run check-benchmark-pins`; refresh quarterly                                                                                                    | [benchmark-pins.json](docs/reference/benchmark-pins.json)                                      |

---

## Industry alignment

Strategic + tactical comparison (pinned SHAs): **[docs/reference/industry-benchmark.md](docs/reference/industry-benchmark.md)**.

Refresh pins: `./scripts/shell/refresh-benchmark-pins.sh` · CI warn: `npm run check-benchmark-pins`.

Capability matrix and external references: see [delivered-phases § Industry Benchmarks](docs/history/roadmap-delivered-phases.md#industry-benchmarks).

---

## For contributors

- Layer rules: [docs/architecture/execution-layers.md](docs/architecture/execution-layers.md)
- Layout: [docs/architecture/structure.md](docs/architecture/structure.md)
- Tests: [docs/guides/testing.md](docs/guides/testing.md)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)
