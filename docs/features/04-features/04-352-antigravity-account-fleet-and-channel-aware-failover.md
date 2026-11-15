# 4.352 Antigravity 账号舰队 —— 动态无限槽位 · 通道感知快速切号

> 2026-11-15 落地 · 把「4 个固定槽位」升级为**可按需扩展的账号舰队**：槽位数量由用户随时增删、持久化落盘并随磁盘目录自动发现；额度不足自动切号时**按模型通道权限跳过无权账号**、并用短期缓存与并发刷新把切换耗时压到毫秒级。

## 1. 概述与设计背景

用户诉求：「agy 引擎要支持更多槽位（其实可以无限槽位的吧？做成舰队），我有很多账号，有些账号是 claude gemini，argon 通道都可以用，有些账号只有普通 gemini 通道，这在额度不足切换账号时，会自动跳过没有模型通道权限的账号吗」；随后确认目标为「一个 agy 账号额度不够，就希望多账号自动切换，最好切换时能快一点效率高一些」。

核对现状：账号池的槽位在 `src/shared/antigravity.ts` 写死为 `ANTIGRAVITY_ACCOUNT_SLOTS = [1, 2, 3, 4]`，槽位 1 走系统默认配置、槽位 2 起按 `accounts/slot-<N>/home` 分配独立 `HOME` / `GEMINI_HOME` / `XDG_CONFIG_HOME` 与 `--gemini-dir` —— **隔离机制本身没有 4 的上限**，卡点只在「固定枚举 + 无增删接口 + 刷新串行」；而额度切换方面，`findFailover` 会**为每个候选槽真实 spawn 一次 `agy -p /usage`**（单次约 6–8 秒），且不区分「该账号是否根本没有这条模型通道」。

判据：属**功能设计遗漏补齐**（新功能，非纯代码 bug）。缺口有三处 —— ①「账号数量」只规划了 4 个固定槽位，没有「按需扩展 / 回收」的入口；②「模型通道权限」这一既有事实（账号池早已按 `thirdParty` / `gemini` / `argon` 三通道分桶）从未参与切号选号；③切号路径的耗时只有串行 `/usage` 一条路，没有缓存与并发。

## 2. 核心改动细节

### 2.1 共享判定层：动态槽位与通道感知（`src/shared/antigravity.ts`）

- **槽位类型放开**：`AntigravityAccountSlotId` 由 `1 | 2 | 3 | 4` 放宽为 `number`；`ANTIGRAVITY_DEFAULT_SLOTS = [1, 2, 3, 4]` 只作**初始值**（兼容旧 `accounts.json` 格式），新增 `ANTIGRAVITY_MAX_SLOT_ID = 9999` 作上限；`isAntigravityAccountSlot` 改为「正整数且 ≤ 上限」校验（拒绝 `0` / 负数 / 小数 / 字符串）。
- **通道判定单一真源**：`antigravityChannelForModel(modelId)` 把模型 id 归类为 `thirdParty`（Claude / GPT）、`gemini`、`argon` 或 `unknown`；`antigravityRequiredQuotaWindows(channel)` 给出该通道必须核对的窗口（`argon` 只看 `weekly`，其余看 `5h` + `weekly`）。二者与预热分桶共用同一份实现，不另立第二套判定。
- **通道缺权限判定**：`antigravityQuotaLacksChannel(quota, channel)` —— 账号已有 `/usage` 额度桶但**完全不含目标通道**时返回 true（额度未拉取 / 桶为空 / 通道 `unknown` 一律返回 false，即「未知不当作无权」）。
- **稀缺通道保底**：`antigravityQuotaExtraHigherChannels(quota, channel)` 计算账号在目标通道之外额外拥有多少高阶稀缺通道（`gemini` 目标下额外有 `thirdParty` / `argon` 各记 1；`thirdParty` 目标下额外有 `argon` 记 1）—— 用 Gemini 时优先消耗「只有 Gemini」的普通号，把 Claude / Argon 号留给它们真正能跑的模型。
- **行动作扩展**：`antigravityAccountRowActionState` 新增 `showRemove`（多账号平台且非槽 1 才可移除），双端账号卡共用同一份显隐口径。

### 2.2 主进程账号池：动态舰队 + 通道感知选号 + 并发刷新（`src/main/engine/antigravity/accountPool.ts`）

