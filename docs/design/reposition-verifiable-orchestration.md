# reposition 方案：可验证的多 agent 编排基础设施

> 状态：**adopted 2026-12-28** · 2026-12-28
> 范围：只定方向、资产映射、缺口和剥离步骤；**本文不含代码改动**。
> 实施规划：[`rebuild-plan-verifiable-orchestration.md`](rebuild-plan-verifiable-orchestration.md)（R0–R7）。
> 前情：`docs/reference/focus-plan.md`（race 聚焦版）与 `docs/reference/positioning.md`（race 市场结论）已被本文取代（旧文档归档于 `docs/history/`）。

## 0. 一句话

**runoff = 可验证的多 agent 编排基础设施**
（verifiable multi-agent orchestration substrate）

> 执行隔离 → 契约约束 → 确定性验证 → 结构化证据 → 可恢复、可审计的运行状态。

RSI 循环（`propose → evaluate → accept`）在 **agent-evolution**；runoff 是它的**执行与证据底座**。

## 1. 为什么转

- 模型能力在收敛：「选哪个模型」的差异在变小，而同一个模型换 scaffold 的差异更大（SWE-bench 相邻 top-30 无法统计区分；within-model scaffold 差 29.8pp vs top-30 差 8.8pp）。
- 所以 `same-task race × human judge × learn from picks` 作为**独立产品**越来越窄——race 是工作台里的一个 feature，不是产品。
- 「可验证性 + RSI」是下一阶段重点：它要的正是执行隔离、契约、确定性验证器、可审计证据、可恢复状态——这些零件 runoff 已经有了。
- **决定**：抛弃 race 概念（产品叙事 + 裁判/apply 外壳）；**保留「同一步多候选并行」作为内部编排原语**；把整个系统定位为「可验证的多 agent 编排基础设施」。

## 2. 新定位的术语

| 术语 | 含义 | 状态 |
| --- | --- | --- |
| **Step / Pipeline** | 编排单元；`pipeline.config.json` 是声明 SoT | 已有 |
| **Contract** | context contract（步骤能看什么）+ completion contract（什么算完成） | 已有 |
| **Verifier** | 第一类概念：输入变更 + 契约 + 证据 → 输出结构化 verdict + checks + evidenceRefs | **待建（核心缺口）** |
| **Evidence bundle** | 统一证据包：observation / trace / contract coverage / checks | **待建** |
| **Run / Control plane** | 可恢复执行、run store、event log、`runoff_query_runs` | 已有 |
| **Evolution loop** | `propose → evaluate → accept` | 在 agent-evolution |

**明确不再讲（非目标）**：same-task race、human judge、learn from picks、worktree isolation / parallel 作为卖点、A2A 联邦作为主线、harness evolution（已拆出）。

## 3. 资产映射：现有能力 → 新定位的角色

| 新定位里的角色 | 现有资产 | 状态 |
| --- | --- | --- |
| 执行隔离 | `scripts/python/workspace_manager.py`（worktree / lock / patch）、`src/runtime/workspace.ts` | 现成 |
| 编排 | `pipeline.config.json` → `compileAgentGraphFromPipeline` → `runPipelineExecution` → `runPipelineDAGLoop` → `AgentStepRunner` → `PipelineStepAgent` → `executePipelineStep`；`round-control.ts`（retry / fallback / skip / abort） | 现成 |
| 契约 | `context-contract.ts`、`completion-contract.ts`、`contract-verdict-mapping.ts`、`contract-negotiation.ts` | 现成 |
| 判决 | `verdict.ts`（APPROVED / NEEDS_REVISION）、review step、`deerflow-reflect` | 偏文本协议，需升级为 verifier 输出 |
| 确定性检查 | `guardrails.ts` / `guardrail-scan.ts`、`src/infra/ast_utils.ts`、`pipeline-doctor.ts`（L0–L3）、`loop-sync.ts` | 有，但分散 → 需统一 verifier 接口 |
| 证据 / 审计 | `trace.ts`、`trace-entities.ts`、`trace-postmortem.ts`、`observation.ts`、`stage-evaluation.ts`、`trace-drift.ts` | 现成 |
| 可恢复 / 控制面 | `state.ts` checkpoint、`durable-run-store.ts`、`durable-event-log.ts`、`run-control.ts`、`run-query.ts`、`runoff_query_runs` | 现成 |
| 记忆 / 沉淀 | `dream/`、`dreamify/`、trace-grounded memory（`evidenceTraceId`） | 现成（非主线） |
| Provider | `providers/cli.ts`（Claude Code / Codex / Gemini / OpenCode）、`providers/mock.ts` | 现成 |
| 多候选并行（原语） | `src/runtime/race-execution.ts`、`race-finalize.ts`、`race-registry.ts`、`src/core/candidate.ts` | **保留原语，去 race 外壳（改名）** |

