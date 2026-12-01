# 4.352 Antigravity 账号舰队 —— 动态无限槽位 · 通道感知快速切号

> 2026-11-15 落地 · 把「4 个固定槽位」升级为**可按需扩展的账号舰队**：槽位数量由用户随时增删、持久化落盘并随磁盘目录自动发现；额度不足自动切号时**按模型通道权限跳过无权账号**、并用短期缓存与并发刷新把切换耗时压到毫秒级。

## 1. 概述与设计背景

用户诉求：「agy 引擎要支持更多槽位（其实可以无限槽位的吧？做成舰队），我有很多账号，有些账号是 claude gemini，argon 通道都可以用，有些账号只有普通 gemini 通道，这在额度不足切换账号时，会自动跳过没有模型通道权限的账号吗」；随后确认目标为「一个 agy 账号额度不够，就希望多账号自动切换，最好切换时能快一点效率高一些」。

核对现状：账号池的槽位在 `src/shared/antigravity.ts` 写死为 `ANTIGRAVITY_ACCOUNT_SLOTS = [1, 2, 3, 4]`，槽位 1 走系统默认配置、槽位 2 起按 `accounts/slot-<N>/home` 分配独立 `HOME` / `GEMINI_HOME` / `XDG_CONFIG_HOME` 与 `--gemini-dir` —— **隔离机制本身没有 4 的上限**，卡点只在「固定枚举 + 无增删接口 + 刷新串行」；而额度切换方面，`findFailover` 会**为每个候选槽真实 spawn 一次 `agy -p /usage`**（单次约 6–8 秒），且不区分「该账号是否根本没有这条模型通道」。

判据：属**功能设计遗漏补齐**（新功能，非纯代码 bug）。缺口有三处 —— ①「账号数量」只规划了 4 个固定槽位，没有「按需扩展 / 回收」的入口；②「模型通道权限」这一既有事实（账号池早已按 `thirdParty` / `gemini` / `argon` 三通道分桶）从未参与切号选号；③切号路径的耗时只有串行 `/usage` 一条路，没有缓存与并发。

## 2. 核心改动细节

### 2.1 共享判定层：动态槽位与通道感知（`src/shared/antigravity.ts`）

- **槽位类型放开**：`AntigravityAccountSlotId` 由 `1 | 2 | 3 | 4` 放宽为 `number`；`ANTIGRAVITY_DEFAULT_SLOTS = [1, 2, 3, 4]` 只作**初始值**（兼容旧 `accounts.json` 格式），新增 `ANTIGRAVITY_MAX_SLOT_ID = 9999` 作上限；`isAntigravityAccountSlot` 改为「正整数且 ≤ 上限」校验（拒绝 `0` / 负数 / 小数 / 字符串）。
- **通道判定单一真源**：`antigravityChannelForModel(modelId)` 把模型 id 归类为 `thirdParty`（Claude / GPT）、`gemini` 或 `unknown`；`antigravityRequiredQuotaWindows(channel)` 给出该通道必须核对的窗口（2026-11-25 起两条通道统一为 `5h` + `weekly`，`argon` 独立通道已并入 `gemini`，见 §17）。二者与预热分桶共用同一份实现，不另立第二套判定。
- **通道缺权限判定**：`antigravityQuotaLacksChannel(quota, channel)` —— 账号已有 `/usage` 额度桶但**完全不含目标通道**时返回 true（额度未拉取 / 桶为空 / 通道 `unknown` 一律返回 false，即「未知不当作无权」）。
- **稀缺通道保底**：`antigravityQuotaExtraHigherChannels(quota, channel)` 计算账号在目标通道之外额外拥有多少高阶稀缺通道（2026-11-25 起只剩一档：目标 `gemini` 且账号另有 `thirdParty` 记 1，见 §17）—— 用 Gemini 时优先消耗「只有 Gemini」的普通号，把 Claude 号留给真正需要它的模型。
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

## 7. 2026-11-16 追加：单对话手动切号 · 掉级模型自动换号 · 失效槽位自动迁移

> 2026-11-16 落地。把账号舰队从「全局默认账号 + 自动额度切号」补齐到**单条对话可手动换号**（桌面 + 手机 + 加号菜单），并让「Pro 掉级导致模型不可用」「绑定槽被移除 / 退出登录」不再把对话卡在不可用账号上：切号只改本对话绑定、不动全局 `activeSlot`；模型掉级走独立判据在**首包发出前**完成换号交接。

### 7.1 判据：功能设计遗漏（三处）

1. **单对话切号入口从未规划** —— 账号池只有全局 `activeSlot` 与设置页账号卡，`SessionMeta.antigravityAccountSlot` 只能由自动切号 / 交接写入；用户想把某一条对话挪到另一个账号，只能改全局默认（波及其它对话）。手机端 `SessionSummary` / `SafeSessionMeta` 也不投影槽位，跨端无从展示当前账号。
2. **自动切号只认额度耗尽** —— `findFailover` 的取证前提是「源槽 `/usage` 坐实该通道耗尽」；agy 因 Pro 掉级把模型踢出可用列表时返回 `NOT_FOUND` / `model not among available` / `thinking level not offered`，此前被归入通用 `upstream` 终止错误，账号维度已不可用却仍按「同账号可重试」处理，重试必然复现。
3. **失效槽位没有兜底** —— 槽位移除 / 退出登录只改账号池状态，存量会话仍绑定旧槽；冷启动 `resolveAntigravitySessionAccount` 直接取该槽并重建 `accounts/slot-<N>` 目录（已删槽被复活），或长期卡在 `auth-required`；fork / 切引擎还会把失效槽原样继承给新会话。

### 7.2 切号候选项单一真源（`src/shared/antigravity.ts`）

- **Pro 判定与模型 key 归一化**：`antigravityModelRequiresPro(modelId)` 按通道（`argon` / `thirdParty`）或型号（`neon` / `carbon` / `orchestrator`；**2026-12-01 起 `hydrogen` 降为基础模型、不再判 Pro，见 §22**）判定；`antigravityModelKey` 忽略 vendor 前缀与外挂思考档后缀（`-low/-medium/-high/-xhigh`），但保留 `gpt-oss-120b-medium` 这类**基名自带档位**的型号，供账号池「不可用模型登记」与会话切号共用同一口径。
- **通道权限判定**：`antigravityQuotaHasProChannels` / `antigravityQuotaLacksProChannels`（已有额度桶但完全没有 Pro 通道 = 已坐实免费号）、`antigravityQuotaLacksModelAccess(quota, modelId)`（缺该模型所属具体通道或 Pro 通道）；额度未拉取 / 桶为空一律视为「未知」，不当成无权。
- **候选代价**：`antigravityQuotaCandidatePenalty` —— Pro 模型对没有 Pro 通道的账号 +10、未知 +5，同档再按 `antigravityQuotaExtraHigherChannels` 排；普通模型沿用「优先消耗纯 Gemini 号」。自动切号与手动菜单共用该排序口径。
- **菜单选项派生**：`antigravitySessionSwitchOptions(pool, currentSlot, modelId)` 只对多账号平台返回非空；每组排序为「可选（Pro → 未知 → 免费）→ 当前槽 → 不可用槽」，同组按槽位升序；`disabledReason` 优先级 `current` → `unverified` → `restricted` → `auth-required`（含槽 2+ 未配置凭据）→ `pro-missing`（当前模型要 Pro 且该槽已坐实免费）→ `channel-missing`（缺目标模型具体通道）→ `model-unsupported`（**2026-12-01 起新增**：有 Pro 权限但真实目录 / `/usage` 清单不含该模型，见 §22）。

### 7.3 手动切号链路（主进程 / IPC / RPC）

- **入口**：IPC `session:switch-antigravity-account`（`src/main/ipc.ts`、`src/preload/index.ts`、`src/shared/ipc.ts`）→ `SessionManager.switchAntigravityAccount` → `SessionRuntimeLifecycle.switchAntigravityAccountManual`；手机端 RPC `session.switchAntigravityAccount`（`src/main/remote/rpcSessionControlHandlers.ts`，超时档 60s）复用同一实现。
- **前置校验**（`assertManualSwitchPreconditions`）：仅 `antigravity` 引擎；槽位合法；会话不忙（`running` / `awaiting` / `starting` / 排队中 / 压缩中）；目标槽存在且 `isSlotUsable`；当前模型在目标槽 `isSlotModelUnavailable` 为假 —— 任一不满足给出明确中文/英文错误，RPC 侧非法槽位 `-32602`、业务拒绝 `RemoteError(4000)` 原样透传。
- **执行顺序**：与自动切号 / 自动迁移共用 `runManualHandover` 互斥锁（并发第二个请求直接报「正在切换账号，请稍候」）→ `messageStore.flush` → `seedHistoryFor({ replayOriginal:false })` 把本地上下文落成种子 → 改 `meta.antigravityAccountSlot`、清 `engineSessionId` / `engineSessionCwd` / `towerRetainFromEngineSessionId` 与运行时模型 → 落盘 → `close` 关闭旧账号实例（唤醒滞留队列）→ 推送 `session.meta` 补丁（`antigravityAccountSlot` + 空引擎会话 id）→ 成功提交后追加系统提示「⇄ 已将本对话账号切换为 Antigravity 账号 N（email），后续提问将携带本地上下文继续」；系统提示写入失败只告警、不回滚已提交槽位。
- **不变量**：只改本对话 `meta`，**不调用 `setActiveAccountSlot`**（全局默认账号与其它对话不受影响）；切号后 `sessionRuntimeFold` 收到 `antigravityAccountSlot` 补丁即清空过期 `models` / `thinking`，桌面 `antigravityCatalogLoader` 以 `slot` 为键管理在途请求与已加载槽，避免沿用旧账号模型目录。
- **远程投影**：`SessionSummary` / `SafeSessionMeta` 携带 `antigravityAccountSlot`；RPC 成功后推 `session.updated`、按新槽 `hydrateAntigravityAccountCatalog` 回填思考档 / 模型标签 / fallback 并推 `session.runtime`。

### 7.4 双端加号菜单

- **桌面**（`Composer.tsx` / `ComposerBars.tsx` / `composer/AntigravityAccountMenu.tsx`）：`+` 菜单新增「切换账号」行（仅多账号平台显示，右侧显示当前账号号），点击进入账号子菜单 —— 当前槽打勾并锁定、首行「账号 N + 账号 ID（略去 `@gmail.com`）」、次行各通道剩余额度芯片（三档着色，见 §9）、刷新额度按钮、忙碌横幅；每行点击调 `window.cyberslots.sessionSwitchAntigravityAccount(sessionId, slot)`，成功后清空本会话可用模型、按新槽 `loadAntigravityCatalog(false, slot)`、Toast 提示并关闭菜单。单账号平台整行不渲染。
- **手机**（`SessionComposerFooter.tsx` / `MobileAntigravitySessionSwitch.tsx`）：`+` 菜单内嵌「切换账号」行 + `SelectSheet`（≥7 项可搜索），当前槽显示为触发器；忙碌时轻触反馈并 Toast「当前回合进行中，请等待结束或停止后再切换账号」；成功后 `upsertSession` 更新摘要、异步重拉 `session.getRuntime` 刷新模型列表。
- **i18n**：桌面 `src/renderer/src/i18n/domains/antigravity.ts` 与手机 `mobile/src/i18n/{types,zh,en}.ts` 新增 `antigravitySessionSwitch*` 11 键（菜单 / 标题 / 说明 / 忙碌 / 返回 / 成功 / 失败 / 缺 Pro / 缺通道 / Pro / 免费 / 无可用账号）。

### 7.5 掉级 / 模型不可用自动换号

- **识别**：`isAntigravityModelUnavailableDetail` 匹配「selected model not among available / model not in dropdown / model not found / unknown model / thinking level not offered for model / requires Pro」等文案；`antigravityFailure` 日志解析新增 `INVALID_ARGUMENT` / `NOT_FOUND`，把 404 `NOT_FOUND` 终止行纳入失败收口（避免 404 被当成正常完成）；统一错误码 `antigravity-model-unavailable`，`transient: false` 并进 `terminalErrorCodes`（同账号盲目重试无效）。ACP 启动阶段识别为模型不可用时**不落永久错误卡**（交由自动换号），内核状态置 `model-unavailable` 后抛带 code 的错误。
- **账号池账本**：`unavailableModels`（按槽记录本进程内已确认不可用的模型 key）与 `proDowngraded`（`/usage` 从「含 Pro 通道」跌为「完整 Gemini 免费桶」时标记；瞬时残缺桶不误判；Pro 通道重现 / 重登 / 退出登录即清除）。`isSlotModelUnavailable(slot, modelId)` = 已知失败 ∪ 缓存额度坐实缺通道，手动切号校验与自动选号共用。
- **切号判据**：`findFailover(..., { reason:'model-unavailable' })` 跳过「源槽额度耗尽」取证，候选槽必须无该模型不可用记录且 `/usage` 不判缺通道，排序走 `antigravityQuotaCandidatePenalty`（Pro 模型优先 Pro 号）；全部无解返回 `model-unavailable` 并提示「请切换到 Pro 账号或更换可用模型」，账号限制仍熔断。
- **首包前预检**：`PromptPreparable.preparePrompt` 让会话层在**真正发出 `session/prompt` 之前**完成权限重载、转录游标同步、模型核验；命中模型不可用且开启自动切号时 `recoverModelUnavailableBeforeTurn` → `handover(slot, replayOriginal:false)` → 重新 `ensureRuntime` + `preparePrompt` 再发首包，用户消息不丢不重；adapter 用 token 化 `promptPreparing` 抑制窗口（`beginPromptPrepare` / `cancelPreparedPrompt`）防止预检期转录与工具帧污染，并发多 token 只释放各自窗口。
- **服务端静默改模型防护**：`config_option_update` 把当前模型从可用枚举中移除时记 `droppedModelExpected`（日志 `config_option_update dropped active model`），发消息前用 `unstable_setSessionModel` 核验/纠正，失败按 `antigravity-model-unavailable` 标记；transcript 游标同步（`loadSession`）回来也会复核当前 config 是否仍指向预期模型。

### 7.6 失效槽位自动迁移

- **广播**：账号池 `onSlotInvalidated(slot, 'removed' | 'logged-out')`（移除槽位、退出登录时触发）+ `hasSlot` / `isLoggedOut` / `isSlotUsable` / `pickUsableSlot({ excludeSlot, modelId })`，经 `createAntigravityRecoveryPoolPort` / `antigravitySessionRecovery` 暴露给恢复器与会话层。
- **三处兜底**：① 启动期 `reconcileUnavailableAntigravitySlots` 扫描全部会话，绑定槽「已移除 / 已登出 / 槽 2+ 不可用」即迁移；② 运行时 `onSlotInvalidated` → `reconcileInvalidatedAntigravitySlot`；③ 回合启动前 `reconcileAntigravitySlotBeforeStart` 再核一次。迁移前先取消正在进行中的回合、`seedHistoryFor(replayOriginal:false)` 落本地上下文，再改槽 + 清引擎会话，成功后追加「账号 N 已移除/已退出登录/已不可用，已自动迁移到账号 M」；找不到可用目标时明确报「没有其他可用账号」，不静默放过。
- **启动器防串号**（`plugins/antigravity.plugin.ts`）：`resolveAntigravitySessionAccount` 对请求槽做可用性判定，失效则按 `pickUsableSlot({ excludeSlot, modelId })` 改道，并在 `meta.antigravityAccountSlot` 被重分配时丢弃旧 `resumeSessionId`（不跨账号续原生会话），避免沿用旧账号凭据或复活已删槽目录。
- **fork / 切引擎继承**（`sessionSwitchCoordinator.ts`）：仅当源槽仍存在且未登出时继承 `antigravityAccountSlot`；失效则重新选槽（含 `modelId` 约束），选不到则清空，并强制 `seedOnly` 走本地种子而非原生分叉。

### 7.7 边界与非目标

- **手动切号不改全局默认账号**：`activeSlot` 仍是「新会话默认账号」，单对话槽位只作用于该会话；自动切号（额度 / 掉级）仍受设置项 `antigravityAutoSwitch` 约束，手动切号不受该开关限制。
- **单账号平台不展示入口**：`multiAccountSupported` 为 false（Windows / macOS 共享凭据）时双端菜单行与切换组件整体不渲染。
- **不做额度预测**：仅依据已拉取的 `/usage` 与已知失败记录判定；额度未知的账号保持可选（按未知排序），不因为未知而禁选。

### 7.8 关键文件

`src/shared/antigravity.ts`、`src/main/providers/antigravity/{ports,accountFailover,accountPool}.ts`、`src/main/engine/antigravity/{AntigravityAdapter,antigravityRecovery,antigravitySessionRecovery,antigravityTurnError,antigravityFailure}.ts`、`src/main/engine/session/{sessionRuntimeLifecycle,sessionSwitchCoordinator,sessionPromptCoordinator}.ts`、`src/main/engine/{SessionManager,turnRetry,plugins/antigravity.plugin}.ts`、`src/main/{ipc.ts,remote/rpcHandler.ts,remote/rpcSessionControlHandlers.ts,remote/settingsProjection.ts,remote/antigravityAccounts.ts}`、`src/renderer/src/components/{Composer.tsx,composer/ComposerBars.tsx,composer/AntigravityAccountMenu.tsx}`、`src/renderer/src/store/{antigravityCatalogLoader,chatStoreCatalogInit}.ts`、`mobile/src/{components/MobileAntigravitySessionSwitch.tsx,pages/session/SessionComposerFooter.tsx,rpc/client.ts,i18n/{types,zh,en}.ts}`。

### 7.9 验证