- **槽位集合动态化**：`managedSlots` 取代固定枚举；`setManagedSlots` 保证槽 1 恒在、其余去重升序；与默认集合一致时**不落盘** `slots` 字段（保持旧 `accounts.json` 兼容），有扩展时才写 `slots: [...]`。
- **磁盘自动发现**：`discoverDiskSlots()` 扫描 `accounts/slot-<N>` 目录，把手工创建 / 其它工具留下的槽位并入舰队；冷启动时与 `accounts.json` 的 `slots`、历史账号状态键合并成最终槽位集合。
- **增删接口**：`addSlot()` 取当前最大槽位 +1（触顶后回落到最小空洞槽），`removeSlot(slot)` 取消在途登录与探测、递增 `queryVersions` 作废在途查询、删独立目录 `accounts/slot-<N>`、清额度缓存 / 冷却 pin / 视图 / 登录状态，槽 1 拒绝移除；两者都 `persist()` 落盘。
- **通道感知选号**：`evaluateFailover` 对每个候选槽先做 0 成本剪枝 —— ①`antigravityQuotaLacksChannel` 命中（已知无该模型通道）→ 跳过；②无本地凭据 / 已退出登录 / 粘性 `auth-required` / 冷却期内 → 跳过（不再为其 mkdir 与 spawn `/usage`）；③按 `antigravityQuotaExtraHigherChannels` **升序**排序候选，同为普通 Gemini 通道时纯 Gemini 号排前、高阶号排后。
- **切号提速两级缓存**：`FAILOVER_SOURCE_EXHAUSTED_CACHE_MS = 15s`（源槽刚被 `/usage` 坐实耗尽 → 短窗内复切免重复探测）、`FAILOVER_READY_CACHE_MS = 30s` + `FAILOVER_FAST_SWITCH_MIN_FRACTION = 0.05`（候选槽 30s 内已有 `ready` 快照且该通道余量 ≥5% → **直接命中内存视图，0 次 CLI spawn**；余量不足 5% 时触发实时复检防误切）。
- **并发刷新**：`refreshAll` 由串行改为 `MAX_CONCURRENT_USAGE_QUERIES = 4` 的 worker 池，并按槽位数自适应整体截止（`Math.max(MIN_REFRESH_ALL_DEADLINE_MS = 45s, ceil(槽位数 / 并发数) × PER_BATCH_DEADLINE_MS = 25s)`），避免多号舰队在 45s 硬截止处被截断。
- **并发探测复用**：`failoverInFlight` 单飞改为 `failoverByKey`（键 = 源槽 + 通道 [+ 显式重置上下文]）—— 同源同通道并发切号复用同一轮探测，不同通道串行排队，互不误杀为 `unconfirmed`。

### 2.3 适配器与会话层：槽位类型放开

- `AntigravityAdapterOptions.accountSlot` 与 `SessionManager.handoverAntigravityAccount(sessionId, slot, ...)` 的 `1 | 2 | 3 | 4` 改为 `AntigravityAccountSlotId`，使会话交接可落到任意扩展槽位。

### 2.4 IPC / RPC / 双端 UI

- **IPC 与远程 RPC**：新增 `antigravityAccountAdd` / `antigravityAccountRemove`（桌面 `IPC.antigravityAccountAdd` / `antigravityAccountRemove`，手机 `antigravity.accountAdd` / `antigravity.accountRemove`），两端共用 `antigravityAccountRpc` 单一入口。
- **双端账号卡**：标题栏新增「添加槽位」按钮（仅多账号平台显示）；未登录槽直接给删除图标、已登录槽收进「账号更多操作」浮层并原地二次确认移除（文案明确「删除该槽位的独立配置目录与登录凭据，不再参与自动切号」）；桌面端槽位超过 6 个时账号组启用滚动容器（`max-h-[420px] overflow-y-auto`），避免长舰队把设置页撑爆。
- **i18n**：新增 `antigravityAddSlot` / `antigravityRemoveSlot` / `antigravityRemoveSlotConfirm` / `antigravityRemoveSlotConfirmBody` 四键，桌面 `src/renderer/src/i18n/domains/antigravity.ts` 与手机 `mobile/src/i18n/{types,zh,en}.ts` 四处齐备；账号池提示文案由「账号 2–4」改为「账号 2 起支持按需扩展」。

## 3. 边界与非目标

