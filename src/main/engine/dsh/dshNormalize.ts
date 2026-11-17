/**
 * dshNormalize — DSH（deepseek-harness）wire 帧与会话事件归一化。
 *
 * 从 `protocol.ts` 拆出（保持纯函数、无 electron/logger 依赖），所有归一化类型
 * 与入口仍由 `protocol.ts` 统一 re-export。
 */
/** TokenUsage（一次真实 API 调用；三 input 字段互斥计数，billed input = 三者之和）。 */
export interface DshTokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

/** ask_user 单问（user-questions 瀑布 request.questions 的宽容读取面）。 */
export interface DshQuestion {
  id: string;
  question: string;
  header?: string;
  detail?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
  /** 调用方声明的**呈现意图**（`AskUserQuestionIntent`，dsh 侧只读 `kind`/`approve`）。
   *  目前唯一取值 `plan-review`（`exit_plan_mode` 提交计划评审）—— 它只改**呈现**、
   *  不改协议：答案仍是选中的 option label。适配器据此把该提问渲染成计划评审
   *  （标题本地化、正文取 `detail` 的纯计划 markdown、选项按 approve 语义着色），
   *  而不是一张看不出是「计划评审」的通用提问卡。 */
  intent?: { kind: string; approve?: string };
}

/** 模型路由选择（session/selectModel 请求与 modelSelection 投影共用面）。 */
export interface DshModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

/** 上下文占用投影（token-meter 的 ContextPressureProjection wire 面宽容读取）。
 *  used = projectedTokens ?? pressureTokens（占用分子，全新会话无计量 = 缺省）；
 *  size = contextWindow（request/context 学得的窗口，未知 = 缺省）。 */
export interface DshContextPressure {
  used?: number;
  size?: number;
}

/** 回合终止原因（TurnEndReasonMap 的宽容读取面；未知 kind 归 'unknown'）。 */
export type DshTurnEndReason = 'completed' | 'aborted' | 'blocked' | 'error' | 'max-tokens' | 'interrupted' | 'forked' | 'unknown';

/**
 * 图片附件的准入类型（dsh 源码 `ImageMediaType` 的**手写镜像**）。
 *
 * 为什么不 import `codec/dshCodec` 的 `DSH_IMAGE_MEDIA_TYPES`：那是**写侧**（跨引擎
 * 交接合成会话文件）的常量，而本文件是协议层 —— 协议层 import codec 会把 zstd 后端
 * 一整条链拖进纯 wire 解析（且既有分层是 codec → protocol，反向会成环）。wire 校验
 * 必须自带运行时白名单；两处任何一侧新增类型都要同步另一侧（官方 `ui-tool` 的镜像
 * 常量同样是手写的，同一取舍）。
 */
const DSH_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/**
 * 一条**结构合法**的图片附件引用（`content[]` 里的 `{type:'image',attachment}` 块）。
 *
 * 形状口径 = dsh 源码 `payload-validation.ts` 的 `imageAttachmentValue`（键集恰好
 * `{attachmentId,mediaType,bytes,width,height}` + 可选 `name` **与 `originalDimensions`**；
 * mediaType 四型白名单；width/height 正整数）；其中 `originalDimensions` 本端**允许存在
 * 但不取用**（无消费方，故 `DshImageAttachmentRef` 不声明它）。注意本层**只判形状**：
 * `attachmentId` 的 `sha256:<64hex>` 格式
 * 与实体是否存在交给适配器 —— 那里本来就要读盘，读不到会如实降级并记账。
 */
export interface DshImageAttachmentRef {
  attachmentId: string;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
  name?: string;
}

/** 被丢弃的图片块（畸形引用）—— 审计口径见 DshAdapter 的 compatAudit 记账。 */
export interface DshDroppedImage {
  reason: 'malformed';
}

/** tool/result 的正文/图片通道：v4 平铺在 `message.content[]`、v3 嵌在 ToolResultBlock
 *  的 `content[]`（空则回落外层）—— 两代形态共取同一份 span。 */
function toolResultBodies(content: unknown[], block: Record<string, unknown> | undefined): unknown[] {
  const inner = block !== undefined && Array.isArray(block.content) ? block.content : [];
  return inner.length > 0 ? inner : content;
}

/** 从结果 content 里挑出图片引用块：合法的进 `images`，畸形的进 `dropped`（不抛错）。 */
function imagePartsOf(bodies: unknown[]): { images: DshImageAttachmentRef[]; dropped: DshDroppedImage[] } {
  const images: DshImageAttachmentRef[] = [];
  const dropped: DshDroppedImage[] = [];
  for (const b of bodies) {
    if (!isObj(b) || b.type !== 'image') continue;
    const ref = parseImageAttachment(b.attachment);
    if (ref) images.push(ref);
    else dropped.push({ reason: 'malformed' });
  }
  return { images, dropped };
}

/**
 * 图片块引用 → 归一化引用；**严格拒绝**任何与 dsh 校验器不符的形态（宁可丢一张图并
 * 记账，也不让一个坏引用在下游被当路径拼出来 —— 那会读错盘或抛死回合）。
 */
function parseImageAttachment(value: unknown): DshImageAttachmentRef | undefined {
  if (!isObj(value)) return undefined;
  const attachmentId = strOr(value.attachmentId);
  const mediaType = strOr(value.mediaType);
  if (!attachmentId || !mediaType || !DSH_IMAGE_MEDIA_TYPES.has(mediaType)) return undefined;
  // countValue（非负整数）/ positiveIntegerValue（正整数）逐条对齐源码校验口径。
  const bytes = numOr(value.bytes);
  if (bytes === undefined || !Number.isInteger(bytes) || bytes < 0) return undefined;
  const width = numOr(value.width);
  const height = numOr(value.height);
  if (width === undefined || height === undefined || !Number.isInteger(width) || !Number.isInteger(height)) return undefined;
  if (width <= 0 || height <= 0) return undefined;
  const name = strOr(value.name);
  return { attachmentId, mediaType, bytes, width, height, ...(name === undefined ? {} : { name }) };
}

// ------------------------------------------------------- normalized events

/**
 * 归一化内部事件 — adapter 唯一面对的事件类型。会话日志事件（follow 流）带
 * seq（断线重连后按 seq 去重补档）；$events 瀑布/广播与实时 assistant-stream
 * 帧无 seq（后者靠 attemptId 与前缀比对补档）。
 */
