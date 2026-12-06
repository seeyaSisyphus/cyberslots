# 4.23 Antigravity 账号池与设置区块 —— 2026-11-09 随引擎重新接入恢复

> **当前状态：已恢复（2026-11-09）**。当前实现为 4 槽账号池（账号 1 默认配置；账号 2–4 仅在具备独立文件凭据隔离的宿主启用，见 2026-11-13 小节）、官方 OAuth 登录、三通道五窗口 `/usage` 额度、双端账号卡与串行自动切号。详见 [04-342-antigravity-acp-boundary.md](04-342-antigravity-acp-boundary.md)。
>
> **2026-11-15 追加（账号舰队：4 固定槽位 → 动态无限槽位）**：槽位不再固定为 4 个 —— 双端账号卡可按需「添加槽位 / 移除槽位」，槽位集合落盘并随 `accounts/slot-<N>` 目录自动发现；自动切号同时新增**按模型通道权限跳号**（纯 Gemini 账号不再承接 Claude / Argon 模型）与**短期缓存 + 并发刷新**提速。详见 [04-352-antigravity-account-fleet-and-channel-aware-failover.md](04-352-antigravity-account-fleet-and-channel-aware-failover.md) 与文末「2026-11-15」小节。
>
> **2026-11-13 追加（平台能力真源与非隔离平台单账号收敛）**：账号快照新增 `multiAccountSupported`（由主进程 `credentialIsolated(2)` 判定），双端一律经 `antigravityVisibleAccounts` 取可见账号；Windows/macOS 等共享 OS 凭据的平台收敛为「默认账号」单卡并隐藏自动切号开关，Linux 保持 4 槽。详见文末「2026-11-13」小节。
>
> **2026-11-12 追加（登录态失效的后台探测纪律）**：实测 `agy` 未登录时 `-p /usage` 会**自己拉起系统浏览器**打开 Google OAuth 并等 60s。为不让「后台额度探测」退化成周期性弹窗：① headless 一旦在 stderr 看到 `authentication required` 就立刻杀进程（`antigravityHeadless.ts`）；② 账号池把 `auth-required` 记成**粘性状态**（`accounts.json.authRequiredAt`），非 `force` 查询不再 spawn，解除条件只有「应用内登录成功 / 隔离槽 token mtime 变新 / 用户点刷新」；③ `queryAll(false)` 加 60s 自动刷新地板，端上「refreshing 期间轮询」不会再无限续命。决策记录见 `.agents/notes/implemented/bug-fix/2026-11-12-antigravity-login-popup-storm.md`。
>
> 下文为 2026-11-03 退役时的历史记录，仅作沿革参考。

## 原功能

从 cockpit 账号库或导出文件导入账号凭据副本到 `userData/agy-accounts.json`，设置页与切号弹窗按导入池列账号、手动切换 keyring、查询 Claude 组 5 小时/7 天额度，并支持额度不足自动切号（§4.25）。

## 删除面

- `src/main/engine/antigravity/agyAccounts.ts`、`src/shared/agyPolicy.ts`、`AntigravityAccountDialog`。
- 主进程 `agyAccountsList` / `agyImportCandidates` / `agyAccountsImport` / `agyAccountsImportFile` / `agyAccountRemove` / `agyAccountSwitch` / `agyQuota` / `agyActiveQuota` / `antigravityCatalogGet` IPC，preload 暴露与 chatStore 自动切号状态机。
- 设置页「Antigravity 账号」卡、Composer 切号入口、移动端设置入口、`agy*` i18n 键与测试。

## 有意保留

旧 `userData/agy-accounts.json` 与 `~/.antigravity_cockpit` **不自动删除**（避免误删用户凭据，需手动清理）；`google-antigravity` 作为 omp provider 的数据面字符串与 OMP 配额通道不受影响。用户确认没有 agy 对话，本功能不提供任何恢复或迁移路径。

## 2026-11-13：平台能力真源与非隔离平台单账号收敛

**判据**：属**功能设计遗漏补齐**。账号池只按「4 个固定槽位」规划界面，未把「宿主是否具备独立文件凭据隔离」做成能力真源 —— Windows/macOS 的槽 2–4 共享 OS 凭据、被主进程固定标成 `unverified`（登录 / 选号 / 切号全被拒），双端账号卡却仍无条件渲染四槽与灰掉的登录按钮，还挂着一条永远切不动的「额度耗尽自动切号」开关；手机端是远程客户端，看不到宿主 `process.platform`，更无从自行判断。

**实现**：

- **快照能力位**：`AntigravityAccountPoolSnapshot.multiAccountSupported` 由 `credentialIsolated(2)` 判定（Linux 或显式声明隔离能力为 true，默认槽恒可用），随 `accountPool.snapshot()` / `queryAll()` 下发。
- **共享判定（`src/shared/antigravity.ts`）**：新增 `antigravityMultiAccountSupported`（快照未到时返回 false；旧远端缺字段时按「存在任一非槽 1 且非 `unverified` 的账号」向后兼容）、`antigravityVisibleAccounts`（非隔离平台只留槽 1）、`antigravityAccountRowActions`（单账号不显示选号与退出；槽 1 仅在 `auth-required` / `restricted` / `error` 保留登录，冷启动 `unknown` 不闪登录按钮）；`antigravityAccountPoolToOmpQuota` 只遍历可见账号。
- **主进程防误熔断（`accountPool.ts` / `antigravitySessionRecovery.ts` / `antigravityRecovery.ts`）**：`findFailover` 在 `restricted` 判定前跳过非隔离槽位（残留 `restrictedAt` 不再误报受限）；`autoSwitchEnabled` 追加 `multiAccountSupported === true`；单账号平台 403 只播报「默认账号受限」，不再点名槽位号或说「自动切号链已熔断」。
- **双端设置页（`AntigravityAccountsCard.tsx` / `SettingsAntigravity.tsx` / 手机 `AntigravityAccounts.tsx` / `SettingsPage.tsx`）**：快照未到或 `multiAccountSupported=false` 时只渲染一张「当前账号 / 默认账号」卡，标题与提示切到 `antigravitySingleAccountTitle` / `antigravitySingleAccountHint`，隐藏槽 2–4、选号、「退出登录」与自动切号开关（历史配置为 true 也不显示）；两端用 `onPoolChange` 把账号池上抛给父级做开关门控；手机端把开关移出受 `engine.settingsCatalog` 门控的区块（目录 RPC 失败不误隐藏），并补 `refreshing` 1.5s 轮询与卸载清零。
- **用量页与文案（`UsageView.tsx` / 手机 `UsageStatsTab.tsx` / 双端 i18n）**：单账号平台无邮箱回退改「默认账号」，账号级错误告警只取可见账号；新增 `antigravitySingleAccountTitle` / `antigravitySingleAccountHint` / `antigravityDefaultAccount` / `antigravityAccountRestrictedSingle` 四个双端键。

