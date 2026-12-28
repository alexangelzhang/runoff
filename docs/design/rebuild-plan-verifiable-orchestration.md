# 重建规划：可验证的多 agent 编排基础设施

> 状态：**draft（v1）** · 2026-12-28
> 依据：[`docs/research/verifiability-rsi-market-2026-12.md`](../research/verifiability-rsi-market-2026-12.md) ·
> [`docs/design/reposition-verifiable-orchestration.md`](reposition-verifiable-orchestration.md) ·
> 代码现状（`main @ 2a9628b`；`npm run ci:gates` 1003 tests 全绿）
>
> **不是推倒重写**：runoff 主路径（配置 DAG → 执行 → 契约 → Observation → checkpoint →
> 治理 → worktree 隔离 → trace → 控制面）已经是现成资产。"重建" = 按新定位补齐
> **第一类抽象**（Verifier / EvidenceBundle / Acceptance authority / Criteria snapshot /
> Holdout / Rollback / Verification stamp），并把 race 时代的外壳降级与迁移。

---

## 0. 定位与成功标准

**一句话**：runoff = **可验证的多 agent 编排基础设施**（verifiable multi-agent
orchestration substrate）：

> 执行隔离 → 契约约束 → 确定性验证 → 结构化证据 → 可恢复、可审计的运行状态。

**边界**：runoff = 执行 + 证据底座；host = loop scheduler；agent-evolution =
改进循环（`propose → evaluate → accept`：datasets / holdin-heldout / promotion bundle）。

**成功标准（L0–L4，来自 reposition §6）**

| 层 | 标准 | 本次规划落点 |
| --- | --- | --- |
| **L0 可用** | 至少 1 个 hard verifier（命令 exit code）能**拒掉坏输出、接受好输出** | R0 |
| **L1 可验证** | `EvidenceBundle` schema 落地；≥3 个内置 verifier（syntax / command / contract assertion）；任何 run 可导出 bundle | R0 + R1 |
| **L2 可审计** | 任意 run 能回答：**proven vs not proven**、acceptance authority、evidenceRefs、budgets | R2 + R3 |
| **L3 可回滚** | 被拒绝 / 失败的 run 有正式 rollback 语义（不靠人工 `git checkout`） | R3 + R4 |
| **L4 可消费** | 1 个真实消费者（qsp-runner）在用；有 1 篇外部可引用说明 | R7 |

**明确不做（非目标）**：eval 平台（Braintrust / Promptfoo / Inspect）、assertion 框架、
PR 评论 bot、`meta-harness` 命名（已被占）、A2A 联邦作为主线、same-task race 作为产品叙事。
大厂已内建的「能跑命令的 gate」零差异化——runoff 只在**跨 harness 的、可审计、可回放的
证据层** + **接受权 / 回滚 / 快照**上错位。

**可以直接借用的已验证原语**（Anthropic / 研究界）：
`verification stamp`、`commit gate`（observe → enforce，被拦两次后放行）、
`changes can't modify own checks`（规则放在 change 改不到的分支 / 路径上）、
`separate grader context`（grader 看不到 generator 的选择）、
`rubric-as-markdown`、`judge 失败 ≠ 不达标`（→ `inconclusive`）。

---

## 1. 现状盘点（代码 vs 目标）

### 1.1 已有底座（直接复用）

