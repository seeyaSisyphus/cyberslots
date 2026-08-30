# 04-107 · 手机端新建会话即时渲染与排队直发性能优化

> **模块**：移动端（PWA `mobile/`） / 远程控制 RPC 交互 / 队列与发送状态机  
> **归属**：[04-53 移动端 PWA 远程控制](04-53-mobile-pwa-remote-control.md) · [04-85 跨端排队队列双向快照同步](04-85-mobile-queue-snapshot-sync.md) · [04-61 移动端新建会话弹窗](04-61-mobile-new-session-sheet.md)  
> **日期**：2026-08-29  
> **状态**：已落地（as-built）

---

## 1. 背景与用户诉求

在手机端 PWA（`mobile/`）远程控制桌面 CyberSlots 交互中，随着日常高频使用，暴露了以下四处关键体验瓶颈与时序滞留缺陷：

1. **新建会话二次往返与白屏等候**：
   - 手机端发起 `session.create` 后，此前桌面仅返回 `{ sessionId }` 字符串；
   - 手机端拿到 ID 后无法立即渲染会话详情页，必须在后台发起二次 `session.list` RPC 往返以获取会话的元数据（`SessionSummary`），导致会话切换存在明显白屏等候或短暂卡在「正在同步会话…」；
   - 同时，桌面端在远程建会话后依赖 `persistMetas` 200ms 防抖落盘才触发 `onMetasChanged`，导致桌面侧栏与托盘存在视觉延迟。
2. **新建后首条消息滞留排队队列（starting 误判 busy）**：
   - 新建会话创建完成后，引擎处于冷启动握手阶段（`session.status === 'starting'`）；
   - 此前手机端发送入口直接使用广义 `busy`（包含 `starting`）作为入队判据，导致用户在新建会话后快速输入发送的第一条消息被误判为「忙碌中」并折入排队队列（`session.enqueue`）；
   - 然而新建会话的冷启动并没有回合结束（`turn.ended`）事件触发点，导致首条消息一直卡在手机/桌面队列中，必须等待引擎完全 idle 才有机会派发，产生极长等待。
3. **排队消息上屏延迟与 ID 抖动重挂载**：
   - 排队消息此前需要等待 `session.enqueue` RPC 往返成功后才上屏；
   - 手机端生成的临时 ID 与桌面端分配的队列项 ID 不一致，导致随后桌面广播 `session.queued` 快照时发生整行销毁重挂载，产生视觉闪烁；
   - 连续快速点击发送按钮缺乏在途锁保护，容易产生重复排队项。
4. **多图附件串行写盘拖慢响应**：
   - 桌面端 `saveRemoteAttachments` 此前使用 `for ... of` 串行 `await writeFile` 落盘，多图上传时写盘耗时线性累加，直接拉长了 `session.send` 与 `session.enqueue` 的 RPC 响应时间。

---

## 2. 根因分析与黄金判据

- **根因分析**：
  1. **新建会话协议回执不完整**：`session.create` 仅返回了会话 ID，未将新建成功的权威快照数据直接随响应回传给调用方；
  2. **忙碌排队边界与桌面服务端语义脱节**：服务端的 `SessionManager.prompt()` 本身具备在引擎启动期（`starting`）等待引擎握手就绪后自动投递的能力；手机端将 `starting` 误判为排队忙碌，强行将启动期直发折入等待队列；
  3. **排队交互未按乐观更新与同源 ID 规划**：未采用「点击即上屏」的乐观入列机制，且两端 ID 独立生成导致快照对账无法原地复用；
  4. **文件 I/O 缺乏并发优化**：多图落盘串行阻塞了 Node.js 异步事件循环。
- **黄金判据**：属于**移动端远程新建会话与发送排队链路性能与状态机设计遗漏补齐**，必须作为完整功能特性记入文档体系。

---

## 3. 架构与数据流

```mermaid
sequenceDiagram
    autonumber
    participant Mobile as 手机 PWA (HomePage / SessionPage)
    participant RPC as 桌面 RPC 接口 (rpcHandler.ts)
    participant SessionMgr as 桌面主进程 (SessionManager)
    participant Disk as 桌面本地磁盘 / 侧栏

    Note over Mobile,Disk: 流程 1：新建会话免二次往返
    Mobile->>RPC: session.create({ engineId, cwd, ... })
    RPC->>SessionMgr: create(...)
    SessionMgr->>Disk: notifyMetasChanged() (侧栏立即显现)
    RPC->>RPC: toSessionSummary(created)
    RPC-->>Mobile: { sessionId, session: SessionSummary } (带回全量投影)
    Mobile->>Mobile: upsertSession(session) 本地就地更新
    Mobile->>Mobile: 跳转 #session/:id (首帧立即可见可发)

    Note over Mobile,Disk: 流程 2：starting 启动态直发与自动投递
    Mobile->>Mobile: queueBusy 判定 (running/awaiting/dispatching 为 true, starting 为 false)
    Mobile->>RPC: session.send({ sessionId, text, ... }) (直发而非入列)
    RPC->>SessionMgr: prompt(...) (后台等待引擎启动就绪后自动投递)

    Note over Mobile,Disk: 流程 3：排队消息乐观上屏 + 同源 ID 对账
    Mobile->>Mobile: clientId = crypto.randomUUID()
    Mobile->>Mobile: enqueueTo(sessionId, { id: clientId, text, synced: true }) 乐观上屏
    Mobile->>RPC: session.enqueue({ sessionId, text, clientId, ... })
    RPC->>Disk: saveRemoteAttachments (Promise.all 并行落盘)
    SessionMgr-->>Mobile: session.queued 推送 (带相同 clientId，原地对账不闪烁)
```

