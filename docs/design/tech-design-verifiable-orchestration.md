# 技术方案：可验证编排（R0–R7 详细设计）

> 状态：**draft v2.1（已过 ce-doc-review：coherence / feasibility / scope-guardian / adversarial + codex 交叉审；residual / deferred 建议已采纳）** · 2026-12-28 · 基线 `main @ 04de26b`
> 上游：[`rebuild-plan-verifiable-orchestration.md`](rebuild-plan-verifiable-orchestration.md) ·
> [`reposition-verifiable-orchestration.md`](reposition-verifiable-orchestration.md) ·
> [`../research/verifiability-rsi-market-2026-12.md`](../research/verifiability-rsi-market-2026-12.md)
>
> 本文把 rebuild-plan 的 R0–R7 落成**可实现的接口、数据结构、文件改动、测试与迁移步骤**。
> 未配置 `completion` 时，所有现有行为保持不变。

---

## 1. 设计原则与不变量

1. **Deterministic first**：确定性检查优先；LLM `review` 只是一票（soft veto），不能单独 grant。
   `kind: "llm"` 的 verifier 强制 soft——即使配置 `required: true` 也校验报错/运行时按 soft 处理；
   只有 deterministic verifier 能产生 `authority: "hard-verifier"`。
2. **judge 失败 ≠ 不达标**：LLM 评审超时 / 输出无法解析 → `inconclusive`，不记 `fail`。
3. **默认零回归**：`pipeline.config.json` 没有 `completion.verifiers` 且 `runtime.commitGate` 保持默认
   `"off"` 时，不执行新逻辑、不改状态（现有 1003 tests 必须原样通过）。
4. **单写者**：runner 状态写入仍只经 `PipelineRunStateStore`（`src/orchestration/run-state-store.ts`）。
5. **物理 git 只在 Python**：rollback / apply / rewrite 一律委托 `scripts/python/workspace_manager.py`。
6. **Schema 版本化**：`EvidenceBundle` / `CriteriaSnapshot` / `AcceptanceDecision` / `VerificationStamp`
   都带 `schemaVersion: 1`；observation 的既有 `schemaVersion: 1` 字段只做**可选**扩展。
7. **Observation 是工作记忆，不是审计**：完整证据留在 `artifacts` / `traces` / `EvidenceBundle`。
8. **无新依赖**：只用 Node 内置（`node:child_process`、`node:crypto`、`node:fs`）。

---

## 2. 新增模块布局

```
src/verification/
  types.ts              # Verifier / VerifierResult / VerifierCheck / VerifierConfig
  registry.ts           # buildVerifierRegistry(config) → 内置 + 配置实例
  builtin/
    command.ts          # exit code 硬门
    syntax.ts           # ast_utils.isSyntaxValid
    contract-assertion.ts
    guardrail-scan.ts
    review-verdict.ts
  run-verifiers.ts      # 在 run 收尾执行配置的 verifiers
  acceptance.ts         # evaluateAcceptance（hard / soft / human）
  criteria-snapshot.ts  # canonical JSON + hash
  evidence-bundle.ts    # buildEvidenceBundle / evidenceBundleHash
  stamp.ts              # VerificationStamp / commit gate
  rollback.ts           # RollbackRecord helpers
  reevaluate.ts         # 从 bundle/trace 重跑 verifiers
```

改动文件（按阶段）：`src/core/config.ts`、`src/core/config-validate.ts`、`src/core/state.ts`、
`src/core/pipeline-run-types.ts`、`src/orchestration/pipeline-execution.ts`、`src/orchestration/pipeline-runner.ts`、
`src/orchestration/pipeline-mcp-run.ts`、`src/orchestration/pipeline-mcp-finalize.ts`、
`src/orchestration/pipeline-mcp-workspace.ts`（R4 apply 记录）、`src/orchestration/observation.ts`、
`src/orchestration/scope-preflight.ts`（R0 验证命令联动）、`src/orchestration/harness-role.ts`（R3）、
`src/observability/trace.ts`、`src/runtime/workspace.ts`（R4 `revertToBase`）、`src/infra/ast_utils.ts`
（R0 syntax 的 `ScriptKind`）、`src/core/paths.ts`、`src/pipeline/run-control-cli.ts`（或新
`evidence-cli.ts`）、`scripts/ts/dev/pipeline-cli.ts`、`scripts/python/workspace_manager.py`（仅 R4 需要新 action）、
R6 重命名目标（`src/runtime/race-*.ts`、`src/tools/race.ts`）、`skill/SKILL.md`、`docs/...`。

**本版不做（Scope Boundaries）**：`doctor` verifier（环境就绪检查留在 `runoff doctor`，不参与对 change 的验收）；
`completion.holdout`（等 agent-evolution 消费方存在再加；v1 只有 `protectedPaths` 一个写保护字段）；
`rubric` grader 属于 R3 交付（R0–R2 不实现，见 §6.2）。

数据流（R0–R4 完成后）：

```
runPipelineDAGLoop → stepResults / contract / checkpoint
        ↓  (finalStatus === "approved" 前)
runConfiguredVerifiers()  → VerifierResult[]
        ↓
evaluateAcceptance()      → AcceptanceDecision (accept | reject | needs_human | inconclusive)
        ↓
buildCriteriaSnapshot() / buildEvidenceBundle() → ~/.runoff/evidence/<runId>.json
        ↓
VerificationStamp → commit gate (off | observe | enforce)
        ↓
rollback record（reject / failed 时） → `runoff rollback <runId>`
```