| 能力 | 主要资产 | 状态 |
| --- | --- | --- |
| 声明式编排 | `pipeline.config.json` → `compileAgentGraphFromPipeline`（`agent-graph.ts`）→ `runPipelineExecution`（`pipeline-execution.ts`）→ `pipeline-runner.ts` → `step-execution.ts` | ✅ |
| 执行隔离 | `scripts/python/workspace_manager.py`（worktree / lock / patch）、`src/runtime/workspace.ts`、`src/orchestration/ownership.ts`（租约）、`review` 只读快照 | ✅ |
| 契约 | `context-contract.ts`（inputs / forbidden / requiredEvidence）、`completion-contract.ts`、`contract-negotiation.ts`、`contract-verdict-mapping.ts` | ✅（文本协议） |
| 判决 / 结构化标记 | `src/core/verdict.ts` `parseVerdict`（`VERDICT: APPROVED/NEEDS_REVISION`）；`CONTRACT_PASS/FAIL/PARTIAL` + `evaluateContractCoverage` | ⚠️ 仅 soft 文本 |
| 确定性检查（分散） | `guardrails.ts` / `guardrail-scan.ts`（secrets / PII / injection / paths）、`src/infra/ast_utils.ts`（`isSyntaxValid`）、`src/pipeline/pipeline-doctor.ts`、`src/pipeline/loop-sync.ts` | ⚠️ 无统一接口 |
| 证据 / 观测 | `observation.ts`（`loopAction` / `coverageGaps` / `claims` / `evidenceRefs`）、`stage-evaluation.ts`、`trace.ts`、`trace-entities.ts`、`trace-postmortem.ts`、`trace-drift.ts`、`artifacts.ts` | ✅（多套 shape） |
| 可恢复状态 / 控制面 | `run-state-store.ts`（单写者 `PipelineRunStateStore`）、`state.ts`（checkpoint v4 + `assertResumeCompatible`）、`run-control.ts`、`run-query.ts`、`durable-run-store.ts`、`durable-event-log.ts`、`replay.ts`（重建 steps / tasks / loopControls + `diffReplayedStepState`） | ✅ |
| 循环控制 | `loop-control.ts`（`evaluateLoopControl`: `human-gate` / `terminal-status` / `approved` / `no-progress`）、`round-control.ts`、`orchestrator.ts` | ✅（2026-12） |
| 事件 | `bus.ts` / `durable-bus.ts`、`event-driven-dispatch.ts`（`EventDrivenStepDispatcher`，`taskId = runId:round:step` 幂等）、`events.ts`（`task_dispatched` / `task_completed` / `loop_control`）、`event-log.ts` | ✅（opt-in） |
| 能力路由 / fallback | `capability-routing.ts`、`registry.ts`（`fromPipelineSteps`）、`agents.<step>.capabilities` / `fallback` | ✅（2026-12） |
| 治理 | `policy.ts` → `guardrails.ts` → `approval.ts`（`execution-governance.ts`）、plan approval gate、`harness-role.ts`（planner/generator/evaluator 输入隔离） | ✅ |
| 记忆 / 沉淀 | `memory/pipeline-memory.ts`、`memory/dream-state.ts`、`dream/*`、trace-grounded memory | ✅ 可选 |
| Provider | `providers/cli.ts`（Claude Code / Codex / Gemini / OpenCode）、`providers/mock.ts`、`providers/openai.ts` | ✅ |
| 入口 | `src/tools/*`（18 个 MCP 工具）、`scripts/ts/dev/pipeline-cli.ts`（`runoff run/init/doctor/runs/traces/...`）、`bin/runoff.js` | ✅ |

### 1.2 缺口（对照 research §2 刚需清单 + reposition §4）

| 需求 | 现状 | 缺口 |
| --- | --- | --- |
| **Verifier 第一类抽象** | verdict 是文本协议；guardrails / ast / doctor 各自为政 | 无统一 `Verifier` 接口 / registry / `completion.verifiers` 配置 |
| **Acceptance authority** | `CompletionContract` 说「什么算完成」；`verdict` 说 `APPROVED` | 没有「谁能 grant」分级（hard check / soft veto / human） |
| **EvidenceBundle** | observation / trace / event log / contract coverage 各一套 shape | 无统一 schema，无导出入口 |
| **Evaluation criteria 快照** | 契约 `schemaVersion: 1`，无 per-run 快照 | ❌ |
| **Holdout / 写保护** | worktree 隔离；`harness-role.ts` 输入隔离 | 无 holdout；无 `changes can't modify own checks` |
| **Evaluator 访问限制** | role isolation（prompt 输入）；review 的 worktree 只读快照 | 无独立 grader context 合同（rubric-only 输入） |
| **Verifier 自身可信** | 无 | ❌（锚定集 / 不按 agent 分数选） |
| **Rollback 程序** | checkpoint / state 可恢复；approved 才 apply 到源 repo | 无正式 RollbackRecord / CLI 语义 |
| **Replay → re-evaluate** | `replay.ts` 重建 steps / tasks / loopControls + drift | 不能从 trace / evidence 重跑 verifier |
| **Verification stamp / commit gate** | 无 | ❌ |
| **命名** | MCP `runoff_race_*`；`race-*.ts` primitives；config `raceBudgetUSD` 等；examples race-* | reposition Phase 2–4 未做 |

