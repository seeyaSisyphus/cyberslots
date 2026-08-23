/**
 * dsh protocol — DSH（deepseek-harness）web 协议的全部 wire 知识。
 *
 * 唯一了解「线上字节长什么样」的模块；adapter/host 只面对归一化后的
 * DshNormalizedEvent。DSH 未来版本变动时只改这里。协议 SSOT =
 * deepseek-harness packages/host/apiproxy/src/api/（0.1.0-rc.8 实读）：
 *
 * - 信封：POST /api/<method>，body = client-request 全型
 *   `{type:'client-request', rpcId, method, payload}`；响应恒为 200 +
 *   server-response `{type:'server-response', rpcId, result:{ok,value}|{ok:false,error}}`
 *   （HTTP 状态只描述载体：404 未知路径 / 415 非 JSON / 400 非 JSON body /
 *   500 处理器崩溃；业务错误一律走 result.error）。
 * - 事件流：WS `ws://<origin>/api/events.mux`（会话事件，全会话聚合单连接，
 *   帧携 sessionId）与 `/api/events.host`（宿主级）。每条 WS 文本消息 =
 *   server-request 全型 `{type:'server-request', rpcId, method:<frame.type>, payload:<frame>}`；
 *   下行专用（客户端上行发数据会被 1008 关断）。裸 GET = 426，无 SSE 回退
 *  （fetch 载体的 SSE 仅服务进程内同构载体）。
 * - 应答通道：approval/question 的 requested 帧是可应答 server-request
 *  （稳定 rpcId），应答 = POST /api/respond，body = client-response
 *   `{type:'client-response', rpcId:<回显>, result:{ok:true, value}}`，
 *   回执为 RpcReceipt `{accepted:true|false, reason}`。
 *   斜杠命令：rc.1 起 session.prompt 对「恰好一个以 / 开头的文本块」直接执行
 *   宿主命令注册表（mode 无关、不发给模型；未知名 → unknown-command 准入错
 *   误）——用户消息首字符为 '/' 会命中该语义（与官方 Web UI 一致）。本程序
 *   的 /permission 断言仍走 Typert Remote `commands/execute`（POST
 *   /api/commands/execute，payload = `{args:{agentId, line, images}}`，同信封）。
 *
 * 宽容解析约定：未知字段跳过、缺字段给默认、未知帧/事件/chunk 类型归一为
 * {kind:'unknown'}、整体解析失败返回 null —— 调用方（host/adapter）据此记
 * compatAudit。本模块不 import electron / logger，保持纯函数可单测。
 */

import { randomUUID } from 'node:crypto';

// ---------------------------------------------------------------- envelope

/** client-request 全型（POST /api/<method> 的 body）。 */
export interface DshClientRequest {
  type: 'client-request';
  rpcId: string;
  method: string;
  payload: unknown;
}

/** server-response 的业务错误支（RpcError 的宽容读取面）。 */
export interface DshRpcError {
  code: string;
  message: string;
}

/** client-response 全型（POST /api/respond 的 body）。 */
export interface DshClientResponse {
  type: 'client-response';
  rpcId: string;
  result: { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, never> } };
}

/** 构造 client-request 信封（rpcId 由发起方铸造）。 */
export function buildClientRequest(method: string, payload: unknown): DshClientRequest {
  return { type: 'client-request', rpcId: randomUUID(), method, payload };
}

/** 构造 client-response 信封（rpcId 回显被应答的 server-request，永不新铸）。 */
export function buildClientResponse(rpcId: string, value: unknown): DshClientResponse {
  return { type: 'client-response', rpcId, result: { ok: true, value } };
}

/** 取消 ask_user 的 client-response（rc8 respond 实现认 `cancelled` 错误码）。 */
export function buildClientCancel(rpcId: string): DshClientResponse {
  return { type: 'client-response', rpcId, result: { ok: false, error: { code: 'cancelled', message: 'cancelled by user', details: {} } } };
}

/** server-response 宽容解析：失败（非 JSON / 非 server-response 形）返回 null。 */
export function parseServerResponse(text: string): { rpcId: string; ok: boolean; value?: unknown; error?: DshRpcError } | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(body) || body.type !== 'server-response') return null;
  const rpcId = typeof body.rpcId === 'string' ? body.rpcId : '';
  const result = body.result;
  if (!isObj(result)) return { rpcId, ok: false, error: { code: 'internal', message: 'missing result' } };
  if (result.ok === true) return { rpcId, ok: true, value: result.value };
  const err = isObj(result.error) ? result.error : {};
  return {
    rpcId,
    ok: false,
    error: {
      code: typeof err.code === 'string' ? err.code : 'internal',
      message: typeof err.message === 'string' ? err.message : 'unknown rpc error',
    },
  };
}