---

## 3. R0 — Verifier 抽象 + hard verifier

### 3.1 类型（`src/verification/types.ts`）

```ts
export type VerifierVerdict = "pass" | "fail" | "inconclusive" | "skip";
export type VerifierKind = "deterministic" | "llm" | "human";

export interface VerifierCheck {
  id: string;
  status: VerifierVerdict;
  detail?: string;
  evidenceRefs: string[];
  command?: string;
  exitCode?: number;
  durationMs?: number;
}

export interface VerifierResult {
  verifierId: string;
  kind: VerifierKind;
  verdict: VerifierVerdict;
  checks: VerifierCheck[];
  evidenceRefs: string[];
  durationMs?: number;
}

export interface VerifierRunInput {
  runId: string;
  stepName?: string;
  round?: number;
  change: { diff?: string; files?: string[]; workDir?: string; baseRef?: string };
  contract?: CompletionContract;
  criteriaSnapshot?: CriteriaSnapshot;
  evidence?: Partial<EvidenceBundle>;
  signal?: AbortSignal;
}

export interface Verifier {
  id: string;
  kind: VerifierKind;
  run(input: VerifierRunInput): Promise<VerifierResult>;
}
```

`aggregateVerifierVerdict(checks)`：`fail` > `inconclusive` > `pass` > `skip`（空 checks → `skip`）。
对外的 `verdict` 永远由 checks 聚合得出，不单独维护。

### 3.2 配置（`src/core/config.ts` 新增 `completion` 段）

```ts
export type VerifierType =
  | "command" | "syntax" | "contract-assertion" | "guardrail-scan" | "review-verdict" | "rubric";

export interface VerifierConfigEntry {
  id: string;
  type: VerifierType;
  /** true = hard verifier（可单独 reject）；false/缺省 = soft。kind === "llm" 的 type 禁止 required: true。 */
  required?: boolean;
  /** type === "command" 必填。 */
  command?: string;
  timeoutMs?: number; // 默认 120_000，上限 600_000
  /** 可选：仅对该 step 生效；缺省 = run 级。 */
  step?: string;
  /** 可选：覆盖 rubric（R3 rubric grader / review-verdict 使用）。 */
  rubric?: string;
}

export interface CompletionConfig {
  verifiers?: VerifierConfigEntry[];
  /** 全局 rubric markdown（R3 使用）。 */
  rubric?: string;
  /** R3：无 must-have 项的 rubric grader 加权分阈值，默认 0.8。 */
  rubricThreshold?: number;
  /** R3：生成物不得触碰的路径（prefix/glob），违反 → hard fail。 */
  protectedPaths?: string[];
}

export interface PipelineConfig {
  // ... existing
  completion?: CompletionConfig;
}
```

`config-validate.ts` 校验：`verifiers` 为数组；`id` 非空、在数组内唯一且不为保留名 `protected-paths`；
`type` 属于上表；`type === "command"` 必须带非空 `command`；`timeoutMs` 为正数且 ≤ 600000；`required` 为布尔；
**`kind === "llm"` 的 type（`review-verdict` / `rubric`）不允许 `required: true`**（校验报错；运行时也按 soft 处理）。

### 3.3 内置 verifier 语义

| id | kind | 判定 | evidenceRefs |
| --- | --- | --- | --- |
| `command` | deterministic | 在 `change.workDir`（= `effectiveWorkDir ?? workDir`，见 §3.4）跑 `bash -lc <command>`：exit 0 → `pass`；非 0 → `fail`；超时/被 signal 取消 → `inconclusive` | `check:<id>`、`command=<cmd>`、`exitCode=<n>` |
| `syntax` | deterministic | 对 `change.files` 中 `.ts/.tsx/.js/.jsx` 逐文件读源码 → `isSyntaxValid(code, file)`（`src/infra/ast_utils.ts`，需按扩展名选 `ScriptKind`：`.tsx`→TSX、`.jsx`→JSX、`.js`→JS，其余 TS）；无匹配文件 → `skip`；任一失败 → `fail` | `file://<abs path>` |
| `contract-assertion` | deterministic | `evaluateContractCoverage(contract.latestAssertionCoverage)`：`complete` → `pass`；`failing/partial` 非空 → `fail`；无 coverage / unknown 非空 → `inconclusive` | `contract.latestAssertionCoverage`（与 `contract-verdict-mapping.ts` 的 `stepResults.<step>.observation.contractAssertionCoverage` 同源） |
| `guardrail-scan` | deterministic | 对 `change.diff` + step observation 文本跑 `scanForSecrets / scanForPii / scanForPromptInjection / scanForForbiddenPaths`（`guardrail-scan.ts`）；任一命中 → `fail` | `change.diff`、命中 label |
| `review-verdict` | llm | 对 review 步文本跑 `parseVerdict`（`src/core/verdict.ts`）：structured+approved → `pass`；structured+needs_revision → `fail`；`format==="unstructured"` 且 raw 含 `NEEDS_REVISION` → `fail`；其余 unstructured / 空 → `skip`（detail `verdict-unparseable`，不计入 acceptance）；不发起新的模型调用；observation/trace 记 `verdictFormat` 计数 | `stepResults.<review>.artifacts[verdict]` |

