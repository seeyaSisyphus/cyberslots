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

- **① 共享额度摘要真源（`src/shared/antigravity.ts`）** —— 新增 `antigravityAccountQuotaSummary(account)`：通道序固定 `thirdParty → gemini → argon`，通道内窗口序固定 `5h → weekly`，同窗口去重，`configured === false` 或无有效额度数据时返回空数组（不展示残留缓存）；每个窗口百分比带 `tone` 色阶，由 `antigravityQuotaTone(percent)` 统一判定（`>30%` → `ok` 绿 / `11–30%` → `warn` 琥珀 / `≤10%` → `err` 红）；通道同时给出短名（`Claude` / `Gemini` / `Argon`）与完整名（`Claude / GPT` / `Gemini` / `Gemini Argon`）。同一色阶与短/全名口径也服务用量页的 `omp*` 派生 helper，双端双处共用一份阈值。
- **② 双端账号卡展示紧凑三通道 `5h/7d` 摘要（`src/renderer/src/components/AntigravityAccountsCard.tsx` / `mobile/src/components/settings/AntigravityAccounts.tsx`）** —— 状态行下方新增一行无进度条、无边框胶囊的通道摘要（通道色点 + 短名 + `100%/48%` 斜杠串，按色阶着色）；桌面端另提供通道完整名与 5 小时 / 7 天明细的悬浮提示。用户在设置页即可判断各号余量，重置倒计时仍引导至「用量」页。
- **③ 状态与动作拆开（双端账号卡）** —— 当前生效槽改为**无边框纯状态标识 `✓ 当前使用`**（不再是可点击按钮）；其余已登录槽保留纯动词按钮 **`切换`**；未登录 / 失效槽保留 `登录`。
- **④ 低频高危动作收进 `⋯` 更多菜单（双端账号卡）** —— `退出登录` 收进行末 `⋯`：桌面端复用 `PopoverSurface` + `useMenuAnimation` + `useEscClose`（Esc 仅关菜单，不误关设置弹窗），手机端为 Portal 浮层 + `useEnterLeave` + `useBackIntercept`（返回键收起）+ 滚动 / 缩放自动收起；点击后仍在行内**原地**展开二次确认框，防误删凭据。
- **⑤ 文案精简（双端 i18n）** —— `已登录，额度查询成功` → `已登录`；`新会话当前使用` → `当前使用`；`用于新会话` → `切换`；新增 `antigravityAccountActions`（`账号更多操作`）；提示语「三通道详细额度见「用量」页」→「重置倒计时见「用量」页」（额度已在本页展示，倒计时仍在用量页）。
- **关键文件**：`src/shared/antigravity.ts`、`src/shared/antigravity.test.ts`、`src/renderer/src/components/AntigravityAccountsCard.tsx`、`mobile/src/components/settings/AntigravityAccounts.tsx`、`mobile/src/i18n/{types,zh,en}.ts`、`src/renderer/src/i18n/domains/antigravity.ts`。
- **测试与验证** —— 定向 `npx vitest run src/shared/antigravity.test.ts mobile/src/components/settings/AntigravityAccounts.test.tsx src/renderer/src/components/AntigravityAccountsCard.test.tsx test/i18nParity.test.ts` **4 文件 / 34 例全绿**（新增锚点：摘要的通道序 / 窗口序 / 去重 / 色阶阈值与空数组兜底、`✓ 当前使用` 为非按钮文本、`切换` 按钮触发 `antigravity.accountSelect`、`⋯` 菜单默认不渲染「退出登录」且展开后可见、展开后点击触发原地二次确认、Esc 关闭菜单、单账号平台不出现 `⋯` 与 `切换`）；`tsc --noEmit -p tsconfig.web.json` 与 `-p mobile/tsconfig.json` 双配置零错误；`hooks-guard` / `ui-guard` / `check-reuse` / `airspace-guard` / `agents-md check` / `contract-verify` 全通过。按契约 417 **未跑全量**。
- **待用户实测**：设置 → 引擎 → Antigravity 账号池，每个已登录账号应直接列出三通道 `5h/7d` 百分比（余量低的显红 / 显琥珀）；当前账号显示无框 `✓ 当前使用`、其余显示 `切换` 按钮；「退出登录」默认隐藏在 `⋯` 内，点开后在该行原地出现确认框，取消不生效、确认才退出。

## 2026-11-17：桌面端设置信息架构重整与登录交互收口

