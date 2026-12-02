# 4.368 用量计时权威化（生成时长与 token 同槽 · 速率同集合守卫 · 检查点与回退台账收口）

> 2026-12-02 落地：用户指出单会话用量面板出现 **6922 tok/s** 的离谱速率与 **171 分钟**的工具耗时，要求「全部处理好」。逐层核查后判定这**不是单点 bug**，而是「Token 早已收口进 K3 `UsageKernel` 单一真值，**生成时长却从未被规划成一等公民**」的系统性功能设计遗漏：同一次模型调用的两个物理量在入口就被劈成五条互不相干的通道，任何生命周期分叉都会让其中一半掉队。按 S0–S6（先写必红基线测试 → 共享口径 → K3 同槽 → 会话检查点/台账 → OMP 修复 → 其余 7 引擎对齐 → 门禁与契约绑定）+ G1–G8 门禁全链路收口。

- **关联文档**：[04-16-usage-stats.md](04-16-usage-stats.md)（用量统计与费用费率）、[04-12-engine-layer.md](04-12-engine-layer.md)（引擎适配层与 K3 canonical IR）、[04-344-runtime-invariant-ledger-and-adapter-epoch.md](04-344-runtime-invariant-ledger-and-adapter-epoch.md)（`turnInvariantLedger` 运行时不变量）、[04-353-cross-engine-subagent-mcp.md](04-353-cross-engine-subagent-mcp.md)（XAgent 用量/计时跨代语义）、[04-19-undo-to-prompt.md](04-19-undo-to-prompt.md)（回退台账）、[04-331-architecture-review-remediation.md](04-331-architecture-review-remediation.md)（用量面板速率同集合首发）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目 · **契约 215 / 251 / 376 / 391 由弱绑定升为强绑定、412 补绑 OMP 与 checkpoint 用例**（未新增编号）。
- **涉及核心文件**：`src/main/engine/ir/{evidenceTypes,protocolProfile,usageKernel,validator,index}.ts`、`src/main/engine/{EngineAdapter,turnUsage,outputDuration,turnInvariantLedger,turnInvariantMonitor,turnTimingConservation}.ts`、`src/main/engine/session/{sessionUsageCheckpointRow,sessionUsageRuntimeCoordinator,sessionUsageLedgerCoordinator,sessionRuntimeLifecycle,inFlightTurnTracker,sessionCoordinatorAssembly}.ts`、`src/main/usage/{usageLedger,derivedCostRollup}.ts`、`src/main/engine/plugins/*.plugin.ts`、8 个引擎适配器与其时长叶子、`src/shared/{usageSummary,turnStatsViewModel,domain/usage,remote,xagent}.ts`、`src/main/{infra/turnSettle,remote/settingsProjection,xagent/ChildRunner,xagent/XAgentService}.ts`、`src/renderer/src/components/SessionUsageChip.tsx`、`mobile/src/components/SessionUsageSheet.tsx`、`scripts/{usage-timing-guard.mjs,usage-timing-baseline.json,contract-verify.json,seam-packs.json,run-gates.mjs}`、`test/conformance/{usageTiming,usageSummary.property}.test.ts`。

---

## 一、判据：五条功能设计遗漏（跨模块收口，不按单点 bug 处理）

现场证据先排除了「引擎上游乱报」：OMP 录制帧里每次 assistant 调用都自带该次调用的 `message.duration`，第 3 轮 `Σduration(10166.7s) + 工具并集(249.0s) = 10415.8s` 与墙钟 `10418.7s` 闭合（误差 < 0.03%），第 4 轮 `804.03 + 2.19 = 806.22s` 对 `806.25s` 同样闭合 —— **数据一直在，是本程序没接、没收口、没守住**。