**测试与验证**：`src/shared/antigravity.test.ts`（能力推断 / 可见账号 / 行动作黄金表）、`src/main/engine/antigravity/accountPool.test.ts`（快照能力位、残留 `restrictedAt` 不误熔断）、`antigravityRecovery.test.ts`（单账号受限文案）、`AntigravityAccountsCard.test.tsx` 与 `mobile/src/components/settings/AntigravityAccounts.test.tsx`（单账号收敛、历史开关隐藏）、`SettingsPage.parity.test.tsx`（开关与 catalog 解耦）、`UsageView.chart.test.tsx` / `UsageStatsTab.antigravity.test.tsx`（默认账号标签与错误过滤）；本轮定向 12 文件 / 126 例全绿，`npm run typecheck` 四配置通过，按契约 417 **未跑全量**。

**待用户实测**：Windows 桌面端与手机端「设置 → 引擎 → Antigravity」只剩「当前账号 / 默认账号」一张卡，无槽 2–4、选号、退出与自动切号开关，未登录 / 受限仍可点「登录」；Linux 仍为 4 槽与开关。

## 2026-11-15：账号舰队（4 固定槽位 → 动态无限槽位）

**判据**：属**功能设计遗漏补齐**。槽位隔离机制（槽 2 起按 `accounts/slot-<N>/home` 分配独立 `HOME` / `GEMINI_HOME` / `XDG_CONFIG_HOME`）本就没有数量上限，但槽位集合被写死为 `ANTIGRAVITY_ACCOUNT_SLOTS = [1, 2, 3, 4]` 且**没有任何增删入口** —— 用户账号多于 4 个时，多出来的账号根本无法进入切号候选池。

**实现（详见 [04-352-antigravity-account-fleet-and-channel-aware-failover.md](04-352-antigravity-account-fleet-and-channel-aware-failover.md)）**：

- **共享层**：`AntigravityAccountSlotId` 放开为 `number`（`ANTIGRAVITY_DEFAULT_SLOTS` 仅作初始值、`ANTIGRAVITY_MAX_SLOT_ID = 9999` 作上限），`isAntigravityAccountSlot` 改为「正整数且 ≤ 上限」；`antigravityAccountRowActionState` 新增 `showRemove`。
- **主进程**：`managedSlots` 动态槽位集合 + `addSlot()` / `removeSlot(slot)` + `discoverDiskSlots()`（扫描 `accounts/slot-<N>` 目录自动并入）；与默认集合一致时不落 `slots` 字段，保持旧 `accounts.json` 兼容。
- **双端 UI**：账号卡标题栏新增「添加槽位」；未登录槽直接给删除图标，已登录槽收进「账号更多操作」浮层并原地二次确认移除；桌面端槽位 >6 时账号组启用滚动容器。非隔离平台（Windows / macOS）仍收敛为单账号，不展示增删入口。

**验证**：定向 14 文件 / 187 例全绿（见 4.352 第 5 节）；`npm run typecheck` 各配置通过；按契约 417 **未跑全量**。**待用户实测**：见 4.352 第 6 节。

## 2026-11-15：账号池额度摘要与「当前使用 / 切换 / ⋯」交互收口

**判据**：属**功能设计遗漏补齐**（选号决策信息缺口 + 状态与动作混排）。① 账号池设置页按「只管选号 / 登录 / 状态」规划，**刻意不展示额度**（旧单测甚至断言设置卡不得出现通道名与百分比），于是「该切到哪个号」只能在设置页与用量页之间来回切 —— 实测某账号 Claude 7 天已 `0%`、Gemini 5 小时已 `0%`，设置页却仍亮绿点写「已登录，额度查询成功」；② 「用于新会话」与「新会话当前使用」两条同族文案同列排布，**状态与动作在视觉上无法区分**；③ 低频高危的「退出登录」常驻成一排红色按钮，既抢视觉重心又挤占横向空间。

**实现**：

- **① 共享额度摘要真源（`src/shared/antigravity.ts`）** —— 新增 `antigravityAccountQuotaSummary(account)`：通道序固定 `thirdParty → gemini`（2026-11-25 起 Argon 并入 Gemini，见文末同名小节），通道内窗口序固定 `5h → weekly`，同窗口去重，`configured === false` 或无有效额度数据时返回空数组（不展示残留缓存）；每个窗口百分比带 `tone` 色阶，由 `antigravityQuotaTone(percent)` 统一判定（`>30%` → `ok` 绿 / `11–30%` → `warn` 琥珀 / `≤10%` → `err` 红）；通道同时给出短名与完整名（2026-11-25 起只有 `Claude` / `Gemini`：Argon 已并入 Gemini 主池，见文末「账号额度摘要收敛为双通道」）。同一色阶与短/全名口径也服务用量页的 `omp*` 派生 helper，双端双处共用一份阈值。
- **② 双端账号卡展示紧凑通道 `5h/7d` 摘要（`src/renderer/src/components/AntigravityAccountsCard.tsx` / `mobile/src/components/settings/AntigravityAccounts.tsx`）** —— 状态行下方新增一行无进度条、无边框胶囊的通道摘要（通道色点 + 短名 + `100%/48%` 斜杠串，按色阶着色）；桌面端另提供通道完整名与 5 小时 / 7 天明细的悬浮提示。用户在设置页即可判断各号余量，重置倒计时仍引导至「用量」页。
- **③ 状态与动作拆开（双端账号卡）** —— 当前生效槽改为**无边框纯状态标识 `✓ 当前使用`**（不再是可点击按钮）；其余已登录槽保留纯动词按钮 **`切换`**；未登录 / 失效槽保留 `登录`。
- **④ 低频高危动作收进 `⋯` 更多菜单（双端账号卡）** —— `退出登录` 收进行末 `⋯`：桌面端复用 `PopoverSurface` + `useMenuAnimation` + `useEscClose`（Esc 仅关菜单，不误关设置弹窗），手机端为 Portal 浮层 + `useEnterLeave` + `useBackIntercept`（返回键收起）+ 滚动 / 缩放自动收起；点击后仍在行内**原地**展开二次确认框，防误删凭据。
- **⑤ 文案精简（双端 i18n）** —— `已登录，额度查询成功` → `已登录`；`新会话当前使用` → `当前使用`；`用于新会话` → `切换`；新增 `antigravityAccountActions`（`账号更多操作`）；提示语「三通道详细额度见「用量」页」→「重置倒计时见「用量」页」（额度已在本页展示，倒计时仍在用量页）。
- **关键文件**：`src/shared/antigravity.ts`、`src/shared/antigravity.test.ts`、`src/renderer/src/components/AntigravityAccountsCard.tsx`、`mobile/src/components/settings/AntigravityAccounts.tsx`、`mobile/src/i18n/{types,zh,en}.ts`、`src/renderer/src/i18n/domains/antigravity.ts`。
- **测试与验证** —— 定向 `npx vitest run src/shared/antigravity.test.ts mobile/src/components/settings/AntigravityAccounts.test.tsx src/renderer/src/components/AntigravityAccountsCard.test.tsx test/i18nParity.test.ts` **4 文件 / 34 例全绿**（新增锚点：摘要的通道序 / 窗口序 / 去重 / 色阶阈值与空数组兜底、`✓ 当前使用` 为非按钮文本、`切换` 按钮触发 `antigravity.accountSelect`、`⋯` 菜单默认不渲染「退出登录」且展开后可见、展开后点击触发原地二次确认、Esc 关闭菜单、单账号平台不出现 `⋯` 与 `切换`）；`tsc --noEmit -p tsconfig.web.json` 与 `-p mobile/tsconfig.json` 双配置零错误；`hooks-guard` / `ui-guard` / `check-reuse` / `airspace-guard` / `agents-md check` / `contract-verify` 全通过。按契约 417 **未跑全量**。
- **待用户实测**：设置 → 引擎 → Antigravity 账号池，每个已登录账号应直接列出各通道（2026-11-25 起为 `Claude` / `Gemini` 两行）`5h/7d` 百分比（余量低的显红 / 显琥珀）；当前账号显示无框 `✓ 当前使用`、其余显示 `切换` 按钮；「退出登录」默认隐藏在 `⋯` 内，点开后在该行原地出现确认框，取消不生效、确认才退出。

