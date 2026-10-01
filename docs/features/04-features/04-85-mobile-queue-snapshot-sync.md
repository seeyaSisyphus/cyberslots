# 4.85 跨端排队队列双向权威快照推送与实时对账 · 桌面队列 SSOT · steering 引导瞬态同构

## 1. 概述与背景

在 CyberSlots 的多端协同体系中，用户可以在桌面端与手机 PWA 端之间无缝切换。当会话处于忙碌状态（`running` / `starting` / `awaiting`）时，用户在手机端提交的消息会进入排队队列（outbox），并在回合结束后自动派发。

此前手机端排队消息机制存在跨端状态同步盲区：
- **单向委托缺乏全生命周期同步**：手机端通过 `session.enqueue` RPC 将排队消息委托给桌面端（标记 `synced: true` 镜像），但手机端撤销镜像主要依赖「回合结束后的落盘历史文本比对（`refetch`）」这一弱对账机制；
- **桌面队列操作对手机不可见**：当用户在桌面端对排队项进行**删除、编辑、拖拽重排**时，手机端完全无法感知，导致本地 `synced` 镜像永久残留或顺序错乱；
- **派发消费延迟反映**：桌面回合结束派发消费队首时，手机端必须等待整个新回合执行完、消息落盘后才能撤除本地镜像，无法在派发瞬间实时缩短队列；
- **Steer 引导状态缺乏瞬态指示**：当手机端或桌面端对排队项执行 `steer`（注入为正在运行回合的引导）后，手机端无法实时获知该消息是否已注入引擎，缺乏行内「引导中」瞬态指示，且需要等待整个回合结束才能移除该项。

### 根因分析（功能设计遗漏）

本问题非纯代码 bug，属于**跨端排队队列生命周期只按「单向委托入队 + 回合结束文本比对弱对账」粗粒度规划，遗漏了「桌面队列作为唯一权威 SSOT 的双向快照推送与全生命周期实时对账通道」**的功能设计遗漏收口。

---

## 2. 架构设计：桌面队列 SSOT 与双向快照对账体系

```
┌───────────────────────────────────────────────────────────────────────────┐
│                           桌面端 (CyberSlots Desktop)                      │
│                                                                           │
│   useChatStore (queues 变更)                                              │
│   ├── 本地增删改 / 拖拽重排                                                │
│   ├── 派发消费队首 / user.echo 消费                                        │
│   └── steer 确认注入                                                      │
│        │                                                                  │
│        ▼ (150ms 防抖投影)                                                 │
│   flushQueueSync() ─────────────────────────────┐                         │
│        │                                        │                         │
│        ▼ IPC (remote:queue-sync, fire-and-forget)                         │
│   RemoteService (queueMirror 内存镜像)           │                         │
│   ├── 维护 per-session 排队快照                 │                         │
│   └── 广播推送 (session.queued)                 │                         │
│        │                                        │                         │
└────────┼────────────────────────────────────────┼─────────────────────────┘
         │                                        │
         │ (WSS 广播 / RPC)                       │ (启动水合预热)
         ▼                                        ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                           手机端 (Mobile PWA)                              │
│                                                                           │
│   SessionPage (进页 / 切会话) ───[session.getQueued RPC]───> RpcHandler  │
│        │                                                         │        │
│        │                                    (返回当前排队快照) ◄────┘        │
│        ▼                                                                  │
│   useRemoteStore.applyQueuedSnapshot(sessionId, items)                    │
│   ├── 保留本机未委托条目 (!synced)                                         │
│   ├── 整体替换已委托镜像 (synced: true)                                   │
│   └── 继承旧条目 createdAt (保持 60s 历史对账窗口)                        │
│        │                                                                  │
│        ▼                                                                  │
│   SessionPage TopRails 排队条卡                                           │
│   ├── 删除 / 编辑 / 拖拽 ── 实时与桌面对齐                                 │
│   ├── 派发消费 ── 实时缩短                                                │
│   └── steering: true ── 行内渲染 <BrandSpinner size={11} /> 引导中         │
└───────────────────────────────────────────────────────────────────────────┘
```

### 核心设计原则

1. **桌面队列是唯一权威（Single Source of Truth, SSOT）**：
   - 排队消息的最终派发、顺序调整、steer 注入与取消均由桌面端决定；
   - 手机端委托成功的条目以桌面端下发的快照为绝对基准。
