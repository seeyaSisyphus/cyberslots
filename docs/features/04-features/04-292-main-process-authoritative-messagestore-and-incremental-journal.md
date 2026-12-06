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

## 追加：消息 op 增量编码与快照写放大预算（2026-11-28，性能/持久化预算类功能设计遗漏收口，契约 719/720）

用户按最新 HEAD 构建 Windows 后反馈「打字卡顿」，并附自采证据：OMP 长会话（turn 121）消息快照 **58.8 MB / 13,508 条**，其中工具卡占 50.57 MB；两张进行中的子代理卡各约 590 KB / 562 KB，逐拍刷新 `content.progress` / `content.subagent`，合计 >1 MB 恰好持续顶到快照阈值 ⇒ **6.09 秒内重写 6 次完整快照**（间隔 0.79–0.94 s，≈59 MB/s 持续写盘），单次 `JSON.stringify` 约 205 ms、单次消息差分约 6.17 ms；61 秒采样主进程吃掉约 52.5 秒 CPU，RSS 在 0.9–1.9 GB 锯齿。同期日志另有三次 `message fold failed` + `diffMessages: reorder detected` + `message fold resync requested; rehydrate`。

### ① 判据

- **功能设计遗漏（性能 / 持久化预算面，两条）**：② 节列出的 `MessageOp` 只给正文 / 思考段规划了 `appendText` 增量，工具卡任何字段变化只能整卡 `put` —— 子代理进度恰是逐拍刷新的高频字段，于是每拍重发几百 KB，13k 条历史的 `diffMessages` 还每次新建三张 13k 级 `Map` / `Set`；③ 节的快照策略只按固定 `journal > 1 MB` 整份重写，从未按历史体量缩放，也没有「干净态不写」「大历史冷却」两档 —— 58 MB 历史等于 56 倍写放大。附带的可观测性缺口：`residentStats()` 自落地起无消费方，出问题没有快照耗时 / 字节证据。
- **纯代码 bug（1 处，不入功能点）**：`plan.update(sessionLevel)` 为让 PlanWidget 取「数组最后一条 plan」，把**同一个** plan 卡 `id` 从数组中段搬到尾部，撞上契约 568 的「既有 id 相对次序不得重排」红线 ⇒ `messageStore.fold` 抛错 → 渲染层收到 `resync` 后 `hydrateSession(force: true)`，把 56 MB 历史整份重推给渲染层。单次、无数据丢失，且契约 568 已钉死该不变量，故只在本节与 changelog 记录、不登记避坑模式库。

### ② 增量 op（`src/shared/messageToolPatch.ts` 新增 · `messageOps.ts` · `messageFoldHelpers.ts` · `messageFold.ts`）

- **工具卡互逆增量**：`diffToolCall` / `applyToolCallPatch` 对含 `taskPrompt` / `progress` / `subagent` 的 `tool_call` 只发差异段 —— 未变字段与既有 `transcript` 条目整体省略；容器支持 `tailDrop` / `tailAppend`（`progress.tail`）、`eventsDrop` / `eventsAppend`（`subagent.events`）、`transcriptDrop` / `transcriptUpsert`（含环形窗口前移），单条转录的 `text` / `output` 后缀增长再降级为 `transcriptAppend`。未知字段、非前缀改写或尾部重复 `seq` 一律**安全回退整条 `put`**（宁多写一次，不静默丢条目）。实测 500 KB+ 子代理卡单次刷新 op 载荷从 >500 KB 降到 <2 KB。
- **快路径与严宽二分**：`MessageOp` 增 `patchTool`；`diffMessages` 增 `tryFastDiff` 零分配快路径（同长度少量原位更新 / 尾部少量追加 / 纯尾部截断，命中即不建 `Map` / `Set`，检测到重排仍走通用路径照常抛错）；`applyOps`（journal 严格重放）与 `applyOpsTolerant`（渲染视图宽容）改用尾扫 `findLastIndexById`。
- **折叠层保引用**：`mergeSubagentTranscript` / `mergeToolContent` 写时复制，未变条目不换引用；`tool.upsert` 倒扫定位并跳过与原条目完全相同的帧 —— 返回原数组引用 ⇒ 零 op / 零 journal / 零 IPC。
- **计划卡保序**：`plan.update(sessionLevel)` 已在数组尾部则原位刷新（保 `id` / `createdAt`，内容未变直接跳过）；不在尾部则摘旧卡并以**新 `uuid()`** 挂尾，绝不搬同一个 `id`；非 `sessionLevel` 的 `plan.update` 同样补内容未变跳过。

### ③ 快照写放大预算与观测（`src/main/engine/messageStore.ts`，契约 720）

- **自适应阈值**：快照字节阈值按当前快照体量的 25% 缩放（钳 1–16 MiB），ops 阈值同比例放大（2,000–10,000），58 MB 历史不再每 1 MB journal 重写整份。
- **大历史冷却与干净态跳过**：≥4 MiB 且已落过快照的会话启用 15 s 最小冷却（超过 2× 硬上限才绕过）；冷却窗内的自动压缩与普通 `snapshot()`（含 `turn.ended` 触发）只**立即冲刷 journal** 保崩溃安全，快照由延后定时器合并落盘；`dirty === false` 时零写入（同样只限这类大历史的非 `awaitFresh` 路径）。显式 `snapshot(id, { awaitFresh: true })` 的「await 返回即落盘」语义不变，小会话行为不变。
- **journal 预序列化**：`pendingOps` → 预序列化 `pendingLines: string[]`，消除 `queueJournal` + `flush` 的双次 `JSON.stringify`；`appendPendingInline` 走 `appendFileWithRetry` 并在失败时把待写行回滚进缓冲（不再静默丢 tail）。
- **并发边界（同轮审核收口）**：`snapshot({ awaitFresh: true })` 与 `evict()` 并发时先校验 `states.get(sessionId) === st`，不得用已淘汰的空数组覆盖磁盘 `.json`；`resetJournal` 异步窗口内新到的 op 不得被误标 `dirty = false`（按 `snapshotWatermark` 切水位后重算脏标）；`flushAll()` 统一清理冷却定时器。
- **观测面**：新增 `snapshotStats()`，`writeSnapshot` 输出结构化日志（`count` / `messages` / `bytes` / `stringifyMs` / `writeMs` / `journalOps` / `journalBytes`；慢快照 `≥100 ms`、`stringify ≥50 ms` 或大快照 `≥8 MiB` 记 `warn` 并附 `heapUsedMb` / `rssMb`）；30 s 常驻巡检消费 `residentStats()` 与主进程 `memoryUsage()`，常规 5 分钟 `info`、异常（常驻字节超预算 / heap ≥512 MB / 窗口内快照 ≥10 次或 ≥32 MiB）60 s 节流 `warn`（`resident stats elevated`）。

