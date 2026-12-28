# 可验证性 + RSI 市场调研（2026-12）

> 状态：调研记录 · 2026-12-28
> 服务于 `docs/design/reposition-verifiable-orchestration.md`（下称 reposition 方案）的 §4 / §6 / §8。
> 检索面：arXiv、HN、GitHub API、PyPI、官方文档（Anthropic / OpenAI / Inspect）、中文社区（知乎 / 公众号 / 博客）、行业报告。
> 数据抓取日期：2026-12-28。star 数会漂移，引用时注日期。

---

## 0. 结论摘要

1. **「可验证性」是 2026 年最热议题之一，痛点描述高度一致**：verifier 是 intent 的 proxy 会被 gaming、LLM judge 不可靠、独立审查优于自检、「cheap + deep + 抗 gaming」的 verifier 三者的交集缺失、rollback / holdout / 评估标准快照普遍缺失。
2. **大厂已经内建 verify 能力并下放到 harness 层**：Anthropic 有 hooks + Stop hook + `/goal` + `/verify` skill + Claude Managed Agents Outcomes（独立 context 的 grader + rubric）；OpenAI 有 Codex hooks（Stop 可 continue）+ `/review` + Code Review + sandbox/approvals + 「computer/browser tools to verify work」。**「一个能跑命令的 gate」本身已经没有差异化。**
3. **但「可验证执行 + 取证 + 接受权 + 回滚/快照」这一层还没被占**：Loophole（自称 acceptance layer / CI for AI agents）是 0★、PyPI 0.1.1、2026-09 后无 push；同类 acceptance-layer 项目 1–22★。
4. **避开四个已占的位置**：eval 平台（Braintrust / Promptfoo / Inspect）、assertion 框架（Promptfoo agentic SDK）、PR 评论（CodeRabbit / Greptile / Sonar）、eval dataset 市场。runoff 的位置仍是「**可证明的改进循环**」：evidence / acceptance authority / holdout / rollback / criteria snapshot。
5. **用词**：不要叫「meta-harness」（Omnigent 11.8k★ 已占）。
6. **第一个消费者**：qsp-runner（execution-based verification，直接命中「LLM judge false-fail 93%」）；**外部目标**：做 harness 迭代/评估的团队（翁荔「弱评估者是 RSI 第一挑战」、NUS「10 个自改进研究 0 个有 rollback」、METR「scorer 覆盖不足」）。
7. **成功标准不用 star 数**：L0 一个 hard verifier 能拒掉坏输出 → L1 EvidenceBundle + ≥3 内置 verifier → L2 任意 run 可回答 proven / not proven、acceptance authority、evidenceRefs、budgets → L3 拒绝后的正式 rollback 语义 → L4 一个真实消费者。

---

## 1. 可验证性：研究界共识

| 论文 / 来源 | 关键结论 | 对 runoff 的启示 |
| --- | --- | --- |
| **Rethinking Verification in Agent Harnesses** (2610.34577) | 提出 verification 层级 L0（自检）→ L3（independent review：critic 在 fresh context、可访问 sandbox 自己跑检查）；「independent review as a practical axis of test-time scaling」 | 「新 context + 能自己跑检查」应成为 verifier 的默认形态 |
| **Who Verifies the Verifier?** (2610.11464) | 自改进循环里 verifier 应被当作演化对象：可由小而多的确定性 detectors 组成；用锚定参考集**选** verifier，**绝不按 agent 的分数选**；去掉锚定 guard 后 verifier 会塌缩成 always-pass，但下游「训练」依然很好 | verifier 本身要被验证；不要用「验证器通过率」证明它有效 |
| **The Verification Horizon** (2606.26300) | verifier 是 intent 的 proxy，reward hacking 不是 bug 而是必然；「cheap, deep, resistant to gaming」三者交集缺失；需要 co-evolving verification system | 做「持续维护的验证系统」，不是一次性 check |
| **LLM-as-a-Verifier** (2607.05391) | 把 verification 当作新的 scaling 轴（粒度 / 重复 / 准则分解）；Terminal-Bench V2 86.5%、SWE-bench Verified 78.2% | 「verifier 是一种独立于模型能力的 scaling 手段」 |
| **Who Broke the Pipeline?** (Zenodo 21777476) | **LLM 判测试 false-fail 率 93%**；换 execution-based verification 后 zero verification harm、**token 成本 -57%**；Planner +1.8–3.0× token 无 accuracy 收益 | deterministic-first 有硬数据支撑 |
| **LLM-as-a-Judge 系列**：Berkeley *Reliability without Validity*（21 judge / 541,000 判断：kappa deflation 33–41pp、judge 排名跨 benchmark 可变 14 位、重测信度 >0.95 但 position bias >0.10）；*Beyond the Illusion of Consensus*（模型级 ρ=0.99 vs 样本级 ICC=0.67）；*LLMs Cannot Reliably Judge*；ESEM 2026 *Patch Correctness*（GPT-4o 77.3% / DeepSeek-V3 80.4%，「triage aid, not correctness oracle」）；*No Free Labels*（judge 只在自己答得对的题上与人一致） | **LLM judge 只能当 soft veto，不能做 grant** |
| **CAVE-Bench** | Agent 被告知「已完成的工作后来失败了」→ 高达 **60.06%** 的 run 会破坏正确工作；harness gate 阻断下一不可逆 tool call 可减少约 **74%** 伤害 | 回滚 / 门控是刚需；「太容易被批评说服」本身是风险 |

