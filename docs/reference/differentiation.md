# Why runoff?

> **One line:** runoff is a **verifiable multi-agent orchestration substrate** —
> execution isolation → contract constraints → deterministic verification →
> structured evidence → recoverable, auditable run state.
> Not a chat-loop framework, not a context search product.

Positioning and boundaries: [`positioning.md`](positioning.md).

## Who this is for

Teams that already use **Claude Code, Codex CLI, Gemini CLI, OpenCode**, or any
MCP-capable host, and need:

- A **declarative DAG** (triage → implement → verify → review) instead of a single agent turn
- **Contracts**: context contract (what a step may see) + completion contract (what counts as done)
- **Deterministic verification & evidence** — Observation (`loopAction`, coverage gaps, claims,
  evidenceRefs), structured assertion coverage, artifacts and traces
- **Recoverable, auditable run state** — checkpoint, RunStore, EventLog, replay, status machine
- **Loop control** — deterministic stop / escalate policy rather than silent retry burn
- **Real-repo** edits with worktree isolation and locks
- **Local** trace + experiment logs without an observability SaaS
- Optional host-side context gather (`runoff_query_context`, MFS) and optional memory planes

## What is different

### 1. Contracts → verification → evidence on the main path

- **Context contract** bounds what each step may see (`inputs` / `forbidden` / `requiredEvidence`
  + harness-role isolation: planner / generator / evaluator).
- **Completion contract** defines what counts as done; review steps can emit structured
  markers (`CONTRACT_PASS` / `CONTRACT_FAIL` / `CONTRACT_PARTIAL`) and
  `evaluateContractCoverage` produces deterministic assertion coverage.
- **Observation** (`PipelineResult.observation` / `StepResult.observation`) is schema-versioned
  work memory: status, `loopAction`, coverage gaps, claims with `trust` and `evidenceRefs`,
  artifact/trace/checkpoint refs. Full audit material stays in `artifacts` / `traces`.

**Evidence:** `src/orchestration/contract-verdict-mapping.ts`,
`src/orchestration/observation.ts`, [observability.md](../features/observability.md).

### 2. Recoverable, auditable run state

- Single-writer `PipelineRunStateStore`; step-level checkpoints (`onStepOutcome`).
- Checkpoint schema v4 + `assertResumeCompatible`; resume reuse planner
  (skip / rerun / downstream).
- Durable control plane (`runtime.controlPlane: "file"`): RunStore, EventLog
  (entry `schemaVersion`, monotonic `seq`), replay reconstruction
  (`steps`, `tasks`, `loopControls`) and `diffReplayedStepState`.
- Status transitions validated (`assertPipelineTransition`); a stale RunStore
  projection realigns from the authoritative checkpoint on resume.

**Evidence:** `src/orchestration/run-state-store.ts`, `src/core/state.ts`,
`src/orchestration/replay.ts`, [orchestration-wiring.md](../architecture/orchestration-wiring.md).

### 3. Loop control + governance

- `evaluateLoopControl` is shared by `PipelineObservation.loopAction` and the runner
  round boundary: `human-gate`, `terminal-status`, `approved`, `no-progress`
  (state fingerprint unchanged since the previous round), `default-continue`.
  `stop_loop` ends early as `max_rounds` (resumable); `escalate_human` ends as
  `awaiting_approval`. Decisions emit `loop_control` events.
- Governance order is fixed: Policy → Guardrails → Approval before/after each step;
  plan approval gate (`awaiting_plan_approval`).

**Evidence:** `src/orchestration/loop-control.ts`,
`src/orchestration/execution-governance.ts`.

### 4. Config-first pipeline (SoT = JSON)

- **`pipeline.config.json`** defines steps, deps, providers, routing, retry,
  orchestration, governance — no Python graph boilerplate required.
- Runtime compiles it to `AgentGraph` (`compileAgentGraphFromPipeline`) for waves.
- `config.agents.<step>.capabilities` drive step classification/routing;
  `agents.<step>.fallback` drives `RecoveryAction.fallback` on failure.

**Evidence:** `src/orchestration/agent-graph.ts`, `src/orchestration/capability-routing.ts`.

### 5. Host-agnostic: MCP orchestrates, CLI agents execute