- **① 功能设计遗漏：K3 只把 Token 规划成一等公民，时长从未入槽。** `UsageKernel` 有 `turnSlots` / `snapshot()` / `background` 池，Token 守恒被 `fast-check` 收得很牢；但主线时长留在适配器裸字段（`this.turnDurationObservedMs`）、子代理时长经旁路事件飘进内存 `TurnOutputDurationTracker`、后台时长另记一份 `backgroundDurationMs`、Codex 用 `wall − turnBusyMs` 反推、Claude 上游 `duration_api_ms` 还是**进程级累计值**。分子与分母不在同一数据结构中同生同死 ⇒ 多步调用 / 30s 检查点 / 中断 / 退出 / undo / 适配器换代，任一分叉都让其中一半掉队。
- **② 功能设计遗漏：「没测到时长」与「时长为 0」被当成同一件事。** 面板与台账一律 `genMs ?? 0`：未计时的 output 照常进分子、分母加 0，速率必然除爆（历史上 3012 / 1027 / 1620 / 6922 tok/s 与 22.2 亿幻影行全是同一条根因的不同表现）。
- **③ 功能设计遗漏：速率没有「分子分母同集合」这条算术边界。** `mergeSessionUsageTotals` 直接 `总 output / 总 genMs`，只要**任一来源行**（在途检查点、旧回退行、尚未接入子代理时长的引擎）满足 `output > 0 && genMs === 0`，整盘速率瞬间被除爆；同时 `ledger.rateMs / rateOutput` 与 `UsageRow.outputDurationMs` 处于「有人写没人读」的僵尸分裂态。
- **④ 功能设计遗漏：工具耗时用「总时长减法」反推，实测数据反被覆盖。** `splitTurnDurations()` 已算出精确的工具卡区间并集 `toolUnionMs`（并行工具不叠加、只计落在墙钟窗口内的部分），却在 `wallMs > 0 && apiDurationMs > 0` 时**直接丢弃**它，改用 `wallMs − llmMs` 覆盖 —— 这是 2026-10-08 引入区间并集前的遗留公式；`apiDurationMs` 一旦漏计，就把 169 分钟 LLM 时间倒灌成 171 分钟工具耗时，重试退避 / 审批等待 / 客户端间隙也全算成工具时间。
- **⑤ 功能设计遗漏：时间维度没有语义类型隔离，同一字段名混指五种量。** Token 已用 `CumulativeUsageSnapshot` / `NormalizedUsageDelta` 品牌类型在编译期禁止混加，时间却全是裸 `number | undefined`：单步调用耗时、整轮墙钟、派生流生成时长、workflow 墙钟、上游进程累计耗时共用一个 `durationMs`。重写适配器时随手写成 `=` 覆盖（OMP `onTurnEnd` 就是这么把逐调用累加覆盖成「最后一次调用」的），编译期毫无阻力。

## 二、GenTiming 与 UsageTimingProfile：让「没测到」成为一个必须声明的状态

- **`GenTiming` 显式联合（`src/main/engine/ir/evidenceTypes.ts`）** —— `{ genMs: number } | { untimed: 'engine-no-signal' | 'lost' | 'n/a' }`；`UsageSampleEvidence` 按 lane 拆成判别联合：计费 lane（`main-step` / `main-cumulative` / `background-pool` / `subagent`）**编译期必填 `timing`**，非计费 lane（`context-pressure` / `approx-chars`）**禁止携带 `timing`**。`validateEvidenceFrame()` 同步校验 `timing` 形状、`samples` 必须是数组、非计费 lane 带 `timing` 直接判非法。
- **`UsageTimingProfile` 能力声明（`src/main/engine/ir/protocolProfile.ts`）** —— `main: 'per-call' | 'wall-minus-busy' | 'none'`、`subagent: 'transcript-clock' | 'step-boundary' | 'none'`，由各引擎插件静态声明；`resolveProtocolProfile` 合并时深拷贝 `usage.timing`（`DEFAULT` 为 `none/none`）。它只服务门禁、测试与 `TurnInvariantMonitor`，**K3 仍禁读引擎 id**（时长语义全部由样本自带）。
- **当前 8 引擎能力矩阵**（`src/main/engine/plugins/*.plugin.ts`）：