## 2026-11-17：桌面端设置信息架构重整与登录交互收口

**判据**：属**功能优化 + 功能设计遗漏补齐**。用户连续两轮反馈桌面端「设置 → 引擎 → Antigravity」的层级与操作位置：基础配置、账号池、周限额预热、自动切号与模型目录全塞在同一个外框卡片里，边框套边框最多 4–5 层；「模型目录」只显示探针条数，对日常配置没有信息价值；登录地址用多行 `textarea`，复制按钮在下方；授权码输入与「取消 / 提交登录」按钮分行散排；退出登录的二次确认按钮落在左侧。判据：设置页此前按「先有控件、后加区块」堆叠，未把基础配置 / 账号池 / 预热建模为平级模块，属**信息架构优化**；登录面板只规划了「字段逐行堆叠」，未按「单行 URL + 右侧动作」「输入框 + 右侧动作」设计，属**交互设计遗漏**；Linux 登录弹系统浏览器错误窗属**实现缺陷**（登录环境只设了 `BROWSER=/bin/true`，而 `agy acp --login` 实际忽略 `$BROWSER`、直接调用 `xdg-open`）。

**实现**：

- **三模块平级（`src/renderer/src/components/SettingsAntigravity.tsx`）** —— `AntigravityConfigCard` 改为 `space-y-5`：基础配置卡 + `<AntigravityAccountsCard>` + `<AntigravityWarmupSection>` 三个独立块。基础卡仅保留引擎状态、说明、`CLI 路径`，以及底部用 `border-t border-line/60` 细线分隔的「额度耗尽自动切号（风险自担）」行（保留 `ⓘ` 说明与 `data-settings-row` 搜索属性），不再套内层边框。
- **移除「模型目录」区块** —— 设置页不再渲染「N 个模型（来自 ACP 只读探针）」与「刷新模型目录」按钮；目录仍在组件挂载时后台按需加载（`loadAntigravityCatalog(false)`），仅供预热桶模型选择与默认模型使用。
- **账号池独立（`src/renderer/src/components/AntigravityAccountsCard.tsx`）** —— 改为 `<section data-settings-section>`：标题 / 说明 /「添加槽位 / 刷新」在框外，内容只保留一层 `<SettingGroup>`；`>6` 槽位仍启用 `max-h-[420px] overflow-y-auto`。
- **登录面板单行化（同上，2026-11-26 起迁入弹窗，保留交互细节）** —— 授权 URL 从 `textarea` 改为 `input[readonly]`（`h-7 min-w-0 flex-1`），「复制登录 URL」按钮移至同一行右侧（`shrink-0 whitespace-nowrap`）；授权码输入框占满剩余宽度，右侧按「取消 → 提交登录」顺序排列；`finishing` 状态隐藏输入后仍保留右对齐的「取消」。**状态更新（2026-11-26）**：本节的行内登录面板已被弹窗 / 抽屉取代（见文末 2026-11-26 小节），单行 URL、复制按钮右置与 Copy/Check 反馈等交互细节随之迁入 `DialogFrame` / `Sheet` 层。
- **确认区右对齐（同上）** —— `logoutSlot` / `removeSlot` 的原地二次确认容器统一 `justify-end`，「取消」在左、「确认退出 / 确认移除」在右。
- **Linux 登录副作用拦截（`src/main/providers/antigravity/accountLogin.ts`）** —— 新增 `prepareLoginEnvironment`：仅在 `process.platform === 'linux'` 时为 `--login` 子进程在临时目录写入空操作 `xdg-open`（`#!/bin/sh` + `exit 0`，0755），并把该目录放到 `PATH` 首位；授权 URL 仍照常从 stdout/stderr 解析给 UI。`finish()`、spawn 同步异常与临时目录创建失败均走清理 / 回退，进程结束后删除临时目录。
- **关键文件**：`src/renderer/src/components/SettingsAntigravity.tsx`、`src/renderer/src/components/AntigravityAccountsCard.tsx`、`src/main/providers/antigravity/accountLogin.ts`。
- **测试与验证** —— 定向 `npx vitest run src/renderer/src/components/AntigravityAccountsCard.test.tsx src/renderer/src/components/AntigravityWarmupSection.test.tsx src/main/providers/antigravity/accountLogin.test.ts` **3 文件 / 23 例全绿**（锚点：只读单行 URL 与复制按钮同父级、授权码行 `input → 取消 → 提交登录` 的 DOM 顺序、退出确认 `justify-end`、无「模型目录 / 来自 ACP 只读探针」文本、两个 `data-settings-section` 且自动切号行不在其中、Linux 登录 PATH 首位为空操作 `xdg-open` 且结束后临时目录清理）；`tsc --noEmit -p tsconfig.node.json`、`-p tsconfig.web.json`、`npm run typecheck:tests` 通过；`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` 通过；本轮 7 个改动文件 `npx oxlint` 0 警告 0 错误。按契约 417 **未跑全量**。
- **待用户实测**：设置 → 引擎 → Antigravity：基础卡只含状态 / CLI 路径 / 自动切号细线行，无「模型目录」；账号池与预热各自独立成块且只有一层外框；点「登录」后 URL 为单行、复制按钮在右，授权码行按钮在右，Linux 不再弹「无法执行默认网络浏览器」系统窗；「⋯ → 退出登录」确认按钮右对齐。

