# 4.350 移动端重启中断任务一键恢复（首页聚合卡 · 赛马/列表内联继续 · 会话详情行条 · 已读与中断解耦）

> 2026-11-13 落地 · 手机端补上与桌面总控台同构的一键续跑能力：重启打断的任务在首页聚合成一张卡、在会话卡与赛马条就地露出「继续」、在会话详情输入框上方常驻恢复行条，且**看一眼上下文不再丢恢复入口**。

## 1. 概述与设计背景

用户诉求：「程序重启中断的任务，桌面是可以一键恢复的，手机端怎么也设计一个这样的交互呢，界面要优雅美观」。

核对现状，桌面端早已成体系：总控台活跃工作台有「N 项被打断」计数与 `继续执行未完成 (N)` 批量按钮、被打断卡有整宽「继续处理」、赛马泳道有单行 `[ ▶ 继续 ]` 与 `继续未完成赛马 (N)`。手机端却只投影了**状态**没有投影**动作**：

- 普通会话只有 `StatusBadge` 一个 6px 琥珀点（`interrupted`），首页既没有计数也没有恢复入口；且 `isSessionActive` 未纳入 `interrupted`，被重启打断的会话会被大组默认 7 条限额折叠掉；
- 定时任务的「继续剩余 N 项」卡（`InterruptedCronCard`）藏在「更多 → 定时任务」二级抽屉里，首页看不见；
- 赛马被打断只能进赛场页点右上角播放键，首页赛马条只读；
- 更隐蔽的一处：手机端打开会话即发 `session.markRead`，而主进程的已读收敛会**连带清掉 `interrupted`** —— 用户想先点进去看清中断在哪，退出后恢复入口就静默消失。

属**功能设计遗漏补齐**：重启中断恢复只规划了桌面端入口，手机端只规划到「状态投影」，漏了「在哪恢复 / 怎么恢复 / 看上下文不丢标记」这一整层交互设计。

## 2. 核心改动细节

### 2.1 首页顶部聚合恢复卡（`InterruptedTasksCard.tsx`）

- **位置与形态**：挂在待审批提醒卡之后、会话列表之前；暖琥珀卡（`color-mix(in srgb, var(--warn) 8%, var(--bg-panel))` + 1px `--warn` 描边 + `rounded-[18px]`），与首页现有动态卡同源，不新增色板。
- **汇聚口径**：普通会话按 `!archivedAt && !!session.interrupted` 且非 `running` / `awaiting` / `starting` / 投递在途过滤，按 `interrupted.at` 降序；定时任务走 `selectInterruptedCronRuns` —— 每个任务只取最新一次 run，要求 `interrupted === true`、未被本次会话忽略、且仍有非 `done` 项。
- **仅 1 项**：直接展成单条行动卡（引擎圆图标 / 标题 / 摘要行 / 相对时间 + 右侧 `[▷ 继续]` + `×`），零折叠零多余层级。
- **≥ 2 项**：默认折叠成一行摘要头（琥珀点 + `{n} 项任务因重启中断` + `[▷ 全部恢复]` + 折叠箭头），展开后 `max-h-[220px]` 内部独立滚动，既守住 `SwipeRail` 离场动画的最大高度，也不把下方会话列表顶出视口。
- **恢复语义**：单条与批量都走 `session.resumeInterrupted` / `cron.trigger { onlySessionIds }`；`Promise.all` 并行唤醒，成功 `haptics.notification('success')` + toast，失败保留卡面可重试；进行态只在按钮内部换 `BrandSpinner`。
- **暂退与自愈**：外层 `SwipeRail` 左滑暂退（带撤销 Toast），暂退签名 = 全部中断项的 `s:<id>:<interrupted.at>` 与 `c:<runId>` 排序拼接后写 `localStorage['cs.mobileInterruptedSnooze']`；签名一变（新中断出现 / 时间戳更新）卡自动重现。

### 2.2 赛马条就地恢复（`HomeRaceResumeChip.tsx`）

- 判据复用跨端语义真源 `@shared/race` 的 `raceResumeDirectly(r)`（= `interrupted` 且停在可重跑的工作阶段），手机端不另写本地判据。
- **单场**：首页赛马条右侧直接露出 `[▷ 继续]`，点击 `e.stopPropagation()` + `resumeRace(r.id)` 原地开跑，不强跳赛场页；主按钮宽度同步让位（`flex min-w-0 flex-1`）以保持整行同轴。
- **多场**：聚合卡头部在有可直连恢复项时追加 `[▷ 全部恢复 (N)]`（`HomeRaceBatchResumeChip`，`Promise.allSettled` 并行，部分失败给 warning 触觉 + 成功条数 toast），展开列表的每一行同样带 chip。
- 进行态统一在 chip 内部换 `BrandSpinner`，不叠加第二条动效。