**判据**：属**功能优化 + 功能设计遗漏补齐**。用户连续两轮反馈桌面端「设置 → 引擎 → Antigravity」的层级与操作位置：基础配置、账号池、周限额预热、自动切号与模型目录全塞在同一个外框卡片里，边框套边框最多 4–5 层；「模型目录」只显示探针条数，对日常配置没有信息价值；登录地址用多行 `textarea`，复制按钮在下方；授权码输入与「取消 / 提交登录」按钮分行散排；退出登录的二次确认按钮落在左侧。判据：设置页此前按「先有控件、后加区块」堆叠，未把基础配置 / 账号池 / 预热建模为平级模块，属**信息架构优化**；登录面板只规划了「字段逐行堆叠」，未按「单行 URL + 右侧动作」「输入框 + 右侧动作」设计，属**交互设计遗漏**；Linux 登录弹系统浏览器错误窗属**实现缺陷**（登录环境只设了 `BROWSER=/bin/true`，而 `agy acp --login` 实际忽略 `$BROWSER`、直接调用 `xdg-open`）。

**实现**：

- **三模块平级（`src/renderer/src/components/SettingsAntigravity.tsx`）** —— `AntigravityConfigCard` 改为 `space-y-5`：基础配置卡 + `<AntigravityAccountsCard>` + `<AntigravityWarmupSection>` 三个独立块。基础卡仅保留引擎状态、说明、`CLI 路径`，以及底部用 `border-t border-line/60` 细线分隔的「额度耗尽自动切号（风险自担）」行（保留 `ⓘ` 说明与 `data-settings-row` 搜索属性），不再套内层边框。
- **移除「模型目录」区块** —— 设置页不再渲染「N 个模型（来自 ACP 只读探针）」与「刷新模型目录」按钮；目录仍在组件挂载时后台按需加载（`loadAntigravityCatalog(false)`），仅供预热桶模型选择与默认模型使用。
- **账号池独立（`src/renderer/src/components/AntigravityAccountsCard.tsx`）** —— 改为 `<section data-settings-section>`：标题 / 说明 /「添加槽位 / 刷新」在框外，内容只保留一层 `<SettingGroup>`；`>6` 槽位仍启用 `max-h-[420px] overflow-y-auto`。
- **登录面板单行化（同上）** —— 授权 URL 从 `textarea` 改为 `input[readonly]`（`h-7 min-w-0 flex-1`），「复制登录 URL」按钮移至同一行右侧（`shrink-0 whitespace-nowrap`）；授权码输入框占满剩余宽度，右侧按「取消 → 提交登录」顺序排列；`finishing` 状态隐藏输入后仍保留右对齐的「取消」。
- **确认区右对齐（同上）** —— `logoutSlot` / `removeSlot` 的原地二次确认容器统一 `justify-end`，「取消」在左、「确认退出 / 确认移除」在右。
- **Linux 登录副作用拦截（`src/main/providers/antigravity/accountLogin.ts`）** —— 新增 `prepareLoginEnvironment`：仅在 `process.platform === 'linux'` 时为 `--login` 子进程在临时目录写入空操作 `xdg-open`（`#!/bin/sh` + `exit 0`，0755），并把该目录放到 `PATH` 首位；授权 URL 仍照常从 stdout/stderr 解析给 UI。`finish()`、spawn 同步异常与临时目录创建失败均走清理 / 回退，进程结束后删除临时目录。
- **关键文件**：`src/renderer/src/components/SettingsAntigravity.tsx`、`src/renderer/src/components/AntigravityAccountsCard.tsx`、`src/main/providers/antigravity/accountLogin.ts`。
- **测试与验证** —— 定向 `npx vitest run src/renderer/src/components/AntigravityAccountsCard.test.tsx src/renderer/src/components/AntigravityWarmupSection.test.tsx src/main/providers/antigravity/accountLogin.test.ts` **3 文件 / 23 例全绿**（锚点：只读单行 URL 与复制按钮同父级、授权码行 `input → 取消 → 提交登录` 的 DOM 顺序、退出确认 `justify-end`、无「模型目录 / 来自 ACP 只读探针」文本、两个 `data-settings-section` 且自动切号行不在其中、Linux 登录 PATH 首位为空操作 `xdg-open` 且结束后临时目录清理）；`tsc --noEmit -p tsconfig.node.json`、`-p tsconfig.web.json`、`npm run typecheck:tests` 通过；`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` 通过；本轮 7 个改动文件 `npx oxlint` 0 警告 0 错误。按契约 417 **未跑全量**。
- **待用户实测**：设置 → 引擎 → Antigravity：基础卡只含状态 / CLI 路径 / 自动切号细线行，无「模型目录」；账号池与预热各自独立成块且只有一层外框；点「登录」后 URL 为单行、复制按钮在右，授权码行按钮在右，Linux 不再弹「无法执行默认网络浏览器」系统窗；「⋯ → 退出登录」确认按钮右对齐。
