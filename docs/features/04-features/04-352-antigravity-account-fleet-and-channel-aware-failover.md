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

## 7. 2026-11-16 追加：单对话手动切号 · 掉级模型自动换号 · 失效槽位自动迁移

> 2026-11-16 落地。把账号舰队从「全局默认账号 + 自动额度切号」补齐到**单条对话可手动换号**（桌面 + 手机 + 加号菜单），并让「Pro 掉级导致模型不可用」「绑定槽被移除 / 退出登录」不再把对话卡在不可用账号上：切号只改本对话绑定、不动全局 `activeSlot`；模型掉级走独立判据在**首包发出前**完成换号交接。

### 7.1 判据：功能设计遗漏（三处）

1. **单对话切号入口从未规划** —— 账号池只有全局 `activeSlot` 与设置页账号卡，`SessionMeta.antigravityAccountSlot` 只能由自动切号 / 交接写入；用户想把某一条对话挪到另一个账号，只能改全局默认（波及其它对话）。手机端 `SessionSummary` / `SafeSessionMeta` 也不投影槽位，跨端无从展示当前账号。
2. **自动切号只认额度耗尽** —— `findFailover` 的取证前提是「源槽 `/usage` 坐实该通道耗尽」；agy 因 Pro 掉级把模型踢出可用列表时返回 `NOT_FOUND` / `model not among available` / `thinking level not offered`，此前被归入通用 `upstream` 终止错误，账号维度已不可用却仍按「同账号可重试」处理，重试必然复现。
3. **失效槽位没有兜底** —— 槽位移除 / 退出登录只改账号池状态，存量会话仍绑定旧槽；冷启动 `resolveAntigravitySessionAccount` 直接取该槽并重建 `accounts/slot-<N>` 目录（已删槽被复活），或长期卡在 `auth-required`；fork / 切引擎还会把失效槽原样继承给新会话。

### 7.2 切号候选项单一真源（`src/shared/antigravity.ts`）

- **Pro 判定与模型 key 归一化**：`antigravityModelRequiresPro(modelId)` 按通道（`argon` / `thirdParty`）或型号（`hydrogen` / `orchestrator`）判定；`antigravityModelKey` 忽略 vendor 前缀与外挂思考档后缀（`-low/-medium/-high/-xhigh`），但保留 `gpt-oss-120b-medium` 这类**基名自带档位**的型号，供账号池「不可用模型登记」与会话切号共用同一口径。
- **通道权限判定**：`antigravityQuotaHasProChannels` / `antigravityQuotaLacksProChannels`（已有额度桶但完全没有 Pro 通道 = 已坐实免费号）、`antigravityQuotaLacksModelAccess(quota, modelId)`（缺该模型所属具体通道或 Pro 通道）；额度未拉取 / 桶为空一律视为「未知」，不当成无权。
- **候选代价**：`antigravityQuotaCandidatePenalty` —— Pro 模型对没有 Pro 通道的账号 +10、未知 +5，同档再按 `antigravityQuotaExtraHigherChannels` 排；普通模型沿用「优先消耗纯 Gemini 号」。自动切号与手动菜单共用该排序口径。
- **菜单选项派生**：`antigravitySessionSwitchOptions(pool, currentSlot, modelId)` 只对多账号平台返回非空；每组排序为「可选（Pro → 未知 → 免费）→ 当前槽 → 不可用槽」，同组按槽位升序；`disabledReason` 优先级 `current` → `unverified` → `restricted` → `auth-required`（含槽 2+ 未配置凭据）→ `pro-missing`（当前模型要 Pro 且该槽已坐实免费）→ `channel-missing`（缺目标模型具体通道）。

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
2. **缺 Pro 禁选**：用一个已坐实免费版的账号 + `hydrogen` / `claude` 等 Pro 模型打开菜单 → 该账号显示「当前模型需要 Pro 会员」且不可选；仅缺具体通道时显示「当前账号缺少该模型通道权限」。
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
- **次行额度**：仅对可用账号渲染，按通道出芯片 —— 通道色点（`thirdParty` 琥珀 / `gemini` 蓝 / `argon` 紫）+ 共享短名 `q.label` + 百分比；百分比走共享真源 `antigravityQuotaTone` 三档着色（`>30%` 绿 / `11–30%` 黄 / `≤10%` 红），容器 `flex-wrap` + `tabular-nums`，折行而非省略；数值取该通道各窗口最小值 `min(5h, 7d)`，与后端「任一窗口归零即通道耗尽」的木桶判定同口径（契约 566）。
- **优先级**：`disabledReason`（需要 Pro 会员 / 缺通道 / 受限 / 未登录 / 未验证）优先占次行文案位，额度行让位；`quotaSummary` 为空（尚未拉到 `/usage`）时次行不渲染，不展示残留缓存。
- **徽标**：桌面行不再渲染 Pro/免费徽标（`antigravitySessionSwitchTierPro/Free` 仅手机端继续使用）。