export type DshNormalizedEvent =
  /** follow 流首帧：最近窗口历史（逐条原始事件、过滤已知静默类型，各携 seq）
   *  + 投影里的模型路由（无 modelSelection 键 = undefined；有键但无选择 = null）
   *  与上下文占用（contextPressure 同理：无键 = undefined，有键但无计量 = null）。 */
  | { kind: 'followSnapshot'; sessionId: string; cursor: number; events: DshNormalizedEvent[]; hasMore?: boolean; modelSelection?: DshModelSelection | null; contextPressure?: DshContextPressure | null; agentPresetProjection?: string; goalProjection?: { objective: string; status: 'active' | 'paused' | 'blocked' | 'complete'; tokensUsed: number; timeUsedSeconds: number; roundsStarted?: number; maxGoalRounds?: number; createdAtMs?: number; updatedAtMs?: number } | null; todosProjection?: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }> | null; planProjection?: { active: boolean } | null }
  | { kind: 'turnStart'; sessionId: string; turn: number; seq?: number; time?: number }
  | { kind: 'turnEnd'; sessionId: string; turn: number; reason: DshTurnEndReason; errorMessage?: string; seq?: number; time?: number }
  /** 实时正文增量（assistant-stream chunk；attemptId 用于 attempt 连续性判别）。 */
  | { kind: 'textDelta'; sessionId: string; text: string; attemptId?: string; seq?: number; time?: number }
  /** 实时思考增量（同上）。 */
  | { kind: 'thinkingDelta'; sessionId: string; text: string; attemptId?: string; seq?: number; time?: number }
  /** follow 快照的进程内 attempt 基线（紧凑 stream 展开后的正文/思考全文；
   *  无活跃 attempt = 无 attemptId）。 */
  | { kind: 'assistantBaseline'; sessionId: string; attemptId?: string; text: string; thinking: string }
  /** step 级 settlement（assistant/message）：正文/思考全文 + usage ——
   *  实时帧曾丢档时由 adapter 按前缀比对补缺口、补 usage。 */
  | { kind: 'assistantSettled'; sessionId: string; turn: number; step: number; text: string; thinking: string; usage?: DshTokenUsage; seq?: number; time?: number }
  /** 用户消息落库回声（source.rpcId = prompt/steer 的 requestId — steer 确认用）。 */
  /** 用户消息落库（source.rpcId 用于 steer 确认）。`goalRound` 仅在
   *  source.kind='goal'（引擎自动续跑轮次）时出现 —— 见 goalChange 注释。
   *  `sourceKind`/`sourceSummary`/`senderSessionId` 是**归因**（宿主后台任务结算
   *  通知 `tool-jobs` 等）：消息本身照常按用户消息渲染，适配器另据它收子代理卡。 */
  | { kind: 'userMessage'; sessionId: string; messageId: string; rpcId?: string; goalRound?: number; sourceKind?: string; sourceSummary?: string; senderSessionId?: string; text?: string; seq?: number; time?: number }
  /** `agent/inbox/spliced`：引擎待处理收件箱（next-turn / next-step）的一次变更。
   *
   *  steer 撤回的**唯一坐标来源**：`session/prompt{mode:'steer'}` 被引擎受理后，
   *  `agent.steer(message)` 把消息插入 next-step，落一条
   *  `{target:'next-step', start, inserted:[UserMessage]}`；`inserted[].id` 是引擎
   *  收件箱项 id（`session/updateQueue` 的 itemId），`inserted[].source.rpcId` 是
   *  prompt 的 requestId（对上本端在途 steer）。撤回 = 按该 itemId 发
   *  `session/updateQueue{action:{kind:'remove'}}`。
   *
   *  `outcome:'canceled'` 出现在引擎**丢弃**待处理项时（取消回合会清空 next-step /
   *  next-turn），此时 `removedCount` 有值、`inserted` 为空 —— 载荷不携被移除项的
   *  身份，只能做 best-effort 归因（见 DshAdapter.applyInboxSpliced）。 */
  | { kind: 'inboxSpliced'; sessionId: string; target: string; inserted: Array<{ id: string; rpcId?: string }>; removedCount?: number; outcome?: string; seq?: number; time?: number }
  /** 模型请求一次工具调用（参数已拼装为完整 JSON 串；0.1.2 起无 view 槽）。 */
  | { kind: 'toolCall'; sessionId: string; callId: string; name: string; argumentsText: string; seq?: number; time?: number }
  /** meta = 工具自报 presentationMeta（minimal preset 的持久 shell 未声明，防御性透传）。
   *  `images` = 结果 content 里的图片引用块（read_image / 插件工具 / MCP 截图的唯一
   *  载体，官方客户端同样直接读 content、不读 meta）；只有**结构合法**的引用才在这里，
   *  畸形引用落入 `droppedImages`（适配器据它 compatAudit 记账，绝不静默蒸发）。
   *  bytes 不在本层读盘：引用→字节由适配器落工具卡（见 DshAdapter 的图片落卡）。 */
  | { kind: 'toolResult'; sessionId: string; callId: string; isError: boolean; text: string; meta?: unknown; images?: DshImageAttachmentRef[]; droppedImages?: DshDroppedImage[]; seq?: number; time?: number }
  /** 一次真实 API 调用的 token 计量（assistant-stream 的 usage chunk；
   *  settlement 兜底走 assistantSettled.usage，二者互斥由 adapter 判重）。 */
  | { kind: 'usage'; sessionId: string; usage: DshTokenUsage; seq?: number; time?: number }
  /** 路由元数据（request/context：provider/model/contextWindow，变化时才记）。 */
  | { kind: 'requestContext'; sessionId: string; provider: string; model: string; contextWindow?: number; seq?: number; time?: number }
  /** goal 全量快照（`goal/change` 会话事件）；goal=null 表示已清除。
   *  `roundsStarted`/`maxGoalRounds` 仅在此事件里出现（见 normalizeGoalChange）。 */
  | { kind: 'goalChange'; sessionId: string; operation: string; goal: { objective: string; status: 'active' | 'paused' | 'blocked' | 'complete'; tokensUsed: number; timeUsedSeconds: number; roundsStarted?: number; maxGoalRounds?: number; createdAtMs?: number; updatedAtMs?: number } | null }
  /** `subagent/catalog`：父会话里一条**子代理创建事实**（子会话 id + 模式 + 派发描述）。
   *  载荷**不带 callId** —— 与发起它的 `tool/call` 的关联由适配器按
   *  「label === 派发 description」回填（见 DshAdapter 的子代理台账；这是父流上
   *  唯一的子代理身份来源）。`name` 是 0.2.2-alpha.3 起 v3 载荷新增的**同级唯一
   *  子代理名**（`agent-1` / `reviewer/checker`），旧载荷缺省。 */
  | { kind: 'subagentCatalog'; sessionId: string; childId: string; childCreatedAt?: number; mode: string; label?: string; name?: string; seq?: number; time?: number }
  /** 子代理**结算通知**（`user/message` 的 source.kind='subagent-settled'）——
   *  父流上**唯一**可靠的子代理终态信号（无逐子代理进度/用量通道）。
   *  `summary` 是宿主写的一行结算文案（「… finished and will do no further work…」/
   *  「… failed before it finished.」等，见 statusOfSubagentSettlement）；
   *  `text` 是其后的子代理收尾正文（summary 块与「Its closing message:」引导行已剥）。 */
  | { kind: 'subagentSettled'; sessionId: string; childId: string; summary: string; text: string; seq?: number; time?: number }
  /** $events 瀑布：approval/request（应答 = respondEvent result:'allowed-once'|'rejected'）。 */
  | { kind: 'approvalRequested'; sessionId: string; eventId: string; toolName: string; callId?: string; reason?: string }
  /** $events 瀑布：user-questions/request（minimal preset 无 ask_user，防御性处理）。 */
  | { kind: 'questionRequested'; sessionId: string; eventId: string; questions: DshQuestion[] }
  /** $events cancel：瀑布撤回（他端已答 / 回合取消），按 eventId 收卡。 */
  | { kind: 'waterfallCancelled'; sessionId: string; eventId: string }
  /** WS 断连（换代前）广播：未决瀑布卡全清，重连后服务端重投重建。 */
  | { kind: 'eventsReset' }
  /** 宿主级 agent 错误（api-session/error emit：无回合位置的活体失败）。 */
  | { kind: 'agentError'; sessionId: string; message: string }
  /** dsh `todo/write` 全量待办快照（`tool-todo` 插件的 write 动作）。
   *  **整表替换**（last-write-wins，无 id / 无稳定身份）→ 空数组 = 清空清单。
   *  映射到 CyberSlots 的 `plan.update`（待办行条），与其余 5 家引擎的 todo 工具同构。 */
  | { kind: 'todoWrite'; sessionId: string; todos: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>; seq?: number; time?: number }
  /** dsh 的 `plan/mode` 会话事件（plan-mode 插件 append 的 {active} 全量替换）：
   *  /plan 进、/plan off 出、exit_plan_mode 审批通过后都落一条。适配器据此
   *  校正 Plan 开关 UI 态。 */
  | { kind: 'planMode'; sessionId: string; active: boolean; seq?: number; time?: number }
  /** 上下文压缩事件对（`compaction/start` / `compaction/end`，引擎保证**每个 compactionId
   *  恰有一条 end**，成功与失败都会落，见 `compaction-basic/region.ts`）。
   *
   *  `sourceCommandId` 区分归属，**不是可选的装饰**：
   *  - 有值 = 用户手动 `/compact`（命令通道，`commands/execute` 有阻塞式回执）——
   *    卡由 `DshAdapter.compact()` 按回执逐档收，事件侧必须跳过，否则同一次压缩出两张卡；
   *  - 无值 = 引擎**自动压缩**（阈值触发，没有 RPC 回执面）—— 卡只能由这对事件驱动，
   *    这也是本端消费它们的唯一理由（此前整族登记静默，自动压缩对用户完全不可见）。
   *
   *  `error` 是引擎给出的中止/失败原因（`aborted` / `changed` / `persistence` 等），
   *  原样进卡面（契约 349：失败绝不冒认成功、原因不得吞掉）。 */
  | { kind: 'compactionStart'; sessionId: string; compactionId: string; sourceCommandId?: string; seq?: number; time?: number }
  | { kind: 'compactionEnd'; sessionId: string; compactionId: string; sourceCommandId?: string; error?: string; seq?: number; time?: number }
  /** dsh 动态工作流（`workflow` 工具）的四条**持久**会话事件 —— 一次 run 的运行树
   *  唯一载体（dsh 自家 ui-workflow-run 也只认这四条）。与 Claude 的 `workflow_agent`
   *  快照不同：这里只有 label/phase/seq/childId/outcome，无 tokens/model 等富字段
   *  （补全需另读子会话 childId）。四条**均无 callId** —— 与发起它的 `tool/call`
   *  关联靠「`run-start` 紧邻 `tool/call` 之后落盘 + name 逐字相等」（实测 seq
   *  740→741 之间无其它事件），台账在 DshAdapter。
   *
   *  事件族（`tool-workflow/*`，log-only 非 surface，只走 follow 不走 page）：
   *  - `run-start{runId,name}` —— 开一条顶层 run 记录；
   *  - `agent-start{runId,seq,label,phase?,childId}` —— 一个成员已发布；
   *  - `agent-end{runId,seq,outcome}` —— 该成员结算（seq 回指 agent-start）；
   *  - `run-end{runId,stopReason}` —— run 收尾。
   *  仅**顶层**调用落盘（子代理内发起的 workflow 不落盘）。
   *
   *  ⚠ 载荷里的 `seq` 是**成员序号**（agent-start/agent-end 用它配对），与本类型
   *  外层携带的**日志 seq**（由 `normalizeWireEvent` 注入）同名不同义 —— 故成员序号
   *  归一为 `memberSeq`，避免被外层 seq 覆写。 */
  | { kind: 'workflowRunStart'; sessionId: string; runId: string; name: string; seq?: number; time?: number }
  | { kind: 'workflowAgentStart'; sessionId: string; runId: string; memberSeq: number; label: string; phase?: string; childId: string; seq?: number; time?: number }
  | { kind: 'workflowAgentEnd'; sessionId: string; runId: string; memberSeq: number; outcome: string; seq?: number; time?: number }
  | { kind: 'workflowRunEnd'; sessionId: string; runId: string; stopReason: string; seq?: number; time?: number }
  /** `llm/retry`：一次失败的模型请求已排定自动重试（durable、无 surface）。
   *  这是**重试期间唯一可观测的信号** —— dsh 的 stream idle timeout 默认 5 分钟，
   *  失败前的整段静默只有这条事件能解释；适配器据此投会话内公告（见
   *  DshAdapter.announceRetry）。`retry` 从 1 起；`maxRetries` 仅 normal 模式有
   *  （always 模式无界，缺键）。 */
  | {
      kind: 'retryScheduled';
      sessionId: string;
      retryId: string;
      turn: number;
      step: number;
      provider: string;
      mode: string;
      retry: number;
      maxRetries?: number;
      delayMs?: number;
      failureMessage?: string;
      failureCode?: string;
      seq?: number;
      time?: number;
    }
  /** 逻辑流自身的错误/终结帧（impl 中途崩溃、session-not-found 等）。 */
  | { kind: 'streamError'; sessionId?: string; message: string }
  /** 未知帧 / 未知会话事件 / 未知 chunk — 调用方记 compatAudit。 */
  | { kind: 'unknown'; sessionId?: string; frameType: string; raw: unknown };

