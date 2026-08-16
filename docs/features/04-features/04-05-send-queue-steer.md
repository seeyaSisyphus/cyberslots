# 4.5 发送队列与 steer
- 忙碌时发送 = 入队：发送按钮原位变为入队按钮（Clock 时钟图标，与发送按钮同位同款 accent 实心圆白图标，仅图标 ↑→Clock；无输入时禁用淡化不隐藏，位置不跳动） + 旁置停止按钮
- **停止按钮进行态（2026-08-12，防连点 / 卡死无反馈收口）**：点击停止后 `cancelling` **保持到 `turn.ended` 或 `session.status` 回落（idle/error/closed）才复位**，不再随 `session:cancel` IPC 返回立即复位——ACP 类 notify 型 cancel（kimi/omp）写通知即返回、KAP/opencode 的 abort POST 也常先于回合收尾返回，旧行为导致按钮秒复位、用户误以为没点中而连点十几下（日志曾见 20+ 次连续 stop）；① IPC 请求本身失败 → 立即复位并插「中止失败」公告，允许重试；② 引擎仍在 running/awaiting 时保持「正在停止」（按钮禁用、BrandSpinner），直到回合真正收尾；③ **15s 看门狗**：引擎长时间未确认停止时恢复按钮 + 插系统公告「回合可能仍在运行，可再次停止或检查引擎」，防引擎彻底卡死时按钮永久锁死；④ goal 暂停失败（主进程 `CancelSessionResult.goalPauseFailed`，pause 失败/3s 超时）时插公告「已发停止，但 goal 暂停失败：引擎可能自动续跑」，不再静默。引擎侧语义（挂起审批取消 / KAP 空窗补发 / goal pause 回传）见 §4.12 / §4.26。
- 新消息入队时队列头部条闪烁 accent 背景反馈（queue-bump 动画，面板常折叠时的可见确认）
- 队列面板（输入框上方，「等待发送 N」可折叠）：
  - 普通排队行**不再常显「等待中」**（面板标题「等待发送 N」已表达排队语义，2026-08-12 去除冗余常驻标识）；点击行内 steer 后该行短暂显示品牌星芒 +「引导中…」（`queueItemSteering`，accent 色，期间该行 steer 按钮禁用防连点）——注入成功（codex/KAP）行保持「引导中」直到引擎真正消费（`user.echo` 回显，`QueuedMessage.steering` 标记）才移出队列；降级/失败则行恢复普通排队态并出底部提示条
  - 新行入队时从上方滑入淡入（queue-row-in 180ms，仅挂载时播放；拖拽排序/重渲染不重播）
  - 拖拽把手排序
  - 编辑（回填输入框并移出队列）——与提问级回退同源的原位还原：文件/选区胶囊按 `splitChipMarkers` segment 顺序重建，不因受控 value 回填被追加到正文末尾（2026-08-16 位置保真收口，详见 §4.4）
  - 删除
  - steer 能力矩阵（2026-08-12 源码核对 + 实测）：
    - codex：原生 `turn/steer` 注入运行中回合 —— 协议参数为 `expectedTurnId`（2026-08-12 修复此前误发 `turnId` 被服务端拒绝、原生引导从未生效的协议字段 bug），支持附件注入（图片 localImage / 其余路径附注）+ `client_user_message_id` 回显确认（`pendingSteerIds` 锚点防回显错过）
    - kimi KAP：原生 `prompts:steer`（先 POST /prompts 排队、status=queued 再并入活跃回合；prompt_id 缺失保护不拼空串、失败 compatAudit + log 留痕）
    - kimi ACP / opencode / omp / claude / antigravity：无原生 steer → 降级插队到队首、本轮结束后自动发送
    - claude 实测（probe-claude-steer，CLI 2.1.220）：运行中直接发 user 消息不立即注入，进入 command queue 在下一工具边界自动出队执行（`cancel_async_message` 可撤销排队项；control_request 无 steer subtype、只有 interrupt）——近似注入需改回合状态机，暂保持降级
  - 携带的代码选区（§4.4）：条目显示 `+N 选区` 徽标（悬停列文件名）；编辑回填时恢复为输入框卡片；steer 注入/自动派发时随文本序列化携带
- **steer 空闲直发（2026-08-12）**：空闲/出错会话（非 running/awaiting 且无在途发送）点引导时与 `steerLive` 对齐——`steerQueued` 移除队列项并直接作为新提问发送，不再误报「当前引擎不支持即时引导；已在队首」
- **steer 异常兜底（2026-08-12）**：`sessionSteer` IPC 异常（引擎/网络失败，如 KAP POST /prompts 失败）catch + rlog 留痕——`steerLive` 降级入队返回 queued、`steerQueued` 消息保留继续插队，不丢消息不静默
- 跨会话入队 `enqueueTo(sessionId,…)`（`enqueue` 委托之）：提问卡补充说明等场景直接向指定会话排队，不依赖 activeSessionId（sidechat 面板亦可正确入队）
- 回合结束后自动依次派发队首（出错时不派发）
- **回合结束满窗先清窗再补发（2026-08-12）**：队列有消息 + 占用 ≥ autoCompactRatio（默认 90%）时不再直接派发（会把超窗上下文打给引擎、codex 直接报 context 超长）——先同步热切降切（§4.10 满窗降切规则）；新窗口仍装不下 → 发起 `sessionCompact` 并保留队列，压缩回合（各引擎 compact 均带 `backgroundKind:'compact'`）结束后由 background 分支自动补发排队消息；与无队列自动压缩共用 `autoCompactGuard` 3 回合冷却与赛马角色豁免；压缩失败不再静默——对话区插「⚠ 上下文已满且自动压缩失败，排队消息未发送」，队列保留可手动压缩后重试；队列派发逻辑抽为 `dispatchNextQueued` 复用（自动派发 / background 分支 / 排队持久化三处同一出口）
- **排队队列持久化（2026-08-12，不丢排队内容）**：队列为渲染层内存态，应用关闭/闪退即丢——现经独立 outbox 通道落盘 `userData/outbox.json`（主进程 `src/main/outbox.ts`，tmp+rename 原子写；单会话上限 200 条防撑爆；损坏文件丢弃本次恢复不阻塞启动；`outboxLoad/outboxSave` 两 IPC，preload 透传）；`QueuedMessage` 上移为共享类型（`src/shared/types.ts`，preload/main/渲染三端共用，chatStore 保留 re-export，Composer 旧 import 不用改）；`chatStore.init` 与 sessionList/settings 并行读回恢复，**恢复时统一清 `steering` 标记**（重启后引擎进程已死、不再有 `user.echo` 回显，留着会永久卡「引导中」），主进程 load 时校验绝对路径附件不存在则丢弃只留文本（相对路径原样保留）；落盘触发覆盖全部队列变更点——`enqueueTo`/`removeQueued`/`moveQueued`/`steerQueued`、自动派发移除（`dispatchNextQueued`）、user.echo 确认回显移除、删除会话清队列，均 300ms 防抖 + `beforeunload` 兜底 flush；派发语义不变：重启后会话是 closed，恢复队列不自发外发，进会话发消息后回合结束自动派发链路按序补发

> [← 返回总览](../index.md)
