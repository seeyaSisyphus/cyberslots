# 4.292 主进程权威消息库与增量日志落盘重构（根除渲染层卡顿致落盘停摆与消息截断 · 纯函数折叠与 ops 视图驱动 · 内存直出加速手机端读取）

## 现象与根因

用户附手机端会话截图提问：「为何每次遇到`就截断了，你看这个对话结尾，后面内容被截断了」。截图显示长文本在一条反引号代码标识后戛然而止，后续总结段落完全消失。

### 1. 深度对账与真机排查

经检索历史会话文件（`userData/messages/*.json`）与引擎原始 CLI 报文记录（`~/.claude/projects/.../*.jsonl`），发现「截断」表象实际源于两类完全不同的历史阶段：

1. **历史会话（2026-09-13 ~ 2026-09-18）**：
   - 会话 `d3018d31`、`b540fad4` 等出现内容断在行内反引号后。
   - 经查为旧版 `thinkSplitter` 思考流分流器的历史缺陷：当模型讨论 `<think>` 标签并输出行内代码 `` `<think>` `` 时，分流器误将标签判定为推理开标签，吞掉了反引号之后的整段正文并将其归入折叠思考块中。该问题已于 2026-09-18 修复并在 2026-09-20 15:28 构建的客户端包中生效。
2. **近期长会话（2026-09-20 `efd856bf`「引擎代码复用round2」与 `26b6e60a`「公共可复用模块提取」）**：
   - 引擎 CLI 本地转录逐字节对账证实：模型均**完整产出全文**（分别为 1482 字符与 1534 字符）且以 `end_turn` 正常收尾。
   - 但本地落盘文件（`messages/<id>.json`）却均死锁在流式中间状态（分别停在第 970 字符的反引号处及第 1206 字符的破折号处），且该回合丢失了 `turn_end` 统计记录。
   - 切点落在反引号或列表符号纯属巧合，本质是**最后一次成功落盘时的流式断点**。

### 2. 根因分析：渲染层承担持久化权威的架构缺陷

深层追踪暴露了既有架构的三大结构性缺陷：

1. **渲染层承担消息持久化权威责任**：
   - 既有链路中，主进程仅充当事件中继管道；引擎事件通过 `forward()` 发往渲染层，渲染层 `chatStore` 在视图侧通过 `foldMessage` 维护消息数组，并通过 `schedulePersist` 防抖定时器（400ms~2s）将整个消息数组通过 `sessionMessagesSave` IPC 回传主进程写入磁盘。
   - 渲染层作为 UI 进程，面临高负载渲染、垃圾回收（GC）、窗口最小化节流、窗口重载甚至假死卡顿等情况。一旦渲染进程事件循环停顿，全量消息落盘即刻停摆，导致磁盘数据长期停留在中间快照。
2. **全量写与全量读放大**：
   - 随着对话推进，长会话消息数超 3000 条，单文件体积达 18.6MB。
   - 流式期间每隔 400ms~2s 就触发一次 18.6MB 结构化克隆（Structured Clone）+ IPC 序列化 + 主进程 `JSON.stringify` + tmp 写入 + rename 覆盖，同时同步触发全量用量重扫（`extractUsageRows`）。
   - 手机端 `session.getMessagesTail` 轮询时，主进程每次都同步整读 18.6MB 磁盘文件并执行 `JSON.parse`，每次阻塞主线程事件循环长达 200ms。
3. **双写者竞争与多端修补漏洞**：
   - 主进程直写动作（系统公告、审批状态回填、提问级回退 undo、计划标记）与渲染层全量防抖回写互相覆盖，曾导致多次「旧内存覆盖磁盘新状态」事故，不得不依赖 4 个专用 IPC 事件做内存回声修补。

---

## 架构重构与核心落地

本重构实施了**消息持久化权威自渲染层全面移交主进程**的彻底架构重构：

```
[引擎事件 EngineEvent] 
       │
       ▼
SessionManager.forward()  ───► 【主进程权威 MessageStore】 (内存权威 + 增量 Journal + 降频快照)
       │                               ▲               │
       │ (带增量 ops & digest)         │ (直写落库)    ▼ (内存直出，零读盘)
       ▼                               │           手机端 RPC / 搜索 / 用量
渲染层 chatStore (纯视图)  ─────────────┘
  (applyOpsTolerant 应用，永不写盘)
```

### ① 消息折叠唯一真源（`src/shared/messageFold.ts`）

- 将原本散落在渲染层 `chatStore.ts` 内部的 `foldMessage`（近 400 行）及其包裹层（`applyEnvelope`）中改写消息流的分支全面剥离下沉至 `src/shared/messageFold.ts`，导出纯函数 `foldMessages(messages, event, ctx)`。
- 全面收拢消息变更逻辑：
  - 核心事件折叠：`turn.started`（回合号回填）、`user.echo`（用户消息）、`text.delta` / `thinking.delta`（同段续接与迟到文本前插）、`tool.upsert`（卡片就地刷新与追加）、`plan.update` / `plan.document`、`permission.request` / `permission.resolved`、`turn.ended`（收敛与盖章）、`error` 等。
  - 原包裹层改写逻辑并入：Plan 模式下的长文本提升与同回合单卡收敛（`collapsePlanDocsPerTurn`）、`usage.update` 对末尾统计行的水位回填、`modes.update` plan→build 切换的已实施标记、`turn.retry.*` 错误卡重试状态回填等。
- 零平台依赖，提供绝对纯净的数学映射；配套 `src/shared/messageFold.test.ts` 覆盖 26 组 parity 断言。

### ② 增量变更操作原语（`src/shared/messageOps.ts`）

- 定义消息列表变更操作集 `MessageOp`：
  - `{ op: 'put', id, afterId, msg }`：新消息插入（afterId 为锚点，null 为插到头部）或既有消息原位替换。
  - `{ op: 'truncate', afterId }`：尾部截断（支持回退，空串 `''` 哨兵表达清空整表）。
  - `{ op: 'remove', id }`：删除指定项。
  - `{ op: 'appendText', id, text }`：流式热路径专属增量 op。针对文本/思考段纯字符增长，仅传输新增文本片段，避免高频传输整段冗长字符串，大幅降低 IPC 载荷与重放开销。
- 纯函数原语：
  - `diffMessages(prev, next)`：比较前后消息数组推导最小 ops 列表。删除类优先执行，确保锚点有效；内置保序单调性校验，一旦发现消息错位重排即刻抛错阻断，严防静默损坏。
  - `applyOps(messages, ops)`：主进程 journal 重放专用的严格应用器。
  - `applyOpsTolerant(messages, ops)`：渲染层视图专用的宽容应用器。即使面对视图侧残留的临时气泡或网络时序扰动，锚点丢失安全兜底追加尾部，永不抛错。
  - `messagesDigest(messages)`：计算 `count:lastId:totalChars` 轻量签名，供双端毫秒级对账。
- 配套 `src/shared/messageOps.test.ts` 覆盖 20 组测试（含 200 组伪随机往返恒等压测）。

### ③ 主进程权威消息库（`src/main/engine/messageStore.ts`）

在主进程中引入单例消息存储引擎 `MessageStore`，实现内存权威与持久化解耦：

1. **纯内存状态机**：
   - 维护 `Map<sessionId, SessionState>`（包含实时消息列表、单调递增修订号 `rev`、`lastMutatedAt` 时间戳及脏标记 `dirty`）。
   - 懒加载机制：首次触达按需从磁盘快照水合；未驻留会话进行只读访问时保持零内存驻留。
2. **KB 级日志增量追加（Journaling）**：
   - 事件触发折叠后，生成的 ops 实时推入缓冲区，通过 `messages/<id>.journal.jsonl` 以追加模式（`appendFile`）增量落盘。
   - 挂载 250ms 防抖攒批，单次写入仅数十至数百字节，耗时 <1ms，彻底消除 18.6MB 巨幅写开销。
3. **降频快照与顺序保证**：
   - 仅在关键节点触发全量原子快照（`messages/<id>.json`，通过 tmp + rename 覆盖）：回合结束（`turn.ended`）、内存淘汰前、应用正常退出或 journal 累计超 2000 ops / 1MB。
   - 严格遵循**快照完成才重置截断 journal** 的顺序红线，重置前写入快照同步水位（`snapshotWatermark`），重放时自动跳过水位之前已持久化的旧 ops，确保崩溃断电绝不丢失数据或产生文本双倍。
4. **自愈与数据安全**：
   - 加载期自动进行容错重放：遭遇进程崩溃造成的末行残行时，解析停于坏行之前，自动调用 `retainCorruptCopy` 留存 `.corrupt-<ts>` 副本，确保有效历史 100% 恢复。
   - 孤儿态收敛（`reconcilePersistedMessages`）前移至首次加载时在内存完成，读路径永不触发二次写盘。
   - 会话删除时原子清扫 `<id>.json`、`<id>.journal.jsonl` 与历史残留的 `<id>.undo-bak.json`。

### ④ SessionManager 咽喉接线与直写重构（`src/main/engine/SessionManager.ts`）

- **统一折叠咽喉**：在 `forward()` 统一出口挂载 `this.messageStore.fold(sessionId, event, foldCtx)`。所有引擎事件（含重试、系统公告、用户回声等）在离开主进程前同步完成权威落库，生成的 `ops` 随 `EngineEventEnvelope` 一同下发。
- **用户提问主进程直写**：
  - 改造 `prompt` 与 `setGoal` 路径：用户提问到达主进程且通过工作区信任校验后，由 `appendUserMessageFromPrompt` 携带 `userMessageId`、选区 `selections`、调试卡 `webDebugCard` 与赛马卡 `raceResult` 直接入库。
  - 投递失败自动回滚撤销，彻底解决过去本地发送过度依赖渲染层写盘的问题。
- **系统公告与业务闭环**：
  - 系统公告（`deliverSessionSystemNote`）、Goal 完成公告（`announceGoalDone`）与后台任务完成公告（`queueBgNotice` / `flushBgNotice`）全面收拢至主进程，入库后广播 `session.noteAppended` 同步视图。
  - `markPlanImplemented` 改为直写 store 并同步广播；提问级回退 `undoToMessage` 内存快速截断并同步完成快照落地。
- **读路径全面内存直出**：
  - `getMessages(sessionId)`、`usageRows(sessionId)`、全局检索（`searchIndexCache`）与远程签名（`messageStampForRemote`）全部优先消费 `messageStore` 驻留状态。
  - 手机端 `session.getMessagesTail` 轮询耗时由 200ms 同步磁盘整读降至 <5ms 内存切片，主线程卡顿彻底消除。

### ⑤ 渲染层切除落盘与纯视图降级（`src/renderer/src/store/chatStore.ts`）

- **彻底拆除写盘机器**：
  - 移除 `sessionMessagesSave` IPC 调用、`schedulePersist`、`persistNow`、`flushPersist`、`flushAllPersist`、`persistTimers` 及 `PERSIST_DEBOUNCE` / `PERSIST_MAX_WAIT` 定时器。
  - 代码量净减约 1000 行，渲染层不再承担任何持久化职责，哪怕前端界面由于重排完全卡顿，底层消息落盘依然毫秒级无感推进。
- **增量 ops 视图驱动**：
  - `applyEnvelope` 接收主进程推送的信封后，优先通过 `applyOpsTolerant(ui.messages, ops)` 增量更新视图。
  - 仅保留 sessions 列表、用量看板、队列状态等纯前端 UI 副作用更新，不再执行任何消息折叠。
- **对账与自愈双保险**：
  - `turn.ended` 到达时，提取主进程附带的 `digest` 签名，与当前视图 `messagesDigest` 比对；一旦因丢帧或断网产生分叉，自动触发 `hydrateSession({ force: true })` 强制重水合对齐。
- **IPC 通道清理**：
  - 彻底注销 `sessionMessagesSave` 接口；新增 `sessionMarkPlanImplemented` 轻量通道专门维持桌面「实施计划」跨端状态对账。

---

## 验证与验收

1. **静态类型与门禁检查**：
   - 执行 `npm run typecheck`（覆盖 Node + Web + Mobile 双端以及 hooks-guard / check-reuse / ui-guard）：**零错误通过**。
   - 全仓 grep 确认 `sessionMessagesSave`、`schedulePersist` 等旧写盘入口在生产代码中完全归零。
2. **全量单测套件验证**：
   - 执行 `npx vitest run`：**486 个测试文件、4304 条用例 100% 全部通过**。
   - 新增 `src/shared/messageFold.test.ts`（26 例）、`src/shared/messageOps.test.ts`（20 例）、`src/main/engine/messageStore.test.ts`（13 例）、`src/main/engine/SessionManager.messageStore.test.ts`（8 例）与 `src/renderer/src/store/chatStore.opsView.test.ts`（6 例）。
   - 针对 `appendText`、`digest` 对账自愈等关键逻辑严格执行契约 203 可失败性反向变异自检，确认断言有效性。
3. **事故场景回归验证**：
   - 编写专门测试用例模拟渲染层在长文本流式输出期间离线/卡顿，主进程持续接收引擎 delta 并正常落盘，回合结束后磁盘记录完整保留全部文本与 `turn_end` 统计行，断点截断现象彻底消除。
4. **性能对比**：
   - 3000+ 条巨型会话在流式输出期间的主进程全量写入开销降低 99%（由 18.6MB 降至 KB 级 append）；手机端拉取最新消息延迟降低 97%（由 ~200ms 降至 <5ms）。

---

## 追加：落库权威移交后的三处收口（2026-10-01）

本次架构重构把消息持久化权威从渲染层移交主进程，方向正确，但移交时漏规划了三条路径，均由真机数据暴露：

### ① 投递期中止 → 乐观气泡失去收敛信号（功能设计遗漏收口）

**根因**：`appendUserMessageFromPrompt` 的调用点在 `promptInner` 里位于 `await runtime`（引擎冷启，实测 8.35s）**之后**；投递期被中止时它从未执行，而 `prompt()` 的取消分支静默 `return`（IPC 正常 resolve）。**重构前渲染层 `schedulePersist` 会把乐观气泡落盘，主进程读得到，故不成问题**；移交后落库点后移到引擎就绪，中止即「库里没有」→ 渲染层 `turnId: -1` 气泡永驻成幽灵，点它的回退入口报「未找到该提问」。详见 [04-19-undo-to-prompt.md](04-19-undo-to-prompt.md) 文末条目。

**收口**：中止分支新增投递阶段账本（区分「从未落库」与「已落库未送达」），已落库者回滚出库，并广播 `session.dispatchAborted` 让渲染层撤气泡 + 回填输入框；`prompt()` 返回 `PromptDeliveryResult` 如实回报程序化来源（cron / 赛马据此不再假报成功，见下）。

### ② `user.echo` 折叠缺同 id 幂等（与 `append` 不对称）

`messageStore.append` 按 id 幂等（同 id 原位替换），但折叠器的 `user.echo` 分支原为无条件追加 —— 而「`announceUser` 回显（远程/cron/赛马，携带 messageId）」与「`appendUserMessageFromPrompt` 落库」会以**同一 id** 双通道到达（这是合法形态）。后果：库里真落两条同 id（视图侧被 tolerant `put` 按 id 原位替换而看不出，快照写盘后下次水合即显形为「同一提问两个气泡」，且回退按 id 只截断到第一条、第二条永远清不掉）。**收口**：该分支补同 id 守卫（内容一致零开销返回，不同则原位替换），与 `append` 对称。

### ③ 原子写共用 tmp 导致并发写互相吃掉（真数据丢失）

**实测证据**：本机 `messageStore persist failed` **55 条**（`ENOENT: rename *.json.tmp` / `EPERM: open *.journal.jsonl`），且某会话 user turnId 序列**缺整个 turn 5**。

**根因**：`writeFileAtomic` 固定用 `${file}.tmp` —— 两个并发写同一目标时共用同一 tmp，先完成者 rename **吃掉** tmp，后到者即 ENOENT；任一方失败时的 `rm(tmp)` 清理还会删掉对方正在写的文件。更严重的是 `flushJournalNow` **先清空 `pendingOps` 再写**，落盘失败即永久丢失那批 ops（缺 turn 5 的直接成因）。

**收口**：1) `atomicFile.ts` 新增 `uniqueTmp()`（pid + 自增序号），同步/异步原子写一律按次唯一；2) journal 追加加 Windows 占用退避重试（`appendFileWithRetry`）；3) `flushJournalNow` 失败时**把 ops 放回缓冲**（`st.pendingOps = [...ops, ...st.pendingOps]`）交下一次冲刷点重试；4) `persistMetas` / 用量缓存两处手写 `${file}.tmp` 一并收敛到 `writeJsonAtomic`。

### 验证

`npm run typecheck`（Node + Web + Mobile 三配置 + hooks-guard / check-reuse / ui-guard 四项守卫）**退出码 0**；`src/main/engine/messageStore.test.ts`（31 例）、`src/main/engine/SessionManager.messageStore.test.ts`（16 例）、`src/shared/messageFold.test.ts`（31 例，含新增同 id 幂等 2 例）、`src/main/engine/SessionManager.promptAbort.test.ts`（4 例）全绿。

## 追加：用户气泡泄露引擎信封 —— 显示文本与下发文本双轨分离（2026-10-01）

### 现象

用户附实拍截图报障：「下面一行是我发的魔法帖，发出去后怎么上面多出来一段文字」。截图显示用户气泡里在自己提问**上方**多出一整段机器文本 —— `用户引用了以下代码选区（来自文件预览，内容为添加时的快照；如需选区外的更多上下文，可用 read 工具按 path 与行号读取该文件）：` 加 `<selection path="…" lines="116-119">` 与代码围栏，紧随其后才是用户真正打的那句提问与选区胶囊。

### 根因（功能设计遗漏：单字段承载两种语义）

`sessionPrompt.text` 一个字段同时承载两件事：**引擎下发文本**（选区信封 + 只读护栏 + 用户提问）与**显示文本**（用户真正打的那段）。渲染层发送时把前者交了出去，主进程 `appendUserMessageFromPrompt` 原样落库，`user.echo` 的 ops 回声再把渲染层乐观气泡**原位替换**成带信封的那条 —— 气泡于是把整段机器信封当成用户自己说的话渲染。

**这是落库权威移交引入的回归**：迁移前渲染层自己落盘时存的是 `typedText`（干净显示文本），迁移后主进程改存引擎下发文本，同一份 `text` 被两种语义复用而没有任何一处声明区分。同类漏网还有 sidechat 只读护栏（`SIDECHAT_GUARD`，渲染层为 kimi/opencode 分支逐条前置）。

**连带缺陷**：提问级回退（`undoToMessage`）返回的 `target.text` 也带信封 → 回填输入框时渲染层会**再拼一遍信封**（双份快照）；`retryLast` / 队列重发同理。

### 收口

**① 双轨文本（`src/shared/ipc.ts` / `src/main/ipc.ts` / `src/preload/index.ts`）** —— `SessionPromptRequest` 与 `sessionSteer` 新增可选 `displayText`（缺省 = `text`，主进程来源 cron/race/远程无机器前缀故行为不变）。**引擎下发文本逐字节不变**（AI 上下文零影响），气泡/落库一律取显示文本。

**② 主进程落库与回显口径（`src/main/engine/SessionManager.ts`）** —— `promptInner` 的 `appendUser` 与 `steerInner` 的回显文本（`echoText`）改取 `displayText ?? text`；`prompt()` / `steer()` 的 `userMsgExtras` 透传该字段。

**③ 信封序列化与剥离下沉共享层（`src/shared/selectionChips.ts` / `src/renderer/src/selections.ts`）** —— `serializeSelections` 从渲染层迁入 `@shared/selectionChips`（跨端与主进程**单一真源**：信封字面量一旦分叉，剥离判据就会静默失配），新增其逆运算 `stripSelectionEnvelope`；渲染层 `selections.ts` 收敛为纯 re-export 薄壳。判据**零启发式**：只在正文**开头**逐字节命中信封，且剥到与消息自带的 `selections` 重新序列化后**逐字节相等**的长度为止 —— 命中不了原样返回，宁可多留一段历史文本，绝不误删用户真话；幂等（剥完再跑开头已不是信封）。

**④ 历史脏行加载期收敛（`src/main/engine/SessionManager.ts`）** —— `reconcilePersistedMessages` 新增一格 `stripUserDisplayPrefix`（先剥 `SIDECHAT_GUARD` 再剥信封，顺序固定）：迁移前已落盘的脏行在**加载期**就地剥净并随下次快照落盘。消息库是权威真源、渲染层不做视图层改判（契约 210），故只能在加载期收敛。

**⑤ 渲染层发送侧（`src/renderer/src/store/chatStore.ts`）** —— `sendPromptTo` 随 `sessionPrompt` 下发 `displayText: typedText`；队列派发 `steerQueued` 随 `sessionSteer` 下发 `item.text`；远程 `sessionSend` 的 sidechat 护栏路径同批补 `{ displayText: text }`（否则 `announceUser` 先落的显示文本会被 prompt 落库的护栏版本原位覆盖）。

**⑥ 规范沉淀** —— 根目录 `AGENTS.md` 沉淀第 309 条契约「引擎机器前缀与显示文本双轨契约（强制）」。

### 验证

新增 `src/main/engine/SessionManager.displayText.test.ts`（6 例：prompt 落库取显示文本 + 引擎仍收信封、缺省 displayText 行为不变、steer 回显取显示文本、加载期收敛脏行且幂等、复述信封文字不误删、已净行不被改写）与 `src/shared/selectionChips.test.ts` 信封组（5 例：序列化含出处与快照、剥离只留提问、幂等、零启发式四条反例、三类选区各自成篇）。

**契约 203 可失败性自检通过**：分别把「落库取 text」「加载期剥离」「steer 回显」「剥离函数本体」四处改坏，对应用例逐组转红（2 红 / 2 红 / 1 红 / 2 红），还原后全绿。`npm run typecheck` 全量通过；受影响面（`src/shared/`、`src/main/engine/`、`src/renderer/src/store/`、`src/main/remote/`）**1295 例全绿**。端到端场景核对：引擎文本含信封、收敛后只剩提问、幂等、复述信封文字不误删。