/**
 * 已知且刻意静默的会话事件类型（SessionEventMap 中本客户端不消费的分支）：
 * step 边界（工具卡与 usage 已覆盖可观测面）；assistant/attempt 是无可视正文的
 * 失败/重试 settlement（实时帧已呈现部分输出，再出账会双计）；system/message 是
 * 系统提示词 surface 节点（v3 起每回合落一条，本客户端不自建镜像）；command/
 * permission/sandbox/approval 审计对（/permission 断言的状态回声与审批审计，
 * 适配器以瀑布/应答为准）；end-seed、
 * 自动标题、模型选择落库（投影已读）、preset 选中回声、PTC 派发对
 * （minimal preset 不挂 code-mode 插件，防御性静默）。
 *
 * ⚠ `agent/inbox/spliced` **不在**此列（2026-10-20 接线）：它曾因「收件箱无 UI 面」
 * 被静默，但 steer 撤回必须知道引擎收件箱项的 `id`（`session/updateQueue` 的
 * itemId），而 `inserted[].source.rpcId` 是唯一能把在途 steer 与引擎项对上号的
 * 凭据 —— 静默会让「引导中」永远拿不到撤回坐标（只能落到 unknown）。现归一为
 * `inboxSpliced` → 适配器登记 engineItemId / 处理 `outcome:'canceled'`。
 *
 * ⚠ `llm/retry` **不在**此列（2026-10-18 接线）：它曾因「无对应 UI 面」被静默，
 * 但重试等待期**没有任何其它 surface 帧** —— stream idle timeout 默认 5 分钟，
 * 用户只看到「Working…」，与真卡死同形（真机事故：直连上游 h2 流卡死，会话停在
 * 重试链里 20 分钟无任何提示）。现归一为 `retryScheduled`，适配器按重试链投
 * 一条 `system.notice`。`llm/retry-started` 仍静默：它只标记退避结束、无新增
 * 用户可行动信息（同一链的首帧公告已覆盖）。
 *
 * ⚠ `todo/write` **不在**此列（2026-10-02 接线）：它曾因「协议无原生计划通道」
 * 的旧判断被静默，但 dsh 的 `tool-todo` 插件确实发这条全量快照，且载荷与
 * CyberSlots 的 `PlanEntry` 几乎同形 —— 静默会让 dsh 会话的待办行条永不出现
 * （其余 5 家引擎都有）。现归一为 `todoWrite` → 适配器投 `plan.update`。
 *
 * ⚠ `command/run` / `command/done`（U1 收口后的口径）：这两条事件本身仍是
 * **log-only**（服务端 `appendLifecycle` 直写，无 surfaceOp），本端**继续不消费**
 * —— 原先「静默」的理由（「命令回执由适配器按应答为准」）**只对了一半**：
 * 适配器确实能从 `commands/execute` 的 RPC 回执读到结果，但旧实现把成功路径的
 * `result.text` 丢掉了，于是「命令事件静默 + 回执被丢弃」= 只靠回执表达结果的
 * 命令（如 /feedback）点了没反应。现由 `DshAdapter.runSlashCommand` 把成功回执
 * 文本经 `system.notice` 投影给用户，本表保持静默才有依据（事件回放会与 RPC
 * 回执**双份**呈现）。故此处静默的理由已部分作废、改为「回执的权威来源是 RPC
 * 结果而非事件流」。
 */
const KNOWN_IGNORED_SESSION_EVENTS = new Set([
  'step/start', 'step/end',
  'assistant/attempt',
  'system/message',
  'llm/retry-started',
  'request/header', 'session/end-seed', 'command/run', 'command/done',
  'permission/preset', 'sandbox/mode', 'approval/policy', 'approval/asked', 'approval/decided',
  'session/title', 'session/title-llm-request',
  'model/selection', 'agent-preset/selected',
  'tool/ptc-dispatch-start', 'tool/ptc-dispatch',
  // 压缩族：`compaction/start` / `compaction/end` **已不在静默表**（2026-11-05 接线）：
  // 自动压缩（阈值触发，无 RPC 回执面）此前对用户完全不可见 —— 上下文占用凭空下降、
  // 对话流没有任何记录。两条事件归一为 `compactionStart` / `compactionEnd`，由适配器
  // 出卡（手动 `/compact` 的卡仍由 `compact()` 按命令回执收，事件按 sourceCommandId 跳过）。
  // 仍静默的只有 `compaction/summary`（整段摘要正文，卡面不需要、回放还会撑大事件流）
  // 与 `compaction/prune`（图片/大块的剪枝审计，无用户面）。
  'compaction/summary', 'compaction/prune',
  // 0.2.x 新增事件族：本程序不消费（模型注入 / 反馈 / 钩子 / 后台作业 / 团队 /
  // 调度 / 工作目录 / 原生产出物镜像 / 子代理描述符）—— 登记为刻意静默，避免
  // unknown 审计被新词汇灌满而掩盖真正的协议漂移。
  'deliverables/presented', 'developer/message',
  'feedback/message-delete', 'feedback/message-put', 'feedback/record',
  'hook/invoked', 'hook/result',
  'image/offload', 'job/registered', 'job/settled', 'schedule/change',
  'session-log-deepseek/delivery-accepted',
  'subagent/descriptor', 'subagent/model-selection-policy',
  'team/member', 'team/message/delivered', 'team/message/queued', 'team/mode', 'team/task',
  'web/deepseek-search-llm-request', 'working-directory/change', 'workspace/changes',
]);
/** 已知且刻意静默的 chunk 类型（block 边界 / 工具参数增量：卡片由 tool/call 事件驱动）。 */
const KNOWN_IGNORED_CHUNKS = new Set(['block-start', 'tool-call-delta', 'block-end', 'finish']);

/** 会触发模型目录重拉的宿主转发事件子集（remote-events 白名单的子集）。
 *  `llm/models-updated`（0.2.x）是 provider 模型清单变化，与 adapters 变更同等。 */
const DSH_CATALOG_SIGNAL_EVENTS = new Set(['llm/adapters-updated', 'llm/models-updated', 'settings/document-updated']);
/**
 * 已知且刻意静默的 $events emit 事件（remote-events 白名单的其余成员：
 * 会话列表/状态/活动推送、凭据引用、cordis 自检族 —— 本客户端不自建这些镜像）。
 *
 * 注：`commands/change` **已移出**本表 —— 命令注册表是真消费的面（见
 * `normalizeEventsItem` 的 commandsChange 分支）。`agent-preset/selected` 仍静默：
 * preset 是会话身份且建会话即锁定、无中途切换入口（契约 268），不存在需要按会话
 * 重置命令目录的场景，登记进静默表（而非当 unknown 记账）以免掩盖真漂移。
 */
const KNOWN_IGNORED_EMITS = new Set([
  // 权限选项由客户端固定提供，不消费宿主动态目录。
  'permission-presets/catalog-changed',
  'agent-preset/selected',
  'api-session/activity', 'api-session/added', 'api-session/removed', 'api-session/status',
  'credentials/reference-updated',
  'cordis/request-run', 'cordis/request-run-resolved',
  'cordis/dynamic-package', 'cordis/dynamic-retract',
  'cordis/inspect-query', 'cordis/inspect-query-resolved',
  // 0.1.7 起进入转发白名单的插件管理族。本程序**不装/不管插件、不自建管理镜像**
  //（没有插件面板/清单/安装入口），但「已配置插件的应用面」必须如实回声 —— 故
  // `plugin-manager/changed` **已移出本表**（见 normalizeEventsItem 的 pluginsChange
  // 分支：它是 profile 插件拓扑变了的信号，消费方据此提示「新建会话」）。
  // 安装日志/安装进度是**安装过程**的流式诊断（本程序不发起安装）→ 仍静默；
  // 不登记会持续产生 unknown-event 审计噪音，而噪音会掩盖真正的漂移。
  'plugin-manager/install-log', 'plugin-manager/install-state',
  // 0.2.x 新增转发事件：凭据记录（模型清单已由 llm/models-updated 覆盖）、
  // goal 进程内激活（持久态走 goal/change + goal 投影）、插件更新/市场、调度、
  // deepseek 账号登录态 —— 均非本客户端自建镜像 → 静默。
  'credentials/record-updated', 'goal/activation-changed',
  'plugin-manager/update-state', 'plugin-market/changed', 'schedule/changed',
  'deepseek-account/session-expired', 'deepseek-account/model-sign-in-required',
  'web/providers-changed',
]);

// ------------------------------------------------------- $events 帧归一化

/** $events 逻辑流 item.value 的归一化结果（null = 已知静默帧）。 */
export type DshEventsItem =
  | DshNormalizedEvent
  | { kind: 'ready'; clientId: string; home?: string }
  | { kind: 'catalogSignal'; event: string }
  /** 命令注册表变更（宿主级、无 sessionId）：消费方按会话重拉 commands/list。 */
  | { kind: 'commandsChange' }
  /** 插件配置/组合变更（`plugin-manager/changed`，宿主级 + profile 级 --
   *  改动影响使用同一 profile 的全部会话）。`reason` 是宿主给出的变更来源
   *  （plugin/bundle/install/remove），只作归因记录，**不参与任何判据**
   *  （未知来源照常当变更，见白名单而非前缀匹配的反向用例）。 */
  | { kind: 'pluginsChange'; reason: string };