```
  Cursor / Claude Desktop / Claude Code / …  (MCP host)
                    │
                    ▼
            runoff (DAG, contracts, governance, trace)
                    │
                    ▼
     Codex / Gemini / OpenCode / custom CLI  (cli provider → task_runner.py)
                    │
                    ▼
              git worktree in target repo
```

Swapping the coding agent = change **`providers`** in config. The pipeline layer stays.

### 6. Local observability (no observability SaaS required)

- `PipelineHooks` → traces + `experiments.jsonl` (`experimentId` = `hashPrompt(prompt)`).
- MCP: `runoff_query_traces`, `runoff_query_experiments`, `runoff_query_runs`.
- Optional OTLP (`runtime.otelExport`) — off by default; EventLog entries carry span ids.

**Evidence:** [observability.md](../features/observability.md), `src/pipeline/pipeline-hooks.ts`.

### 7. Event-driven dispatch (opt-in primitive)

- `orchestration.dispatch: "event-driven"` routes ready steps over the `MessageBus`:
  `task_delegation` → worker subscription → `result_report`.
- Deterministic `taskId = runId:round:step` (correlation id), at-most-once execution
  with cached outcomes, run-scoped subscriptions, `task_dispatched` / `task_completed`
  audit events. Default `direct` path unchanged.

**Evidence:** `src/orchestration/event-driven-dispatch.ts`.

---

## Comparison at a glance

### General orchestration frameworks

| Capability | runoff | LangGraph | CrewAI | AutoGen | OpenHands |
|------------|:------:|:---------:|:------:|:-------:|:---------:|
| Declarative config DAG (JSON) | ✅ | code-first | Crew/Task | code-first | UI + agent |
| Contracts + assertion coverage | ✅ | — | — | — | — |
| Observation-shaped result (`loopAction`, evidenceRefs) | ✅ | DIY | DIY | DIY | partial |
| Recoverable state (checkpoint / RunStore / EventLog / replay) | ✅ | checkpointer | partial | partial | partial |
| Deterministic loop control | ✅ | — | — | — | — |
| Git worktree + lock contract | ✅ | — | — | — | partial |
| MCP tool surface for IDE hosts | ✅ | optional | recent | — | different |
| Local trace + experiment eval | ✅ | +LangSmith | DIY | DIY | partial |
| Conversational multi-agent chat | — | graph | ✅ core | ✅ core | ✅ |

### How they differ

- **LangGraph** — stateful graphs, checkpointing, `interrupt()`, large ecosystem.
  Strong for arbitrary Python state machines; runoff is config-declarative and
  MCP-first, with repo-native execution isolation and evidence contracts.
- **CrewAI** — role/goal/task mental model, fast multi-agent prototypes.
  Not centered on git-isolated code execution, contracts, or verification evidence.
- **AutoGen** — group chat, human-in-the-loop patterns. Research-style dialogue;
  no declarative code pipeline, no durable run control plane.
- **OpenHands** — autonomous software-engineering agent with repo interaction.
  Single autonomous UX; runoff is a composable pipeline you configure.

### Coding-agent orchestrators

Tools like Vibe Kanban, projd, and Cadence also run agents in parallel git
worktrees with dashboards/guardrails — those are **table stakes**.
runoff's difference is the verifiable substrate: contracts, deterministic
verification, structured evidence, and recoverable state that a host or an
evolution loop (`agent-evolution`) can audit and consume.

---

## What we are not

- Not a hosted multi-tenant SaaS
- Not a LangSmith / Langfuse replacement UI
- Not a visual graph editor (config remains the SoT)
- Not Docker-first (bring Node 20+, Python 3, Git)
- Not a chat framework or context search engine

---

## Related docs

- [`positioning.md`](positioning.md) — adopted positioning (2026-12-28)
- [`orchestration-wiring.md`](../architecture/orchestration-wiring.md) — wired vs reserved modules
- [`observability.md`](../features/observability.md) — Observation layer, `loopAction`, events
- [`coding-agent-backends.md`](../guides/coding-agent-backends.md) — Codex, Gemini, Claude Code, OpenCode
- [`industry-benchmark.md`](industry-benchmark.md) — pinned SHA tactical refs
- [`OPEN_SOURCE.md`](OPEN_SOURCE.md) — release checklist
- [`history/`](../history/) — archived race-era docs