## 2026-11-18：登录态失效误判（网络瞬态 vs 真拒收）与登录在途态投影收口

**判据**：用户报「有个槽位账号登录为何失效了？然后我点击登录，还没完成登录呢，那里状态就显示『已登录，额度查询中』」。核对主进程日志与该槽 CLI 日志后确认是两处独立问题：① **纯 bug** —— 后台 `/usage` 探测时该槽 token 距过期仅约 4 分钟，`agy` 刷新 OAuth token 遇 `net/http: TLS handshake timeout`（并触发 `keyringAuth: timed out after 10s`），静默鉴权失败后按上游逻辑回退交互式 OAuth，日志特征与真失效同样是 `authentication required`，headless 立刻杀进程归类 `auth-required`，账号池随即写入 `authRequiredAt` 粘性锁号并暂停后台探测 —— 与「粘性熔断只服务真失效」的既定设计不符（实现把网络瞬态当成了终态拒收）；② **功能设计遗漏** —— 交互式登录只规划了「登录面板里的 `starting` / `waiting-for-code` / `finishing`」，漏了账号行状态文案与行内动作的在途态：`startLogin` 把槽位 `status` 预置成 `unknown`，旧 token 文件仍在故 `configured` / `email` 照旧成立，渲染层 `default` 分支只凭 `account.email` 就落到「已登录，额度查询中…」；`antigravityAccountRowActions` 也只把 `auth-required` / `restricted` 算作 `needsLogin`，于是授权 URL 刚生成、授权码还没提交时就露出「切换」与 `⋯` 菜单。

**实现**：

- **① 瞬态网络故障识别（`src/main/providers/antigravity/accountCliLog.ts`）** —— 新增 `detectTransientAuthNetworkError(logDir, startedAtMs, filePrefix = 'cli-')`：只读**本次探测启动之后**（1s 文件时间戳容差）产生的最新 CLI 日志尾部，命中 `token refresh/validation failed due to network error: …`、`Post "https://oauth2.googleapis.com/token": …`（`TLS handshake timeout` / `deadline exceeded` / `connection refused` / `reset by peer` / `EOF` / `no such host` / `unreachable`）或 `keyringAuth: timed out after Ns` 之一，且全文**不含** `invalid_grant` / `invalid_client` / `unauthorized_client` / `token has been expired or revoked` 时才判为瞬态（真拒收优先，宁可锁号也不误放行）；命中片段去掉 OAuth 端点前导后经 `antigravityDiagnostic` 清洗回传，避免把端点地址写进用户可见文案。同文件把 `agy` 日志读邮箱抽成 `readProfileEmailFromLog` / `readSlotEmail`，账号池与恢复链路共用一份实现（原 `accountPool.ts` 内的内联实现删除）。
- **② 账号池不再把网络超时写成粘性失效（`src/main/providers/antigravity/accountPool.ts`）** —— `fetchUsage` 捕获到 `AntigravityUsageError('auth-required')` 且该槽仍有存盘凭据时先回读本次探测窗口的 CLI 日志；命中瞬态即改抛 `AntigravityUsageError('unavailable', '刷新登录态网络超时（凭据可能仍有效），请稍后刷新重试：<detail>')`，于是 `fetchAccount` 落 `status: 'error'` 并给出可读原因，**不写 `authRequiredAt`、不暂停后台探测**，网络恢复后下一轮或点「刷新」即可自愈。`accountStatus` 同源收口：`authBlocked` 成立但凭据在 `authRequiredAt` 之后已刷新（`credentialsRefreshedSinceAuthRequired`）时不再投影 `auth-required`。
- **③ 真实 CLI 预热同源分流（`src/main/engine/antigravity/antigravityWarmupExecutor.ts`）** —— ACP 预热遇 `-32000 Authentication required` 时用同一函数回读 `acp-server-*.log`；命中瞬态则把 `authRequired` 置否、`error` 改成同款网络超时文案，避免预热通路反手调 `noteAuthRequired` 再锁一次号（测试注入 `createProcess` 的路径不读真实日志）。
- **④ 登录在途不再预置 `unknown`（`accountPool.startLogin` / `cancelLogin`）** —— 起 `agy --login` 前按当前状态算 `preLoginStatus`（`ready` / `unknown` 收口为 `auth-required`），`onState` 沿用该值，只有 `onSuccess` 才切 `unknown` 并强制查询额度；`cancelLogin` 只摘 `login` 字段、不改写状态，取消后正确回落「未登录或登录已失效」。
- **⑤ 共享「登录在途」判据（`src/shared/antigravity.ts`）** —— 新增 `antigravityLoginInProgress(account)`（`status === 'ready'` 恒假；`login.status` ∈ `starting` / `waiting-for-code` / `finishing` 为真）；`antigravityAccountRowActions` 把它并入 `needsLogin`（隐藏「切换」、保留「登录」），`antigravitySessionSwitchOptions` 对在途槽返回 `auth-required` 禁用原因，双端切号弹层与顶栏选号同源拒选。
- **⑥ 双端账号行文案与状态点（`src/renderer/src/components/AntigravityAccountsCard.tsx` / `mobile/src/components/settings/AntigravityAccounts.tsx`）** —— 在途判据前置于 `switch` 分支：显示「等待完成登录…」（`starting` / `waiting-for-code`）或「正在完成登录…」（`finishing`），状态点转琥珀 `bg-warn`、错误红字让位；`default` 分支要求 `account.email && login?.status !== 'error'` 才显示「已登录，额度查询中…」，登录失败不再伪装成额度校验中。i18n 新增 `antigravityAccountLoggingIn` / `antigravityAccountLoggingInFinishing`（桌面 `i18n/domains/antigravity.ts` 与手机 `types` / `zh` / `en` 四处同源）。
- **关键文件**：`src/main/providers/antigravity/accountCliLog.ts`、`src/main/providers/antigravity/accountPool.ts`、`src/main/engine/antigravity/antigravityWarmupExecutor.ts`、`src/shared/antigravity.ts`、`src/renderer/src/components/AntigravityAccountsCard.tsx`、`mobile/src/components/settings/AntigravityAccounts.tsx`、双端 i18n 四文件。
- **测试与验证** —— 本对话改完当期定向 `npx vitest run` **7 文件 / 148 例全绿**（`accountCliLog.test.ts` 新增瞬态识别 4 例：TLS 超时命中 / 真拒收 `invalid_grant` 不命中 / 探测窗口外的旧日志不误命中 / 无网络特征返回 undefined；`accountPool.test.ts` 新增「TLS 握手超时回退 OAuth → 临时 error 而非粘性 `auth-required`」与登录在途状态用例；`antigravityWarmup.test.ts` 新增「预热 ACP `-32000` 命中瞬态不标记 `authRequired`」；`src/shared/antigravity.test.ts` 补 `antigravityLoginInProgress` 与行动作 / 切号选项黄金表；双端账号卡各补「等待完成登录…」「正在完成登录…」两例）。文档回合在终态复跑 `accountCliLog` / `accountPool` / `shared/antigravity` / 桌面卡 / 手机卡 **5 文件 / 130 例全绿**（`antigravityWarmup.test.ts` 当期正被并发会话改写，未纳入复跑）。`tsc --noEmit` 对 `tsconfig.node.json` / `web` / `mobile` / `tests` 分离核验，本对话改动文件零类型报错；`npx oxlint` 16 个改动文件 0 警告 0 错误；`hooks-guard` / `arch-budget-guard` / `check-deps` / `check-reuse` / `ui-guard` / `agents-md check` 通过。按契约 417 **未跑全量**。
- **待用户实测**：设置 → 引擎 → Antigravity 账号池点「登录」后，账号行应显示「等待完成登录…」且**不出现**「切换」与 `⋯`；提交授权码后显示「正在完成登录…」；只有 `agy` 真正报登录成功后才短暂显示「已登录，额度查询中…」并转「已登录」；中途取消回到「未登录或登录已失效」。若后台额度刷新恰好撞上 OAuth 刷新超时，账号行显示含「刷新登录态网络超时（凭据可能仍有效）」的临时错误，网络恢复后点「刷新」或等下一轮即自愈，无需重新登录。
- **行为口诀**：**「网络超时不是掉线，粘性锁号只认真拒收；登录没走完不叫登录，URL 与授权码都落地才亮已登录」**。