## 4. 缺口：成为「可验证基础设施」还差四件事

### 4.1 `Verifier` 第一类抽象（核心）

- 现状：verdict 解析模型文本（`VERDICT: APPROVED`），guardrails、ast_utils、doctor 各管一段，没有统一接口。
- 提案（草案，名字可调）：

```ts
type VerifierResult = {
  verdict: "pass" | "fail" | "inconclusive";
  checks: Array<{
    id: string;
    status: "pass" | "fail" | "skip";
    detail?: string;
    evidenceRefs: string[];
  }>;
  evidenceRefs: string[];
};

interface Verifier {
  id: string;
  run(input: {
    change: { diff?: string; files?: string[] };
    contract: CompletionContract;
    evidence: EvidenceBundle;
  }): Promise<VerifierResult>;
}
```

- 内置 verifier 候选：`syntax`（ast_utils）、`guardrail-scan`、`doctor`、`review-verdict`（模型 verdict 只是 verifier 之一，不是唯一）、未来的 test / build runner。
- 原则：**deterministic first**——确定性优先，LLM verdict 作为普通 verifier 参与，不享受特权。

### 4.2 `EvidenceBundle` 统一 schema

- 现有 trace / observation / contract assertion coverage 各有一套 shape。
- 提案：schema-versioned 的 bundle，字段至少包含 `runId`、`stepId`、`traceId`、`contractAssertions`、`observation`、`checks`、`artifacts`、`provenance`。
- 目的：verifier 能统一消费；可审计、可跨 run 比较。

### 4.3 回放 / 复现（replay）

- 现状：trace 记录完整，但没有「从 trace 重跑 evaluate」的正式入口。
- 目标：给定 trace + evidence bundle，可以重跑 verifier——这是 RSI 里 evaluate 的起点。

### 4.4 runoff ↔ agent-evolution 边界

| | runoff | agent-evolution |
| --- | --- | --- |
| 做 | 执行 + 证据：跑 step、隔离 workspace、跑 verifier、产出 evidence bundle | 改进循环控制面：propose → evaluate → accept、datasets、held-in/held-out、promotion bundle |
| 不做 | propose / accept 决策 | 复制执行逻辑 |
| 接口 | CLI / MCP 跑一次评估，返回 evidence bundle | 消费 bundle 做评估与接受 |

## 5. race 剥离清单（分步，每步独立可回滚）

**已定方向**：保留「同一步多候选并行」作为内部编排原语；对外彻底去 race 概念。

### Phase 1 — 叙事层（文档）

- 重写：`README.md` 首段 / 卖点、`ROADMAP.md` 的 Vision + Positioning 段、`docs/README.md` 索引。
- 取代或归档：`docs/reference/positioning.md`、`docs/reference/race-differentiation-matrix.md`、`docs/reference/race-showcase.md`、`docs/reference/focus-plan.md`、`docs/features/race-mode.md`。
- 示例：`examples/configs/race-demo.config.json`、`examples/configs/race-pr-babysitter.config.json` 重命名或移除。
- `skill/SKILL.md` 的 MCP response contract 段落里 race 相关描述。
- 验收：文档中 race 不再作为产品概念出现（历史归档文档除外）。

### Phase 2 — MCP 工具 surface（公共 API；AGENTS.md：改名需 migration plan）

- 现状：`runoff_race_apply`、`runoff_race_abort`（`src/tools/race.ts`）、`runoff_race_judge`（`src/tools/race-judge.ts`）、`runoff_query_picks`（`src/tools/query-picks.ts`）。
- 方案：新名字（如 `runoff_candidate_select` / `runoff_candidate_abort`）→ 旧工具标 deprecated 并保留至少一版；或在 major 版本里 breaking 删除并写 migration 说明。
- 待定：新工具名 + 兼容策略（见 §8）。
- 验收：`src/index.ts` 注册表更新，文档写清迁移路径。

