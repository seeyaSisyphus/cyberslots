# 4.5 发送队列与 steer
- 忙碌时发送 = 入队：发送按钮原位变为入队按钮（Clock 时钟图标，与发送按钮同位同款 accent 实心圆白图标，仅图标 ↑→Clock；无输入时禁用淡化不隐藏，位置不跳动） + 旁置停止按钮
- **停止按钮进行态（2026-08-12，防连点 / 卡死无反馈收口）**：点击停止后 `cancelling` **保持到 `turn.ended` 或 `session.status` 回落（idle/error/closed）才复位**，不再随 `session:cancel` IPC 返回立即复位——ACP 类 notify 型 cancel（kimi/omp）写通知即返回、KAP/opencode 的 abort POST 也常先于回合收尾返回，旧行为导致按钮秒复位、用户误以为没点中而连点十几下（日志曾见 20+ 次连续 stop）；① IPC 请求本身失败 → 立即复位并插「中止失败」公告，允许重试；② 引擎仍在 running/awaiting 时保持「正在停止」（按钮禁用、BrandSpinner），直到回合真正收尾；③ **15s 看门狗**：引擎长时间未确认停止时恢复按钮 + 插系统公告「回合可能仍在运行，可再次停止或检查引擎」，防引擎彻底卡死时按钮永久锁死；④ goal 暂停失败（主进程 `CancelSessionResult.goalPauseFailed`，pause 失败/3s 超时）时插公告「已发停止，但 goal 暂停失败：引擎可能自动续跑」，不再静默。引擎侧语义（挂起审批取消 / KAP 空窗补发 / goal pause 回传）见 §4.12 / §4.26。
- 新消息入队时队列头部条闪烁 accent 背景反馈（queue-bump 动画，面板常折叠时的可见确认）
- 队列面板（输入框上方，「等待发送 N」可折叠）：
  - 普通排队行**不再常显「等待中」**（面板标题「等待发送 N」已表达排队语义，2026-08-12 去除冗余常驻标识）；点击行内 steer 后该行短暂显示品牌星芒 +「引导中…」（`queueItemSteering`，accent 色，期间该行 steer 按钮禁用防连点）——注入成功（codex/KAP）行保持「引导中」直到引擎真正消费（`user.echo` 回显，`QueuedMessage.steering` 标记）才移出队列；降级/失败则行恢复普通排队态并出底部提示条（**提示条左缘垂直对齐正文列，2026-09-28，功能设计遗漏收口**：`steerNotice` 挂载 `pl-[19px]` 精准补偿行首手柄 $13\text{px}$ 与 gap $6\text{px}$，使黄色提示文字左缘锁定在 $31\text{px}$ 与队列项正文列严格垂直贯通，彻底根除向左突出越界缺陷，见契约 256）
  - 新行入队时从上方滑入淡入（queue-row-in 180ms，仅挂载时播放；拖拽排序/重渲染不重播）
  - 拖拽把手排序
  - 编辑（回填输入框并移出队列）——与提问级回退同源的原位还原：文件/选区胶囊按 `splitChipMarkers` segment 顺序重建，不因受控 value 回填被追加到正文末尾（2026-08-16 位置保真收口，详见 §4.4）
  - 删除
  - steer 能力矩阵（2026-08-12 源码核对 + 实测）：
    - codex：原生 `turn/steer` 注入运行中回合 —— 协议参数为 `expectedTurnId`（2026-08-12 修复此前误发 `turnId` 被服务端拒绝、原生引导从未生效的协议字段 bug），支持附件注入（图片 localImage / 其余路径附注）+ `client_user_message_id` 回显确认（`pendingSteerIds` 锚点防回显错过）
    - kimi KAP：原生 `prompts:steer`（先 POST /prompts 排队、status=queued 再并入活跃回合；prompt_id 缺失保护不拼空串、失败 compatAudit + log 留痕）
    - opencode：原生 steer（v2 把「排队 / 插话」做成 prompt 的投递方式 `delivery:"steer"`，见下方专节）
    - claude：原生 steer（2.1.275+ 起协议补齐「排队命令命运帧」，2026-10-03 接入，见下方专节）
    - kimi ACP / omp / antigravity：无原生 steer → 降级插队到队首、本轮结束后自动发送
    - claude 早期实测（probe-claude-steer，CLI 2.1.220）：运行中直接发 user 消息不立即注入，进入 command queue 在下一工具边界自动出队执行（`cancel_async_message` 可撤销排队项；control_request 无 steer subtype、只有 interrupt）——**该结论已被 2.1.275+ 的 `msg_lifecycle_v1` 命运帧推翻**（见下方专节）
  - 携带的代码选区（§4.4）：条目显示 `+N 选区` 徽标（悬停列文件名）；编辑回填时恢复为输入框卡片；steer 注入/自动派发时随文本序列化携带