### 2.3 列表卡标题行轻入口（`SessionCard.tsx` · `HomePage.tsx`）

- `HomePage.isSessionActive` 纳入 `s.interrupted`：被重启打断的会话与 `running` / `awaiting` / 后台活跃同列第一梯队，不被组内 7 条限额折叠。
- `SessionCard` 在标题行（相对时间旁）新增 20px 暖琥珀圆钮：`canInlineResumeInterrupted = !!interrupted && !busy && !engineStarting && !bgRunning && !raceAwaiting`，静态态只画 `Play`，请求在途才换 `BrandSpinner`；`role="button"` + `Enter` / `Space` 键盘可达，`stopPropagation` 保证不误开详情页。恢复成功后主进程清 `interrupted` 并回推 patch，卡面自动回到普通态。

### 2.4 会话详情：保留中断标记 + 输入框上方恢复行条（`InterruptedResumePill.tsx` · `SessionPage.tsx`）

- **已读与中断解耦**：`SessionPage` 的挂载与离开统一走 `mobile/src/store/interruptedTasks.ts` 的 `visitSessionMarkRead` / `useSessionReadLedger`，调用 `session.markRead({ sessionId, keepInterrupted: true })` —— 只清未读角标，保留可恢复状态，用户看完上下文仍能续跑。
- **行条注册**：`railSlots` 末位新增 `interrupted` 槽位（契约 80 的相对序在 `test/conformance/rails.conformance.test.ts` 中同步冻结），经 `RailRow` / `RailRowButton` / `RailIconSlot` 渲染（契约 49 / 443），左侧图标槽是静态琥珀点（不在类别槽转圈），右侧 `[▷ 继续处理]` 胶囊内部才换 `BrandSpinner`。
- **可见性门控**：`useInterruptedResumeView(sessionId, session?.interrupted, busy || effectiveArchivedView)` —— 忙碌态与归档查看态收起，空闲且未被暂退时放行。
- **两种退出**：同级 `×` 永久取消提醒（`session.markRead` 清 `interrupted`，桌面同步生效），左滑暂退只写本机签名 `localStorage['cs.mobileInterruptedPill.<sessionId>'] = interrupted.at`（时间戳变化后自动重现），均带撤销 Toast。

### 2.5 主进程与远程 RPC：单一提示词真源 + 已读/中断解耦

- **提示词单一真源（`src/shared/interruptedPrompt.ts`）**：`INTERRUPTED_RESUME_PROMPT` 与 `getInterruptedResumePrompt(lang)` 同时被桌面 `src/renderer/src/i18n/domains/mission.ts`（`mcInterruptedResumePrompt`）与远程 RPC 消费，手机端不再抄第二份字面量。
- **已读补丁纯函数（`src/main/engine/session/markReadPatch.ts`）**：`applyMarkReadMetaPatch(meta, opts)` 返回需要推送的 patch；`keepInterrupted` 时补丁**只含 `unread: false`**、绝不含 `interrupted: undefined` 键（否则对象展开会把目标对象的 `interrupted` 静默擦除）。`SessionManager.markRead(sessionId, opts?)` 改为消费该 patch 后持久化并回推 `session.meta`。
- **RPC 处理器（`src/main/remote/rpcSessionInterrupted.ts`）**：`session.markRead` 支持 `keepInterrupted: true`；新增 `session.resumeInterrupted` —— 按桌面设置语言取单一真源提示词（`msgLang()`），经既有 `sessionSend` 同链路投递，自动继承 busy 守卫（4009 → 手机端转「任务已在执行中」）、nonce 去重与恢复后清算 `interrupted`；手机端未带 nonce 时服务端补 `randomUUID()`。
- **体量回退**：`rpcHandler.ts` 把上述两个处理器抽到独立模块、并把 `session.setPinned` / `session.setLocked` 合并为 `sessionToggleFlag`，净回落到 arch-budget 基线以下；手机端恢复编排集中在 `mobile/src/store/interruptedTasks.ts`（含 RPC 包装、乐观态、暂退签名、cron 选择），不推 `remoteStore.ts` 体量。
- **超时与协议**：`mobile/src/rpc/client.ts` 为 `session.resumeInterrupted` 登记 15s 超时（与 `session.send` 同档）；`mobile/src/rpc/protocol.ts` 的 `SessionSummary.interrupted` / `CronRun.interrupted` 沿用既有投影字段，无新增 wire 字段。