- **定向单测**：`npx vitest run src/shared/antigravity.test.ts src/main/providers/antigravity/accountPool.test.ts src/main/engine/SessionManager.antigravity.test.ts src/main/engine/antigravity/antigravityRecovery.test.ts src/main/engine/antigravity/AntigravityAdapter.test.ts src/main/engine/antigravity/antigravityTurnError.test.ts src/main/engine/antigravity/antigravityFailure.test.ts src/main/remote/rpcHandler.antigravitySwitch.test.ts src/renderer/src/components/Composer.addMenuAccount.test.tsx mobile/src/pages/session/SessionComposerFooter.antigravitySwitch.test.tsx src/renderer/src/store/desktopEventProjector.sessionMeta.test.ts` —— **11 文件 / 198 例全绿**。
- **覆盖锚点**：手动切号只改目标会话槽且不动全局 `activeSlot`、忙碌 / 受限 / 缺 Pro 拦截、切号期间与排队消息互斥并在完成后唤醒队列、系统提示失败不回滚、失效槽在事件与冷启动两条路径自动迁移且不重建已删目录、Pro 掉级在 `start()` / `preparePrompt()` 阶段首包前换 Pro 槽、`recoverModelUnavailableBeforeTurn` 交接 `replayOriginal=false`、404 / 400 日志不被误判为额度耗尽、`antigravitySessionSwitchOptions` 排序与 `channel-missing` 判定、切号后 `session.meta` 清空过期模型列表。
- 按契约 417 **未跑全量**（`npm run test:full` 未执行）。

### 7.10 待用户实测

1. **单对话手动切号**：桌面 / 手机 `+` 菜单 →「切换账号」选另一账号 → 本对话后续提问由新账号续跑且出现「已切换为账号 N」系统提示；其它对话与新建对话的默认账号保持不变。
2. **缺 Pro 禁选**：用一个已坐实免费版的账号 + `neon` / `claude` 等 Pro 模型打开菜单 → 该账号显示「当前模型需要 Pro 会员」且不可选；仅缺具体通道时显示「当前账号缺少该模型通道权限」（`hydrogen` 自 2026-12-01 起为基础模型，不再触发该拦截；「有 Pro 权限但清单不含该模型」改为「当前账号不支持该模型」，见 §22）。
3. **掉级自动换号**：开启设置里的自动切号，Pro 账号掉级后用 Pro 模型提问 → 首包前自动切到可用 Pro 账号并提示（全部无 Pro 时明确提示换模型或换账号），用户消息不重复发送。
4. **失效槽位迁移**：移除或退出当前对话绑定的账号后重启应用 / 直接提问 → 会话自动迁到可用账号并带本地上下文继续，被删槽目录不被重建。

## 8. 2026-11-18 追加：独占模型账号退号后的迁槽回落 · 启动途中切模型不回弹 · 种子分叉不再被死运行时堵死

> 2026-11-18 落地。用户报「账号 8 独占模型，账号 8 会员到期了，我退出了账号 8，然后对话就卡住，非要说什么模型不存在，切了模型又自动切回去了，好几个对话报错」。§7.6 的失效槽位自动迁移**只换了槽、没校验目标槽的模型权限**：该账号是唯一下发 `gemini-4-carbon` / `gemini-pro-orchestrator`（`Orchestrator (Carbon)`）的号，退号（登出 + 移除）后 30 余条会话被批量迁到 `slot 1 / 3`，`meta.modelId` 原样保留独占模型 —— 每次点开 / 发送 / 创建分支都冷启动 14–21 秒后撞 `Unknown model ID: gemini-pro-orchestrator`；在启动窗口内点选新模型又被旧启动失败原样抛回渲染层，UI 把 `prevModel` 回滚，呈现「切了又自动切回去」。

### 8.1 判据：功能设计遗漏（三处）+ 台账卫生

1. **迁槽只规划了「换槽 + 本地上下文种子」** —— 漏了「模型权限随账号走」这一维：目标槽目录明确不含原模型时既无回落也无告知，会话永久绑在一个跑不起来的模型上（实测 13 条未归档历史会话仍挂 `gemini-4-carbon` / `gemini-pro-orchestrator`）。同一判据也漏了运行期「全池都不支持该模型」的出口：`findFailover` 返回 `model-unavailable` 后只写一条「请切换到 Pro 账号或更换可用模型」，既不回落到本槽可用模型，也不熔断，每点开一次就重跑 15 秒并再刷一条同样的报错。
2. **模型切换只规划了「适配器已在跑」一个时钟** —— `setModel` 记下 `desiredModel` 后无条件 `await s.starting`，而 `startRuntimeInner` 全程不看 `desiredModel`，仍拿旧模型撞墙；旧模型启动失败的错误原样抛回 `session:set-model`，渲染层 `catch` 把 UI 与 `meta.modelId` 一起回滚成 `prevModel`。属「切换模型时序只规划单一时钟」的设计遗漏。
3. **分叉只规划了「需要活运行时分叉」** —— `fork()` 开头无条件 `ensureRuntime(src)`，但 Antigravity `sessions.fork === false`、只走文本种子，源模型一死分支也一起死（连跨引擎分叉都得先绕过它）。
4. **台账卫生** —— `removeSlot` / `logout` 不清理该槽的 `catalog-cache.json` 条目（删号后目录缓存永久残留）；批量迁槽对冷会话逐个 `close()` + `evict()` + `persistMetasNow()`，实测串行 63 秒阻塞主进程，期间还触发多条 `prompt mark snapshot timed out`。

### 8.2 目录真源回落（`src/main/engine/antigravity/antigravityCatalog.ts`）

- **新增纯函数**：`antigravityCatalogKeyForSlot(cliPath, slot)`（统一 `<cliIdentity>#account-<N>` 键，选号 / 会话 / 账号池共用）、`antigravityCatalogSupportsModel(key, modelId)` 返回 `yes` / `no` / `unknown`（**目录为空或键未知一律 `unknown`，绝不猜**）、`forgetAntigravityCatalog` 与 `pruneAntigravityCatalogSlots(cliPath, validSlots)`（删号后清缓存并同步落盘）。
- **回落挑选**：`pickAntigravityFallbackModel` —— 先排除当前模型与已标记不可用的 slug，再按「同模型族（`claude` / `gemini` / `gpt`）优先 → 模型名分词前缀与重叠度 → 目录原始序」排序，命中 `engineDefaults[engine].modelId` 时优先采信；挑中后若原思考档不在新模型 `efforts` 内，回落为该模型的 `defaultEffort` 或首档。`resolveAntigravitySlotModelFallback` 是会话层的唯一入口：**仅在目标槽目录明确 `no`、或该槽 / 模型已被标记不可用时**才回落，返回 `fromModelId` / `toModelId` / `toEffort` / `available`；目录未知时不回落（宁可不猜，也不误降级）。
- **选号复用**：`src/main/providers/antigravity/accountFailover.ts` 的 `pickUsableAntigravitySlot` 与 `evaluateAntigravityFailover` 改调上述两个函数，不再自己拼 `#account-` 键与目录比对。

### 8.3 迁槽统一提交与公告（`src/main/engine/session/sessionRuntimeLifecycle.ts`）

- **单一提交路径**：`maybeFallbackAntigravityModel(s, targetSlot)`（用户正在切换模型时让位，不覆盖 `desiredModel`）+ `commitAntigravitySlotMigration` 把「写 `antigravityAccountSlot` / 清 `engineSessionId`·`engineSessionCwd`·`towerRetainFromEngineSessionId` / 清 `modelFailureCount` 与运行时模型快照 / 落盘 / 推 `session.meta` 与 `models.update` / 系统公告」收成一条路径，三条自动入路（启动前 `reconcileAntigravitySlotBeforeStart`、运行期 `onSlotInvalidated` → `reconcileInvalidatedAntigravitySlot`、启动期 `reconcileUnavailableAntigravitySlots`）共用；手动切号另走前置校验（目标槽 `isSlotModelUnavailable` 为真即明确拒绝并提示换模型 / 换号），不做静默回落。
- **公告口径**：迁槽且回落时写「账号 N 已移除 / 已退出登录 / 已不可用，已自动将该会话迁移到账号 M；因原模型 X 不可用，已自动回退为 Y，并携带本地上下文继续」；无回落时保持原文案。启动期扫描在 §7.6 基础上补上「槽 2+ 不可用（`isSlotUsable` 为假）」这一判据。
- **全池无该模型的出口**：`healAntigravityUnavailableAccount` 在 `findFailover` 明确返回 `reason: 'model-unavailable'` 且本槽目录有候选时，回落到目录模型 + 校正思考档并重试一次（公告「所有可用账号均不支持模型 X，已自动回退为 Y 并继续」）；目录未知或无候选时递增 `modelFailureCount`，`warmUp` 以 `limit = supportsModelNotFoundHeal ? 2 : 1` 熔断（Antigravity 为 1），不再每次点开会话都空跑 15 秒刷同一条错。**不变量不变**：只要备用槽可能支持原模型，先切号保模型，确认全池不支持才回落。
- **冷会话批量迁槽瘦身**：`migrateInvalidAntigravitySessions` 对「已 `closed`、无适配器、无在途启动、无挂起工作」的冷会话跳过 `close()` 与逐条 `persistMetasNow()`（改循环末统一一次落盘），非原常驻会话迁完异步 `evict`，退号不再串行阻塞主进程。

### 8.4 启动途中切模型以用户意图为唯一真源（`sessionRuntimeLifecycle.ts` / `sessionSubagentCoordinator.ts` / `modelHeal.ts`）

- **启动器接管 `desiredModel`**：`startRuntimeInner` 在入口与「建适配器之前」两次把 `s.meta.modelId` 对齐到 `s.desiredModel`（`desiredSwitchBudget = 2`，并清该模型的失败计数）；`catch` 内 `adoptDesiredRetry()` **优先于** `healUnavailableModel` / 账号切号：只要本次失败属启动期模型不可用且用户已在途中选了别的模型，就换新模型重跑，不再拿旧模型去跑 failover，也不把旧模型错误当成新选择的失败。
- **`setModel` 不再回滚正确选择**：单调 `desiredModelTokens` 让被后续选择取代的在途调用静默退出（`superseded()` 后不写 `meta`、不广播、不抛错）；`await s.starting` 抛错时，若「`!s.adapter` 且 `s.meta.modelId` 从未切到目标模型」判为**旧启动失败**，按离线切模型落盘 + 刷 `runtimeSnaps` + 推 `session.meta` + 同步上下文窗口，不抛错；只有真正切失败才回滚 `prevModel` 并落盘。
- **统一判据**：`src/main/engine/modelHeal.ts` 新增 `isStartupModelUnavailableError(supportsModelNotFoundHeal, engine, err)`，同时覆盖 omp 的 `Model "<slug>" not found` 与 Antigravity 的 `antigravity-model-unavailable`（`isAntigravityModelUnavailableError`），供启动器与协调器共用。

### 8.5 分支不再被死运行时堵死（`sessionSwitchCoordinator.ts` / `plugins/types.ts` / `plugins/codex.plugin.ts` / `SessionManager.ts`）

- **能力位**：`EngineDescriptor` 新增 `usesRuntimeForkSource`（codex 的惰性分叉采集 `forkSource` 时为真），`SessionManager` 注入 `supportsRuntimeFork = capability.fork.state === 'native' || usesRuntimeForkSource`。
- **`fork()` 行为**：仅在「源不忙且 `supportsRuntimeFork` 为真」时才 `ensureRuntime(src)`；Antigravity 等「文本种子 / 文件分叉」引擎**不为采集源冷唤醒**。即使真唤醒了，`ensureRuntime` 抛错也只记 warn 并降级 `seedOnly = true`，分支照常创建（不再连带失败）。
- **分支模型与窗口**：继承槽若明确不支持源模型，按 `resolveAntigravitySlotModelFallback` 回落 `modelId` / `effort`，并按新模型解析上下文窗口（`resolveModelContextWindow` → fork 窗口 → 源窗口），分支首条系统公告写明「账号 N 不支持原模型 X，分支已自动切换为 Y」。

### 8.6 关键文件

`src/main/engine/antigravity/antigravityCatalog.ts`、`src/main/engine/modelHeal.ts`、`src/main/engine/plugins/{types,codex.plugin}.ts`、`src/main/engine/session/{sessionRuntimeLifecycle,sessionSubagentCoordinator,sessionSwitchCoordinator}.ts`、`src/main/engine/SessionManager.ts`、`src/main/providers/antigravity/{accountFailover,accountPool}.ts`、`src/main/engine/antigravity/antigravityCatalog.test.ts`、`src/main/providers/antigravity/accountPool.test.ts`、`src/main/engine/SessionManager.{setModel,antigravity,antigravityHardening,codexFork}.test.ts`。

### 8.7 验证

- **定向单测**：`npx vitest run src/main/engine/antigravity/antigravityCatalog.test.ts src/main/providers/antigravity/accountPool.test.ts src/main/engine/SessionManager.setModel.test.ts src/main/engine/SessionManager.antigravity.test.ts src/main/engine/SessionManager.antigravityHardening.test.ts src/main/engine/SessionManager.codexFork.test.ts` —— **6 文件 / 131 例全绿**（收尾复跑）；本轮全组回归（含 `antigravity/`、`session/`、`test/xagentAntigravityFailover`、`test/snapshot/antigravity.replay` 等）当时为 **59 文件 / 647 例全绿**。
- **覆盖锚点**：目录回落优先序与同族相似度（`Orchestrator (Carbon)` → `Orchestrator (G1 Pro)`、`claude-sonnet-4-6` → `claude-sonnet-5-5`）、`unknown` 不回落、`forgetAntigravityCatalog` / 启动修剪落盘、`removeSlot` / `logout` 清目录缓存、迁槽同时回落模型并校正思考档、全池不支持时回落重试、无目录时 `warmUp` 熔断、启动竞态下 `setModel` 接管新模型不回滚（两条）、`fork` 期间 `ensureRuntime` 失败降级种子、Antigravity fork 不唤醒源会话且按目标槽目录回落。
- **静态门禁**：`npm run typecheck` 四段 + 全链静态守卫通过；定向 `oxlint` 124 文件 0 错误。按契约 417 **未跑全量**（`npm run test:full` 未执行）。

### 8.8 待用户实测

1. **退号后旧会话自动收敛**：移除 / 退出绑定独占模型的账号后，打开仍挂该模型的历史会话并直接提问 → 会话自动迁到可用账号、模型自动回落为当前槽可用模型，历史里出现「因原模型 X 不可用，已自动回退为 Y」公告，可直接续聊，不再卡 15 秒报 `Unknown model ID`。
2. **启动途中切模型不回弹**：点开会触发冷启动的 Antigravity 会话，在启动未就绪期间立刻下拉换模型 → 选择器稳定停在新模型、不会自动弹回旧模型，也不弹旧模型的启动错误。
3. **分支逃生**：对任意挂失效模型的 Antigravity 历史会话点「创建分支」→ 不再等待源运行时唤醒，分支创建成功且模型为当前槽可用模型（必要时附切换公告）。

### 8.9 行为口诀

**「换槽必查目标目录，未知不猜；用户新选的模型不许被旧启动打回；种子分叉不叫醒死运行时」**。

## 9. 2026-11-18 追加：桌面端手动切号子菜单排版收口（额度独立成行 · 身份行去域名后缀）

> 2026-11-18 落地。桌面端 `+` →「切换账号」子菜单从「单行挤满」改为**双行结构**：首行只放身份（槽位号 + 账号 ID），次行专门放各通道剩余额度或不可用原因；浮层同步加宽到 340px，终结「额度显示不全」。

### 9.1 判据：功能设计遗漏

1. **额度没有独立行位** —— §7.4 的行规划是「账号 N + 邮箱 + 通道额度摘要」拼在**同一条** `truncate` 副标题（`email · Claude 100% · Gemini 100%`），288px（`w-72`）内三通道永远放不下，实机停在 `Claude 100…`；额度真源 `antigravityAccountQuotaSummary` 已被设置页账号卡与手机端切号面板消费（契约 566），桌面切号子菜单只把它当纯文本拼接，从未给过一行专属空间。
2. **身份行被徽标挤占** —— Pro/免费徽标与「账号 N + 邮箱」同挤首行，本已最窄的一行再被切一刀；而徽标想表达的「该号能否用当前模型」在不可用场景已由 `disabledReason` 文案给出更准的信息。

### 9.2 布局与取值口径（`src/renderer/src/components/composer/AntigravityAccountMenu.tsx`）

- **浮层与滚动**：容器 `w-[340px] max-w-[calc(100vw-32px)]`（原 `w-72`）；列表区 `max-h-64 space-y-0.5 overflow-y-auto overscroll-contain scroll-quiet px-1`，行内边距 `py-2`。
- **首行身份**：`formatAccountId()` **只**去掉 `@gmail.com` 后缀（大小写不敏感；非 gmail 域邮箱如 `a@example.com` 完整保留），账号 ID 以 `truncate text-[11px] text-ink-faint` 紧贴槽位号同行；右端仍是「✓ 当前使用」或切换中的 `BrandSpinner`。
- **次行额度**：仅对可用账号渲染，按通道出芯片 —— 通道色点（`thirdParty` 琥珀 / `gemini` 蓝，2026-11-25 起 Argon 并入 Gemini，见 §17）+ 共享短名 `q.label` + 百分比；百分比走共享真源 `antigravityQuotaTone` 三档着色（`>30%` 绿 / `11–30%` 黄 / `≤10%` 红），容器 `flex-wrap` + `tabular-nums`，折行而非省略；数值取该通道各窗口最小值 `min(5h, 7d)`，与后端「任一窗口归零即通道耗尽」的木桶判定同口径（契约 566）。
- **优先级**：`disabledReason`（需要 Pro 会员 / 缺通道 / 不支持该模型（§22） / 受限 / 未登录 / 未验证）优先占次行文案位，额度行让位；`quotaSummary` 为空（尚未拉到 `/usage`）时次行不渲染，不展示残留缓存。
- **徽标**：桌面行不再渲染 Pro/免费徽标（`antigravitySessionSwitchTierPro/Free` 仅手机端继续使用）。