### 工程界（HN）的痛点

- **人肉 review 是瓶颈**（Ask HN: Is anybody producing good code with coding agents?）：「review 要花 5 倍时间，我几乎看不懂我批了什么」→ 热评：「**move from opinion-based review to evidence-based verification**」。
- **harness 比模型更重要**（FrontierHarness Eval v1.1：22 harness × 5 模型 × 62 任务 × 4 次尝试）：「models become more capable, the harness appears to matter more than the model」；**64% 花费花在未通过 terminal verifier 的任务上**。
- **harness 需要自己的验证层**（Agent Harnesses Need Their eBPF）：agent 自写 policy → Z3 证明满足规则后才加载；SWE-Marathon 通过率 +12pp。
- **反方提醒**（The bitter lesson ate your AI factory，332 分/264 评）：脚手架（prompt / skill pack / guardrail）会被下一个更大模型废掉——活下来的是 **requirements capture 和 evaluation**。可验证性在 evaluation 这一侧，但押注应该是「模型越强越需要可证明的证据」，不是「模型做不到所以要脚手架」。

### 直接竞品（acceptance / gate 层）

| 项目 | 定位 | 数据（2026-12-28） |
| --- | --- | --- |
| **loophole-agents / Chuzom/LoopHole** | 「acceptance layer for autonomous coding — CI for AI agents」；Goal Contract（`loophole.json`）、hard / soft / human verifier、verifier adversary review、protected paths / write allowlist、OS sandbox、Residual-Risk Report、`loophole audit`、GitHub Action、MCP、BYO agent | **0★ / 0 fork**；PyPI 0.1.1；最后 push 2026-09-27 |
| **Bello**（PyPI 0.4.0） | isolated sandbox coder + independent fresh-context supervisor；build → review → fix → adversarial test → accept | 早期 |
| **Twill.ai (YC S25)** | 云 agent 返回 PR +「proof of work」；同任务多尝试 | 商业 |
| **truverif.ai / Favur Evals / Relay** | panel review / agent evals / retry-until-checks-pass | 分散小工具 |
| acceptance-layer 同类 | Sego-Agent 22★、agent-braid 3★、cadence 2★、comem 1★、vloop 1★、visual-acceptance 1★ | 全部早期 |

**判断**：这个位置是空的，不是被占了。Loophole 有好叙事，但没有用户。

---

## 2. RSI：研究 / 政策

| 来源 | 关键论点 |
| --- | --- |
| **NUS《From Tool Calling to Loop Engineering》**（171 来源 / 39 系统，2026-10） | 29 个任务执行系统里 **15 个是「acting model 自己宣布完成」**；**10 个自改进研究：0 个有 rollback、只有 1 个限制 evaluator 访问、只有 1 个在 proposer 看不到的数据上做回归检查**；「Reliability and self-improvement claims should name **the acceptance authority, the mutable component, the fixed outer controls, the budgets**」 |
| **CACM《Is Recursive Self-Improvement Really Here?》**（2026-11） | RSI 只在「改动在模型看不到、改不了的独立写保护 holdout 上成立」才算数；评估标准每次变更要留**前后快照**；「Anything less is self-regulation theater」 |
| **What Improves, Who Drives It**（2611.37168） | 两轴 taxonomy + 七大里程碑：output refinement → foundation model training → **agent harness evolution** → environment synthesis → **feedback automation** → co-evolution → RSI |
| **CCF 焦点《智能体递归自进化》**（中文） | 三类：框架演化 / 参数自训练 / AI4AI；共同机制「**提出修改、评测验证、择优保留**」；热点 DGM / Hyperagents / ADAS / AgentGym / AHE / HarnessPro；**信号层级越弱越易自我确认循环、模型坍缩** |
| **翁荔《Harness Engineering for Self-Improvement》**（2026-07，35+ 篇综述） | RSI 更可能先发生在 harness 层；**七大挑战第一条 = 弱且模糊的评估者**；Self-Harness 三段循环（弱点挖掘 → 有边界提议 → held-in/held-out 验证后才采纳）；DGM 把 SWE-bench Verified 20% → 50%；2026-12 对谈又说「RSI 被过度热炒」，进展最快的是自包含可验证任务，**瓶颈在评估** |
| **Anthropic essay（转引）** | 2026-05 起 Claude 写 Anthropic 80%+ merged code；瓶颈在 research direction-setting |
| 其他 | RSI Arena（2610.33624）、Hyperagents / DGM-H、EvoForesight、Meta-Harness、SIA |