/** $events 帧 → 归一化事件 / ready / 目录失效信号 / null（已知静默）。 */
export function normalizeEventsItem(value: unknown): DshEventsItem | null {
  if (!isObj(value)) return null;
  switch (value.type) {
    case 'ready':
      return { kind: 'ready', clientId: strOr(value.clientId) ?? '', home: isObj(value.host) ? strOr(value.host.home) : undefined };
    case 'emit': {
      const event = strOr(value.event) ?? '';
      if (DSH_CATALOG_SIGNAL_EVENTS.has(event)) return { kind: 'catalogSignal', event };
      // 命令注册表变更（`commands/change(): void`，**宿主级无参**；官方客户端同款
      // 全量失效）。插件注册/注销命令后由宿主广播 —— 不消费就会让新命令永久不可见。
      if (event === 'commands/change') return { kind: 'commandsChange' };
      // 插件配置/组合变更（`plugin-manager/changed(change:{reason})`，packages/boot/
      // plugin-manager/src/index.ts 的 845 行 —— 管理器每次操作收尾都发；HMR 监视到
      // 的手工编辑**不发**）。宿主级无 sessionId：改动影响该 profile 的全部会话。
      if (event === 'plugin-manager/changed') {
        const args = Array.isArray(value.args) ? value.args : [];
        const change = isObj(args[0]) ? args[0] : {};
        // reason 只作归因记录；缺失/未知一律落到 'unknown' —— **绝不**用 reason 值
        // 反推「是不是真变更」（未知来源同样是变更，白名单语义不看前缀也不看取值）。
        return { kind: 'pluginsChange', reason: strOr(change.reason) ?? 'unknown' };
      }
      if (event === 'api-session/error') {
        const args = Array.isArray(value.args) ? value.args : [];
        return { kind: 'agentError', sessionId: strOr(args[0]) ?? '', message: strOr(args[1]) ?? 'agent error' };
      }
      if (KNOWN_IGNORED_EMITS.has(event)) return null;
      return { kind: 'unknown', frameType: `emit:${event}`, raw: value };
    }
    case 'waterfall': {
      const event = strOr(value.event) ?? '';
      const eventId = strOr(value.eventId) ?? '';
      const sessionId = strOr(value.agentId) ?? '';
      const request = isObj(value.request) ? value.request : {};
      if (!eventId || !sessionId) return { kind: 'unknown', frameType: `waterfall:${event}:missing-id`, raw: value };
      if (event === 'approval/request') {
        return {
          kind: 'approvalRequested',
          sessionId,
          eventId,
          toolName: strOr(request.toolName) ?? 'tool',
          callId: strOr(request.callId),
          reason: strOr(request.reason),
        };
      }
      if (event === 'user-questions/request') {
        return { kind: 'questionRequested', sessionId, eventId, questions: parseQuestions(request.questions) };
      }
      return { kind: 'unknown', frameType: `waterfall:${event}`, raw: value };
    }
    case 'cancel': {
      const eventId = strOr(value.eventId) ?? '';
      return eventId ? { kind: 'waterfallCancelled', sessionId: '', eventId } : null;
    }
    default:
      return { kind: 'unknown', frameType: `events:${String(value.type)}`, raw: value };
  }
}

// ------------------------------------------------------- follow 帧归一化

/** follow 逻辑流 item.value → 归一化事件（null = 已知静默）。 */
export function normalizeFollowItem(sessionId: string, value: unknown): DshNormalizedEvent | null {
  if (!isObj(value)) return null;
  if (value.type === 'snapshot') {
    const projections = isObj(value.projections) ? value.projections : {};
    const values = isObj(projections.values) ? projections.values : {};
    const modelSelection = 'modelSelection' in values ? parseModelSelection(values.modelSelection) : undefined;
    const contextPressure = 'contextPressure' in values ? parseContextPressure(values.contextPressure) : undefined;
    // agentPreset 投影：**恢复会话的权威来源**。引擎启动时读取，冷启和重连均以此为准。
    // `null` = 引擎侧明确无 preset（与「缺键」同义），'' 视作 null。
    const agentPresetProjection = 'agentPreset' in values ? parseAgentPreset(values.agentPreset) : undefined;
    // goal 投影（**权威**，见 parseGoalProjection）：不依赖 records 窗口，是跨
    // 「程序退出/长时间重连」恢复 goal 状态的可靠来源。
    const goalProjection = 'goal' in values ? parseGoalProjection(values.goal) : undefined;
    // todos 投影（**权威**，同 goal 的论证）：`todo/write` 是**尾部窗口**里的 durable
    // 事件，长会话重启后早已滚出 records 窗口 → 只回放 records 恢复不出当前待办
    //（行条消失，要等下一次 todo_write 才重现）。服务端按自身状态维护该投影
    //（`SessionProjectionStateMap.todos`，`turn/start` 清空、write 整表覆盖），
    // 故与 goal 一样取它作权威恢复源。`null` = 引擎侧确无待办（与「缺键」不同）。
    const todosProjection = 'todos' in values ? parseTodosProjection(values.todos) : undefined;
    // plan 投影（**权威**，同 goal/todos 的论证）：`plan/mode` 是尾部窗口里的
    // durable 事件，长会话重启后早已滚出 records 窗口 —— 只回放 records 恢复不出
    // 「仍在计划态」（开关熄灭，模型实际仍受 plan 策略约束）。键缺席（preset 未
    // 挂载 plan-mode，如 minimal；或旧版服务端）= undefined，调用方退回 records。
    const planProjection = 'plan' in values ? parsePlanProjection(values.plan) : undefined;
    const events: DshNormalizedEvent[] = [];
    for (const record of Array.isArray(value.records) ? value.records : []) {
      const evt = normalizeHistoryRecord(sessionId, record);
      if (evt) events.push(...evt);
    }
    // 进程内 attempt 基线排在历史之后：adapter 只在重连补档时按它补实时文本缺口。
    const baseline = normalizeAssistantBaseline(sessionId, value.assistantStream);
    if (baseline) events.push(baseline);
    // `hasMore` 是**服务端的截断声明**（快照是尾部窗口，true = 前面还有没取到的历史）。
    // 必须原样带出：子代理转录据此如实标 `tooLarge` —— 丢掉它会把「只看到尾部」
    // 伪装成「这就是全部」，而任务书恰好在被截掉的那一头。
    return { kind: 'followSnapshot', sessionId, cursor: numOr(value.cursor) ?? -1, events, ...(value.hasMore === true ? { hasMore: true } : {}), modelSelection, contextPressure, agentPresetProjection, goalProjection, todosProjection, planProjection };
  }
  if (value.type === 'event') return normalizeWireEvent(sessionId, value.event);
  if (value.type === 'assistant-stream') return normalizeAssistantFrame(sessionId, value.frame);
  return { kind: 'unknown', sessionId, frameType: `follow:${String(value.type)}`, raw: value };
}

/** 快照 records 条目 → 零或多个归一化事件（0.1.3 起 records 只有逐条原始事件）。 */
function normalizeHistoryRecord(sessionId: string, record: unknown): DshNormalizedEvent[] | null {
  if (!isObj(record)) return null;
  if (record.type === 'event') {
    const evt = normalizeWireEvent(sessionId, record.event);
    return evt ? [evt] : null;
  }
  return [{ kind: 'unknown', sessionId, frameType: `record:${String(record.type)}`, raw: record }];
}

/** SessionWireEvent {type, seq, time, data} → 归一化事件（携 seq/time）。 */
function normalizeWireEvent(sessionId: string, event: unknown): DshNormalizedEvent | null {
  if (!isObj(event)) return { kind: 'unknown', sessionId, frameType: 'event(non-object)', raw: event };
  const seq = numOr(event.seq);
  const time = numOr(event.time);
  const evt = normalizeSessionEvent(sessionId, event);
  // seq 与 time 同处盖章：time 是转录条目 ts（→ createdAt）的唯一时间源，决定
  // 子代理过程的折叠耗时与思考「for Ns」。缺 time 不塞键 —— 下游 `evt.time ?? 0`
  // 回退，与「事件不带 time」等价，不伪造 0 之外的值。
  if (evt && seq !== undefined && evt.kind !== 'unknown') {
    const stamped = evt as { seq?: number; time?: number };
    stamped.seq = seq;
    if (time !== undefined) stamped.time = time;
  }
  return evt;
}