`command` 实现细节：`spawn("bash", ["-lc", command], { cwd: workDir })`；`timeoutMs` 到点
`SIGKILL` 进程组（与现有 `task_runner` 的取消语义对齐，POSIX `kill(-pid)`）；stdout/stderr 只
保留尾部 2000 字符进 `detail`（不进 evidenceRefs 全文）。配置来自本地可信的 `pipeline.config.json`
（与现有 `providers` 的信任边界一致）。

### 3.4 执行时机与落点

1. **run 级**（默认）：在 `runPipelineExecution` 中 `runPipelineDAGLoop` 返回后、`applyApprovedPipelineWorkspace`
   之前、返回之前执行（`finalStatus === "approved"` 才跑；此时 `stepResults` / `contract` 完整）。
   verifier **针对会话 worktree**：`workDir = effectiveWorkDir ?? workDir`，`change` 取
   `SessionWorkspace.collectPatch()` 的 `{ diff, filesModified, diffStat }` + `baseRef`（必须在 apply
   之前捕获，因为 apply 后 worktree 会被 `destroy()`）。
   `runConfiguredVerifiers({ config, state, stepResults, completionContract, workspace, workDir: effectiveWorkDir ?? workDir, signal })`
   返回 `VerifierResult[]`；结果写 `state.verifierResults`（新增可选字段）并返回给
   `pipeline-mcp-run`（扩展 `runPipelineExecution` 返回值：`verifierResults`、`acceptance`）。
   `step` 级 verifier 的结果同时并入 run 级 `verifierResults`，由 `evaluateAcceptance` 统一消费。
2. **step 级**（`verifier.step` 指定时）：在 `pipeline-runner.ts` 的 `onStepOutcome` 之后调用
   `runConfiguredVerifiers` 对应 step 的 entries，写入 `StepResult.verifierResults`。
3. 无 `completion.verifiers` 或为空 → 跳过，返回空数组（与现有行为完全等价）。
4. **scope preflight 联动**：`runScopePreflight` 的 verification 检查（`src/orchestration/scope-preflight.ts`）
   把 `completion.verifiers` 中 `type === "command"` 的条目视为已声明的验证命令（evidenceRef
   `verificationCommand=<cmd>`），不再报 “No verification command …”。
5. **R0 / R2 交付切分**：R0 一并交付 §5.1 的 `AcceptanceDecision` 类型与最小判定（hard `fail` →
   `outcome: "reject"` → `finalStatus: "failed"`）；`needs_human` / `inconclusive` / `human` 授权路径与
   authority 分级在 R2 接入。
6. **边界**：run 级 acceptance 只在 `runPipelineExecution` 路径产生；`runPipelineDAGLoop` 标 `@internal`
   （JSDoc）并在 `docs/architecture/orchestration-wiring.md` 注明，加单测锁定「直接调 loop 不产生
   acceptance / stamp」。不把 acceptance 下沉到 loop（直接调 loop 没有 workspace/patch 上下文）。

新增可选字段（`src/core/state.ts`）：

```ts
StepResult.verifierResults?: VerifierResult[];
MutablePipelineRunState.verifierResults?: VerifierResult[];   // run 级（含并入的 step 级结果）
MutablePipelineRunState.acceptance?: AcceptanceDecision;      // R0 最小字段；R2 补齐
```

### 3.5 测试矩阵（R0）

- `tests/unit/verifiers-command.test.ts`：exit 0 → pass；exit 1 → fail；sleep 超时 → inconclusive；
  abort → inconclusive。
- `tests/unit/verifiers-syntax.test.ts`：合法 TS → pass；非法 TS → fail；合法 `.tsx` / `.jsx` → pass
  （验证按扩展名选 `ScriptKind`）；无匹配文件 → skip。
- `tests/unit/verifiers-contract-assertion.test.ts`：complete → pass；failCount>0 → fail；无 coverage → inconclusive。
- `tests/unit/verifiers-review-verdict.test.ts`：APPROVED → pass；NEEDS_REVISION → fail；
  unstructured 且含 `NEEDS_REVISION` → fail；其余 unstructured → skip（detail `verdict-unparseable`）；空输出 → skip。
- `tests/unit/completion-config.test.ts`：合法配置通过；缺 `command` / 重复 id / 非法 type 抛错；
  `review-verdict` 配 `required: true` 抛错；id 为 `protected-paths` 抛错。
- `tests/unit/pipeline-verifiers.test.ts`：`runPipelineExecution` + mock + `completion.verifiers`
  （`command: "exit 0"` required）→ 仍 approved，`state.verifierResults` 长度 1；
  `exit 1` required → `finalStatus === "failed"`、`acceptance.outcome === "reject"`。

---

## 4. R1 — EvidenceBundle + CriteriaSnapshot

### 4.1 类型

