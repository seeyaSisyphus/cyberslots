# 4.25 Antigravity 额度不足自动切号 —— 2026-11-09 随引擎重新接入恢复

> **当前状态：已恢复（2026-11-09）**。当前实现默认关闭、需用户显式开启；只有硬额度错误与同槽 `/usage` 坐实后才按账号顺序串行切换，403/ToS 熔断整条链，候选成功交接后才提交 `activeSlot`。2026-11-10 补充：agy 把 `⚠ Individual quota reached…` 当普通正文 + `end_turn` 返回时，适配器也会识别为硬额度错误并进入同一恢复链。详见 [04-342-antigravity-acp-boundary.md](04-342-antigravity-acp-boundary.md)。
>
> **2026-11-13 补充（按宿主能力门控）**：非隔离平台（Windows/macOS，`agy` 槽 2–4 共享 OS 凭据）账号快照下发 `multiAccountSupported=false`，设置页隐藏「额度耗尽自动切号」开关，恢复链 `autoSwitchEnabled` 强制为 false，`findFailover` 跳过非隔离槽位（残留 `restrictedAt` 不误熔断）；Linux 行为不变。详见 [04-23-antigravity-accounts.md](04-23-antigravity-accounts.md) 的 2026-11-13 小节。
>
> 下文为 2026-11-03 退役时的历史记录，仅作沿革参考。

## 原功能

每个 antigravity 回合正常收尾后查当前账号额度，任一时间窗低于阈值即预切；回合因额度耗尽报错时自动切号并按会话/赛马角色续接。相关实现集中在 `src/shared/agyPolicy.ts`、`agyAccounts.ts`、`chatStore` 自动切号段与设置页阈值配置。

## 删除面

- `agyPolicy` 纯函数（选号门槛、熔断窗口、预切判断）、`agyAccounts` 切号/额度查询、主进程 8 个 agy IPC。
- `chatStore` 的 `autoSwitchAgy` / `maybeProactiveSwitchAgy` / `maybePreCheckAgyAccount` / `drainRaceRescue`、设置页自动切号开关与阈值、i18n 与测试。
- 赛马开局账号预检钩子（`RaceManager.beforeRacePrompts`）与 `beforeRacePrompts` host 可选接口一并删除。

## 有意保留

`google-antigravity` 作为 omp provider 的模型字符串与 OMP 配额通道保留（数据面，不属于 agy 引擎）。用户确认没有 agy 对话，本功能不提供任何恢复或迁移路径。