### 9.3 边界

- 本次仅收口**桌面端切号子菜单**；设置页账号卡仍展示完整邮箱与 profile 标注（宽度充裕，无需省略域名），手机端 `MobileAntigravitySessionSwitch` 仍保持「徽标 + 通道额度」单行副标题（`SelectSheet` 窄行内滚动展示），双端形态差异属有意保留。
- 不改任何额度查询与账号池逻辑，纯渲染层排版。

### 9.4 验证

- 定向单测：`npx vitest run src/renderer/src/components/Composer.addMenuAccount.test.tsx` —— **4 例全绿**；覆盖锚点：`账号 3` 行含去后缀账号 ID `pro.member`、不含 `@gmail.com`、含 `Claude`/`90%` 与 `Gemini`/`100%`、行内无独立 `Pro` 词；`账号 1` 的非 gmail 邮箱 `current-free@example.com` 原样保留。
- `npx oxlint` 改动文件 0 warning / 0 error；`npm run typecheck`（node / web / mobile / tests 四段 + 全链静态门禁）exit 0；按契约 417 **未跑全量**。

### 9.5 待用户实测

1. 桌面端打开一个 Antigravity 对话 → 输入框 `+` →「切换账号」：浮层宽度足以横排两条通道芯片（2026-11-25 起 Argon 并入 Gemini，见 §17），账号 ID 紧跟「账号 N」且不带 `@gmail.com`，Pro/免费徽标已消失。
2. 账号行次行完整显示 `Claude 100% · Gemini 100%` 一类通道额度（低额度时数字转黄 / 红），无 `…` 省略号；缺 Pro / 缺通道的账号次行显示不可用原因且整行置灰禁选。

## 10. 2026-11-19 追加：额度新鲜度分层与切号秒开（24h 参考读数只展示 · 逐槽渐进推送 · 脏槽定向探测）

> 2026-11-19 落地。用户报「现在用量里查额度，手动切号时显示额度太慢了，体验很差。怎么权衡」，在「展示更激进（多缓存）」与「探测更克制（少查询）」之间选 **A+B 结合**：展示层给 24 小时内历史读数打参考标并秒先出，探测层只在脏槽 / 跨重置窗时短周期重查，同时把「整轮阻塞」拆成「逐槽推送 + 单槽刷新」。

### 10.1 判据：功能设计遗漏（四处）

1. **只有「实时 / 空白」两态** —— `resolveSnapshotQuotas()` 之前只吐 ≤30m 的 `quota`（且 `resolveSnapshotQuota` 旧实现仅在 `refreshing === true` 时才肯吐旧值），超过 30 分钟的 24h 内读数被直接抹平：打开用量页 / 切号菜单必须从零等串行 `agy -p /usage`（单号 6–8 秒，N 号 = N×8 秒），期间列表只有占位卡。
2. **手动刷新阻塞整轮** —— `queryAll(force = true, wait = force)` 让「刷新」按钮的 IPC/RPC 必须等最后一个槽查完才返回整包快照，中途先查完的号在 UI 上看不到；手机端 60 秒 RPC 超时直接失败。
3. **无差别 5 分钟全池重查** —— 未动用、未跨重置窗的干净槽也陪跑，既拖慢也放大「同 IP 连续拉起多账号 `/usage`」的特征。
4. **双端菜单各自为政** —— 桌面 `useAntigravityMenuPool` 用局部 `useState` 挂在 `+` 菜单上，关掉即销毁、重开重新拉；手机端切号抽屉既无刷新入口也无刷新进度。

### 10.2 三态与共享真源（`src/shared/antigravity.ts`）

- **常量与读法**：`ANTIGRAVITY_QUOTA_TTL_MS = 30 分钟`（实时权威窗）、`ANTIGRAVITY_QUOTA_DISPLAY_MAX_MS = 24 小时`（展示上限）；`AntigravityAccountView.staleQuota` 携带「超出实时窗但仍在 24h 内」的参考读数；`antigravityDisplayQuota(account, now)` 是唯一取数入口，返回 `{ quota, stale }`（`stale` 由 `queriedAt` 年龄判定）；`quota` / `staleQuota` 都必须满足 `-5m ≤ age ≤ 24h`，超 24h 或超前 >5m 一律不展示。
- **只展示不判定**：`antigravitySessionSwitchOptions()` 用 `display` 只做 UI 标注，`quota` 变量在 `stale` 时置空 → 不判「缺 Pro / 缺通道」、不锁死切号，另透出 `quotaQueriedAt` / `quotaStale`；`antigravityPoolQuotaSummary()` 同样只把参考读数用于展示，并以 `stale` + 最早 `queriedAt` 标注聚合来源。
- **投影字段**：`OmpAccountQuota` 新增 `slot` / `refreshing` / `queriedAt` / `stale`；`AntigravityAccountPoolSnapshot.refreshingSlots`（显式在排队 / 执行中的槽）让「哪一行在转圈」有唯一真源。

### 10.3 主进程：两态快照 + 非阻塞 + 脏槽调度（`accountQuotaCache.ts` / `accountPool.ts`）

- **两态快照**：`resolveSnapshotQuotas()` 输出 `quota`（≤30m）或 `staleQuota`（≤24h），在缺 CLI / 未配置 / 已登出 / 受限 / 登录中 / 认证阻塞时一律不吐参考读数；`queriedAt` 领先本机时钟超过 `ANTIGRAVITY_QUOTA_CLOCK_SKEW_MS`（5 分钟）视为不可信。
- **非阻塞刷新**：`queryAll(force, wait, { prioritySlot })` 的 IPC / RPC 调用一律传 `wait = false`，立即返回当前快照并在后台串行推进；`refreshAll` 保留「启动瞬间已在途的同代 `fresh` 探测直接复用」与整体 deadline；`force` 请求若与在途批次撞车，则把本轮未排队/未在飞的槽并入当前批次并标强制（`allBatchForce` + `allBatchProbedSlots`），不并发新起进程、也不排队重跑整轮。
- **单槽刷新**：`refreshSlot(slot)` 把目标槽插进唯一串行探针队列（`runSerialProbe`；已在在途批次里则提升到队首），立即 `emitPoolUpdated()` 并返回快照；已在执行 / 已排队则幂等返回。
- **脏槽定向探测**：`markSlotDirty(slot)`（`turn.ended` 任意终态 + 预热收尾调用）；`shouldAutoQuerySlot()` 决定是否重查 —— 干净且未跨 `resetsAt` 的槽 30 分钟长缓存（`CLEAN_AUTO_FRESH_MS`），脏槽 / 跨窗槽只受 60 秒防突发地板（`DIRTY_RETRY_MIN_MS`），失败重试仍受 `FAILURE_RETRY_THROTTLE_MS` 节流；`windowCrossedReset()` 以「旧读数里有窗口在采集之后、当前之前归零」判跨窗。
- **优先级**：`sortProbeSlotsByPriority()` 按「`prioritySlot` → 非冷却 → 冷却」分组，组内「脏 / 跨窗」优先、再按槽位升序；`prioritySlot` 由调用方透传（桌面会话槽位、手机 `session.antigravityAccountSlot`）。

### 10.4 跨端协议（IPC / RPC）

- 桌面：`antigravity:accounts-get` 增第二参 `prioritySlot`；新增 `antigravity:account-refresh`（单槽）与推送事件 `antigravity:accounts-updated`（preload `onAntigravityAccountsUpdated`）；`src/main/index.ts` 用 `pool.onPoolUpdated` 同时 `webContents.send` 与 `remote.push`。
- 手机：RPC `antigravity.accounts` 增 `prioritySlot` 且一律 `refresh` 非阻塞，新增 `antigravity.accountRefresh`；事件 `antigravity.accountsUpdated` 进入 `GLOBAL_IDEMPOTENT_METHODS`（断线重连幂等重放），`remoteStore` 收到且 `Array.isArray(p.accounts)` 时写入共享缓存。

### 10.5 双端 UI 与共享缓存（`src/shared/antigravityPoolCache.ts`）

- **共享缓存**：按桥接函数（桌面 `window.cyberslots.antigravityAccountsGet`、手机 `client.call`）分桶的 WeakMap，支持订阅与推送注册；用量页、悬浮小窗、设置账号卡、`+` 切号子菜单 / 手机用量 Tab / 账号设置 / 切号抽屉共用同一份快照，断开 / 切换设备时 `resetAntigravityPoolCache()` 广播 `undefined` 并保留活跃订阅；`clearAntigravityPoolCache()` 仅供测试销毁。
- **参考标与单槽刷新**：卡片右上角「参考 · <时间>」（`data-account-stale` / `data-antigravity-stale` + `antigravityQuotaStaleHint` 悬浮说明），参考态卡片降饱和；每行可点 `RefreshCw` 单槽刷新（`aria-label` 本地化、转圈用 `BrandSpinner`），刷新中的行来自 `refreshingSlots` ∪ 本地 `pendingSlot`。
- **非阻塞体验**：打开面板先渲染缓存 / 逐槽推送快照，`refreshing` 期间 1.5s 轮询仅作兜底；手动「全部刷新」不再等待整轮，按钮态由 `refreshing` 驱动。

### 10.6 关键文件

- `src/shared/antigravity.ts` / `src/shared/antigravityPoolCache.ts` / `src/shared/ipc.ts` / `src/shared/types.ts`
- `src/main/providers/antigravity/{accountPool,accountQuotaCache}.ts` / `src/main/ipc.ts` / `src/main/index.ts` / `src/preload/index.ts`
- `src/main/remote/{antigravityAccounts,rpcHandler,remoteSessionResume}.ts`
- `src/renderer/src/components/{UsageQuota,UsageView,AntigravityAccountsCard}.tsx` / `src/renderer/src/components/composer/AntigravityAccountMenu.tsx` / `src/renderer/src/components/Composer.tsx`
- `mobile/src/components/{UsageStatsTab,MobileAntigravitySessionSwitch,SelectSheet}.tsx` / `mobile/src/components/settings/AntigravityAccounts.tsx` / `mobile/src/store/remoteStore.ts`

### 10.7 边界与非目标

- 参考读数**永不**参与自动切号 / failover / 模型权限 / Pro 判定；30 分钟内实时值的口径与判定逻辑不变。
- 探测并发仍为**单路串行**（不恢复多路并发），只改「查谁、什么时候查、查完怎么推」；不新增后台定时全池轮询。
- 不改额度解析（`agy -p /usage` 解析）与 403 永久粘性熔断语义。

### 10.8 验证

- 定向 `npx vitest run` **15 文件 / 231 例全绿**（`src/shared/antigravity.test.ts`、`accountPool.test.ts`、`antigravityWarmup.test.ts`、`SessionManager.antigravity.test.ts`、`rpcHandler.antigravitySwitch.test.ts`、`remoteSessionResume.test.ts`、`UsageQuota.antigravity.test.tsx` 8、`UsageView.chart.test.tsx`、`Composer.addMenuAccount.test.tsx` 5、`AntigravityAccountsCard.test.tsx`、`SessionComposerFooter.antigravitySwitch.test.tsx` 4、`UsageStatsTab.antigravity.test.tsx` 13、`AntigravityAccounts.test.tsx`、`i18nParity.test.ts`、`i18nEnglishPurity.test.ts`）；提交后复跑其中 8 文件 156 例仍全绿；同日修复轮后的终值见 §11.6（15 文件 / 237 例）。
- 锚点：30m/24h 两态与时钟超前拒绝、`queryAll(false)` 冷启动 0 次 `/usage`、单槽刷新立返且只转该行、脏槽 60s 防抖与 30m 干净宽限、跨 `resetsAt` 触发、`prioritySlot` 排序、`stale` 不锁死切号、逐槽推送快照合并。
- `npm run typecheck`（node / web / mobile / tests 四段 + 全链静态门禁）exit 0；`rpc-wire-parity-guard` / `ipc-surface-parity-guard` / `verify:artifacts` 通过；本对话改动文件 `oxlint` 0 错误；按契约 417 **未跑全量**。

### 10.9 待用户实测

1. 打开桌面端用量页 / 悬浮小窗 / `+` 切号菜单：首屏应立刻出全部账号（历史读数带「参考 · <时间>」），随后逐槽原地刷新为实时值，不再一张张往外蹦。
2. 点任一账号行的刷新按钮：只有该行转圈，其余行保持可读可点；点「全部刷新」不再整页卡住。
3. 手机端用量页 / 设置账号 / 会话切号抽屉：下拉出现即见账号，刷新进度与桌面同步（经 `antigravity.accountsUpdated` 推送），单行刷新可用。

### 10.10 行为口诀

**「旧读数可以先看，但要标参考、也只作参考；手动刷新不等整轮，谁先查完谁先亮；干净号半小时不打扰，脏号才六十秒一问」**。

## 11. 2026-11-19 追加：额度快照一致性与刷新作用域收口（A+B 修复轮）

> 2026-11-19 同日审核后修复。用户对 A+B 首版要求「审核 → 修复」。判据：**3 项功能设计遗漏 + 7 项纯代码缺陷**。设计遗漏：① 渐进推送与 1.5s 兜底轮询双源并发，快照没有实例代次/版本序号，晚到的旧响应可覆盖新推送；② 整池刷新与单槽刷新共用一个 `refreshing` 布尔，单槽刷新会误锁「全部刷新」，整轮在途时再点还会排队重跑；③ 后台路径（failover 直查、鉴权失效）更新视图后不广播，已打开面板看不到最新额度。纯代码缺陷（24h 上限未生效、参考缓存落盘被覆盖、切源删订阅、等锁期间已删槽被探测、时钟回拨不重查等）由修复提交登记，不在本功能条目展开。

### 11.1 快照代次与修订号（`src/shared/antigravity.ts` / `src/shared/antigravityPoolCache.ts` / `src/main/providers/antigravity/accountPool.ts`）

- `AntigravityAccountPoolSnapshot` 新增 `poolId`（主进程实例标识，`configure(rootDir)` 时重置）与 `revision`（每次 `snapshot()` 单调自增）。
- `writeAntigravityPoolCache()` 只在同 `poolId` 且新 `revision` 不小于旧值时才采纳，返回实际采纳快照；双端所有接线统一 `setPool(writeAntigravityPoolCache(...))`，晚到的旧拉取响应不再覆盖新推送。
- `resetAntigravityPoolCache()` 用于运行期切设备/解绑：清空快照、向存活订阅者广播 `undefined`，保留监听与推送注册；`clearAntigravityPoolCache()` 仅测试销毁桶。

### 11.2 刷新作用域分离（`refreshingScope`）

- 快照新增 `refreshingScope: 'all' | 'single'`：存在在途整轮 = `all`，仅单槽刷新 = `single`；双端六个入口（桌面用量页/悬浮窗/设置卡/`+` 菜单、手机用量页/设置/切号抽屉）只在 `all` 时禁用并转圈顶部「全部刷新」，单槽刷新只亮目标行。
- `queryAll(force, wait=false)` 与在途批次撞车时：未强制则把未排队/未在飞槽并入并转 `allBatchForce`；已强制则直接复用并可将 `prioritySlot` 提前；`allBatchProbedSlots` 保证同槽本轮不重查。

### 11.3 展示边界与缓存落盘（`src/shared/antigravity.ts` / `accountQuotaCache.ts` / `accountPool.ts`）

- `antigravityDisplayQuota()` 统一 `-5m ≤ age ≤ 24h` 边界：超 24h 或超前 >5m 的 `quota` / `staleQuota` 一律不展示；`antigravitySessionSwitchOptions()` 只在 `display && !display.stale` 时把额度交权限判定，过期读数不再锁死 Pro / 通道切号。
- `flushQuotaCache()` 改用 `mergeQuotaCacheForFlush()`：仍在 24h 内的 `staleQuotaCache` 与实时 `quotaCache` 合并写盘（同槽实时优先），冷启动单槽刷新/清 pins 不再抹掉其余槽参考缓存。
- `shouldAutoQuerySlot()` / `selectCachedAutoView()` 的年龄判定统一带 `age >= -5m` 下界，时钟回拨后自动重查自愈，不再永久跳过。

### 11.4 后台更新广播（`accountPool.ts`）

- `noteAuthRequired()` 清 `dirtySlots` / `staleQuotaCache` 后广播；`fetchAccount()` 在非探针队列路径（failover 直查等）成功/失败后也广播。
- `addSlot` / `removeSlot` / `setActiveSlot` / `refreshSlot` / `cancelLogin` / `logout` 复用同一快照下发，减少不必要的 `revision` 自增。

### 11.5 关键文件

- `src/shared/{antigravity,antigravityPoolCache}.ts` / `src/main/providers/antigravity/{accountPool,accountQuotaCache}.ts`
- `src/renderer/src/components/{UsageQuota,AntigravityAccountsCard}.tsx` / `src/renderer/src/components/composer/AntigravityAccountMenu.tsx`
- `mobile/src/store/remoteStore.ts` / `mobile/src/components/{UsageStatsTab,MobileAntigravitySessionSwitch}.tsx` / `mobile/src/components/settings/AntigravityAccounts.tsx`

### 11.6 验证