```ts
export interface CriteriaSnapshot {
  schemaVersion: 1;
  createdAt: string;
  contract: CompletionContract;   // 记录用；hash 不覆盖运行期可变字段
  verifiers: VerifierConfigEntry[];
  rubric?: string;
  acceptancePolicy: "deterministic-first";
  negotiatedAssertions?: Array<{ id: string; text: string }>; // 运行期记录，不入 hash
  hash: string; // sha256(canonical(stableCriteria))
}

export interface EvidenceBundle {
  schemaVersion: 1;
  runId: string;
  sessionId: string;
  traceId: string;
  createdAt: string;
  criteriaSnapshot: CriteriaSnapshot;
  change: { baseRef?: string; filesModified: string[]; diffStat?: string; patchRef?: string; patchSha256?: string };
  steps: Array<{
    stepName: string; round?: number; status: string;
    observationRef: string; artifactRefs: string[]; verifierResults?: VerifierResult[];
  }>;
  checks: VerifierResult[];
  acceptance?: AcceptanceDecision;
  verificationStamp?: VerificationStamp; // R3
  budgets: { rounds: number; tokens: number; costUSD: number };
  traceRef: { traceId: string };
  eventLogCursor?: number;
  provenance: { configHash?: string; providers: string[]; models: string[]; harnessVersion?: string };
  rollback?: RollbackRecord;
  integrity?: { missingRefs: string[] }; // build 时校验 artifactRefs / observationRef / patchRef 存在性
}
```

**`stableCriteria` 是白名单构造（不是排除黑名单）**：

```ts
stableCriteria = {
  version: "criteria/v1",
  acceptancePolicy,
  assertions: contract.assertions.map(({ id, text }) => ({ id, text: text.trim() })).sort(by id),
  rubric: normalizeText(resolvedRubricText), // "@file:<path>" 取读取并解析后的文本，不是路径
  verifiers: verifiers
    .map(({ id, type, required, command, timeoutMs, step, rubric }) => ({ id, type, required, command, timeoutMs, step, rubric }))
    .sort(by id),
};
```
**不含** `negotiatedAssertions`（negotiation 每步会改，属运行期产物）与 `sessionId` / `negotiatedAt` /
`lastDebateAt` / `negotiationRound` / `latestAssertionCoverage` 等运行期字段。
`negotiatedAssertions` 记录在 `CriteriaSnapshot.negotiatedAssertions?`（仅记录，不入 hash）。

**`canonicalJson(value)`**（自写，无第三方依赖）：
- object：key 按 UTF-16 code unit 排序；`undefined` 跳过；`null` 保留；无空白（非 pretty）；
- array：保持顺序（排序在构造 `stableCriteria` 时完成）；
- string：`normalize("NFC")`、`\r\n` → `\n`；assertion `text` `trim()`；不改大小写；
- number：拒绝 `NaN` / `Infinity`；
- `hash = sha256(utf8(canonicalJson(stableCriteria))).digest("hex")`（小写 hex）。
- `version: "criteria/v1"` 进入 hash 输入：将来规范化升级 → hash 不可比 → `criteriaSnapshotMatch: false`
  并报告口径变更。

**Snapshot 计算点**：固定在 run 开始（`seedCompletionContract` 之后、`runPipelineDAGLoop` 之前），由
`runPipelineExecution` 调 `buildCriteriaSnapshot` 并写入 checkpoint；之后 negotiation 新增/修改的
assertion **不回写 hash**（若 R5 要比较它们，读 bundle 里的 contract 引用，不走 hash）。
测试：golden fixture（固定 hash 快照）；仅改时间戳 / `sessionId` / negotiation 字段时 hash 不变；
改 assertion text / verifier command / rubric 文本 / acceptancePolicy 时 hash 变。

### 4.2 生成 / hash / 落盘

- `buildCriteriaSnapshot({ contract, verifiers, rubric })`：canonical JSON（排序键）→ sha256。
  在 run 开始时计算并写入 checkpoint（`PipelineState.criteriaSnapshot` 可选字段）。
- `buildEvidenceBundle(input)`：从 `PipelineResult` / checkpoint / trace / eventLog 汇总；**不内联
  大 diff / 全量 artifact**，只放引用（`artifactRefs` / `observationRef`，如 `stepResults.<step>.observation`）。
- **自包含（不依赖 worktree / artifacts）**：bundle 只依赖 `~/.runoff/evidence/` 下的文件与内联标量。
  `change.patchRef` = `~/.runoff/evidence/<runId>.patch`（在 `applyApprovedPipelineWorkspace` 的
  `destroy()` 之前写入）并附 `change.patchSha256`；`change.baseRef` 是 git commit sha，在 run 开始时记录
  （不要从 apply 后的 checkpoint 取——`workspace` 已置 null，字段会丢）。
  `buildEvidenceBundle` 对所有 `artifactRefs` / `observationRef` / `patchRef` 做存在性校验，缺失写入
  `integrity.missingRefs`（不静默）。
- 生成时机：**所有终态 run** 都构建 bundle（approved 带 `checks` / `acceptance`；reject / failed / aborted
  带 `rollback: { status: "not_applied" }`），供 `runoff rollback <runId>` 读取。
- Checkpoint 兼容：`criteriaSnapshot` 等新字段是 v4 数据结构上的**可选**扩展，不 bump
  `CHECKPOINT_SCHEMA_VERSION`（`assertCheckpointSchemaVersion` 仍接受 3–4）；到 R6 改字段名时才 4 → 5。
- `evidenceBundleHash(bundle)` 用同一 canonical 规则；`buildEvidenceBundle` 是可重现的（固定输入 →
  同 hash；`createdAt` 由调用方传入） 。
- 落盘：`getEvidenceDir()`（`src/core/paths.ts`，`~/.runoff/evidence/`）；文件名 `<runId>.json`。
- 脱敏：对 bundle 内字符串应用 `redactSecretsInText` 等价逻辑（`guardrail-scan.ts` 已有模式），
  确保 secret 不进导出文件；`guardrail-scan` 命中时保留 finding label（不含原文）。