/** 会话事件 → 归一化事件。data 是宽载荷，按类型浅读取。 */
function normalizeSessionEvent(sessionId: string, event: Record<string, unknown>): DshNormalizedEvent | null {
  const type = strOr(event.type) ?? '';
  const data = isObj(event.data) ? event.data : {};
  switch (type) {
    case 'turn/start':
      return { kind: 'turnStart', sessionId, turn: numOr(data.turn) ?? 0 };
    case 'turn/end':
      return normalizeTurnEnd(sessionId, data);
    case 'assistant/message':
      return normalizeAssistantMessage(sessionId, data);
    case 'user/message': {
      // source 形态（实测）：
      //   {kind:'user', rpcId, clientTimeZone?} —— 用户 prompt（rpcId = requestId）；
      //   {kind:'plugin'}      —— 同回合 prompt 前宿主另追加（无 rpcId），steer 确认不认；
      //   {kind:'goal', goalId, revision, round} —— **引擎自动续跑轮次**（见下）；
      //   {kind:'agent-message', form:'relay', senderSessionId} —— 子代理主动汇报；
      //   {kind:'subagent-settled', form:'notice', summary, senderSessionId} —— 子代理结算；
      //   {kind:'agent-instructions'|'runtime-context'|'skill-catalog'} —— 宿主注入的
      //     上下文块（非用户输入，也无轮次语义）。
      const source = isObj(data.source) ? data.source : {};
      const kind = strOr(source.kind) ?? '';
      // 子代理结算走独立事件：它是子代理卡的**唯一终态来源**（见 DshNormalizedEvent）。
      // 排在 userMessage 之前归一是刻意的 —— 消费端若先收 userMessage 会把这条通知
      // 当成一条新的用户输入渲染（宿主把它落成 role:'user'，但一条子代理结算不是人说的话）。
      if (kind === 'subagent-settled') {
        const senderSessionId = strOr(source.senderSessionId) ?? '';
        // 无发送者 = 无从归属到任何子代理卡。**不静默丢**：归一为 unknown 让适配器
        // 记账（compatAudit），否则「结算通知没生效」在日志里毫无痕迹。
        if (!senderSessionId) return { kind: 'unknown', sessionId, frameType: 'user/message:subagent-settled-no-sender', raw: event };
        return {
          kind: 'subagentSettled',
          sessionId,
          childId: senderSessionId,
          summary: strOr(source.summary) ?? '',
          text: subagentSettlementBody(data),
        };
      }
      // 续跑轮次是**唯一**的实时轮次信号：goal/change 只在 mutation 时提交，轮次推进
      // 走这条（实测 4 轮 goal：round 1..4 全在此，goal/change 只在 create/complete）。
      // 非 goal 来源**不塞键**（而非塞 undefined）—— 让「有无轮次」在结构上可判。
      const goalRound = kind === 'goal' ? numOr(source.round) : undefined;
      // 正文 = content[] 里 text 块的拼接（引擎按段下发，一条消息可有多块）。
      // 非 text 块（附件 / 图片等）不参与：转录要的是可读文本，二进制块在这里没有落点。
      // 无文本**不塞键**（而非塞空串）—— 「这条消息有没有正文」在结构上可判，
      // 子代理转录据此取派发任务书（见 dshTranscript.ts）。
      const text = (Array.isArray(data.content) ? data.content : [])
        .filter(isObj)
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text as string)
        .join('\n');
      return {
        kind: 'userMessage',
        sessionId,
        messageId: strOr(data.id) ?? '',
        rpcId: strOr(source.rpcId),
        ...(text ? { text } : {}),
        ...(goalRound === undefined ? {} : { goalRound }),
        // 归因（宿主注入的后台任务结算通知等）：消息照常渲染，适配器另据它收卡。
        ...(kind ? { sourceKind: kind } : {}),
        ...(strOr(source.summary) === undefined ? {} : { sourceSummary: strOr(source.summary) }),
        ...(strOr(source.senderSessionId) === undefined ? {} : { senderSessionId: strOr(source.senderSessionId) }),
      };
    }
    // 收件箱变更（steer 撤回的坐标来源，见 inboxSpliced 类型注释）。
    case 'agent/inbox/spliced':
      return normalizeInboxSpliced(sessionId, event, data);
    case 'subagent/catalog':
      return normalizeSubagentCatalog(sessionId, data);
    case 'tool/call':
      return {
        kind: 'toolCall',
        sessionId,
        callId: strOr(data.callId) ?? '',
        name: strOr(data.name) ?? 'tool',
        argumentsText: typeof data.arguments === 'string' ? data.arguments : '',
      };
    case 'tool/result':
      return normalizeToolResult(sessionId, data);
    case 'request/context':
      return {
        kind: 'requestContext',
        sessionId,
        provider: strOr(data.provider) ?? '',
        model: strOr(data.model) ?? '',
        contextWindow: numOr(data.contextWindow),
      };
    case 'goal/change':
      return normalizeGoalChange(sessionId, data);
    case 'llm/retry':
      return normalizeRetryScheduled(sessionId, event, data);
    case 'todo/write':
      return normalizeTodoWrite(sessionId, event, data);
    // plan 态回流（{active} 全量替换；/plan 进、/plan off 出、exit_plan_mode
    // 审批通过都会落一条）—— 适配器据此校正 UI 的 Plan 开关，不信任命令回执
    // 措辞。minimal 下无此事件（plan-mode 未挂载）。
    case 'plan/mode':
      return { kind: 'planMode', sessionId, active: data.active === true };
    // 压缩事件对：手动 `/compact` 与引擎自动压缩共用，`sourceCommandId` 区分归属
    //（见 compactionStart 类型注释）。缺 compactionId 归一 unknown —— 「压缩发生
    // 了但本端认不出是哪一次」必须在 compatAudit 里留痕，不得静默。
    case 'compaction/start':
    case 'compaction/end': {
      const compactionId = strOr(data.compactionId) ?? '';
      if (!compactionId) return { kind: 'unknown', sessionId, frameType: `event:${type}:no-compactionId`, raw: event };
      const sourceCommandId = strOr(data.sourceCommandId);
      const source = sourceCommandId === undefined ? {} : { sourceCommandId };
      if (type === 'compaction/start') return { kind: 'compactionStart', sessionId, compactionId, ...source };
      const error = strOr(data.error);
      return { kind: 'compactionEnd', sessionId, compactionId, ...source, ...(error === undefined ? {} : { error }) };
    }
    // 动态工作流四事件（运行树唯一载体）：全部浅读，缺关键字段则降级 unknown
    // （不静默 —— 静默会让「运行树不出来」在 compatAudit 里毫无痕迹）。
    case 'tool-workflow/run-start': {
      const runId = strOr(data.runId) ?? '';
      if (!runId) return { kind: 'unknown', sessionId, frameType: 'event:tool-workflow/run-start:no-runId', raw: event };
      return { kind: 'workflowRunStart', sessionId, runId, name: strOr(data.name) ?? '' };
    }
    case 'tool-workflow/agent-start': {
      const runId = strOr(data.runId) ?? '';
      const childId = strOr(data.childId) ?? '';
      const memberSeq = numOr(data.seq);
      if (!runId || !childId || memberSeq === undefined) {
        return { kind: 'unknown', sessionId, frameType: 'event:tool-workflow/agent-start:bad-payload', raw: event };
      }
      return {
        kind: 'workflowAgentStart',
        sessionId,
        runId,
        memberSeq,
        label: strOr(data.label) ?? '',
        ...(strOr(data.phase) === undefined ? {} : { phase: strOr(data.phase) }),
        childId,
      };
    }
    case 'tool-workflow/agent-end': {
      const runId = strOr(data.runId) ?? '';
      const memberSeq = numOr(data.seq);
      if (!runId || memberSeq === undefined) {
        return { kind: 'unknown', sessionId, frameType: 'event:tool-workflow/agent-end:bad-payload', raw: event };
      }
      return { kind: 'workflowAgentEnd', sessionId, runId, memberSeq, outcome: strOr(data.outcome) ?? '' };
    }
    case 'tool-workflow/run-end': {
      const runId = strOr(data.runId) ?? '';
      if (!runId) return { kind: 'unknown', sessionId, frameType: 'event:tool-workflow/run-end:no-runId', raw: event };
      return { kind: 'workflowRunEnd', sessionId, runId, stopReason: strOr(data.stopReason) ?? '' };
    }
    default:
      if (KNOWN_IGNORED_SESSION_EVENTS.has(type)) return null;
      return { kind: 'unknown', sessionId, frameType: `event:${type}`, raw: event };
  }
}

/**
 * `agent/inbox/spliced` → 归一化收件箱变更。
 *
 * wire 载荷（`@deepseek-ai/dsh-agent` 的 SessionEventMap 原文）：
 * `{ target: 'next-turn'|'next-step', start, removedCount?, inserted: UserMessage[],
 *    outcome?: 'canceled' }`。`UserMessage = { id, role:'user', content, source }`，
 * `source.kind='user'` 时携 `rpcId`（= session/prompt 的 requestId）。
 *
 * 只取撤回需要的两列：`inserted[].id`（引擎收件箱项 id）与 `source.rpcId`。
 * `id` 缺失的条目丢弃（没有 itemId 就无法撤回）；整个载荷畸形（target 缺失 /
 * inserted 非数组）归一为 unknown 记账 —— 协议漂移不得静默，否则「撤回永远
 * unknown」在日志里毫无痕迹。
 */
function normalizeInboxSpliced(sessionId: string, event: Record<string, unknown>, data: Record<string, unknown>): DshNormalizedEvent {
  const target = strOr(data.target);
  if (!target || !Array.isArray(data.inserted)) {
    return { kind: 'unknown', sessionId, frameType: 'event:agent/inbox/spliced:bad-payload', raw: event };
  }
  const inserted: Array<{ id: string; rpcId?: string }> = [];
  for (const item of data.inserted) {
    if (!isObj(item)) continue;
    const id = strOr(item.id);
    if (!id) continue;
    const source = isObj(item.source) ? item.source : {};
    const rpcId = strOr(source.rpcId);
    inserted.push({ id, ...(rpcId === undefined ? {} : { rpcId }) });
  }
  const removedCount = numOr(data.removedCount);
  const outcome = strOr(data.outcome);
  return {
    kind: 'inboxSpliced',
    sessionId,
    target,
    inserted,
    ...(removedCount === undefined ? {} : { removedCount }),
    ...(outcome === undefined ? {} : { outcome }),
  };
}

/**
 * dsh `todo/write` → 归一化待办快照。
 *
 * 载荷 `{ todos: TodoItem[] }`，`TodoItem = { content, status }`（**刻意最小**：
 * 无 id / 无 priority / 无 activeForm —— 每次 write 是整表替换，故条目无需稳定身份）。
 * `status` 值域 `pending | in_progress | completed` 与 CyberSlots 的 `PlanEntry`
 * **逐字相同**（故直传，不做映射）。**空数组 = 清空清单**（消费端据此清面板）。
 *
 * **畸形载荷与「合法空清单」必须区分**（本仓纪律：不静默丢、要留痕）：
 * `todos` 键缺失 / 非数组 = **协议漂移**（上游改名/改形）→ 返回 `unknown` 记账，
 * 让 compatAudit 看得见；只有**确实是数组**（含合法的 `[]`）才产出 `todoWrite`。
 * 若把畸形一律收敛成「清空」，一次协议漂移会被下游读成「用户清空了待办」而静默
 * 收起行条 —— 正是「静默失效」最难查的形态（对照 `normalizeSubagentCatalog` 对
 * 缺 childId 的处理）。
 *
 * 条目级防御：未知 status 值按 `pending` 收敛（不把未知态谎报成「进行中/已完成」）；
 * `content` 缺失 / 空串 / **纯空白**一律丢弃（渲染层按 content 显示，空白条目会变成
 * 一行空行）—— 与上游 `toTodoList` 的 `trim()` 口径一致。
 */
