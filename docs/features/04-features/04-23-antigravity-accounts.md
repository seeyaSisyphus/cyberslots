# 4.23 Antigravity 账号导入池与设置区块 —— 已于 2026-11-03 随引擎退役删除

> **状态：功能已下线（用户决策，Antigravity 引擎整体退役）**。本文件保留为历史索引；不再有 `agy` 账号导入、切换、额度查询或设置页账号卡。

## 原功能

从 cockpit 账号库或导出文件导入账号凭据副本到 `userData/agy-accounts.json`，设置页与切号弹窗按导入池列账号、手动切换 keyring、查询 Claude 组 5 小时/7 天额度，并支持额度不足自动切号（§4.25）。

## 删除面

- `src/main/engine/antigravity/agyAccounts.ts`、`src/shared/agyPolicy.ts`、`AntigravityAccountDialog`。
- 主进程 `agyAccountsList` / `agyImportCandidates` / `agyAccountsImport` / `agyAccountsImportFile` / `agyAccountRemove` / `agyAccountSwitch` / `agyQuota` / `agyActiveQuota` / `antigravityCatalogGet` IPC，preload 暴露与 chatStore 自动切号状态机。
- 设置页「Antigravity 账号」卡、Composer 切号入口、移动端设置入口、`agy*` i18n 键与测试。

## 有意保留

旧 `userData/agy-accounts.json` 与 `~/.antigravity_cockpit` **不自动删除**（避免误删用户凭据，需手动清理）；`google-antigravity` 作为 omp provider 的数据面字符串与 OMP 配额通道不受影响。用户确认没有 agy 对话，本功能不提供任何恢复或迁移路径。