- CLI：`pipeline-cli.ts` 新增 `evidence <runId> [--out <file>] [--json]`：

```
runoff evidence <runId>          # 写 ~/.runoff/evidence/<runId>.json（缺失时尝试从 trace 重建）
runoff evidence <runId> --json   # 输出 bundle JSON 到 stdout
```

- 示例：`examples/evidence-bundle.example.json`（mock run）。

### 4.3 测试（R1）

- 确定性：同输入两次 `buildEvidenceBundle` → 相同 `evidenceBundleHash`。
- `tests/unit/criteria-snapshot.test.ts`：golden fixture hash 快照；改时间戳 / `sessionId` / negotiation
  字段 → hash 不变；改 assertion text / verifier command / rubric（`@file` 取解析后文本）→ hash 变。
- e2e：run 结束（worktree 已 destroy）后 `runoff evidence <runId> --json` 的 `patchRef` 可读且 sha256
  匹配；缺文件时 `integrity.missingRefs` 非空。
- schema snapshot 测试（结构键泄漏保护）。
- CLI e2e：mock run 后 `runoff evidence <runId> --json` 可解析，包含 `criteriaSnapshot.hash`、`checks`。
- 脱敏：含 `sk-…` 的文本在 bundle 输出中被 redact。

---

## 5. R2 — AcceptanceDecision

### 5.1 类型与算法

```ts
export type AcceptanceOutcome = "accept" | "reject" | "needs_human" | "inconclusive";
export type AcceptanceAuthority = "hard-verifier" | "soft-veto" | "human" | "none";

export interface AcceptanceDecision {
  schemaVersion: 1;
  outcome: AcceptanceOutcome;
  authority: AcceptanceAuthority;
  reasons: string[];
  evidenceRefs: string[];
  decidedAt: string;
  /** 操作员对 needs_human 的 approve/reject（§5.2，R2）。 */
  humanDecision?: { decision: "approve" | "reject"; decidedAt: string };
}
```

`evaluateAcceptance({ verifierResults, verifierConfigs })`（纯函数）：

1. 结果按 `verifierConfigs` 的 `required` 分为 hard / soft（找不到配置 → soft）；`kind === "llm"` 的结果
   一律 soft（即使配置 `required: true` 也无效）；系统合成结果（如 `protected-paths`）自带合成 hard 配置。
2. 任一 hard `fail` → `outcome: "reject"`, `authority: "hard-verifier"`,
   `reasons: ["hard verifier <id> failed"]`。
3. 任一 hard `inconclusive` → `outcome: "inconclusive"`, `authority: "hard-verifier"`。hard 的 `skip`
   表示该 verifier 不适用于此次 change，**不计入** acceptance 输入（docs-only run 不会因此泊车）。
4. 任一 soft `fail` → `outcome: "needs_human"`, `authority: "soft-veto"`。
5. 全部 hard 通过（无 soft veto）→ `outcome: "accept"`, `authority: "hard-verifier"`；
   仅 soft 通过 → `outcome: "accept"`, `authority: "soft-veto"`；**没有配置任何 verifier** →
   `outcome: "accept"`, `authority: "none"`（保证旧行为）。
6. 若存在已记录的操作员决策（§5.2 的 `humanDecision`）→ `outcome` 取该决策
   （`approve → accept`、`reject → reject`），`authority: "human"`。
7. `evidenceRefs` 合并所有 `VerifierResult.evidenceRefs`；`decidedAt = new Date().toISOString()`。

规则按序号顺序求值（命中即返回）：例如 hard `fail` 与 hard `inconclusive` / soft `fail` 并存时取 `reject`。

### 5.2 与 runner / 状态机的接线

- 在 `runPipelineExecution` 的 `runPipelineDAGLoop` 返回后、`applyApprovedPipelineWorkspace` 之前：
  - 若 `finalStatus === "approved"` 且有配置 verifiers → 跑 `runConfiguredVerifiers` + `evaluateAcceptance`。
  - `outcome === "accept"` → 保持 `approved`，`acceptance` 写入返回值 / state / `PipelineResult`。
  - `outcome === "reject"` → `finalStatus = "failed"`；写入 `PipelineResult.error`
    （`"acceptance reject: ..."`）与 `state.acceptance`。
  - `outcome === "needs_human" | "inconclusive"` → `finalStatus = "awaiting_approval"`，并把
    `AcceptanceDecision` 写入 checkpoint / `state.acceptance`；同时调用现有 `pauseRunForApproval`
    把 RunStore 状态写成 `awaiting_approval` + `pendingApproval`（`syncRunStoreFromPipeline` 会把
    pipeline 的 `awaiting_approval` 映射成 RunStore `paused`，所以在它之后写，避免
    `resumeRunAfterApproval` 找不到 `awaiting_approval`）。
- **human 授权路径（R2）**：操作员在 approval resume 上给出 approve/reject 时，写
  `AcceptanceDecision.humanDecision = { decision: "approve" | "reject", decidedAt }`（outcome 分别为
  `accept` / `reject`，`authority: "human"`）；**不再重跑本 run 的 verifier**（决策已记录，避免同一软
  否决无限回到 awaiting_approval）。没有 `humanDecision` 的 resume 才重算 verifiers，且不再重跑整轮 loop。
