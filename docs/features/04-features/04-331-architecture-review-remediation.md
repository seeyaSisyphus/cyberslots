# 4.331 架构审核与整改批次（跨端 steer 真实回执 · DSH 模式有效默认值 · 用量速率口径统一）

> 2026-10-26 落地：对「多引擎接入 / 双端对等模块复用 / 复杂模块可维护性」做一轮系统架构审核后，按**用户可见行为**筛出三处**功能设计遗漏**并收口。同批的纯 bug（`actualType` 归一准入、引擎重试假恢复、队列手势中止被当成完成、门禁棘轮只比数量）与纯重构（`engineRetry` 叶子、`useQueueDrag` Hook、`WorkflowAgentRow` 叶子、跨端共享件接线）只记在 [bug-patterns/index.md](../../bug-patterns/index.md) 与提交信息里，不重复进功能列表。

- **关联文档**：[04-12-engine-layer.md](04-12-engine-layer.md)（引擎适配层）、[04-47-dsh-engine.md](04-47-dsh-engine.md)（DSH 引擎）、[04-85-mobile-queue-snapshot-sync.md](04-85-mobile-queue-snapshot-sync.md)（手机端队列快照）、[04-95-mobile-cron.md](04-95-mobile-cron.md)（手机端自动任务）、[04-99-mobile-session-usage-sheet.md](04-99-mobile-session-usage-sheet.md)（用量抽屉）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目。
- **涉及核心文件**：
  - steer 回执：`src/renderer/src/store/remoteSteerAck.ts`（新增叶子）、`src/renderer/src/store/chatStore.ts`、`src/main/engine/SessionManager.ts`、`src/main/engine/session/remoteQueueAckTracker.ts`、`src/main/remote/rpcHandler.ts`、`src/shared/ipc.ts`、`src/main/ipc.ts`、`src/preload/index.ts`、`mobile/src/pages/SessionPage.tsx`、`mobile/src/rpc/protocol.ts`
  - DSH 模式：`src/shared/dshPresets.ts`、`mobile/src/components/EnginePicker.tsx`（新增叶子）、`mobile/src/components/CronSheet.tsx`、`mobile/src/pages/HomePage.tsx`、`src/renderer/src/components/ScheduledView.tsx`
  - 用量速率：`src/shared/usageSummary.ts`、`src/main/engine/SessionManager.ts`

---

## 一、跨端 steer（引导）回执三态：受理 / 投递 / 结果未决不得混同

### 现象与根因（判据：功能设计遗漏）

手机端把桌面排队消息「引导」进当前回合时，回执语义只规划了「事件已转发给渲染层」这一层：

- **空闲直发把「已发起调用」当「已发送」** —— `steerQueued` 空闲分支原先 `void sendPromptTo(...)` 后立即返回 `sent`，真正的投递与失败发生在之后的 `sessionPrompt`。工作区未信任、引擎启动失败、适配器拒绝时，手机已收到成功回执、桌面队列项却已删除 → 消息静默丢失。
- **RPC 超窗被当失败** —— 渲染层回执上限 5s，而 steer 的文档提取 / 视觉转写 / 启动等前置处理可达约 90s。超时后手机提示「引导失败，请重试」，桌面原 steer 却可能随后受理 → 用户重试即重复注入。
- **未知队列项被冒认成功** —— 用「是否见过同 ID」判断会把已消费与从未存在的项混为一谈。

属**功能设计遗漏**：引导链路只规划了「排队 → 注入」的正常路径，漏了「投递点在哪、超时算不算失败、重试如何幂等」这三件事。

### 落地细节

- **主进程投递确认（`SessionManager.prompt` 的 `ack: 'dispatch'`）** —— 到达既有 `markDispatched()` 投递点即 resolve `{ delivered: true }`，**完整回合仍由原 continuation 收尾**（`dispatchingEnd`、异常处理、种子清理、消息落库都不提前）；默认调用不传该参数，行为逐字不变，公开 arity 不变。`PromptDeliveryResult` 经 `shared/ipc` → 主进程 IPC → preload → 渲染层全链透传。
- **空闲直发必须等投递确认** —— `chatStore.steerQueued` 空闲分支 `await sendPromptTo(..., 'dispatch')` 成功后才摘队列并返回 `sent`；失败保留同一队列项并回执 false。忙闸同时看 `sending` 与 `dispatching`（`steerLive` 同口径），避免投递 continuation 期间被第二条 steer 抢占成并发 prompt。
- **队列来源的投递中止不回填输入框** —— 队列项仍持有同文时，`applySessionDispatchAborted` 只撤乐观气泡、不回填 `composerDrafts`，否则「队列一条 + 输入框一条」会在下个回合再发一次。
- **超时 = 未决，不是失败** —— `RemoteQueueAckTracker` 抛具名 `RemoteQueueAckTimeoutError`；`remote.steer` 的 RPC 出口把它映射为 `{ ok: true, pending: true }`（迟到 ack 不改写已返回结果，终态以队列快照对账），明确拒绝仍是错误。手机端据此分流：`pending` 保留在途态并拉快照、不引导重试；`sent` 按「已作为新消息发送」处理、不再置 `steerAcked`；确定拒绝才清乐观态。
- **同队列项单飞幂等（`remoteSteerAck.ts` 新叶子，契约 448）** —— 键 = `sessionId + queueItemId + 原文`，在途 Promise 共享，只有 `steering` / `sent` 算成功；`moved` / `head` / `none` 与未知项一律 ack false。成功集合有界保留，供「RPC 已超窗、操作随后成功」的迟到重试复用；**不按 ID 前缀或历史同号猜送达**。
- **手机端本机项不被卡死** —— 只有 synced 项适用「超窗按未决保留」（其真源在桌面队列，可被快照对账）；本机项超时仍清乐观态，行保持可编辑/可删，避免停在不可取消的「引导中」。

