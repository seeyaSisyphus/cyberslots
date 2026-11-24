# 4.351 Antigravity (agy) 周限额预热（7d 起表）—— 账号 × 限额桶双端配置 · 后台周期自动触发 · 手动立即预热 · 结果弹窗收纳

> 2026-11-15 落地 · 新增「周限额预热」能力：周限额（7d）刷新后自动向选定限额桶发一条极简消息，使 7 天滚动计时真正开始计时；账号 × 限额桶双维度配置，桌面与手机端同源同形。

## 1. 概述与设计背景

用户诉求：「agy 引擎设置里增加个预热功能，可以让用户选择账号，模型与思考深度，以及预热词（默认 hi）。注意模型列表思考深度组件的复用。用途：周限额刷新后触发一次预热，让 7d 开始滚动。」

核对现状：agy 的 `/usage` 额度分三条独立通道 —— `thirdParty`（Claude / GPT）、`gemini`、`argon`（Gemini 4 Argon），每条通道各有 `5h` 与 `weekly` 两个窗口；账号池也早已按槽位隔离凭据、支持多账号串行切号（见 [04-23-antigravity-accounts.md](04-23-antigravity-accounts.md) / [04-25-antigravity-failover.md](04-25-antigravity-failover.md)）。但**「周限额刷新后如何让 7d 真正开始滚动」这一层从未设计**：额度刷新只改读数，服务端周窗口的滚动计时需要真实发出一条请求才会启动，界面上没有任何入口、没有任何状态、也没有任何台账防止同一周期重复触发。

属**功能设计遗漏补齐**（新功能，非纯代码 bug）：缺口有三处 —— ①「周限额刷新 → 触发预热」的自动链路没有设计；②「账号有分级（部分账号没有 Claude / Argon 桶）」这一既有事实没有被建模，选一个全局模型必然让低级账号报错；③预热结果无处查看，用户无法判断「到底预热了没有 / 哪个桶生效」。

## 2. 核心改动细节

### 2.1 共享判定层：配置模型 + 分桶过滤 + 周期判定（`src/shared/antigravityWarmup.ts`）

- **配置模型**：`AntigravityWarmupSettings = { enabled, slots[], prompt, channels }`；`channels` 按 `thirdParty` / `gemini` 两条通道各自持有 `{ enabled, modelId?, effort? }`（2026-11-25 起 Argon 并入 Gemini，见文末同名小节）。**按桶而非按账号配置** —— 一份模型配置即可覆盖多账号，执行时再与每个账号实有桶求交集。
- **账号分级的表达**：`antigravityAccountAvailableChannels(account)` 从账号实测 `/usage` 窗口反推它真实拥有的通道集合（`quota` 未拉取或为空时返回 `undefined` = 未知分级，与「确实没有该桶」严格区分）。执行时对每条通道求交集：无该桶的账号记 `skipped-tier`（预期结果，非错误），**不报错也不阻塞其它桶**。
- **周期判定（`evaluateChannelWarmupNeed`）**：weekly 窗口剩余 `< 0.999` → 跳过（已滚动）；`5h` 窗口硬耗尽 → 跳过并给出下一个重置时刻；weekly 剩余额满但尚未开始滚动 → `warm`。同周期去重靠 `isWarmedInObservedCycle`（精准命中 `lastWarmedResetsAt`；或预热 / 真实对话发生在尚未拿到新 `resetsAt` 的休眠阶段 → 其后 7 天 + 1 小时容差内首次观测到的未来 `resetsAt` 归属该次起表，见 §2.7）；「服务端已重置但仍报旧 `resetsAt`」的滞留场景由 12 小时休眠冷却兜底。
- **配置清洗**：`sanitizeAntigravityWarmup` / `mergeAntigravityWarmupPatch` 做字段级合并（`modelId` / `effort` 传 `null` 或空串显式清除），并用 `isWarmupModelCompatibleWithChannel` 拒绝**跨桶错配**的模型（例如把 Gemini 模型填进 Claude 桶）。
- **跨桶真源上提**：`antigravityChannelForModel` / `antigravityRequiredQuotaWindows` / `ANTIGRAVITY_QUOTA_CHANNELS` 由 `src/main/engine/antigravity/antigravityQuota.ts` 上提到 `src/shared/antigravity.ts`，主进程与双端共用一份判定。

