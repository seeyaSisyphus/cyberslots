# 4.82 手机端图片灯箱 · 首页驾驶舱同构 · 审批所属任务 · 已连接延迟

## 1. 概述与背景

把 2026-08-26 同批次的四个小型手机端能力收口为一个模块文档——前三个都属「桌面 / 总控台已有能力、手机端原缺；属功能设计遗漏补齐」，第四个是连接态 HUD 的小补丁：

1. **图片灯箱**：手机端附件缩略图、markdown 正文图、审批预览图原都无点开放大能力——桌面 `attachments.tsx` 的区域灯箱在手机屏小+触摸的形态下不适用，需要一个手机平台惯例的全屏沉浸查看。
2. **首页卡片 = 总控台同款驾驶舱**：桌面 §4.18 总控台有上下文占用环 / todo 进度 / 当前执行行三重卡片密度，手机 SessionCard 仅有标题一行——补齐让用户不进会话即可掌握进展。
3. **审批卡显示所属任务**：桌面审批卡天然在所属会话上下文中弹出（标题就在页头），手机端首页通知 tab 弹出的审批卡没有上下文，用户不知道是哪个会话的请求——补一个「所属任务」行。
4. **连接态显示延迟**：底部 nav 「已连接」字样只告知连接态、不告知连接质量——补 `device.ping` RTT 显示，远程办公到公司 host 时一眼能看出 NAT/中继是否顺畅。

四者各为小特性，但都属「手机端 UX 与桌面 / 总控台同构推进」同一主线，合写一个模块文档便于系统阅读（早前 §4-71~§4-77 也是一文档一特性，本轮算一次例外合并）。

---

## 2. 详细设计与实现

### ① 手机端图片灯箱（`mobile/src/components/Lightbox.tsx`）

桌面 `attachments.tsx` 的区域灯箱在触屏手机形态下不直接复用——手机屏小 + 触屏操作习惯（iOS 相册 / 微信均为全屏点按收起），做一个最小化的全屏沉浸查看。

- **`Lightbox` 组件契约**：
  - 入参 `{ src: string | null; onClose: () => void }` —— `null` 等价于不挂载；`src` 切到新 URL 时图片原地切换（`useRef` + `lastSrcRef` 兜底离场动画最后一帧续显，防硬切空图）。
  - 全屏黑遮罩 `rgba(0,0,0,0.88)` + 居中 `object-contain`（不裁切不糊缩，按原比例最大限度展示）+ 右上角 `✕` 关闭按钮（44×44px 触控热区）。
  - 点击任意区域关闭（遮罩 / 图片 / ✕ 都同一 `onClick`），无 Esc（手机无键盘）。
  - 进离场动画复用既有 `useEnterLeave(open, 180)`（`overlay-in/out` 遮罩淡入 + `pop-in/out` 图片 scale .94→1），与 §4-78 弹窗族同套动画系统。
  - 离场期 `pointer-events: none` 防误触落到底层。
- **三处接入**：
  - **输入框附件缩略图**（`SessionPage.tsx`）：原本 `h-14 w-14` 小图只是「看到我附了图」占位，现在 `onClick={() => setThumbZoom(im.previewUrl)}` 点开放大查看。
  - **用户气泡本机预览图 + markdown 正文图**（`MessageBubble.tsx`）：自绘图片 `onClick={() => setZoom(u)}`；md 正文图经新 `Md` 组件的 `onImage={(url) => setZoom(url)}` 接管（避免点击穿透到外层 `<a>` 跳转）。
  - **审批卡 browser/computer 截图**（`ApprovalCard ActionPreview`）：原本 `max-h-40 w-full rounded-lg` 单行缩放、字号小看不清目标区域，预览图加 `onClick` 后同款入灯箱放大。

### ② 首页卡片升级为总控台同款驾驶舱（`SessionCard.tsx` + 桌面 RPC `session.digests`）

补一条**只读投影 RPC** 让手机 SessionCard 拿到会话级上下文状态，零点显示。

- **桌面端投影**（`src/shared/remote.ts` + `src/main/remote/settingsProjection.ts`）：
  - 新增 `SessionDigest` 类型：`{ id, usage?: {used,size}, plan?: {done,total}, activity?: string }`，全部字段可缺省（无消息/无 usage 事件的会话不投影对应项，手机端按缺省隐藏）。
  - **`toSessionDigest(meta, msgs, usage)`** 纯函数派生：
    - `usage`：取 `RemoteService.buildRuntimeView(meta).usage`（Desktop runtime 缓存，direct usage.update 喂入；重启后首轮前缺省）。
    - `plan`：扫消息尾找最近 `kind === 'plan'` 消息取 `entries.filter(e=>e.status==='completed').length / entries.length`。
    - `activity`：`digestActivity(meta.status, !!meta.interrupted, msgs)` 按状态语义扫：
      - `running/starting` —— 最新 `tool_call.title` 或最近正文段首行（120 字截断）；
      - `awaiting` —— 最近 `ask_user.question`（160 字截断）；
      - `error` —— 最近 `error.text` 首行；
      - `interrupted` —— 最近的工具行 / 正文段 / 用户消息（重启后从水合历史兜底，重启前进行中被中断的场景也覆盖）；
      - `idle/closed` —— 最后一段成果正文前两行（160 字）。
    - 一律 `oneLine(text, 120|160)`：折换行空格、压多空。
