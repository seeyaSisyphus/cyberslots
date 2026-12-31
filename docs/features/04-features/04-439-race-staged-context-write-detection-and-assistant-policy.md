# 4.439 分阶段赛马参考上下文的写盘轮判定、助手正文策略与双端默认隔离可见性

> 本模块是 [`04-20-model-racing.md`](04-20-model-racing.md) 「分阶段赛马第三人称参考数据块」与「发令台上下文摘录」小节的**增量修正与口径收口**（04-20 为存量棘轮模块，预算 0 余量，故拆为独立子模块）。代码提交 `bf7c8c7fa`（主体）、`5cd77027f`（角色解析兜底）、`0fd69aa67`（手机端用例）、`d0b14d0bb` / `e03df4146`（两处 UI 收口）。

## ① 痛点与判据

用户进入分阶段赛马（`build_audit` / `audit_repair`）后发现三类问题，由两路跨引擎只读审核（Kimi / DSH）交叉复核后收敛：

1. **写盘轮被误判成只读轮** —— 只读命令白名单按「命令外表」放行（PowerShell 只读 cmdlet 后面的括号子表达式、`where` / `sort` 别名、Windows `sort /O`、`scope-guard --scope` 指向产品文件），真实写盘不记变更、分阶段摘录也不默认隔离该轮助手汇报。
2. **「仅我的要求」仍带助手自述 / 默认隔离无法解除** —— 发令台算出了逐轮勾选，但 `assistantPolicy` 从未进入 `contextRecipe`，主进程两条通道各自兜底。
3. **默认隔离对用户不可见** —— 被系统默认隔离的实施汇报只在展开区逐轮可见，收起态看不到「有 N 轮被隔离」，也没有一键带上的入口。

判据拆分：**① 属纯代码 bug**（与既定「未知即可能写」的 fail-closed 设计不符，登记 `docs/bug-patterns/index.md` `BP-RACE-003`，不进功能流水正文）；**②③ 属功能设计遗漏补齐**（策略字段缺失、默认隔离缺可见入口与一键解除，写进本模块与当周变更流）。

## ② 写盘轮判定 fail-closed（`src/shared/shellMutationRisk.ts` · `src/shared/raceSeed.ts`）

- **PowerShell 只读 cmdlet 不再「见到名字就放行」**：新增 `READ_ONLY_PWSH_CMDLETS` 白名单（`Get-*` / `Select-*` / `Test-*` / `Format-*` / `Out-*` / `ConvertTo-Json` / `Sort-Object` 等），命中后还必须过 `hasPwshDynamicExec` —— 参数里出现 `$(`、`@(`、`(`、`)`、`[`、`]`、`{`、`}`、反引号或 `::` 一律判「可能写」。
- **别名与 Windows 专属参数**：`where` / `sort` / `diff` 走同一动态检查（这三个名字不再先落到 `READ_ONLY_BASE_COMMANDS` 快路径）；`hasSortOutputFlag` 识别 Windows `sort /O`、`/o:...` 与 `sort.exe /O...`，同时保留 Linux `sort /opt/list.txt` 为只读（按裸 `sort.exe` 与非路径基名区分）。
- **片段级判定单一真源**：把原先内联在 `commandMayWrite` 里的逐片段规则提取为导出的 `segmentMayWrite`，`commandMayWrite` 只剩「重定向 → 逐片段」两层，`raceSeed` 复用同一函数，不再各写一份。
- **流程声明豁免只认仓内路径**：新增 `commandMayWriteProduct`，在 `commandMayWrite` 之上仅豁免纯流程命令——`npm run scope:check` 与 `node scripts/scope-guard.mjs`（含 `./` 前缀，拒绝绝对路径与 `..` 穿越）；动作开关只允许一个（`--init` / `--check` / `--refresh-baseline`），`--scope` 的值必须是仓内相对 **`.dev/scope(?:-session-<id>)?.json`**，其余 token 一律判「可能写」。
- **补丁豁免补齐写形态**：`extractPatchPaths` 增加 `*** Move to:` 解析（此前只认 `*** Update|Add|Delete File:` 与 unified diff 的 `---`/`+++`），`isScopeBookkeepingOnlyWrite` 要求**所有** `locations` 与补丁内路径都是声明文件，`patchDeferred` / `diffDeferred` 为真时直接 fail-closed。

## ③ 助手正文策略单一真源与默认隔离可见（`assistantPolicy`）