function normalizeTodoWrite(sessionId: string, event: Record<string, unknown>, data: Record<string, unknown>): DshNormalizedEvent {
  if (!Array.isArray(data.todos)) {
    return { kind: 'unknown', sessionId, frameType: 'event:todo/write:bad-payload', raw: event };
  }
  const todos: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }> = [];
  for (const item of data.todos) {
    if (!isObj(item)) continue;
    const content = (strOr(item.content) ?? '').trim();
    if (!content) continue;
    const s = strOr(item.status) ?? '';
    todos.push({ content, status: s === 'completed' ? 'completed' : s === 'in_progress' ? 'in_progress' : 'pending' });
  }
  return { kind: 'todoWrite', sessionId, todos };
}

/**
 * `goal/change` → 归一化 goal 快照。
 *
 * dsh 的载荷是**全量快照**（非增量）：`operation` ∈ create|edit|pause|resume|
 * complete|blocked|clear；`goal` 是完整快照 `{id, revision, objective, phase,
 * maxGoalRounds}`。`clear` 走的是 tombstone 形状（无 `goal`，带 `cleared`）
 * → 归一为 `goal: null`（与 CyberSlots 的 `goal.update{goal:null}` 同义）。
 *
 * **只取本程序消费的字段**：`phase` 映射到 CyberSlots 的 `GoalInfo.status`
 * （dsh 的 phase 值域 active|paused|blocked|complete 是本程序 status 的子集，
 * 故直传；usageLimited/budgetLimited 本程序有而 dsh 无 → 永不出现）。
 * `tokensUsed`/`timeUsedSeconds`/`tokenBudget` dsh 的 GoalSnapshot **没有**
 * → 留 0（GoalBar 的时间外推退化为恒 0，属展示降级不阻断）。
 *
 * **轮次（`roundsStarted`/`maxGoalRounds`）dsh 有，但此处拿到的不是实时值**：
 * `goal/change` **只在 mutation 时提交**（create/edit/pause/resume/complete/block/
 * clear），续跑轮次**不产生** `goal/change` —— 实测一个 4 轮的 goal，事件序只有
 * seq4 `create{roundsStarted:0}` 与 seq56 `complete{roundsStarted:4}`，
 * 中间的 1/2/3/4 轮全是 `user/message` 携 `source:{kind:'goal', round:N}`
 * （见 normalizeUserMessage）。故这里只给「mutation 时刻的快照值」，
 * **实时推进必须靠 user/message 那一路** —— 只读本函数的轮次会整轮停在 0。
 */
function normalizeGoalChange(sessionId: string, data: Record<string, unknown>): DshNormalizedEvent {
  const operation = strOr(data.operation) ?? '';
  if (operation === 'clear') {
    return { kind: 'goalChange', sessionId, goal: null, operation };
  }
  const g = isObj(data.goal) ? data.goal : undefined;
  if (!g) return { kind: 'goalChange', sessionId, goal: null, operation };
  const goal = parseGoalFields(g, numOr(data.roundsStarted), numOr(data.createdAt), numOr(data.updatedAt), operation);
  if (!goal) return { kind: 'goalChange', sessionId, goal: null, operation };
  return { kind: 'goalChange', sessionId, operation, goal };
}

/**
 * goal 快照 → CyberSlots `GoalInfo` 子集（**事件与投影共用同一映射**，
 * 两条来源的字段口径不可能漂移）。
 *
 * 入参差异只在「轮次/时刻从哪取」：`goal/change` 事件的 `roundsStarted`/`createdAt`/
 * `updatedAt` 挂在**事件 data 顶层**，而 `projections.values.goal` 投影把它们与 `goal`
 * 平级放在同一对象里 —— 故调用方各取各的，本函数只认已取好的值。
 *
 * @param g goal 快照本体（`{objective, phase, maxGoalRounds}`）。
 * @returns null = 无目标（objective 缺失，视同无 goal）。
 */
function parseGoalFields(
  g: Record<string, unknown>,
  roundsStarted: number | undefined,
  createdAtMs: number | undefined,
  updatedAtMs: number | undefined,
  operation: string,
): { objective: string; status: 'active' | 'paused' | 'blocked' | 'complete'; tokensUsed: number; timeUsedSeconds: number; roundsStarted?: number; maxGoalRounds?: number; createdAtMs?: number; updatedAtMs?: number } | null {
  const objective = strOr(g.objective) ?? '';
  if (!objective) return null;
  // phase 缺失时按 operation 反推（不能一律回退 active，否则 pause/complete 错报「进行中」）。
  const phase = strOr(g.phase) ?? operationPhaseFallback(operation);
  return {
    objective,
    status: phase === 'paused' || phase === 'blocked' || phase === 'complete' ? phase : 'active',
    // dsh 的 GoalSnapshot 无 token 计量 → 恒 0（GoalBar 对 dsh 走轮次口径，不读它）。
    tokensUsed: 0,
    timeUsedSeconds: 0,
    ...(roundsStarted === undefined ? {} : { roundsStarted }),
    ...(numOr(g.maxGoalRounds) === undefined ? {} : { maxGoalRounds: numOr(g.maxGoalRounds) }),
    ...(createdAtMs === undefined ? {} : { createdAtMs }),
    ...(updatedAtMs === undefined ? {} : { updatedAtMs }),
  };
}

/**
 * `projections.values.todos` → 归一化待办清单（**跨重启恢复的权威来源**，同 goal）。
 *
 * 为什么必须用它、而不是只回放 `records` 里的 `todo/write`：`records` 是**尾部窗口**
 * （服务端按页裁剪），而待办常在会话早期写下 —— 长会话重启后那些 `todo/write` 早已
 * 滚出窗口，只回放 records 会**恢复不出当前待办**（行条消失，要等下一次 `todo_write`
 * 才重现）。投影由服务端按自身状态维护（`SessionProjectionStateMap.todos`：write 整表
 * 覆盖、`turn/start` 清空），**不依赖窗口**。
 *
 * 形状：`TodoItem[]`（可为空数组 = 确无待办）或**首次写入前为 `null`**（注意是 null，
 * 不是缺键 —— 缺键才代表「服务端没给这个投影」，两者要分开，同 goal 的口径）。
 * 条目级防御与 `normalizeTodoWrite` 同规（空白 content 丢弃、未知 status 收敛 pending）。
 */
function parseTodosProjection(value: unknown): Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }> | null {
  if (!Array.isArray(value)) return null; // null / 非法 → 引擎侧确无待办
  const todos: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }> = [];
  for (const item of value) {
    if (!isObj(item)) continue;
    const content = (strOr(item.content) ?? '').trim();
    if (!content) continue;
    const s = strOr(item.status) ?? '';
    todos.push({ content, status: s === 'completed' ? 'completed' : s === 'in_progress' ? 'in_progress' : 'pending' });
  }
  return todos;
}

/**
 * `projections.values.plan` → 是否处于计划态（`{active, pending}` 视图只取 `active`；
 *  pending 由命令回执叙事，UI 无对应面）。**跨重启恢复的权威来源**，与 goal/todos
 * 同一论证：`plan/mode` 是尾部窗口事件，长会话重启后早已滚出 records 窗口，
 * 只回放 records 恢复不出「仍在计划态」。键缺席（preset 未挂载 plan-mode）由调用方
 * 按 `undefined` 区分；载荷非对象时返回 null（不猜态）。
 */
function parsePlanProjection(value: unknown): { active: boolean } | null {
  if (!isObj(value)) return null;
  return { active: value.active === true };
}

/**
 * `projections.values.goal` → 归一化 goal（**跨重启恢复的权威来源**）。
 *
 * 为什么必须用它、而不是只回放 `records` 里的 `goal/change`：`records` 是**尾部窗口**
 * （服务端按页裁剪），而 goal 的 `create` 是会话早期事件 —— 长跑 goal（实测跑数小时）
 * 重启后 `create` 早已滚出窗口，只回放 records 会**恢复不出 goal**（GoalBar 不出现、
 * 用时无从锚定、按「停止」也不再连带暂停 armed 的 goal）。投影由服务端按自身状态维护
 * （含落盘 `storages/session_projcache`），**不依赖窗口**，实测 follow 快照里恒携。
 *
 * 形状：`{goal: {id, revision, objective, phase, maxGoalRounds}, roundsStarted,
 * createdAt, updatedAt}` 或**无活跃 goal 时为 `null`**（注意是 null，不是缺键——
 * 缺键才代表「服务端没给这个投影」，两者要分开）。
 */
function parseGoalProjection(value: unknown): { objective: string; status: 'active' | 'paused' | 'blocked' | 'complete'; tokensUsed: number; timeUsedSeconds: number; roundsStarted?: number; maxGoalRounds?: number; createdAtMs?: number; updatedAtMs?: number } | null {
  if (!isObj(value)) return null; // null / 非法 → 无活跃 goal
  const g = isObj(value.goal) ? value.goal : undefined;
  if (!g) return null;
  return parseGoalFields(g, numOr(value.roundsStarted), numOr(value.createdAt), numOr(value.updatedAt), '');
}

/** `goal.phase` 缺失时的兜底相位（防御纵深；zod 保证线上恒在）。
 *  **不能一律回退 'active'** —— pause/complete 事件若缺 phase，会错报「进行中」，
 *  进而让「完成公告」「cancel 连带暂停」这些按相位分派的动作全部走错分支。
 *  按 operation 反推相位；只有真正不确定时才退回 'active'（create/edit/resume）。 */
function operationPhaseFallback(operation: string): string {
  switch (operation) {
    case 'pause':
      return 'paused';
    case 'block':
      return 'blocked';
    case 'complete':
      return 'complete';
    default:
      return 'active';
  }
}

/**
 * `subagent/catalog` → 子代理创建事实。
 *
 * 载荷（`@deepseek-ai/dsh-subagent` 的 `SubagentCatalogEvent`）：
 * `{version, childId, childCreatedAt, mode: 'one-shot'|'continuable'|'unknown', label?, name?}`。
 * `label` = 派发工具调用的 `description` 入参（continuable 恒在，one-shot 可省）——
 * 它是本事件与发起它的 `tool/call` 之间**唯一的**关联线索（载荷没有 callId）。
 * `name` 是 0.2.2-alpha.3 起 v3 载荷新增的同级唯一子代理名（`agent-1` /
 * `reviewer/checker`）；旧载荷（v0–v2）缺省，调用方必须按「有值才建键」处理。
 *
 * `childId` 缺失即无意义（它是子代理卡的落点），return null 交调用方记账。
 * `mode` 未知/缺失时记为 `'unknown'`（v1 载荷允许该值；不编造 one-shot）。
 */
