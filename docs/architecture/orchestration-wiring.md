# Orchestration wiring status

Last updated: 2026-12-28

What is actually on the execution path (wired) vs. what exists as a
contract/reserved module (unwired). Use this table before assuming a module is
active in a pipeline run.

## Wired — main path

`pipeline.config.json` → `compileAgentGraphFromPipeline` → `runPipelineExecution`
→ `runPipelineDAGLoop` → `AgentStepRunner` → `PipelineStepAgent` →
`executePipelineStep` → provider → Python `task_runner.py` / `workspace_manager.py`.

| Concern | Module | Notes |
| --- | --- | --- |
| Run state writes | `run-state-store.ts` (`PipelineRunStateStore`) | single write path for `MutablePipelineRunState`; step transitions validated in `beginStep` / `applyStepResult` |
| Round control | `round-control.ts` | merges `RecoveryAction` into `RoundControl` (`continue_stages` / `end_round_retry` / `end_pipeline`) |
| Orchestrator decision hooks | `orchestrator.ts` (`Orchestrator`), `pipeline-runner.ts` | `plan` / `onStepComplete` / `onStepFailed`; `NextAction` honored: `done`, `continue` (advisory), `retry`, `handoff` (audit event), `delegate` (logged unsupported) |
| Step-level durability | `pipeline-runner.ts` `onStepOutcome` + `pipeline-mcp-run.ts` | checkpoint saved after every step outcome (plus round boundary + terminal) |
| Pipeline status machine | `core/state.ts` `assertPipelineTransition` | enforced in `run-control.ts` `syncRunStoreFromPipeline` on every status change |
| Event log | `events.ts` → `event-log.ts` / `durable-event-log.ts` | append-only audit; `replay.ts` reconstructs trace/approval/handoff records, step-state summary, dispatch tasks and loop-control decisions |
| Event-driven dispatch | `event-driven-dispatch.ts` + `bus.ts` / `durable-bus.ts` | opt-in via `orchestration.dispatch: "event-driven"`: run-scoped `EventDrivenStepDispatcher` publishes `task_delegation` per ready step (deterministic `taskId = runId:round:step` as `correlationId`), worker subscriptions execute and reply `result_report`; taskId idempotency cache + at-most-once execution; `task_dispatched` / `task_completed` events go to the EventLog via `onEvent`; default `direct` path is unchanged |
| Loop control | `loop-control.ts` | deterministic rule engine (`human-gate` / `terminal-status` / `approved` / `no-progress` / `default-continue`) + `computeLoopFingerprint`; shared by `observation.ts` (`loopAction`) and the runner (round-boundary stop/escalate); `loop_control` events go to the EventLog |
| Checkpoint / resume | `core/state.ts`, `pipeline-mcp-resume.ts`, `pipeline-runner-helpers.ts` | schema v4 + `assertResumeCompatible`, resume reuse planner (skip/rerun/downstream) |
| Governance | `execution-governance.ts` | Policy → Guardrails → Approval before/after each step |
| Verification (R0–R6) | `src/verification/*`, `pipeline-execution.ts` (`applyConfiguredVerifiersAndAcceptance`), `pipeline-runner.ts` (step-scoped verifiers), `pipeline-mcp-run.ts` (criteria snapshot / evidence bundle / stamp / commit gate / rollback / contrast) | run-level + step-scoped verifiers (`command` / `syntax` / `contract-assertion` / `guardrail-scan` / `review-verdict` / rubric), `evaluateAcceptance` authority grading, `CriteriaSnapshot`, `EvidenceBundle` (+ `harnessSnapshot`), verification stamp + commit gate, rollback record; `runoff evidence` / `runoff rollback` / `runoff reevaluate` CLI |
| Harness feedback (H1–H4) | `verification/feedback.ts`, `pipeline-runner.ts` (`selectVerificationFeedbackForStep`), `verification/harness-snapshot.ts`, `verification/candidate-contrast.ts`, `verification/candidate-selection.ts` | verifier failure feedback into next-round prompt (round-gated, redacted), `harnessVersion`, `candidateContrast`, bandit candidate selection (`runtime.candidateSelection: "bandit"` + `candidateFinalize: "auto-pick"`) |

## Unwired — contracts / reserved

These modules have tests and exported types but **no runtime call site** in the
pipeline path. Do not count on them when reasoning about behavior.

| Module | Status | Why it exists |
| --- | --- | --- |
| `agent-tools.ts` (`AgentToolRegistry`) | built when `orchestration.useAgentTools` is true, never invoked | agent-as-tool (orchestrator calls agent like a tool) |
| `auto-repair.ts` | unit tests only | failure diagnosis / repair strategy helpers; DAG loop recovers via `Orchestrator.onStepFailed` + `round-control.ts` |
| `agent-lifecycle.ts` `emitStepHandoff` | called only from the DAG loop when an orchestrator returns `NextAction.handoff` | records handoff audit events; no control transfer |
| `RecoveryAction.fallback` | honored by `resolveFailedStepRecovery`, and emitted by DAG/LLM orchestrators when `agents.<step>.fallback` is declared | custom orchestrator capability (`fallback` / `retry withAgent`) |
| `runPipelineOrchestratorLoop` | exported, no in-repo caller | older entry without the plan gate; prefer `runPipelineExecution` |

`bus.ts` / `durable-bus.ts` (`MessageBus`) are only populated when
`orchestration.dispatch: "event-driven"` is enabled; in the default `direct`
mode the control plane still constructs the bus but nothing sends on it.

## Operating notes

- The DAG loop is **edge-triggered** per round: state changes are persisted, but
  `EventLog` remains audit-only (not an execution bus). Use
  `orchestration.dispatch: "event-driven"` to dispatch ready steps over the
  `MessageBus` (`task_delegation` → worker subscription → `result_report`);
  `orchestration.dispatch: "direct"` (default) keeps the synchronous
  `Promise.all` path.
- In event-driven mode the runner is still the only state writer: dispatcher
  workers return `StepOutcome`s, and `PipelineRunStateStore` applies them
  exactly like the direct path. `workflow` mode's ADK parallel-stage wrapper
  stays on its own path.
- Loop control is evaluated at every round boundary by the same
  `evaluateLoopControl` that produces `PipelineObservation.loopAction`:
  `no-progress` (identical state fingerprint vs the previous round) stops the
  loop early (`max_rounds`, resumable from the next round); `human-gate` statuses
  map to `awaiting_approval`. Stop/escalate decisions emit `loop_control` events.
- The run is single-process; cross-process git locking lives in
  `scripts/python/workspace_manager.py`. TS state files have no cross-process lock.
- `WorkflowOrchestrator` is a `DAGOrchestrator` subclass; `orchestration.mode: "workflow"`
  only changes parallel-stage execution (ADK-style `ParallelAgent` wrapper via
  `useWorkflowAgents()`).