### 行为口诀

> 受理看引擎、投递看主进程、超时只说「未决」；队列项还在就绝不另发一份。

---

## 二、DSH 模式（agent preset）有效默认值双端同源 + 桌面定时任务入口

### 现象与根因（判据：功能设计遗漏）

- **显示值 ≠ 实际执行值** —— 手机端新建对话 / 无头定时任务在用户没点模式时，选择器按 roster 的 `isDefault` 高亮，但提交的 `agentPreset` 是空值；主进程真实回退链是「请求值 → `settings.engineDefaults.dsh.agentPreset` → roster 默认」。设置页默认改成 `minimal`、roster 默认仍是 `standard` 时，界面高亮 `standard`、实际跑 `minimal`。
- **桌面入口缺一档** —— 契约 268 要求「所有能创建 dsh 会话的入口都能选模式」，桌面定时任务的绑定/无头两套表单都没有 preset 选择，只能落到设置默认。

属**功能设计遗漏**：模式选择只按「新建对话页」规划了默认值解析与入口，漏了自动任务两个入口与「设置默认优先于 roster 默认」这条回退链。

### 落地细节

- **共享解析单一真源（`src/shared/dshPresets.ts`）** —— 新增 `resolveEffectiveDshPreset(presets, configured)`：`configured` 且**落在 roster 内**才生效 → 否则 roster `isDefault` → 首项 → `undefined`（空 roster 不硬编码 `standard`）。configured 失效时返回 roster 默认，与主进程 `agent-preset/not-found` 降级重建后的实际结果对齐，UI 不再显示一个已被引擎丢弃的值。
- **手机端显示与提交同源** —— `EnginePicker` 抽出为纯展示叶子（新增 `mobile/src/components/EnginePicker.tsx`），删除「自行按 roster 默认兜底」的隐式行为，只呈现父级传入的生效值；`CronSheet` / `HomePage` 用同一解析结果同时驱动高亮与 `session.create` / `cron.save` 载荷，用户手选优先、目录后到不覆盖手选、切离 dsh 一律清除。
- **桌面定时任务补齐入口** —— `ScheduledView` 复用 `useEngineCatalogs(true).dshCatalog.presets`（不新开 RPC），绑定模式（「统一切换到」选中 dsh）与无头模式（引擎选中 dsh）各出一档 `SlideTabs small` 模式选择；提交按目标引擎收敛，切换引擎时经同一函数算出生效值。
- **写入口与运行入口同源（`src/main/cron/CronService.ts`）** —— `sanitizeCronAgentPreset()` 是任务落库的唯一闸口：只有「有效执行引擎 = dsh」（独立任务看 `engine`、绑定任务看 `switchEngine`）且值为合法非空字符串时保留（trim + ≤64 字符），其余一律规整为 `undefined`；存量加载走同一函数并在值变化时触发迁移标记。同引擎但 preset 不匹配时**明确失败**而不是「照常执行」：DSH 的 preset 是会话身份（首回合后 `agent-preset/locked`，无事后切换入口），任务卡显示 `minimal`、实际跑在 `standard` 会话里等于对用户撒谎，因此置 `error` 并给出「模式创建后不可更改，请新建会话或改用匹配模式的任务」。

### 行为口诀

> 一个解析函数算出生效模式；显示什么就提交什么，切走 dsh 就清空。

---

## 三、用量生成速率口径统一（面板 = 合并 output / 合并 genMs）

### 现象与根因（判据：功能设计遗漏 —— 两处口径不一致，收口对齐）

