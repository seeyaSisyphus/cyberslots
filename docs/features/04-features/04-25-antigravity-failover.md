# 4.25 Antigravity 额度不足自动切号 —— 2026-11-09 随引擎重新接入恢复

> **当前状态：已恢复（2026-11-09）**。当前实现默认关闭、需用户显式开启；只有硬额度错误与同槽 `/usage` 坐实后才按账号顺序串行切换，403/ToS 熔断整条链，候选成功交接后才提交 `activeSlot`。2026-11-10 补充：agy 把 `⚠ Individual quota reached…` 当普通正文 + `end_turn` 返回时，适配器也会识别为硬额度错误并进入同一恢复链。详见 [04-342-antigravity-acp-boundary.md](04-342-antigravity-acp-boundary.md)。
>
> **2026-11-13 补充（按宿主能力门控）**：非隔离平台（Windows/macOS，`agy` 槽 2–4 共享 OS 凭据）账号快照下发 `multiAccountSupported=false`，设置页隐藏「额度耗尽自动切号」开关，恢复链 `autoSwitchEnabled` 强制为 false，`findFailover` 跳过非隔离槽位（残留 `restrictedAt` 不误熔断）；Linux 行为不变。详见 [04-23-antigravity-accounts.md](04-23-antigravity-accounts.md) 的 2026-11-13 小节。
>
> **2026-11-13 补充（冷却终点与双向对账）**：通道冷却终点只取**已归零窗口**的 `resetsAt`，`/usage` 或冷启动额度缓存证明可用时立即撤销陈旧冷却。详见下文「2026-11-13：冷却终点只认归零窗口 + 双向对账」。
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

## 2026-11-13：冷却终点只认归零窗口 + 双向对账

**背景**：用户附用量截图反馈「有额度啊怎么没识别到」—— 槽 1 / 2 / 4 的 `Claude and GPT models` 均为 `5h 100%` / `weekly ~48%`，硬额度耗尽时却报「当前账号及备用账号均没有已坐实的可用额度」。属功能设计遗漏：冷却的写入判据与撤销路径两侧都没设计。

**判据（两处）**：

1. **冷却终点（`antigravityQuota.ts` 的 `antigravityQuotaResetAt`）** —— 通道「何时恢复」只取 `remainingFraction <= 0` 的必需窗口（`5h` / `weekly`）的 `resetsAt` 最大值；归零窗口缺 `resetsAt` 时返回 `undefined`，由调用方走 5 分钟短回退，**绝不**借未耗尽窗口（如还有一半余额的 `weekly`）的重置时间。无归零窗口时保持原口径（取整组 `resetsAt`，供非冷却用途）。
2. **撤冷却（`accountPool.ts` 的 `reconcileCooldowns`）** —— 任何 `cooldowns` / `cooldownUntil` 的写入都必须配一条撤销路径：已知额度对 `argon` / `gemini` / `thirdParty` 逐通道校正，`available` 或已过期 → 删除；仍 `exhausted` 但记录晚于真实重置 → 缩回；`cooldownUntil` 按剩余通道重算，全清则删除账号状态键（不留空壳）。

**挂点**：`loadQuotaCache`（冷启动读 `quota-cache.json` 后立即对账，脏则 `persist`，升级后首次启动自愈历史 `accounts.json` 的虚高冷却）与 `fetchAccount`（每次 `/usage` 成功后对账并持久化）。**实时证据永远压过历史记录**。

**选号影响**：`findFailover` 的候选跳过条件（`cooldown > now`）因此只反映真实耗尽窗口，`/usage` 一确认可用即重新参与选号。

**验证**：`src/main/engine/antigravity/antigravityQuota.test.ts`（5h 归零 + weekly 有余额取 5h、归零窗口缺 `reset_time` 不借 weekly、weekly 归零才取周重置）、`accountPool.test.ts`（只按 5h 写冷却、`/usage` 恢复后立即切回、冷启动缩回或清掉历史虚高）、`antigravityRecovery.test.ts` —— 定向 **3 文件 / 83 例全绿**；`npm run typecheck` / `npm run lint` 通过。按契约 417 **未跑全量**，**待用户实测**。