### 2.2 主进程：调度服务 + 单进程多桶 ACP 执行器

- **调度服务（`src/main/engine/antigravity/antigravityWarmup.ts`）**：`AntigravityWarmupService` 单例，注册账号池的 `onQuotaUpdated` 回调 + 6 小时巡检兜底；到期按 `resetsAt + [30m, 3h]` 随机错峰，单次唤醒只挑 1 个到期槽，跨槽全局冷却 20–40 分钟（详见 §2.7）。**每槽位串行队列**（`queueBySlot`）保证同一账号不会并发跑两次预热；自动检查可合并去重，但**手动 `runNow` 永不丢弃**。
- **账号池纪律**：`auth-required` 账号走**非 force** 查询（严守账号池既有的「登录态失效后暂停后台探测、避免周期性弹 Google OAuth」纪律），`restricted` 账号直接跳过；执行器捕获到鉴权失效时调 `accountPool.noteAuthRequired(slot)` 回报，粘性暂停后续自动探测。
- **台账**：`userData/antigravity/warmup-state.json`，原子写（tmp + rename）落盘，损坏时留证副本并降级；记录每账号每桶的 `lastWarmedAt` / `lastWarmedResetsAt` / `lastObservedResetsAt` / 最近一次结果。
- **执行器（`src/main/engine/antigravity/antigravityWarmupExecutor.ts`）**：`runAntigravityWarmupBatch` 起一个**只读、无文件工具、无终端**的 ACP 进程（`clientCapabilities.fs` 全 false、`requestPermission` 一律取消），在单进程内按通道依次切目标模型 → 按会话实况校验并下发 `thought_level` → 发送预热词；桶间 1.5–4 秒随机间隔，单桶默认超时 45s、每多一桶 +30s，全程单一超时预算 + `AbortSignal`，`resolveSpawn` 抛错也被兜住。`session/new` 响应顺带提取并缓存模型目录，不再前置单独探目录（详见 §2.7）。
- **工作目录隔离**：预热会话的 `cwd` 用 `userData/antigravity/warmup-scratch/slot-<N>`（0700），按账号槽隔离，不落在账号凭据目录里。

### 2.3 双端设置页（桌面 `AntigravityWarmupSection.tsx` / 手机 `AntigravityWarmup.tsx`）

- **结构**：①「启用周限额自动预热」开关 + 最近一次预热时间（L2 常驻副标）；②「预热词」单行输入（空值回落 `hi`，桌面 `onBlur` + `Enter` 失焦保存、手机同款，卸载时冲刷未失焦草稿）；③「参与预热的账号」复选列表（仅多账号平台显示，每行附**实测桶摘要**「已检测桶：Claude / GPT · Gemini · Gemini Argon」，契约 149 的金色勾选框是选中态唯一真源）；④「限额桶与模型设置」两组（2026-11-25 起，原三桶的 `argon` 已并入 `Gemini`，见文末同名小节），每组一个桶开关 + 模型选择 + 思考深度选择。
- **组件复用**：模型选择走共享 `@shared/modelCatalog` 的 `withCurrent` + `<Select items>` / `<MobileSelect listStyle="model">`（底层即跨端共享的 `ModelList`，自带 provider 分组、搜索阈值、Accent 勾号）；思考深度走 `effortLabel` + 同款选择器，**不另写星尘滑块**。
- **目录合并**：当前激活账号若缺某个桶的模型（典型：激活的是只有 `gemini` 桶的免费号），前端按需补采就绪备用槽的目录并按 `mergeAntigravityCatalogModels` 去重合并，保证「Claude / GPT」桶仍能选到模型。
- **结果收纳（用户实测反馈后的收口）**：多账号逐桶明细原先直接平铺在设置页，把页面撑得很长。现改为**主页面只留一行摘要**（最近预热时间 + 「查看预热结果」按钮），点击后弹出：手机端贴底 `Sheet`、桌面端 `DialogFrame` 模态框；弹窗内**账号邮箱独占顶行**、每个限额桶**独占一行**，两者严格分行不再混排。

### 2.4 跨端协议与持久化