### 1.3 已有但闲置 / 实验性（不要误算作已完成）

- `src/experimental/a2a/*` — 实验性，非主线
- `src/orchestration/agent-tools.ts`（`useAgentTools` 构建但不 invoke）
- `src/orchestration/auto-repair.ts`（仅单元测试）
- `src/runtime/race-*.ts` / `src/core/candidate.ts` — 多候选并行原语保留，**待改名**（R6）

---

## 2. 目标概念模型（新增的第一类对象）

### 2.1 `Verifier`

```ts
type VerifierVerdict = "pass" | "fail" | "inconclusive" | "skip";
type VerifierKind = "deterministic" | "llm" | "human";

interface VerifierCheck {
  id: string;
  status: VerifierVerdict;
  detail?: string;
  evidenceRefs: string[];
  command?: string;
  exitCode?: number;
  durationMs?: number;
}

interface VerifierResult {
  verifierId: string;
  kind: VerifierKind;
  verdict: VerifierVerdict;
  checks: VerifierCheck[];
  evidenceRefs: string[];
  durationMs?: number;
}

interface Verifier {
  id: string;
  kind: VerifierKind;
  run(input: {
    runId: string;
    stepName?: string;
    round?: number;
    change: { diff?: string; files?: string[]; workDir?: string; baseRef?: string };
    contract?: CompletionContract;
    criteriaSnapshot?: CriteriaSnapshot;
    evidence: Partial<EvidenceBundle>;
    signal?: AbortSignal;
  }): Promise<VerifierResult>;
}
```

**内置 verifier 候选（deterministic first）**

| id | kind | 输入 → 判定 | 复用资产 |
| --- | --- | --- | --- |
| `command` | deterministic | shell 命令 exit code（timeout / stdout 摘要进 check） | 新（`child_process`） |
| `syntax` | deterministic | `isSyntaxValid` over changed TS/TSX files | `src/infra/ast_utils.ts` |
| `contract-assertion` | deterministic | 所有断言 coverage pass（未覆盖 / fail / partial → fail/inconclusive） | `contract-verdict-mapping.ts` + `evaluateContractCoverage` |
| `guardrail-scan` | deterministic | `scanForSecrets / Pii / Injection / ForbiddenPaths` | `guardrail-scan.ts` |
| `review-verdict` | llm | `parseVerdict` + 结构化 contract markers | `core/verdict.ts` |
| `doctor` | deterministic | `pipeline-doctor` / `loop-sync` 就绪度 | `pipeline-doctor.ts` |

**配置（新增 `completion` 段）**

```jsonc
{
  "completion": {
    "verifiers": [
      { "id": "syntax", "type": "syntax", "required": true },
      { "id": "unit-tests", "type": "command", "command": "npm test", "required": true, "timeoutMs": 120000 },
      { "id": "review", "type": "review", "required": false }
    ]
  }
}
```

### 2.2 `EvidenceBundle`（schemaVersion 1）

字段（最小集，全部可追溯、确定性序列化）：

- `runId` / `sessionId` / `traceId` / `createdAt`
- `criteriaSnapshot`（见 2.4）
- `change`：`baseRef`、`filesModified`、`diffStat`、`patchRef`
- `steps`：`[{ stepName, round, status, observationRef, artifactRefs, verifierResults }]`
- `checks`：`VerifierResult[]`
- `acceptance`：`AcceptanceDecision`
- `budgets`：`{ rounds, tokens, costUSD }`
- `traceRef`、`eventLogCursor`（EventLog `lastSeq`）
- `provenance`：`{ configHash, providers, models, harnessVersion }`
- `rollback`：`RollbackRecord`

导出：`runoff evidence <runId> [--out <file>]`（默认 `~/.runoff/evidence/<runId>.json`）；
MCP 侧后续只返回引用（不内联全量）。