- **steer 空闲直发（2026-08-12）**：空闲/出错会话（非 running/awaiting 且无在途发送）点引导时与 `steerLive` 对齐——`steerQueued` 移除队列项并直接作为新提问发送，不再误报「当前引擎不支持即时引导；已在队首」
- **steer 异常兜底（2026-08-12）**：`sessionSteer` IPC 异常（引擎/网络失败，如 KAP POST /prompts 失败）catch + rlog 留痕——`steerLive` 降级入队返回 queued、`steerQueued` 消息保留继续插队，不丢消息不静默
- 跨会话入队 `enqueueTo(sessionId,…)`（`enqueue` 委托之）：提问卡补充说明等场景直接向指定会话排队，不依赖 activeSessionId（sidechat 面板亦可正确入队）；第 5 参 `extra?: Pick<QueuedMessage, 'source' | 'cronTaskName'>` 携带来源元数据（`source: 'cron'` 来自定时任务入队，`source: 'auto'` 来自自动续跑等程序代发转排队，见 §4.39）
- **队列项来源标记（2026-08-18，`QueuedMessage.source: 'cron' | 'auto'`）**：`src/shared/types.ts` 给 `QueuedMessage` 扩展两个字段：`source?: 'cron' | 'auto'` 区分「这条排队消息是谁塞进来的」，`cronTaskName?: string` 在 `source === 'cron'` 时挂定时任务名（用于角标 chip / tooltip 展示）；`'auto'` 来源与 §4.39「自动化输入安全门」共享同一字段语义（自动续跑等被安全门转入排队的消息也带 `source: 'auto'`，渲染层不显式角标但出队时按 origin=`'auto'` 继续受 `running/awaiting` 拦截）；`dispatchNextQueued` 出队时按 `next!.source === 'cron' || next!.source === 'auto' ? 'auto' : 'user'` 把来源映射回 `sendPromptTo` 的 `origin` 参数——cron 来源天然走安全门链路（防止用户在上一轮刚结束、cron 入队瞬间又连发下一条时抢占式双发），用户手打不受影响
- **定时任务来源角标 chip（2026-08-18，QueuePanel ⏰）**：定时任务在绑定会话忙碌时插入的排队消息在队列面板里显示 ⏰ 角标 chip——前置 `Clock` 图标（`size=10`）+ 任务名短截（`max-w-[140px]`，溢出省略）+ accent 背景（`bg-accent-soft` + `text-accent`），与用户手打排队条目明显区分；hover 走项目统一 `Tip` 组件（§4.43 主题色板 + portal/避边），完整文案 zh「定时任务插入：{name} · 本轮结束后自动发送」/ en `Inserted by scheduled task: {name} - auto-sends after this turn`（i18n `queueCronBadge` / `queueCronTitle`，`{name}` 缺省回落 `queueCronBadge`）；角标随队列经 outbox.json 落盘（重启不丢）、随队列恢复后仍在；`source === 'auto'` 的排队项不显式角标（用户可凭上下文判断自动续跑），仅出队时按 origin=`'auto'` 走安全门。完整场景与 cron 侧语义见 §4.9「定时任务插入逻辑 + 角标提示」
- 回合结束后自动依次派发队首（出错时不派发）
- **回合结束满窗先清窗再补发（2026-08-12）**：队列有消息 + 占用 ≥ autoCompactRatio（默认 90%）时不再直接派发（会把超窗上下文打给引擎、codex 直接报 context 超长）——先同步热切降切（§4.10 满窗降切规则）；新窗口仍装不下 → 发起 `sessionCompact` 并保留队列，压缩回合（各引擎 compact 均带 `backgroundKind:'compact'`）结束后由 background 分支自动补发排队消息；与无队列自动压缩共用 `autoCompactGuard` 3 回合冷却与赛马角色豁免；压缩失败不再静默——对话区插「⚠ 上下文已满且自动压缩失败，排队消息未发送」，队列保留可手动压缩后重试；队列派发逻辑抽为 `dispatchNextQueued` 复用（自动派发 / background 分支 / 排队持久化三处同一出口）
- **排队队列持久化（2026-08-12，不丢排队内容）**：队列为渲染层内存态，应用关闭/闪退即丢——现经独立 outbox 通道落盘 `userData/outbox.json`（主进程 `src/main/outbox.ts`，tmp+rename 原子写；单会话上限 200 条防撑爆；损坏文件丢弃本次恢复不阻塞启动；`outboxLoad/outboxSave` 两 IPC，preload 透传）；`QueuedMessage` 上移为共享类型（`src/shared/types.ts`，preload/main/渲染三端共用，chatStore 保留 re-export，Composer 旧 import 不用改）；`chatStore.init` 与 sessionList/settings 并行读回恢复，**恢复时统一清 `steering` 标记**（重启后引擎进程已死、不再有 `user.echo` 回显，留着会永久卡「引导中」），主进程 load 时校验绝对路径附件不存在则丢弃只留文本（相对路径原样保留）；落盘触发覆盖全部队列变更点——`enqueueTo`/`removeQueued`/`moveQueued`/`steerQueued`、自动派发移除（`dispatchNextQueued`）、user.echo 确认回显移除、删除会话清队列，均 300ms 防抖 + `beforeunload` 兜底 flush；派发语义不变：重启后会话是 closed，恢复队列不自发外发，进会话发消息后回合结束自动派发链路按序补发
- **session.dispatching 占用结束主动出队与一次性探测（2026-09-12，`dispatchNextQueued`，Commit `21f5f84`）**：此前排队消息自动出队仅由 `turn.ended` 协议事件触发。在 Worktree 合流、快速提交或迁移等由主进程 `session.dispatching` 包装的操作中，会话在占用期广播忙碌，期间到达的新消息自动转入排队队列；但此类操作执行完毕后**不产生 `turn.ended` 协议事件**，导致排队消息无故滞留。优化收口：① 在渲染层 `chatStore` 的 `session.dispatching` 事件处理中，当 `!event.active`（占用结束）时主动调用 `dispatchNextQueued(..., { noRetry: true })`，确保无 `turn.ended` 的写操作结束后排队消息能秒级自动出队投递；② 为 `dispatchNextQueued` 增加 `noRetry: true` 一次性探测选项：若会话仍在运行则不武装 500ms 重试定时器，重试循环不再跨回合悬挂，严格保证 `turn.ended` 分支独占 `userStopped` 扣留语义，避免用户打断后被扣留的消息意外自动派发；③ 新增 `chatStore.dispatchingKick.test.ts` 单元测试验证无 turn.ended 场景出队与 noRetry 行为。