---

## 4. 落地设计与实现细节

### 4.1 新建会话即时快照回传与免二次往返

1. **协议扩展**（`mobile/src/rpc/protocol.ts` / `src/main/remote/rpcHandler.ts`）：
   - `SessionCreateResult` 接口扩展为 `{ sessionId: string; session?: SessionSummary }`；
   - `rpcHandler.ts` 中的 `sessionCreate` 在创建成功后直接调用 `toSessionSummary(created)` 构造完整投影随响应回传；
2. **桌面主进程即时通知**（`src/main/engine/SessionManager.ts` / `src/main/remote/rpcHandler.ts`）：
   - `SessionManager` 暴露 `notifyMetasChanged()`，新建会话后立即调用 `this.emitMetasChanged()`，桌面侧栏与托盘不等 200ms 防抖落盘即可立即感知新会话；
   - 同步调用 `this.deps.service.push('session.updated', session)` 实时广播给其他在线手机客户端；
3. **手机端就地插入与零等待跳转**（`mobile/src/store/remoteStore.ts` / `mobile/src/pages/HomePage.tsx`）：
   - `remoteStore.ts` 新增 `upsertSession(summary: SessionSummary)`，直接更新本地 `sessions` 列表；
   - `HomePage.tsx` 在 `session.create` 成功后先执行 `upsertSession(r.session)`，再切换路由 `#session/${r.sessionId}`；
   - `SessionPage.tsx` 挂载的首帧即拥有完整的会话元数据（标题、模型、工作区等），无需等待 `session.list` 二次往返即可直接渲染并允许输入。

### 4.2 starting 启动态直发与后台自动投递

1. **精确忙碌边界判定（`queueBusy`）**（`mobile/src/pages/SessionPage.tsx`）：
   - 新增 `queueBusy = !!session && (session.status === 'running' || session.status === 'awaiting' || !!dispatching[sessionId])`；
   - 严格将 `session.status === 'starting'`（引擎冷启动中）排除在排队忙碌之外；
2. **直发自动投递机制**：
   - 新建会话在 `starting` 状态下发送消息直接走 `session.send`，由桌面服务端的 `SessionManager.prompt` 在后台等待引擎初始化完成后自动投递，彻底消除首条消息滞留队列的问题；
3. **输入框占位符与图标精准解耦**：
   - `queueBusy` 态：显示「执行中…（发送即排队）」+ 时钟排队图标；
   - 纯 `busy`（starting 启动中）态：显示「引擎启动中…（发送后自动投递）」+ 发送纸飞机图标；
4. **超时收紧与幂等防重**（`mobile/src/rpc/client.ts`）：
   - `session.send` 基础超时从 90s 收紧至 15s（桌面已即时应答），网络异常时手机端可更快降级至本机队列，并由同 nonce 去重机制保证幂等不重复投递。

### 4.3 排队消息乐观上屏 + 同源 ID 对账 + 防连点

1. **乐观入列（Optimistic Enqueue）**（`mobile/src/pages/SessionPage.tsx`）：
   - 用户点击排队按钮时，先调用 `enqueueTo` 乐观上屏并清空输入框与选图，不等 `session.enqueue` RPC 返回；
   - 若 RPC 失败，再撤下乐观镜像并根据错误码优雅降级（4005 刚好空闲则自动直发，4003/4009 恢复输入框并 toast，老桌面无该 RPC 则转入持久化本机队列）；
2. **同源 ID 对账（Same-Source ID）**：
   - 手机端在入队前生成 `clientId = crypto.randomUUID()` 传给桌面 `session.enqueue`；
   - 桌面队列项直接沿用该 ID，随后桌面向手机推送 `session.queued` 快照时按 ID 原地匹配对账，消除整行销毁重挂载的视觉闪烁；
3. **在途防重锁（`enqueuing`）**：
   - 引入 `enqueuing` 锁与状态控制，排队请求在途期间禁用发送按钮，防止快速连续点击产生重复排队条目。

### 4.4 桌面附件落盘并行化（`Promise.all`）

在 `src/main/remote/attachmentStore.ts` 中：
- `saveRemoteAttachments` 将多图串行写入重构为 `await Promise.all(...)` 并行落盘；
- 多张图片附件落盘耗时从 $O(N)$ 线性累加缩减为 $O(1)$ 单图基准耗时，大幅缩短带附件发送与排队的 RPC 等待时间。

---

## 5. 验证与测试

1. **类型检查与编译构建**：
   - 桌面端：`npm run typecheck`（`typecheck:node` + `typecheck:web`）零错误通过；
   - 移动端：`npx tsc --noEmit -p mobile/tsconfig.json` 与 `npm --prefix mobile run build` 零警告零错误通过；
   - 生产打包：`npm run build` 全模块编译构建顺利完成。
2. **自动化测试**：
   - 运行 `npx vitest run src/main/remote`，8 个测试套件（28 个用例）全部 PASS；
   - 运行 `npm test`，全量 123 个测试套件（1215 个用例）全部绿灯 PASS。
