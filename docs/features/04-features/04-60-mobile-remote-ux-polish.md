# 4.60 手机端远程控制 UX 收口（连接态四态着色 + 会话胶囊 启动中/执行中 二分 + 会话页空状态引导 + 回前台对账补拉 + 推送断线后进行态残渣权威对账 + 停止后宽限补派）
> 用户首启手机端 + 桌面切引擎时反馈「状态条小圆点永远是灰色的」「手机点开会话那个『执行中』看着怪怪的 —— 引擎明明还没起来」+ 后续「手机端新建的对话一直显示加载中」+ 2026-08-26 实测「桌面已取消收尾 20 分钟后手机仍卡『启动中/Working…』、本地排队的图片消息永远派不出去」。根因非纯代码 bug，是「手机端端口 ChatView 时丢了四类桌面既定语义 + 推送通道断线窗口无对账出口 + 取消回合同样需兑现『回合结束自动发送』承诺」的功能设计遗漏收口：① `ClientState` 四态（`ready` / `connecting` / `authenticating`+`reconnecting` / `disconnected`）的视觉信号在端口侧被压成同色灰字，且 `disconnected` 被错桶到「连接中…」与 `connecting` 同标签；② 桌面 `ChatView` 用 `workspaceBusyReason: 'starting' | 'running' | 'awaiting' | null` 三态区分 `slotBusyStarting` / `slotBusy` 文案，手机端 `SessionPage` 头部胶囊把 busy 一律写死「执行中」；③ 桌面 `ChatView` 早就有 `chatFirstMessage`「发送第一条消息开始对话」空态引导、`chatStartingBanner`「引擎后台启动中，可直接发送消息」starting 态文案，手机端 SessionPage 把 `items.length === 0` 一律画成 `BrandSpinner`「正在加载…」，新建会话零消息就永远停在加载态；④ `mobile/src/store/remoteStore.ts` 的 `session.stream` 注释早约定「回前台由 refetch 收口」，但 SessionPage 始终未兑现该约定（WebSocket 推送只达在线 conn，后台期间错过的 `turnEnded`/`invalidate` 事件不会补发、回前台是唯一对账窗口）；⑤ 推送自愈（`session.updated` 收尾分支 + `session.turnEnded`）只覆盖在线窗口，断线 / 手机后台窗口丢掉收尾推送后无对账出口 ——「永远执行中」+ busy 卡死连带本机队列派发被卡死；⑥ `session.dispatching` 仅「点过停止 → 跳过下一次自动派发」漏规划「取消回合同样需兑现『回合结束自动发送』承诺」，否则排队消息被无限期搁置（没有任何下一轮触发点）。

## ① HomePage 连接态四点四色（mobile/src/pages/HomePage.tsx）
- **新增 `connDotView(connState)`** —— 四态返回 `{ glyph, color, label, breathing? }`：
  - `ready` → `●` 实心 + `var(--ok)` + 「已连接」
  - `reconnecting` → `◌` 空心 + `var(--warn)` + 「重连中…」 + `breathe` 类复用
  - `connecting`/`authenticating`（兜底）→ `◌` 空心 + `var(--ink-faint)` + 「连接中…」
  - `disconnected` → `○` 空心 + `var(--err)` + 「未连接」（此前被错桶为「连接中…」，一并修正）
- **DOM 拆分**：状态条 `<span>` 拆出独立 `<span style={{color: connView.color}} className={connView.breathing ? 'breathe' : undefined}>{glyph}</span>`，颜色不再被外层 ink-faint 文字色继承污染；`breathing` 仅重连态挂 `.breathe` 类复用全应用呼吸动画
- **不动**：文字部分仍走 ink-faint；位置/字号/与右侧「＋ 新对话」按钮布局零变化

## ② SessionPage busy 胶囊 启动中/执行中 二分与优先级收口（mobile/src/pages/SessionPage.tsx）
- **设计意图**：引擎握手或消息投递在途归「启动中」；真正跑回合（`running`/`awaiting`）归「执行中」，同桌面 ChatView `workspaceBusyReason`（`slotBusyStarting` vs `slotBusy`）三态口径
- **根因与优先级收口**：主进程 `session.dispatching` 计数器的 active 窗口是从 `SessionManager.prompt()` 进入一直持续到 `adapter.prompt` resolve（即**整个回合结束才释放**，长回合全程为 true）。此前首版 `engineStarting = sending || (session.status === 'starting' || dispatching[sessionId])` 无条件把 `dispatching` 归入「启动中」，导致即使 `session.status` 已经跳变为 `running`（模型在思考/调用工具/流式返回），右上角胶囊文案在整个回合期间仍被锁死在「启动中」不进「执行中」。
- **判定式收口**：
  ```ts
  const engineStarting =
    (!!session &&
      (session.status === 'starting' ||
        (!!dispatching[sessionId] && session.status !== 'running' && session.status !== 'awaiting')));
  ```
  明确 `dispatching` 仅在状态尚未进入 `running`/`awaiting` 时（真·投递在途）才归入「启动中」；一旦会话进入 `running`/`awaiting`，即刻切换为「执行中」。