- **opencode v2 原生 steer 接入 + 队列重复投递窗口根治（2026-10-01，功能设计补齐与遗漏收口）**：
  - **原生 steer（`opencode.steer` / `opencode.steerAck` 由 emulated 升 native）**：v2 把「排队 / 插话」做成 prompt 的**投递方式**而非两个端点——`POST …/prompt` 带 `delivery:"steer"|"queue"`（上游默认 `steer`），该输入在**当前回合的下一个步边界**被消费。真机实测：投递 +7.3s、`session.inbox.delivered` +22.0s、`turn.ended` +49.0s 且**只收尾一次** ⇒ 确为同回合插话而非排队到下一轮；独立对照取自引擎自身库，该会话只有一条助手正文且内容与插话要求一致。适配器 `OpencodeAdapter.steer()` 因此**不走 `runTurn`**（steer 属当前回合，建新回合会把内容/用量/收尾挂错回合）。
  - **确认锚点前置（`steerAck` 的落地方式）**：`POST …/prompt` 接受客户端自带 `id`——真机实测**回执精确回显该 id**，且不带 `msg_` 前缀会被参数校验 400 拒（`Expected a string starting with "msg_"`）。故出站统一发 `id = 'msg_' + 队列项id`（`stripMsgPrefix` 幂等加前缀），登记**先于任何 await** ⇒ `session.inbox.delivered` 无论多早到都能命中，原先为「回执早于响应」准备的兜底容器整体删除；`delivered` → `steer.confirmed{messageId}`（messageId 为渲染层那条队列项 id，`SessionManager` 的待回显登记按它归键）。回执里的 `delivery` 若被引擎**降级为 `queue`** → 如实返 false 让调用方走「插队到队首」降级，不再标「引导中」白等超时；`session.inbox.cancelled`（引擎取消该输入）→ 消登记 + 记 `rejected-method` 审计「未进入模型」，绝不冒充已消费；回执 id 与请求 id 不一致 → 追加登记兜底 + 记 `protocol-mismatch`。
  - **重复投递窗口根治（功能设计遗漏收口）**：`QueuedMessage.steering` 改为**进 steer 之前乐观置位**、失败/降级时撤回。原实现是 `sessionSteer` IPC resolve **之后**才置位，而 `dispatchNextQueued` 唯一的跳过判据就是 `!q.steering`——steer 在途可能很久（主进程侧文档提取 + 视觉转写 + 影子快照，最长约 90s），期间 `turn.ended` 一旦到达，**同一段文本会被当普通排队消息再发一次**（模型收两遍、两条用户气泡，且回执因该项已摘队而匹配不到，全程静默）。回归锚点：`Composer.queueSteerNotice.test.tsx` 用**永不 resolve** 的 IPC 复刻在途，断言此刻 `steering === true` 且行内显示「引导中」。
  - **超时未确认如实播报（不再冒充已送达）**：`SessionManager.flushPendingSteerEcho` 增 `confirmed` 形参区分「引擎真确认」与「60s 超时兜底」；超时那条照常补发 `user.echo`（否则队列项会永久卡「引导中」），但如实记 `CompatAuditKind 'steer-unconfirmed'` + `log.warn`（设置页「引擎兼容性诊断」中文「引导未确认」/ 英文 `Steer unconfirmed`）——用户观感不变，但「这条引导其实没被引擎确认、模型可能没看到」查得到。