2. **轻量化投影与隐私安全**：
   - 跨端下发的 `RemoteQueuedItem` 仅包含 `{ id, text, imageCount, steering }`；
   - 图片附件仅包含数量统计（`imageCount`），二进制字节不出主机，确保安全与低网络负载。
3. **推拉结合的双重对账保障**：
   - **主动推送（Push）**：桌面队列任何变更（增删改、排序、派发、steer），经 150ms 防抖广播 `session.queued` 事件实时同步至手机端；
   - **被动拉取（Pull）**：手机端在进入会话页或切换会话时，主动调用 `session.getQueued` RPC 获取最新快照进行冷启动对账，老版本桌面无该 RPC 时静默降级。
4. **本地未委托隔离保护**：
   - 手机端在离线或网络故障时产生的本地未委托排队项（`!synced`）在对账时完整保留，不被桌面快照冲掉。

---

## 3. 详细设计与实现

### ① 协议与数据结构同构定义（`shared/remote.ts` / `mobile/src/rpc/protocol.ts`）

定义双端同构的排队投影模型与通道：

```ts
/** 桌面排队队列外发投影（session.queued 推送 / session.getQueued 拉取）：
 *  手机端 synced 镜像的权威数据源 —— 桌面队列是唯一权威，派发/删除/编辑/
 *  拖拽/steer 确认全部经快照推送实时到达手机。附件只给数量（图片字节不出主机）。 */
export interface RemoteQueuedItem {
  id: string;
  text: string;
  imageCount?: number;
  /** 引导已注入、等待引擎消费（user.echo）——手机行内显示「引导中」。 */
  steering?: boolean;
}
```

- **IPC 通道**（`src/shared/ipc.ts` / `src/preload/index.ts`）：
  - `remoteQueueSync: 'remote:queue-sync'`：渲染层向主进程推送队列全量快照（fire-and-forget，`send` 无应答）。
- **RPC 通道**（`src/main/remote/rpcHandler.ts`）：
  - `session.getQueued`：入参 `{ sessionId: string }`，返回 `{ sessionId: string; items: RemoteQueuedItem[] }`。
- **推送事件**（`src/main/remote/remoteService.ts`）：
  - `session.queued`：携带 `{ sessionId: string; items: RemoteQueuedItem[] }` 广播至手机端。

### ② 桌面渲染层快照推送广播（`src/renderer/src/store/chatStore.ts`）

1. **防抖全量投影**：
   ```ts
   const QUEUE_SYNC_DEBOUNCE = 150;
   let queueSyncTimer: ReturnType<typeof setTimeout> | undefined;

   function flushQueueSync(get: () => ChatState): void {
     clearTimeout(queueSyncTimer);
     queueSyncTimer = undefined;
     const { queues } = get();
     const entries: Array<{ sessionId: string; items: RemoteQueuedItem[] }> = [];
     for (const [sid, items] of Object.entries(queues)) {
       if (!items?.length) {
         entries.push({ sessionId: sid, items: [] });
         continue;
       }
       entries.push({
         sessionId: sid,
         items: items.map((q) => ({
           id: q.id,
           text: q.text,
           imageCount: q.images?.length ? q.images.length : undefined,
           steering: q.steering ? true : undefined,
         })),
       });
     }
     window.cyberslots.remoteQueueSync(entries);
   }
   ```
2. **状态订阅与启动水合预热**：
   - 启动时从持久化存储（`outbox.json`）恢复队列后，立即调用 `flushQueueSync(get)` 全量预热主进程镜像；
   - 订阅 `useChatStore`，在 `queues` 引用发生任何变动时（增删改、拖拽、消费、steer 注入）自动触发 150ms 防抖同步。
3. **同源 ID 贯通**：
   - 手机端远程入队时传入由手机生成的 `id`，桌面 `enqueueTo` 在 `extra.id` 存在时直接沿用，确保两端对同一排队项具备完全一致的唯一标识。

### ③ 主进程中转与镜像维护（`src/main/remote/`）

1. **镜像维护与事件广播（`remoteService.ts` / `remoteIpc.ts`）**：
   - `remoteIpc.ts` 接收渲染层 `IPC.remoteQueueSync` 事件，转发调用 `service.handleQueuesSync(entries)`；
   - `remoteService.ts` 维护内存映射 `queueMirror = new Map<string, RemoteQueuedItem[]>()`；
   - 遍历条目更新镜像，并向在线手机端广播 `session.queued` 事件；
   - 在会话台账清理（`session.metas` 变更）时，自动清理已删除会话在 `queueMirror` 中的孤儿缓存。