## 2026-11-25：账号额度摘要收敛为双通道（Claude · Gemini）

**判据与改法**：上游已把 Argon 额度并入 Gemini 主池（详见 [04-352](04-352-antigravity-account-fleet-and-channel-aware-failover.md) §17），共享真源 `antigravityAccountQuotaSummary` 的通道序固定为 `thirdParty → gemini`、短名 / 全名只剩 `Claude` / `Claude / GPT` 与 `Gemini`；双端账号卡（桌面 `AntigravityAccountsCard.tsx`、手机 `mobile/src/components/settings/AntigravityAccounts.tsx`）与桌面 `+` 切号菜单（`composer/AntigravityAccountMenu.tsx`）去掉紫色 Argon 指示点与 `Gemini Argon` / `Gemini + Argon` 分支。**不变面**：窗口序 `5h → weekly`、`antigravityQuotaTone` 三档色阶、`✓ 当前使用 / 切换 / 登录` 状态与动作拆分、`⋯` 更多菜单与原地二次确认。

**验证** —— `src/shared/antigravity.test.ts`（摘要黄金表：两通道顺序、窗口序、色阶、无数据返回空数组）、`src/renderer/src/components/AntigravityAccountsCard.test.tsx`、`mobile/src/components/settings/AntigravityAccounts.test.tsx`、`src/renderer/src/components/Composer.addMenuAccount.test.tsx` 全绿；`npm run typecheck` 四段通过；按契约 417 **未跑全量**。**待用户实测**：账号卡与切号菜单每账号只列 `Claude` 与 `Gemini` 两行百分比。

## 2026-11-26：账号登录弹窗化（桌面 `DialogFrame` / 手机 `Sheet`）与新增槽位自动定位

**判据：功能设计遗漏补齐（三处，非纯代码 bug）**。用户报「agy 设置里新增 slot 后点 sign in，弹出的登录内容在视窗外，不知道的人还以为点击没反应」。

- **① 多步授权表单被规划在列表行内向下展开** —— 账号卡位于设置页深处，槽位 > 6 个时账号组还有 `max-h-[420px] overflow-y-auto` 内层滚动，而新槽位恒追加在列表末尾：展开的登录面板必然长进裁剪区之外，行头位置纹丝不动，用户看不到任何变化。
- **② 行尾「登录」按钮的在途态没有独立真源** —— `agy --login` 吐出 URL 后起登录 RPC 即 resolve，`busy` 归零，按钮瞬间变回静态「登录」，只剩一行 `10.5px` 浅色小字在说明「等待完成登录」，看起来像点击没生效。
- **③ 「添加槽位」只改数据** —— 既不把新行滚进可视区也不提示，用户不知道新行加在哪。

**改法**：