- 定向 `npx vitest run` **15 文件 / 237 例全绿**，新增锚点：超 24h / 超前 5m 丢弃且不锁切号、`poolId + revision` 防倒灌、`resetAntigravityPoolCache` 广播 `undefined` 保订阅、`refreshingScope='single'` 不锁顶部整刷、`refreshingScope='all'` 防连点、冷启动单槽写盘保留余槽 `staleQuota`、等锁期间 `removeSlot` 不探测已删槽、时钟回拨自愈、`findFailover` / `noteAuthRequired` 广播。
- `npm run typecheck`（node / web / mobile / tests 四段 + 全链静态门禁）exit 0；`rpc-wire-parity-guard` / `ipc-surface-parity-guard` / `verify:artifacts` 通过；本对话 20 个改动文件 `oxlint --type-aware` 0 warning / 0 error；按契约 417 **未跑全量**。

### 11.7 待用户实测

1. 单槽刷新：桌面/手机任选一个账号行点刷新，只有该行转圈，顶部「全部刷新」保持可点；点顶部「全部刷新」进入整轮时按钮转圈禁用，连点不再挂第二轮。
2. 切源/解绑：手机端打开用量页后切换主机或解绑再配对，存活页面先清空旧账号，随后能收到新主机推送（无需重开页面）。
3. 24h 参考读数：用 24h 内旧缓存打开用量页/切号菜单，参考读数正常展示但不会锁死 Pro/通道切换；超过 24h 的读数不再显示为实时值。

### 11.8 行为口诀

**「推送和拉取都认版本，旧快照不倒灌；单槽只锁一行，整轮才锁全盘；参考读数 24 小时封顶，切源清空不丢订阅」**。

## 12. 2026-11-19 追加：`Orchestrator (Argon)` 通道归属修正（agy 1.5.12 新模型名漏登记）

### 12.1 判据：功能设计遗漏

agy 1.5.12 的模型目录新增 `gemini-pro-orchestrator-g1-pro`（展示名 `Orchestrator (Argon)`）、`gemini-pro-orchestrator-neon`（`Orchestrator (Neon)`）与 `gemini-4-neon` 家族。共享判定层 `antigravityChannelForModel` 的 `argon` 判据只写了「id 含 `argon` 子串」——`gemini-pro-orchestrator-g1-pro` 既不含 `argon` 又以 `gemini-` 开头，于是被归到 `'gemini'` 通道。而真机 `/usage` 实测该模型的计费落在**独立 Argon 周桶**（`Gemini 4 Argon` 分组只含 Argon 的模型清单里没有它、Argon 桶按它单独扣减），Pro 号上 `Gemini Models` 分组明确只列 Neon / Hydrogen / Orchestrator (Neon) / 3.8 Flash。三处后果：① 选号放过 Argon 周桶已耗尽的 Pro 号（撞 429 才发现）；② 撞 429 后把冷却打到 `gemini` 通道，连累同一账号的 Neon / Hydrogen / 3.8 Flash；③ 只有 Argon 余量的账号被误判「缺通道」而跳过。

### 12.2 改法

- **通道映射逐项覆盖目录全量（`src/shared/antigravity.ts`）** —— `antigravityChannelForModel` 的 `argon` 判据改为 `id.includes('argon') || id.includes('orchestrator-g1-pro')`，`neon` 变体仍归 `gemini`。该函数是选号（`accountPool`）、通道感知切号（`accountFailover`）、`accountChannelHealth`、预热（`antigravityWarmup` / `antigravityWarmupExecutor`）与用量分组共用的唯一真源，一处修正 7 个消费点同时对齐；`antigravityModelRequiresPro` 仍按 `orchestrator` 子串判 Pro（两条变体都是 Pro 模型），未改判。
- **Ultra 合并池行为不变（当期）** —— 合并计费账号（`argonInGemini`）由 `antigravityEffectiveQuotaChannel` 把 `'argon'` 折叠回 `'gemini'`（**2026-11-25 起该折叠与 `argonInGemini` 已整体删除**，上游全量合并后通道只剩 `gemini` / `thirdParty`，见 §17）。
- **回归锚点** —— `src/shared/antigravity.test.ts`（`Orchestrator (Argon)` / `-g1-pro` / 带网关前缀与思考档后缀均判 `argon`、`neon` 判 `gemini`；切号候选项对「仅 thirdParty」「仅 argon」两类号的 `channel-missing` 判定）、`src/main/providers/antigravity/antigravityQuota.test.ts`（`antigravityChannelForModel` 表驱动用例）。

### 12.3 关键文件与验证

- **关键文件**：`src/shared/antigravity.ts`、`src/shared/antigravity.test.ts`、`src/main/providers/antigravity/antigravityQuota.test.ts`；费率侧同源映射见 [04-16](04-16-usage-stats.md)，升级取证见 [04-342](04-342-antigravity-acp-boundary.md) §22。
- **验证** —— 定向 `npx vitest run src/shared/antigravity.test.ts src/shared/antigravityWarmup.test.ts src/main/providers/antigravity/antigravityQuota.test.ts src/main/providers/antigravity/accountPool.test.ts src/main/race/RaceManager.antigravityFailover.test.ts` 全绿；`npm run typecheck` 四段 + 全链静态门禁 exit 0；按契约 417 **未跑全量**。
- **待用户实测**：Argon 周桶已耗尽而 Gemini 有余量的 Pro 号，选 `Orchestrator (Argon)` 时应被切号候选正确排除（或按 Argon 桶判不可用），且该号 `gemini` 通道不被误冷却；反向场景（仅 Argon 有量）应仍可用。
- **行为口诀**：**「换名先问计费落在哪个桶，别按字面猜」**。

## 13. 2026-11-19 追加：多对话统一自动切号 —— 三层收敛 + 策略 C 软上限分流

> 2026-11-19 落地。用户连问两题：先问「多对话都撞额度时，是不是每个对话各查一次额度？第一个号切了 `activeSlot` 就变了，其他对话能不能不再检测、直接往健康的号上切」，再问「大家都往同一个账号切，不就又快速把那个号打没了吗？是有调度分流逻辑在吗」。设计取向定为 **策略 C（软上限：轻并发汇聚热槽 + 高并发 / 低余量自动分流）**，实现后按两路只读审核（Kimi XAgent）意见收口。

### 13.1 判据：功能设计遗漏（五处）

自动切号此前只按「单对话各查各的」规划，漏了「多对话并发撞额度」这一形态：

1. **源槽重复探测** —— 源槽坐实耗尽只有 15 秒免复检缓存（`FAILOVER_SOURCE_EXHAUSTED_CACHE_MS`），过期后每个撞额度的对话都要再跑一次 `agy -p /usage`（单次 6–8 秒），N 个对话 N 份等待。
2. **候选选号没有「通道热槽」与「并发负载」两个维度** —— 只按 `statusBucket → tierPenalty → 槽号升序`，多对话必然全部堆到同一个号上，把它快速打空后集体中断交接（丢原生云端会话，重灌上下文更费额度）。
3. **空闲对话发问前不预切** —— 切换后另一条老对话的下一条消息仍先发给已冷却的旧槽，撞 429 才触发切号。
4. **快切免检只有 30 秒 `/usage` 缓存** —— 不看「近期真实成功回合」；且 429 到 `/usage` 滞后期间没有抑制窗，其他对话会继续盲切入刚报耗尽的槽。
5. **403 / ToS 全池熔断只在撞墙后生效** —— 发问前的预切通道没有护栏。

### 13.2 通道健康账本（新增 `src/main/providers/antigravity/accountChannelHealth.ts`）

纯内存、不落盘，按 `slot:channel` 记账，四本台账 + 一套失效收口：

- **健康时刻（`healthyAt`）** —— 在干净收尾的真实成功回合（`turn.ended`，取 `resolvedModel || modelId`）与预热成功时写入，5 分钟窗口（`FAILOVER_HEALTHY_TURN_WINDOW_MS`）内可作「近期健康」快切信号；账本按 `slot:channel` 记账（2026-11-25 起有效通道折叠已退役，见 §17）。
- **429 疑似窗（`suspectUntil`）** —— `noteQuotaSuspect()` 写 60 秒（`FAILOVER_SUSPECT_SUPPRESS_MS`），期间该槽该通道严禁快切；窗口到期或时间戳异常（超前）自动清理。
- **通道热槽（`preferredByChannel`）** —— 最近一次成功切入的目标槽，5 分钟 TTL，用于同通道会话收敛；过期自动删除，防「几小时前的偏好」把会话锁死。
- **切入短租约（`leases`）** —— 30 秒（`FAILOVER_SWITCH_LEASE_MS`），带 `sessionId` / `fromSlot`：让「已决定切入但交接尚未提交」的会话计入目标槽负载，并与活跃会话列表按 `sessionId` 去重（`activeSessions` 也先按 `sessionId` 归一）。
- **失效收口** —— 冷却、`/usage` 成功但通道不可用 / 余量 <5% / Pro 掉级、受限、认证失效、模型不可用、登录开始与成功、登出、删槽、清理未配置账号、切换 `rootDir`、`dispose()` 全部精准清账；`login` / `logout` / `removeSlot` 在**首个 `await` 之前**就进 `retiringSlots` 过渡态并清账（`withRetiringSlot`），堵住「操作已发起但状态尚未生效」窗口，`isSlotTransitioning()` 同时收口 `logins` / `loginInFlight` / `retiringSlots` 三源。

### 13.3 第 1 层：源槽通道冷却短路（`accountFailover.ts` / `accountPool.ts`）

- `channelCooldownFor(slot, channel)` **只读** `state.cooldowns` 的通道级冷却（含有效通道），**不再**回落旧版 channel-agnostic `cooldownUntil` —— 后者足以跳过候选，但不能用来坐实「源槽该通道已耗尽」。
- `verifyFailoverSource()`：通道已知、未 `authBlocked`、该通道冷却仍在未来且残余 ≤ **8 天**（`MAX_TRUSTED_COOLDOWN_REMAINING_MS`，防时钟回拨让冷却永久短路）时，直接判源槽已坐实并**0 毫秒返回**，不再拉起 `agy -p /usage`；超窗或 `unknown` 通道仍实查。
- 实查前先 `noteQuotaSuspect(current, modelId)`：清该通道健康账并开 60 秒疑似窗 —— 6–8 秒探测期内、以及 `/usage` 滞后于 429 时，其他对话不会被快切进这个坏槽。

### 13.4 第 2 层：双信号快切 + 策略 C 软上限分流（`accountFailover.ts` / `accountPool.ts`）

- **双信号快切（`fastSwitchCandidateReason`）** —— 命中任一即 0 探测切入：
  - **信号 (a) 实时缓存**：`candidateCacheFreshAvailable()` 判定 `status === 'ready'`、年龄在窗（**干净槽 5 分钟** `FAILOVER_READY_CACHE_MS` / **脏槽 30 秒** `FAILOVER_DIRTY_READY_CACHE_MS`，用 `ageWithin` 带负年龄下界防时钟回拨）、必填窗口余量均 ≥ **5%**（`FAILOVER_FAST_SWITCH_MIN_FRACTION`）；
  - **信号 (b) 近期真实成功回合**：`recentHealthyAt()` 5 分钟内有过成功回合（`markSlotChannelHealthy` 写入；2026-11-25 起合并池折叠退役，只读本通道健康点，见 §17）。
  - 共同护栏：通道已知、非登录过渡态、未被 429 疑似、无通道冷却；`knownQuota` 走 30 分钟 TTL 过滤（过期读数不当真），Pro 模型必须目录支持或额度含 Pro 通道；`view.status` 为 `error` / `auth-required` / `restricted` / `unverified` 一律拒绝；信号 (b) 还要过反证检查 —— 有更新的 `exhausted` 读数、或目标通道仍有**未跨重置**的 <5% 低余量窗口即拒绝（`channelLowWindowsAllReset()` 只检查目标有效通道的必填窗口，不再用全槽「任一窗口重置」放行）。
- **策略 C 软上限** —— `activeChannelLoad(slot, channel, { sessionId, activeSessions })` 统计该槽该通道的**去重活跃会话数**（在跑 / 待办 / 后台任务 + 30 秒切入租约）；软上限默认 **2** 个会话，通道余量低于 **25%**（`FAILOVER_SOFT_CAP_LOW_QUOTA_FRACTION`）降为 **1**。排序键：`statusBucket → overloadedRank → tierPenalty → (过载时 activeLoad 升序) → activeRank(activeSlot) → channelPreferredRank(通道热槽) → slot`：轻并发时同通道会话汇聚到热槽（0 探测、少点亮备用号的 5h 窗口），超过软上限自动溢出到最轻的可用槽，**全池都过载时按负载升序均衡、不误报 `exhausted`**。
- **并发合流** —— `findFailover` 的 in-flight 合并键带上**规范化模型名**（`antigravityModelKey`）与 reason，同通道不同模型、不同 Pro 档不再共用一次选号结果；waiter 复用结果前经 `pickSwitchSlotForCoalescedWaiter()` 按实时负载与自身模型资格重新分配（可 `use` / `reprobe` / 直接返回），溢流重试复用已完成的源槽验证（`skipSourceVerify`）不重复探测；切入目标在 `task` 内先登记租约再 `release()` 唤醒 waiter，保证后续 waiter 读到最新负载。

### 13.5 第 3 层：发问前零探测预切（`antigravityRecovery.ts` / `sessionPromptCoordinator.ts` / `SessionManager.ts`）

- **纯同步选号（`pickPreTurnAntigravityFailover`）** —— 仅当源槽该通道有可信冷却（≤8 天）、**全池无任何非登出的隔离槽处于 `restricted`（403 / ToS 熔断）**、且目标槽命中第 2 层双信号时返回 `{ kind: 'switch' }`；否则原地不动。绝不 spawn CLI、绝不猜。
- **执行（`recoverCooledSlotBeforeTurn`）** —— 门禁：非 disposed / cancelled / 在飞 / 手动切号 / 正在交接；`unattendedAuto` 不切；`antigravityAutoSwitch` 必须开启；多账号能力必须支持。交接经 `runTrackedHandover()` 同时登记 `handovering` 与 `manualInFlight`，因此 `pending(sessionId)` 与 `dispose()` 都会等待它（同会话并发的第二条 prompt / `setGoal` / `warmUp` 不会穿透交接锁去复用旧适配器）；`activateSlot: false`，不篡改全局默认槽；`skipSeed` 控制是否补种历史，`skipSeed === false` 时发一条非告警式提示「账号 N 当前通道仍在额度冷却中，已自动切换到账号 M 并交接上下文」。
- **调用点（`sessionPromptCoordinator.promptInner`）** —— 位于 `notePrompt` 与 `seedInflight` 等待之后、`initialContextSeed` 捕获与 `ensureRuntime()` **之前**：冷会话直接在健康槽上起进程（不先起冷却槽再拆），`contextSeed` / 工作区事实 / 附件处理都看到切换后的结果。门禁 `canPreTurnAccountSwitch()`：非 running / awaiting、无开启回合、单路投递（`dispatchingCount <= 1`）、未 undo / 压缩 / 关闭 / 取消、无待确认 steer、Goal 未活跃、无活跃引擎后台任务（`hasActiveEngineBackgroundWork`，含回 `idle` 但后台任务仍在跑）。`skipSeed = priorCount <= 0 || (!engineSessionId && contextSeed)` —— 0 消息会话保留 `initialContextSeed`，有历史但无引擎锚点、也无既有种子的会话仍会补种。Race 预先 `announceUser` 的尾条用户消息传 `replayOriginal: true`（`dropTailUser`），不重复发同一段。
- **负载口径同源（`SessionManager.activeAccountRecoverySessions()`）** —— 有原生账号恢复能力的会话，`running` / `awaiting` / `starting` / 投递在途 / 正在交接 / 回合未收尾 / **引擎后台任务存活**任一成立即计入活跃负载，供第 2 层软上限统计。

### 13.6 审核修复轮（同日，两路只读审核）

- **设计遗漏补齐**：① Pre-Turn 交接纳入 `pending()` / `dispose()` 等待链；② 交接提交前用 30 秒租约做「目标槽预留」，多个会话并发 Pre-Turn 不再挤进同一槽；③ 通道级健康 / 疑似 / 热槽 / 租约在登录、登出、删槽的**首个 `await` 前**同步失效。
- **实现缺陷（由修复提交记录，不在本条目展开）**：同 Pro 档不同模型共用选号结果、`<5%` 反证用全槽窗口判定、合流 waiter 绕过全池过载均衡、`model-unavailable` 溢流重复探测源槽、匿名租约与活跃会话双计、`noteQuotaSuspect` 仅在 `turn.ended` 打点、`skipSeed` 在「无 engineSessionId 但有历史」时丢上下文、交接提交后 `persistMetasNow` 失败缺原子回滚、`s.starting` 竞态回归用已解决 Promise、`observeAgyRecovery` 早于 `userStopped` 打标（改为先落章再进恢复观察，仍早于 `emitLocal`）。

### 13.7 关键文件

- `src/main/providers/antigravity/{accountChannelHealth,accountFailover,accountPool,accountQuotaCache,accountPoolStore,ports}.ts`
- `src/main/engine/antigravity/{antigravityRecovery,antigravitySessionRecovery,antigravityWarmup}.ts` / `src/main/engine/engineAccountRecovery.ts`
- `src/main/engine/session/{sessionEventRouter,sessionRuntimeLifecycle,sessionPromptCoordinator}.ts` / `src/main/engine/SessionManager.ts`
- 测试：`src/main/providers/antigravity/accountPool.test.ts`、`src/main/engine/antigravity/antigravityRecovery.test.ts`、`src/main/engine/SessionManager.antigravity.test.ts`

### 13.8 边界与非目标