/** RpcReceipt（POST /api/respond 的 HTTP 响应体）宽容解析。 */
export function parseRpcReceipt(text: string): { accepted: boolean; reason?: string } | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(body) || typeof body.accepted !== 'boolean') return null;
  return { accepted: body.accepted, reason: typeof body.reason === 'string' ? body.reason : undefined };
}

// ------------------------------------------------------------- wire shapes

/** mux/host 流帧的载体：WS 文本消息 = server-request 全型。 */
export interface DshServerRequestFrame {
  /** 应答 approval/question 时必须回显的相关 id。 */
  rpcId: string;
  /** = payload.type（approval/requested 等）。 */
  method: string;
  /** MuxFrame/HostFrame 原文（已 JSON.parse，未深校验）。 */
  payload: Record<string, unknown>;
}

/** WS 文本消息宽容解析：非 JSON / 非 server-request 形返回 null。 */
export function parseServerRequestFrame(text: string): DshServerRequestFrame | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(body) || body.type !== 'server-request') return null;
  const payload = isObj(body.payload) ? body.payload : {};
  return {
    rpcId: typeof body.rpcId === 'string' ? body.rpcId : '',
    method: typeof body.method === 'string' ? body.method : String(payload.type ?? ''),
    payload,
  };
}

/** TokenUsage（一次真实 API 调用；三 input 字段互斥计数，billed input = 三者之和）。 */
export interface DshTokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

/** ask_user 单问（AskUserQuestionItem 的宽容读取面）。 */
export interface DshQuestion {
  id: string;
  question: string;
  header?: string;
  detail?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}

/** 工具卡渲染意图（ToolEventView 的宽容读取面：全部字段可选，card 原样透传）。 */
export interface DshToolView {
  card: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
  contentText?: string;
  locations?: string[];
  /** diff 卡：创建时 oldText 为 null。 */
  diffs?: Array<{ path: string; oldText?: string | null; newText?: string }>;
  output?: string;
  exitCode?: number;
  matches?: number;
  truncated?: boolean;
}

/** 回合终止原因（TurnEndReasonMap 的宽容读取面；未知 kind 归 'unknown'）。 */
export type DshTurnEndReason = 'completed' | 'aborted' | 'blocked' | 'error' | 'max-tokens' | 'interrupted' | 'unknown';

// ------------------------------------------------------- normalized events

/** 归一化内部事件 — adapter 唯一面对的事件类型。 */
export type DshNormalizedEvent =
  | { kind: 'subscribed'; sessionId: string; lastSeq: number }
  | { kind: 'turnStart'; sessionId: string; turn: number }
  | { kind: 'turnEnd'; sessionId: string; turn: number; reason: DshTurnEndReason; errorMessage?: string }
  | { kind: 'textDelta'; sessionId: string; text: string }
  | { kind: 'thinkingDelta'; sessionId: string; text: string }
  /** 用户消息落库回声（source.rpcId 回显 prompt/steer 的 rpcId — steer 确认用）。 */
  | { kind: 'userMessage'; sessionId: string; messageId: string; rpcId?: string }
  /** 模型请求一次工具调用（参数已拼装为完整 JSON 串）。 */
  | { kind: 'toolCall'; sessionId: string; callId: string; name: string; argumentsText: string; view?: DshToolView }
  | { kind: 'toolResult'; sessionId: string; callId: string; isError: boolean; text: string; view?: DshToolView }
  /** 一次真实 API 调用的 token 计量（assistant/chunk 的 usage chunk）。 */
  | { kind: 'usage'; sessionId: string; usage: DshTokenUsage }
  /** 路由元数据（request/context：provider/model/contextWindow，变化时才记）。 */
  | { kind: 'requestContext'; sessionId: string; provider: string; model: string; contextWindow?: number }
  | { kind: 'approvalRequested'; sessionId: string; rpcId: string; approvalId: string; toolName: string; callId?: string; reason?: string }
  | { kind: 'approvalResolved'; sessionId: string; approvalId: string; outcome: string }
  | { kind: 'questionRequested'; sessionId: string; rpcId: string; questions: DshQuestion[] }
  | { kind: 'questionResolved'; sessionId: string; questionRpcId: string; outcome: string }
  /** 流自身的错误帧（stream/error：impl 中途崩溃的信号，随后流关闭）。 */
  | { kind: 'streamError'; message: string }
  /** 宿主级 agent 错误帧（host/agent-error：无回合位置的活体失败，rc.1 新增，
   *  随 host 流推送）。按 sessionId 路由，不终结当前回合。 */
  | { kind: 'agentError'; sessionId: string; message: string }
  /** 未知帧 / 未知会话事件 / 未知 chunk — 调用方记 compatAudit。 */
  | { kind: 'unknown'; frameType: string; raw: unknown };