- **移动端不支持 steer 引擎降级插队与状态同构（2026-10-01，功能设计遗漏收口）**：
  - **能力前置短路（`mobile/src/pages/SessionPage.tsx`）**：针对不支持即时引导的引擎（`runtime.capabilities.steer === false`，如 omp / kimi ACP），当会话忙碌或处于启动期时，点击队列行 steer 不再盲目进入 `steeringId` / `setQueuedSteering`「引导中」假态；直接按桌面端降级心智插队到队首并如实提示（已在队首提示「当前引擎不支持即时引导；已在队首，本轮结束后自动发送」，非队首插队到队首并提示「已插队到队首，本轮结束后自动发送」；synced 项通过既有 `session.moveQueued` 同步桌面端）。
  - **本机队列项 `steered: false` 降级修复（`mobile/src/pages/SessionPage.tsx`）**：恢复历史误删的 `else` 分支，当主进程 RPC 回复 `steered === false` 时，即刻清除本地 `steering` 标记并分流插队队首提示，彻底消除本机项永久悬挂「引导中…」动画缺陷。
  - **桌面端 `head` 结局快照同步收敛（`src/renderer/src/store/chatStore.ts`）**：在 `steerQueued` 返回 `'head'`（项已在队首、队列无位移）时，显式调用 `scheduleQueueSync(get)` 广播队列快照，确保手机端此前乐观打上的 `steering` 标记在对账回包中被权威清除。