- 设置字段 `AppSettings.antigravityWarmup` 落 `settings.json`；桌面 `settingsSet` 与手机 `settings.update` 共用 `mergeAntigravityWarmupPatch` 做**字段级合并**（改一个桶不会洗掉兄弟桶与账号列表）。
- IPC：`antigravity:warmup-status` / `antigravity:warmup-run` / `antigravity:warmup-updated`；远程 RPC：`antigravity.warmupStatus` / `antigravity.warmupRun`；实时推送事件 `antigravity.warmup`（手机端 store 订阅，桌面端经 IPC 推送）。
- 状态投影：`toPublicSettings` 下发 `antigravityWarmup`（经 `sanitizeAntigravityWarmup` 消毒），手机端 `PublicSettingsPatch` 走字段级合并。

### 2.5 台账生命周期收口：槽位失效即清理（2026-11-17）

- **用户报障与判据**：「agy 引擎设置，账号都删除了，在预热历史里还显示『账号 7』」。台账按**槽位号**记账，原设计只规划了「同周期去重 + 原子落盘」，**漏了「账号槽被移除 / 退出登录时台账的生命周期收口」**：`AntigravityAccountPool.removeSlot()` / `logout()` 早已发出 `onSlotInvalidated`，预热服务从未订阅；`status()` 把台账槽位原样投影，双端结果弹窗查不到账号时回落成「账号 N」。槽号还可被回收复用（`addSlot` 取编号空间隙），残留的 `lastWarmedResetsAt` 会被后来入住的账号继承（假历史 + 误判「本周期已预热」而跳过）⇒ **功能设计遗漏**（非纯代码 bug）。
- **改法（`src/main/engine/antigravity/antigravityWarmup.ts`）**：① `status()` 只投影 `pool.getSlots()` 内的槽位；② `start()` 订阅 `pool.onSlotInvalidated`，`removed` / `logged-out` 时删除该槽台账并原子落盘、清 `pendingAutoSlots`，`activeAborts` 由 `Set<AbortController>` 改为 `AbortController → slot` 映射并**按槽中止在途 ACP 会话**；③ 新增 `pruneOrphanAccounts()` 在启动时剪掉池外槽位的旧残迹（旧版本升级后首个启动即自愈）；④ `evaluateAndRunSlot()` / `processSlot()` / 执行循环三处按池内槽位早退，**绝不 `ensureAccountLedger`** 把已清台账写回。
- **测试**：`src/main/engine/antigravity/antigravityWarmup.test.ts` 新增 3 例（移除 / 退出登录清台账且 `runNow` 不复活；`status` 不报孤儿槽位 + `start()` 剪旧台账；执行中被移除即 `abort` 且台账不写回）。定向 4 文件 / 91 例全绿；真实数据**副本**回归（台账 `1..7` + 管理槽 `1,3,4,6` → 状态与台账均收敛为 `1,3,4,6`）。
- **行为口诀**：**「台账只认池内的槽：槽没了台账就没，池外的槽一个都不报」**。

### 2.6 合规降噪收口（2026-11-18，详见 4.342 §18）

- **轮询降频与滚动期休眠**：`ANTIGRAVITY_WARMUP_INTERVAL_MS` 与 `STALE_QUOTA_MS` 从 `5m / 4m` 收敛至 **6 小时**；新增 `allEnabledChannelsRollingUntilFutureReset`（支持快照过 10 分钟 TTL 后的持久化台账回退），只要全部启用通道均已知未来 `weekly.resetsAt > now`，后台到点前 **0 次**拉起 `/usage`。
- **执行器与目录零切模**：`antigravityWarmupExecutor.ts` 在 `session.models.availableModels` 已带 variant 矩阵时跳过冗余 `loadSession` RPC，并与 `antigravityCatalogProbe.ts` 统一上报 `clientInfo: { name: 'CyberSlots', version: '0.1.0' }`；桌面 `AntigravityWarmupSection.tsx` 与远程 `antigravityAccounts.ts` 移除后台自动唤醒备用就绪槽探测目录。

### 2.7 错峰单槽滴灌、单进程批量与真实对话抵扣（2026-11-18，调度与执行瘦身）