### 2.3 `AcceptanceDecision` + authority

```ts
type AcceptanceAuthority = "hard-verifier" | "soft-veto" | "human" | "none";
type AcceptanceOutcome = "accept" | "reject" | "needs_human" | "inconclusive";

interface AcceptanceDecision {
  outcome: AcceptanceOutcome;
  authority: AcceptanceAuthority;
  reasons: string[];
  evidenceRefs: string[];
  decidedAt: string;
}
```

规则（deterministic first，LLM judge 只是一票）：

1. 任一 `required: true` 的 hard verifier `fail` → `reject`（LLM 说通过也无效）。
2. 所有 required hard verifier `pass` 且 soft 无 veto → `accept`。
3. hard verifier 为 `inconclusive` / `skip`，或仅 soft 未决 → `inconclusive` / `needs_human`。
4. **judge 失败 ≠ 不达标**：LLM 评审超时 / 解析失败记 `inconclusive`，不直接 `fail`。

### 2.4 `CriteriaSnapshot`

运行开始时把「验收标准」冻结成 canonical JSON + hash 落盘：

- completion contract assertions
- verifier 配置（`completion.verifiers`）
- rubric（markdown）文本
- acceptance rules

resume 时对比 hash：criteria drift → 拒绝 resume 或显式告警；re-evaluate 时报告
「换了尺子」。对应 research：**evaluation criteria 前后快照** / 「换了尺子，旧版本也要重新量」。

### 2.5 `VerificationStamp` / `CommitGate`

- stamp：`{ runId, sha?, state: "verified" | "failed" | "inconclusive" | "none", evidenceBundleRef, decidedAt }`
- commit gate：`runtime.commitGate.mode: "off" | "observe" | "enforce"`
  - `observe`：只记录；`enforce`：`approved` 前必须 stamp `verified`，被拦两次后放行（避免卡死）
- 写入 trace / evidence bundle；可供 host hook（Claude Code / Codex Stop hook）消费

### 2.6 Holdout / 写保护 / 独立 grader context

- `completion.protectedPaths?: string[]` / `completion.holdout?: { paths: string[]; baseRef?: string }`：
  generator 的 diff 若触碰 protected / holdout 路径 → hard verifier `fail`
  （**changes can't modify own checks**）
- grader context：`review` verifier 的输入**只含** change + contract + rubric + evidence，
  不含 generator 的 prompt / context（复用 `harness-role.ts` 的 evaluator 隔离）。
- 生成/审查不能修改 `completion` / verifier 配置与 `pipeline.config.json` 的判定段。

### 2.7 `RollbackRecord` / `Reevaluate`

- **rollback**：`{ runId, status: "not_applied" | "rolled_back" | "failed", baseRef, reason, at }`；
  `runoff rollback <runId>`：丢弃未 apply 的 worktree / 基于 `baseRef` 回到基线
  （物理 git 操作**只在 `workspace_manager.py`**；TS 只委托）。
- **reevaluate**：从 evidence bundle / trace / event log 重建输入 → 重跑 verifiers →
  输出 `{ before, after, drift }`（criteria hash 不符时 warn）。这是 RSI `evaluate` 的起点。

---

## 3. 分阶段重建计划（R0–R7）

> 依赖顺序：R0 → R1 → R2 →（R3 / R4 可并行）→ R5；R6 独立可延后；R7 最后。
> 每个 R 独立可提交、`npm run ci:gates` 全绿；默认不破坏现有行为（未配置 `completion` 时与今天一致）。

### R0 — `Verifier` 抽象 + 第一个 hard verifier（对应 **L0**）

**目标**：一个能跑命令的 hard gate 能拒掉坏输出、接受好输出；`completion.verifiers` 生效。

**交付物**
- 新增 `src/verification/`：`types.ts`、`registry.ts`、`builtin/{syntax,command,guardrail-scan,contract-assertion,review-verdict}.ts`
- `src/core/config.ts`：`PipelineConfig.completion?: { verifiers?: VerifierConfig[] }`；
  `config-validate.ts` 增加校验（type / command / required / timeoutMs）
