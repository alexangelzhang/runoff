# 迁移说明：race 命名 → candidate 命名（R6）

> 状态：已实施（向后兼容一个 major）· 2026-12-28
> 依据：[`docs/design/tech-design-verifiable-orchestration.md`](../design/tech-design-verifiable-orchestration.md) §9 ·
> [`docs/design/reposition-verifiable-orchestration.md`](../design/reposition-verifiable-orchestration.md)
>
> runoff 的新定位是「可验证的多 agent 编排基础设施」。"race"（赛马）是早期产品叙事，
> 现在只保留为**内部的多候选并行原语**（candidate-parallel）。本迁移把对外可见的名字
> 从 `race*` 改为 `candidate*`，**旧名在下一个 major 之前继续可用**（deprecated）。

## 1. MCP 工具改名

| 旧名（deprecated，仍注册） | 新名（推荐） | 行为 |
| --- | --- | --- |
| `runoff_race_apply` | `runoff_candidate_select` | 选定候选并应用到源仓库（原 `applyRaceSession`） |
| `runoff_race_abort` | `runoff_candidate_abort` | 放弃全部候选并清理工作区（原 `abortRaceSession`） |
| `runoff_race_judge` | `runoff_candidate_judge` | rubric 打分并排序候选（原 `runoff_race_judge`） |
| `runoff_query_picks` | `runoff_query_candidates` | 查询候选选择历史 / 胜率统计 |

- 新旧名字**同时注册**在同一个 MCP server 上，handler 共用同一实现；
- 旧名的 description 标注 `[deprecated — use <new name>]`；
- 迁移方式：把 host agent / 配置文件 / prompt 里的旧工具名替换为新名即可，参数 schema 不变。

## 2. 内部原语文件改名

| 旧文件 | 新文件 |
| --- | --- |
| `src/runtime/race-execution.ts` | `src/runtime/candidates-execution.ts` |
| `src/runtime/race-finalize.ts` | `src/runtime/candidate-finalize.ts` |
| `src/runtime/race-registry.ts` | `src/runtime/candidate-registry.ts` |

- 导出符号（`executeProviderRace` / `applyRaceSession` / `RaceCandidateSnapshot` 等）**不变**，只是文件路径改名；
- 迁移方式：改 import 路径；旧路径在 R6 中直接删除（未随版本发布 re-export shim；本仓库内部无外部消费方）。

## 3. 配置字段改名（`pipeline.config.json`）

| 旧字段 | 新字段 | 备注 |
| --- | --- | --- |
| `orchestration.raceBudgetUSD` | `orchestration.candidateBudgetUSD` | 并行候选的 USD 预算 |
| `orchestration.raceEarlyTermination` | `orchestration.candidateEarlyTermination` | 首个可用候选后中止其余候选 |
| `runtime.raceFinalize` | `runtime.candidateFinalize` | `"defer" \| "auto-pick"` |

- **两个名字都接受**：新名优先，旧名仍生效；使用旧名且未设新名时校验阶段打 `deprecated` warn；
- 校验规则与旧字段一致（预算为正数 / 布尔 / `"defer"|"auto-pick"`）；
- 迁移方式：把配置里的旧字段改名为新字段后重新校验（`runoff config validate`）。

## 4. 状态字段与 checkpoint

| 旧状态字段（v4 checkpoint） | 新状态字段（v5 checkpoint） |
| --- | --- |
| `pendingRaceTraceId` | `pendingCandidateTraceId` |
| `raceCandidates` | `candidateSnapshots` |

- `CHECKPOINT_SCHEMA_VERSION` **4 → 5**；
- 读到 **v4** checkpoint 时**只读放行**：加载时把旧字段映射到新字段（`pendingRaceTraceId` → `pendingCandidateTraceId`、`raceCandidates` → `candidateSnapshots`），下一次 `saveCheckpoint` 按 v5 落盘；
- v3 与 v4 均可读；v1/v2 以及未带 schemaVersion 的 checkpoint 仍被拒绝（与既有规则一致）；
- 迁移方式：无需手工改 checkpoint —— 用新版 resume 一次即可自动升级为 v5。

## 5. 示例配置

- `examples/configs/race-demo.config.json` → `examples/configs/candidate-demo.config.json`
- `examples/configs/race-pr-babysitter.config.json` → `examples/configs/candidate-pr-babysitter.config.json`
- 示例里的旧字段（`raceFinalize` / `raceBudgetUSD` / `raceEarlyTermination`）同步改为新字段名。

## 6. 文档与技能

- `skill/SKILL.md`、`README.md`、`AGENTS.md`、`docs/guides/*` 的工具名与字段名同步为 candidate 命名（新名为主，旧名在迁移说明里保留）；
- `docs/history/*` 与 `docs/design/*` 为历史/设计文档，保留 race 命名的历史表述，不改写历史。

## 7. 时间线

| 版本 | 行为 |
| --- | --- |
| 当前（R6 起） | 新旧工具名并存；新旧配置字段并存；checkpoint v4 只读放行 → 写 v5 |
| 下一个 major | 移除 deprecated 的旧 MCP 工具名、旧配置字段与 v4 checkpoint 兼容读取 |