- **桌面 RPC `session.digests`**（`src/main/remote/rpcHandler.ts`）：
  - 遍历可见会话，逐个 `toSessionDigest`。
  - **`messageStampForRemote(sid)`**（`SessionManager.ts`，`statSync(messagesFile).mtimeMs:size`）作为缓存签名：消息文件未变直接复用 digest 内存缓存，**零磁盘读取**（签名变化才重算 + 写入 `digestCache`，超 256 条按插入序淘汰最旧）。
  - 命中缓存也要刷新 usage（runtime 缓存不走磁盘，代价为零且随回合更新），其它字段按签名复用。
- **手机端接入**（`mobile/src/rpc/protocol.ts` + `remoteStore.ts` + `SessionCard.tsx`）：
  - `mobile/src/rpc/protocol.ts` 镜像 `SessionDigest` 类型（同构拷贝，注释明确指明「与桌面 `src/shared/remote.ts` SessionDigest 对齐」防漂移）。
  - `remoteStore`：
    - 状态加 `digests: Record<sessionId, SessionDigest>` + `refreshDigests()` action（拉一次并写入 dict；`session.digests` 在老桌面不存在静默降级 `try/catch`）。
    - `refreshAll` / `refreshSessions` 两处末尾调一次 `refreshDigests()`——与列表同轮，避免单独触发。
    - `handleEvent`：对高频到达事件 `session.updated` / `dispatching` / `turnEnded` 经 `scheduleDigestRefresh()`（**1.2s 防抖**，合并为单次 RPC）。该口径与桌面总控台 activity 节流同量级，不会因每 chunk 工具调用打高频 IPC。
  - `SessionCard` 渲染：
    - 当 `digest.activity` 存在：在标题行下方插入「正在做什么」一行——`busy`（starting/running/dispatching）且非 awaiting 时走双层流光 `activity-text` 样式（与桌面总控台 ActivityGroup 同款语义）；awaiting 走琥珀、error 红墨、interrupted/完成走弱墨。截断 `truncate` 保单行。
    - 当 `digest.usage` 存在：渲染 `MiniContextRing({ used, size })` ——桌面总控台 ContextRing 的内联版（>70% 琥珀 / >90% 红，inline-block 不弹卡）。
    - 当 `digest.plan` 存在：渲染 `PlanBar({ done, total })` ——等宽 n/m 进度条，圆点跟着完成度走。
  - 三者全缺省（旧桌面 / 无消息 / 无 usage / 无 plan）按旧样子收，不留空格。

### ③ ApprovalCard 显示所属会话

桌面审批卡天然在所属会话上下文中弹出（标题就在页头），手机端首页通知 tab 弹出的审批卡没有上下文——补一个「所属任务」行。

- **`ApprovalCard` 新增 `showSession?: boolean` 入参**（默认 true）：
  - `showSession=true`：卡片头部下渲染 `<div>{EngineIcon} {sessionTitle <-- delegesById(id) ?? id.slice(0,8)}</div>`，缺省/无会话时回退到短 id（与 `Sidebar` 的会话标题解析路径同源）。
  - `showSession=false`：省去该行——会话页内弹卡时本页 title 就在头部，不重复显示。
- 标题解析 `resolveSessionTitle(id)`：从当前 store `sessions` 找，找不到回退 `id.slice(0,8)`——**只显示，不外发标题/摘要等敏感字段**（与 §4-71 通知点击定位会话是同一个轻量约束）。
- **`SessionPage` 调用处**：`showSession={false}`（页内弹卡不重复）。

### ④ 手机端连接态显示 RTT 延迟（`mobile/src/rpc/client.ts` + `App.tsx`）

底部 nav 现在是「已连接 · 123ms」形式——一项小补丁。

- **`RpcClient`**：
  - 状态加 `latencyMs: number | null`；`setLatency(ms)` 派发给订阅者（`onLatency` callback）。
  - **`pingOnce()`** 利用 `device.ping` RPC 做 keepalive 同时测量：`t0 = performance.now()` → `call('device.ping')` → `latencyMs = round(now()-t0)`；失败累计 3 次才进入 `reconnecting` 兜底（与既有 keepalive 失败计数共用）。
  - **`startPing()`**：连接即测一次（不等首个间隔），随后 `setInterval(pingOnce, 20_000)` 周期刷新——比 60s 更密，兼顾 NAT 超时规避与延迟新鲜度。
  - 断线 / `pingFailures>=3`：`setLatency(null)`（底部隐藏延迟数字、回到「断线」字样）。