- **胶囊文案切换**：头部 busy 胶囊按 `sendingKind === 'send' ? '派发中' : sendingKind === 'enqueue' ? '排队中' : engineStarting ? '启动中' : '执行中'` 精确分流（含 04-75 派发态分流）。
- **不动**：`busy` / `turnBusy` / `inFlight` 三个判定本身不变（继续作为中止按钮 / Composer disabled 等下游消费）；`StatusBadge` 图标层在 running/starting 同显 BrandSpinner 是 SSOT 同款（与桌面一致），此处只在文案层区分。
## ③ SessionPage 空会话引导 vs 加载态（mobile/src/pages/SessionPage.tsx）
- **新增 `tailLoaded` 标记**——首次 `session.getMessages` 成功即置位（`refetch()` try 分支 `setTailLoaded(true)`），切会话复位为 false（`useEffect(sessionId)` 内 `setTailLoaded(false)`，与 `setMessages([])` 同处清空防串台）
- **`items.length === 0` 改为按 `tailLoaded` 二分渲染**：
  - `!tailLoaded` → 保留原 `<BrandSpinner size={13} /> 正在加载…`（真加载中）
  - `tailLoaded` → 引导文案「发送第一条消息开始对话」（`session.status === 'starting'` 时改显「引擎后台启动中，可直接发送消息」，与桌面 `src/renderer/src/i18n.ts:chatStartingBanner`/`chatFirstMessage` 同口径、显式从桌面约定移植而非另起文案）
- **不动**：`items.length < total` 的「加载更早消息」上滑按钮、`pending` 乐观气泡路径、`refetch()` 内部对账/队列联动均零变化

附（**纯代码 bug 顺手修，不写文档但实现不可省**）：`refetch()` try-catch 静默吞错导致空列表卡在加载态；新增韧性 effect——ready + sessionsLoaded + 仍未 `tailLoaded` 时每 2.5s `refetch()`、最多 12 次，与同文件 `hasRuntime` 韧性 effect 同模式；用户切会话/重连自然重置条件。这是 `tailLoaded` 二分渲染的二阶自愈路径——无此 effect，首次拉取失败的会话会永远停在 spinner 一支，二分渲染失去意义。

## ④ SessionPage 回前台对账补拉（mobile/src/pages/SessionPage.tsx）
- **新增 `visibilitychange` 监听**——effect 注册 `document.addEventListener('visibilitychange', …)`，回前台（`document.visibilityState === 'visible'`）即 `void refetch()`，依赖数组 `[refetch]`（`refetch` 已 `useCallback` 稳定、不会因重渲染重建监听）
- **兑现 store 注释既有约定**——`mobile/src/store/remoteStore.ts` 的 `session.stream` 注释早写明「回前台由 refetch 收口」，SessionPage 此前漏接；推送只达在线 conn、后台期间错过的 `turnEnded`/`invalidate` 不会补发、流式累积在隐藏期也被跳过，回前台是唯一对账窗口
- **附带收益**——空列表「切走切回」也能自愈（多一个出口；与 `tailLoaded` 韧性 effect、回前台事件三路并行收口）
- **演进（2026-08-29 升级收口）**——单次脆弱 `refetch()` 已在 [04-108](04-108-mobile-foreground-sync-reconciliation.md) 升级为「8 次渐进重试等待网络恢复状态机（`syncForeground`）+ 顶部绝对定位微型悬浮胶囊 + 双轨 `visibilitychange`/`pageshow` 监听 + 连接恢复自动补偿」，彻底消除锁屏唤醒瞬间因网络未连接导致的静默失败与界面假死。

