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

- **桌面**（`Composer.tsx` / `ComposerBars.tsx` / `composer/AntigravityAccountMenu.tsx`）：`+` 菜单新增「切换账号」行（仅多账号平台显示，右侧显示当前账号号），点击进入账号子菜单 —— 当前槽打勾并锁定、Pro/免费徽标、各通道最低额度摘要、刷新额度按钮、忙碌横幅；每行点击调 `window.cyberslots.sessionSwitchAntigravityAccount(sessionId, slot)`，成功后清空本会话可用模型、按新槽 `loadAntigravityCatalog(false, slot)`、Toast 提示并关闭菜单。单账号平台整行不渲染。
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