function normalizeSubagentCatalog(sessionId: string, data: Record<string, unknown>): DshNormalizedEvent | null {
  const childId = strOr(data.childId) ?? '';
  if (!childId) return null;
  return {
    kind: 'subagentCatalog',
    sessionId,
    childId,
    childCreatedAt: numOr(data.childCreatedAt),
    mode: strOr(data.mode) ?? 'unknown',
    label: strOr(data.label),
    name: strOr(data.name),
  };
}

/**
 * 子代理结算通知的正文 → **子代理收尾正文**（剥掉宿主加的信封）。
 *
 * 宿主（`continuation-messages.createSettlementMessage`）把 content 拼成
 * `[summary 行] + ('Its closing message:' + 子代理正文 | 'It left no closing message.')`。
 * 卡面要的是**子代理自己写的那段**：summary 已有独立字段（也用于判终态），
 * 引导行是宿主的话术 —— 两者都剥掉；无收尾正文时返回空串（不是把宿主文案当结果）。
 *
 * 判据零启发式：只认与 summary 逐字节相等的**首块**、以及两个固定引导串，命中不了原样保留。
 */
function subagentSettlementBody(data: Record<string, unknown>): string {
  const blocks = (Array.isArray(data.content) ? data.content : [])
    .filter(isObj)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string);
  if (blocks.length === 0) return '';
  const source = isObj(data.source) ? data.source : {};
  const summary = strOr(source.summary) ?? '';
  // 首块 = summary 回声（宿主把它当正文第一段）。只是「多显示一行宿主话术」，不算结果。
  let rest = blocks[0] === summary ? blocks.slice(1) : blocks;
  if (rest[0] === SUBAGENT_CLOSING_LEAD) rest = rest.slice(1);
  else if (rest[0] === SUBAGENT_NO_CLOSING) rest = rest.slice(1);
  return rest.join('\n').trim();
}

/** 宿主结算通知里的固定引导行（`Its closing message:` / 无收尾正文时的说明）。 */
const SUBAGENT_CLOSING_LEAD = 'Its closing message:';
const SUBAGENT_NO_CLOSING = 'It left no closing message.';

/**
 * 子代理结算文案 → 终态（宿主的 `settlementSummary` 逐条对应）。
 * 判据按**文末短语**匹配（`subject` 前缀是 `Background subagent <id>`，不必参与）；
 * 命中不了归 `'unknown'` —— 绝不默认成 completed（那会把失败当成功收卡）。
 *
 * `max-tokens`（"ran out of room before it finished."）归 **failed 而非 canceled**：
 * 卡片状态语义里 canceled = 有人叫停（灰），failed = 没干完（红）；子代理耗尽额度
 * 不是任何人的取消动作，标成 canceled 会读成「用户停的」。回合级另有 `max_tokens`
 * 收尾原因承载「额度用尽」的精确语义，卡面这一档只需如实说「没成功」。
 */
export function subagentSettlementStatus(summary: string): 'completed' | 'failed' | 'canceled' | 'unknown' {
  const s = summary.trim();
  if (s.endsWith('finished and will do no further work unless you send it more.')) return 'completed';
  if (s.endsWith('was stopped before it finished.')) return 'canceled';
  if (s.endsWith('ran out of room before it finished.')) return 'failed';
  if (s.endsWith('failed before it finished.') || s.endsWith('declined the task.')) return 'failed';
  if (s.includes('ended abnormally')) return 'failed';
  return 'unknown';
}

/** 宿主后台任务结算文案（`tool-jobs` 的 `completionSummary`）→ 结束短语。
 *  `[status: completed]` / `[status: failed, ...]` —— 取 `status:` 后的首个词。 */
export function jobSettlementStatus(summary: string): string | undefined {
  const m = /\[status:\s*([^,\]]+)/.exec(summary);
  return m?.[1]?.trim();
}

/**
 * 回合终止判定：DSH 的回合结束权威信号 = 会话事件 `turn/end`（agent-loop
 * 在回合闭环时 append；cancelled 以 reason.kind='aborted' 表达，失败为
 * 'error' 并携 LlmFailure）。usage chunk 只在 step 内出现，不作边界；
 * assistant/message 是 step 级拼装结果，同样不作边界。
 */
function normalizeTurnEnd(sessionId: string, data: Record<string, unknown>): DshNormalizedEvent {
  const reason = isObj(data.reason) ? data.reason : {};
  const kind = strOr(reason.kind) ?? '';
  let errorMessage: string | undefined;
  if (kind === 'error') {
    const failure = isObj(reason.error) ? reason.error : {};
    errorMessage = strOr(failure.message) ?? 'unknown engine error';
  }
  const mapped: DshTurnEndReason =
    kind === 'completed' || kind === 'aborted' || kind === 'blocked' || kind === 'error' || kind === 'max-tokens' || kind === 'interrupted' || kind === 'forked'
      ? kind
      : 'unknown';
  return { kind: 'turnEnd', sessionId, turn: numOr(data.turn) ?? 0, reason: mapped, errorMessage };
}

/**
 * `llm/retry` → retryScheduled（载荷形状见 dsh-llm-retry 的 `LlmRetryEventData`）。
 *
 * 缺 `retryId`/`retry` 时降级 unknown（不静默）：这两个键是「同一重试链」与
 * 「第几次」的唯一判据，猜一个值会让公告把不同链折叠成一条，或把第 2 次谎报成
 * 首次。`maxRetries` 仅在 normal 模式存在（always 模式无界），缺键即按无界处理。
 * 失败正文是给用户看的**原因**（如 `DeepSeek Messages stream idle timeout`），
 * 适配器负责截断与展示；本层只如实透传。
 */
function normalizeRetryScheduled(
  sessionId: string,
  event: Record<string, unknown>,
  data: Record<string, unknown>,
): DshNormalizedEvent {
  const retryId = strOr(data.retryId) ?? '';
  const retry = numOr(data.retry);
  if (!retryId || retry === undefined) {
    return { kind: 'unknown', sessionId, frameType: 'event:llm/retry:bad-payload', raw: event };
  }
  const failure = isObj(data.failure) ? data.failure : {};
  const maxRetries = numOr(data.maxRetries);
  const delayMs = numOr(data.delayMs);
  const failureMessage = strOr(failure.message);
  const failureCode = strOr(failure.code);
  return {
    kind: 'retryScheduled',
    sessionId,
    retryId,
    turn: numOr(data.turn) ?? 0,
    step: numOr(data.step) ?? 0,
    provider: strOr(data.provider) ?? '',
    mode: strOr(data.mode) ?? '',
    retry,
    ...(maxRetries === undefined ? {} : { maxRetries }),
    ...(delayMs === undefined ? {} : { delayMs }),
    ...(failureMessage === undefined ? {} : { failureMessage }),
    ...(failureCode === undefined ? {} : { failureCode }),
  };
}

/** 实时 chunk（assistant-stream 帧内）→ 流式增量。usage 每条 = 一次真实 API 调用。 */
function normalizeChunk(sessionId: string, chunk: unknown): DshNormalizedEvent | null {
  if (!isObj(chunk)) return null;
  switch (strOr(chunk.type) ?? '') {
    case 'text-delta':
      return { kind: 'textDelta', sessionId, text: typeof chunk.text === 'string' ? chunk.text : '' };
    case 'reasoning-delta':
      return { kind: 'thinkingDelta', sessionId, text: typeof chunk.text === 'string' ? chunk.text : '' };
    case 'usage':
      return { kind: 'usage', sessionId, usage: parseUsage(chunk.usage) };
    default: {
      const t = strOr(chunk.type) ?? '';
      if (KNOWN_IGNORED_CHUNKS.has(t)) return null;
      return { kind: 'unknown', sessionId, frameType: `chunk:${t}`, raw: chunk };
    }
  }
}

/** TokenUsage（inputTokens/outputTokens/cacheRead/cacheWrite/reasoningTokens）→ 归一化计数。 */
function parseUsage(value: unknown): DshTokenUsage {
  const u = isObj(value) ? value : {};
  return {
    input: numOr(u.inputTokens) ?? 0,
    output: numOr(u.outputTokens) ?? 0,
    cacheRead: numOr(u.cacheReadTokens) ?? 0,
    cacheWrite: numOr(u.cacheWriteTokens) ?? 0,
    reasoning: numOr(u.reasoningTokens) ?? 0,
  };
}

/**
 * assistant-stream 帧的**去重键**（同一 follow item 的事务性重放）。
 *
 * 实时帧没有 seq（seq 只在 follow 日志事件上）：同一 chunk 被传输层重放时，
 * `attemptId + revision + index + time` 四元组逐字相同。缺任一字段（旧版 wire
 * 或非 chunk 帧）就不去重，宁可重复也不吞合法新内容。
 *
 * 键放在**旁路 WeakMap** 而不是事件字段上：归一化事件的对外形状是录制回放快照
 * 的契约（expected.json 逐字段比对），新增可枚举字段会让所有历史录像全部变红；
 * 旁路表按对象身份寻址，JSON 序列化天然无感，也不改事件类型。
 */
const assistantChunkKeys = new WeakMap<DshNormalizedEvent, string>();

/** 取 assistant-stream 事件的去重键（非 assistant-stream 事件返回 undefined）。 */
export function assistantChunkKeyOf(event: DshNormalizedEvent): string | undefined {
  return assistantChunkKeys.get(event);
}

function assistantChunkKey(frame: Record<string, unknown>): string | undefined {
  const attemptId = strOr(frame.attemptId);
  const revision = numOr(frame.revision);
  const index = numOr(frame.index);
  const time = numOr(frame.time);
  if (!attemptId || revision === undefined || index === undefined || time === undefined) {
    return undefined;
  }
  return `${attemptId}\u0000${revision}\u0000${index}\u0000${time}`;
}