| 引擎 | `main` | `subagent` | 说明 |
|---|---|---|---|
| `omp` | `per-call` | `transcript-clock` | 每次 assistant 调用累加 `message_end.message.duration`；子代理取转写实测时钟 |
| `pi` | `per-call` | `none` | `message_end.message.durationMs` |
| `codex` | `wall-minus-busy` | `none` | 墙钟扣 `turnBusyMs`（工具 + 协作等待）；子代理实测仍缺 |
| `opencode` | `none` | `step-boundary` | 子代理按 step 边界计时，主线无信号 |
| `antigravity` | `none` | `transcript-clock` | workflow / 子代理转写 `created_at` |
| `claude` | `none` | `none` | `duration_api_ms` 是进程级累计，不可当单轮增量透传 |
| `kimi` | `none` | `none` | step 时间戳跨工具执行，不是 LLM 生成时间 |
| `dsh` | `none` | `none` | workflow `run` 是墙钟，禁止冒充生成时长（契约 412） |

## 三、K3 同槽：token 与时长同一次采样、同一个槽、同一份快照

- **槽位扩容（`src/main/engine/ir/usageKernel.ts`）** —— `TurnUsageSlot` 与 `UsageKernelState` 增 `mainGenMs` / `subagentGenMs` / `untimedOutputTokens` / `untimedSubagentOutputTokens`；`UsageKernelState.background` 池同口径扩容。**同一次 `usage.sample` 的 token 与时长原子入账**：样本进哪个槽、时长就进哪个槽，中断/结算时一起被 `snapshot()` / `finish()` 带出，不再有「token 已落盘、时长还在内存 tracker 里」的半张账。
- **快照透出（`UsageInFlightSnapshot`）** —— 新增 `mainGenMs?` / `subagentGenMs?` / `untimedOutputTokens?` / `untimedSubagentOutputTokens?`；`snapshotFromBreakdown()` 与 `usageFromBreakdown()` 同口径透传。`EngineAdapter.ts` 改为**唯一别名** `export type InFlightUsageSnapshot = UsageInFlightSnapshot`（两份分裂定义合并，结构兼容不再靠「可选字段恰好对齐」）。
- **子代理批量原子入账（`TurnUsageAccumulator.addSubagentBatch`）** —— 同一次批量收割的多个子代理样本走一条 `usage.sample`（`lane: 'subagent'` + `samples[]`），时长整批只提交一次；否则同一批时长拆成多条样本时，同批其余样本会被误判成 `untimed`。
- **`feedUsage` 编译期必填 `timing`（`src/main/engine/turnUsage.ts`）** —— 隐藏默认值删除（原先在 `turnUsage.ts` 内部兜底 `{ untimed: 'engine-no-signal' }`，绕过了 G1/G2 与棘轮）；多模型 `byModel` 分段改由 `splitGenMsAcrossSegments()` 按 output 占比**守恒切分**（末段吃掉余数，非正输出段标 `n/a`），不再把整份 `genMs` 乘上段数。
- **`UsageInfo` 字段收口（`src/shared/domain/usage.ts`）** —— `durationMs` 拆成 `genMs`（本批全部模型流）/ `mainGenMs`（仅结算透传 `apiDurationMs`）/ `subagentGenMs`（透传 `subagentDurationMs`），新增 `untimedOutputTokens` / `untimedSubagentOutputTokens`；**删除僵尸字段 `backfillGenMs`**（ACP 时代 OMP 存量回算的遗留，生产者早已删光、只剩消费端）。

## 四、检查点与回退台账：唯一具名构造入口 + 时长与墙钟真落盘