- 自动切号仍是用户开关（`antigravityAutoSwitch`，默认关闭）；无人值守定时任务仍禁止跨号轮换，403 / ToS 仍全局永久熔断。
- `/usage` 探测仍单路串行，不并发拉起多账号；三层只消除「重复探测」与「盲切」，不新增后台轮询。
- 参考读数（24h 内 `staleQuota`）仍只展示，不参与任何选号 / 负载 / Pro 判定。
- 策略 C 的软上限是「同通道有效负载」，不做跨通道配额预算分配；跨通道收敛只经 `preferredByChannel` 与 `activeSlot` 排序。

### 13.9 验证

- 定向 `npx vitest run src/main/providers/antigravity/accountPool.test.ts src/main/engine/antigravity/antigravityRecovery.test.ts src/main/engine/antigravity/antigravityWarmup.test.ts src/main/engine/SessionManager.antigravity.test.ts src/main/race/RaceManager.antigravityFailover.test.ts src/main/remote/rpcHandler.antigravitySwitch.test.ts` —— **6 文件 / 169 例全绿**。
- 锚点：源槽冷却期（2 分钟后）0 次探源槽，`unknown` / 旧版 `cooldownUntil` / `authBlocked` / 时钟回拨 >8 天仍实查；`activeSlot` 与通道热槽优先于低槽号、干净槽 5 分钟 vs 脏槽 30 秒、热槽偏好 5 分钟过期；健康信号在冷却 / 低余量 / 耗尽 / 疑似 / 登出 / 登录 / 删槽后立即失效，Free 回合不绕过 Pro 门禁；2 并发汇聚、第 3 并发溢出、余量 <25% 时第 2 并发溢出、4 并发分配 `2,2,3,3`、全过载按负载均衡；Pre-Turn 冷槽通道 0 探测切换、跨通道不切、403 全池熔断；Pre-Turn 预切后首包撞 429 单跳切下一槽不打乒乓；同会话并发等交接锁、跨会话并发租约分流、0 消息会话保留 `initialContextSeed`、`persistMetasNow` 失败回滚、真实未决 `s.starting` 竞态。
- `npm run typecheck:node` / `typecheck:tests` 对本轮 10 个改动文件零报错（同工作区 `KimiKapAdapter.test.ts` 的错误属另一并发会话在途改动）；`npx oxlint --type-aware`（本轮改动文件）0 warning / 0 error；`arch-budget-guard` / `check-deps` / `verify-artifacts` / `contract-verify` 通过；按契约 417 **未跑全量**。

### 13.10 待用户实测

1. **Pre-Turn 零撞墙**：两个绑定同一槽、跑同模型的会话，A 撞额度切到槽 2 后，B 直接发新消息 —— 不再先起旧槽进程撞 429，也不等 `/usage`，发前即切到槽 2 并给出「已自动切换」提示；全局默认槽不被改动。
2. **软上限分流**：槽 2 已有 2 个在途（或有引擎后台任务）的会话时，第 3 个从冷却槽 1 触发的会话应分流到空闲槽 3；全部可用槽都满 2 个时选当前负载最轻者，而不是一起堆到同一个号。
3. **失效互斥**：对某备用槽点击重新登录 / 退出登录 / 删除的瞬间，其他会话触发发问前预切不会切入该正在变更的槽。
4. **不打乒乓**：快切目标其实已耗尽时，首包 429 后应单跳切到下一可用槽，不切回仍冷却中的旧槽。

### 13.11 行为口诀

**「源槽坐实过就别再问一次；快切只认真实缓存与真实成功回合，报过就扣 60 秒嫌疑；轻并发汇聚热槽，过载或余量薄就分流；发问前先零探测预切，403 一出全池不切」**。

## 14. 2026-11-21 追加：账号子菜单头行水平中线对齐（对称三列 · 24px 行盒 · 图标 1px 光学补偿）

> 2026-11-21 落地。桌面端 `+` →「切换本对话账号」子菜单头行从通用 `flex justify-between` 改为**对称三列**：返回箭头 / 标题 / 刷新按钮共用同一条水平中线，标题真正落在浮层中轴。

### 14.1 判据：呈现层对齐规范缺失（设计遗漏收口，非纯代码 bug）

1. **「居中标题」只是错觉** —— 头行沿用通用 `flex items-center justify-between gap-2`，两侧按钮宽度天然不等（返回按钮 ≈44px、刷新按钮 24px），中间标题只能落在**剩余空间**的中央，被挤离浮层中轴：组件实测偏右 14px（用户截图 ≈8px，窄窗更明显）。
2. **图标与文字不在同一条墨迹中线** —— 返回按钮原本 `py-1` 包 11px 文字，行盒 16.5px，与 24px 刷新按钮盒心对齐后文字墨迹心比盒心低 ≈0.8px；13px `ChevronLeft` 墨迹自身盒心对称，于是「‹」比「返回/Back」高约 1px（用户截图红线所指）。
3. **无窄宽省略收口** —— 标题与返回文字都没有 `min-w-0`，极端窄宽缺少省略号兜底。

### 14.2 布局与取值口径（`src/renderer/src/components/composer/AntigravityAccountMenu.tsx`）

- **对称三列**：头行 `grid grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-2 px-2 pb-1`，返回按钮 `justify-self-start`、刷新按钮 `justify-self-end` —— 两侧 1fr 轨道等宽，中间 `auto` 列因此落在浮层中轴，两枚按钮关于中轴镜像。中列用 `minmax(0,auto)` 而非裸 `auto`，让长标题可在槽位内 `truncate`，不被内容宽度顶破。
- **统一 24px 行盒**：返回按钮 `h-6`（去掉 `py-1`）+ `leading-6`、标题 `leading-6`、刷新按钮本就 `h-6` —— 三项盒心完全重合，不再靠 `py-1` 堆出 24.5px 的非整数行高。
- **图标 1px 光学补偿**：`ChevronLeft size={13} className="relative top-px shrink-0"`。11px 文字墨迹心天然低于盒心约 1px，补 1px 后「‹」与「返回/Back」墨迹中线重合；用 `relative` 而非 `transform`，不产生合成层、不触发文字灰阶抗锯齿降级。
- **窄宽收口**：返回文字与标题均 `min-w-0 truncate`。

### 14.3 边界

- 只动桌面端子菜单头行；账号行、额度芯片、忙碌横幅，以及手机端 `MobileAntigravitySessionSwitch` 的 `SelectSheet` 头（由 `MobileSelect` 自带）均不变。
- 不改任何排序 / 禁用 / 切号逻辑，纯渲染层几何。

### 14.4 验证

- **像素探针**：按组件真实 DOM / 类名 + 真实编译产物 CSS 复刻，Electron 离屏渲染（dpr=1，Noto Sans CJK SC，中英各一组），按墨迹质心与 bbox 中线测量：改前「‹」比文字高 0.8~1px、标题偏右 14px；改后图标-文字墨迹差 **0.19px**（EN）/ **0.75px**（ZH），返回 / 标题 / 刷新三者墨迹中线 **≤0.5px**，标题水平偏移 **-0.5px**。
- **定向单测**：`npx vitest run src/renderer/src/components/Composer.addMenuAccount.test.tsx src/renderer/src/components/UsageQuota.antigravity.test.tsx` —— **2 文件 / 13 例全绿**（覆盖入口显隐、Pro 禁选原因、忙碌拦截、切号调用与额度卡渲染）。
- **静态门禁**：`npm run typecheck`（node / web / mobile / tests 四段 + 全链静态门禁）exit 0；`npx oxlint` 改动文件 0 warning / 0 error；按契约 417 **未跑全量**。

### 14.5 待用户实测

1. 桌面端 Antigravity 多账号对话 → `+` →「切换本对话账号」：头行 `‹ Back/返回`、标题、右侧刷新按钮共用一条水平中线，标题落在浮层正中（不再偏右）。
2. 窗口缩窄、浮层宽度贴近 `calc(100vw-32px)` 时，标题以省略号收口，不压到返回按钮。

### 14.6 行为口诀

**「头行三列等宽标题才真居中；图标跟文字对齐看墨迹心，不看盒心」**。

## 15. 2026-11-24 追加：并发赛马 / XAgent 开局按池负载分槽（`pickBalancedSlot`）

**判据**：功能设计遗漏 —— 派生会话开局一律继承父会话槽位，选号只按「可用性 + 冷热偏好」，没有「当前并发负载」这一维；多路赛马角色或并发 XAgent 子代理同刻起跑会把同一个号的通道打满，随后一起撞额度、一起切号。

**落地（`accountFailover.ts` / `accountChannelHealth.ts` / `accountPool.ts` / `ports.ts` / `antigravityRecovery.ts` / `sessionLifecycleOpsCoordinator.ts`）**

- `pickBalancedAntigravitySlot`：任一同隔离槽 403 受限即全池返回 `undefined`；先剪枝不可用 / 登录中 / 模型失效 / 目录不支持 / 缺通道 / 冷却 / 耗尽 / 疑似 429 / Pro 门槛不满足；再按「错误态 → 超软上限（软上限：低于 25% 余量的槽为 1，其余为 2）→ 低余量 → 活跃负载 → 层级代价 → 确认健康 → 余量 → 偏好槽 / 活跃槽」排序。空或未知 `modelId` 走整槽负载 `activeSlotLoadFor`（未知模型会话保守计入），并跳过全通道耗尽 / 全通道疑似 429 的槽。
- 30s 开局租约（`noteOpeningLease` → `recordLease`）只参与负载计数、**不改写** `preferredByChannel` 通道热槽偏好；租约按 `sessionId` 去重、按会话实际槽位与 `fromSlot` 校验有效性。
- `sessionLifecycleOpsCoordinator`：仅 `antigravityAutoSwitch` 开启时为赛马角色与 XAgent 子代理取均衡槽；请求 `modelId` 为空时回落 `engineDefaults[engine].modelId`（避免绕过 Pro / 目录门禁）；关闭时保持「继承父会话槽位」。建会话日志补记 `antigravityAccountSlot`。
- 通道映射（`src/shared/antigravity.ts`）补齐 `sonnet` / `opus` / `haiku` / `flash` / `flash_lite` / `hydrogen` / `neon` / `orchestrator` 等别名，跨通道隔离（`hasOnlyDifferentChannelWork`）不再因别名落 `unknown` 而失效。

**验证**：`accountPool.test.ts` 新增 2 例（负载 + 租约分摊 / 空未知 `modelId` 与全通道耗尽跳过 / 单健康槽超软上限溢出到低余量槽 / 未知模型父会话负载可见 / 403 熔断）；`xagentAntigravityFailover.test.ts` 新增并发子代理避让忙碌父槽用例；`RaceManager.antigravityFailover.test.ts` 新增「开启自动切号时并发创建赛马角色按池均衡分摊、关闭时沿用活跃槽」。真实多账号并发链路**待用户实测**。

## 16. 2026-11-24 追加：手动切号的后台在途反馈（方案 B —— 允许收起、后台切号）

**用户诉求**：「加号菜单里切换 agy 账号，切换过程应该有个 loading 类的提示？怎么设计。」给出 A（强闭环锁定，在途期间不允许收起浮层）与 B（允许收起、后台切号，收起后在 `+` 按钮 / 入口行 / 常驻 `loading` Toast 持续提示）两个取舍，用户选定 **B**。

**判据：功能设计遗漏（三处）** —— ①切号链只规划了「点击 → 等待 → 结果」的同步心智，没规划「浮层被收起后进度由谁承载」：桌面把在途态存在 `AntigravityAccountSubmenu` 的局部 `useState`，收起二级视图即卸载销毁，重开菜单仍显示旧账号号并可再点一次，直接撞主进程 `runManualHandover` 互斥锁（「正在切换账号，请稍候」）；②「进行中」被呈现成「不可点」：目标行套 `opacity-45`（桌面子菜单）/ `opacity-50`（移动端触发器），没有一句「切换中…」，用户无从判断是正在切换还是被判为禁选；③移动端 `SelectSheet.handlePick` 选完立即 `handleClose()`，抽屉瞬间消失，切号反馈窗口为零（对比切引擎 `forkToEngine` 会在发 RPC 前先弹过渡 Toast）。

**落地**

- **在途状态上提会话级 store（单飞锁 + 跨浮层保活）**：桌面 `chatStore.ts` 新增 `antigravityAccountSwitching: Record<sessionId, AntigravityAccountSlotId | undefined>` 与会话动作 `switchAntigravityAccount(sessionId, slot)`（`chatStoreTypes.ts` / `chatStoreSessionActions.ts`，删除会话时在 `chatStoreManageActions.ts` 一并清理）；手机 `remoteStore` 同名状态与 action（`session.switchAntigravityAccount`，60s 超时档）。两端同一口径：同会话在途时直接返回 `false`（防重入）；发起即弹「正在切换账号 N…」`loading` Toast；成功刷新会话槽位、清空过期 `models.available` / `thinking`、异步重拉该槽模型目录并替换为完成 Toast；失败解锁并切为告警 Toast（保留列表供直接改选）。原先散落在子菜单 / 移动端组件里的局部 `switching`、`setSwitchingSlot` 与就地 `showToast` 全部删除，成功失败只留一份实现。
- **Toast 支持进度态（不自动消失）**：桌面 `toastStore` 的 `ToastKind` 增 `'loading'`（缺省 `duration: 0`），`Toast.tsx` 渲染 `BrandSpinner size=14` + `.activity-text` 双层流光，可被任意后续 Toast 原地替换；手机 `ToastItem.loading` + `showToast(msg, { loading: true })`，`duration > 0` 才挂自动收起定时器，`App.tsx` 顶部 Toast 同款 spinner + 流光。
- **桌面 `+` 菜单就地进度**：`composer/AntigravityAccountMenu.tsx` 的目标行改为「高亮不置灰」——`aria-busy` + `bg-accent/[0.06] cursor-wait` + `BrandSpinner` + 流光「切换中…」，其余行与单槽刷新仅暂态禁用；允许随时点外部 / `Esc` / `‹ 返回` 收起，`AntigravityAddMenuRow` 在途期显示 `BrandSpinner` + 「切换中…」；`useAntigravityMenuPool` 新增 `sessionId` 入参并返回 `switching` / `switchingLabel`，`ComposerAccountSlot.tsx` 经端口透出，`Composer.tsx` 的 `+` 按钮在途期直接变 `BrandSpinner` 且 Tip 换为「正在切换账号 N…」（仍走端口，不新增具体引擎 UI 子模块依赖，D13 不变）；成功且子菜单仍开着时自动收起。
- **移动端抽屉不瞬关**：`components/SelectSheet.tsx` 新增 `SelectOption.pending`（保持高亮、右侧 `BrandSpinner` 替代勾选、`aria-busy`、副标题换流光文案）、`closeOnSelect` 与受控 `open`（缺省仍「选中即关」，其它选择器行为不变）；`MobileAntigravitySessionSwitch.tsx` 切号走 `closeOnSelect={false}`，目标行原地 pending、在途期其余槽禁选、触发器胶囊变 `BrandSpinner` + 「切换中…」，用户可随时关抽屉或收菜单，切完后若抽屉仍开着才自动收口；`SessionComposerFooter.tsx` 的 `+` 按钮在途期变 `BrandSpinner`。
- **文案**：双端新增 `antigravitySessionSwitchInProgress`（「正在切换账号 {n}…」/「Switching to Account {n}…」）与 `antigravitySessionSwitchSwitching`（「切换中…」/「Switching…」）。

**边界与非目标**：切号本身的主进程链路（互斥锁、种子序列化、校验、`session.meta` 广播）不变；不新增「取消切号」入口（在途期间不阻塞用户收起浮层或翻看历史，但同一会话不允许重复发起）；`loading` Toast 只作进度载体，结果仍由完成 / 失败 Toast 与流内系统消息承担。

**关键文件**：`src/renderer/src/store/{toastStore,chatStoreTypes,chatStore,chatStoreSessionActions,chatStoreManageActions}.ts`、`src/renderer/src/components/{Toast.tsx,Composer.tsx}`、`src/renderer/src/components/composer/{AntigravityAccountMenu,ComposerAccountSlot}.tsx`、`src/renderer/src/i18n/domains/antigravity.ts`、`mobile/src/store/remoteStore.ts`、`mobile/src/App.tsx`、`mobile/src/components/{SelectSheet,MobileAntigravitySessionSwitch}.tsx`、`mobile/src/pages/session/SessionComposerFooter.tsx`、`mobile/src/i18n/{types,zh,en}.ts`。

**验证**：`npm run typecheck` 四段（node / web / mobile / tests）0 错误；定向 **5 套件 26 例全绿**（`src/renderer/src/components/Toast.test.tsx` 6、`src/renderer/src/components/Composer.addMenuAccount.test.tsx` 7、`mobile/src/App.toast.test.tsx` 3、`mobile/src/pages/session/SessionComposerFooter.antigravitySwitch.test.tsx` 6、`mobile/src/components/SelectSheet.test.tsx` 4），同回合早前 10 套件 83 例亦全绿（含 i18n parity / 英文纯净 / 切引擎与瞬态 Toast 回归）；`hooks-guard` / `check-reuse` / `ui-guard` / `contract-verify` / `agents-md check` 通过；按契约 417 **未跑全量**。真实多账号切号的观感与耗时**待用户实测**：桌面 `+` → 切换账号 → 选目标槽后立即收起菜单，确认 `+` 按钮与入口行持续转 spinner、顶部 Toast 不自动消失，切完替换为完成提示；手机同理确认抽屉不瞬关、收起后入口胶囊仍显示「切换中…」。

## 17. 2026-11-25 追加：额度通道随上游收敛为两条（Argon 并入 Gemini 主池）