- **共享阶段归约（`src/shared/antigravity.ts`）** —— `antigravityLoginModalState(account, { starting, rpcError, sawActiveLogin })` 把「账号 `login` 视图 + 起登录 RPC 在途 + 层内提交/启动错误 + 本端是否见过活跃登录」归约为 `preparing` / `code` / `finishing` / `error` / `completed` 五阶段与 `preparing` / `canEnterCode` / `hasActiveLogin` 三开关；`antigravityAddedSlot(prevPool, nextPool)` 按槽位集合差集给出新增槽位。双端只消费这两个函数，不各写一份判定（与本领域「口径只认共享真源」一致）。
- **桌面端（`src/renderer/src/components/AntigravityAccountsCard.tsx` + `DialogFrame`）** —— 新增 `DesktopAntigravityLoginDialog`：点击「登录」**首帧即开窗**（不再等 RPC 回来），`closeOnBackdrop={false}` 防从系统浏览器切回来点偏误关，`w-[460px] max-w-[calc(100vw-2rem)] rounded-modal`、右上角 `h-7 w-7` 正圆 `✕`（契约 234）、顶栏无硬线（契约 591）。内容按阶段就地更换而不是二次撑高：`preparing` → `BrandSpinner` +「正在启动 agy 并获取登录链接…」+「取消登录」；URL 到达 → 只读 URL 框 +「复制登录 URL」（复制成功按钮内 2s 勾号 + Toast）；可输入码 → `Enter` 可提交表单（主按钮 spinner 防重、旁挂「取消登录」）；`finishing` → 锁输入 +「正在等待 agy 完成登录…」；`error` → 红框留驻层内 + 「重新获取链接」就地重试 + 取消。**关窗语义分两档**：`✕` / `Esc` / 关闭只卸载界面（后台 `agy --login` 继续跑，最长 10 分钟），只有层内「取消登录」才调 `antigravityAccountLoginCancel` 并清草稿与错误；行尾按钮在 `antigravityLoginInProgress(account) || 起登录在途` 时换成 spinner +「继续登录」（i18n `antigravityLoginResume`），点击恢复该槽层与草稿。
- **新增槽位自动定位（双端）** —— `handleAddSlot` 用 `antigravityAddedSlot` 比对前后快照拿到新槽，`requestAnimationFrame` 后逐层滚入：桌面 `scrollElementIntoScrollableAncestors` 对每个 `overflow-y: auto|scroll` 祖先把行放到**中间舒适区**（留 `min(28, 容器高/4)` 呼吸量，并按已发生位移逐层抵扣，避免贴底或被下一行盖住），手机 `scrollMobileRowIntoView` 只滚最近一个可滚祖先（跳过 `overflow: hidden` 的页面壳）；随后挂 `search-flash` 高亮 2s（行加 `data-antigravity-slot` 锚点）。登录成功后同样把该槽滚回视野。桌面账号组补 `overscroll-contain scroll-quiet`（契约 357）。
- **手机端（`mobile/src/components/settings/AntigravityAccounts.tsx` + `Sheet`）** —— `MobileAntigravityLoginSheet` 用 `Sheet dock portal dismissable={false}` + `useBackIntercept(open, onClose, { modal: 'antigravity-login-sheet' })`，内容区 `max-h-[64vh] overflow-y-auto scroll-quiet`，返回键逐级回退（契约 59），软键盘顶起时不遮提交钮；阶段与文案与桌面同源。
- **i18n 双端同源新增六键** —— `antigravityLoginDialogTitle`（登录 · {account}）/ `antigravityLoginPreparing` / `antigravityLoginResume` / `antigravityLoginCancelAction` / `antigravityLoginRetry` / `antigravityLoginDialogBgHint`：桌面 `src/renderer/src/i18n/domains/antigravity.ts`，手机 `types` / `zh` / `en`。

**验证** —— 定向 `npx vitest run src/shared/antigravity.test.ts src/renderer/src/components/AntigravityAccountsCard.test.tsx mobile/src/components/settings/AntigravityAccounts.test.tsx` **3 文件 58 例全绿**（锚点：五阶段归约黄金表、首帧即出准备态、层内报错留驻且点遮罩不误关、关窗挂起不中断后台登录、「继续登录」行尾态、多槽草稿互不串号、新增槽位滚入与 `search-flash` 类名）；关联回归 `SettingsView.*` 9 文件 39 例、`UsageQuota.antigravity` 8 例、`Composer.addMenuAccount` 7 例、`AntigravityWarmupSection` 3 例、手机 `AntigravityWarmup` 4 例、`i18nParity` 17 例、`i18nEnglishPurity` 11 例全绿；`npm run typecheck` 四段 exit 0（含 `hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `agents-md check` / `contract-verify` 全链静态守卫），改动文件 `oxlint` 0 警告 0 错误。按契约 417 **未跑全量**。手机 `SettingsPage.parity.test.tsx` 第 7 条（切引擎回切时旧账号池快照仍被缓存保留 ⇒ 自动切号开关仍可见）在改动前即失败（账号池缓存跨卸载保留的既有行为），与本改动无导入交集，未在本对话范围内修。

**待用户实测** —— ① 桌面「设置 → 引擎 → Antigravity」连续「添加槽位」使列表出现内层滚动条后点新槽「登录」：应立即在视口中央弹窗并显示准备态，同时列表自动滚到新槽并高亮 2s；② 按 `Esc` / `✕` 关窗后行尾变「继续登录」，重开草稿与 URL 仍在；③「取消登录」才真正中止，再点「登录」是全新一轮；④ 提交无效码应在窗内红字留驻，点「重新获取链接」就地重试；⑤ 手机端同流程走贴底抽屉，返回键先收抽屉、软键盘不遮提交钮；⑥ 登录成功后弹窗自动收起并把该槽滚回视野。

**行为口诀**：**「多步授权表单不进列表行 —— 弹窗承载、行内只留在途态；关窗是挂起、取消才断链；新槽位必须自己滚进视野并亮一下」**。

## 2026-11-26：账号行信息层级收口（去冗余 · `#N` 槽位号 · 参考时间归位额度行）

**用户诉求**：「这里不需要显示独立配置目录，已登录吧？账号6和账号合并一行？你好好设计下」（附双端账号卡列表截图）；随后追加「所有的 "账号1" 槽位号都改成 #」与「自动切号的文案要显示出账号id」。

**判据：功能设计遗漏收口（非纯代码 bug）** —— 账号行信息层级当初按「槽位名 · 配置类型 · 状态 · 额度」**逐行堆叠**规划，未区分「决策必需 / 实现细节 / 与状态重复」：`默认配置` / `独立配置目录` 是隔离实现细节（10 个号里 9 个都在重复「独立配置目录」），`已登录` 与已亮起的邮箱 + 通道额度 +「✓ 当前使用」三重重复，健康账号白占 3 行；槽位号与邮箱又分处两行，长邮箱被 `truncate` 时先吞掉的恰是身份。属「账号行信息层级只按字段堆叠规划、未按『一行身份 + 一行额度』设计」的遗漏补齐（自动切号公告带账号 ID 的改法归属 [04-352](04-352-antigravity-account-fleet-and-channel-aware-failover.md) §18）。

**实现**（双端同构，`src/renderer/src/components/AntigravityAccountsCard.tsx` / `mobile/src/components/settings/AntigravityAccounts.tsx`）：