- **背景与判据**：多账号同机预热仍是固定节奏 —— 每个巡检 tick 遍历全部到期账号、周重置后固定 5s 抖动、默认预热词恒为 `hi`、同一账号每个限额桶各起一次 ACP 进程、预热后立即强刷 `/usage`。这既是明显的自动化指纹（同机多号同步探测），也带来重复进程与额度探测；原设计按「单账号单桶一次性预热」规划，**漏了多账号错峰、真实使用抵扣与单进程复用** ⇒ 功能设计遗漏补齐。
- **① 三档随机错峰（`src/shared/antigravityWarmup.ts` / `src/main/engine/antigravity/antigravityWarmup.ts`）** —— 周期计划落台账 `plannedResetAt` / `plannedWakeAt`：周重置或休眠到期后加 **30 分钟 ~ 3 小时**随机错峰；每次自动唤醒只随机挑 **1 个**到期账号槽执行，执行后写全局 `nextGlobalAutoAt`，相邻不同账号至少间隔 **20 ~ 40 分钟**；服务刚启用时另加 **2 ~ 8 分钟**冷启动静默。计划跨重启保留（不重掷），到期仍失败 / 未完成则顺延一个错峰量；`auth-required` 槽改为按 6 小时巡检节奏复查，不再每 tick 探测。
- **② 单 ACP 进程批量（`antigravityWarmupExecutor.ts`）** —— 同一账号的多个限额桶改为 `runAntigravityWarmupBatch` 在**一个**只读 ACP 进程内依次切模型 / 思考档并发送预热词，桶间加 **1.5 ~ 4 秒**随机间隔；默认超时 45s 基础上每多一桶 +30s；`session/new` 响应顺带经 `extractAntigravityCatalogFromSession` 提取模型目录并缓存（与目录探针同一实现，仅默认槽设 authority；目录为空 / 已中止 / 已有同 CLI 版本缓存时不覆盖），不再为预热前置单独起目录探测进程。每通道结果经 `onChannelComplete` 即时入账，进程销毁前统一收尾。
- **③ 真实对话抵扣与周期归属** —— `AntigravityWarmupService.noteSlotModelUsed(slot, modelId)` 由主进程 `turn.ended`（排除 error / cancelled / interrupted / userStopped）调用：按模型解析额度通道，把该通道记为本周期已预热（有未来 `weekly.resetsAt` 则记 `lastWarmedResetsAt`，否则按 12h 休眠冷却 + 错峰排下一次），真实使用过的桶不再补发预热；额度缓存过期（>30 分钟）时回退台账里仍大于当前时刻的 `plannedResetAt` / `lastObservedResetsAt` / `lastWarmedResetsAt`，不误删已持久化的周期归属。预热完成**不再立即强刷 `/usage`**；首次观测到的未来 `weekly.resetsAt` 若落在 `lastWarmedAt` 之后 7 天 + 1 小时容差内，即归属该次起表（`isWarmedInObservedCycle`，精准命中容忍 ±5 分钟服务端抖动），避免多一次额度探测。
- **④ 降噪细节** —— 默认预热词不再固定 `hi`，从 `hi / hello / hey / hi there / ok` 五个短语随机取一条（用户自定义预热词保持原文）；预热 `cwd` 按槽隔离为 `warmup-scratch/slot-<N>`（0700）；`status()` 不再投影没有任何可见状态的空账号行。
- **⑤ 验证** —— 定向 `npx vitest run` **5 文件 / 44 例全绿**（`antigravityWarmup.test.ts` 含单进程三桶批量、30m~3h 错峰单槽 / 20m~40m 跨槽冷却 / 冷启动静默 / 跨重启保留计划、`onQuotaUpdated` 不抢跑且不调 `warmCatalog`、真实对话抵扣、成功判据与尾通道回填、缓存过期保留 `futureReset`；`antigravityCatalogProbe.test.ts` 的目录提取复用；`src/shared/antigravityWarmup.test.ts` 的 7d 周期归属与 14 天边界；双端设置面板不变）；`npm run typecheck` 四段 exit 0；按契约 417 **未跑全量**。**待用户实测**：多账号开启自动预热后，同一时刻只应有一个账号被预热，预热进程数 = 账号数而非桶数，预热后不再多一次 `/usage` 探测；真实对话用过的桶当天不应再自动预热。
- **行为口诀**：**「一次只叫一个号，号间隔二十到四十分钟；一个进程走完所有桶，真聊过的桶不再补；预热完不抢着查额度，七天内首次看到的重置就认账」**。