**用户诉求**：「谷歌更新了，把 argon 通道和 gemini 通道合并了，cyberslots 里也要更新，通道名就显示 gemini」。

**判据：功能设计收口（上游计费池已收敛，本端仍按旧三桶建模）** —— 真机 `agy 1.5.16` 的 `/usage` 只返回两组：`Gemini Models`（`weekly` + `5h`，`description` 已把 `Gemini 4 Argon` / `Orchestrator (Argon)` 列入同一组模型清单）与 `Claude and GPT models`，**Argon 不再有独立周桶**。而 §12 / [4.357](04-357-antigravity-merged-argon-pool-compatibility.md) 把「Argon 并入 Gemini」实现为**部分账号的兼容变体**（`argonInGemini` 标记 + `antigravityEffectiveQuotaChannel` 折叠），默认口径仍是「独立 Argon 周桶」——上游全量合并后这套双轨成为设计债：未带标记的账号、旧 `accounts.json` 的 `cooldowns.argon`、旧 `quota-cache.json` 的 `argon` 窗口与旧 `gemini-argon` 投影各自仍会造出第三条通道，表现为「Argon 行长期缺桶 / 冷却钉在不存在的通道 / 预热多一个永不生效的桶」。属「通道模型只按上游某一时刻的计费变体规划、未按最终计费池收敛」的设计收口（非纯代码 bug）。

**改法（共享真源 → 主进程）**

- **共享层（`src/shared/antigravity.ts`）** —— `AntigravityQuotaChannel` 收敛为 `'gemini' | 'thirdParty'`，`ANTIGRAVITY_QUOTA_CHANNELS = ['thirdParty','gemini']`；`antigravityChannelForModel` 让 Gemini 家族（`gemini-*` / `gemma-*` / `flash` / `argon` / `hydrogen` / `neon` / `orchestrator`）全归 `gemini`、`claude` / `sonnet` / `opus` / `haiku` / `gpt-oss` / `gpt*` 归 `thirdParty`；`antigravityRequiredQuotaWindows` 恒为 `['5h','weekly']`（旧口径下 `argon` 只查 `weekly`）。删除 `ANTIGRAVITY_GEMINI_MERGED_ARGON_LABEL`、`AntigravityAccountQuotaView.argonInGemini`、`antigravityQuotaMergesArgonIntoGemini`、`antigravityEffectiveQuotaChannel`、`antigravityAccountModelChannels`；`antigravityQuotaHasProChannels` 收敛为「有 `thirdParty` 桶」（免费号只有 `Gemini Models` 组，不可能是 Pro），`antigravityModelRequiresPro` 当时仍按模型名认 `argon` / `hydrogen` / `orchestrator`（**2026-12-01 起改判：`hydrogen` 不再算 Pro、`neon` / `carbon` 纳入，见 §22**），`antigravityQuotaExtraHigherChannels` 收敛为「目标 `gemini` 且账号另有 `thirdParty` → 1」。
- **额度解析（`src/main/providers/antigravity/antigravityQuota.ts`）** —— `channelForGroup` 只认 `claude|gpt` → `thirdParty`、`gemini` → `gemini`，旧版响应里残留的独立 `Gemini 4 Argon` 组返回 `undefined` 直接忽略（若同时写入会与主池 `weekly` 抢同一窗口）；`antigravityQuotaStatus` / `antigravityQuotaResetAt` 直接按目标通道查找必填窗口，不再经有效通道映射。
- **账号池（`src/main/providers/antigravity/accountPool.ts`）** —— 删除 `effectiveAccountChannel` 折叠：`setCooldown` / `slotCooldownFor` / `channelCooldownFor` / `candidateCacheFreshAvailable` / `pickPreTurnFailover` / `findFailover` 的通道健康与租约全部按两条通道键操作，`persistQuota` 不再写 `argonInGemini`。
- **通道健康（`accountChannelHealth.ts`）** —— `ALL_CHANNELS` 改由 `ANTIGRAVITY_QUOTA_CHANNELS` 派生；`recentHealthyAt` 删掉「`argon` 读 `gemini` 健康点」的跨通道合并（合并池退役后不存在该映射）。
- **持久化兼容（`accountPoolStore.ts` / `accountQuotaCache.ts`）** —— `loadPoolState` 读旧 `accounts.json` 时把 `cooldowns.argon` 取 `max` 并入 `cooldowns.gemini`（升级后不丢已坐实的耗尽冷却）；`restoreQuota` 只接受 `gemini` / `thirdParty` 窗口，旧 `argon` 窗口丢弃；`loadQuotaCache` / `loadPoolState` 的冷却 pin 遇旧 `:argon` 键即标脏并清理；`channelWindowMetrics` / `channelLowWindowsAllReset` 按通道直接取窗口。
- **OMP 额度投影（`src/main/usage/ompQuota.ts`）** —— `classifyLimitId` 对 `google` scope 下旧 `gemini-argon-wtu-weekly` 指标返回 `undefined`（该探测自 2026-11-18 合规收口后恒空，仍守住旧数据不冒充 Gemini 周桶）。

**验证** —— 定向 `npx vitest run src/shared/antigravity.test.ts src/main/providers/antigravity/antigravityQuota.test.ts src/main/providers/antigravity/accountPool.test.ts src/main/usage/ompQuota.test.ts` 全绿（锚点：两通道映射与窗口集合、旧 Argon 组忽略、旧 `argon` 冷却并入 `gemini` 且冷启动对账、合并池标记移除后 `gemini-4-argon` 仍按 `gemini` 判可用）；`npm run typecheck` 四段与全链静态门禁通过；按契约 417 **未跑全量**。

**待用户实测**：旧版本升级后账号池 / 切号菜单 / 用量页不再出现 Argon 行；升级前已坐实 argon 耗尽的账号不会立刻被当成「Gemini 满额」切回去（继承的 `gemini` 冷却仍生效）。

**行为口诀**：**「上游只剩两个池，本端就不许有第三个键 —— 旧的 argon 冷却并进 gemini，旧的 argon 窗口丢掉」**。

## 18. 2026-11-26 追加：自动切号公告带账号 ID（`#N (email)`）与 `+` 菜单两级额度（一级合并单值 · 二级 5h/7d 明细）

**用户诉求**：①「自动切号的文案要显示出账号id」（附自动切号系统公告截图，当时只写 `account 9` / `账号 3`）；②「加号菜单里账号选项只显示5h 7d合并的，菜单里面可以列出 5h 和 7d详情」（附 `+` 菜单截图）。

**判据：功能设计遗漏收口（非纯代码 bug）** —— ① 切号公告当初按「能定位到哪个槽」规划，只带槽位号且中英文各写一份字面量：用户眼前只有 `account 9`，必须回设置页数列表才能对上号；而账号池早就暴露了 `slotEmail` 端口（手动切号路径已用它拼 `(email)`），自动恢复链没接。② 额度摘要投影（`antigravityQuotaSummaryChannels`）只给通道级**木桶瓶颈** `min(5h, 7d)`，作为「单值胶囊」的尺寸是对的，但**二级账号行直接复用了同一份视图**：用户看到 `Claude 90%` 无法判断是 5h 撑不住还是 7d 撑不住，也无法预判什么时候恢复。

**改法**：

- **共享身份格式化（`src/shared/antigravity.ts`）** —— 新增 `formatAntigravityAccountLabel(slot, email)` → `#N (email)`（无邮箱或 `trim` 后为空则只出 `#N`），作为主进程公告与提示的唯一拼接口径（契约 695）；双端 i18n `antigravityAccountN` 同步改 `#{n}`，让 UI 侧槽位号与公告侧同形。
- **自动恢复链（`src/main/engine/antigravity/antigravityRecovery.ts`）** —— 新增私有 `accountLabel(slot)`（经 `host.slotEmail` 取邮箱），替换会话内四条自动路径公告：回合内额度耗尽 / 模型不可用切号续跑（`recover`）、首包前模型不可用预切（`recoverModelUnavailableBeforeTurn`）、Pre-Turn 额度冷却预切（`recoverCooledSlotBeforeTurn`）、多账号受限熔断（`restrictedFailure`，单账号平台仍只说「默认账号」不提槽位号）；中英文两侧均用 `fromLabel` / `toLabel` 变量，避免半句漏改。
- **会话层（`sessionRuntimeLifecycle.ts` / `sessionSwitchCoordinator.ts` / `antigravityAdapterTurnFlow.ts`）** —— 手动切号的「已将本对话账号切换为…」、失效槽迁槽与 `healAntigravityUnavailableAccount` 的自动恢复公告、迁槽前置校验错误、`reconcileInvalidatedAntigravitySlot` 迁移公告、fork 分支模型回退提示（`SwitchHost['agyRecovery']` 补 `slotEmail` 透传）、隔离账号登录引导全部改走同一格式化函数；`slotEmail` 端口（`ports.ts`）在会话侧缺失时安全退化为 `#N`。
- **共享额度视图模型（`antigravityQuotaSummaryChannels`）** —— `AntigravityQuotaChannelViewLine` 新增 `windows: AntigravityQuotaWindowViewLine[]`（`window` / 可注入 `label` / `percent` / `tone` / `resetsText`：当时仅 `<= 30%` 的窗口带倒计时，**2026-11-27 起改为有未来 `resetsAt` 即输出，见 §21**），新增可选入参 `formatWindowLabel`（缺省 `5h` / `7d`）；通道级 `percent` 仍为木桶瓶颈，供入口胶囊、搜索摘要与旧调用点兼容。
- **跨端表现件（`src/shared-ui/components/QuotaChannelSummaryView.tsx`）** —— 改为 4 列对齐网格（通道圆点 + 名称 | 窗口标签 | 右对齐百分比 | 恢复倒计时；当时仅低额度窗口出倒计时，见 §21），通道间补 2px 间隔行，`windows` 缺失时回落为单行渲染旧通道级数值；`data-account-stale` 参考时间行保留。双端包装器（`src/renderer/src/components/QuotaChannelSummary.tsx` / `mobile/src/components/QuotaChannelSummary.tsx`）注入 `usageQuota5h` / `usageQuota7d`，手机切号列表的搜索摘要（`MobileAntigravitySessionSwitch.tsx`）同源按窗口展开。
- **入口不拆窗（已被 §21 取代）** —— 当时 `+` 菜单一级胶囊（`antigravityAccountChannelBadge`）仍只给合并后的单值瓶颈，含冷却归零口径；拆窗只在展开后的账号行（二级）内发生。**2026-11-27 起入口胶囊同屏直显 `5h/7d` 双窗（`#N · 84%/65%`），见 §21**。

**验证** —— 定向 `npx vitest run src/shared/antigravity.test.ts src/renderer/src/components/Composer.addMenuAccount.test.tsx mobile/src/pages/session/SessionComposerFooter.antigravitySwitch.test.tsx test/i18nParity.test.ts test/i18nEnglishPurity.test.ts` **5 文件 / 86 例全绿**（锚点：`formatAntigravityAccountLabel` 黄金表（`#1` / 空白邮箱 `#9` / `#3 (user@example.com)`）、`windows` 逐窗口百分比与倒计时、二级行同时含 `5小时` 与 `7天` 而当时一级胶囊只有单值 —— 入口与阈值的后续演进见 §21）；公告链路 `antigravityRecovery.test.ts`（`#9 (nine@example.com)` / `#3 (three@example.com)` 四路自动路径 + 受限熔断）与 `SessionManager.antigravity.test.ts`（22 例）全绿；`npm run typecheck` 四段 exit 0，改动文件 `oxlint` 0 警告 0 错误，按契约 417 **未跑全量**。

**待用户实测**：① 额度耗尽自动切号后系统公告形如 `#9 (<EMAIL>)` → `#3 (<EMAIL>)`（中英文一致）；② 手动切号与失效槽迁槽公告同样带账号 ID；③ `+` 菜单展开后每个账号按通道分行列出 `5小时` / `7天` 各自百分比与恢复时间（入口胶囊与倒计时阈值已于 2026-11-27 演进为「双窗直显 + 有 `resetsAt` 即报」，见 §21）。

**行为口诀**：**「公告里不带邮箱的槽位号等于没说；明细要拆到窗口，用户才知道是哪一桶先见底」**（入口信息密度的后续口径见 §21）。

## 19. 2026-11-26 追加：账号分级的零硬编码自动调度（Free 严格垫底 · Trial Pro 优先消耗 · Ultra 先于 Paid Pro）

**用户诉求**：「我用 hydrogen 时没额度要自动切号时，我肯定是希望优先消耗 trial 和 free 的 hydrogen 额度，对吧，pro 留着用 neon carbon 这些更高级的模型，怎么设计呢？写死模型名也不太好，以后模型更新就废了」；随后确认三条口径：「自动调度，free 优先级最低因为额度太少了可能都跑不完一个任务」「pro 和 ultra 都有时优先 ultra，额度大」「只改后台调度逻辑」（不动双端 UI）。

**判据：功能设计遗漏（选号只规划了「谁能跑」，没规划「该先烧谁」）** —— §13 的三层收敛与策略 C 把「通道权限 + 并发软上限」做到了毫秒级切号，但**账号档位维度从未进入设计**：能力面只有「有 `thirdParty` 桶（Pro）/ 只有 Gemini」二分，而「这个模型算不算 Pro 门槛」靠 `antigravityModelRequiresPro` 按模型名字面写死。上游把 `hydrogen` 下放成全档位基础模型后，这条硬编码让跑基础模型时反而优先烧 Paid Pro 号；新上的 `neon` / `carbon` 又漏判。判定为「自动切号只规划了能否跑、没规划消耗顺序」的**功能设计遗漏补齐**（非纯代码 bug）。

**真机实测（档位信号从哪里来）**

- `agy acp` 的 `initialize` 在 `agentCapabilities._meta.antigravity.tier` 声明支持该扩展；`session/new` 直接下发 `_meta.antigravity.tier = { id: 'g1-pro-tier', name: 'Google AI Pro', upgradeUri }` —— 官方 ACP 自带，不碰内部接口、不读 token、不额外多起进程。
- **关键否定结论**：Paid Pro 与 Trial Pro 的 `tier.id` / `tier.name` **完全相同**，`/usage` 桶结构也**完全相同**（`gemini` 与 `thirdParty` 各 `5h` + `weekly`）。唯一稳定可分的维度是各槽 `session/new` 返回的真实模型目录：Paid Pro 11 个模型（Gemini 池 8：`neon` / `carbon` / `argon` / `hydrogen` / 3× Orchestrator / `3.8-flash`；3P 池 3：`opus-5-5` / `sonnet-5-5` / `gpt-oss`），Trial Pro 5 个模型（Gemini 池 2：`hydrogen` / `3.8-flash`；3P 池 3：`sonnet-4-6` / `opus-4-6` / `gpt-oss`）。
- 因此调度采用「官方 `tier` + 真实模型目录 + `/usage` 分组清单」三源交叉：`tier` 管同能力面下的档位序，目录管资格与能力面宽度，`/usage` 清单管「冷槽还没探过目录」时的能力面与「该槽是否真能跑目标模型」。

**改法（共享层 → 引擎层 → 主进程调度）**

- **档位真源（`src/main/engine/antigravity/antigravityProtocol.ts`、`src/shared/antigravity.ts`）** —— 新增 `extractAntigravitySessionTier`（`initialize` / `session/resume` / `session/load` 同帧解析，`tier: null / true / []`、数字 `id`、空白字符串等畸形载荷安全返回 `undefined`，多余字段剥离）；`classifyAntigravityTier` 归一为 `ultra` / `pro` / `enterprise` / `free` / `unknown` —— **优先按机器标识 `id` 归类，再回落展示名 `name`**（防 `Free (Upgrade to Pro)` 这类文案反客为主），分隔符先归一化（`snake_case` 不再被 `\b` 截断），`standard-tier` 归付费档，`Pro Free Trial` 归 `pro`（不被 `\btrial\b` 抢走）。
- **档位持久化（`src/main/engine/antigravity/antigravityCatalog.ts`）** —— `catalog-cache.json` 的每条目录新增 `tier` 字段；另设独立 `standaloneTiers` 表，让「`session/load` 只回 `configOptions` + `_meta` 无模型矩阵」与「冷槽尚无目录」两种场景也能保住官方档位，**且不伪造 0 模型目录**（避契约 173 把空目录当缓存命中而短路后续探测）。`rememberAntigravityCatalog` 新增 `skipIfUnchanged`：模型 / `cliVersion` / `tier` 全量等价时直接短路、不涨 `revision`、不落盘（被动同步不再每次开会话都写一次盘）。
- **被动即时同步（`AntigravityAdapter.ts` / `antigravityCatalogProbe.ts` / `antigravityWarmupExecutor.ts`）** —— 探针、预热执行器与普通会话三条路径都顺手把 `session/new` 的目录与 `tier` 回写（0 额外进程）；合并时**保留同 slug 已有的 `efforts` / `defaultEffort` / `contextWindow` / 展示名**（混合矩阵下非 variant 模型的思考档不会被整表覆盖抹空），初始模型的思考档改取 variant 与 `thought_level` 的并集（单 variant 不再截断）。
- **能力面排序（新增 `src/main/providers/antigravity/accountCapabilityRank.ts`）** —— `computeAntigravitySlotRankKey` 产出 `AntigravitySlotRankKey`，`compareAntigravityCapabilityPreference` 的键序（越小越先消耗）：
  1. `freeRank`：`0` = 非 Free，`1` = 已坐实 Free（官方 `tier=free`，或 `/usage` 为完整纯 Gemini、或周窗 Free）—— **硬垫底**；
  2. `confirmedModelRank`：`0` = 已确认支持目标模型（目录命中 / `/usage` 清单命中），`1` = 尚未确认 —— 防冷 Trial Pro 抢在已确认 Ultra 前面撞墙；
  3. `unknownScopeRank`：`0` = 已知该槽在目标通道的模型覆盖面，`1` = 未知冷槽；
  4. `sameChannelModels`：目标计费池内可跑模型数 —— **最小足够能力优先**（跑基础 Gemini 模型时先烧只有 2 个 Gemini 模型的 Trial Pro，保护能跑 8 个的 Paid Pro / Ultra）；
  5. `totalModels`：全账号总模型面；`/usage` 缺某通道 `description` 的**残缺求和记为 `MAX_SAFE_INTEGER`**，杜绝 8 反超完备 Ultra 的 11；
  6. `tierRank`：`ultra(0) < pro|enterprise(1) < unknown(2) < free(3)` —— 模型集合一致时**先烧额度更大的 Ultra**；
  7. `extraChannels`：未知冷槽的跨通道兜底破平局。