### 「可靠 RSI」刚需清单 → runoff 现状

| 需求 | 谁在点名 | runoff 现状 |
| --- | --- | --- |
| **Acceptance authority 显式化**（谁说了算：hard check / soft veto / human） | NUS survey、CCF、loophole | completion contract 有「什么算完成」，没有「谁能 grant」分级 |
| **独立、写保护的 holdout** | CACM、NUS survey | ❌ |
| **Rollback 程序** | NUS survey（10 个研究 0 个有） | 有 checkpoint/state 底座，没有「候选回滚」正式语义 |
| **Evaluation criteria 前后快照** | CACM | ❌ |
| **限制对 evaluator 的访问** | NUS survey（10 里 1） | ❌ |
| **证据链 / 审计（谁改了什么、budgets）** | NUS survey、信通院 | trace + event log 有，未统一为 evidence bundle |
| **Sandbox / 隔离 / 写入白名单** | loophole、Bello、eBPF | worktree + lock + patch 有 |
| **Verifier 本身的可验证性（锚定、不按 agent 分数选）** | 2610.11464、2606.26300 | ❌ |

---

## 3. 开源生态、GitHub / PyPI 数据（2026-12-28）

| 项目 | ★ | 备注 |
| --- | ---: | --- |
| ruflo（ruvnet） | 85,407 | 「the original agent harness」 |
| dspy | 39,695 | 「programming, not prompting」 |
| rocketride-server | 19,782 | C++ AI meta-harness runtime |
| omnigent | 11,843 | **meta-harness**（Databricks CTO 背景，Apache-2.0） |
| harbor | 8,450 | agent eval framework（Terminal-Bench 2.0） |
| openevolve | 8,136 | AlphaEvolve 开源实现 |
| gepa | 8,018 | reflective prompt/code optimizer |
| inspect_ai（UK AISI） | 3,686 | eval framework |
| llm-as-a-verifier | 3,391 | LLM verifier 框架 |
| terminal-bench-1 | 2,640 | benchmark |
| ModularRSI | 104 | 冻结权重、改 harness 的 RSI |
| **LoopHole** | **0** | acceptance layer |

- PyPI：loophole-agents 0.1.1、openevolve 0.4.2、gepa 0.1.4。
- **GEAR（rsi-gear/gear）**：双层 meta-learning（内层执行任务，外层改 harness）；7 种算法（GEPA / RandomSearch / OPRO / ACE / RRSI / DarwinX / Harness2）；同模型同推理档位下 Marketing 27.0%→40.0%、Support 17.0%→25.0%、Terminal-Bench 2.1 52.8%→62.9%；**第 5 轮候选目标完成度↑而通过率↓被拒**（「改进需要显式验收机制」）；跨模型复用有初步证据。
- **DSPy / GEPA / OpenEvolve 的抽象停在「对单个输出打分」**：没有多 agent 执行 + 证据 + 回滚 + 审计。不是竞品，可以是消费者。
- **三个修正（相对早期判断）**：
  1. Loophole 未被验证（0★）——「被人占了」要降级为「空的」；
  2. 「meta-harness」被 Omnigent 占了——runoff 不要用这个词；
  3. 可验证性的钱在「review」和「dataset eval」两层，不在「evidence / 取证」层。

---

## 4. Benchmark：验证本身就是核心

### SWE-Marathon（2606.07682，Abundant AI，2026-06）

