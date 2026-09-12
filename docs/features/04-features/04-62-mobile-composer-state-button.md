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

## 2026-09-10 发送与开始创建按钮 BrandSpinner loading 动效与顶层在途状态机收口

> 用户反馈移动端「说的是开始和发送按钮，没有loading效果啊」。根因分析：
> 1. 输入框发送按钮在点击发送后，`sending === true`（请求发送在途）期间仅将按钮 `opacity` 降为 0.3，内部图标依然死死渲染静态箭头 `<Ic name="send" />`，完全缺少品牌 `BrandSpinner` 动效；
> 2. `turnBusy` 粗暴包含了 `sending`（`sending || ...`），且 `sendDirect` 会在点击瞬间同步清空输入框文本，导致点击瞬间状态机直接误判跳入「停止」（黑底方块 `<Ic name="stop" />`）分支，造成「在途期间没有 loading 反而闪出不可用的停止按钮」的严重交互误判；在途排队输入提交（`enqueuing`）期间同样未展示 loading；
> 3. 移动端新建抽屉中普通「Chat」卡片直接创建在途期间，卡片仅有半透明，未展示任何 spinner 与进度文案；未信任目录确认按钮与配对连接页「开始连接」按钮同样缺少 loading；目标创建条「开始」按钮动效尺寸偏小。
> 属「移动端主操作按钮在途状态机判定边界混乱、且违反全应用统一品牌 loading 规范」的功能设计遗漏与体验收口。

### 落地实现

1. **发送按钮状态机顶层重构（`mobile/src/pages/SessionPage.tsx`）**：
   - 将 `sending || enqueuing` 提升至顶层第一决策分支：只要处于发送请求或入队请求在途期间，发送按钮恒定渲染实色 `var(--accent)` 底色 + 白色 `BrandSpinner size={15}`（三颗 AI 星芒错峰脉冲动效），`aria-label` 动态映射为「发送中」或「排队中」，彻底杜绝清空输入瞬间误跳「停止」按钮；
   - 停止按钮收紧约束：仅当 `turnBusy && session && (session.status === 'running' || session.status === 'awaiting')` 时（即服务端真实接单且回合进入执行），才平滑切入黑底反色方块的「停止」按钮；
   - 副会话弹层（`mobile/src/components/SideChatOverlay.tsx`）同步将顶层分支重构为 `{sending ? <BrandSpinner size={15} color="#fff" /> : ...}`。
2. **新建与配对开始按钮 BrandSpinner 补齐（`mobile/src/pages/HomePage.tsx` / `PairPage.tsx`）**：
   - 首页点击「Chat」卡片创建在途期间，卡片图标替换为 `BrandSpinner size={20} color="var(--accent)"`，副文案动态切换为「正在创建…」；
   - 目标创建条「开始」按钮动效尺寸升级为规范标准 14px（`BrandSpinner size={14} color="#fff"`），保持尺寸恒定；未信任弹窗确认按钮补齐 `BrandSpinner`；
   - 配对连接页（`PairPage.tsx`）「开始连接」按钮在 `busy` 期间由静态文字替换为 `<BrandSpinner size={14} />`。
3. **测试覆盖**：
   - `mobile/src/pages/SessionPage.expand.test.tsx` 新增发送在途 `BrandSpinner` 渲染断言；
   - `mobile/src/pages/HomePage.worktree.test.tsx` 新增 Chat 卡片创建在途动效断言；
   - `npm run build:mobile` 构建成功，测试全量 PASS。


## 2026-09-11 首屏加载期发送与排队全链路禁用守卫

> 详细设计与实现详见专属模块文档 [04-129-mobile-tail-loading-send-guard.md](04-129-mobile-tail-loading-send-guard.md)。  
> 在 `tailLoaded === false`（首屏历史消息尚未拉取完成）期间，普通发送与在途排队按钮必须恒定保持禁用态（`disabled={!tailLoaded}` + `opacity: 0.3` + `disabled:pointer-events-none`）；同时 `send()` 函数与键盘 Enter 发送接入前置门控拦截，杜绝用户在首屏加载期间键入文本抢发消息引发在途乱序与视口竞态冲突。
> [← 返回总览](../index.md)