- **commitGate 判定（§6.3）在 `applyApprovedPipelineWorkspace` 之前求值**：被拦截的 run 不 apply。
- `PipelineResult` 新增可选字段（`src/core/pipeline-run-types.ts`）：
  `verifierResults?: VerifierResult[]; acceptance?: AcceptanceDecision; evidenceBundleRef?: { path; hash }`。
- `PipelineObservation` 新增可选 `acceptance?: AcceptanceDecision` 与精简
  `verifierResults?: Array<{ id; kind; verdict }>`；`coverageGaps` 在 reject 时加一条
  `"Acceptance rejected: <reasons>"`。
- trace：`PipelineTrace.verification?: { results, acceptance, stamp? }`（`src/observability/trace.ts` 可选字段）。

### 5.3 测试（R2）

- 单测矩阵：hard fail→reject；hard inconclusive→inconclusive；hard skip 不计入；soft fail→needs_human；
  hard pass→accept；`kind: "llm"` 配 `required: true`→仍 soft；无 verifier→accept/none；
  soft-only pass→accept/soft-veto；带 `humanDecision` → accept/reject + `authority: "human"`。
- 集成：required command `exit 1` → `runPipelineExecution` 返回 `finalStatus: "failed"`、
  `acceptance.outcome: "reject"`；`exit 0` → `approved` + `accept`；resume 已有 `humanDecision` 不再重跑 verifier。
- 回归：现有无 `completion` 配置测试不变。

---

## 6. R3 — Holdout / grader context / VerificationStamp / CommitGate

### 6.1 `protectedPaths`

- `completion.protectedPaths?: string[]`：前缀或简单 glob（`*` → `.*`）。在 acceptance 前检查
  `change.filesModified` / `diff` 中的路径：命中 → 合成一条 `verifierId: "protected-paths"` 的
  hard `fail`（`verdict: "fail"`, `evidenceRefs: ["file:<matched>", "protectedPaths"]`），**并同时向
  `evaluateAcceptance` 注入合成配置 `{ id: "protected-paths", required: true }`**（否则按 §5.1 规则
  它会落到 soft → needs_human，硬门失效）。
- 默认保护：`pipeline.config.json` 的 `completion` 段与 verifier 定义来自 run 开始时的
  `CriteriaSnapshot`；生成物修改 config 不改变审批规则（只作为 protectedPaths 可选项）。

### 6.2 独立 grader context（R3）

- 输入边界：grader 只看 `change`（diff / files）、`contract`、`rubric`、确定性 `evidence` 摘要；
  **不含** generator 的 prompt / `context` / knowledge。
- 现有 `applyHarnessRoleIsolation(evaluator)` 只剥 `lastReviewFeedback` / `implementationHints`，不挡
  `globalKnowledge`（`buildStructuredPromptForStep` 仍把 `globalKnowledge`——来自各步 `response.insights`
  的 `store.mergeKnowledge`——传给 `buildReviewPrompt`）。R3 需把 evaluator forbidden 列表加入
  `knowledge`（至少排除 generator 写入的条目）。测试断言：review prompt 不含 generator 写入的 knowledge、
  不含 `lastReviewFeedback`，只含 change + contract + rubric + 确定性 evidence。
- `rubric` grader（R3 新交付 `src/verification/rubric-grader.ts`，`type: "rubric"`，kind `llm`）：读
  `completion.rubric` 或 verifier 级 `rubric`（`rubric: "@file:<path>"` 支持读文件），复用
  `src/orchestration/rubric-judge.ts` 的评分结构（`scoreCandidate` 的 `RubricItem` / `RubricScore`，
  不跑 race）给单个 candidate 打分。**判定阈值（已定）**：
  - 任一 `weight === 3`（must-have）项未满足 → `fail`；全部 must-have 满足 → `pass`；
  - 无 `weight === 3` 项时：`RubricScore.score`（`Σ(weight × pass) / Σweights`）≥
    `completion.rubricThreshold`（默认 `0.8`）→ `pass`，否则 `fail`；
  - 解析失败 / 无评分 → `inconclusive`；未配置 rubric → `skip`（不适用）；
  - 每项 `pass` / `weight` / `reasoning` 与总分写进 `VerifierCheck.detail`（审计用，不参与 pass/fail）。
  测试：must-have 全过 → pass；任一 must-have 不过 → fail；无 must-have 且 score 0.75 → fail（默认 0.8）；
  0.9 → pass；解析失败 → inconclusive；无 rubric → skip。
- rubric 注入点：`StepPromptBuildInput` 与 `ReviewPromptInput` / `buildReviewPrompt`
  （`src/orchestration/step-strategy.ts`、`src/pipeline/prompt.ts`）新增 `rubric` 字段，由
  `completion.rubric` 填充并渲染为独立 Rubric 段；测试断言 rubric 文本出现在 review prompt 中。

### 6.3 VerificationStamp / CommitGate

```ts
export interface VerificationStamp {
  schemaVersion: 1;
  runId: string;
  sha?: string;
  state: "verified" | "failed" | "inconclusive" | "none";
  evidenceBundleRef?: { path: string; hash: string };
  authority?: AcceptanceAuthority;
  decidedAt: string;
}
```