- **去掉两个实现细节键** —— 行内不再渲染 `antigravityDefaultProfile` / `antigravityIsolatedProfile`（两键仅保留在 i18n 供「移除槽位」二次确认里的凭据警示语）；登录弹窗 / 抽屉副标题也不再见孤立的 `独立配置目录`，仅后台登录在途时显示提示语。
- **`ready` 不占状态行** —— 新增 `showStatusLine` 判据：`auth-required` / `restricted` / `unverified` / `error` / 登录在途保留「语义圆点 + 状态文案」行（受限与报错仍 `text-err`），`ready` 不渲染状态行与绿点 —— 卡片上的彩色圆点只用于额度通道与需要关注的异常。
- **`#N` 角标 + 完整邮箱合首行** —— 多账号且已有邮箱时，首行左侧前置 `shrink-0 rounded-md bg-bg-hover/80 px-1.5 py-0.5 text-[10px] tabular-nums` 的 `#N` 微角标（`data-antigravity-slot-badge`，`aria-label` 仍为本地化槽位名），紧接 `min-w-0 truncate` 的邮箱（**保留 `@gmail.com` 等后缀**，桌面套 `Tip onlyOverflow` 悬停看全文）；无邮箱空槽主标题回落槽位名且不重复角标，单账号平台（`multiAccountSupported === false`）不渲染角标、文案仍是「默认账号」。
- **参考时间归位额度行** —— 24h 内缓存读数的 `参考 · Xh`（`[data-account-stale]`）从状态行尾移到额度行右侧（`justify-between` + `shrink-0`），直接修饰这组缓存读数；`error` 态若仍保有旧额度，则先出错误状态行、再顺延额度行。行锚点 `data-antigravity-slot`，健康账号由 3 行收敛为 2 行。
- **槽位号 i18n 单一真源** —— 桌面 `src/renderer/src/i18n/domains/antigravity.ts` 与手机 `types` / `zh` / `en` 的 `antigravityAccountN` 统一改 `#{n}`（英文同为 `#{n}`），账号列表、切号菜单、手机抽屉、预热区角标（`data-warmup-slot-badge`）与用量页 `slotLabel` 全部跟随，不再出现 `账号 N` / `Account N` 字面量。

**关键文件**：`src/renderer/src/components/AntigravityAccountsCard.tsx`、`mobile/src/components/settings/AntigravityAccounts.tsx`、双端 i18n 四文件。

**验证** —— 定向 `npx vitest run src/renderer/src/components/AntigravityAccountsCard.test.tsx mobile/src/components/settings/AntigravityAccounts.test.tsx` **2 文件 / 25 例全绿**（锚点：`data-antigravity-slot-badge` 文本为 `#1` 且与邮箱同父级、行内与整表不出现 `默认配置` / `独立配置目录` / `已登录`、无邮箱槽不出角标、`error` 态同时保留错误状态行与 `[data-account-stale]` 参考时间）；`npm run typecheck` 四段 exit 0，改动文件 `oxlint` 0 警告 0 错误，按契约 417 **未跑全量**。

**待用户实测**：设置 → 引擎 → Antigravity：健康账号行只剩两行（`#N` + 完整邮箱 / 通道额度），全表不出现 `默认配置`、`独立配置目录`、`已登录`；长邮箱侧叠加角标后仍先截邮箱；未登录 / 受限 / 报错行仍保留语义状态行；有过期缓存的账号在额度行尾看到 `参考 · Xh`。

**行为口诀**：**「实现细节不进账号行，已登录不占额度行；`#N` 恒摆最前、邮箱自截在后」**。

> 后续演进（2026-11-27）：账号额度行 / `+` 菜单的恢复时间改为「有未来 `resetsAt` 即显示（不限 `≤ 30%`）」、`+` 菜单入口胶囊同屏直显 `5h/7d` 双窗（`#N · 84%/65%`），见 [04-352](04-352-antigravity-account-fleet-and-channel-aware-failover.md) §21。

## 2026-11-28：账号卡「退出登录 / 移除槽位」原地确认框自动滚入视窗

**用户诉求**：「agy 设置 最后一个 slot 点击退出，弹出的确认框在视窗外，还以为没反应。应该也做自动滚动定位？」

**判据：功能设计遗漏补齐（非纯代码 bug，同一类第二次出现）**。2026-11-26 落地的自动定位只规划了「数据驱动的行变化」两条路径 —— `antigravityAddedSlot` 命中新槽、登录成功把该槽滚回视野；漏了「行下方就地展开的增量面板」这一类：`退出登录` / `移除槽位` 的二次确认块是挂在账号行下方的内联 `mt-2` 块，槽位 > 6 时账号组本身是 `max-h-[420px] overflow-y-auto` 内层滚动容器，最后一个槽位一展开整块就长进裁剪区之外，行头位置纹丝不动 —— 与「登录面板长在列表行内」被判为遗漏的是同一根因：**就地展开的内容必须自己滚进视野**，不能指望用户先手动往下拖。

**改法（双端同构）**

- **桌面（`src/renderer/src/components/AntigravityAccountsCard.tsx`）** —— 抽出 `openConfirm(kind, slot)` 单入口：收起 `⋯` 菜单、`logoutSlot` / `removeSlot` 互斥置位，并递增 `confirmRevealReq`（键 `${kind}-${slot}`）的一次性 seq；两处确认块挂 `ref` 收集进 `confirmRefs` 并加 `data-antigravity-confirm` 锚点；`useEffect` 在 seq 前进时取元素，于 `requestAnimationFrame` 内走 `scheduleScrollIntoScrollableAncestors` → `scrollElementIntoScrollableAncestors` **逐层**滚入（内层账号组与外层设置页滚动容器两层联动，按已发生的位移逐层抵扣）。
- **手机（`mobile/src/components/settings/AntigravityAccounts.tsx`）** —— 同构的 `openConfirm` + `confirmRevealReq` + `scheduleScrollMobileIntoView`（只滚最近一个可滚祖先，跳过 `overflow: hidden` 的页面壳）；`scrollMobileRowIntoView` 补 `< 1px` 位移跳过，避免无意义的 `scrollTo`。
- **通用口径** —— 两端只改容器 `scrollTop` / `scrollTo`，**不调 `scrollIntoView()`**（会连锁滚动所有可滚祖先）；确认框已在安全可视区内时不得产生多余滚动；`rAF` 回调执行前先校验 `el.isConnected`（并集到契约 713）。

**验证** —— 定向 `npx vitest run src/renderer/src/components/AntigravityAccountsCard.test.tsx mobile/src/components/settings/AntigravityAccounts.test.tsx` **2 文件 27 例全绿**（桌面 15 / 手机 12，新增锚点：最后一个槽位确认框落到底边外时内层滚到底 `{ top: 568, behavior: 'smooth' }`、已在安全区内不滚、内外两层同时超出时两层联动、`scrollIntoView` 全程未被调用）；关联回归 `SettingsView.keepAlive.test.tsx` + `SettingsPi.test.tsx` 2 文件 14 例全绿；`npm run typecheck` 四段 exit 0（含 `hooks-guard` / `check-reuse` / `ui-guard` / `agents-md check` / `contract-verify` 全链静态守卫），改动 4 文件 `oxlint` 0 警告 0 错误；按契约 417 **未跑全量**。

