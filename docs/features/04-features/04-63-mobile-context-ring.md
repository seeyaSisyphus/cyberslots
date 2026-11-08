# 4.53 手机端 ContextRing（上下文占用圆环 + 信息卡，桌面 Composer 同款）

> 手机端输入框此前只有「引擎 / 模型 / 思考深度」三个选择器，桌面 Composer 右上角的 ContextRing（17px 圆环，按 65% / 85% 阈值切色 + 点按弹信息卡）在手机端缺失——用户看不到「这一会话已经吃掉了多少上下文窗口」，只在桌面端侧栏顶栏 `SessionUsageChip` 能看到。属「用量可视化只按桌面端规划、未按手机端输入框同款需求规划」的功能设计补齐。

## 控件位置

控件行（`mobile/src/pages/SessionPage.tsx` 输入框底部）紧贴模型/思考深度选择器之后（`{runtime && (<><ModelPicker /><EffortPicker /><ContextRing /></>)}`），28×28 触控区，与其他选择器同样的圆角矩形 + `bg-active` 背景。无 `runtime`（引擎未就绪或启动中）不显示——与桌面 `Composer` 缺省隐藏语义一致。

## 数据链路

```
引擎 usage.update event
  → SessionManager.runtimeFor(sessionId).usage
    → remoteService runtime 视图
      → mobile SessionRuntimeView.usage { used, size }
        → ContextRing 渲染
```

- `src/shared/types.ts` / `src/shared/remote.ts` `SessionRuntimeView` 新增 `usage?: { used: number; size: number }` 字段
- `src/main/remote/remoteService.ts` 在 `usage.update` 事件分支：`this.runtimeFor(meta).usage = { used: ev.used, size: ev.size }` —— host 把桌面已有的引擎 `usage.update` 事件透传进 runtime 视图（不是新事件、只是新字段）
- 桌面主进程侧早已有 `SessionManager.trackUsageCheckpoint`（§4.16）整合 usage 推送；手机端只是消费者

> 数据通路无需新增 RPC / 桌面侧改动——纯消费侧补齐。

> 2026-11-08 补齐：`mobile/src/store/remoteStore.ts` 的 `handleEvent` 增加 `usage.update` 兜底分支（更新 `runtimeBySession[sessionId].usage` 并清理超窗关闭记忆），与桌面 `chatStore` 同口径，详见 [04-198](04-198-mobile-context-ring-compact.md) §3.5；`session.runtime` 既有推送链不变。

## 视觉与阈值（与桌面同口径）

- 圆环 = 双圆叠加：底圆 `var(--line)` 描边、上圆 `var(--ink-faint)` / `var(--warn)` / `var(--err)` 按阈值染色，`strokeDasharray` 控制弧长
- 阈值：`pct > 0.85 → var(--err)`（红）、`pct > 0.65 → var(--warn)`（黄）、其余 `var(--ink-faint)`（灰）——与桌面 `ContextRing` `RING_COLOR` 三档完全一致
- 信息卡进度条：`barColor` 与环色同源但 `< 0.85` 用 `var(--accent)` 金色（桌面同款）

## 信息卡

点按圆环弹出（`fixed inset-0 z-30` 遮罩 + `absolute bottom-9 right-0 z-40 w-64` 卡片）：

- 顶部「上下文 / 百分比大字」（百分比与环色同步）
- 分段进度条（`var(--bg-active)` 底 + 进度色 `barColor`）
- 已用 / 剩余 / 窗口 三行 mono 数字
- 底部操作区：现已全链路支持就地发起主动压缩（见 4.198），展示「开始压缩」金色大按钮；压缩中展示 BrandSpinner 与状态提示，回合进行中（busy）与引擎不支持时给出友好禁用提示，彻底消除此前「请在桌面端操作」单向死胡同

`fmtTokens`：≥1000 缩为 K（< 100K 保留 1 位小数）；其余原样。`Math.max(0, size - used)` 保非负。

## 验证

- `tsc -p tsconfig.web.json` 通过；改动文件零类型错误
- 改动 = `mobile/src/components/SessionToolbar.tsx`（新增 `ContextRing` 组件）+ `mobile/src/pages/SessionPage.tsx`（控件行接线）+ `src/shared/remote.ts`（`SessionRuntimeView.usage` 类型）+ `src/main/remote/remoteService.ts`（事件转字段）
- 数据可见性：桌面已推送过至少一次 `usage.update` 后手机端才显（首个事件前 `usage` 缺省、不渲染圆环，符合预期）

> [← 返回总览](../index.md)