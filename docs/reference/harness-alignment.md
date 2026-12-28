# Harness 对齐参考：组件自查、verifier 归因与评测隔离

> 状态：2026-12-28 · 对应技术方案 [`docs/design/harness-feedback-tech-design.md`](../design/harness-feedback-tech-design.md)（H1–H4）
> 以及其 D5–D7 文档级条目。
> 来源：harness²（google-research/harness2，arXiv 2610.14224）与 AutoHarness（知乎专栏解读）。

## 1. H1–H4 行为速查

| 能力 | 入口 | 说明 |
| --- | --- | --- |
| H1 verifier 失败反馈 | 自动 | step-scoped verifier 失败 → `PipelineState.verificationFeedback` → 下一轮同 step 的 generate prompt 里出现 `## Verification Feedback`（`<verification_feedback>` 数据块，含 verifierId/checkId/detail/exitCode/refs，截断 + 脱敏 + 指令中和）。仅当 `feedback.round === 当前 round − 1` 且 step 同名才注入；该 step verifier 通过后清除。run-level verifier 的失败同样写进 state/observation/evidence，但不注入 prompt。 |
| H2 harness 快照 | `EvidenceBundle.provenance.harnessSnapshot` / `harnessVersion` | 结构化 harness 视图（verifiers 按 id 排序、hasRubric、protectedPaths 排序、commitGate、candidateFinalize、candidateSelection、criteriaHash、configHash）。`harnessVersion = sha256(canonicalJson(snapshot)).slice(0,16)`；不含 command 文本/路径/时间戳。 |
| H3 candidate 对比 | `EvidenceBundle.candidateContrast` + `~/.runoff/evidence/<traceId>.candidates.json` | 候选并行会话在 apply/abort 时写入：每候选 providerName/filesModified/diffStat/hasPatch/isWinner，有 `patchText` 的候选写 `<traceId>.candidate-<i>.patch` + sha256；`winnerIndex/winnerProvider` 仅 applied 时有。决策后会回写已存在的 bundle。 |
| H4 bandit 选择 | `runtime.candidateSelection: "human" \| "bandit"`（默认 `human`） | `bandit` 仅在 `runtime.candidateFinalize: "auto-pick"` 同时配置时生效：用 `~/.runoff/picks/picks.jsonl` 的 provider 胜负历史做 Thompson 采样（β 分布 α=wins+1、β=losses+1，clamp ≥1）。`defer`（默认）仍暂停 `awaiting_judge`，不会自动改 repo。 |

## 2. D7 — harness 8 组件对照自查表

harness² 把「模型外面的一切」归成 8 个可编辑组件。runoff 对应物如下（`全` / `部分` / `无`）：

| harness² 组件 | runoff 对应物 | 状态 | 备注 |
| --- | --- | --- | --- |
| system prompt | `src/prompts/*`、`src/pipeline/prompt.ts`（`buildGeneratePrompt` / `buildReviewPrompt`）、`src/orchestration/step-strategy.ts` | 全 | role 化（generator/reviewer）；`harness-role.ts` 做角色隔离 |
| guardrails | `src/orchestration/policy.ts`、`approval.ts`、`guardrails.ts`、`guardrail-scan.ts`；`src/verification/builtin/guardrail-scan.ts`；`completion.protectedPaths` | 全 | 执行前 Policy→Guardrails→Approval；`protectedPaths` 硬失败 |
| memory | `src/memory/*`（pipeline-memory / dream-*）、`globalKnowledge`、`Dreamify` retune | 全 | 跨 run 记忆 + picks 驱动的检索权重调整 |
| tool guidance | `src/tools/*`（MCP 工具）、`skill/SKILL.md`、`src/orchestration/agent-tools.ts` | 部分 | 工具清单由宿主注入；`useAgentTools` 仍是实验性 |
| subagents | pipeline steps、`src/orchestration/agent.ts` / `registry.ts` / `capability-routing.ts`、candidate-parallel（`candidate-finalize.ts`） | 全 | 每 step 可路由/回退到不同 provider |
| skills | `skill/SKILL.md`（runoff 给宿主 agent 的使用说明）；无常驻 skill 注册表 | 部分 | skills 归宿主（宿主自己的 skill 系统）管理 |
| scripts | `scripts/python/task_runner.py`、`workspace_manager.py`、`scripts/ts/*`；verifier `type: "command"` | 全 | 命令型 verifier 即「可执行约束脚本」 |
| plugins | `src/providers/*`（openai / cli / mock）、`src/index.ts` 的 MCP server 集成 | 部分 | provider 可扩展；无插件市场式发现 |

**gap 提示**（不阻塞当前范围）：`skills` 无常驻注册表、`plugins` 无发现机制、`tool guidance` 的 agent-tools 仍实验性。

## 3. D5 — Critic / Refiner 归属约定

AutoHarness 的经验：失败反馈要能指明「该改哪一段」，否则 Critic/Refiner 会改错函数。runoff 的约定（仅约定，不新增字段）：

- **`affectedVerifierId`** = 失败 `VerifierResult.verifierId`（哪个 verifier 负责）；
- **`failedAssertionIds`** = `checks[].id` 里 `status !== "pass"` 的 id 列表。对 `contract-assertion`
  verifier，check id 就是 contract assertion id（如 `ac-1`），因此可直接得到失败的断言 id；
- H1 的 `verificationFeedback.items[]` 已带 `verifierId` / `checkId` / `verdict` / `detail` / `exitCode` /
  `evidenceRefs`，与上面的推导一致：

```ts
const failed = verifierResults
  .filter((r) => r.verdict === "fail" || r.verdict === "inconclusive")
  .map((r) => ({
    affectedVerifierId: r.verifierId,
    failedAssertionIds: r.checks.filter((c) => c.status !== "pass").map((c) => c.id),
  }));
```

- review 反馈里的指向写法建议：`[verifier:<verifierId>][check:<checkId>] <what> — expected …, got …`；
- 注意：`review-verdict` 是 soft verifier（`kind: "llm"`），永远不单独构成 hard accept/reject。

## 4. D6 — 评测隔离

harness² 的告警：executor 的网络不受限时，跑评测会读到 benchmark 的答案与评分标准。
runoff 侧的对策与现状：

1. **executor 网络**：runoff 不提供网络沙箱（provider CLI 子进程继承宿主网络）→ 跑评测/评分任务时
   在 host / 容器 / provider 层限制出网（例如只允许需要的 registry/API 域名）。不要在评测场景给
   executor 开放全出网或代理。
2. **`completion.protectedPaths`**（R3）：把 `pipeline.config.json`、评测脚本、rubric 文件等列入
   `protectedPaths`；生成 diff 触碰即触发 synthetic hard verifier fail（`PROTECTED_PATHS_VERIFIER_ID`）。
3. **不要把 grading criteria 放进被评对象的输入**：rubric 只通过 `completion.rubric` 进入
   review/grader prompt（`buildReviewPrompt` → `## Rubric`），`buildGeneratePrompt` 不包含 rubric；
   评测用的断言/评分细则不要写进 spec / context / knowledge。
4. **holdout**：当前没有独立 holdout 机制（R3 设计用 `protectedPaths` 取代）；如需要"隐藏测试集"，放在
   仓库外并在 host 侧评测。
5. 证据侧：H2 的 `harnessSnapshot` 不含 command 文本、路径、时间戳；`EvidenceBundle` 会整体做
   secret 脱敏（`redactSecretsInText`），但 verifier 输出（`checks[].command`、`detail` 等）仍保留
   —— 需要更严格时在 host 侧过滤。