### Phase 3 — 内部原语重命名

- `src/runtime/race-execution.ts` → 候选并行原语（如 `candidates-execution.ts`）。
- `src/runtime/race-finalize.ts` → `candidate-finalize.ts`；`race-registry.ts` → `candidate-registry.ts`。
- `src/core/candidate.ts` 保留（名字已经是 candidate）。
- 配置字段：`raceFinalize`、`raceEarlyTermination`、`raceBudgetUSD`（`src/core/config.ts`、`config-validate.ts`）→ 新名 + 兼容别名或 migration。
- 状态字段：`pendingRaceTraceId`、`raceCandidates`、`race_candidate_workspace`（`src/core/state.ts`）、`pipeline-runner.ts` 的 `awaiting_judge` 处理。
- 验收：全量测试 + `npm run ci:gates`（含 ipc-sync）。

### Phase 4 — 示例 / 测试 / 文档收尾

- 相关测试、examples、config profiles 的更新。
- 验收：`npm run ci:gates` 全绿。

**建议执行顺序**：1 → 2 → 3 → 4。

## 6. 第一个消费者与成功标准（依据：`docs/research/verifiability-rsi-market-2026-12.md`）

- **第一个消费者：qsp-runner**（PRD → 单测，Java/Maven 确定性证据 + 对抗 reviewer）——命中 execution-based verification 的结论。
- **外部目标：做 harness 迭代 / 评估的团队**（弱 evaluator 瓶颈、holdout / rollback 缺失）。
- **不做**：PR review / eval 平台 / assertion 框架（CodeRabbit / Braintrust / Promptfoo / Inspect 已占）。

**成功标准（可观测，不用 star 数）**

| 层 | 标准 |
| --- | --- |
| L0 可用 | 至少 1 个 hard verifier（命令 exit code）能**拒掉坏输出、接受好输出**（测试或 demo） |
| L1 可验证 | EvidenceBundle schema 落地；≥3 个内置 verifier（syntax / command / contract assertion）；任何 run 可导出 bundle |
| L2 可审计 | 任意 run 能回答：**proven vs not proven**、acceptance authority、evidenceRefs、budgets |
| L3 可回滚 | 被拒绝 / 失败的 run 有正式 rollback 语义（不靠人工 `git checkout`） |
| L4 可消费 | 1 个真实消费者在用（qsp-runner 或外部团队）；有 1 篇外部可引用的说明 |

## 7. 不变的约束（沿用 AGENTS.md）

- IPC 同步：`src/core/ipc.ts` ↔ `scripts/python/task_runner.py`，`npm run check-ipc-sync`。
- MCP 响应契约：`{ error, prefix }` + `isError`；pipeline / race 语义在 JSON 字段里（`status`、`reason`、`cleanupErrors`）。
- `pipeline.config.json` 仍是声明 SoT；worktree / lock / patch 只在 Python 侧。
- mock provider 保留；不引入新 npm 依赖；不重写架构。
- `runoff_race_*` 改名必须有 migration plan（AGENTS.md hard constraint）。

## 8. 决策（调研结论，见 `docs/research/verifiability-rsi-market-2026-12.md` §8）

1. **MCP 工具命名**：`runoff_candidate_select` / `runoff_candidate_abort` / `runoff_candidate_judge`；旧名 deprecated 到下一个 major，写 migration 说明。
2. **内部原语名**：`candidates`。
3. **第一个消费者**：qsp-runner 优先；外部目标 = 做 harness 迭代 / 评估的团队；不做独立 demo 作为终点。
4. **verifier 进 config**：`completion.verifiers`（hard command / soft rubric / human），与现有 completion-contract 衔接。
5. **positioning.md**：原地重写 + 旧 race 文档归档 `docs/history/`。
6. **用词**：不叫「meta-harness」（Omnigent 已占）；叙事从「verifier」上移到「**可证明的改进循环**」（evidence / acceptance authority / holdout / rollback / criteria snapshot）。
7. **可直接借用的已内建原语**（Anthropic 已验证）：verification stamp、commit gate（observe→enforce）、changes can't modify own checks、separate grader context、rubric-as-markdown、judge 失败 ≠ 不达标。