2. **拉取 RPC 处理（`rpcHandler.ts`）**：
   - 注册并实现 `session.getQueued`，从 `deps.remote.getQueuedMirror(meta.id)` 快速返回当前排队快照。

### ④ 手机端权威对账与瞬态展现（`mobile/src/`）

1. **状态库权威对账（`mobile/src/store/remoteStore.ts`）**：
   ```ts
   applyQueuedSnapshot: (sessionId, items) => {
     const prev = get().queues[sessionId] ?? [];
     // 本机未委托条目保留原位；synced 段整体替换为桌面投影
     const locals = prev.filter((q) => !q.synced);
     const projected: QueuedMessage[] = items.map((it) => {
       const old = prev.find((q) => q.id === it.id);
       return {
         id: it.id,
         text: it.text,
         createdAt: old?.createdAt ?? Date.now(),
         imageCount: it.imageCount,
         steering: it.steering,
         synced: true,
       };
     });
     set({ queues: { ...get().queues, [sessionId]: [...locals, ...projected] } });
   }
   ```
   - 监听 WebSocket 下发的 `session.queued` 事件，自动调用 `applyQueuedSnapshot` 更新视图。
2. **进页冷启动拉取对账（`mobile/src/pages/SessionPage.tsx`）**：
   - 会话页面挂载与切换会话时，主动调用 `client.call('session.getQueued', { sessionId })` 补齐对账，消除后台离线期间丢失推送可能导致的队列残留。
3. **Steering 瞬态指示与行内同构（`mobile/src/pages/SessionPage.tsx`）**：
   - 队列明细行监听 `steeringId === q.id || q.steering === true`；
   - 当桌面确认将该排队消息注入为引导后，行内立即由普通文本切换为高亮 `<BrandSpinner size={11} /> 引导中` 动画；
   - 引擎消费（`user.echo`）后桌面队列移除该项，手机端随推送自动平滑卸载。


### ⑤ 手机端新建会话首条消息直发与 starting 态排队派发闭环（2026-08-29 追加，状态机与功能设计遗漏收口）

- **背景与根因**：
  用户反馈手机端新建会话后发送第一条提问长时间卡住或失败。排查发现：
  1. 手机端 `SessionPage.tsx` 与桌面 RPC `rpcHandler.ts` 的 `sessionSend` 之前将 `starting` 误判为 busy，在新建会话后台启动期发送消息时强制拦截并转入桌面排队队列（`session.enqueue`）；
  2. 桌面端队列自动派发（`dispatchNextQueued`）此前仅挂载在 `turn.ended`（回合结束）、undo 回退、goal 达成等执行边界；新建会话未执行过任何回合，引擎后台冷启动完成（`starting → idle`）后缺失队列派发触发点，导致首条提问无限期滞留在 outbox 中；
  3. 90s 超时或网络抖动后手机端转本地队列再次重发，造成卡顿或失败假象。
- **落地收口三件套**：
  1. **服务端放行 starting 态直发**（`src/main/remote/rpcHandler.ts`）：`sessionSend` 的 busy 预检规则调整为仅拦截 `running / awaiting`，放行 `starting` 态直接投递；底层 `SessionManager.prompt()` 内置 `ensureRuntime` 会在引擎启动完成后自动投递，与桌面端 Composer 行为同构；
  2. **手机端 starting 态直接发送**（`mobile/src/pages/SessionPage.tsx`）：当会话为 `starting` 且无投递在途时直接调用 `session.send`，不再转桌面排队队列；
  3. **桌面端 starting → idle 状态流转主动派发**（`src/renderer/src/store/chatStore.ts`）：在 `session.status` 事件处理中，若检测到会话由 `starting` 转为 `idle`，立即触发 `dispatchNextQueued(sessionId)`，对齐状态机触发闭环，同时为旧版本排入的滞留消息提供兜底派发能力。

### ⑥ 移动端不支持 steer 引擎能力短路与 'head' 状态权威收敛（2026-10-01 追加，双端行为对齐与状态机收口）