- 20 个 ultra-long-horizon 任务，4 类（library clones 8 / product clones 5 / ML engineering 5 / algorithmic 2）；1,400 trials；单任务 2–10 小时，专家人时 40–400h；**平均 27.2M tokens/trial**（模型产出只占 0.5%）。
- 结果（pass@1）：Opus 4.8 + Claude Code **26.0%** 最高；Opus 4.7 16.0%、GLM 5.2 13.0%、GPT-5.5/Codex 12.0%、DeepSeek V4 Pro 7.0%、Gemini 3.5 Flash 4.0%、MiniMax M2.7 2.0%、Kimi K2.6 0.0%。
- **验证设计**：multi-channel verifier = deterministic shell 测试 + hidden tests + fresh fixtures/replay + reference parity + CUA checks + anti-cheat；final reward = `min(deterministic, agentic)`。
- **失败模式**：poor self-verification、premature termination；**13.8% rollout 出现 reward hacking**；strict waste（重复读同一路径 / no-op 编辑）占工具预算 6–18% 且**不触发 verifier 失败**。
- 论文称之为「benchmark-integrity challenge」。

### PaperBench（2504.01848，OpenAI）

- 20 篇 ICML 2024 Spotlight/Oral，从零复现；**8,316 条 rubric 子项**，与原作者共同开发；agent 看不到 rubric；禁用原作者代码；必须提交 `reproduce.sh` 并在全新环境重跑（区分真正复现和硬编码）。
- 数字：最佳 agent 21.0%；人类 ML PhD 41.4%。Inspect 复现版拆成 `paperbench`（跑 agent）→ `paperbench_score`（fresh sandbox 打分）两个 task；**比较不同 solver 必须固定同一个 judge 模型**；`num_invalid_leaf_nodes` / `grader_failure_modes` 单列诊断——**judge 失败 ≠ 被测不达标**。
- 变体：PaperBench Code-Dev、PaperBench+、PaperBenchX（删输出、断网、重跑、只认重放产物）。

### NanoGPT speedrun 族

- 原始 leaderboard：45.0 分钟 → 0.665 分钟（68×）。
- METR「**Expenditure Horizon**」（2026-07）：人类边际成本 ≈ **$2,500 / 1% 提速**；agent 的 expenditure horizon 在 $0–3K；「raw trajectories overstate progress」；agent 改动多停留在超参调优。
- **NanoGPT-Bench**（Intology）：三个前沿 coding agent 各给 512 H100-小时，**只回收人类后续 5 个月进度的 <10%**；提交要通过 LLM judge 规则检查 + **10 次重定时确认统计显著提速**。
- Prime Intellect（2026-08）：18 个模型 153 次自主 run；Kimi K3 + 好 harness 可逼近闭源第一梯队。

### SWE-bench Pro（Scale AI，2509.16941，ICML 2026）

- 规模：**1,865 题、41 个活跃 repo、123 种编程语言**；三集——public（11 repo，**731 题**，可跑）/ held-out（12 repo）/ commercial（18 个私有 repo，早期 startup 合作）。
- 定位：长程任务（专业工程师要数小时到数天）；全部人工验证；附 **failure-mode 聚类**。
- 首发成绩（2025-09）：GPT-5 **23.3%**、Claude Opus 4.1 **23.1%**——同期 SWE-bench Verified 上大部分 top 模型 70%+。
- 2026-09 / 12 更新（morph 2026-12-19 重读 Scale 榜单）：
  - Scale 标准化榜（public 731 题、Pass@1）：**Muse Spark 1.1 61.5%**；commercial 集 **51.5%**；此前是 GPT-5.4 (xHigh) 59.1% 与 Claude Opus 4.6 47.1%。
  - llm-stats vendor aggregate（59 个模型）：**Claude Opus 5.5 89.9%**、Claude Fable 5 80.0%、Claude Mythos Preview 77.8%、Claude Opus 4.8 …
  - 开放权重：Beam 1.0 66.1%、Qwen3.8-Flash-Next 62.5%、GLM-5.2 62.1%。
  - **SWE-Bench Pro V2**（642 题 validated public split，2026-09-22，带 HARD-51）。
  - 注记：top 3 公开行是 **mini-swe-agent** 跑的（该 harness 2026-03 修过一个 git-history exploit）；**OpenAI 2026-07-08 撤回 SWE-bench Pro 推荐**；「Verified 上 80–95% 的同一批模型，标准化 scaffold 下只解 ~60%」。
- 启示：**同一 benchmark 的「最高分」取决于 scaffold 与 split**（61.5% / 89.9% / 51.5% 三个数都成立）——runoff「evidence 必须带 harness / split 元数据」的活例。

### SWE-Lancer（OpenAI，2502.12115，ICML 2025）