- `AcceptanceDecision.outcome → VerificationStamp.state` 映射：`accept → verified`、`reject → failed`、
  `inconclusive / needs_human → inconclusive`、未配置任何 verifier → `none`（`none` 不触发拦截）。
- 写 `~/.runoff/verification/<runId>.json`，并挂到 trace / evidence bundle（`verificationStamp`）。
- `runtime.commitGate?: "off" | "observe" | "enforce"`（默认 `"off"`）：
  - `observe`：只记录 stamp；不改变 `finalStatus`。
  - `enforce`：若 `finalStatus === "approved"` 但 `stamp.state !== "verified"` → 阻止并停放：
    `finalStatus = "awaiting_approval"`，`pendingApproval` 记为 gate 原因
    （`pendingApproval.action = "commit-gate"`）并用 `pauseRunForApproval` 写 RunStore；gate 计数写进该 run
    的 checkpoint：`state.commitGate = { blockedCount, lastBlockedAt? }`
    （`~/.runoff/verification/gate/<runId>.json` 只是 CLI 查看用的镜像）。
  - **放行与重入**：`awaiting_approval`（gate 原因）的 resume **不重跑 verifier、不重跑 loop**，只从已存
    `acceptance` 重新计算 stamp 并重求值 gate：`blockedCount += 1`；当 `blockedCount >= 2` 且
    `stamp.state !== "failed"` 时放行（保持 approved，并记 `gateBypassed: true`）；`stamp.state === "failed"`
    继续阻止，必须显式 override（`--override-commit-gate <reason>`，记录 `overrideReason`）才放行。
- 测试：enforce 无 stamp → awaiting_approval；resume 第二次仍拦；第三次（blockedCount = 2）放行（仅
  none / inconclusive）；failed stamp 第三次仍拦，显式 override 才放行。`observe` / `off` 不改状态。

---

## 7. R4 — Rollback 正式语义

```ts
export interface RollbackRecord {
  schemaVersion: 1;
  runId: string;
  status: "not_applied" | "applied" | "rolled_back" | "failed";
  baseRef?: string;
  appliedPatchRef?: string; // ~/.runoff/evidence/<runId>.patch
  reason: string;
  at: string;
}
```

- 终态 run（reject / failed / aborted）→ 写 `rollback: { status: "not_applied" }` 到该 run 的 evidence bundle / checkpoint。
- **apply 时记录**（`applyApprovedPipelineWorkspace` 成功 apply 后、`workspace.destroy()` 之前）：把
  `SessionWorkspace.collectPatch()` 的 buffer 写到 `~/.runoff/evidence/<runId>.patch` 并记 `patchSha256`，
  写 `rollback: { status: "applied", baseRef, appliedPatchRef }` 与 `change.patchRef` / `change.patchSha256` /
  `change.filesModified`。`baseRef` 用 `workspace.baseRef` 的 commit sha，在 run 开始时就记进 bundle /
  checkpoint（apply 后 `workspace: null`，取不到）。没有这一步，`runoff rollback` 对已 apply 的 run 只能走 no-op。
- **自包含校验**：bundle 构建时校验 `patchRef` / `artifactRefs` / `observationRef` 存在性，缺失写
  `integrity.missingRefs`；`runoff rollback` 执行 revert 前比对 patch 的 sha256，缺失 / 不匹配 →
  `status: "failed"` + reason，不静默当作成功。
- `runoff rollback <runId>`（CLI，MCP 工具延后）：
  - 读 `~/.runoff/evidence/<runId>.json` 的 `rollback` 与 `change`；
  - `status === "applied"` → 通过 `workspace_manager.py` 新 action `revert` 执行
    `git -C <repo> apply -R <recorded patch>`（加 repo lock）；执行前校验受影响文件自 apply 后未被改动
    （记录的前后哈希或 `git status`），不一致 → `status: "failed"` 并列出冲突文件。**不提供**
    `git checkout <baseRef> -- <files>` 这种回退到基线的分支（会抹掉源 repo 后续改动）。
  - `status === "not_applied"` → 清理残留 worktree（`destroy`）并标记 `rolled_back`（no-op 语义）。
  - 任何失败 → `status: "failed"` + reason，不静默。
- TS 侧只写 `src/verification/rollback.ts` 调用 workspace API（`src/runtime/workspace.ts` 新增
  `revertToBase` 委托 `workspace_manager.py`）。
- 测试（e2e）：run 结束（worktree 已 destroy）后 `runoff evidence <runId> --json` 的 `patchRef` 可读且
  sha256 匹配；`runoff rollback <runId>` 能读到 patch + baseRef 并成功 revert；缺文件 / 校验不匹配 →
  `status: "failed"`，不静默。

---

## 8. R5 — Re-evaluate

```
runoff reevaluate <runId> [--json] [--include-llm]
```

- 输入：`~/.runoff/evidence/<runId>.json`（无则从 trace + eventLog 重建 `EvidenceBundle`）。
- 默认只重跑 deterministic verifiers（`syntax` / `command` / `contract-assertion` / `guardrail-scan`）；
  `--include-llm` 把 `review-verdict` 也纳入重跑（重解析已存储的 review 输出，**不发起新模型调用**）。
  `runoff reevaluate` 不产生新费用。
- 输出 `ReevaluationReport`:

```ts
export interface ReevaluationReport {
  schemaVersion: 1;
  runId: string;
  criteriaSnapshotMatch: boolean;
  before: VerifierResult[];
  after: VerifierResult[];
  drift: Array<{ verifierId: string; before: VerifierVerdict; after: VerifierVerdict }>;
}
```

