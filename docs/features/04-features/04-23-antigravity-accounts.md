# 4.23 Antigravity 账号池与设置区块 —— 2026-11-09 随引擎重新接入恢复

> **当前状态：已恢复（2026-11-09）**。当前实现为 4 槽账号池（账号 1 默认配置，2–4 独立 HOME + 文件凭据隔离）、官方 OAuth 登录、三通道五窗口 `/usage` 额度、双端账号卡与串行自动切号。详见 [04-342-antigravity-acp-boundary.md](04-342-antigravity-acp-boundary.md)。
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