- **`/usage` 分组元数据（`antigravityQuota.ts`、`accountQuotaCache.ts`、`accountPool.ts`）** —— `extractAntigravityUsageGroupMeta` 从 `groups[].description` 的 `Models within this group: …` 提取每通道模型数与去重模型名（同通道多组**累加不覆写**、括号内逗号安全拆分、句末句点截断但保留 `4.6` / `5.5` 版本号小数点）+ 变更指纹；`antigravityUsageModelsInclude` 做零硬编码词元比对（`Gemini 4 Hydrogen` ↔ `gemini-4-hydrogen`、`Claude Opus 4.6` ↔ `claude-opus-4-6-thinking`）。`usageMeta` 随 `quota-cache.json` **轻量持久化**（重启后 30m 缓存窗内仍能按模型面排序，不回落成「未知冷槽」）；指纹变化即作废该槽旧目录并同步清 `unavailableModels` 与 `channelHealth`（升级解锁高阶模型、降级收窄都能自愈）；`fetchUsage` 改为纯返回，竞态写入收口到 `fetchAccount` 的 `current()` 校验之后（登出 / 换号 / 切根目录期间旧子进程结果不再污染新状态）。
- **调度接入与不变量（`accountFailover.ts`）** —— `findFailover`（撞额度切号）、`pickPreTurnFailover`（发问前零探测预切）、`pickSwitchSlotForCoalescedWaiter`（并发合流）、`pickBalancedSlot`（赛马 / XAgent 开局分槽）、`pickUsableSlot`（失效槽迁移）五条自动路径统一吃同一套 `rankKey`；`pickBalancedSlot` 的 `freeRank` 提到 `errorRank` 之前（非 Free 槽一次 `/usage` 超时不再被 Free 抢槽）；候选探测排序 `freeRank` 先于 `statusBucket`（不再先白跑 Free 槽的慢 `/usage`）。**Free 严格垫底**由两道闸门保证：排序键硬垫底 + 新增 `hasAnyOtherNonFreeCandidate` —— 唯一快切候选是 Free 而池里仍有可被实时探测唤醒的非 Free 槽时一律 `stay` / `reprobe`，不再因「过载 / 疑似 429 / 冷却已过但缓存仍显示耗尽 / 一次报错态」提前溢到 Free；全池过载时按 `activeLoad` 均摊，避免超载流量单槽堆爆 Ultra。
- **周窗 Free 可兜底也可切出（`src/shared/antigravity.ts`、`antigravityQuota.ts`、`accountQuotaCache.ts`）** —— 真实 Free 号可能只回 `[{channel:'gemini', window:'weekly'}]`（无 `5h` 也无 `thirdParty`）：新增 `isAntigravityWeeklyOnlyFreeQuota` 判据与 `antigravityEffectiveQuotaWindows`（周窗 Free 只检查 `weekly`，仅含 `gemini:5h` 而缺 `weekly` 的瞬时残缺仍判 `unknown`），打通 `antigravityQuotaStatus` / `antigravityQuotaResetAt` / `channelWindowMetrics` / `channelLowWindowsAllReset` / `candidateCacheFreshAvailable` / `reconcileProDowngrade` 六处消费点 —— 这类号既能作最后兜底切入，也能在耗尽时正常切出。
- **后台调度去掉模型名硬编码（`accountPool.ts`、`accountPoolStore.ts`）** —— `isModelKnownUnavailable` 只认「显式不可用记录」与「目录明确 `no`」（`proDowngraded` 只在无目录时拦 `thirdParty` 通道），降级成 Free 的槽不再被封死它明明能跑的基础模型；`reconcileProDowngrade` 在 Pro 通道恢复时**整体清空该槽不可用集合**（涵盖今后任何新解锁模型）。`isSlotModelUnavailable`（手动切号 / 迁槽前校验）保留既有通道级校验口径不变。
- **健壮性收口** —— `getAntigravityCatalog` 返深拷贝（防调用方改缓存）；`catalogModelCounts` 对目标通道 0 模型的目录返回 `undefined`（不冒充「最窄槽」拿最高优先级）；`accountChannelHealth` 的 `healthyModels` 改**逐模型独立计时**（不再出现旧模型被同通道另一模型的成功回合「复活」）；外部换号重登（`onCredentialsRefreshed`）同步清旧目录、不可用集合与通道健康。

**边界与非目标**

- 只改**后台自动调度**：双端账号卡、`+` 切号菜单、手动指定槽位的语义与视觉一律不动；手动切号仍按既有「该槽是否支持该模型」校验拒绝，不因新的档位排序改判。
- 不引入任何模型名白/黑名单：新模型上线、旧模型下线（如 Argon / 3.8 Flash 退场）都无需改代码，只随目录与 `/usage` 清单变化自动生效。
- 不新增探测进程：档位与目录全部搭 `session/new` 与 `/usage` 的既有班车。

**验证** —— 收尾定向 `npx vitest run` **12 文件 / 457 例全绿**：`src/shared/antigravity.test.ts`、`src/main/engine/antigravity/{antigravityProtocol,antigravityCatalog,antigravityCatalogProbe,antigravityWarmup,AntigravityAdapter}.test.ts`、`src/main/providers/antigravity/{antigravityQuota,accountCapabilityRank,accountPool}.test.ts`、`src/main/engine/SessionManager.antigravity.test.ts`、`src/main/race/RaceManager.antigravityFailover.test.ts`、`test/conformance/capability.anchors.test.ts`；`npm run typecheck:node` exit 0，改动文件 `oxlint` 0 warning / 0 error；按契约 417 **未跑全量**。两路只读子代理（调度容灾 / ACP 与目录持久化）交叉审核后逐条修复 3 P0 / 8 P1 / 9 P2 并补齐对应回归用例（周窗 Free 兜底与切出、降级 Free 槽不封死基础模型、Pre-turn / 合流 / 均衡不溢 Free、冷 Trial Pro 不压过已确认 Ultra、缺组描述的 Paid Pro 不反超 Ultra、`usageMeta` 跨重启持久化、Ultra + Paid Pro 全过载均衡等）。

**待用户实测** —— ① 用 `gemini-4-hydrogen` 跑到额度耗尽或并发开局分槽：期望先落 Trial Pro 槽（后台 5 个试用槽之间按负载摊开），Paid Pro / Ultra 不被消耗；② 切到 `gemini-4-neon` / `gemini-4-carbon` / `claude-opus-5-5` 再触发切号：期望自动跳过 Trial Pro 与 Free，Ultra（有则先 Ultra）→ Paid Pro；③ 切到 Trial 专属模型（如 `claude-opus-4-6-thinking`）：期望只落 Trial Pro；④ 只有非 Free 槽全部冷却 / 耗尽后才允许兜底到 Free 槽；⑤ 手动切号与双端账号卡行为与改动前一致。

**行为口诀**：**「档位看官方 tier，能力看真实目录 —— 谁能跑由目录一票否决，先烧谁看同池模型面最窄的那个；Free 永远最后，Ultra 与 Pro 同面时先烧额度大的」**。

## 20. 2026-11-27 追加：对话进行中查看账号余额（看/刷额度与切号解耦 · 打开自动居中当前账号 · 列表按槽位升序）

**用户诉求**：①「如果在对话进行时想看这个 agy 账号还剩多少余额，我没法点进切换账号的菜单里看，怎么设计」（附运行中会话 `+` 菜单截图）；②「当前账号不需要置顶，会改变账号排序，自动定位到当前账号位置即可，能出现在视窗里即可」；③「这文字太密集了，怎么精简」→「用设置页的斜杠写法」→「额度少时才显示倒计时，注意对齐，别因为有倒计时，就对不齐错乱」；④「菜单里查看的应该按 5h 和 7d 取并集（木桶），我记得有一个地方是这么做的」；⑤「这里账号 7 这么排后面了，不是按槽位顺序呢」→ 选定「全部按槽位升序」。

**判据：功能设计遗漏补齐与收口（非纯代码 bug）** ——
1. 手机端把「打开账号菜单看额度」与「执行切号」绑在同一个 `busy` 闸门上（触发按钮 `disabled={busy}` + `onClick` 里只 `Toast` 后 `return`），回合进行中连抽屉都打不开；而同一交互在桌面端早已是「可看不可切」，端间设计不一致。后端本来只对**切号**互斥（运行中禁改会话绑定槽），额度查询走隔离环境的 `agy -p /usage` 子进程，不干扰在飞回合 —— 属「只按『切换账号』规划这个菜单、没把『查余额』当独立诉求」的遗漏。
2. 切号列表自落地起就按「可选 Pro → 未知 → 免费 → 当前槽 → 禁选」5 组重排（`sessionSwitchOptionGroupRank`）：超 30 分钟变成 `参考` 读数的槽 `hasPro` 退化为未知、当场被甩到列表末尾，当前槽也被挪位，与设置页账号池的槽位顺序两套口径。
3. 单账号平台（macOS / Windows 共享系统凭据）整行 `return null`，单号用户对话中完全无处看余额。
4. 恢复倒计时对**每个** 5h/7d 窗口无条件输出（哪怕 `100%` 满额也缀一段「恢复 6d23h」），信息密度高、并让有/无倒计时的行宽度错位。

**改法（共享层 → 双端表现 → 通用抽屉）**

- **额度共享派生（`src/shared/antigravity.ts`）** —— 新增 `antigravityAccountChannelBadge(pool, currentSlot, modelId, now)`：按当前模型所属通道（`antigravityChannelForModel`）取木桶瓶颈 `min(5h, 7d)`，通道命中 429 冷却时记 `0%`（红），超 30m 实时窗的读数标 `stale`（>24h、`restricted` / `auth-required` / `unverified` / `cliMissing` 一律不出百分比，不给假数）；新增 `antigravitySessionInspectOptions(pool, currentSlot, modelId)` —— 多账号平台直接委托 `antigravitySessionSwitchOptions`（排序不变），单账号平台且 `agy` 已装时返回 1 条只读默认账号项，让「当前账号」入口在单号平台也能查到余额与刷新。同批抽出双端共用真源 `ANTIGRAVITY_CHANNEL_DOT_CLASS` / `ANTIGRAVITY_TONE_TEXT_CLASS` / `ANTIGRAVITY_DISABLED_REASON_I18N` / `formatAntigravityAccountEmail` / `antigravityRefreshableAccount` / `antigravityResolvedSessionSlot` / `antigravityQuotaSummaryChannels`，并给 `antigravityMultiAccountSupported` / `antigravityVisibleAccounts` 补 `Array.isArray(pool.accounts)` 兜底（残缺 RPC 快照不再抛异常）。
- **排序与倒计时口径（`src/shared/antigravity.ts`）** —— 删除 `sessionSwitchOptionGroupRank`，`antigravitySessionSwitchOptions` 改为**纯槽位升序** `a.slot - b.slot`：参考读数、禁选项与当前槽都不再重排。新增 `ANTIGRAVITY_QUOTA_COUNTDOWN_MAX_PERCENT = 30`（与 `antigravityQuotaTone` 的黄/红预警同口径）、`antigravityChannelBottleneckPercent`（通道木桶单值，供入口胶囊与旧调用点）与 `pickLowQuotaResetsAt`（只从 `≤ 30%` 的窗口里挑最该等的那个重置时刻：双 `0%` 优先 `weekly`，否则取最低剩余）；当时据此让健康窗口不出倒计时，**2026-11-27 起 `30%` 只保留给这条通道级回退，逐窗口改为有 `resetsAt` 即出，见 §21**。
- **纯几何居中（新建 `src/shared/scrollReveal.ts`）** —— `computeCenteredScrollTop(metrics)` 只算容器自身 `scrollTop`（`[0, scrollHeight - clientHeight]` 钳位、`clientHeight <= 0` 与非法入参安全返回），**绝不调用 `scrollIntoView()`**（带进场动画的 `Sheet` / `Dropdown` 会连锁滚偏祖先视口）。
- **跨端表现件（新建 `src/shared-ui/components/QuotaChannelSummaryView.tsx` + 双端包装器 + `scripts/shared-ui-registry.json` 登记）** —— 账号行额度明细收口为跨端唯一实现（通道圆点+名 / 窗口 / 右对齐百分比 / 尾列倒计时，无倒计时也留占位格保对齐；`data-account-stale` 参考时间行保留），端内只注入 i18n 文案（`usageQuota5h` / `usageQuota7d` / `usageQuotaResets` / `antigravityQuotaStale`），`check-reuse` R7 白名单在册。
- **桌面（`src/renderer/src/components/composer/AntigravityAccountMenu.tsx`）** —— `+` 菜单入口行胶囊由裸「账号 N」升级为 `账号 N · XX%`（`data-account-pill-quota` 承载百分比，按 `ok/warn/err` 着色），单账号平台显示「当前账号 / 默认账号 · XX%」；子菜单打开瞬间用 `useLayoutEffect` + `computeCenteredScrollTop` 把 `data-account-current-row` 居中入视窗（按 `.pop-in` 的 `scale(0.96)` 初帧反算未缩放几何、`clientHeight <= 0` 不锁定定位、异步推回完整池时补一次定位，用户滑动后推送刷新不再抢回 `scrollTop`）；`busy` 只禁用其他槽的切号按钮，顶部提示条 + 全量刷新 + 单槽刷新照常可用。
- **手机（`mobile/src/components/MobileAntigravitySessionSwitch.tsx` / `SelectSheet.tsx` / `pages/session/SessionComposerFooter.tsx`）** —— 去掉触发按钮的 `busy` 拦截与 `disabled={busy}`，整行可点随时开抽屉；抽屉内 `busy` 时以 `banner` 出柔和只读提示、仅禁其他槽切号目标，当前槽高亮行与全量/单槽刷新全程可用，`switchOptions` 传 `prioritySlot` 让当前槽优先出额度。`SelectSheet` 增三档通用能力：`banner`（列表顶部状态条）、`sublabelContent`（富副标题，`sublabel` 仍保留供搜索与流光兜底）、`selectedTag`（把「当前使用」与 ✓ 同排右对齐，不再独占一行）；打开时按 `[data-select-selected="true"] / [data-current]` 仅首次居中定位（搜索词非空或用户滑动后不抢），**主体拆到挂在 `<Sheet>` 内部的 `SelectSheetBody`** —— 否则 `open: false → true` 经 `useEnterLeave` 延迟挂载，`useLayoutEffect` 首帧拿不到列表 DOM 会让定位静默失效。`+` 弹层宽度 `w-[min(284px,calc(100vw-59px))]` + `rounded-sheet` + `border-line/60` + `popup-ambient-shadow`，窄屏不再右缘越界。
- **i18n（`mobile/src/i18n/{types,zh,en}.ts`）** —— 新增 `antigravityAccountSearchPlaceholder`（`搜索账号或邮箱…` / `Search accounts or email…`）：账号抽屉 ≥7 项自动开搜索时不再复读「搜索模型…」。

**演进说明（以最新代码为准）** —— 本对话一度把二级账号行也收敛成「通道瓶颈单值」，随后 §18「`+` 菜单两级额度」把二级行改回逐窗口 `5小时 / 7天` 明细 + 四列对齐网格，并复用本对话引入的 `≤ 30%` 阈值与 `pickLowQuotaResetsAt`；**最新态（§21，2026-11-27）** = 入口胶囊直显 `5h/7d` 双窗（`#N · 84%/65%`），二级行逐窗口的恢复时间只看「有未来 `resetsAt`」而不限百分比，`≤ 30%` 只保留给通道级 `pickLowQuotaResetsAt` 回退。排序、居中定位与「看/刷解耦」三件事不受该演进影响。

**验证** —— 定向 `npx vitest run` **14 文件 / 160 例全绿**：`src/shared/antigravity.test.ts`（39，含槽位升序黄金表、`antigravitySessionInspectOptions`、胶囊按通道/冷却/30m 参考/24h 上限/受限隐藏、通道级回退 `≤30%` 挑重置点）、`src/shared/scrollReveal.test.ts`（2）、`src/renderer/src/components/Composer.addMenuAccount.test.tsx`（9，含「不改排序 + 容器 `scrollTop` 居中且 `scrollIntoView` 未被调用」）、`mobile/src/components/SelectSheet.test.tsx`（6，含 `open: false → true` 进入后仍定位、用户滑动不被抢回）、`mobile/src/pages/session/SessionComposerFooter.antigravitySwitch.test.tsx`（8，含运行中开抽屉看额度/刷新、单账号只读入口）、`Composer.layout`、`AntigravityAccountsCard`（13）、`UsageQuota.antigravity`（9）、`UsageStatsTab.antigravity`（16）、`AntigravityAccounts`（10）、`SessionComposerFooter.layout`（9）、`i18nEnglishPurity`（11）、`i18nParity`（17）、`packGate.smoke`（3）；`npm run typecheck` 四段 exit 0（含全链静态守卫），`npm run lint` 基线外零新增；契约 700 已登记绑定（`scripts/contract-verify.json`）。按契约 417 **未跑全量**。