- `pipeline-runner.ts`（step 结果写入后）+ `pipeline-mcp-finalize.ts`（收尾）：执行配置的 verifier，
  写 `StepResult.verifierResults`、trace、evidence refs
- 测试：`tests/unit/verifiers-*.test.ts`（syntax 成败、command exit code 成败、contract assertion、
  review-verdict）；集成：`required: true` command 失败 → pipeline 不 `approved`

**验收**：`node --import tsx --test tests/unit/verifiers-*.test.ts` 通过 + `npm run ci:gates` 全绿；
demo 用一条 `exit 1` 反例 + 一条 `exit 0` 正例被正确判定。

### R1 — `EvidenceBundle` + `CriteriaSnapshot`（对应 **L1**）

**交付物**
- `src/verification/evidence-bundle.ts`（schemaVersion 1、确定性序列化、hash）
- `src/verification/criteria-snapshot.ts`
- 落盘 `~/.runoff/evidence/<runId>.json`（file 控制面） / memory 模式返回对象
- CLI：`runoff evidence <runId> [--out <file>]`（`scripts/ts/dev/pipeline-cli.ts` + 帮助）
- `docs`：`examples/evidence-bundle.example.json`、更新 `docs/features/observability.md`
- 测试：确定性（同输入同 JSON）、schema snapshot、导出 CLI e2e（mock）
- 与 `observation` / `runoff_query_runs format=full` 只挂引用

**验收**：任意 mock run 可导出 bundle；`npx tsc --noEmit` + 相关测试通过。

### R2 — `AcceptanceDecision` + authority 分级（对应 **L2**）

**交付物**
- `src/verification/acceptance.ts`：`evaluateAcceptance(verifierResults, contract, policy)`
- runner / finalize：`approved` 前消费 acceptance；`PipelineResult.acceptance` 与
  `PipelineObservation.acceptance`（新增 schemaVersioned 字段）
- `review-verdict` / `contract-assertion` 映射为 soft / hard 角色（由配置 `required` 决定）
- 不引入新依赖；`verdict.ts` 保持不变（作为 review verifier 的实现细节）

**验收**：hard fail → reject（即使 LLM 通过）；全 pass → accept；
LLM 超时 / 解析失败 → `inconclusive`（不 fail）。

### R3 — Holdout / 独立 grader context / VerificationStamp / CommitGate（**L2→L3**）

**交付物**
- `completion.protectedPaths`（+ 可选 holdout）检查：diff 触碰 → hard fail
- rubric-as-markdown：`completion.rubric`（文件 / 文本）注入 review verifier；
  grader 输入仅 change + contract + rubric + evidence（测试覆盖不泄露 generator prompt）
- `verificationStamp` 写入 trace / evidence；`runtime.commitGate.mode: off | observe | enforce`
- 「被拦两次后放行」计数记录

### R4 — Rollback 正式语义（对应 **L3**）

**交付物**
- `src/verification/rollback.ts`（记录）+ `runoff rollback <runId>` CLI
- 复用 `workspace_manager.py` 的 discard / apply 原语（TS 不自己写 git）
- accept/reject/failed 时写 `RollbackRecord`；evidence bundle `rollback` 字段
- 测试：mock worktree 场景 / workspace_manager 单测路径

### R5 — Replay & re-evaluate（RSI `evaluate` 起点）

**交付物**
- `src/verification/reevaluate.ts`：从 evidence bundle / trace / event log 重建 → 重跑 verifiers →
  `{ before, after, drift }`
- CLI `runoff reevaluate <runId>`；后续可加 MCP `runoff_reevaluate_run`
- 测试：同输入 deterministic verifier 结果一致；criteria hash 改变 → drift 报告

### R6 — 命名收尾（reposition Phase 2–4）

**交付物**
- MCP 工具迁移（**先写 migration plan**，`AGENTS.md` 约束）：
  `runoff_race_apply` → `runoff_candidate_select`、`runoff_race_abort` → `runoff_candidate_abort`、
  `runoff_race_judge` → `runoff_candidate_judge`；旧名 deprecated 到下一个 major
