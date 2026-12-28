# runoff Positioning

> Status: **adopted 2026-12-28** · supersedes the race-era positioning
> ([archived](../history/positioning-race-2026-06.md)).
> Basis: [design/reposition-verifiable-orchestration.md](../design/reposition-verifiable-orchestration.md) ·
> [research/verifiability-rsi-market-2026-12.md](../research/verifiability-rsi-market-2026-12.md).
> Race-era docs are archived under [docs/history/](../history/).

## One sentence

**runoff = verifiable multi-agent orchestration substrate.**

> execution isolation → contract constraints → deterministic verification →
> structured evidence → recoverable, auditable run state.

The improvement loop (`propose → evaluate → accept`) lives in the standalone
`agent-evolution` project; runoff is its execution and evidence substrate.

## Why

- Model capability is converging: swapping models is starting to matter less
  than the scaffold around them.
- Verifiability + iteration needs exactly the parts runoff already has:
  execution isolation, contracts, deterministic verifiers, auditable evidence,
  recoverable state.
- So the product is the **substrate**, not which model wins a one-off contest.
  The multi-candidate parallel primitive stays internal; "race" is no longer
  the product narrative or the primary MCP surface.

## Principles

1. **Declarative SoT** — `pipeline.config.json` is the declaration source of
   truth; `AgentGraph` is compiled from it.
2. **Contracts** — context contract (what a step may see) + completion contract
   (what counts as done).
3. **Deterministic first** — syntax / guardrail / doctor checks are verifiers
   in their own right; an LLM verdict is one verifier among them.
4. **Evidence** — `PipelineResult.observation` / `StepResult.observation`
   (`loopAction`, coverage gaps, claims, evidenceRefs), traces, artifact refs,
   contract assertion coverage; full audit material stays in `artifacts` /
   `traces`.
5. **Recoverable state** — checkpoint (schema v4), RunStore, EventLog
   (`schemaVersion`), replay/reconstruction, single-writer
   `PipelineRunStateStore`.
6. **Governance** — Policy → Guardrails → Approval; plan approval gate.
7. **Loop control** — deterministic `evaluateLoopControl` shared by
   `PipelineObservation.loopAction` and the runner round boundary
   (`human-gate` / `terminal-status` / `approved` / `no-progress`).
8. **Event-driven dispatch (opt-in)** — `orchestration.dispatch: "event-driven"`
   routes ready steps over the MessageBus with deterministic
   `taskId = runId:round:step` idempotency, run-scoped subscriptions and
   `task_dispatched` / `task_completed` audit events; default `direct` path is
   unchanged.

## Boundaries

|              | runoff                                                                                | agent-evolution                                                                                       |
| ------------ | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Does         | execution + evidence: run steps, isolate workspace, run verifiers, emit evidence bundle | improvement control: propose → evaluate → accept, datasets, held-in/held-out gate, promotion bundles |
| Does not do  | propose / accept decisions                                                            | duplicate execution logic                                                                              |

- The **host** schedules long loops from Observation — see
  [harness-vs-loop.md](../guides/harness-vs-loop.md).
- `pipeline.config.json` remains the declaration SoT; physical worktree / lock /
  patch live in Python (`scripts/python/workspace_manager.py`).
- **Non-goals** (not positioning): same-task model competition as the product,
  human-judge pick loop, A2A federation as the main line, harness evolution
  (extracted). The multi-candidate parallel primitive is retained internally.

## State of the build (2026-12)

In the main path today:

- `PipelineRunStateStore` (single write path), step-level checkpoints
  (`onStepOutcome`), enforced pipeline status transitions
- capability routing (`config.agents.capabilities`) and
  `agents.<step>.fallback` recovery
- structured completion-contract verdict markers (`CONTRACT_PASS` /
  `CONTRACT_FAIL` / `CONTRACT_PARTIAL`) + `evaluateContractCoverage`
- loop control (no-progress stop; human-gate escalation) enforced in the runner
- event-driven dispatch + EventLog `task_dispatched` / `task_completed` /
  `loop_control` events; replay reconstruction & checkpoint drift diff
- governance, Observation layer, traces, memory/dream, host-loop readiness

Open gaps (from the reposition proposal):

- first-class `Verifier` interface (syntax / command / contract assertion /
  review verdict as peers)
- schema-versioned `EvidenceBundle` and export
- replay-driven re-evaluate entry point
- test / build command verifiers

## Related

- [differentiation.md](differentiation.md) — how runoff differs from nearby tools
- [rebuild-plan-verifiable-orchestration.md](../design/rebuild-plan-verifiable-orchestration.md) — phased rebuild plan (Verifier / EvidenceBundle / Acceptance / Rollback)
- [orchestration-wiring.md](../architecture/orchestration-wiring.md) — wired vs reserved modules
- [observability.md](../features/observability.md) — Observation layer, `loopAction`, events
- [docs/history/](../history/) — archived race-era positioning docs
