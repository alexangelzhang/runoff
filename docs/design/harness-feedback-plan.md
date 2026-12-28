# 规划：Harness 反馈与对比（H1–H4 + D5–D7）

> 状态：**draft**（2026-12-28）· 版本 v1 · 待技术方案（`harness-feedback-tech-design.md`）与审核
>
> 依据：harness²（google-research/harness2，arXiv 2610.14224）+ AutoHarness 解读（知乎专栏
> `p/2016839356833341880`）的借鉴消化；前置文档
> [rebuild-plan-verifiable-orchestration.md](rebuild-plan-verifiable-orchestration.md) /
> [tech-design-verifiable-orchestration.md](tech-design-verifiable-orchestration.md)（R0–R6 已落地）。

## 0. 背景与动机

两篇外部工作给了我们两条需求侧证据：

- **AutoHarness**：让 LLM 自己写"规则检查代码"（harness）包裹模型——小模型 + 代码校验 > 大模型裸跑；
  关键闭环是 **verifier 失败（非法动作）→ 警告回灌 → 模型重试**。
- **harness²**：harness = 围绕模型的系统（system prompt / guardrails / memory / tool guidance /
  subagents / skills / scripts / plugins）；task-level 递归靠 **contrastive Propose–Probe–Compose**
  （没有 ground-truth verifier 也能用多次执行的行为对比改进 harness），harnessing-level 把
  adopted harness + evidence-supported lessons 沉淀下来。

runoff 的定位是**可验证的多 agent 编排基础设施**：已有 Verifier 抽象、Acceptance 分级、EvidenceBundle、
CriteriaSnapshot、re-evaluate、rollback 与 candidate-parallel 原语（R0–R6）。对照下来缺的恰好是四块
"闭环/对比"能力，以及三块文档补齐：

| 编号 | 项 | 类型 | 来源 |
| --- | --- | --- | --- |
| H1 | verifier 失败反馈闭环（`verificationFeedback` 回灌下一轮） | 实现 | AutoHarness Action-Verifier / harness² probe 反馈 |
| H2 | EvidenceBundle `provenance.harnessSnapshot` + `harnessVersion` | 实现 | harness² harness 可复现对比 |
| H3 | candidate 对比（contrastive evidence） | 实现 | harness² contrastive compose |
| H4 | 候选选择 bandit 可选策略 | 实现 | AutoHarness tree search + Thompson sampling |
| D5 | Critic/Refiner 归属（`failedAssertionIds` / `affectedVerifierId`）说明 | 文档 | AutoHarness「改对该改的函数」 |
| D6 | 评测隔离（网络限制 / protectedPaths / 不暴露 grading criteria） | 文档 | harness² 「网络不受限会泄漏 rubric」告警 |
| D7 | harness 8 组件术语对齐自查表 | 文档 | harness² harness 组件清单 |

## 1. 目标与成功判据

### H1 — verifier 失败反馈闭环

- **做什么**：run-level / step-level 的 verifier 失败时，把**具体失败**整理成结构化
  `verificationFeedback`（verifierId、checkId、verdict、detail 截断、exitCode、`evidenceRefs`），
  写入 `PipelineState`（可进 checkpoint），并在**下一轮** generator/review prompt 注入
  `## Verification Feedback (round N)` 段；成功/新 round 后清理。
- **为什么**：当前 hard verifier 失败只会把 run 推成 `failed` / `rejected`，失败细节只在
  `verifierResults[].checks[].detail` 里，没有回到模型的输入；AutoHarness 的实验说明回灌重试
  是这套机制真正收敛的原因。
- **成功判据**：
  1. hard verifier 失败 → 下一轮 prompt 文本包含 `## Verification Feedback` 与具体 `detail` /
     `exitCode` / `evidenceRefs`（长度截断），不含密钥（走 `redactSecretsInText`）；
  2. verifier 通过或新一轮成功后 feedback 清空；无 verifier 配置时行为完全不变；
  3. loop-control 指纹纳入 feedback，不会把「同样的失败」误判为无进展以外的状态；
  4. 新增测试覆盖 + 全套 `npm run ci:gates` 绿。

### H2 — harness 快照 / 版本

- **做什么**：`EvidenceBundle.provenance` 增加 `harnessSnapshot`（configHash、criteria 摘要、
  verifier ids/types、rubric 摘要、prompt/guardrails 关键位）与 `harnessVersion`（快照的稳定 hash）；
  由 `pipeline-mcp-run` 写 bundle 时填充；`rebuildEvidenceBundleFromTrace` 尽力重建。
- **为什么**：harness² 的对比前提是"知道两次运行用的是哪一版 harness"；我们已有 `criteriaSnapshot`，
  但 `provenance.harnessVersion` 目前是**无人写入的字段**。
- **成功判据**：相同 config 两次 run → 相同 `harnessVersion`；改 config（verifier/rubric/guardrail 等）
  → 变化；bundle JSON 中出现 `harnessSnapshot` / `harnessVersion`；老 bundle 读取不报错。

### H3 — candidate 对比（contrastive evidence）

- **做什么**：候选并行（candidate-parallel）场景下，产出结构化的候选对照 `candidateContrast`：
  每个候选的 provider、diffStat/patchRef（如有）、verifier verdict/checks 摘要、rank/score（如有）、
  winner 标记。写入 EvidenceBundle（`candidates?` / `candidateContrast?` 字段选型由技术方案定），
  `runoff evidence` 可见。
