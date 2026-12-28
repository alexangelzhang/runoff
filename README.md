# runoff

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/alexangelzhang/runoff/actions/workflows/ci-gates.yml/badge.svg)](https://github.com/alexangelzhang/runoff/actions/workflows/ci-gates.yml)

> **Verifiable multi-agent orchestration substrate.**
> execution isolation → contract constraints → deterministic verification → structured evidence → recoverable, auditable run state.

runoff orchestrates multi-step LLM/agent workflows over a user repository. It runs
as an **MCP server** (Cursor, Claude Desktop, Claude Code) or a standalone **CLI**,
and keeps everything local (`~/.runoff/`): no SaaS, no telemetry.

```
pipeline.config.json  →  AgentGraph  →  runPipelineExecution  →  runPipelineDAGLoop
  →  AgentStepRunner  →  PipelineStepAgent  →  executePipelineStep
  →  provider (Claude Code / Codex / Gemini / OpenCode / OpenAI / mock)
  →  Python task_runner.py + workspace_manager.py (worktree · lock · patch)
```

Positioning and boundaries: **[docs/reference/positioning.md](docs/reference/positioning.md)** ·
reposition proposal: [docs/design/reposition-verifiable-orchestration.md](docs/design/reposition-verifiable-orchestration.md).

## What runoff is

- **Config-driven DAG** — `pipeline.config.json` is the declaration SoT: steps,
  providers, dependencies, routing, retry, orchestration, governance.
- **Contracts** — context contract (what a step may see) + completion contract
  (what counts as done), with structured verdict markers
  (`CONTRACT_PASS` / `CONTRACT_FAIL` / `CONTRACT_PARTIAL`) and deterministic
  `evaluateContractCoverage`.
- **Observation layer** — `PipelineResult.observation` / `StepResult.observation`
  carry `status`, `loopAction`, `coverageGaps`, `claims`, `evidenceRefs` and
  trace/checkpoint refs for the next host/model turn.
- **Loop control** — a deterministic policy engine
  ([`loop-control.ts`](src/orchestration/loop-control.ts):
  `human-gate` / `terminal-status` / `approved` / `no-progress`) shared by
  `observation.loopAction` and the runner round boundary; a stuck loop stops
  instead of burning further rounds.
- **Recoverable run state** — single-writer `PipelineRunStateStore`, step-level
  checkpoints (`onStepOutcome`), schema-versioned `RunStore` / `EventLog`
  (`controlPlane: "file"`), replay reconstruction, status transition validation.
- **Capability routing** — `agents.<step>.capabilities` drive step classification
  and routing; `agents.<step>.fallback` drives recovery on failure.
- **Governance** — Policy → Guardrails → Approval before/after each step; plan
  approval gate; durable approval resume.
- **Event-driven dispatch (opt-in)** — `orchestration.dispatch: "event-driven"`
  dispatches ready steps over the `MessageBus` (`task_delegation` → worker
  subscription → `result_report`) with deterministic `taskId`
  (`runId:round:step`) idempotency and `task_dispatched` / `task_completed`
  audit events; default `direct` path is unchanged.
- **Execution isolation** — git worktree per run (or candidate) with
  cross-process locks; physical git ops live in Python
  (`scripts/python/workspace_manager.py`).
- **Local observability** — traces, experiment logs, prompt versions, OTel export
  (opt-in), `runoff_query_traces` / `runoff_query_runs`.
- **Memory / Dream / Dreamify** — optional persistent memory + offline evolution.

> The **improvement loop** (`propose → evaluate → accept`: datasets, verifiers,
> trajectory/replay, promotion bundles) lives in the standalone
> [`agent-evolution`](https://github.com/alexangelzhang/agent-evolution) project;
> runoff is its execution and evidence substrate.

## Install

```bash
npx runoff init --work-dir /path/to/your/repo
```

Or clone to develop / self-host:

```bash
git clone https://github.com/alexangelzhang/runoff.git && cd runoff
npm install
npm run demo          # zero API keys — mock run with trace + experiment
```

## Run on your repo

```bash
# 1. Generate pipeline.config.json for your repo
npx runoff init --work-dir /path/to/repo --profile feature

# 2. Verify config + backend connectivity
npx runoff doctor --config /path/to/repo/pipeline.config.json

# 3. Run a task
npx runoff run \
  --prompt "Add hello() with unit tests" \
  --work-dir /path/to/repo \
  --config /path/to/repo/pipeline.config.json
```

Edit config in a browser (providers, DAG, retry — saves via local HTTP):

```bash
npx runoff config edit --config /path/to/pipeline.config.json
```

Example configs: [`examples/configs/`](examples/configs/) — `feature`, `bugfix`,
`refactor`, `cli`, `pr-babysitter`, `daily-triage`, `ci-sweeper`.

Loop profiles (`npx runoff init --profile pr-babysitter`) scaffold `AGENTS.md`,
`STATE.md`, and readiness checks — see
[**host-loop-cookbook.md**](docs/guides/host-loop-cookbook.md).

Observation response shape: [`examples/observation-result.json`](examples/observation-result.json)

Real CLI backends: [`docs/guides/coding-agent-backends.md`](docs/guides/coding-agent-backends.md) —
Codex, Gemini, Claude Code, OpenCode.

## MCP server

```json
{
  "mcpServers": {
    "runoff": {
      "command": "npx",
      "args": ["runoff", "mcp"],
      "cwd": "/absolute/path/to/your/project"
    }
  }
}
```

Auto-configure for Cursor / Claude Desktop / Claude Code:

```bash
npm run setup:mcp
```

| Tool | Purpose |
| ---- | ------- |
| `runoff_run_pipeline` | Full DAG: plan → steps → loop control → checkpoints → observation |
| `runoff_run_step` | Single step execution |
| `runoff_show_config` | Config, providers, routing, cache, memory summary |
| `runoff_show_agent_graph` | AgentGraph export / patch / editor / canvas |
| `runoff_query_runs` | Control plane: run status, pending approvals, resume hints, event cursor |
| `runoff_query_traces` / `runoff_score_trace` / `runoff_query_experiments` | Local observability + eval |
| `runoff_query_context` | Optional MFS bridge: bounded search/cat + `contextRefs` |
| `runoff_memory_status` / `runoff_query_memory` / `runoff_dream_run` / `runoff_dreamify_tune` / `runoff_dream_export` | Memory / Dream / Dreamify |
| `runoff_candidate_select` / `runoff_candidate_abort` / `runoff_candidate_judge` / `runoff_query_candidates` | Candidate-parallel primitive finalization (deprecated aliases: `runoff_race_apply` / `runoff_race_abort` / `runoff_race_judge` / `runoff_query_picks` — see `docs/migration/candidate-tools.md`) |

### State of the build (2026-12)

| Layer | Status |
| ----- | ------ |
| Core runtime | Production-ready local path — `npm run ci:gates` covers IPC sync, typecheck, gate2/gate3, example doctor and the full test suite (~1000 tests). |
| Observation + contracts | Shipped — `loopAction`, coverage gaps, contract assertion coverage, structured verdict markers. |
| Loop control | Shipped — deterministic policy engine shared by observation and runner. |
| Event-driven dispatch | Shipped (opt-in via `orchestration.dispatch: "event-driven"`). |
| Memory / Dream / Dreamify | Shipped, optional. |
| A2A federation / external memory / real-provider smoke | Opt-in, experimental. |
| Harness evolution | Extracted to [`agent-evolution`](https://github.com/alexangelzhang/agent-evolution). |

## Why runoff?

runoff is a **repo-native, verifiable execution harness** — not a chat-loop
framework, not a context search engine, not a hosted control plane. What is
distinctive here:

- **Contracts → verification → evidence** on the main path: context/completion
  contracts, structured assertion coverage, deterministic guards, observation.
- **Recoverable, auditable state**: checkpoint v4, RunStore, schema-versioned
  EventLog, replay reconstruction, single-writer state store, status machine.
- **Reconcile-style loop control**: deterministic stop/escalate policy, no
  silent retry burn.
- **Host-agnostic MCP + real coding-agent CLIs**: swap the agent by config, keep
  the pipeline layer.

Full comparison: [`docs/reference/differentiation.md`](docs/reference/differentiation.md).

## Prerequisites

**Node 20+**, **Python 3**, **Git**

```bash
bash scripts/shell/check-prereqs.sh
```

## Development & CI

| Command | Purpose |
| ------- | ------- |
| `npm test` | Full suite (~1000 tests) |
| `npm run ci:gates` | IPC sync + gate e2e + unit tests |
| `npm run ci:gates:smoke` | PR smoke (allow-skip without secrets) |
| `npm run check-ipc-sync` | After `src/core/ipc.ts` changes |
| `npm run typecheck` | `tsc --noEmit` (required in CI) |

## Documentation

Full index: [**docs/README.md**](docs/README.md)

| Doc | Topic |
| --- | ----- |
| [positioning.md](docs/reference/positioning.md) | What runoff is (verifiable multi-agent orchestration substrate) |
| [getting-started-30min.md](docs/guides/getting-started-30min.md) | First run → real repo |
| [host-loop-cookbook.md](docs/guides/host-loop-cookbook.md) | Schedule host loops (L1→L3) |
| [harness-vs-loop.md](docs/guides/harness-vs-loop.md) | Harness vs loop vocabulary + doctor scoring |
| [orchestration-wiring.md](docs/architecture/orchestration-wiring.md) | Wired vs reserved orchestration modules |
| [observability.md](docs/features/observability.md) | Observation layer, traces, events |
| [differentiation.md](docs/reference/differentiation.md) | How runoff differs from nearby tools |
| [security-model.md](docs/architecture/security-model.md) | Threat model (self-hosted) |
| [structure.md](docs/architecture/structure.md) | `src/` + `scripts/` layout |
| [advanced/](docs/advanced/README.md) | A2A, Dream, Dreamify (optional) |

## License

MIT — [LICENSE](LICENSE)
