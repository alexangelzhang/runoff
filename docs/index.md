---
layout: home

hero:
  name: "runoff"
  text: "Verifiable multi-agent orchestration substrate"
  tagline: "execution isolation → contract constraints → deterministic verification → structured evidence → recoverable, auditable run state."
  actions:
    - theme: brand
      text: Get started
      link: /guides/getting-started-30min
    - theme: alt
      text: Positioning →
      link: /reference/positioning
    - theme: alt
      text: GitHub
      link: https://github.com/alexangelzhang/runoff

features:
  - icon: "📜"
    title: Declarative contracts
    details: pipeline.config.json is the declaration SoT. Context contracts bound what each step sees; completion contracts define what counts as done — with structured verdict markers and deterministic coverage.
    link: /features/observability
    linkText: Observation + contracts
  - icon: "✅"
    title: Evidence & verification
    details: Observation (loopAction, coverage gaps, claims, evidenceRefs), traces, artifacts, contract assertion coverage. Deterministic guards and verdict parsing sit on the main path.
    link: /architecture/orchestration-wiring
    linkText: Wiring status
  - icon: "🔁"
    title: Recoverable state + loop control
    details: Single-writer state store, step-level checkpoints, schema-versioned RunStore/EventLog, replay reconstruction. A shared loop-control policy (human-gate / terminal-status / approved / no-progress) stops stuck loops early.
    link: /guides/host-loop-cookbook
    linkText: Host loop cookbook
  - icon: "🔌"
    title: Host-agnostic MCP + CLI
    details: MCP server for Cursor, Claude Desktop, Claude Code; or run the CLI directly. Swap coding agents (Claude Code, Codex, Gemini, OpenCode) via config — the pipeline layer stays the same.
    link: /guides/coding-agent-backends
    linkText: Coding agent backends
---

## Install

```bash
npx runoff init --work-dir /path/to/your/repo
```

Or clone for development:

```bash
git clone https://github.com/alexangelzhang/runoff.git && cd runoff
npm install && npm run demo
```

## One run in 60 seconds

```bash
npx runoff run \
  --prompt "Add hello() with unit tests" \
  --work-dir /path/to/repo \
  --config /path/to/repo/pipeline.config.json
```

Every pipeline result carries a schema-versioned **Observation**: `status`,
`loopAction`, `coverageGaps`, `claims`, `evidenceRefs`, and links to artifacts,
checkpoints and traces. The control plane (`runoff_query_runs`) exposes active
runs, pending approvals and resume hints.

→ [positioning](/reference/positioning) · [orchestration wiring](/architecture/orchestration-wiring) · [differentiation](/reference/differentiation)

## Why not LangGraph / CrewAI / AutoGen?

Those are great for conversational multi-agent loops. runoff is for
**verifiable repo changes**: a config-driven DAG, contracts, deterministic
verification, evidence, durable state, and Python-enforced git worktree
isolation. The output is a git diff plus proof, not a chat message.

→ [Full comparison](/reference/differentiation)