/**
 * 已知且刻意静默的 mux 帧类型（normalizeMuxFrame 返回 null，不进审计）：
 * session/queue 与 session/jobs 是收件箱/后台任务全量快照（本客户端不自建
 * 队列镜像 — 回合外发送由 SessionManager outbox 串行化承载）；session/projection
 * 是投影推送（标题/权限选择器等，客户端按需另拉）；host 流取目录失效信号
 * （catalogSignalOf）与 agent-error（路由回会话），其余宿主帧按
 * normalizeHostFrame 静默/审计。
 */
const KNOWN_IGNORED_FRAMES = new Set(['session/queue', 'session/jobs', 'session/projection']);
/** 已知且刻意静默的会话事件类型（SessionEventMap 中本客户端不消费的分支）。 */
const KNOWN_IGNORED_SESSION_EVENTS = new Set([
  'step/start', 'step/end', // 步骤边界：工具卡与 usage 已覆盖可观测面
  'assistant/message', // 拼装完成的 assistant 消息：chunk 流已逐块下发，避免双计
  'todo/write', 'request/header', 'session/end-seed', 'command/run', 'command/done',
  // /permission 断言的状态回声（适配器以 RPC 应答为准）+ 新会话初始三事件。
  'permission/preset', 'sandbox/mode', 'approval/policy',
  'agent/inbox/spliced', // 收件箱变更（session/queue 族 — 不自建镜像）
  'session/title', 'session/title-llm-request', // DSH 自动标题（本程序自有标题体系）
]);
/** 已知且刻意静默的 chunk 类型（block 边界 / 工具参数增量：卡片由 tool/call 事件驱动）。 */
const KNOWN_IGNORED_CHUNKS = new Set(['block-start', 'tool-call-delta', 'block-end', 'finish']);

/** mux 帧 → 归一化事件。返回 null = 已知静默；未知返回 {kind:'unknown'}。 */
export function normalizeMuxFrame(frame: DshServerRequestFrame): DshNormalizedEvent | null {
  const p = frame.payload;
  const type = typeof p.type === 'string' ? p.type : frame.method;
  const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
  switch (type) {
    case 'session/subscribed':
      return { kind: 'subscribed', sessionId, lastSeq: numOr(p.lastSeq) ?? -1 };
    case 'session/event':
      return normalizeSessionEvent(sessionId, p.event, p.view);
    case 'approval/requested':
      return {
        kind: 'approvalRequested',
        sessionId,
        rpcId: frame.rpcId,
        approvalId: strOr(p.approvalId) ?? '',
        toolName: strOr(p.toolName) ?? 'tool',
        callId: strOr(p.callId),
        reason: strOr(p.reason),
      };
    case 'approval/resolved':
      return { kind: 'approvalResolved', sessionId, approvalId: strOr(p.approvalId) ?? '', outcome: strOr(p.outcome) ?? '' };
    case 'question/requested':
      return { kind: 'questionRequested', sessionId, rpcId: frame.rpcId, questions: parseQuestions(p.questions) };
    case 'question/resolved':
      return { kind: 'questionResolved', sessionId, questionRpcId: strOr(p.questionRpcId) ?? '', outcome: strOr(p.outcome) ?? '' };
    case 'stream/error': {
      const err = isObj(p.error) ? p.error : {};
      return { kind: 'streamError', message: strOr(err.message) ?? 'stream error' };
    }
    default:
      if (KNOWN_IGNORED_FRAMES.has(type)) return null;
      return { kind: 'unknown', frameType: `frame:${type}`, raw: p };
  }
}