- **派生真源**：`useRaceSeedController` 按 `withContext` / `seedMode` / 流程 `defaultSeedPolicy` / `defaultIsolatedCount` 派生 `assistantPolicy`——未带上下文 `undefined`；「仅我的要求」`exclude-all`；分阶段自动且仍有默认隔离轮 `default-isolated`；其余 `include-all`。同时新增 `defaultIsolatedCount`（仅 `conversation` 档统计已勾选、带助手正文、`assistantIsolationSource === 'default'` 的轮次）与 `onIncludeAllAssistant`（把这些轮次一次性转 `manual` 带上）。
- **全链路透传**：桌面 `RaceSetup` 与手机 `RaceFireSheet` 在两次 `buildRaceContextRecipe` 调用都传 `{ assistantPolicy }`；主进程通道 B `raceStagedInputSupport` 兜底 `assistantPolicy ?? (mode === 'user-only' ? 'exclude-all' : 'default-isolated')`，通道 A `SpecDistillService` 兜底 `assistantPolicy ?? (mode === 'user-only' ? 'exclude-all' : undefined)`，与「通道 A 只在有助手正文时回填」的既有语义对齐。
- **摘录构建器单点解释**：`buildStagedTranscript` 新增 `resolveTurnVisibility(id)` —— `exclude-all` 直接视作手动剥离（连无 `finalPlan` 的历史赛马卡一并隐藏，避免审计摘要漏出）；`include-all` 解除默认隔离但**不覆盖**用户手动剥离；`default-isolated` 维持逐轮分层。`lastEmittableIdx` 与正文渲染共用同一判定函数，杜绝「算长度时算进去、真渲染时被剥掉」。
- **双端可见入口**：`ContextSeedEditor` / `MobileContextSeedEditor` 在 `enabled && hasAssistantContext && mode === 'conversation' && defaultIsolatedCount > 0` 时渲染 `[data-seed-default-isolated]` 提示行「已默认隔离 N 轮实施汇报」+「全部带上」（手机端按钮 `inline-flex min-h-[44px] items-center` 守触控热区）；桌面同一提示行同时存在于展开区与嵌入底座两种形态。
- **字数口径与摘录同源**：新增 `estimateStagedSeedChars(items, lang, mode)`，分阶段态不再用 `serializeContextSeed`（后者会计入 `涉及文件：` 行与无 `finalPlan` 赛马卡的审计摘要，长审计报告可虚高数十倍），提示文案同步改为「剥离工具流水，助手分析按逐轮开关与默认隔离规则携带」。
- **首开与切档对齐模式默认**：`useRaceSeedController` 的首开重置与 `workflowMode` 切换改用 `seedItemsRef` 计算后同步落 state（避免 StrictMode 双 effect 下读旧值），未手动切档时按 `defaultSeedPolicy === 'staged-auto' && hasSeedAssistantContext` 自动选「完整对话脉络」，否则「仅我的要求」。

## ④ 附带收口（两处 UI）

- **移除桌面泳道头「打开执行会话」**（`d0b14d0bb`，用户明确不要）：该入口与侧栏角色会话、「变更」栏重复。删除 `openBuilderSession` 与会话存在时的 ↗ 按钮、`headerExtra` 传参及 `raceOpenBuilder` / `raceOpenBuilderLabel` 中英文文案；保留 `RaceCrumb` 深链/历史横幅（从外链进入角色会话仍可一键回赛马或宿主对话），`RaceView.tuneEntry.test.tsx` 改为断言入口已不存在。
- **去掉多路审计泳道「已完成裁决，等待其余槽位…」**（`e03df4146`，用户反馈）：先出结论的泳道底部多一行提示，导致各槽位执行框高度不齐。移除该行与 `raceAuditSettledWait` 中英文文案，泳道头「已出结论」状态保留（手机端本无该底栏）。

## ⑤ 验证（按契约 417 未跑全量）

- 定向 `npx vitest run`：`shellMutationRisk.test.ts`、`fileMutationRisk.test.ts`、`raceRequirementContext.test.ts`、`SpecDistillService.test.ts`、`ContextSeedEditor.test.tsx`、`RaceSetup.test.tsx`、`RaceFireSheet.seed.test.tsx`、`RaceFireSheet.dsh.test.tsx`、`useRaceSeedController.test.tsx`、`RaceStagedContextStore.test.ts` **全部通过**（新增用例含 PowerShell 括号/数组/静态方法/别名/`sort /O` 反例与 `sort /opt/list.txt` 正例、`scope-guard --scope` 越界与 `Move to` 反例、通道 A `user-only` / `default-isolated` / `include-all` 服务层断言、双端发令 `contextRecipe.assistantPolicy` 三态端到端断言、手机端提示行与 44px 热区）。
- 接缝包 `node scripts/run-seam-tests.mjs --files <本模块改动文件>` → `race-cross-end` **26 文件 / 413 例 + `check-reuse` + `check-deps` 全绿**。
- `oxlint`（本会话全部改动文件）**0 warning / 0 error**；`typecheck:node` / `typecheck:mobile` / `typecheck:tests` 通过；`tsconfig.web.json` 本会话改动文件零错误（并行会话在途文件报错未触碰）。
- **未跑全量**（`npm run test:full`）。

## ⑥ 待用户实测

1. 分阶段赛马（`build_audit` / `audit_repair`）带主对话上下文发令，收起态即应看到「已默认隔离 N 轮实施汇报」与「全部带上」；点「全部带上」后字数与「已带入」回执同步变大，发令后 Bot 引用的参考块应含这些轮次的助手分析。
2. 切「仅我的要求」发令：审计/执行提示词中的参考块只应含历史用户提问，不再出现「前任助手分析 / 实施汇报」。
3. 让执行者用 PowerShell 只读命令夹带写盘（如 `Get-ChildItem (Set-Content a.txt b)`）或 `scope-guard --scope src/x.ts`：该轮应被识别为实施轮（默认隔离其汇报），且工作区变更清单能记到这些写入。