- 规模：**1,400+ 个 Upwork 自由职业任务、总价 $1M 真实 payout**（Expensify 开源 repo）；从 **$50 bug fix 到 $32,000 功能实现**；两类：independent tasks + manager tasks（在方案间选择）。
- 判分：independent task 用**三名校验工程师验证过的 end-to-end 测试**；manager decisions 对照原 hired engineering manager 的选择。
- 公开评测集 **SWE-Lancer Diamond**：**502 题、$500,800** = 237 IC SWE ($236,300) + 265 manager ($264,500)。
- 运行预算：离线 Docker（无网，防污染）、**3 小时 wall clock、最多 100 次 tool call**；text-only（看不到 screenshot / 视频）。
- 成绩：launch 时最好的 Claude 3.5 Sonnet 在 IC SWE Diamond **26.2%**（$58K / $236,300）；SWE Manager Diamond **44.9%**，两条 lane 合计约 **$403K / $1M**。2025-11 的 GPT-5.1-Codex-Max 在 IC SWE Diamond subset 报 **79.9%**（GPT-5.1-Codex 66.3%）——仅见 system card 图表，二手引用。
- 局限（原文自认）：全部 Expensify 一家的 repo；infra / DevOps 欠代表；repo 停在 2024 快照。

### MLE-bench（OpenAI，2410.07095，ICLR 2025）

- **75 个真实 Kaggle 竞赛**；评分 = **medal rate**（能否到 Kaggle 公开榜的铜/银/金牌线）；human baseline 用 Kaggle 公开榜。
- 首发：o1-preview + AIDE **16.9%** medal rate；GitHub 榜 AIDE o1-preview 35.91 ± 1.86 / 8.45（分数 / 奖牌）。
- 2026 生态：切出 **MLE-bench Lite（22 竞赛）** 与 **MLE-bench High（15 个最难的；数据几百 GB，24 小时预算）**。
  - OpenAI 主 leaderboard **2026-04-24 起停止收新条目**。
  - Impulse AI（2026-11-22）：Lite **86.36%**（19/22，11 gold）、High **66.67%**（10/15，7 gold）；每 split 跑 3 次、用 OpenAI 原始 grader、提交 + grade report 全部公开在 GitHub；主榜当时最好为 Lite 80.30%（Famou-Agent 2.0 / MLEvolve / PiEvolve）、High 46.67%（AIBuildAI）。
  - llm-stats：Gemini 3.6 Flash 0.639（2 个自报模型）。
- 启示：**公开提交、任何人可重评分** 成了 2026 的默认做法——runoff 的 evidence bundle 同理。

### 其他

- Terminal-Bench 2.0 + Harbor 已成事实标准执行框架；harness 优势 audit 论文（2612.00693、Zenodo 23551411）；FrontierHarness Eval v1.1；2026 年四份 harness 工程综述。
- **共同点**：不是「怎么考模型」，而是**「怎么让验证本身可信」**——隐藏 verifier、fresh sandbox 重放、reference parity、CUA、anti-cheat、retime 统计显著。runoff 新定位的直接需求来源。

---

## 5. Eval 平台能力细节

### Braintrust remote evals

- eval 代码跑在**你自己的基础设施**；Braintrust 触发执行、传参、显示结果；代码/数据/凭证不离开你的环境。
- `parameters`（inline 或 `loadParameters()`）自动变成 playground UI 控件；`bt eval --dev` 起本地 HTTP server（localhost:8300）或 Lambda / Modal sandbox。
- 协议（Go SDK PR 披露）：`bt` CLI 管 HTTP endpoint / 认证 / CORS；每请求起 fresh 子进程；结果经 Unix socket 以 SSE 帧回 UI；**per-case scores 以 OpenTelemetry spans 发给 Braintrust**。
- 局限：自托管要 Enterprise；无内置 user simulator。

> 意义：**「eval 执行留在用户环境 + 结果回传控制面」** 这个架构被证实能卖到 ~$800M 估值——runoff 的本地 run store + evidence bundle 是同一模式的自托管版。

### Promptfoo Agentic SDK

- OpenAI 2026-03 收购（约 $86M），仍 MIT。四大支柱：Eval、Red Teaming、Guardrails/Code Scanning、Agent Skills。
- **Agent 三层**：Tier 0 纯 LLM；Tier 1 SDK providers（`anthropic:claude-agent-sdk`、`openai:codex-sdk`、`opencode:sdk`，暴露文件/命令/tool trace、权限控制）；Tier 2 app-server（`openai:codex-app-server`，JSON-RPC，断言协议级事件）。
- **断言**：`trajectory:step-count`、cost/latency 阈值、custom JS over the trace、provider-vs-provider 同任务对比。
- **哲学**：确定性断言优先于 `llm-rubric`；`Unverifiable Claims` 插件；重复测试的稳定性报告；CI gate。