/**
 * assistant-stream 帧 → 归一化事件：chunk 复用增量面（text/reasoning 携
 * attemptId，usage 与 block 边界照旧）；start/end 是台账边界，由首帧增量与
 * settlement 自愈，本层静默。
 */
function normalizeAssistantFrame(sessionId: string, frame: unknown): DshNormalizedEvent | null {
  if (!isObj(frame)) return null;
  const attemptId = strOr(frame.attemptId) ?? '';
  const chunkKey = assistantChunkKey(frame);
  switch (strOr(frame.type) ?? '') {
    case 'start':
    case 'end':
      return null;
    case 'chunk': {
      let evt = normalizeChunk(sessionId, frame.chunk);
      if (!evt) return null;
      if (attemptId && (evt.kind === 'textDelta' || evt.kind === 'thinkingDelta')) {
        evt = { ...evt, attemptId };
      }
      if (chunkKey !== undefined) assistantChunkKeys.set(evt, chunkKey);
      return evt;
    }
    default:
      return { kind: 'unknown', sessionId, frameType: `assistant-stream:${String(frame.type)}`, raw: frame };
  }
}

/** 快照 assistantStream 基线 → assistantBaseline（无活跃 attempt 也下发以清台账）。 */
function normalizeAssistantBaseline(sessionId: string, value: unknown): DshNormalizedEvent | null {
  if (!isObj(value)) return null;
  const attempt = isObj(value.activeAttempt) ? value.activeAttempt : undefined;
  if (!attempt) return { kind: 'assistantBaseline', sessionId, text: '', thinking: '' };
  const expanded = expandLiveStream(attempt.stream);
  return { kind: 'assistantBaseline', sessionId, attemptId: strOr(attempt.attemptId), ...expanded };
}

/**
 * 紧凑 Assistant stream 记录 → 正文/思考全文（补档只用可视增量：
 * text-chunks/reasoning-chunks 与夹带的同名 raw chunk；工具参数等不参与）。
 */
function expandLiveStream(stream: unknown): { text: string; thinking: string } {
  let text = '';
  let thinking = '';
  for (const record of Array.isArray(stream) ? stream : []) {
    if (!isObj(record)) continue;
    switch (strOr(record.type) ?? '') {
      case 'text-chunks':
        text += joinTexts(record.texts);
        break;
      case 'reasoning-chunks':
        thinking += joinTexts(record.texts);
        break;
      case 'chunk': {
        const chunk = isObj(record.chunk) ? record.chunk : {};
        const body = typeof chunk.text === 'string' ? chunk.text : '';
        if (chunk.type === 'text-delta') text += body;
        else if (chunk.type === 'reasoning-delta') thinking += body;
        break;
      }
      default:
        break;
    }
  }
  return { text, thinking };
}

function joinTexts(value: unknown): string {
  return (Array.isArray(value) ? value : []).filter((t): t is string => typeof t === 'string').join('');
}

/** assistant/message settlement → 正文/思考全文 + usage（实时帧丢档时的补档来源）。 */
function normalizeAssistantMessage(sessionId: string, data: Record<string, unknown>): DshNormalizedEvent {
  const message = isObj(data.message) ? data.message : {};
  let text = '';
  let thinking = '';
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (!isObj(block) || typeof block.text !== 'string') continue;
    if (block.type === 'text') text += block.text;
    else if (block.type === 'reasoning') thinking += block.text;
  }
  return {
    kind: 'assistantSettled',
    sessionId,
    turn: numOr(data.turn) ?? 0,
    step: numOr(data.step) ?? 0,
    text,
    thinking,
    usage: isObj(data.usage) ? parseUsage(data.usage) : undefined,
  };
}

/**
 * tool/result → 归一化（meta 透传）。两代 wire 形态同取：
 *  - v4（0.1.7 起，session-format v4 一等工具消息）：callId 在
 *    `message.toolCallId` / `message.source.callId`，正文直接铺在 `message.content[]`，
 *    失败标记是 `message.isError`；
 *  - v3（旧版包装消息）：callId/isError 在外层 ToolResultBlock 上，正文嵌在它的
 *    `content[]` 里。
 *  callId 是这条事件的唯一对账键：取不到就等于结果卡与调用卡对不上号 —— 调用卡
 *  永远停在 `in_progress`（卡面「Generating…」流光不落、工具组永不折叠），只剩
 *  一张 `result-<turnId>` 孤儿卡（v4 上线后实测整个回合 100+ 张卡全挂死）。
 *
 *  **图片**（`read_image` 工具结果 / 插件工具 / 返回截图的 MCP 工具）：结果 content
 *  里除 text 外还有 `{type:'image',attachment}` 块，**content 是唯一权威载体** ——
 *  官方 `ui-tool` 的 image-card-model 明文注释：settled content 已带完整引用，再从
 *  meta 读一份会留下两处会分叉的事实（post-execute 钩子合法替换结果后，陈旧的 meta
 *  会让卡上出现结果里已不存在的图）。旧实现只拼 `type==='text'` 的块 → 图片被整块
 *  丢掉、卡上只剩文字。本层只做形状校验（见 parseImageAttachment），引用 → 字节
 *  落卡在适配器（见 DshAdapter 的图片落卡）。
 */
function normalizeToolResult(sessionId: string, data: Record<string, unknown>): DshNormalizedEvent {
  const message = isObj(data.message) ? data.message : {};
  const content = Array.isArray(message.content) ? message.content : [];
  const block = content.find(isObj);
  const source = isObj(message.source) ? message.source : {};
  const callId = strOr(message.toolCallId)
    ?? strOr(source.callId)
    ?? (block === undefined ? undefined : strOr(block.toolCallId))
    ?? '';
  // v4 正文平铺在 content[]；v3 嵌在 ToolResultBlock 的 content[]（空则回落外层）。
  const bodies = toolResultBodies(content, block);
  const text = bodies
    .filter(isObj)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n');
  const { images, dropped } = imagePartsOf(bodies);
  return {
    kind: 'toolResult',
    sessionId,
    callId,
    isError: message.isError === true || (block !== undefined && block.isError === true) || isObj(data.error),
    text,
    meta: data.meta,
    ...(images.length ? { images } : {}),
    ...(dropped.length ? { droppedImages: dropped } : {}),
  };
}

/** modelSelection 投影（{lastUsed, next}）→ 生效选择（next ?? lastUsed）。 */
function parseModelSelection(value: unknown): DshModelSelection | null {
  if (!isObj(value)) return null;
  const pick = (v: unknown): DshModelSelection | null => {
    if (!isObj(v)) return null;
    const provider = strOr(v.provider);
    const model = strOr(v.model);
    return provider && model ? { provider, model, reasoningEffort: strOr(v.reasoningEffort) } : null;
  };
  return pick(value.next) ?? pick(value.lastUsed);
}

/** agentPreset 投影（wire = string | null）→ 会话实跑 preset 或 undefined（未配置 /
 *  preset 不可用）。0.2.x 起视图是**裸字符串**（agent-preset-registry 的 wire
 *  直接回 state）；旧版曾包成 `{preset}` —— 两代共取。 */
function parseAgentPreset(value: unknown): string | undefined {
  if (typeof value === 'string') return strOr(value);
  if (!isObj(value)) return undefined;
  // 旧包壳：'null' / '' → 引擎明确无 preset；转为 undefined。
  return strOr(value.preset);
}

/** contextPressure 投影（{pressureTokens?, projectedTokens?, contextWindow?}）
 *  → {used, size}。used 恒取 projectedTokens 优先（它面向「下一次请求」回答占用，
 *  会把采样之后的 surface 增减折进去）；两值全无 = null。 */
export function parseContextPressure(value: unknown): DshContextPressure | null {
  if (!isObj(value)) return null;
  const used = numOr(value.projectedTokens) ?? numOr(value.pressureTokens);
  const size = numOr(value.contextWindow);
  if (used === undefined && size === undefined) return null;
  return { ...(used === undefined ? {} : { used }), ...(size === undefined ? {} : { size }) };
}

/** session/projections 回执（{kind:'sequenced'｜'migration-required'|null, values:{...}}）→ 投影基线。 */
export function parseProjectionsResult(value: unknown): { kind: 'sequenced'; values: unknown } | { kind: 'migration-required'; values: unknown } | null {
  if (!isObj(value)) return null;
  const kind = strOr(value.kind) as string | undefined;
  if (kind !== 'sequenced' && kind !== 'migration-required') return null;
  const values = isObj(value.values) ? value.values : {};
  return { kind, values };
}


export function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function strOr(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

export function numOr(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function parseQuestions(value: unknown): DshQuestion[] {
  if (!Array.isArray(value)) return [];
  const out: DshQuestion[] = [];
  for (const item of value) {
    if (!isObj(item)) continue;
    const question = strOr(item.question) ?? '';
    if (!question) continue;
    const options = (Array.isArray(item.options) ? item.options : [])
      .filter(isObj)
      .map((o) => ({ label: strOr(o.label) ?? '', description: strOr(o.description) }))
      .filter((o) => !!o.label);
    // 呈现意图：宽容读取（未知 kind 也带下去，由适配器决定认不认），
    // `approve` 缺省时适配器不猜——它决定哪个选项是「批准」。
    const rawIntent = isObj(item.intent) ? item.intent : undefined;
    const intentKind = rawIntent ? strOr(rawIntent.kind) : undefined;
    const intentApprove = rawIntent ? strOr(rawIntent.approve) : undefined;
    out.push({
      id: strOr(item.id) ?? '',
      question,
      header: strOr(item.header),
      detail: strOr(item.detail),
      options,
      multiSelect: item.multiSelect === true ? true : undefined,
      ...(intentKind ? { intent: { kind: intentKind, ...(intentApprove ? { approve: intentApprove } : {}) } } : {}),
    });
  }
  return out;
}