- **接线**：
  - `mobile/src/store/remoteStore.ts`：`latencyMs` 入 store 状态；`ensureClientWiring` 中 `client.onLatency((ms) => useRemoteStore.setState({ latencyMs: ms }))`。
  - `mobile/src/App.tsx`：`const latencyMs = useRemoteStore((s) => s.latencyMs)`；`connState === 'ready' && latencyMs != null` 时显示「已连接 · Nms」，否则只用「已连接」字样。

---

## 3. 性能优化补丁（不属于独立功能点，本节仅记录）

> 本节为「性能优化补丁」类改动，非功能新增，按项目文档惯例不单独成 §，记此备忘。

### ⑤ 桌面端引擎快照 SWR（`src/main/remote/rpcHandler.ts`）

「新建对话」每次打开都现探全部 7 引擎（kimi/codex spawn CLI `--version` + opencode/omp/claude/dsh 各读快照，Windows 上 spawn 是秒级重操作），原 10s 本地缓存过短且过期就同步等——两次连开即卡。

- **SWR 口径**：
  - 新鲜窗口 10s → **60s**（`ENGINES_SNAP_FRESH_MS = 60_000`），直接命中。
  - 过期也**立即返回旧值** + 后台单飞重探（下次请求即得新值）——可用性属弱一致数据，旧值无害。
  - `force=true` 才绕过缓存同步等全新结果。
- **单飞实现**（`startEngineSnapLoad`）：多个并发调用共享同一 Promise（`enginesLoading = p.finally(() => enginesLoading = null)`），失败同样传播但**不污染缓存**（`p.then` 内只写 `enginesCache`，失败分支不入）。
- 配套：手机侧用此 SWR 实现加成「过期也立即返回旧值」（§4-60 + §2 ② 与之叠加后 60s 内重开零 IPC；超过 60s 首次也只花一次往返 + 后台探测）。

### ⑥ 手机端新会话弹窗模块级缓存（`mobile/src/pages/HomePage.tsx`）

`createCache` 早前为组件局部 state —— 重挂载即丢；FAB 每次打开无条件重拉 `engine.listAvailable` + `project.list` + `workspace.list` 三个 RPC。

- **升级为模块级**（与组件 mount 无关）+ **TTL 60s**：
  - `createCacheFresh()` —— 过期判断。
  - `loadCreateData` 内：新鲜期 = 同步采用、零 RPC；过期 = 后台静默刷新（**有任何旧数据不显示 loading 占位**，完全空白才出 `BrandSpinner`；旧值先显示、新值到了无缝替换）。
  - 三个 `client.call` 都用 `.catch(() => undefined)` 不白转——桌面侧再错也不影响弹窗展示。
- **初值直接吃缓存**：`useState(() => createCache.engines ?? [])` —— 进页即有列表、不等 RPC。

两层叠加后：60s 内重复打开零开销；超窗后首次打开也只花一次 relay 往返（桌面回旧值），重探在后台完成后下次生效。

---

## 4. 变更清单

桌面：
- `src/shared/remote.ts` — 新增 `SessionDigest` 类型
- `src/main/remote/settingsProjection.ts` — 新增 `digestActivity` / `digestPlan` / `toSessionDigest` 纯函数
- `src/main/remote/rpcHandler.ts` — 新增 `session.digests` RPC + `digestCache`（mtime 签名缓存）；引擎快照 SWR
- `src/main/engine/SessionManager.ts` — 新增 `messageStampForRemote()` 方法

手机：
- `mobile/src/rpc/protocol.ts` — 镜像 `SessionDigest` 类型
- `mobile/src/rpc/client.ts` — `latencyMs` 字段 + `onLatency` + `pingOnce` / `startPing`
- `mobile/src/store/remoteStore.ts` — `digests` / `latencyMs` 状态 + `refreshDigests` + 事件驱动 1.2s 防抖
- `mobile/src/components/Lightbox.tsx` — 新文件（40 行）
- `mobile/src/components/MessageBubble.tsx` — 接入 Lightbox（乐观气泡预览图 + md 正文图）
- `mobile/src/components/ApprovalCard.tsx` — 头部所属会话行 + `showSession` 入参 + 预览图接入 Lightbox
- `mobile/src/components/SessionCard.tsx` — 接入 digest 三态渲染（activity / MiniContextRing / PlanBar）
- `mobile/src/pages/SessionPage.tsx` — 输入框缩略图接入 Lightbox + `showSession={false}`
- `mobile/src/pages/HomePage.tsx` — 模块级 `createCache` + TTL + 静默刷新 + 初值直接吃缓存
- `mobile/src/App.tsx` — `latencyMs` HUD 接入底部 nav