> 意义：**「trajectory assertions」是 runoff Verifier 的强竞品实现**——runoff 只能在 evidence / acceptance authority / holdout / rollback / snapshot 上错位，**不能做「另一个 assertion 框架」**。

### Inspect（UK AISI，3,686★）

- 抽象链：**Dataset → Solver → Scorer → Sandbox**（`Task(dataset, solver, scorer, sandbox, ...)`）；`inspect eval` CLI + log viewer。
- **Scorer 类型**：text matching（`includes` / `match` / `pattern` / `answer` / `exact` / `f1` / `choice` / `math`）；model graded（`model_graded_qa` / `model_graded_fact`，模板可定制）；自定义 scorer；metrics（`accuracy` / `mean` / `stderr`）。
- **MCP**：`mcp_server_stdio` / `mcp_server_http` / `mcp_server_sandbox`（+ 已弃用的 `mcp_server_sse`）；可按 tool 子集筛选。
- **Agent bridge**：`agent_bridge()`（同进程，patch OpenAI / Anthropic / Google 客户端，模型名传 `"inspect"`）；`sandbox_agent_bridge()`（沙盒里跑任意语言 agent）；支持 OpenAI Agents SDK、LangChain、Pydantic AI、Claude Code、Codex CLI、Gemini CLI。
- **Agents**：react agent / deep agent（长程、子 agent 委派）/ inspect_swe（Claude Code / Codex CLI）/ custom / multi-agent / human agent。
- 其他：checkpointing、intervention、token/message/time limits。
- 意义：Inspect 是「**用代码定义 eval**」的参考实现库（`inspect_evals`）；如 PaperBench 一样，**两段式任务**（run → fresh sandbox 打分）是标准范式。

---

## 6. 官方内建的 verify 能力

### Anthropic / Claude Code

**Hooks（`code.claude.com/docs/en/hooks`）**：生命周期事件全表——`SessionStart` / `Setup` / `UserPromptSubmit` / `PreToolUse` / `PermissionRequest` / `PostToolUse` / `PostToolUseFailure` / `PostToolBatch` / `SubagentStart|Stop` / `TaskCreated|Completed` / `Stop` / `StopFailure` / `Interrupt` / `TeammateIdle` / `PreCompact` / `PostCompact` / `WorktreeCreate|Remove` / `PreModelSwitch` / `PostModelSwitch` / `Elicitation` / `SessionEnd` 等。

- 类型：shell command、HTTP endpoint、MCP tool call、LLM prompt、subagent。
- `PreToolUse` 可 block（exit 2 或 JSON `permissionDecision: deny`）。
- **`Stop` hook 可以在 agent 想结束时 block 它**：返回 `decision: "block"` + `reason`，Claude 继续干活；**连续 8 次上限**（`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` 可调）。
- **`/goal`** 是 session-scoped prompt-based Stop hook 的 built-in 快捷方式。

**官方 verification 文章与内建能力**：

- **`/verify` skill**（built-in）：「builds, runs, and observes the changes in your application」。
- **Verification loops 文章**（claude.com/resources/articles）：`/verify` skill、toolchain、Code Review（research preview，PR 多 agent 审查）、GitHub Actions、spec validation、**Rubrics in Claude Managed Agents (beta)**。
- **Claude Managed Agents — Outcomes（beta，`platform.claude.com/docs/en/managed-agents/define-outcomes`）**：
  - 定义 outcome → harness **自动配一个 grader**，用**独立 context window** 对 rubric 打分（「避免被主 agent 的实现选择影响」）。
  - rubric 是 markdown，按 criterion 逐条评分；grader 返回每条通过/失败的 explanation；**feedback 回传给 agent 进入下一轮**（grade-and-revise loop）。