- **用户手动中止与等待队列扣留及跨端同构（2026-10-01 追加，功能设计遗漏收口，契约 284）**：
  - **背景与痛点**：用户在任务执行期间往队列添加了后续指令，但在任务执行中途发现方向偏航或需要打断调整思路时，点击手动中止按钮（桌面停止/手机停止）。期望是「打断当前任务，保留排队消息供用户审查、修改或删除，输入调整意见」；但此前手机端中止后，排队消息却被立即取出并发送了出去，导致错误的任务继续往下跑。
  - **根因分析（功能设计遗漏收口）**：
    1. **跨端取消判定分裂**：桌面端点击停止会在渲染层内存打上 `stopRequested` 标记，`turn.ended` 判定 `userStopped` 并扣留队列；但手机端中止走远程 RPC `session.cancel` 直达主进程 `SessionManager.cancel()`，**不经过桌面渲染层的 `stopRequested` 内存表**，只能单靠事件中的 `event.stopReason ∈ {cancelled, interrupted}` 兜底。
    2. **引擎收尾协议漂移**：Claude Code 等引擎在挂起等待（后台 Agent 仍在运行或注入回合播报）期间被 interrupt 打断时，其主线程已到达的 result 或超时收账会回报 `stopReason: 'end_turn'` 或 `'background'`，未能落进 `cancelled/interrupted` 黑名单，导致主进程与渲染层误将其判为「正常完成」而放行队列。
    3. **其余派发路径无闩锁保护**：渲染层除 `turn.ended` 外存在多个队列派发入口（如 `session.dispatching` 结束、状态切 idle 等）；`stopRequested` 在 `turn.ended` 被单次消费（delete）后失忆，后续由状态收尾触发的派发路径缺乏持久拦截。
    4. **后台任务超时收账出队遗漏**：普通回合收尾若因后台工作挂起（`backgroundPending: true`），队列被合理扣留等待接续回合；但当接续回合超时未到达（适配器宣告 `change: 'timeout'` 归零收账时），此前渲染层未补踢出队探测，导致正常完成的回合排队消息永久滞留。
  - **实现方案**：
    1. **主进程权威盖章（`src/main/engine/SessionManager.ts`）**：在 `cancel()` 下发中断给 adapter 时，主进程统一挂载 `userStopPending` 会话级账本；在该会话当前回合 `turn.ended` 到达时权威盖章 `userStopped: true`（消费式清除），抹平成各引擎异构 stopReason；该回合同时抑制「任务完成」系统通知与自动重试链起跑，新回合起跑（`turn.started`）或会话销毁时自愈清理。
    2. **渲染层持久闩锁与早退门禁（`src/renderer/src/store/chatStore.ts`）**：在 `dispatchNextQueued` 入口引入持久闩锁 `userStopLatch`：无论桌面本地 `cancelSession` 还是主进程带 `userStopped: true` 的回合收尾均置位闩锁；所有非用户主动发送的自动出队路径（含 dispatching 结束等）一律被闩锁硬拦截；闩锁仅在用户再次主动发新消息（`sendPromptTo`）或新回合起跑（`turn.started`）时方可解除。
    3. **后台超时收账兜底出队（`src/renderer/src/store/chatStore.ts`）**：在 `background.status` 收到 `change === 'timeout'` 且 `alive === 0 && pending === 0` 时，若会话已回到空闲态，主动调用 `dispatchNextQueued(..., { noRetry: true })` 补踢一次一次性出队探测，彻底根除接续回合不自起场景下的队列死锁。
  - **测试验证**：
    - `src/main/engine/SessionManager.userStopped.test.ts`：5 项用例验证主进程在各种收尾形态（end_turn / background / error）下的权威盖章、空窗中止清理与自动重试阻断。
    - `src/renderer/src/store/chatStore.userStopQueue.test.ts`：5 项用例验证 userStopLatch 对多路径出队的持久拦截与新回合解除。
    - `src/renderer/src/store/chatStore.bgTimeoutKick.test.ts`：4 项用例验证后台超时收账自动补踢出队与 alive 状态互斥保护。