### ④ 验证

- 定向 `npx vitest run` **10 文件 / 277 例全绿**：`src/shared/messageOps.test.ts`（29 例，含 500 KB 子代理卡更新只产 <2 KB `patchTool` 且 `JSON.parse(JSON.stringify())` 往返无损、transcript 环形前移、字段删除与未知字段回退 `put`、尾部重复 `seq` 回退整表、快路径防重排仍抛错）、`src/shared/messageFold.test.ts`（77 例，`sessionLevel` 尾原位刷新 / 非尾挂尾换新 `id` 不触发重排）、`src/main/engine/messageStore.test.ts`（47 例，含 500 KB 卡连续 10 次 progress 刷新不触发全量快照风暴、≥4 MiB 自适应阈值 + 冷却 + 显式快照仍立即落盘、`awaitFresh`×`evict` 竞态、`resetJournal` 窗口脏标）、`test/snapshot/projectionParity.test.ts`（47 例跨端往返），以及 `OmpAdapter.subagent` / `OmpAdapter.splitCards` / `desktopEventProjector` / `chatStore.plan` / `chatStore.opsView` / `sessionEventRouter.errorIsolation`。
- `npm run typecheck` 四段 exit 0（含 `contract-verify` 等全链静态守卫）；改动文件 `oxlint` 0/0。
- **Linux 本机实测（2026-11-27 13:31 重打包后）**：全部 `main-*` / `renderer-*` 日志中 `reorder detected` / `message fold failed` / `message fold resync requested` **0 次**；`15:51` 自动快照的 `journalBytes` 已按自适应阈值放宽到约 1.4 MB；`16:06–16:27` 连续 20+ 分钟（期间 28 MB 会话仍在写、journal 仅 236 KB）`snapshots: 0`、`heapUsedMb` 稳定 231–239 MB，`16:01` 短暂升到 598.9 MB 时 `resident stats elevated` 如期留痕并经 `evictions: 15` 回收。
- 按契约 417 **未跑全量**；Windows 长会话（含两个仍在输出的子代理）的输入流畅度与 `<id>.json` 写频**待用户实测**。

**行为口诀**：**「工具卡只发变的那截，没变就别发；快照阈值跟着历史长，干净了就别写；计划卡要挪就换新 id —— 老 id 的位置一寸都不许动」**。

## 追加：子代理 `progress.tail` 快照语义与瞬态标记剥除（2026-12-06，功能设计遗漏收口，契约 779 · 详见 §4.376）

- **判据（两处行为设计不一致）**：`ToolCardRegistry.mergeContent` 的注释与实现一直是「数组 = 该字段的**完整快照**、整值替换」，而 `messageFoldHelpers.mergeToolContent` 把每帧的「最近 20 行滑窗」当**新增行**追加并封顶 200 —— 同一交互两条入口只规划了其中一条，实测 7 张子代理卡的 `progress.tail` 全部打满 200 行而唯一行只有 30–35 条（约 10 倍重复），直接放大消息快照、journal 与 IPC / RPC 投影（崩前该会话快照约 9–10 MB、journal 约 4–5 MB 级）。
- **显式写入语义**：`ToolCallContent.progress` 新增两个**瞬态提示**字段 —— `tailMode?: 'append' | 'snapshot'` 与 `tailReset?: boolean`。`mergeSlidingTail(prev, next, maxLen, mode, tailReset)`：`snapshot` 走最长前后缀重叠去重（滑窗不再重复膨胀）、`append` / 缺省走真追加（**不吞掉合法的重复句**）、`tailReset` 先丢旧 tail 并清掉陈旧 `progress.line`；无新增行时返回 `prev` 原引用（零 op / 零 journal）。
- **落盘前剥除**：新增 `stripProgressTailMode()`，在首次 `tool.upsert` 建卡、终态帧（`!incoming.progress`）、合并结果三处统一剥除 `tailMode` / `tailReset`，持久消息里不留瞬态字段。
- **生产帧**：`claudeSubagents` 的滑窗快照帧显式携带 `tailMode: 'snapshot'`，回卷后首帧带 `tailReset: true`；其余引擎缺省即旧行为（相邻单行去重），无需逐引擎改造。
- **验证**：`src/shared/messageFold.test.ts` 新增「20 行滑窗快照增量合并」「`tailMode` 首帧 / 终态 / 空帧全路径剥除」「`append` 不吞重复句」等用例；`src/shared/messageOps.test.ts` 的 `diff → patchTool → applyOps` 对拍逐字一致；按契约 417 未跑全量。

**行为口诀**：**「快照就是快照 —— 滑窗帧必须显式声明 snapshot，否则折叠层只能当它在追加」**。