- **Claude Code team 的 verification 实践**（Addy Osmani，claude.dev/blog，2026-11-16）：
  - Anthropic ~90% 代码由 Claude 写和 review；**separate grader + rubric 对比普通 prompting loop 最高 +10pt 任务成功率**。
  - 三类测试：**E2E**、**property tests**（fast-check / Hypothesis / proptest）、**differential tests**（老系统当 oracle）。
  - 「Verification means running the change」——用浏览器扩展 / iOS·Android MCP / computer use / 本地服务端到端跑；`verify` skill 放在 `.claude/skills/`；**Claude 在 commit 前会用它**。
  - 失败测试 3 轮后停下、交给 human。
  - 39 项 reliability checklist（按 diff 触发）。
  - **「Changes can't modify their own checks」**：`REVIEW.md` 只从 base/default 分支读，**不从 PR 的变更读**；门控规则放在 change 改不到的分支上。
  - **每 commit 一枚 verification stamp**（含「none」），配 **commit gate**（off / observe / enforce 三档）；被拦两次后放行，避免卡死。
  - **Evaluate the reviewer**：revert 率、被 maintainer 拒绝率、pre/post-verification recall、tuning/test split；findings 分 Important / Nit / Pre-existing。
  - **Turn misses into rules**：≥2 个 PR 反复出现才成 rule，3 个 agent 试图证伪，人工 review；flaky test 不能跳过、不能加 sleep，删掉并写原因。

### OpenAI / Codex

**Codex hooks（`learn.chatgpt.com/docs/hooks`）**：

- `hooks.json` 位置：system / user（`$CODEX_HOME/hooks.json`）/ trusted project（`.codex/hooks.json`）/ plugin；也可在 `config.toml` 的 `[hooks]` 内联。
- 事件：`PreToolUse` / `PermissionRequest` / `PostToolUse` / `PreCompact` / `PostCompact` / `UserPromptSubmit` / `SubagentStart|Stop` / `Stop` / `PreModelRequest` / `PostModelRequest` / `Interrupt` / `SessionStart` / `SessionEnd`。
- 结构与 Claude 类似：event → matcher group → handlers；**hooks 需 trust（按 hash 记录）**，用 `/hooks` 审查；managed hooks（system / MDM / `requirements.toml`）；`--dangerously-bypass-hook-trust`。
- **`Stop`**：返回 JSON；`continue: true` + `reason` → 以新 user prompt 继续；`continue: false` → 停止（优先级最高）；`stop_hook_active` 表示本轮已被 Stop 续过。

**其他内建**：

- **`/review`**（本地 git checkout 的变更）；**Code Review plugin**（PR 查看/评论/检查）；GitHub code review GA、GitLab MR preview（`@codex review`）；**Custom Code Review rules**（2026-07-20）。
- **Sandbox + Approvals**（「Inside the Codex sandbox」「Running Codex safely」）：文件系统/网络限制 + approval 模式。
- 官网：**「Codex runs many agents in parallel, using computer and browser tools to verify work until your requirements are met」**。
- Codex Security：verify fixes（DevDay 2026）。
- OpenAI Agents SDK：input/output **guardrails + tripwire**；「Guardrails and human review」。

### 对 runoff 的含义

- 大厂内建之后，「一个能跑命令的 gate」零差异化。**runoff 只能在「跨 harness 的、可审计的、可回放的证据层」+「接受权 / 回滚 / 快照」上错位，并且要和 hooks 互补**（让 Claude Code / Codex 的 hooks 调 runoff 的 verify）。
- 大厂验证过的原语可以直接借用：**verification stamp、commit gate（observe→enforce）、changes can't modify own checks、separate grader context、rubric-as-markdown、judge 失败 ≠ 不达标**。

---

## 7. 中文社区（知乎 / 公众号 / 博客）

### 《算法、数据与 Infra 的年终思考：可规模化的 Verifier 是 RSI 的核心》（阿里云云原生，陈梓康，2026-12-18 / 知乎 / cnblogs 转载）

- 三个问题：**单 session token 瓶颈 → 多 session 并发治理 → 可扩展 Critic**。「可扩展的 Critic 是新增算力持续转化为有效改进的核心」。
- **六种正交角色 + 两道物理隔离墙**：
  - target（改什么，独立 worktree）、critic（现象、诊断、方案）、limitation（预算/白名单/禁止动作）、eval（独立评测、报告样本量与统计不确定性）、gate（证据够不够合入）、ledger（记录经验）。
  - 第一道：**主从分离**（main session 只保留干净全局上下文与最终 gate）。
  - 第二道：**修改与评测分家**（改代码的 sub session 各自 worktree；题库 / GT 由独立 session 维护）。
- **把业务规则改写成可执行、可验证的纯函数状态机**（18.8 万种状态枚举）；靠「生成与验证的不对称性」做穷举、零差分、单点变异验证。
- **分级评测与统计纪律**：区分「改模型」与「修尺子」（「换了尺子，旧版本也要重新量」）；受控重放 → 配对测试 → 全链路评测（三级验证漏斗）；**赢家诅咒**、**伪重复**、**非对称风险**三条红线；95% CI 含 0 不算涨分。
- 收尾：「**一轮实验中确认的业务规则，变成了下一轮 Critic 可以独立执行的检查**」——外围系统的 RSI。