/** host 帧 → 归一化事件（消费分支：stream/error 与 agent-error；目录失效信号由 catalogSignalOf 先行提取，其余静默或审计）。 */
export function normalizeHostFrame(frame: DshServerRequestFrame): DshNormalizedEvent | null {
  const p = frame.payload;
  const type = typeof p.type === 'string' ? p.type : frame.method;
  switch (type) {
    case 'stream/error': {
      const err = isObj(p.error) ? p.error : {};
      return { kind: 'streamError', message: strOr(err.message) ?? 'stream error' };
    }
    case 'host/session-added':
    case 'host/session-removed':
    case 'host/session-status':
    case 'host/workspace-changed':
    case 'host/workspace-removed':
    case 'host/workspace-order-changed':
    case 'host/archived-sessions-changed':
    case 'host/remote-event':
      return null;
    case 'host/agent-error':
      return { kind: 'agentError', sessionId: strOr(p.sessionId) ?? '', message: strOr(p.message) ?? 'agent error' };
    default:
      return { kind: 'unknown', frameType: `host:${type}`, raw: p };
  }
}

/**
 * host 帧 → 模型目录失效信号事件名（非信号帧返回 null）。
 *
 * rc8 的宿主级转发统一走 host/remote-event 包裹（apiproxy events.schema.ts：
 * payload = {type:'host/remote-event', event:<cordis 事件名>, args:[...]}，
 * 白名单 = packages/api/remotes/src/remote-events.ts）。两个信号与目录相关：
 * - llm/adapters-updated：adapter 路由/目录拓扑提交点（rc8 的 pi-ai 等 settings
 *   驱动 provider 注册落位晚于 host.describe 就绪 ~2s，落位即由它宣告；
 *   dsh 官方 UI 模型选择面板即监听它刷新 — ui-model-selection service.ts）；
 * - settings/document-updated：用户配置原文变更（改 providers/models 后目录随之变）。
 */
export function catalogSignalOf(frame: DshServerRequestFrame): string | null {
  const p = frame.payload;
  if (p.type !== 'host/remote-event') return null;
  const event = strOr(p.event);
  return event && DSH_CATALOG_SIGNAL_EVENTS.has(event) ? event : null;
}

/** 会触发模型目录重拉的宿主转发事件子集（remote-events.ts 白名单的子集）。 */
const DSH_CATALOG_SIGNAL_EVENTS = new Set(['llm/adapters-updated', 'settings/document-updated']);

/** 会话事件 → 归一化事件。session/event 的 data 是宽载荷，按类型浅读取；
 *  view（帧级兄弟槽）只随 tool/call / tool/result 透出。 */
function normalizeSessionEvent(sessionId: string, event: unknown, view?: unknown): DshNormalizedEvent | null {
  if (!isObj(event)) return { kind: 'unknown', frameType: 'session/event(non-object)', raw: event };
  const type = strOr(event.type) ?? '';
  const data = isObj(event.data) ? event.data : {};
  switch (type) {
    case 'turn/start':
      return { kind: 'turnStart', sessionId, turn: numOr(data.turn) ?? 0 };
    case 'turn/end':
      return normalizeTurnEnd(sessionId, data);
    case 'assistant/chunk':
      return normalizeChunk(sessionId, data.chunk);
    case 'user/message': {
      // source: {kind:'user', rpcId, clientTimeZone?}（user-rpc 合并声明）。
      const source = isObj(data.source) ? data.source : {};
      return { kind: 'userMessage', sessionId, messageId: strOr(data.id) ?? '', rpcId: strOr(source.rpcId) };
    }
    case 'tool/call':
      return {
        kind: 'toolCall',
        sessionId,
        callId: strOr(data.callId) ?? '',
        name: strOr(data.name) ?? 'tool',
        argumentsText: typeof data.arguments === 'string' ? data.arguments : '',
        view: parseToolView(view),
      };
    case 'tool/result':
      return normalizeToolResult(sessionId, data, view);
    case 'request/context':
      return {
        kind: 'requestContext',
        sessionId,
        provider: strOr(data.provider) ?? '',
        model: strOr(data.model) ?? '',
        contextWindow: numOr(data.contextWindow),
      };
    default:
      if (KNOWN_IGNORED_SESSION_EVENTS.has(type)) return null;
      return { kind: 'unknown', frameType: `event:${type}`, raw: event };
  }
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
    kind === 'completed' || kind === 'aborted' || kind === 'blocked' || kind === 'error' || kind === 'max-tokens' || kind === 'interrupted'
      ? kind
      : 'unknown';
  return { kind: 'turnEnd', sessionId, turn: numOr(data.turn) ?? 0, reason: mapped, errorMessage };
}