### 2.8 成功判据、生命周期与错峰状态机加固（2026-11-18，纯 bug 修复）

- **背景与判据**：§2.7 落地后对调度与执行器做了一轮只读审核，发现六类实现缺陷（判定面过窄、会话与进程生命周期、状态机边界），均与既定设计不符而非功能缺项 ⇒ **纯 bug 修复**（避坑模式登记 `BP-ENG-027`）。
- **① 成功判据不再只看 RPC（`antigravityWarmupExecutor.ts`）** —— `agy` 会把硬额度耗尽（`⚠ Individual quota reached…`）、`⚠ Agent execution terminated due to error.` 与服务终止错误放在 **正常 assistant 正文 + `end_turn`** 里而不 reject JSON-RPC。执行器现累积每次 `session/prompt` 的正文尾部（有界），经 `decidePromptStop` 同时校验 `stopReason`、配额耗尽通知、终止文案与失败日志（`acp-server-*.log` 尾部 / `stderrTail`），`quota` / `terminal` / `cancelled` / 未知停止原因一律落 `error`；`429 / RESOURCE_EXHAUSTED` 归为 `quotaExhausted`，冷却直接取该桶 `weekly.resetsAt`（无则 12h 休眠），异常退出附 `stderrTail` 摘要（契约 173）。403 的 `details` 经 `extractWarmupErrorText` 保留原文，`restricted` 照旧锁槽。
- **② 会话与进程生命周期** —— 上一桶失败或旧版 CLI 需重置 `thought_level` 时，先把 `activeSessionId` 置空再 `closeSession`，`newSession` 成功后才重新赋值（中途失败不会向已关闭 `sessionId` 发 RPC）；`loadSession` 回退遇到 auth / restricted 立即重抛。`disposeProcess()` 以共享 in-flight promise 实现幂等，abort / deadline / finally 三处都真正等到进程树退出（`SIGTERM` → 3s → `SIGKILL` 宽限）；因受限 / 鉴权失效 / 超时 / 中止提前 `break` 时，未执行的尾通道统一回填同一错误并逐桶 `onChannelComplete`；桶间等待被 `withDeadline` 超时即清理定时器与 abort 监听。
- **③ 目录缓存守卫（`antigravityCatalogProbe.ts`）** —— `rememberAntigravityCatalog` 不再接受空目录覆盖既有缓存；预热侧仅在未中止、目录非空、且该 `catalogKey + cliVersion` 尚无缓存时写入；`initVersion` 缺失回落 `probeAntigravityVersion`。混合 variant 矩阵下无变体后缀的模型（如 `gpt-oss-120b-medium`）回落初始 `thought_level` 档位，不再丢 efforts。
- **④ 错峰状态机（`src/shared/antigravityWarmup.ts` / `antigravityWarmup.ts`）** —— 5 分钟「刚预热」保护窗不再把紧邻的新周期推到 7 天后（`nextWakeAt` 取 `min(futureWeeklyReset, lastWarmedAt + 5m)`）；`/usage` 报错（非 `ready`）与 `auth-required` 也按 30m–3h 错峰退避，不再 60s 紧循环；离线 >24h 的陈旧 `plannedWakeAt` 重新掷错峰；`logout(slot)` 用 `slotGenerations` 世代守卫阻止在途批任务回写台账 / 误标状态；`runNow` 全通道跳过时仍刷新 `lastRunAt` 并用 `try/finally` 保底 `reschedule()`；`hasDueWarmupChannelReset` 只在周桶仍满（≥99.9%）时才信任「重置后已查过」的缓存，避免重置边缘先查过一次就压 6 小时。
- **⑤ 验证** —— 定向 `npx vitest run` **5 文件 / 44 例全绿**（新增：`end_turn` 伪装的配额耗尽 / 非 `end_turn` 停止原因 / 中途 `newSession` 失败 / 403 熔断与尾通道回填；缓存过期保留 `futureReset`、`runNow` 全跳过刷新 `lastRunAt`、`/usage` 报错退避、退出登录不回写残迹；混合目录矩阵提取）；`npm run typecheck` 四段 + 全链静态门禁 exit 0（`engine-lifecycle-bypass-guard` 预热与目录探针文件 **0 违规**、`arch-budget-guard` 新增越界 0、`contract-verify` 通过）；`oxlint --type-aware` 0 error；`npm run verify:artifacts` 通过；按契约 417 **未跑全量**。**待用户实测**：真实账号撞上 `end_turn` 伪装的配额耗尽时，预热应记「失败」并等到 `resetsAt` 而非静默记成功；403 预热应锁槽且后续桶不再发。
- **行为口诀**：**「成败看正文与停止原因，不看 RPC 有没有回包；关过的会话不再发 RPC，杀进程要等它真退出」**。

