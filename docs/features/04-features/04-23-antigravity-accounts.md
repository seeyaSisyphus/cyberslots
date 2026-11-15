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