/** assistant/chunk → 流式增量。usage 每条 = 一次真实 API 调用。 */
function normalizeChunk(sessionId: string, chunk: unknown): DshNormalizedEvent | null {
  if (!isObj(chunk)) return null;
  switch (strOr(chunk.type) ?? '') {
    case 'text-delta':
      return { kind: 'textDelta', sessionId, text: typeof chunk.text === 'string' ? chunk.text : '' };
    case 'reasoning-delta':
      return { kind: 'thinkingDelta', sessionId, text: typeof chunk.text === 'string' ? chunk.text : '' };
    case 'usage': {
      const u = isObj(chunk.usage) ? chunk.usage : {};
      return {
        kind: 'usage',
        sessionId,
        usage: {
          input: numOr(u.inputTokens) ?? 0,
          output: numOr(u.outputTokens) ?? 0,
          cacheRead: numOr(u.cacheReadTokens) ?? 0,
          cacheWrite: numOr(u.cacheWriteTokens) ?? 0,
          reasoning: numOr(u.reasoningTokens) ?? 0,
        },
      };
    }
    default: {
      const t = strOr(chunk.type) ?? '';
      if (KNOWN_IGNORED_CHUNKS.has(t)) return null;
      return { kind: 'unknown', frameType: `chunk:${t}`, raw: chunk };
    }
  }
}

/** tool/result → 归一化（callId 从 ToolResultBlock 取，正文拼 text 块）。 */
function normalizeToolResult(sessionId: string, data: Record<string, unknown>, view?: unknown): DshNormalizedEvent {
  const message = isObj(data.message) ? data.message : {};
  const content = Array.isArray(message.content) ? message.content : [];
  const block = content.find(isObj);
  const inner = block && Array.isArray(block.content) ? block.content : [];
  const text = inner
    .filter(isObj)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n');
  return {
    kind: 'toolResult',
    sessionId,
    callId: (block && strOr(block.toolCallId)) ?? '',
    isError: (block && block.isError === true) || isObj(data.error),
    text,
    view: parseToolView(view),
  };
}

/**
 * mux 帧的 view 槽（ToolEventView：host 侧 presenter 的渲染意图派生）→
 * DshToolView。宽容读取：未知 card 原样透传，字段缺失给默认。
 */
export function parseToolView(view: unknown): DshToolView | undefined {
  if (!isObj(view)) return undefined;
  const inner = isObj(view.view) ? view.view : undefined;
  if (!inner) return undefined;
  const card = strOr(inner.card) ?? 'generic';
  const out: DshToolView = {
    card,
    title: strOr(inner.title),
    kind: strOr(inner.kind),
    rawInput: 'rawInput' in inner ? inner.rawInput : undefined,
    output: strOr(inner.output),
    exitCode: numOr(inner.exitCode),
    matches: numOr(inner.total),
    truncated: inner.truncated === true ? true : undefined,
  };
  if (Array.isArray(inner.locations)) {
    out.locations = inner.locations.filter(isObj).map((l) => strOr(l.path) ?? '').filter(Boolean);
  }
  if (Array.isArray(inner.diffs)) {
    out.diffs = inner.diffs.filter(isObj).map((d) => ({
      path: strOr(d.path) ?? '',
      oldText: d.oldText === null ? null : strOr(d.oldText),
      newText: strOr(d.newText),
    }));
  }
  if (Array.isArray(inner.content)) {
    out.contentText = inner.content
      .filter(isObj)
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('\n') || undefined;
  }
  return out;
}

// ------------------------------------------------------- request payloads

/** session.create 载荷（sessionId 可预分配；workspaceId/cwd 至多其一）。 */
export function sessionCreatePayload(opts: { cwd?: string; sessionId?: string; agentPreset?: string }): Record<string, unknown> {
  return {
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(opts.agentPreset ? { agentPreset: opts.agentPreset } : {}),
  };
}

/** session.prompt 载荷（mode 必填：queue→send 排队/发起，steer→注入在途回合）。 */
export function sessionPromptPayload(sessionId: string, mode: 'queue' | 'steer', content: Array<Record<string, unknown>>): Record<string, unknown> {
  return { sessionId, mode, content };
}

export function sessionCancelPayload(sessionId: string): Record<string, unknown> {
  return { sessionId };
}