- **为什么**：harness² 的 compose 依赖「多次执行之间的行为对比」；我们现在只存 winner 的 patch 与
  picks 记录，候选之间的 diff 证据散落在 candidate session 里。
- **成功判据**：≥2 候选的 fixture → bundle / evidence CLI 输出含对比数组（候选数、verdict、
  winner 一致）；单候选或非候选 run 时字段缺省不报错。

### H4 — 候选选择 bandit 可选策略

- **做什么**：`runtime.candidateSelection?: "human" | "judge" | "bandit"`（默认 `human`，保持现状）。
  `bandit` 用 `~/.runoff/picks/picks.jsonl` 里的 provider 历史（`PickEntry`）建 Beta 分布做
  Thompson sampling，给出候选排序/推荐；无历史时回退到顺序/现有 judge；确定性可测（可注入 seed 或
  纯函数 rank 计算）。
- **为什么**：AutoHarness 用 Thompson sampling 在候选之间做探索-利用；我们已有 picks.jsonl +
  `buildStats`（win rate），但选择仍是 human / rubric judge 两种。
- **成功判据**：`bandit` 策略纯函数可单测（给定 picks 与候选 → 排序）；`human` 默认行为不变；
  非法值被 `validateConfig` 拒绝；`picks.jsonl` 缺失/损坏不抛错。

### D5–D7 — 文档级

- **D5**：在 verifier 指南/文档中写明「verifier check 失败如何归因」：contract-assertion 的
  `failedAssertionIds`（`assertion` id 列表）与 `affectedVerifierId`（哪个 verifier 该负责修复），
  以及 review 反馈里的指向写法（不改行为，仅约定 + 说明）。
- **D6**：在 `docs/guides/`（或 `docs/architecture/`）加「评测隔离」小节：跑评测/评分时限制
  executor 网络、`completion.protectedPaths` 保护 `pipeline.config.json` 等、不要暴露 grading criteria。
- **D7**：在定位/参考文档加入 harness² 的 8 组件对照自查表（system prompt / guardrails / memory /
  tool guidance / subagents / skills / scripts / plugins → runoff 的对应物），并列出 gap。

## 2. 明确不做

- 不做 benchmark runner（JobBench / LAB / WorkBuddy-Bench）；
- 不把 harness 优化器（Propose–Probe–Compose / tree search）搬进 runoff（属于 `agent-evolution`）；
- bandit 只作为**可选**策略，不改变默认 `human` 选择；
- 不改变 Acceptance / CommitGate / R0–R6 的默认语义与数据格式（只做加法）；
- 不加 npm 依赖、不改 IPC 协议、不在 TypeScript 里碰 git/worktree。

## 3. 排序与依赖

| 顺序 | 项 | 依赖 | 规模 | 风险 |
| --- | --- | --- | --- | --- |
| 1 | H1 verifier 反馈闭环 | `pipeline-runner` / `prompt.ts` / `run-state-store` / `observation` | M | 需回归：无 verifier 时 prompt 不变 |
| 2 | H2 harness 快照/版本 | `evidence-bundle` / `pipeline-mcp-run` / `criteria-snapshot` | S | hash 稳定性（canonicalJson） |
| 3 | H3 candidate contrast | `candidate-finalize`/`candidate-registry` / `evidence-bundle` / `pipeline-mcp-run` | M | 需拿到候选 session 数据；有/无候选两路径 |
| 4 | H4 bandit 选择 | `query-picks`（可共享 loadPicks/stats）/ `candidate-finalize` / `config` / `config-validate` | S-M | 默认行为保持不变；确定性测试 |
| 5 | D5–D7 文档 | 无 | S | — |

## 4. 不变量（必须遵守）

1. 无 `completion.verifiers` / 无 candidate 相关配置时，行为与现状完全一致（纯加法）。
2. 证据仍要脱敏（`redactSecretsInText`），`verificationFeedback` 的 detail 也走脱敏。
3. 不新增 npm 依赖；不改 `src/core/ipc.ts`（无需 `check-ipc-sync`）。
4. git/worktree/lock 逻辑仍在 Python（`workspace_manager.py`）；TS 只委托。
5. `PipelineState` / checkpoint 只做可选字段或兼容读取，`CHECKPOINT_SCHEMA_VERSION` 如有变更需给出 v4/v5 读取兼容。
6. 所有新行为有单元测试；`npx tsc --noEmit` 与 `npm run ci:gates` 全绿。

## 5. 验收清单（DoD）

- [ ] H1：verifier fail → 下轮 prompt 含 `## Verification Feedback`（含 detail/exitCode/evidenceRefs，
      截断+脱敏）；成功后清理；无配置不变；测试 + ci:gates 绿。
- [ ] H2：bundle 出现 `provenance.harnessSnapshot` / `harnessVersion`，同 config 稳定、改 config 变化。
- [ ] H3：≥2 候选 → bundle 含 candidate contrast（provider / verdict / winner）；单候选/无候选不报错。
- [ ] H4：`runtime.candidateSelection` 校验 + `bandit` 纯函数排序（Thompson 采样）+ 默认 human 不变。
- [ ] D5–D7：文档落地并加入 docs/README 索引（按需）。
- [ ] `npx tsc --noEmit` 通过；`RUNOFF_HOME=/tmp/runoff-ci-home npm run ci:gates` 全绿；提交并推送 main。