- **背景与根因**：
  用户反馈在不支持即时引导（steer）的引擎（如 claude / opencode / omp / kimi ACP）上，桌面端点击队列 steer 会如实提示「当前引擎不支持即时引导；已在队首，本轮结束后自动发送」，而手机端点击后却一直显示「引导中…」动画。排查发现两处缺陷：
  1. **手机端缺乏前置能力短路与 `else` 分支丢失**：`mobile/src/pages/SessionPage.tsx` 的 `steerQueuedItem` 在点击时未前置检查会话能力的 `steer` 位，直接设置 `steeringId` 并置位 `setQueuedSteering(true)`；且历史提交中处理 `session.steerQueued` 返回结果时意外删除了 `else` 分支，当主进程 RPC 返回 `steered: false` 时无任何处理，导致本地项永久停在「引导中…」；
  2. **桌面端 `head` 结局快照推送缺席**：对于已委托桌面的 `synced` 队列项，当条目已在队首时桌面 `steerQueued` 返回 `'head'`，此时队列数组无变动不会触发 `useChatStore` 订阅推送，导致手机端此前乐观打上的 `steering` 标记无法被收敛清除。
- **落地收口三件套**：
  1. **前置能力短路与插队提示同构**（`mobile/src/pages/SessionPage.tsx`）：在 `runtime.capabilities.steer === false` 且会话忙碌时，不置位 `steering` 标记，直接执行队首插队逻辑（`moveQueued`，`synced` 项调用 `session.moveQueued` 同步桌面），并按是否已在队首分流 Toast 提示，完全对齐桌面文案；
  2. **恢复本机项 `steered: false` 分流处理**（`mobile/src/pages/SessionPage.tsx`）：当引擎拒绝注入时，即刻清除 `steering` 标记，并插队队首展示提示；
  3. **桌面端 `head` 状态显式快照同步**（`src/renderer/src/store/chatStore.ts`）：在 `steerQueued` 返回 `'head'` 时主动触发 `scheduleQueueSync(get)`，确保手机端乐观标记在权威快照中收敛清除。
---

## 4. 关键改动文件清单

| 模块 | 文件 | 职责说明 |
|---|---|---|
| 共享协议 | `src/shared/remote.ts` | 定义 `RemoteQueuedItem` 投影类型 |
| 共享 IPC | `src/shared/ipc.ts` | 声明 `IPC.remoteQueueSync` 及 API 契约 |
| 渲染桥接 | `src/preload/index.ts` | 暴露 `window.cyberslots.remoteQueueSync` 安全调用 |
| 桌面渲染层 | `src/renderer/src/store/chatStore.ts` | 队列变更订阅、150ms 防抖全量推送、启动水合镜像预热、同源 ID 入队 |
| 主进程 IPC | `src/main/remote/remoteIpc.ts` | 监听 `IPC.remoteQueueSync` 并交由服务层处理 |
| 主进程服务 | `src/main/remote/remoteService.ts` | 维护 `queueMirror` 内存缓存、广播 `session.queued`、清理孤儿缓存 |
| 主进程 RPC | `src/main/remote/rpcHandler.ts` | 注册并实现 `session.getQueued` RPC 处理器 |
| 手机端协议 | `mobile/src/rpc/protocol.ts` | 镜像定义 `RemoteQueuedItem` 类型 |
| 手机端状态 | `mobile/src/store/remoteStore.ts` | 实现 `applyQueuedSnapshot` 对账逻辑、接入 `session.queued` 事件 |
| 手机端视图 | `mobile/src/pages/SessionPage.tsx` | 进页调用 `session.getQueued` 初始对账、行内 `steering` 引导中瞬态展示 |

---

## 5. 验证与测试

1. **类型检查与编译构建**：
   - 执行 `npm run typecheck:web`：通过，前端 TypeScript 零类型错误；
   - 执行 `mobile/` 独立构建：`npm run build`（`tsc --noEmit -p tsconfig.json && vite build`）通过，313 模块打包 0 错误；
   - 主进程及共享类型检查一致性验证通过。
2. **跨端行为实测验证**：
   - **实时删除/编辑同步**：在桌面端删除或编辑排队项，手机端排队列表在 150ms 内实时同步更新/消失，无残影；
   - **实时排序同步**：在桌面端拖拽调整排队顺序，手机端列表顺序实时跟随重排；
   - **派发即时响应**：桌面回合结束派发队首消息时，手机端排队数量即刻减 1，不再卡至下回合结束；
   - **引导中（Steering）瞬态**：在手机端或桌面端点击引导，手机端排队行立即切换为「✦✦✦ 引导中」动画，引擎确认消费后自动消除；
   - **离线与切页对账**：手机端断线重连或重新进入会话页时，主动调用 `session.getQueued` 恢复权威队列，杜绝本地脏数据。

---

> [← 返回总览](../index.md)
