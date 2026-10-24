# 原生交接超窗：切换前拒绝 → 切后行条兜底（预留带除外）

## 背景

2026-10-23 用户报障：多轮大会话切 opencode 报 `internal_error`。定位是 `d69e5527`
把原生转录纳入预检（`tier:'over'`）后，双端预检仍按 `over && !nativeCapable`
决定弹框 → opencode 有原生 codec，`nativeCapable=true`，于是预检不弹框直接 fork，
撞上主进程硬闸（full + over 一律抛错）→ 远端统一掩码成 `internal_error`。

用户口径（最高优先级）：**先切过去，rail 提示超出上下文需要换更大模型** ——
即 [契约 272](../../../docs/agents/session.md) 的派生状态表达面，
而不是切换前的决策框。

## 决策

1. **`tier` 保持测量语义不改**（原生超窗仍报 `over` + `keepProseFit`）：cron 的
   `auto` 降级 / `full-or-fail` 记错只读 `tier`，改 `ok` 会静默把无人值守场景切回
   「装不下也硬切」（2026-10-23 事故：3,011,591 字符原生转录切后 `/compact` 两次 400）。
2. **交互出口收口为 `@shared/engineSwitch.fullHandoverBlocked`**（主进程硬闸、桌面
   预检、手机预检三处同源消费，`check-reuse` R1 登记防第三份）。
3. **预留带 `(0.75W, W]` 仍拒绝**：行条判据是严格 `used > size`，这一带切过去**不会
   出现任何提示**，静默放行等于无声地把用户送进「首条请求必超窗」的会话。只有
   原生估算**超过窗口本身**（行条必现）才放行走行条兜底。
4. `nativeCodec` 构造改 `useNativeHandover`（不看 tier）：否则放行后的原生 over 会
   回落文本种子，必撞文本种子可投递闸门 —— 白白把「行条兜底」做丢。
5. **行条数据面**：fork 写 `contextWindow=plan.window`、`branchSeedTokens=原生估算`，
   `isContextOverflow(used>size)` 派生呈现，零新增 UI。
6. **配套闭环**（少了任何一个，A1→A3 链条断）：
   - `setModel` 显式桥接窗口（无快照用 `branchSeedTokens` 当 used、不读消息库、
     目录 miss 回退已学窗口且**排除当前会话**——否则旧模型窗口会被当成新模型的）；
   - 远端 `modelFallbacks`：目录水合时投影目标引擎模型列表，手机 warmUp 前可选大模型；
   - 注入失败按 `NativeInjectFailure.phase`（pre-import / session-destroyed /
     imported-unverified）写 `branchSeedTokens`：回读失败取 E+S 上界不乐观下调、
     session-destroyed 清 id 并关会话；
   - 预投递闸门收窄种子时保留原生 E、同步 `branchSeedTokens` 与种子派生
     `lastUsageSnapshot`，并补发 `usage.update`。

## Alternatives considered

- **原生 over 一律改 `tier:'ok'`**（回到 `4a7a5653` 前语义）：否决 —— cron 失去
  降级依据；`branchSeedTokens` 退回 1 字符=1 token 口径，英文代码 3–4 倍虚报。
- **预留带也放行**：否决 —— 行条不出现 = 零提示；要保预留带防线就必须弹框，
  而用户口径是「不弹框」。把「无提示风险」显式记为已知边界。
- **native over 也弹「正文全留」框**：否决 —— 与用户口径「先切过去」逐字冲突；
  且双端已锁用例（native over 不弹框）会转红。
- **行条阈值改 `used > 0.75W`** 消灭预留带：否决 —— 违反契约 272（严格超出、
  贴满不警示、窗口未知不猜），会把「没超窗」误报成「已超出」。
- **plan 加 `nativeOver` 独立字段**：否决 —— 多出一组「tier 与 nativeOver 谁优先」
  消费矩阵；「tier 测量 + 出口谓词」两层已足够。
- **远端把 fork 错误包 `RemoteError`**：本批不做 —— A1 主路径已不再抛错；
  残留抛错面（encode 失败且文本种子也超限、非原生 over 显式全量）收窄记录在案。

## 已知边界（有意接受）

- 预留带 `(0.75W, W]` 的决策框文案仍写「≈N 字符（1 字符≈1 token）」，而原生档
  `estTokens` 实为 token 估算 —— 双端 i18n 与 `EngineSwitchOverDialog` 在本批
  禁改面内（契约 206 四处齐备成本），数字可用性不受影响。
- cron `full-or-fail` 预检缺席（plan undefined）改为 item error：原生 over 放行后
  「plan 缺席按全量走」不再安全，必须自己兑现「装不下即失败」；`auto` 维持原语义。