`TurnOutputDurationTracker` 产出的 `outputDurationMs` 被面板当成速率分母消费，而契约 391 明确面板速率必须读 `genMs`（父级 `llmMs` + Σ`subagentDurationMs` + 台账 + 赛马归并），且分子必须与「↓ 下行」同集合。两者叠加后，含派生流的回合会在「LLM 耗时」行与「生成速率」行给出互相矛盾的数字（同一回合按 `genMs` 是 92 t/s、按 `outputDurationMs` 是 100 t/s），tracker 自身注释也写着「面板不消费本字段」。

属**功能设计遗漏**：单回合提示字段与面板聚合口径只规划了「都叫耗时」，漏了两者的集合范围不同（单回合纯输出流 vs 全量下行 + 派生流）。

### 落地细节

- **`src/shared/usageSummary.ts`** —— `summarizeMessages` 逐回合按 `genMs > 0 && output > 0` 累计 `rateMs` / `rateOutput`；`mergeSessionUsageTotals` 三源（本会话 + 台账 + 赛马）各自合并 `output` 与 `genMs` 后重算 `tokensPerSec = 合并 output / (合并 genMs / 1000)`，保证「速率 × genMs = ↓ 下行」逐位可验算；`rateMs` / `rateOutput` 仅保留为快照字段，不再参与面板除法。`outputDurationMs` 只服务单回合提示。
- **台账兜底行** —— 中断 / 在途回合的 checkpoint 行同样按 `genMs` 入账，`output-only` 与 `duration-only` 两类残行不得用聚合 `genMs` 回退冒算。

### 行为口诀

> 面板速率只认 genMs；分子分母同集合，能逐位验算。

---

## 四、验证

- **定向测试**：本批提交内的 24 个测试文件 **483 例全绿** —— `errorDetail` / `dshPresets` / `usageSummary` / `usageLedger` / `chatStore.remoteSteerAck` / `chatStore.cancelSteer` / `remoteQueueAckTracker` / `rpcHandler.steerCancel` / `SessionPage.steerCancel` / `SessionManager.checkpoint` / `EnginePicker` / `CronSheet.dshPreset` / `HomePage.dshMode` / `ScheduledView.dshPreset` / `CronService.dshPreset` / `SessionUsageChip.disclosure` / `SessionUsageSheet` / `engineRetry` / `OpencodeAdapter` / `dshFileEdit` / `DshAdapter.changes` / `useQueueDrag` / `WorkflowAgentRow` / `TurnParts.workflowCard`。
- **类型与门禁**：`typecheck:node` / `typecheck:mobile` / `typecheck:tests` exit 0；`lint` 通过（违规 174 / 基线 188，基线外无新增）；`arch-budget-guard` OK（新增越界 0 / 基线增长 0，可收紧 4）；`airspace-guard` / `check-reuse` / `check-deps` / `ui-guard` / `hooks-guard` / `agents-md` / `notes-guard` / `engine-literals` 均 OK。`typecheck:web` 的 tsc 与上述静态门全通过，仅 `contract-verify` 被**并发会话新增的契约 471 / 472 尚无绑定**阻断（非本批范围）。
- **可失败性**：`rpc-wire-parity-guard` 新增「等量替换」反例（同一数量下换身份必须转红），29 组 selftest 通过。
- **移动端像素**：离屏 Electron 探针 `ALL PASS`（交付态图标槽与阶段行箭头槽左缘残差 0；`--revert` 复刻态可检出约 28/27px 回退，次行右缘按 `clientWidth` 排除真实 scrollbar gutter 后对齐）。
- 按契约 417 **未跑全量**（受控全量入口留给发布前）。

## 五、待用户实测

1. **steer 超窗**：手机引导一条已委托桌面的排队消息，人为让前置处理超过 5s（大图转写 / 冷启动）——手机应显示「已请求引导」而非失败，稍后队列快照自行收敛；重复点击不得出现两条相同消息。
2. **steer 空闲直发**：会话空闲时引导一条排队消息，在未信任工作区上应停在信任确认、队列项仍在；确认后只发一次；取消后队列项可编辑。
3. **DSH 模式一致性**：设置页把 dsh 默认模式设为 `minimal`（roster 默认仍 `standard`）→ 手机新建对话、手机无头定时任务、桌面无头定时任务三处高亮都应是 `minimal`，保存后任务详情与实际运行模式一致。
4. **桌面定时任务模式**：绑定会话「统一切换到 dsh」时可选模式并回显；切离 dsh 后保存的载荷不再带 `agentPreset`。
5. **用量面板**：跑一个含子代理的回合，单回合提示的速率与面板「生成速率」应各自自洽，面板满足「速率 × LLM 耗时 = ↓ 下行」。

---

## 六、同日复审收口（补记）

前一轮交付后按「逐条核实再修」复核，确认并修掉两处仍属**功能设计遗漏**的问题，外加一轮注释/死代码清理与 HEAD 可构建性修复。

### 1. DSH 模式：目录未就绪时保存不得抹掉已存模式