## 3. 涉及文件

- **共享层**：`src/shared/antigravityWarmup.ts`（新建）、`src/shared/antigravityWarmup.test.ts`（新建）、`src/shared/antigravity.ts`（跨桶真源上提 + 账号实有桶判定 + 目录合并）、`src/shared/types.ts`（`AppSettings.antigravityWarmup`）、`src/shared/remote.ts`（公开投影类型）、`src/shared/ipc.ts`（IPC 通道与 API 面）。
- **主进程**：`src/main/engine/antigravity/antigravityWarmup.ts`（新建，调度服务）、`src/main/engine/antigravity/antigravityWarmupExecutor.ts`（新建，单进程多桶 ACP 执行器）、`src/main/engine/antigravity/antigravityWarmup.test.ts`（新建）、`src/main/engine/antigravity/accountPool.ts`（`noteAuthRequired` 上报口 + 额度变更订阅）、`src/main/engine/antigravity/antigravityCatalogProbe.ts`（`resolveSpawn` 兜错 + 目录 authority 只由默认槽更新）、`src/main/engine/antigravity/antigravityQuota.ts`（跨桶判定改由共享层再导出）、`src/main/remote/antigravityWarmupRpc.ts`（新建，RPC 适配与补丁校验）、`src/main/remote/rpcHandler.ts`（RPC 路由 + 设置补丁校验）、`src/main/remote/settingsProjection.ts`（公开投影）、`src/main/config/settings.ts`（默认 / 迁移 / 局部合并写入）、`src/main/ipc.ts`（IPC 处理）、`src/main/index.ts`（服务装配、状态推送、退出时销毁）、`src/preload/index.ts`（preload 暴露）。
- **桌面端**：`src/renderer/src/components/AntigravityWarmupSection.tsx`（新建）、`src/renderer/src/components/AntigravityWarmupSection.test.tsx`（新建）、`src/renderer/src/components/SettingsAntigravity.tsx`（挂载）、`src/renderer/src/i18n/domains/antigravity.ts`（30 个双端键值）。
- **移动端**：`mobile/src/components/settings/AntigravityWarmup.tsx`（新建）、`mobile/src/components/settings/AntigravityWarmup.test.tsx`（新建）、`mobile/src/components/SettingRow.tsx`（导出共享 `Toggle`）、`mobile/src/pages/SettingsPage.tsx`（挂载 + `applyPublicSettingsPatch` 字段级合并）、`mobile/src/rpc/protocol.ts`（wire 投影）、`mobile/src/store/remoteStore.ts`（状态订阅）、`mobile/src/i18n/{types,zh,en}.ts`（30 个键值）。

## 4. 验证