- **两个具名构造入口（新增 `src/main/engine/session/sessionUsageCheckpointRow.ts`）** —— `buildCheckpointRowFromSnapshot()` / `buildCheckpointRowFromUsage()` 取代原先 14 个位置参数、被复制 5 遍的 `checkpointRow()`（30s 巡检 / 在途快照 / lossy `turn.ended` / 后台 carry 池 flush / dispose 退出检查点）。
  - `genMs = mainGenMs + subagentGenMs`（或显式 `usage.genMs`）；
  - `untimedOutput`：有 `apiDurationMs` 但主线时长由 `wall − toolUnion` 补测时只扣 `untimedSubagentOutputTokens`，否则扣全部 `untimedOutputTokens`；`genMs <= 0` 时整行 output 计为未计时；
  - `wallMs`：优先取 `turn_end.durationMs`，否则按 `now − inflight.startedAt` 折算（历史上面板「墙钟合计」一直缺检查点回合）。
- **在途检查点不再只看 token** —— 快照满足 `tokens > 0` **或** `mainGenMs + subagentGenMs > 0` 即可落行（纯时长推进也是真事件）；新增 `checkpointAllInFlight()` 收口 `disposeAll` 路径并在落盘后清空在途表。
- **检查点指纹同步扩容（`src/main/engine/session/inFlightTurnTracker.ts`）** —— `InFlightCheckpointSig` 的 `durationMs` 改为 `genMs` + `untimedOutputTokens`；指纹包含时长，**时长推进即触发落盘**（此前字段恒 `undefined`，签名比对长期空转）。
- **台账行语义收口（`src/main/usage/usageLedger.ts`）** —— `UsageRow.genMs` 语义扩为「本行全部模型流时长（主线 + 派生）」；**删除 `outputDurationMs`**（僵尸字段），新增 `untimedOutput` 与 `wallMs`（三者**禁止进 `usageRowKey` 与内容指纹**，契约 215/298）；`pickMergedRow()` 在同 token 行合并时对 `genMs` / `wallMs` 取**较大值**、`untimedOutput` 取**较小值**，防「后写的短时长」把已落盘的长时长回退掉。
- **回退沉淀补回主线时长（`src/main/engine/session/sessionUsageLedgerCoordinator.ts`）** —— `extractUsageRows()` 复用 `@shared/usageSummary` 的 `splitTurnDurations()`（与面板唯一同源）补回主线 `llmMs`、`toolCalls` 与 `untimedOutput`，修掉「undo 一次就把该回合主线 `genMs` 归零、面板 t/s 永久虚高」。

## 五、面板口径（双端共享）：加性三元组 + 同集合速率 + 实测工具并集

- **`splitTurnDurations()` 恒用实测工具并集（`src/shared/usageSummary.ts`）** —— `toolMs = toolUnionMs(...)` 一律实测优先，**严禁再用 `wallMs − llmMs` 反推**；墙钟残差单列为新增 `otherMs`（重试退避 / 排队 / 宿主间隙），`llm + tool + wait + other = wall` 完整闭合；`toolUnionMs` / `TurnDurationSplit` / `splitTurnDurations` 改为导出（回退沉淀与不变量共用同一算术，契约 202）。
- **`resolveTurnTiming()` 单一真源** —— `accumulate()` 与 `extractUsageRows()` 共用：`genMs = llmMs + subagentDurationMs`；无 `apiDurationMs` 但主线由 `wall − toolUnion` 补测出时长时，主线 output 视为已计时、只扣 `untimedSubagentOutputTokens`；否则扣全部 `untimedOutputTokens`。
- **速率同集合守卫（`mergeSessionUsageTotals`）** —— `(genMs, rateMs, rateOutput)` 加性三元组逐行成对累加：**只有 `rowGenMs > 0 && timedOut > 0` 的行才同时进 `rateMs` 与 `rateOutput`**；未计时行的 output 照常进总量（token/费用一分不漏），但**绝不进速率分子**；合并出口要求有效计时覆盖率 `rateOutput / output >= 50%`，不达标时 `tokensPerSec` 缺省（面板显示 `—`）。`wallMs` 并入 `ledger.wallMs`；`safeNonNeg()` 统一挡掉 `NaN` / `Infinity` 投毒。
- **单回合 t/s 不再拿墙钟冒算（`src/shared/turnStatsViewModel.ts`）** —— 分母只认 `outputDurationMs ?? apiDurationMs`（删 `?? durationMs` 兜底），并扣掉对应的未计时下行（显式输出时长扣 `untimedSubagentOutputTokens`，`apiDurationMs` 路径扣 `untimedOutputTokens`）；`Number.isFinite` 与 `> 500` 双闸，不达标不出速率。
- **双端面板**：`SessionUsageChip.tsx` / `mobile/src/components/SessionUsageSheet.tsx` 仅消费 `mergeSessionUsageTotals`，覆盖率不足时隐藏速率、台账段与赛马段仍照常并入总量。