**待用户实测** —— ① 运行中会话点 `+`：菜单行胶囊显示 `#N · XX%/YY%`，整行点击能开抽屉（不再被 Toast 挡回），顶部出现只读提示、其他账号禁切但**不再发虚**、当前账号与各行刷新按钮可用；② 账号超过 10 个且当前槽靠后时打开展开态：列表仍按 `1, 2, 3 …` 槽位顺序排列（槽位 7 不会被 `参考` 读数甩到末尾），视窗自动落在当前账号处，手动滑动后再等额度推送不会被抢回；③ 带未来 `resetsAt` 的窗口（含 `100%` 满额）右侧都出现「恢复 …」，无重置时间的行留占位格保对齐（阈值口径见 §21）；④ 单账号平台 `+` 菜单出「当前账号 / 默认账号」入口并能查看明细与刷新；⑤ 手机端需先重新构建部署 PWA 再看效果。

**行为口诀**：**「回合在跑也要能看余额 —— 只锁切号不锁查看；列表永远按槽位排队、当前账号靠一次性居中送进视窗；恢复时间跟着窗口走」**（倒计时阈值的后续收口见 §21）。

## 21. 2026-11-27 追加：账号额度呈现三收口（恢复时间全窗显示 · 只禁切不置灰 · 入口双窗直显）

**用户诉求**：①「这里也要加上额度恢复时间」（附手机 `+` →「切换账号」抽屉截图，`100%` / `66%` / `87%` 等健康窗口右侧一片空白）；②「当前帐号高亮就够了，其他的没必要变虚的吧」（附回合进行中抽屉截图，当前账号高亮、其余账号整行发虚）；③「反正地方够，你就把五小时和七天剩余的都显示出来吧」；中间还追问一次「列表里显示的剩余额度计算逻辑是？简单讲」。

**判据：功能设计遗漏收口（非纯代码 bug，三处口径不一致）** ——

1. **恢复时间被窗口级阈值单侧截断**：§20 为「降噪」把 `≤ 30%`（`ANTIGRAVITY_QUOTA_COUNTDOWN_MAX_PERCENT`）套在**每个窗口**上，但 §18 已把二级账号行改成逐窗口明细 —— 健康窗口的「什么时候回血」同样是选号决策依据（`100%` 也可能几分钟后被吃掉），共享真源早按窗口带 `resetsAt`，UI 却只对见黄窗口输出，与「列出 5 小时 / 7 天明细」自相矛盾。
2. **「不可切」被画成「不可用」**：回合进行中 / 切号在途时整行套 `opacity-40`（手机 `SelectSheet`）/ `opacity-45`（桌面子菜单），而这一轮刚落地的「看额度与切号解耦」（§20）只承诺「暂时不许切」；整行降透明度是「此槽失效」语义，等于把刚做出来的额度明细压成灰字，可读性与可切性混成同一个视觉信号。
3. **入口胶囊的信息密度假设过时**：§18/§20 按「一级入口太窄只给结论」压成单值瓶颈，实际 `+` 菜单宽度足够（手机 `w-[min(284px,calc(100vw-59px))]`、桌面浮层 340px），用户已明确要求「地方够就都显示」。

**改法**

- **共享视图模型（`src/shared/antigravity.ts`）** —— `antigravityQuotaSummaryChannels` 的逐窗口 `resetsText` 改为「有未来 `resetsAt` 即输出」，删除窗口级百分比门槛；`ANTIGRAVITY_QUOTA_COUNTDOWN_MAX_PERCENT = 30` 只保留给通道级回退 `pickLowQuotaResetsAt`（旧单值行 / 搜索摘要兜底，双 `0%` 仍优先 `weekly`）。
- **入口胶囊双窗（同文件 + 双端）** —— `AntigravityChannelBadge` 新增 `windows?: AntigravityChannelBadgeWindow[]`（该通道 `5h → weekly` 各自 `percent` / `tone`；429 冷却期仍只出单值 `0%`，不把冷却误读成「两个窗都归零」），`percent` 保持木桶 `min(5h, 7d)` 供旧调用点；新增 `antigravityChannelBadgeWindows(badge)` 归一化（无拆分时回落单值）。桌面 `AntigravityAddMenuRow` 与手机 `MobileAntigravitySessionSwitch` 触发行改 `#N · 84%/65%`，两段各自按 `ok / warn / err` 着色，桌面另挂 `Tip` 悬浮 `5小时 XX% · 7天 YY%`（中英同源 `usageQuota5h` / `usageQuota7d`）。
- **跨端表现件（`src/shared-ui/components/QuotaChannelSummaryView.tsx`）** —— 4 列网格（通道 | 窗口标签 | 右对齐百分比 | 恢复时间）每一窗口行都渲染 `resetsText`，无倒计时留占位列保对齐；手机搜索摘要 `MobileAntigravitySessionSwitch.formatOptionSublabel` 同源按窗口展开。
- **只禁切不置灰（双端）** —— 手机 `SelectSheet` 的 `SelectOption` 新增 `keepOpacityWhenDisabled?: boolean`（切号列表传 `opt.selectable`）：仅 `!keepOpacityWhenDisabled` 才追加 `opacity-40`，且禁用态不挂 `hover / active` 反馈；桌面子菜单改为 `disabled ? (opt.selectable ? '' : 'opacity-45 ') + 'cursor-not-allowed text-ink'`。结果：回合进行中 / 切号在途时可用槽保持满透明度、仅禁点击，当前账号仍以 `bg-accent/[0.06]` + ✓「当前使用」高亮；只有「槽位本身不可用」（需 Pro / 缺通道 / 受限 / 未登录 / 未验证）才降透明度。

**验证** —— 定向 `npx vitest run src/shared/antigravity.test.ts src/renderer/src/components/Composer.addMenuAccount.test.tsx mobile/src/pages/session/SessionComposerFooter.antigravitySwitch.test.tsx mobile/src/components/SelectSheet.test.tsx test/i18nParity.test.ts test/i18nEnglishPurity.test.ts` **6 文件 / 93 例全绿**（锚点：`66%` 高额度窗口同样输出 `resetsText` 而通道级回退仍按 `≤30%` 挑重置点、胶囊 `100%/25%` 与 `66%/25%` 分段着色且不出现 `5小时` 文案、二级行同时含 `5小时` 与 `7天` 且不含拼接串、`keepOpacityWhenDisabled` 保 `disabled` 去 `opacity-40`、桌面 `busy` 下 `#3` 无 `opacity-45` 而免费槽 `#4` 保留）；`npm run typecheck` 四段 exit 0（含 `hooks-guard` / `check-reuse` / `ui-guard` / `contract-verify` 全链静态守卫），改动文件 `oxlint` 0 警告 0 错误；契约 700 已按本演变改写（绑定不变）。按契约 417 **未跑全量**。

**待用户实测** —— ① 手机 `+` →「切换账号」抽屉：所有带上游重置时间的 `5小时` / `7天` 行（含 `100%`、`87%`、`66%`）右侧都出现 `恢复 XhYm`，列不错位；② 同一抽屉在回合进行中：当前账号高亮，其余可用账号保持正常对比度（不发虚）但点击仍不可切，右侧单槽刷新可用，真正不兼容的槽仍发虚；③ 桌面 `+` 菜单：「切换账号」右侧胶囊显示 `#N · XX%/YY%`，悬停见 `5小时 XX% · 7天 YY%`，展开后逐窗口明细同样带恢复时间。

**行为口诀**：**「恢复时间每个窗口都报 —— 见黄才报是猜的；不能切不等于不能用（只看不动就别发灰）；入口够宽就把 5h/7d 一起摆出来」**。

## 22. 2026-12-01 追加：手动切号的模型权限改按「真实目录 + `/usage` 清单」裁决（`hydrogen` 降为基础模型 · 新增 `model-unsupported`）

**用户诉求**：附双端 `+` →「切换账号」截图问「这个对话的模型 hydrogen 在那几个账号有的啊，怎么提示需要 pro 会员」，随后确认「都处理好」。

### 22.1 判据：功能设计遗漏（非纯代码 bug）

手动切号与「该槽能否跑当前模型」的裁决自 §7 落地起只按「`/usage` 里有没有 `thirdParty`（Claude / GPT）桶」二分（`antigravityQuotaHasProChannels`），而 `antigravityModelRequiresPro` 又按模型名字面把 `hydrogen` 判为 Pro 模型。§19 给**后台自动调度**换成「官方 `tier` + 逐槽真实目录 + `/usage` 分组清单」三源驱动时，明确保留了双端切号菜单与手动切号的旧判定（当时口径是「只改后台调度」）—— 上游把 `hydrogen` 下放成全档位基础模型后，这条按名字的假判 + 按桶的二分在**手动路径**上就出现空档。

2026-12-01 上午上游进一步收窄一部分账号的计费面（本机日志同一秒打出 `usage model signature changed; invalidating cached catalog` 与 `account Pro channels disappeared; thirdParty channel unavailable`）：这些槽 `/usage` 的 `Gemini Models` 组明确列出 `Gemini 4 Hydrogen`、ACP `_meta.antigravity.tier` 仍是 `g1-pro-tier`，只有 `thirdParty` 桶整个消失。旧口径只看「没有 3P 桶 = 免费号」，于是它们被统一标成 `pro-missing`（「当前模型需要 Pro 会员」）并禁选 —— 而这些号其实能跑 Hydrogen，属「模型权限只按『有没有 3P 桶』规划、没把每槽真实模型目录与 `/usage` 分组清单当裁决依据」的功能设计遗漏。

### 22.2 共享裁决真源（`src/shared/antigravity.ts` / `src/main/providers/antigravity/antigravityQuota.ts`）

- **清单匹配上移**：`antigravityUsageModelsInclude` 由主进程移入共享层（`antigravityQuota.ts` re-export 保持既有导入不变），新增可选 `modelDisplayName` —— 词元集合可来自 slug 或展示名，于是 `gemini-pro-orchestrator` 能靠 `Orchestrator (Carbon)` 命中（slug 不含 `carbon`）。
- **Pro 判定改判**：`antigravityModelRequiresPro` 不再把 `hydrogen` / `flash` 当 Pro（上游已全档位开放），高阶 Gemini 补上 `neon` / `carbon`（`argon` / `orchestrator` / 任何 `thirdParty` 模型照旧判 Pro）。
- **五级裁决**：新增 `antigravityAccountModelBlockReason(input)`，返回 `undefined` / `'pro-missing'` / `'channel-missing'` / `'model-unsupported'`：
  1. 实时额度缺目标通道 → 缺 `thirdParty` 报 `pro-missing`、缺 `gemini` 报 `channel-missing`；
  2. 该槽已探到 ACP 目录时**以目录为准**：不含该模型再按「要不要 Pro」分岔（`proDenied()`：要 Pro 且已坐实无 Pro / `tier=free` → `pro-missing`，否则 `model-unsupported`），含该模型但本进程记过不可用 → `model-unsupported`；
  3. 无目录时先查 `unavailableModels` 与 `proDowngraded` 账本；
  4. 无目录且有 `/usage` 同通道模型清单 → 零硬编码词元匹配，命中即放行，未命中走 `proDenied()`；
  5. 二者皆无时，只有「要 Pro 且实时额度 / `tier` 已坐实无 Pro」才拦，基础模型一律放行。
- **调用面**：`buildSessionAccountOption` 改走该裁决并新增 `disabledReason: 'model-unsupported'`；`antigravitySessionSwitchOptions` / `antigravitySessionInspectOptions` 第 4 个参数支持 `{ now, modelDisplayName }`（继续传 `number` 仍兼容），并同步登记 `ANTIGRAVITY_DISABLED_REASON_I18N`。

### 22.3 主进程投影与同一口径（`accountPool.ts` / `accountFailover.ts` / `antigravityCatalog.ts`）

- **快照透传**：`AntigravityAccountView` 新增 `tier` / `catalogModels`（按 `antigravityModelKey` 归一去重）/ `usageModels` / `unavailableModels`。`snapshot()` 只为「未登出 / 未受限 / 未鉴权阻塞」的槽投影，且 `usageModels` 只在有实时 `quota` 时带出 —— 24h 参考读数照旧不参与任何门禁。
- **后端预检同源**：`isSlotModelUnavailable` 由「已知失败 ∪ 缓存额度缺通道」改为委托 `antigravityAccountModelBlockReason`，并经新增的 `findAntigravityCatalogDisplayName(cliPath, modelId)`（同一 CLI 下任意槽目录）补展示名 —— 手动切号的 RPC 预检与双端列表不再两套规则。
- **容灾对齐**：`AccountFailoverHost` 新增可选 `modelDisplayName` 端口，接入 `slotRankKey` / `fastSwitchCandidateReason` / `verifyFailoverSource` 三处清单比对；`verifyFailoverSource` 修掉 `proDowngraded` 抢先误判 —— 目录或 `/usage` 已确认支持、或模型本身不是高阶（`hydrogen` / `flash`）时不再记 `source-model-unavailable`（否则掉 Pro 的槽跑基础模型会被判「源槽模型不可用」并误报全池不支持）。

### 22.4 双端表现（`AntigravityAccountMenu.tsx` / `MobileAntigravitySessionSwitch.tsx` + i18n）

- 桌面子菜单从 `chatStore.antigravityModels` 取当前模型 `displayName`，手机从 `runtimeBySession[sessionId].models.labels` 取，一并传给 `antigravitySessionInspectOptions`。
- 新增 `antigravitySessionSwitchModelUnsupported`（`当前账号不支持该模型` / `Account does not support this model`），与既有 `antigravitySessionSwitchProMissing` / `antigravitySessionSwitchChannelMissing` 并列。
- 可见结果：仅含 Hydrogen 的账号在 Hydrogen 会话里正常可选并显示 Gemini `5h` / `7d` 额度；换成 `gemini-4-neon` / `claude-opus-5-5` 时它们重新禁选并报「需要 Pro 会员」；有 `thirdParty` 桶但清单不含该模型的 Trial Pro 号报「当前账号不支持该模型」。

### 22.5 边界与非目标

- 不改自动选号的能力面排序（§19 的 `rankKey` 与 Free 垫底闸门原样），只让 `modelDisplayName` 参与既有清单比对。
- 不新增任何模型名白 / 黑名单，也不新增探测进程：`tier` / 目录 / `/usage` 清单全部搭既有班车；展示名只在已缓存目录里查。
- 24h 参考读数、单账号平台只读入口、排序（恒按槽位升序）、「看/刷与切号解耦」等既有口径全部不变。

### 22.6 验证

- 定向 `npx vitest run` **18 文件 / 360 例全绿**（12 文件 297 例 + 6 文件 63 例）：`src/shared/antigravity.test.ts`、`src/main/providers/antigravity/{antigravityQuota,accountPool,accountCapabilityRank}.test.ts`、`src/main/engine/antigravity/{antigravityCatalog,antigravityRecovery}.test.ts`、`src/main/engine/SessionManager.antigravity.test.ts`、`src/main/race/RaceManager.antigravityFailover.test.ts`、`test/xagentAntigravityFailover.test.ts`、`src/renderer/src/components/{Composer.addMenuAccount.test.tsx,UsageQuota.antigravity.test.tsx,AntigravityAccountsCard.test.tsx}`、`mobile/src/pages/session/SessionComposerFooter.antigravitySwitch.test.tsx`、`mobile/src/components/{UsageStatsTab.antigravity.test.tsx,settings/AntigravityAccounts.test.tsx}`、`src/main/remote/rpcHandler.antigravitySwitch.test.ts`、`test/{i18nParity,i18nEnglishPurity}.test.ts`。
- 新增锚点：`hydrogen` 判非 Pro 而 `neon` / `carbon` 判 Pro、仅含 Hydrogen 的槽在 Hydrogen 会话放行 / 在 Neon 与 Claude 会话按 `pro-missing`、有 3P 桶但缺该模型的槽报 `model-unsupported`、`Orchestrator (Carbon)` 经展示名匹配放行、快照透传四个新字段、掉 Pro 槽跑基础模型不再被判 `source-model-unavailable`、双端列表与后端预检同结论。
- `npm run typecheck` 四段（node / web + 全链静态门禁 / mobile / tests）exit 0；改动文件 `oxlint` 0 warning / 0 error；`verify:artifacts` / `scope:check` 通过。同批 `test/conformance/capability.anchors.test.ts > omp.steer` 红项属并行会话在途（`omp` 适配器不在本对话改动面）。按契约 417 **未跑全量**。

### 22.7 待用户实测

1. **Hydrogen 会话**：`+` →「切换账号」里原先提示「当前模型需要 Pro 会员」的那几个账号不再被禁，正常显示 Gemini `5小时` / `7天` 额度，点选后可切入并继续对话。
2. **高阶模型对照**：把模型换成 `gemini-4-neon` 或 `claude-opus-5-5` 再开同一列表 —— 只有 Hydrogen（无 3P 桶）的号报「需要 Pro 会员」，有 Claude 桶但清单不含该模型的号报「当前账号不支持该模型」。
3. **自动切号**：掉 Pro 的槽跑 `hydrogen` 跑到额度耗尽触发自动切号时，不再误报「所有 Antigravity 账号均不支持该模型」。

### 22.8 行为口诀

**「先看这个号真实能跑什么（ACP 目录 + `/usage` 清单），再问要不要 Pro —— 氢和 flash 已全档位开放，别按名字猜；『要 Pro』和『这个号没这个模型』是两句话」**。
