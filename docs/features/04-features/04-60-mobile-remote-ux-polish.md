# 4.60 手机端远程控制 UX 收口（连接态四态着色 + 会话胶囊 启动中/执行中 二分 + 会话页空状态引导 + 回前台对账补拉）
> 用户首启手机端 + 桌面切引擎时反馈「状态条小圆点永远是灰色的」「手机点开会话那个『执行中』看着怪怪的 —— 引擎明明还没起来」+ 后续「手机端新建的对话一直显示加载中」。根因非纯代码 bug，是「手机端端口 ChatView 时丢了四类桌面既定语义」的功能设计遗漏收口：① `ClientState` 四态（`ready` / `connecting` / `authenticating`+`reconnecting` / `disconnected`）的视觉信号在端口侧被压成同色灰字，且 `disconnected` 被错桶到「连接中…」与 `connecting` 同标签；② 桌面 `ChatView` 用 `workspaceBusyReason: 'starting' | 'running' | 'awaiting' | null` 三态区分 `slotBusyStarting` / `slotBusy` 文案，手机端 `SessionPage` 头部胶囊把 busy 一律写死「执行中」；③ 桌面 `ChatView` 早就有 `chatFirstMessage`「发送第一条消息开始对话」空态引导、`chatStartingBanner`「引擎后台启动中，可直接发送消息」starting 态文案，手机端 SessionPage 把 `items.length === 0` 一律画成 `BrandSpinner`「正在加载…」，新建会话零消息就永远停在加载态；④ `mobile/src/store/remoteStore.ts` 的 `session.stream` 注释早约定「回前台由 refetch 收口」，但 SessionPage 始终未兑现该约定（WebSocket 推送只达在线 conn，后台期间错过的 `turnEnded`/`invalidate` 事件不会补发、回前台是唯一对账窗口）。

## ① HomePage 连接态四点四色（mobile/src/pages/HomePage.tsx）
- **新增 `connDotView(connState)`** —— 四态返回 `{ glyph, color, label, breathing? }`：
  - `ready` → `●` 实心 + `var(--ok)` + 「已连接」
  - `reconnecting` → `◌` 空心 + `var(--warn)` + 「重连中…」 + `breathe` 类复用
  - `connecting`/`authenticating`（兜底）→ `◌` 空心 + `var(--ink-faint)` + 「连接中…」
  - `disconnected` → `○` 空心 + `var(--err)` + 「未连接」（此前被错桶为「连接中…」，一并修正）
- **DOM 拆分**：状态条 `<span>` 拆出独立 `<span style={{color: connView.color}} className={connView.breathing ? 'breathe' : undefined}>{glyph}</span>`，颜色不再被外层 ink-faint 文字色继承污染；`breathing` 仅重连态挂 `.breathe` 类复用全应用呼吸动画
- **不动**：文字部分仍走 ink-faint；位置/字号/与右侧「＋ 新对话」按钮布局零变化

## ② SessionPage busy 胶囊 启动中/执行中 二分（mobile/src/pages/SessionPage.tsx）
- **新增派生量 `engineStarting`**：`sending || (session.status === 'starting' || dispatching[sessionId])` —— 引擎握手或消息投递在途归「启动中」；真正跑回合（`running`/`awaiting`）归「执行中」
- **胶囊文案切换**：头部 busy 胶囊从写死 `BrandSpinner + 执行中` 改为 `{engineStarting ? '启动中' : '执行中'}`；同桌面 ChatView `workspaceBusyReason` 三态口径
- **不动**：`busy` / `turnBusy` / `inFlight` 三个判定本身不变（继续作为中止按钮 / Composer disabled 等下游消费）；`StatusBadge` 图标层在 running/starting 同显 BrandSpinner 是 SSOT 同款（与桌面一致），此处只在文案层区分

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

## 验证
- `mobile/` 下 `npm run build` 通过：`tsc --noEmit -p tsconfig.json` 零类型错误 + vite build 输出 dist/
- 改动 = 2 个文件：
  - `mobile/src/pages/HomePage.tsx`（+`connDotView` 函数 + 顶部状态条拆分 + 头部注释更新）
  - `mobile/src/pages/SessionPage.tsx`（+`engineStarting` 派生 + 胶囊文案条件 + `tailLoaded` 状态 + 渲染二分 + 韧性 effect + visibility effect + 头部 JSDoc 注释同步）

> [← 返回总览](../index.md)