- 内部原语：`src/runtime/race-execution.ts` → `candidates-execution.ts`；
  `race-finalize.ts` → `candidate-finalize.ts`；`race-registry.ts` → `candidate-registry.ts`
- config 字段：`raceFinalize` / `raceEarlyTermination` / `raceBudgetUSD` → candidate 命名（兼容别名）
- state / checkpoint 字段：`pendingRaceTraceId` / `raceCandidates` → candidate 命名（schema bump）
- examples：`race-demo.config.json` / `race-pr-babysitter.config.json` 重命名或移除
- 文档 / `skill/SKILL.md` 同步

### R7 — 第一个消费者：qsp-runner（对应 **L4**）

**交付物**
- `runoff evaluate --config <cfg> --json` → 输出 `EvidenceBundle`（复用 R1）
- qsp-runner 接入（外部 repo）—— 执行 + 证据底座对接
- `docs/guides/evaluate-with-qsp-runner.md` + 一篇可外部引用的说明

---

## 4. 优先级与里程碑

| 阶段 | 依赖 | 对应成功标准 | 预估 | 风险 / 备注 |
| --- | --- | --- | --- | --- |
| R0 Verifier + hard gate | — | L0 | M | 接口设计要稳（后续 verifier 都按它实现） |
| R1 EvidenceBundle + snapshot | R0 | L1 | M | schema 版本化；不内联大 diff（引用 artifacts） |
| R2 Acceptance authority | R0 | L2 | M | 不得破坏现有无 verifier 的默认 `approved` 路径 |
| R3 Holdout / stamp / commit gate | R1/R2 | L2/L3 | M–L | 与现有 governance / guardrails 顺序不能冲突 |
| R4 Rollback | R1 | L3 | M | 物理 git 操作只走 `workspace_manager.py` |
| R5 Reevaluate | R1 | L1+ | S–M | 与 `replay.ts` 复用 |
| R6 Naming | — | 叙事 | M–L | AGENTS：改名先写 migration plan；分 4 个 phase 小步走 |
| R7 qsp-runner | R1–R2 | L4 | M | 跨仓库，先出 CLI 契约 |

**建议先做**：R0 → R1 → R2（最快打穿 L0/L1/L2）；R3/R4 紧随；R5/R6/R7 可并行/延后。

---

## 5. 不变量与约束（必须遵守）

沿用 `AGENTS.md` 的 hard constraints：

- **IPC 同步**：改 `src/core/ipc.ts` 必须同步 `scripts/python/task_runner.py` + `npm run check-ipc-sync`
- **mock provider 保留**（tests 依赖）；**不引入新 npm 依赖**（无强理由）
- **`run-pipeline.ts` 保持薄**：新逻辑进 `src/orchestration/` / `src/verification/`
- **workspace 隔离**：物理 git 操作只在 `workspace_manager.py`
- **治理顺序**：Policy → Guardrails → Approval（`ExecutionGovernance.beforeStep/afterStep`）
- **Observation 层**：确定性、带 schemaVersion 的工作记忆；完整审计材料留在 `artifacts` / `traces`
- **`pipeline.config.json` 仍是声明 SoT**；新增 `completion` 段需 `config-validate` 校验
- 改名（MCP 工具 / 配置字段）必须先有 migration plan
- race 仅作为内部多候选并行原语保留，不回到产品叙事

---

## 6. Definition of Done（验收清单）

- [ ] **L0**：`tests/unit/verifiers-*.test.ts` 中 hard command verifier 能拒 `exit 1`、收 `exit 0`
- [ ] **L1**：`runoff evidence <runId>` 可导出 `EvidenceBundle`；≥3 个内置 verifier 有测试
- [ ] **L2**：`PipelineResult.acceptance` 给出 `outcome` / `authority` / `evidenceRefs`；
      hard fail 时不被 LLM verdict 覆盖；`judge` 失败 → `inconclusive`
- [ ] **L3**：`runoff rollback <runId>` 有可验证的 rollback 记录与恢复路径
- [ ] **L4**：qsp-runner 作为真实消费者跑通并产出一篇外部可引用说明
- [ ] 每个阶段 `npm run ci:gates` 全绿（当前基线：1003 tests）