export function sessionForkPayload(sessionId: string, atSeq?: number): Record<string, unknown> {
  return atSeq === undefined ? { sessionId } : { sessionId, atSeq };
}

export function sessionModelsPayload(sessionId: string): Record<string, unknown> {
  return { sessionId };
}

export function sessionSelectModelPayload(sessionId: string, provider: string, model: string, reasoningEffort?: string): Record<string, unknown> {
  return { sessionId, provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

/** approval 应答的 result.value（ApprovalResponsePayload）。 */
export function approvalAnswerValue(sessionId: string, approvalId: string, outcome: 'allowed-once' | 'rejected'): Record<string, unknown> {
  return { sessionId, approvalId, outcome };
}

/** ask_user 应答的 result.value（QuestionResponsePayload；整批一次作答）。 */
export function questionAnswerValue(sessionId: string, answers: Array<{ id: string; selected: string[]; custom?: string }>): Record<string, unknown> {
  return { sessionId, answer: { answers } };
}

/**
 * Typert Remote 调用载荷（gateway 拦截 /api/<namespace>/<method>，payload
 * 必须是恰好一个 args 键的平面对象）。rc8 的 /permission 等斜杠命令走这里：
 * `commands/execute`，args = {agentId, line, images}。
 */
export function remoteCallPayload(args: Record<string, unknown>): Record<string, unknown> {
  return { args };
}

export const COMMANDS_EXECUTE_METHOD = 'commands/execute';

/** host.describe 响应值的宽容解析（就绪探测 / 外部实例发现共用）。 */
export function parseHostDescribe(value: unknown): { version?: string; cwd?: string; provider?: string; model?: string } | null {
  if (!isObj(value)) return null;
  return {
    version: strOr(value.version),
    cwd: strOr(value.cwd),
    provider: strOr(value.provider),
    model: strOr(value.model),
  };
}

/** session.create 响应值（{sessionId, agentPreset?}）宽容解析。 */
export function parseSessionCreated(value: unknown): { sessionId: string; agentPreset?: string } | null {
  if (!isObj(value)) return null;
  const sessionId = strOr(value.sessionId);
  if (!sessionId) return null;
  return { sessionId, agentPreset: strOr(value.agentPreset) };
}

/** session.fork 响应值（{sessionId}）宽容解析。 */
export function parseSessionForked(value: unknown): string | null {
  return isObj(value) ? strOr(value.sessionId) ?? null : null;
}

/** session.models 响应值（SessionModels）宽容解析。 */
export function parseSessionModels(value: unknown): {
  current?: { provider: string; model: string; reasoningEffort?: string };
  routable: boolean;
  groups: DshCatalogGroup[];
} | null {
  if (!isObj(value)) return null;
  const cur = isObj(value.current) ? value.current : undefined;
  return {
    current: cur && strOr(cur.provider) && strOr(cur.model)
      ? { provider: strOr(cur.provider)!, model: strOr(cur.model)!, reasoningEffort: strOr(cur.reasoningEffort) }
      : undefined,
    routable: value.routable === true,
    groups: parseCatalogGroups(value.groups),
  };
}

/** 模型目录分组（ModelProviderGroup 的宽容读取面，llm.models / session.models 共用）。 */
export interface DshCatalogGroup {
  id: string;
  name: string;
  models: Array<{
    id: string;
    name: string;
    description?: string;
    efforts?: string[];
    defaultEffort?: string;
  }>;
}

/** ModelProviderGroup[] 宽容解析（efforts 取 adapter 实报的 reasoning.efforts[].id）。 */
export function parseCatalogGroups(value: unknown): DshCatalogGroup[] {
  // rc8 实测形态：value = {groups:[...], failures:[...]} 信封（failures 局部失败
  // 不拖垮成功分组，调用侧按 error 摘要感知）；裸数组形态宽容兼容（防漂移）。
  const list = Array.isArray(value) ? value : isObj(value) && Array.isArray(value.groups) ? value.groups : undefined;
  if (!list) return [];
  const out: DshCatalogGroup[] = [];
  for (const g of list) {
    if (!isObj(g)) continue;
    const id = strOr(g.id) ?? '';
    if (!id) continue;
    const models: DshCatalogGroup['models'] = [];
    for (const m of Array.isArray(g.models) ? g.models : []) {
      if (!isObj(m)) continue;
      const mid = strOr(m.id) ?? '';
      if (!mid) continue;
      const reasoning = isObj(m.reasoning) ? m.reasoning : undefined;
      const efforts = reasoning && Array.isArray(reasoning.efforts)
        ? reasoning.efforts.filter(isObj).map((e) => strOr(e.id) ?? '').filter(Boolean)
        : [];
      models.push({
        id: mid,
        name: strOr(m.name) ?? mid,
        description: strOr(m.description),
        efforts: efforts.length ? efforts : undefined,
        defaultEffort: reasoning ? strOr(reasoning.defaultEffort) : undefined,
      });
    }
    out.push({ id, name: strOr(g.name) ?? id, models });
  }
  return out;
}

/** commands/execute 响应值（CommandExecution | undefined）宽容解析。 */
export function parseCommandExecution(value: unknown): { matched: boolean; ok: boolean; text?: string } {
  if (!isObj(value)) return { matched: false, ok: false };
  const result = isObj(value.result) ? value.result : undefined;
  if (!result) return { matched: true, ok: false };
  return { matched: true, ok: result.kind === 'success', text: strOr(result.text) };
}

// ------------------------------------------------------------------- misc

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
    out.push({
      id: strOr(item.id) ?? '',
      question,
      header: strOr(item.header),
      detail: strOr(item.detail),
      options,
      multiSelect: item.multiSelect === true ? true : undefined,
    });
  }
  return out;
}