- **Claude Code 原生 steer 接入（2026-10-03，能力补齐；`claude.steer` / `claude.steerAck` 由 emulated 升 native）**：
  - **背景与判据**：本仓此前的 claude 结论（CLI 2.1.220 实测）是「运行中发 user 消息只是排队到下一工具边界，无确认面 ⇒ 暂保持降级」。上游 2.1.275+ 起把**排队命令的命运**显式发到 stdout（init 能力位 `msg_lifecycle_v1` + 顶层 `command_lifecycle` 帧），「这条引导到底进没进当前回合」第一次**可判定**，故降级结论作废、按原生能力接入。属**功能设计补齐**（引擎侧新增可判定信号，客户端未接线）。
  - **协议地面真值（本机 2.1.287 实测，探针 `scripts/probe-claude-steer.mjs`，证据落盘 `.dev/probe-claude-steer/*.jsonl`）**：
    - 能力位在 `system/init.capabilities`（顶层字符串数组）——**feature-detect 而非版本嗅探**（上游源码注释原文即「so SDK consumers can feature-detect instead of version-sniffing」）。
    - 工具执行中投递：`command_lifecycle{queued}` → `{started}`（**工具边界**，紧随其 tool_result）→ `{completed}`（**本回合 result 之前**）→ **单条 result** ⇒ 确为**同回合插话**（`started` 早于 result 是判据）。
    - 纯文本回合（无工具）投递：`result` → `{started}` → **新 `system/init`** ⇒ 引擎**另起一个回合**答它（上游文档明载的例外）。
    - 上行 user 消息**必须带 `uuid`**：上游明写「Commands enqueued without a uuid emit no lifecycle events」——无 uuid 则一条命运帧都不发，整条确认链路静默失效。
  - **实现（`src/main/engine/claude/ClaudeAdapter.ts`）**：新增 `steer()`（把第二条 user 消息写进 stream-json stdin，**不碰** `promptActive` / `engineStdinBusy`、不建回合 —— 否则会退化成排队）、`steerConfirmable = true`、`handleCommandLifecycle()`（命运帧 → `steer.confirmed`）、`engineCapabilities` 解析。`steer()` 在「无在途回合 / 无子进程 / 无 `msg_lifecycle_v1` / 写入失败」四种情形如实返回 false，交调用方走既有 FIFO 排队降级。
  - **确认锚点与「不可撤回的谎言」防线（对抗审核 D1/D2 收口）**：`started` = 被回合消费（`drains into a turn`）⇒ 发 `steer.confirmed`。但 `started` **不是终态**（上游明载 `cancelled` 覆盖「consumed into a turn that was aborted / died on a hard failure」）——故台账条目**保留到终态帧才清**，`started → cancelled` 时**撤销**先前的「已送达」宣称并出系统公告，绝不静默吞掉。反向同理：**未见过 `started` 的 `completed` 一律不发确认**（上游 Known gap：`max_turns` / `hook_stopped` / `tool_deferred` / `background_requested` 收尾的折入命令会报 `completed` 而内容可能只在续跑时才被答），交 `SessionManager` 的 60s 兜底走如实的 `steer-unconfirmed` 回显。`cancelled/discarded/refused` 另出「未送达、请重新发送」公告（引擎 t≈0 就明说不会进模型，而兜底回显会让渲染层把队列项移出 ⇒ 不公告即静默丢失）。
  - **turnId 归属（对抗审核 D3）**：仍在跑回合 ⇒ 按当前回合号归属；纯文本竞态下（result 已收尾、新 init 未到）`this.turnId` 还是**上一个**回合，此时发 **0 哨兵**让渲染层 `messageFold` 按实际承载它的回合回填（`fold` 只回填 -1/0，写死旧号会被永久错挂到上一轮）。
  - **停止时连带撤销排队 steer（对抗审核 D3）**：`sendInterrupt()` 在**确有**排队 steer 时改带 `cancel_queued:true`（回执形状已实测 `{still_queued:[],cancelled:[uuid]}`）。不带则已注入的 steer 会在用户点停止后仍被消费（纯文本形态下引擎自起新回合答它）——用户观感是「点了停止它又跑起来了」；`userStopLatch` 只拦渲染层队列派发，拦不住已注入引擎的这条。无 steer 时保持裸 interrupt 原语义（不无谓扩大影响面）。
  - **顺带修掉的真 bug**：`send()` 此前把 `stdin.write` 的异常吞在空 catch 里 ⇒ 管道已断时 `steer()` 照常报 true（谎报已注入）并留下永不兑现的台账。改为返回布尔并由 `steer()` 消费（写入失败 → false + 撤回台账）。
  - **验证**：真机端到端探针 `scripts/probe-claude-steer-e2e.mjs`（esbuild 打包真实 `ClaudeAdapter` + 真 claude 子进程）**12/12 通过** —— 含「`steer.confirmed` 早于 `turn.ended`（+21.8s vs +55.3s）⇒ 真·同回合插话」「纯文本竞态下引擎另起的回合被正常吸收（`turn.started=2 / turn.ended=2`，不悬空钉死会话）」；单测 `ClaudeAdapter.steer.test.ts` 31 例（含台账键↔上线 uuid 逐字对账、写入失败不谎报、`started→cancelled` 撤销公告、未确认的 cancelled 出未送达公告、停止带 `cancel_queued`、换代清账、台账 64 上界）；能力门禁锚点同步改写（`claude.steer` / `claude.steerAck` 转 native + 事件型证据门禁**改为剥注释后匹配** —— 此前正则会被注释里的同名字符串骗过，实测把 emit 整行注释掉门禁照绿）。**13 处变异**各自精准转红（含「台账键换成另一个 uuid」「删能力位闸口」「started 即删台账」「completed 无 started 时确认」「interrupt 不带 cancel_queued」）。
  - **未做与遗留（如实记录）**：① 未发 `interrupt{cancel_queued:true}` 去撤「纯文本回合另起的那条」—— 写入时刻无法预知它会折进在飞回合还是另起回合，事后补发会连坐用户刚发的新提问，代价远大于「多一条回复」；② `EngineEvent` 仍无「引导被拒」成员，跨引擎（opencode / codex 同形）的系统性缺口仍在，本轮以 `system.notice` 兜底告知；③ 渲染层 `dispatchNextQueued` 在「所有项都标 `steering`」时提前 return 且不武装 500ms 重试，存在极小窗口让队列项滞留到下一个无关事件（对抗审核指出，属渲染层既有路径，本轮未改）。

> [← 返回总览](../index.md)