### 2.6 移动端新词条

`mobile/src/i18n/{types,zh,en}.ts` 增 `interruptedCardSingleTitle` / `interruptedCardMultiTitle` / `interruptedResume` / `interruptedResumeTask` / `interruptedResumeAll` / `interruptedResuming` / `interruptedKindCron` / `interruptedDismiss` / `interruptedDismissToast` / `interruptedPillLabel` / `interruptedPillDismissToast` / `interruptedResumeStarted` / `interruptedResumeBatchDone` / `interruptedResumeFailed` / `interruptedBusy` / `raceHomeResumeAll` 十六键，三处齐备（契约 206）。

## 3. 涉及文件

- **共享 / 主进程**：`src/shared/interruptedPrompt.ts`（新建）、`src/renderer/src/i18n/domains/mission.ts`、`src/main/engine/session/markReadPatch.ts`（新建）、`src/main/engine/SessionManager.ts`、`src/main/remote/rpcSessionInterrupted.ts`（新建）、`src/main/remote/rpcHandler.ts`。
- **移动端**：`mobile/src/store/interruptedTasks.ts`（新建）、`mobile/src/components/InterruptedTasksCard.tsx`（新建）、`mobile/src/components/InterruptedResumePill.tsx`（新建）、`mobile/src/components/HomeRaceResumeChip.tsx`（新建）、`mobile/src/components/SessionCard.tsx`、`mobile/src/pages/HomePage.tsx`、`mobile/src/pages/SessionPage.tsx`、`mobile/src/rpc/client.ts`、`mobile/src/rpc/protocol.ts`、`mobile/src/i18n/{types,zh,en}.ts`。
- **测试与规范**：`src/main/remote/rpcHandler.interrupted.test.ts`（新建）、`src/main/engine/SessionManager.remoteQueue.test.ts`、`mobile/src/components/{InterruptedTasksCard,InterruptedResumePill,SessionCard.interrupted}.test.tsx`（新建）、`mobile/src/pages/{HomePage.interrupted,SessionPage.interrupted}.test.tsx`（新建）、`test/conformance/rails.conformance.test.ts`、`docs/agents/mobile.md`（契约 561）。

## 4. 验证

- 定向 **16 文件 / 136 例全绿**：`SessionManager.remoteQueue`、`rpcHandler.interrupted`、`rpcHandler.rename`、`rpcHandler.sessionLifecycle`、`InterruptedTasksCard`、`InterruptedResumePill`、`SessionCard.interrupted`、`SessionCard.bgBadge`、`HomePage.interrupted`、`HomePage.raceNoticeDismiss`、`HomePage.raceStrip`、`SessionPage.interrupted`、`rails.conformance`、`i18nParity`、`race`、`CronSheet.multi`。关键锚点：`keepInterrupted` 只清 `unread` 且补丁不含 `interrupted` 键；`session.resumeInterrupted` 中英双语均取单一真源提示词、busy 回 4009；卡面单条/多条两态与批量并行恢复；`SessionCard` 静态零 spinner 且点按不开会话；`HomePage` 可直连恢复赛马不跳转；`SessionPage` 挂载与卸载都以 `keepInterrupted: true` 调 `session.markRead` 并渲染恢复行条。
- `npm run typecheck`（node / web 及治理守卫 / mobile / tests）通过；`node scripts/rpc-wire-parity-guard.mjs` 通过（`missing 0`）；`arch-budget-guard` 通过（`rpcHandler.ts` / `SessionPage.tsx` 回落至基线以下）。按契约 417 **未跑全量**。
- **待用户实测**（当前会话无真机 PWA + 桌面重启链路）：
  1. 桌面有任务在跑时强制重启应用，手机端首页会话 Tab 顶部应浮现暖琥珀恢复卡；
  2. 只有 1 项时应是单条行动卡，点 `[▷ 继续]` 桌面立刻接续、点 `×` 清提醒、左滑暂退并可撤销；
  3. 有 ≥2 项时应是「N 项任务因重启中断」摘要头，点开可逐项恢复，点 `[▷ 全部恢复]` 并行唤醒；
  4. 先点进中断会话看上下文再返回：未读黄点消失但恢复入口仍在（首页卡 + 列表卡 `[▷]` + 详情行条），从任一处继续都能接上；
  5. 被打断的赛马在首页赛马条直接点 `[▷ 继续]` / `[▷ 全部恢复 (N)]` 应原地恢复推进，不跳赛场页。

## 5. 行为口诀

**「看进来不擦标，退出去还能续；三处入口同一源，一处全恢复滑走也能找」**。