## 六、8 个引擎逐家对齐

- **`omp`（主线逐调用精确修复）** —— `accountUsage()` 改读同帧 `message.duration` 并按 `responseId → messageId → timestamp` 三级去重累加（删掉 `turnDurationObservedMs` 与 `onTurnEnd` 覆盖写）；`turn.ended.apiDurationMs` 直接取 `usage.mainGenMs`；非活跃回合的迟到 `message_end` 落 `addBackground`（进 background 池而非被丢弃）；子代理批次把 `entry.durationMs` 随 token 同批提交（`{ subagentDurationMs, turnId }`）。
- **`pi`** —— `dialectInbound` 解码 `message.durationMs` / `responseId` / `messageId` / `timestamp`；`piAdapterEvents` 按 `responseId` 去重累加（零 token 的中止调用也记时长），`compaction_end` 与 `compact()` RPC 显式标 `untimed`。
- **`codex`** —— `snapshotInFlightUsage()` 补出 live `mainGenMs`（`wall − busyMs`）与 `pool.b` 的未计时子代理输出（此前在途快照既丢时长也没声明未计时）；`apiDurationMs` 仅在 `> 0` 时下发（不再发 `0`）。
- **`opencode`** —— 子代理 step 边界时长入槽；`bookChildUsage` 对「无开槽 turn」改走 `addBackground`（不再落进会被 `resetAfterTurnEnd` 清掉的 root `state.acc`）；压缩 fallback 快照保留 `byModel` / `toolCalls` / 全部 timing 字段。
- **`claude`** —— 删除 `backgroundDurationMs` 与 `addBackgroundDurationMs`；workflow `run` 墙钟不再冒充生成时长（改 `untimed`，契约 412）；迟到 `result` 的 post-settle 用量显式 `untimed`。
- **`kimi`** —— 新增 `addSubagentStepUsage()` → `addSubagentRaw`：子代理 token 标 `lane: 'subagent'` + `untimed`，不再冒充主线 step 把速率分子撑大。
- **`dsh`** —— 同上，`addTurnUsage` 改 `addSubagentRaw`；删除 `backgroundDurationMs` 与 `addBackgroundDurationMs(runWallMs)`（workflow 成员 run 墙钟不再当 `genMs`）。
- **`antigravity`** —— 插件声明 `subagent: 'transcript-clock'`；workflow 转写时钟产出的 `generationMs` 走 timing，单 planner 无时钟时退回 `untimed`。

## 七、跨层：XAgent 跨代计时、结算折叠、远端投影