// ------------------------------------------------------------- http carrier

/** RPC 调用结果：ok 分支携 value；error 分支携业务错误；transport 分支 = 载体失败（HTTP 非 200 / 网络 / 非信封响应）。 */
export type DshRpcCall =
  | { ok: true; value: unknown }
  | { ok: false; error: DshRpcError }
  | { ok: false; transport: string };

export const DSH_API_PREFIX = '/api/';
export const DSH_RESPOND_PATH = '/api/respond';
export const DSH_MUX_PATH = '/api/events.mux';
export const DSH_HOST_EVENTS_PATH = '/api/events.host';

/**
 * 一次 unary RPC（调用方自带信封 — 需要预知 rpcId 的场景，如 steer 确认）：
 * POST <origin>/api/<envelope.method>。信任栅栏（Host 头 loopback +
 * Content-Type: application/json）由直连 127.0.0.1 与固定 JSON 头天然满足；
 * 无认证。响应非 server-response 形（含 404/415 等载体错误的纯文本体）归一
 * 为 transport 失败。
 */
export async function dshRpcEnvelope(origin: string, envelope: DshClientRequest, timeoutMs = 15_000): Promise<DshRpcCall> {
  let res: Response;
  try {
    res = await fetch(`${origin}${DSH_API_PREFIX}${envelope.method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(envelope),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { ok: false, transport: err instanceof Error ? err.message : String(err) };
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) return { ok: false, transport: `HTTP ${res.status}` };
  const parsed = parseServerResponse(text);
  if (!parsed) return { ok: false, transport: 'non-envelope response' };
  if (!parsed.ok) return { ok: false, error: parsed.error ?? { code: 'internal', message: 'unknown' } };
  return { ok: true, value: parsed.value };
}

/** 一次 unary RPC：自建信封（rpcId 内部铸造）后走 dshRpcEnvelope。 */
export function dshRpc(origin: string, method: string, payload: unknown, timeoutMs = 15_000): Promise<DshRpcCall> {
  return dshRpcEnvelope(origin, buildClientRequest(method, payload), timeoutMs);
}

/** POST /api/respond（client-response 信封），返回 RpcReceipt；载体失败归一 transport。 */
export async function dshRespond(origin: string, message: DshClientResponse, timeoutMs = 15_000): Promise<{ accepted: boolean; reason?: string; transport?: string }> {
  let res: Response;
  try {
    res = await fetch(`${origin}${DSH_RESPOND_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { accepted: false, transport: err instanceof Error ? err.message : String(err) };
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) return { accepted: false, transport: `HTTP ${res.status}` };
  return parseRpcReceipt(text) ?? { accepted: false, transport: 'non-receipt response' };
}

/** host.describe 探测（外部实例发现 / 托管实例就绪轮询共用）。 */
export async function probeHostDescribe(origin: string, timeoutMs = 2_000): Promise<{ version?: string; cwd?: string; provider?: string; model?: string } | null> {
  const call = await dshRpc(origin, 'host.describe', {}, timeoutMs);
  if (!call.ok) return null;
  return parseHostDescribe(call.value);
}