- **仅在具备独立文件凭据隔离的宿主生效**：Windows / macOS 的 `agy` 共享系统凭据，`multiAccountSupported` 仍为 false，双端收敛为「默认账号」单卡，**不展示添加 / 移除按钮**（与 2026-11-13 的平台能力真源同口径）。
- **槽 1 恒为默认配置**：不可移除（它复用系统默认 `~/.gemini` 凭据），也是 `activeSlot` 的回落位。
- **不改变自动切号的既有门槛**：仍须「硬错误 + `/usage` 坐实」双证据才切（`antigravityAutoSwitch` 默认关闭，风险自担），本次只优化**选号效率与候选排序**，不放宽切号判据。
- **不做并发加速**：多个账号同时跑同一模型仍不在本次范围内（沿用设置页既有风险文案）。

## 4. 关键文件

`src/shared/antigravity.ts`、`src/shared/antigravity.test.ts`、`src/main/engine/antigravity/accountPool.ts`、`src/main/engine/antigravity/accountPool.test.ts`、`src/main/engine/antigravity/AntigravityAdapter.ts`、`src/main/engine/SessionManager.ts`、`src/main/engine/SessionManager.antigravity.test.ts`、`src/main/race/RaceManager.antigravityFailover.test.ts`、`src/main/remote/antigravityAccounts.ts`、`src/main/remote/rpcHandler.ts`、`src/main/ipc.ts`、`src/preload/index.ts`、`src/shared/ipc.ts`、`src/renderer/src/components/AntigravityAccountsCard.tsx`、`src/renderer/src/components/AntigravityAccountsCard.test.tsx`、`mobile/src/components/settings/AntigravityAccounts.tsx`、`mobile/src/components/settings/AntigravityAccounts.test.tsx`、`src/renderer/src/i18n/domains/antigravity.ts`、`mobile/src/i18n/{types,zh,en}.ts`。

## 5. 验证

- **定向单测**：`npx vitest run src/shared/antigravity.test.ts src/shared/antigravityWarmup.test.ts src/main/engine/antigravity/accountPool.test.ts src/main/engine/antigravity/antigravityWarmup.test.ts src/main/engine/antigravity/antigravityQuota.test.ts src/main/engine/antigravity/antigravityRecovery.test.ts src/main/engine/SessionManager.antigravity.test.ts src/main/race/RaceManager.antigravityFailover.test.ts src/renderer/src/components/AntigravityAccountsCard.test.tsx src/renderer/src/components/UsageQuota.antigravity.test.tsx mobile/src/components/settings/AntigravityAccounts.test.tsx mobile/src/pages/SettingsPage.parity.test.tsx mobile/src/components/UsageStatsTab.antigravity.test.tsx test/i18nParity.test.ts` —— **14 文件 / 187 例全绿**。新增锚点覆盖：扩展槽位（≥5）校验与拒绝非法数字、纯 Gemini 号对 `thirdParty` / `argon` 判定「缺通道」、全通道号的稀缺通道计数、账号行 `showRemove` 显隐、增删槽位后的快照与目录清理、跳过未配置空槽与粘性 `auth-required` 槽不触发额外 `/usage` 探测、连续切号串联（3 → 4 → 2）。
- **类型与门禁**：`npm run typecheck:web` / `typecheck:mobile` / `typecheck:tests` 通过；`node scripts/ipc-surface-parity-guard.mjs`、`node scripts/rpc-wire-parity-guard.mjs`、`node scripts/arch-budget-guard.mjs`、`npm run verify:artifacts` 均通过；改动文件 `npx oxlint` 0 error。按契约 417 **未跑全量**（`npm run test:full` 未执行）。
- **并发隔离说明**：`npm run typecheck:node` 报的 `src/main/remote/remoteService.taskProgress.test.ts` 11 处 `TS2532` 属**其他并行会话的在途改动**，本对话涉及文件零报错。

## 6. 待用户实测

1. **舰队扩容与持久化**：设置 → 引擎 → Antigravity 点「添加槽位」新增账号 5（及以上），重启应用后新槽位与登录态仍在；未登录槽点删除图标立即移除，已登录槽经「账号更多操作 → 移除槽位 → 确认移除」移除后该槽不再参与自动切号。
2. **通道权限跳号**：准备「全通道且即将耗尽 / 仅 Gemini / 含 Claude·Argon」三个账号，用全通道账号发起 Claude 模型对话直至触发限额，观察是否**跳过仅 Gemini 的账号**直接切到含 Claude 的账号续跑（而非卡在无权账号上）。
3. **切换耗时**：账号池刚完成一次刷新（30s 内）时再次触发切号，观察是否无需等待逐账号 `/usage` 串行探测即可快速切入可用账号。
