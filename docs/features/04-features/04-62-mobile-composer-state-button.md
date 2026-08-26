# 4.52 手机端 Composer 四态按钮（桌面 Composer 状态机同构）

> 手机端 Composer 发送钮此前按「执行中即停止、有输入即发送」的二元简化策略，且样式（红边方块按钮）与桌面 `Composer` 完全不一致。属「手机端只按字面 binary busy 简化规划、未按桌面四态状态机规划」的功能设计收口。本模块把桌面 `Composer` 的 `busy` / `turnBusy` / `inFlight` 三轨判定 + 四态按钮变形（队列 / 停止 / 处理 / 发送）逐项移植。

## 桌面四态（同 `src/renderer/src/components/Composer.tsx`）

| 状态 | 判定 | 按钮 | 样式 |
|---|---|---|---|
| **在途 + 有输入** | `inFlight && input.trim()` | 🕒 时钟 | accent 金色圆钮 |
| **在途 + 空输入 + 回合在跑** | `inFlight && !input && turnBusy` | ■ 停止方块 | **bg-ink 深色圆钮 + 反色方块** |
| **在途 + 空输入 + 无回合可停** | `inFlight && !input && !turnBusy` | 禁用转圈 | accent 圆钮 + BrandSpinner |
| **空闲** | `!inFlight` | ↑ 发送箭头 | accent 圆钮、空输入 30% 透明 |

> 桌面 ①「停止按钮是深色填充圆钮 + 反色方块」——视觉上是「阻止正在进行的事」的强信号，而「红边方块」只表达「这里有危险」。本模块落地该视觉契约。

## 双轨判定（手机端 `SessionPage.tsx`）

桌面区分两层：

- `busy` = 真在跑（sending/starting/running/awaiting/投递在途）
- `turnBusy` = `busy` 中**可中止**的子集（sending/running/awaiting）
- `inFlight` = `busy`（广义在途，含 starting/投递在途但**无回合可停**只显进行中指示）

```ts
const busy =
  sending ||
  (!!session && (session.status === 'starting' || session.status === 'running' || session.status === 'awaiting' || !!dispatching[sessionId]));
const turnBusy = sending || (!!session && (session.status === 'running' || session.status === 'awaiting'));
const inFlight = busy;
```

`engineStarting`（同 §4.50 收口）仅控制头部胶囊文案（启动中 / 执行中），不影响按钮状态。

## 点击行为（手机端）

- **空闲 → 发送** ：`sendDirect(text)`（带图；RPC 失败 4009/超时 → 自动转本机队列）
- **在途 + 有输入 → 队列** ：`send()` 走 `session.enqueue`（委托桌面队列，桌面同步可见），桌面无 enqueue RPC（-32601）/ 超时/断连 → 本机队列兜底
- **在途 + 空输入 + 回合在跑 → 停止** ：`session.cancel`（设 `cancelSkipRef` 防止回合结束自动派发本地队首，与桌面同语义）
- **在途 + 空输入 + 无回合可停 → 禁用** ：无 onClick、转圈提示

回车发送不变：`onKeyDown` → `Enter` 且 `!Shift` → 调 `send()`（执行中即入队、与点击一致）。

## 占位文案

```ts
placeholder={busy ? '执行中…（发送即排队）' : '输入消息…'}
```

执行中输入框仍可写——按发送即排队（同桌面 `Composer`「执行中…发送即排队」placeholder 文案）。

## 验证

- `tsc -p tsconfig.web.json` 通过；改动文件零类型错误
- 改动 = `mobile/src/pages/SessionPage.tsx`（`busy` / `turnBusy` / `inFlight` 三常量 + 四态按钮 JSX + 注释同桌面状态机口径）
- 不动：草稿保留 / 发送乐观回显 / 对账阶梯 / 队列派发（见 §4.5 桌面发送队列与本对话《手机端队列 outbox》）

> [← 返回总览](../index.md)