## ⑤ 推送断线后进行态残渣权威对账（mobile/src/store/remoteStore.ts）
- **新增 `stripStaleActivity(summaries, dispatching, streamBySession)` 共享函数**——以桌面 `session.list` 返回的权威 `SessionSummary.status` 为准，凡 `idle` / `error` / `closed` 的会话就地清除本地 `dispatching[id]` 与 `streamBySession[id]`；返回 `{}` 时不打 set（防无意义重渲），有变化时一次性 `set({ dispatching, streamBySession })`
- **三个入口同时挂上对账** —— ① `refreshAll()`（重连 / 首次 ready / `onPaired` / `session.listChanged` 推送共四条路径汇合点）；② `refreshSessions()`（session tab 切换回访）；③ `handleEvent('session.updated')` 内原有「防永远执行中」自愈扩到 stream 同步清理（`session.updated` 携带 `idle` / `error` / `closed` 也走清扫）
- **契约根因**——推送自愈（`session.dispatching: false` 与 `session.turnEnded`）只覆盖在线窗口；WebSocket 断线 / 手机后台期间丢掉这两类事件后再无任何收尾信号，全量刷新只更新了 `SessionSummary.status`、却不动 `dispatching` / `streamBySession`，导致 UI 永远 busy、Composer 按钮永远在「停止」态、连带本机队列派发被卡死。属「推送自愈只按在线窗口规划、未按『全量刷新同时承担对账职责』规划」的功能设计遗漏。实测 2026-08-26：桌面 07:26 已取消收尾、07:36 引擎挂起；手机 07:46 仍「启动中 + Working…」+ 队列图片永远派不出去
- **不动** —— 在线窗口事件链路（`session.dispatching` / `session.turnEnded` 直接 set）零变化；`invalidate` / `runtime` 推送维持原语义；不引入 per-session delta

## ⑥ 停止后宽限补派兑现「回合结束自动发送」承诺（mobile/src/pages/SessionPage.tsx）
- **原契约** —— `doSend` 失败回退路径显式 toast「已加入本机队列 · 回合结束自动发送」（`SessionPage.tsx:878`）；队列自动派发 effect 命中 `busy → !busy` 翻转时检测 `cancelSkipRef`，命中则跳过下一轮（同桌面「点过停止的会话不自动续跑排队」语义）
- **新契约** —— 用户取消回合 → **不立即续跑**（保留桌面语义）但 4s 宽限后补派一次：timeout 内若用户又发了新消息（`busy` 又回 true）/ 断连（`connState !== 'ready'`）/ 会话又进 `starting | running | awaiting`，则安全放弃、回到「等下一轮 busy→false 触发点」逻辑；timeout 触发时再 `dispatchHead` 队首，失败回插并 toast「队首发送失败，稍后重试」
- **契约根因** —— 原 `cancelSkipRef.current = false` 后只在下一次 busy→false 翻转触发派发，但用户取消回合后**会话已 idle**、永远没有下一次翻转，排队消息（典型：用户看到卡死补发一条「怎么不回复了」图片）被无限期搁置。属「跳过下一次派发漏规划『取消回合同样需兑现回合结束自动发送承诺』」的功能设计遗漏（承诺是产品文案明面语义、不是技术细节）
- **不动** —— `cancelSkipRef` 标记消费即清的语义保留；非取消场景（自然回合收尾）`dispatchHead(head)` 直发路径零变化；`enqueueLocal` / `enqueueTo` / `removeQueued` 队列操作零变化

## 验证
- `mobile/` 下 `npm run build` 通过：`tsc --noEmit -p tsconfig.json` 零类型错误 + vite build 输出 dist/
- 改动 = 3 个文件：
  - `mobile/src/pages/HomePage.tsx`（+`connDotView` 函数 + 顶部状态条拆分 + 头部注释更新）
  - `mobile/src/pages/SessionPage.tsx`（+`engineStarting` 派生 + 胶囊文案条件 + `tailLoaded` 状态 + 渲染二分 + 韧性 effect + visibility effect + 头部 JSDoc 注释同步 + 停止后 4s 宽限补派 effect + `cancelSkipRef` 注释扩）
  - `mobile/src/store/remoteStore.ts`（+`stripStaleActivity` 共享对账函数 + `refreshAll` / `refreshSessions` / `session.updated` 三入口挂对账 + 原「永远执行中」自愈扩到 stream 同步）
- 线上验证：bundle `index-JEj7FG0z.js` 内含 `stripStaleActivity` 注释串（启动中/Working…）+ 4s 宽限补派文案（队首发送失败）+ 排队承诺文案（回合结束自动发送）

> [← 返回总览](../index.md)