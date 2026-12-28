# Documentation index

> Last updated: 2026-12-28

## Start here

| Doc | Audience |
|-----|----------|
| [reference/positioning.md](reference/positioning.md) | What runoff is: verifiable multi-agent orchestration substrate |
| [guides/getting-started-30min.md](guides/getting-started-30min.md) | First run → real repo |
| [reference/differentiation.md](reference/differentiation.md) | How runoff differs from nearby tools |
| [guides/coding-agent-backends.md](guides/coding-agent-backends.md) | Codex, Gemini, Claude Code, OpenCode |
| [guides/testing.md](guides/testing.md) | `tests/unit`, `e2e`, `integration`, `federation` |

## By topic

### Guides

- [getting-started-30min.md](guides/getting-started-30min.md)
- [host-resume-ux.md](guides/host-resume-ux.md) — MCP hosts explaining checkpoint resume behavior
- [mcp-host-setup.md](guides/mcp-host-setup.md)
- [mock-to-real-cli.md](guides/mock-to-real-cli.md)
- [harness-vs-loop.md](guides/harness-vs-loop.md) — loop-engineering mapping, L1–L3 rollout, doctor readiness
- [host-loop-cookbook.md](guides/host-loop-cookbook.md) — schedule host loops (MCP, Actions, STATE.md)
- [mfs-context-layer.md](guides/mfs-context-layer.md) — optional MFS context plane before runoff ticks
- `npm run runoff:cost` — loop token/USD projection from traces or pattern defaults
- [coding-agent-backends.md](guides/coding-agent-backends.md)
- [provider-plugin.md](guides/provider-plugin.md) — custom provider plugin contract
- [testing.md](guides/testing.md)

### Architecture

- [structure.md](architecture/structure.md) — `src/` layout
- [execution-layers.md](architecture/execution-layers.md) — TS / Python / IPC ownership
- [orchestration-wiring.md](architecture/orchestration-wiring.md) — wired vs reserved orchestration modules (state store, loop control, event-driven dispatch, verification)
- [trace-lifecycle.md](architecture/trace-lifecycle.md)
- [governance-config.md](architecture/governance-config.md)
- [pipeline-hooks-runtime.md](architecture/pipeline-hooks-runtime.md)
- [memory-layers.md](architecture/memory-layers.md) — session vs persistent vs Dream
- [security-model.md](architecture/security-model.md)
- [harness-evolution-analysis.md](architecture/harness-evolution-analysis.md) — historical: harness-evolution analysis (extracted to `agent-evolution`)
- [harness-evolution-extraction.md](architecture/harness-evolution-extraction.md) — historical: extraction plan (delivered)

### Features

- [observability.md](features/observability.md) — Observation layer + traces · [observability-eval.md](features/observability-eval.md)
- [memory-production.md](features/memory-production.md) · [memory-dream-roadmap.md](features/memory-dream-roadmap.md)
- [dream.md](features/dream.md) · [dreamify.md](features/dreamify.md)
- [deerflow-reflect.md](features/deerflow-reflect.md)
- [external-memory.md](features/external-memory.md)
- [a2a-federation.md](features/a2a-federation.md)
- [advanced/README.md](advanced/README.md) — A2A, Dream, pins (index)

### Operations

- [ci-branch-protection.md](operations/ci-branch-protection.md)
- [timeouts.md](operations/timeouts.md)
- [stability-boundaries.md](operations/stability-boundaries.md)
- [real-provider-smoke.md](operations/real-provider-smoke.md) · [runner checklist](operations/real-provider-smoke-runner-checklist.md)
- [release-publish-checklist.md](operations/release-publish-checklist.md) · [release-workflow-template.md](operations/release-workflow-template.md)
- [devcontainer.md](operations/devcontainer.md)
- [observability-collector-local.md](operations/observability-collector-local.md)

### Reference

- [positioning.md](reference/positioning.md) — adopted 2026-12-28 (verifiable multi-agent orchestration substrate)
- [differentiation.md](reference/differentiation.md)
- [OPEN_SOURCE.md](reference/OPEN_SOURCE.md)
- [benchmarks.md](reference/benchmarks.md) — why there's no SWE-bench number, and what is measurable
- [industry-benchmark.md](reference/industry-benchmark.md) · [benchmark-pins.json](reference/benchmark-pins.json)
- [supported-backends.md](reference/supported-backends.md)
- [benchmarks-data.md](reference/benchmarks-data.md) — benchmark numbers and measurement notes
- [hermes-ase-comparison.md](reference/hermes-ase-comparison.md) — comparison with Hermes / ASE self-evolution
- [migration/candidate-tools.md](migration/candidate-tools.md) — race → candidate naming migration (MCP tools, config fields, checkpoint v4→v5)
- [harness-alignment.md](reference/harness-alignment.md) — harness 8-component alignment, verifier attribution (D5), evaluation isolation (D6), H1–H4 behaviour cheatsheet

### Design, research & history

- [design/reposition-verifiable-orchestration.md](design/reposition-verifiable-orchestration.md) — adopted positioning + gap plan (Verifier / EvidenceBundle / replay)
- [design/rebuild-plan-verifiable-orchestration.md](design/rebuild-plan-verifiable-orchestration.md) — phased rebuild plan R0–R7 (Verifier, EvidenceBundle, Acceptance, Rollback, Re-evaluate, naming migration, qsp-runner)
- [design/tech-design-verifiable-orchestration.md](design/tech-design-verifiable-orchestration.md) — detailed technical design for R0–R7 (reviewed via ce-doc-review)
- [research/verifiability-rsi-market-2026-12.md](research/verifiability-rsi-market-2026-12.md) — market basis for the reposition
- [design/harness-feedback-plan.md](design/harness-feedback-plan.md) — H1–H4 plan (verifier feedback, harness snapshot, candidate contrast, bandit selection) + D5–D7
- [design/harness-feedback-tech-design.md](design/harness-feedback-tech-design.md) — H1–H4 technical design (reviewed, §8 revision log)
- [design/pipeline-hooks-design.md](design/pipeline-hooks-design.md)
- [design/prince-context-harness-lessons.md](design/prince-context-harness-lessons.md)
- [history/roadmap-delivered-phases.md](history/roadmap-delivered-phases.md) — Phase 0–8 detail (archived)
- [history/race-mode.md](history/race-mode.md) · [history/race-showcase.md](history/race-showcase.md) · [history/race-differentiation-matrix.md](history/race-differentiation-matrix.md) · [history/focus-plan-race-2026-08.md](history/focus-plan-race-2026-08.md) · [history/positioning-race-2026-06.md](history/positioning-race-2026-06.md) — archived race-era docs

### Repo root

- [repo-root.md](repo-root.md) — `pipeline.config.json`, compose files, dot-directories

## Examples & issues

- [../examples/README.md](../examples/README.md) — `configs/*.config.json`, observation response example, optional `workshop/`
- [../issues/README.md](../issues/README.md) — open backlog + `archive/` close-outs

## Product roadmap

Executive summary: **[../ROADMAP.md](../ROADMAP.md)**. Positioning: **[reference/positioning.md](reference/positioning.md)**. Open engineering items: **[../issues/OPEN-BACKLOG.md](../issues/OPEN-BACKLOG.md)**.