- 若当前 `criteriaSnapshot.hash` ≠ bundle 中的 hash → `criteriaSnapshotMatch: false`，报告
  「换了尺子」，不静默覆盖旧结论。
- 复用 `replay.ts` 的 `reconstructRunStateFromEventLog` 做输入重建。

---

## 9. R6 — 命名收尾（migration plan 摘要）

- **MCP 工具**（需在 `docs/migration/candidate-tools.md` 写迁移说明，两条并存一个 major）：
  | 旧名 | 新名 |
  | --- | --- |
  | `runoff_race_apply` | `runoff_candidate_select` |
  | `runoff_race_abort` | `runoff_candidate_abort` |
  | `runoff_race_judge` | `runoff_candidate_judge` |
  | `runoff_query_picks` | `runoff_query_candidates` |
  `register` 同时注册新名与 deprecated 旧名；`src/tools/race.ts` 的 handler 拆成无状态函数。
- **内部原语**：`race-execution.ts` → `candidates-execution.ts`；`race-finalize.ts` →
  `candidate-finalize.ts`；`race-registry.ts` → `candidate-registry.ts`（先加 re-export shim，再切 import，最后删）。
- **配置字段**：`raceFinalize` → `candidateFinalize`、`raceEarlyTermination` → `candidateEarlyTermination`、
  `raceBudgetUSD` → `candidateBudgetUSD`（校验接受两者，旧名打 deprecation warn）。
- **状态字段**：`pendingRaceTraceId` → `pendingCandidateTraceId`、`raceCandidates` → `candidateSnapshots`
  （checkpoint `CHECKPOINT_SCHEMA_VERSION` 4 → 5；读到 v4 时只读放行，下一次 checkpoint 写入按 v5 落盘）。
- 示例：`examples/configs/race-demo.config.json`、`race-pr-babysitter.config.json` 重命名/移除。
- 文档 / `skill/SKILL.md` 同步。

---

## 10. R7 — qsp-runner 消费者与 `runoff evaluate`

- 新 CLI：`runoff evaluate --config <path> --prompt <spec> --work-dir <repo> --json` →
  stdout 输出 `EvidenceBundle`（含 `acceptance`、`rollback`）；exit code：`accept` = 0、`reject` = 1、
  `needs_human` = 2、`inconclusive` = 3（`docs/guides/evaluate-with-qsp-runner.md` 按此表消费）。
- 实现：复用 `runPipelineExecution` + `buildEvidenceBundle`（不新增执行路径）。
- qsp-runner 作为首个外部消费者：给出 `docs/guides/evaluate-with-qsp-runner.md`，
  记录「配置 / 调用 / bundle 消费 / 验收指标」四段。

---

## 11. 测试与验收命令

- 每阶段至少：`npx tsc --noEmit` + 新单测 + `npm run ci:gates`（当前基线 1003 tests）。
- R0 验收：`node --import tsx --test tests/unit/verifiers-*.test.ts tests/unit/pipeline-verifiers.test.ts`
- R1 验收：`node --import tsx --test tests/unit/evidence-bundle.test.ts tests/unit/evidence-cli.test.ts`
- R2 验收：`node --import tsx --test tests/unit/acceptance.test.ts`
- R4 验收：`node --import tsx --test tests/unit/rollback.test.ts`
- 关键回归：`npx tsx --test tests/e2e/orchestration.smoke.test.ts`

---

## 12. 风险、取舍与未决问题

- **接入点**：run 级 verifier / acceptance 只在 `runPipelineExecution` 路径执行；`runPipelineDAGLoop` 标
  `@internal`（JSDoc）+ `docs/architecture/orchestration-wiring.md` 注明，加单测锁定「直接调 loop 不产生
  acceptance / stamp」。`awaiting_approval` 的 resume 在已有 `humanDecision` 时不重跑 verifier（§5.2），
  没有决策时重算 verifier；resume 不再重跑整轮 loop。
- **状态机兼容**：`acceptance.reject → finalStatus: "failed"`、`needs_human | inconclusive → "awaiting_approval"`
  复用现有状态，不改 `PipelineStatus` 枚举；`assertPipelineTransition` 允许 `running → failed` / `awaiting_approval`。
- **LLM 费用**：`review-verdict` 复用已有 review 步输出（不额外调用模型）；`runoff reevaluate` 不产生新费用。
- **Secret 泄漏**：`EvidenceBundle` 导出前必须 redact；测试覆盖 `sk-…` 样例。
- **信任边界**：`completion.verifiers[].command` 是本地配置的可执行命令，信任级别同 `providers`（本地可信配置）。
- **Checkpoint 版本**：R1 的新字段是 v4 上的可选扩展（不 bump）；R6 状态字段改名时 4 → 5，v4 只读放行。
- **已定（v2.1）**：`CriteriaSnapshot.hash` 规范化（§4.1：白名单 + `criteria/v1` + `canonicalJson`）；
  `rubric-grader` 阈值（§6.2：must-have 全满足 + 加权分默认 0.8 兜底）；`review-verdict` unstructured →
  `skip`（§3.3）；EvidenceBundle 自包含 + `integrity.missingRefs`（§4.2 / §7）；`runPipelineDAGLoop` 边界（§3.4）。
- **未决**：无。