- **XAgent（`src/shared/xagent.ts` + `ChildRunner.ts` + `XAgentService.ts`）** —— 新增 `XAgentTimingTotals` 与记录字段 `timingBaselineForRetask` / `timingBeforeHandover` / `timingCarriedForward`；`mergeResumedTiming` / `subtractRetaskTiming` / `timingOfRecord` 三个纯函数收口。retask 复用同一子会话时按基线**扣减**（不再把 Task 1 的累计时长带进 Task 2）；交接（handover）前后两段时长相加而非覆盖；`compactPrunedTasks()` 裁剪祖先记录时把时长顺延进 `:carried` 分段。`pickAuthoritativeUsage()` 改为显式返回 `{ snapshot, fromSnapshot }`，`terminateWithAbort()` 只在真命中会话累计快照时才扣基线（防 0-token 快照把正输出结算结果误减）。
- **结算折叠（`src/main/infra/turnSettle.ts`）** —— `fold()` 按回合把 `(genMs, rateMs, rateOutput)` **成对**累加；`turnGenMs <= 0` 的回合其 output 整份计入 `untimedOutputTokens`；`TurnSettleResult` 透出 `genMs / rateMs / rateOutput`，`ChildRunner` 以**原子三元组**从快照取值（不再 `snap.rateMs ?? result.rateMs` 混源、也不再凭空造 `fallbackRateOut`）。
- **跨端投影（`src/main/remote/settingsProjection.ts` + `src/shared/remote.ts`）** —— `permission.toolCallId` / `permission.resolvedAt` / `ask_user.resolvedAt` 进帧：手机端 `standaloneWaitMs` 不再恒 0，`llmMs` / `toolMs` / `genMs` / `tokensPerSec` 与桌面同值；`turn_end.usage` 补投影 `toolCalls` / `untimedOutputTokens` / `untimedSubagentOutputTokens`（DSH 子代理工具调用数与未计时集合双端一致）。

## 八、门禁 G1–G8（把「时间代数」与真实数据活链路补齐到可执行）

| ID | 门禁 | 落地 |
|---|---|---|
| G1 | 编译期必填 | 计费 `usage.sample` 的 `timing` 由类型系统强制；`feedUsage` / `TurnUsageAccumulator.add*` 的 `timing` 均为必填 |
| G2 | 静态守卫 + 棘轮 | 新增 `scripts/usage-timing-guard.mjs`（TS AST）守四条：①按引擎目录统计 `untimed: 'engine-no-signal'` 并按 `scripts/usage-timing-baseline.json` **只减不增**；②`usageCheckpointLedger.append` 白名单外调用判红；③`InFlightUsageSnapshot` 只许在 `EngineAdapter.ts` 以别名定义；④K3 之外禁新增私有 `turnDuration*` / `backgroundDuration*` 状态。带 `--selftest`（12 组反例），已挂 `typecheck:web` 与 `run-gates` 的 `ci-static` |
| G3 | 运行时不变量 | `turnInvariantLedger` 新增 `usage.timing-conservation`（`runtime` 档）：工具与独立审批等待都按**区间**记账，`busyUnion = toolUnion(工具 ∪ 等待)`；`apiDuration > wall + 1s` 物理超界在任何分支前先判；生产运行时只检物理超界（合法 `otherMs` 不误报），确定性测试档额外检下界亏空，并对 `turn.retry.*` / 压缩 notice / `error` / `aborted` / 未计时样本 / 仍开着的阻塞卡做豁免；前台工具转后台时**冻结其分离前的前台区间**而非整段抹零。逻辑拆到 `src/main/engine/turnTimingConservation.ts`（`SessionManager` 从插件档注入 `usage.timing`，`checkTimingDeficit` 生产默认关） |
| G4 | 录制回放 | `test/snapshot/omp.replay.test.ts` / `test/piSnapshot.replay.test.ts` 动态从 `wire.jsonl` 求和各步 `message.duration` 作为预期真值，断言 `turn.ended.apiDurationMs` 与之和一致；多步场景硬性要求采到至少一份正输出在途快照（不是 `if (pos.length)` 空转） |
| G5 | 端到端一致 | 新增 `test/conformance/usageTiming.conformance.test.ts`：真实适配器 + 真实 `SessionUsageRuntimeCoordinator` + 真实 `UsageLedger` + 真实 `usageSummary`，覆盖多步累加、30s 巡检 / lossy `turn.ended` / `disposeAll` 三路径「`output > 0 ⇒ genMs > 0`」、undo 前后守恒、`genMs` 单增（0 token）也触发重写 |
| G6 | 性质测试 | `test/conformance/usageSummary.property.test.ts`（`fast-check`，从 `src/shared/` 迁到 `test/conformance/` 满足 `check-reuse` R2）：合并速率必落在各已计时分量的 `[min, max]` 之间、速率界定不等式、`llm + tool + wait + other = wall` 守恒 |
| G7 | 回退守恒 | `src/main/usage/usageConservation.test.ts` 新增 undo 端到端：回退前后 output / genMs / `tokensPerSec` 严格守恒、`wallMs` 合并正确 |
| G8 | 契约与接缝 | `scripts/contract-verify.json` 把 215 / 251 / 376 / 391 升为强绑定、412 补绑 OMP 与 checkpoint 测试；`scripts/seam-packs.json` 的 `engine-pipeline-conformance` 扩到引擎叶子文件、`usage-pricing-rollup` 纳入本次全部新增/扩展用例与 `usage-timing-guard.mjs`；`scripts/contract-verify.mjs` 增重复 JSON 键检测（含 `\uXXXX` 等价重键） |