- 定向 **12 文件 / 234 例全绿**（`src/shared/antigravityWarmup.test.ts`、`src/main/engine/antigravity/{antigravityWarmup,antigravityQuota,accountPool}.test.ts`、`src/main/remote/rpcHandler.settingsPatch.test.ts`、`src/main/config/settings.test.ts`、`src/renderer/src/components/AntigravityWarmupSection.test.tsx`、`mobile/src/components/settings/{AntigravityWarmup,AntigravityAccounts}.test.tsx`、`mobile/src/pages/SettingsPage.{engineDefaults,parity}.test.tsx`、`test/i18nParity.test.ts`）。关键锚点：分级交集（高级号三桶全预热 / 免费号只有 `gemini` 桶，其余记 `skipped-tier`）、同周期幂等去重与跨重启台账持久化、新周期再次触发、非隔离凭据平台只预热默认账号 1、`auth-required` 后阻塞后台强刷且不丢弃并发 `runNow`、跨桶模型错配被清洗拒绝、双端结果弹窗的账号行 / 桶行 DOM 严格分行。
- `npx tsc --noEmit -p tsconfig.web.json` / `-p mobile/tsconfig.json` / `npm run typecheck:tests` 通过；`npm run lint` 通过（基线内 141/144，无新增违规）；`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` 全部通过（新增越界 0）。按契约 417 **未跑全量**。
- **2026-11-18 调度瘦身与加固批次**：定向 `npx vitest run` **5 文件 / 44 例全绿**（`src/shared/antigravityWarmup.test.ts` / `src/main/engine/antigravity/{antigravityWarmup,antigravityCatalogProbe}.test.ts` / 双端预热面板用例），覆盖单进程三桶批量、30m~3h 错峰单槽与 20m~40m 跨槽冷却、冷启动静默与跨重启保留计划、真实对话抵扣、`end_turn` 伪装的配额耗尽与非 `end_turn` 停止原因、中途 `newSession` 失败与 403 尾通道回填、缓存过期保留 `futureReset` 与 `/usage` 报错退避；`npm run typecheck`（node / web / mobile / tests 四段 + 全链静态门禁，含 `engine-lifecycle-bypass-guard` 预热与目录探针 **0 违规**、`arch-budget-guard` 新增越界 0）exit 0；`oxlint --type-aware` 0 error；`npm run verify:artifacts` 通过；按契约 417 **未跑全量**。
- **待用户实测**（本会话无真实多账号 agy 登录态与手机真机连线）：
  1. 桌面与手机端「设置 → 引擎 → Antigravity」应看到「周限额预热」区块：开关、预热词、参与预热的账号（每行带实测桶摘要）、两组限额桶（模型 + 思考深度，2026-11-25 起）；
  2. 点「立即预热」后点「查看预热结果」：弹窗内每个账号邮箱独占顶行，其下每个限额桶独占一行，付费号应有「已预热 · <模型名>」，免费号缺桶应显示「账号无此桶」而非报错；
  3. 开启自动预热后，同一周限周期内重复查看不应产生第二次预热；某账号未登录时不应每 5 分钟自动弹 Google 登录页。
  4. 多账号开启自动预热后，同一时刻只应有一个账号被预热，预热进程数 = 账号数而非桶数；真实对话用过的桶当天不应再自动预热；上游以 `end_turn` 返回配额耗尽时预热应记失败并等到 `resetsAt`，403 应锁槽且后续桶不再发。

## 5. 行为口诀

**「按桶配一次按号取交，缺桶跳过不报错；周期只触发一次，台账原子落盘；结果收进弹窗，账号与桶各占一行」**。

**调度瘦身与加固（2026-11-18）**：**「一次只叫一个号，号间隔二十到四十分钟；一个进程走完所有桶，真聊过的桶不再补；预热完不抢着查额度，七天内首次看到的重置就认账；成败看正文与停止原因，不看 RPC 有没有回包」**。

## 2026-11-17：桌面端预热模块独立与卡片扁平化

**判据**：属**功能优化**（视觉层级收口，不改变预热调度、分桶与台账逻辑）。用户反馈周限额预热与基础配置、账号池全部套在同一张外框卡片里，「边框套边框太多层级」，且账号复选行、限额桶行各自再套内层边框，页面显得厚重。

**实现（`src/renderer/src/components/AntigravityWarmupSection.tsx`）**：