- **现象**：编辑一个既有 dsh 定时任务，若保存时模式清单（`agentPresets/list`）还没到、拉取失败、或该引擎段被目录预算放弃，保存后的 `agentPreset` 会从 `minimal` 变成空 —— 任务静默退回「跟随设置默认模式」，任务卡显示与实际运行不符。
- **根因**：`dshPresetFor` 直接返回 `resolveEffectiveDshPreset(roster, configured)`，而该函数在 roster 为空时按「无法判定」返回 `undefined`；写入侧把「无法判定」当成了「应清空」。属**功能设计遗漏**：只规划了「目录就绪后如何收敛」，漏了「目录未就绪时写入准入」。
- **改法（`ScheduledView.tsx` / `CronSheet.tsx`）**：`dshPresetFor` 先分流 —— 非 dsh 一律 `undefined`；dsh 且 roster 为空时**原样返回**已配置值（`configured || 设置默认`），绝不擦成空；只有 roster 就绪才交给 `resolveEffectiveDshPreset` 做「落在 roster 内 → roster 默认 → 首项」的有效性收敛。显示与提交仍共用同一函数。
- **回归锚点**：桌面 + 手机各两条 —— ①roster 空 + 既有 `minimal` 保存后仍为 `minimal`；②roster 空且无既有值时不凭空造出模式。改回 `return undefined` 后两条用例精准转红（已实测）。

### 2. opencode 引擎自动重试的用户可见信号（契约 425）

- **现象**：opencode 引擎内部重试（`session.retry.scheduled`）此前只驱动 `turn.retry.*` 折叠态；重试等待期没有任何 surface 帧，界面与「真卡死」同形（真机曾出现 300s 退避链上长时间无提示）。桌面只在**已有错误卡**时把重试挂成脚注，而引擎内重试不产错误卡 → 脚注无宿主，等于完全不可见。
- **改法（`engineRetry.ts` / `OpencodeAdapter.ts`）**：`EngineRetryTracker` 在**每条重试链首次调度**时发一条 `system.notice`，正文含失败原因（压缩空白、≤160 字）与「第 n/m 次」；按 `retryId` 去重（后续尝试只更新重试态，不刷消息流），结算或清空时复位去重集合。适配器把回合外/重放的迟到帧挡在门外（`if (this.turnDone)`），迟到帧不建立重试态、不公告。
- **回归锚点**：三条用例 —— 首次公告含原因与 `2/11`、同链第 3 次不重复公告、结算后新链重新公告、无失败原因时仍给出 `4/11` 进度。注掉 `announce()` 调用后两条用例转红（已实测）。

### 3. 注释漂移与死代码清理

- `SessionUsageChip.tsx` / `SessionUsageSheet.tsx` 的速率注释此前写成「只合并可靠 `rateOutput` / `rateMs` 样本」，与 `@shared/usageSummary` 的 `合并 output / 合并 genMs` 实现相反（评审误导来源）。注释已改回 genMs 口径并写明可逐位验算。
- 抽出 `EnginePicker` 后 `HomePage.tsx` 残留未使用的 `dshPresetDisplay` / `dshPresetLabel` 导入、`HomePage.dshMode.test.tsx` 残留未使用的 `root`、`OpencodeAdapter.test.ts` 残留未使用的 `beforeEach` 与 `beginTurn` 一并删除（不改行为）。

### 4. HEAD 可构建性修复（工程）

并行会话此前**提交了消费方却漏提交被依赖模块**，使 `HEAD` 快照的 `tsc` 无法通过（本次复核前 `git archive HEAD` 实测 node 配置 1144 条错误）。本次补齐：`spawnProbe.ts` 的进度版、`engineResumableDownload.ts`（+测试）、渲染层 CLI 升级文案键、手机端错误徽标文案键；`remoteService.ts` 把 `steerAcked` 从「已消费项」挪回「队列镜像项」（字段语义本就属于队列项）。补齐后 HEAD 快照四配置 `tsc` 归零。

### 5. 验证（补记）

- 定向：`engineRetry` / `OpencodeAdapter` / `CronSheet.dshPreset` / `ScheduledView.dshPreset` / `HomePage.dshMode` / `SessionUsageChip.disclosure` / `SessionUsageSheet` 共 **7 文件 161 例全绿**；`engineResumableDownload` + `spawnProbe` **2 文件 30 例全绿**。
- 门禁：`typecheck:node` / `typecheck:mobile` / `typecheck:tests` exit 0；`typecheck:web` 的 tsc 与 arch-budget / airspace / reuse / deps / ui / hooks / agents-md / notes / engine-literals 全通过（`arch-budget` 新增越界 0、基线增长 0）；`lint` 通过（基线外无新增）。`contract-verify` 仍被并发会话新增的契约 471 / 472 无绑定阻断（非本批范围；契约 473 已由其作者补齐绑定）。
- 按契约 417 **未跑全量**。