## 九、验证与待实测

- **静态**：`npm run typecheck` 四段（`node` / `web`（含全链静态守卫 + `usage-timing-guard` 与 `--selftest`）/ `mobile` / `tests`）exit 0；`usage-timing-guard: OK（1780 个文件，untimed=24）`；`contract-verify: OK（契约 715 条，强绑定 346）`；`baseline-ratchet-guard` / `run-gates --selftest` / `run-seam-tests --validate-only` / `run-seam-tests --selftest` / `engine-contract-binding-guard` 全通过。
- **Lint**：本次涉改 118 个 `.ts/.tsx` 文件 `oxlint -D no-unused-vars -D no-floating-promises` **0 error / 0 warning**（`src/shared/remote.ts` 保留上游既有的 2 处未使用类型导入，不属本次改动面）。
- **定向 Vitest**（按契约 417 **未跑全量**）：核心/一致性/UI/检查点/XAgent 一批 **31 文件 / 570 例全绿**；8 引擎适配器 + 全部录制回放一批 **29 文件 / 391 例全绿**（其中 `codex.appServer.replay.test.ts` 的 `subagent` 场景曾出现一次异步 `subagentMetaFetch` 回填与 `thinking.delta` 的排序竞态，单独复跑 **26/26 通过**）。快照 `expected.json` 仅新增时长与未计时字段（`dsh` / `kimi` / `opencode` 补 `untimedOutputTokens`，`pi` 补 `mainGenMs` / `genMs` / `apiDurationMs`），无既有字段被改写。
- **改动边界**：`node scripts/scope-guard.mjs --scope .dev/scope-session-50286820.json` 通过；另有 2 个并发会话在途文件（`test/scenario/race.journey.test.ts`、`test/snapshot/journey.test.ts`）按契约 359 原样保留、未回退。
- **待用户实测**（本会话无真机/真实 Electron 窗环境）：
  1. **OMP 多步回合**：跑 ≥5 轮工具循环，确认 LLM 耗时 ≈ 各次调用耗时之和、工具耗时只在几十秒到几分钟量级（不再上百分钟）、单回合 `t/s` 与面板同量级；
  2. **在途 30s 检查点 + 强退恢复**：长回合跑过 30s 时面板 LLM 耗时/墙钟/速率同步上涨且无爆表；强退重启后该回合仍带 `genMs` / `wallMs` 与正常速率；
  3. **子代理并发**：触发 OMP 异步/批量子代理与 OpenCode 子代理，确认子代理 token 与生成时长同批入账、速率不飙升、首步时长不为 0；
  4. **Undo 守恒**：对已完成回合执行提问级回退，撤回前后 LLM 耗时合计、墙钟合计与速率一致；
  5. **双端一致**：同一条含审批等待的 Codex / OpenCode 会话，桌面芯片与手机用量详情页的 LLM 耗时、工具调用数、速率（或 `—`）一致。

## 十、行为口诀

**「分子分母必须同生同死 —— token 进哪个槽，时长就进哪个槽；没测到就明说 `untimed`，别拿 0 冒充测到了；速率只在『有计时的那部分』上算，覆盖率不够就老实显示 `—`；工具耗时只认实测区间并集，永远别用总时长减 LLM 反推」**。