- 预热区块从 `AntigravityConfigCard` 内部移出，成为独立 `<section data-settings-section>`：标题、说明与「立即预热」按钮在框外，内容只保留一层 `<SettingGroup>`。
- 「参与预热的账号」去掉内层 `border` 方框，改为 `-mx-2 divide-y divide-line/40` 的细线分隔行；复选按钮沿用契约 149 中性行。
- 三条限额桶合并进同一张预热卡片，每桶收敛为单行：`桶名（w-28）` + 模型 `Select` + 思考深度 `Select`（均带 `border-line bg-bg-input` 规范边框）+ 右侧 `Toggle`；窄屏 `flex-wrap` 换行，不拉宽整卡。
- 最近预热状态与「查看预热结果」收进卡片底栏（`bg-bg-panel/50`），结果弹窗关闭按钮对齐契约 234 的 1:1 正圆。
- **测试与验证** —— `AntigravityWarmupSection.test.tsx` 3 例全绿，新增断言：整块只有 1 个 `divide-y.rounded-xl.border` 容器、账号复选行的父级不含 `border`、桶模型触发器带 `border` 与 `bg-bg-input`。与账号卡 / 登录用例合计 3 文件 23 例全绿；类型与静态守卫结果见 [04-23-antigravity-accounts.md](04-23-antigravity-accounts.md) 同日小节。按契约 417 **未跑全量**。
- **待用户实测**：设置 → 引擎 → Antigravity → 周限额预热：整块只有一层圆角外框，账号行无内层边框，三条限额桶的模型 / 思考深度下拉与开关在同一行齐平，底部状态栏与「查看预热结果」正常。

## 2026-11-25：限额桶收敛为两桶（Claude / GPT · Gemini）

**判据：功能设计收口** —— 上游 `agy 1.5.16` 已把 Argon 额度并入 `Gemini Models` 主池（详见 [04-352](04-352-antigravity-account-fleet-and-channel-aware-failover.md) §17），预热的三桶配置里 `argon` 桶既不可能被账号拥有、模型选择器也筛不出该桶的模型，双端设置页等于多一行永不工作的控件。

**改法**

- **共享层（`src/shared/antigravityWarmup.ts`）** —— `ANTIGRAVITY_WARMUP_CHANNELS` 随 `ANTIGRAVITY_QUOTA_CHANNELS` 收敛为 `['thirdParty','gemini']`；`antigravityWarmupChannelLabel` 只剩 `Claude / GPT` 与 `Gemini`，`antigravityWarmupAccountTierLabels` 删掉 `Gemini + Argon` 合并标签（直接按账号实有桶给名）。
- **配置清洗** —— `sanitizeAntigravityWarmup` / `mergeAntigravityWarmupPatch` 只遍历两条通道，旧 `settings.json` 的 `channels.argon` 静默丢弃：不迁移成其它桶、不影响兄弟桶的字段级合并；`isWarmupModelCompatibleWithChannel` 的跨桶错配拒绝照旧。
- **台账兼容（`src/main/engine/antigravity/antigravityWarmup.ts`）** —— `restoreChannelLedger` 只接受 `thirdParty` / `gemini` 两键，旧 `warmup-state.json` 的 `argon` 桶结果加载时忽略；`noteSlotModelUsed` 删掉「argon 无桶时改记 gemini」的补偿分支（`antigravityChannelForModel` 现在直接给出 `gemini`）。
- **不变面** —— 错峰单槽滴灌、单进程多桶批量、周周期幂等台账、真实对话抵扣、结果弹窗（账号邮箱与限额桶分行）与双端模型 / 思考深度选择器全部照旧；账号复选行的实测桶摘要只显示账号真实拥有的两桶。

**验证** —— 定向 `npx vitest run src/shared/antigravityWarmup.test.ts src/main/engine/antigravity/antigravityWarmup.test.ts src/renderer/src/components/AntigravityWarmupSection.test.tsx mobile/src/components/settings/AntigravityWarmup.test.tsx mobile/src/components/settings/AntigravityWarmup.sync.test.tsx` 全绿（锚点：免费号只有 `Gemini` 桶时 `thirdParty` 记 `skipped-tier`、旧 `argon` 台账与旧桶配置被忽略、两桶在单进程内批量执行）；`npm run typecheck` 四段与全链静态门禁通过；按契约 417 **未跑全量**。**待用户实测**：设置 →「周限额预热」只剩 `Claude / GPT` 与 `Gemini` 两组桶，旧配置升级后不会冒出 Argon 行。

**行为口诀**：**「上游只剩两个桶，预热就只配两组 —— 旧 argon 台账与旧 argon 配置一律丢弃，不做迁移」**。