**待用户实测** —— 设置 → 引擎 → Antigravity（≥ 6 槽让账号组出现内层滚动）：把页面滚到最后一个已登录槽贴住视窗底缘 → 点 `⋯` →「退出登录」（或「移除槽位」）。期望列表 / 页面自动平滑下滚，确认框与「取消 / 确认退出」按钮完整进入可视区；对已在视窗中部的槽位做同样动作时页面不乱跳。

**行为口诀**：**「就地长出来的框，自己滚进视野 —— 只滚容器不惊动祖先，已经在看得见的地方就别乱动」**。

## 2026-12-03：额度探测改走专用只读 `agy usage`（未登录文案 `Please sign in` 识别）

**判据：功能设计遗漏（非纯代码 bug）**。额度探测自接入起只按「对话式查询」规划 —— 固定 `agy -p /usage --output-format stream-json --print-timeout 15s`，把额度查询塞进对话通道。`agy 1.5.22+` 提供了专用只读子命令 `agy usage`（实测 `--output-format stream-json` 约 6.7–7.0s，与 `-p /usage` 相当但不占对话通道），另有一处同轮失效：未登录文案从 `authentication required` 变为 `Please sign in …`，旧正则不认 ⇒ 要等满 15s 才按超时收手（极端情况已进入上游的浏览器授权等待）。

**改法**

- **子命令与版本门（`src/main/engine/antigravity/antigravityHeadless.ts`）** —— `AntigravityHeadlessOptions` 增 `subcommand?: 'usage'`，命中时 argv 为 `usage --output-format stream-json`（不带 `-p` / `--print-timeout`）；新增 `runAntigravityUsageProbe`：`cachedAntigravityVersion(cliPath) >= 1.5.22` 走子命令，**版本未知或更旧仍回落 `-p /usage`**（不猜版本、不假设新开关存在）。
- **零成本版本读（`src/main/engine/antigravity/resolveAntigravity.ts`）** —— 新增 `cachedAntigravityVersion(cliPath)`：按 `cliPath` 复用 `cliProbe` 已探测结果，随探针缓存一起作废；`probeAntigravityVersion(.Async)` 落盘时顺带记入该表，额度刷新不再为取版本多起一个子进程。
- **未登录快收手（同上 + `src/main/providers/antigravity/antigravityQuota.ts`）** —— `AUTH_REQUIRED_OUTPUT_RE` 与 `classifyAntigravityAccountError` 增 `please sign in`，stderr 一出现即杀进程树并按 `auth-required` 归类（沿用既有粘性锁号与 60s 刷新地板纪律，见 2026-11-12 小节）。
- **调用点（`src/main/providers/antigravity/accountPool.ts`）** —— `fetchUsage` 由 `runAntigravityHeadless({ prompt: '/usage', … })` 改调 `runAntigravityUsageProbe({ … })`，`printTimeout` / `prompt` 不再由调用方写死。

**验证** —— 定向 `npx vitest run src/main/engine/antigravity/antigravityHeadless.test.ts src/main/providers/antigravity/antigravityQuota.test.ts src/main/providers/antigravity/accountPool.test.ts src/main/engine/SessionManager.antigravity.test.ts` 覆盖：`usage` 子命令 argv 精确为 `['usage','--output-format','stream-json']`、`Please sign in` 立即中止并归类 `auth-required`、账号池探测路径与切号交接仍走同一探针（含 `usage-home.jsonl` 记录）。同批全套定向 **63 文件 / 1218 例全绿**、`npm run typecheck` 四段 exit 0、涉改 110 文件 `oxlint` 0 warning / 0 error；按契约 417 **未跑全量**。详见 [04-342](04-342-antigravity-acp-boundary.md) §34。

**待用户实测** —— 设置 → 引擎 → Antigravity：点刷新，已登录槽正常显示 Gemini / Claude 双通道额度；未登录槽迅速转为「需登录」，不再卡满 15 秒，也不再周期性弹出浏览器授权页。

**行为口诀**：**「额度是只读查询，有专用子命令就别塞进对话通道；版本不知道就退回老开关，未登录信号一出现立刻收手」**。

## 2026-12-06：池级模型总集唯一真源与单槽目录隔离（详见 4.375）

**判据：功能设计遗漏（补齐）** —— 账号池目录此前只有「单槽 / 单入口」语义：桌面 IPC 只返回单槽，手机端与渲染层把目录按 `engine` 单桶缓存，跨引擎选型看不到其他账号的模型，对话内选择器又会被任一单槽加载覆写成该槽目录。

**改法**

- **唯一真源**：`src/main/engine/plugins/antigravity.plugin.ts` 的 `fetchAntigravityAccountCatalogSnapshot` 同时供桌面 `IPC.antigravityCatalogGet`、手机 `engine.settingsCatalog` 与 XAgent 后端；缺省 `slot` 返回池级并集（活跃槽 + 其余已配置健康隔离槽的内存/落盘缓存，**不后台唤醒未探测备用槽**），显式 `slot` 严格返回单槽目录，槽不可用即空、绝不重定向他槽。
- **合并与容错**：按 `antigravityModelKey` 归一去重、保留 canonical slug、思考档取有序并集；CLI 版本失配缓存安全缺席，CLI 未安装不吐旧缓存，主槽探针失败时降级返回健康备用槽并集并回填贡献缓存的 `cliIdentity` / `revision`。
- **账号卡与设置页联动**：主进程在目录写入/失效、槽位移除/登出/受限/重登/同槽降级、CLI 路径变更与升级时作废聚合目录并推送账号池快照；桌面 `SettingsAntigravity` 与手机设置页按目录指纹 + 权威 `invalidatedCatalogScopes` 刷新，不再依赖重开页面或 60s 缓存过期。

**验证**：见 4.375 §9（`typecheck` 四段、20 项静态门禁、定向 26 文件 474 例 + 5 文件 67 例全绿；按契约 417 未跑全量）。

**待用户实测**：设置 → 引擎 → Antigravity 修改 CLI 路径 / 升级 CLI / 同槽重登后，账号卡与模型下拉应即时刷新；已打开对话的模型选择器不应残留旧账号模型。

**行为口诀**：**「账号卡看的是池，对话跑的是槽 —— 刷新要按槽位作废，别拿整池的指纹去猜单槽」**。