### 9.3 边界

- 本次仅收口**桌面端切号子菜单**；设置页账号卡仍展示完整邮箱与 profile 标注（宽度充裕，无需省略域名），手机端 `MobileAntigravitySessionSwitch` 仍保持「徽标 + 通道额度」单行副标题（`SelectSheet` 窄行内滚动展示），双端形态差异属有意保留。
- 不改任何额度查询与账号池逻辑，纯渲染层排版。

### 9.4 验证

- 定向单测：`npx vitest run src/renderer/src/components/Composer.addMenuAccount.test.tsx` —— **4 例全绿**；覆盖锚点：`账号 3` 行含去后缀账号 ID `pro.member`、不含 `@gmail.com`、含 `Claude`/`90%` 与 `Gemini`/`100%`、行内无独立 `Pro` 词；`账号 1` 的非 gmail 邮箱 `current-free@example.com` 原样保留。
- `npx oxlint` 改动文件 0 warning / 0 error；`npm run typecheck`（node / web / mobile / tests 四段 + 全链静态门禁）exit 0；按契约 417 **未跑全量**。

### 9.5 待用户实测

1. 桌面端打开一个 Antigravity 对话 → 输入框 `+` →「切换账号」：浮层宽度足以横排三通道芯片，账号 ID 紧跟「账号 N」且不带 `@gmail.com`，Pro/免费徽标已消失。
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
- **Ultra 合并池行为不变** —— 合并计费账号（`argonInGemini`）仍由 `antigravityEffectiveQuotaChannel` 把 `'argon'` 折叠回 `'gemini'`，即「有独立 Argon 周桶的号按 Argon 算、并入 Gemini 主池的号按主池算」的口径不变。
- **回归锚点** —— `src/shared/antigravity.test.ts`（`Orchestrator (Argon)` / `-g1-pro` / 带网关前缀与思考档后缀均判 `argon`、`neon` 判 `gemini`；切号候选项对「仅 thirdParty」「仅 argon」两类号的 `channel-missing` 判定）、`src/main/providers/antigravity/antigravityQuota.test.ts`（`antigravityChannelForModel` 表驱动用例）。

### 12.3 关键文件与验证

- **关键文件**：`src/shared/antigravity.ts`、`src/shared/antigravity.test.ts`、`src/main/providers/antigravity/antigravityQuota.test.ts`；费率侧同源映射见 [04-16](04-16-usage-stats.md)，升级取证见 [04-342](04-342-antigravity-acp-boundary.md) §22。
- **验证** —— 定向 `npx vitest run src/shared/antigravity.test.ts src/shared/antigravityWarmup.test.ts src/main/providers/antigravity/antigravityQuota.test.ts src/main/providers/antigravity/accountPool.test.ts src/main/race/RaceManager.antigravityFailover.test.ts` 全绿；`npm run typecheck` 四段 + 全链静态门禁 exit 0；按契约 417 **未跑全量**。
- **待用户实测**：Argon 周桶已耗尽而 Gemini 有余量的 Pro 号，选 `Orchestrator (Argon)` 时应被切号候选正确排除（或按 Argon 桶判不可用），且该号 `gemini` 通道不被误冷却；反向场景（仅 Argon 有量）应仍可用。
- **行为口诀**：**「换名先问计费落在哪个桶，别按字面猜」**。