### 《「RSI」递归之桥的第一性原理、机制谱系与工程边界》（知乎，2026-10-24）

- DNN 的四座桥（计算图归因 / 可微链式 / i.i.d. / BPTT）；RSI 把这四座桥逐一拆掉 → 「**瓶颈从『生成改动』转向『判定改动』；可微性让位于可验证性**」。
- 验证链强度递减：形式化证明 → 可执行测试 → 环境观测 → 人类评审 → LLM 评委；「单位改动能投入的独立验证资源，决定了它的影响半径」——所以代码/数学先跑通，法律/医疗/设计难。
- 概念：可验证性预算、能力—可验证性剪刀差、四阶递归、**E0–E4 证据标准**。

### 其他中文实操/综述

- **GEAR**（机器之心 / 腾讯 2026-11-11）：见 §3。
- **《为什么 AI 还不会自我进化》**（Follow RSI，2026-10-29）：三步（改什么 / 从经历学 / 沉淀进 Harness）；**HarnessDev 反馈集 +13.9 vs 留出集 +1.43**；64 次版本切换：2 次明确正证据、27 次噪声（重跑 ±4.75）、8 次倒退；六个共同病因；七个问题（是否留出、选版规则、同等预算、重跑波动、换模型、去重、成本）。
- **《关于 RSI 的一些思考》**（青稞，2026-08-26）：human-in-the-loop → on-the-loop → closed loop；Test-Time RSI / Training-Time RSI（TTT、harness evolution）。
- **《RSI 时代下 Agent 架构选型与调优》**（阿里云 AI Agent Handbook，2026-12-15）：「Agent = Model + Harness」；同模型换 harness，Terminal-Bench 2.0 52.8% → 66.5%；验证视角 vs 评测视角；「最终还是效果说了算」。
- **AHE 解读**（zhangferry，2026-05-11）：AHE 10 轮自动进化 69.7% → 77.0%；7 类组件可编辑 harness、git-tracked。
- **Tony Bai**（2026-08-19）：五维自进化（framework / memory / skill-tool / model / workflow-topology）；三种进化时机、三类证据。
- **CowAgent**（2026-06-15）：五层自进化（记忆 / 上下文总结 / 会话复盘 / 梦境整理 / 源码自更新）。
- hello-agents Extra10、Learn Harness Engineering、cnblogs / 掘金 的 Claude Code Skills 自进化实操帖。

**对 runoff 的信号**：阿里实践的「**六角色 + 两道隔离墙**」与 runoff 的 governance / round-control / trace 心理模型直接映射；「形式化状态机 + 受控重放 + 配对 bootstrap + 分级评测」是 runoff 的 contract / verifier / evidence 的**规格来源**。

---

## 8. 对 reposition 方案 §6 / §8 的更新（已应用）

- **§6 成功标准**改为 L0–L4（见 §0 第 7 条）；第一个消费者 = **qsp-runner**，外部目标 = **做 harness 迭代/评估的团队**；避开 PR review / eval 平台。
- **§8 待定事项**的调研结论：
  1. MCP 工具名：`runoff_candidate_select` / `runoff_candidate_abort` / `runoff_candidate_judge`；旧名 deprecated 到下一个 major，写 migration 说明。
  2. 内部原语名：`candidates`。
  3. 第一个消费者：qsp-runner 优先；外部找 harness 团队；不做独立 demo 作为终点。
  4. verifier 进 config：参照 loophole 的 acceptance-spec-as-code —— `completion.verifiers`（hard command / soft rubric / human），与现有 completion-contract 衔接。
  5. `positioning.md` 原地重写 + 旧 race 文档归档 `docs/history/`。
  6. **新增**：不要叫「meta-harness」（Omnigent 已占）；叙事从「verifier」上移到「**可证明的改进循环**」（evidence / acceptance authority / holdout / rollback / snapshot）。
  7. **可借用的已验证原语**（来自 Anthropic 实践）：verification stamp、commit gate（observe→enforce）、changes can't modify own checks、separate grader context、rubric-as-markdown、judge 失败 ≠ 不达标。

---

## 9. 未覆盖 / 可继续

- RE-Bench 详细数字（本轮只用了 METR 博客与 Almanac 摘要）。
- 知乎几篇原文全文（只看到标题 + 摘要 + 转载开头）。
- Google / Microsoft / Cursor 官方内建 verify 能力（仅覆盖了 Anthropic / OpenAI）。
- 各竞品真实下载量（PyPI 只有版本号，未取 pypistats）。
