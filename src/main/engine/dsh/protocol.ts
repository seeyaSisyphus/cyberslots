/**
 * dsh protocol — DSH（deepseek-harness）web 协议的全部 wire 知识。
 *
 * 唯一了解「线上字节长什么样」的模块；adapter/host 只面对归一化后的
 * DshNormalizedEvent。DSH 未来版本变动时只改这里。协议 SSOT = 0.1.5-rc.2
 * 实读（0.1.3-alpha.1 起的事件面）：packages/client/connection（HTTP 桥 +
 * 认证 + 信任栅栏）、packages/api/gateway（/api/remote.mux 流复用 + $events
 * 转发）、packages/api/session-controller（session/* Remote、follow 帧、目录
 * 投影、进程内 assistant-stream 帧）、packages/interaction/{commands,
 * user-approval,user-questions}（命令与瀑布应答）。
 *
 * - 认证（0.1.2 起强制，loopback 也不例外）：启动行 `dsh web:
 *   http://127.0.0.1:<port>/?token=<t>` 是官方就绪信号（Loader 全量落位后才
 *   打印）。GET /?token=<t>（redirect:manual）→ 303 + Set-Cookie dsh-auth-*
 *   （authority 绑定、持久 secret 的 HMAC 签名；token 每进程一换）。此后全部
 *   POST 与 WS upgrade 都必须带该 Cookie，否则 401；信任栅栏要求 Host 头为
 *   loopback、无 Origin 或 Origin==Host（非浏览器进程天然满足），否则 403。
 * - 一元 RPC：POST /api/<namespace>/<method>（斜杠端点；rc8 的点号旧形已 404），
 *   body = client-request `{type:'client-request', rpcId, method:<必须等于 URL
 *   端点>, payload:{args:{...}}}`（payload 必须恰好一个 args 键；args 内字段名 =
 *   方法参数名 —— session/* 是单个 request 参数，commands/execute 是
 *   agentId/line/submittedAttachments）。响应恒 200 + server-response `{type:'server-response',
 *   rpcId, result:{ok:true, value?}|{ok:false, error:{code,message}}}`（void 结果
 *   无 value 键；404 未认领端点 / 415 非 JSON / 400 非 JSON body 只描述载体）。
 *   业务错误码 0.1.3 起全部命名空间化（斜杠形：session/conflict、
 *   agent-preset/conflict、gateway/arguments-invalid…），连字符旧形已被取代。
 * - 事件流：单条 WS `/api/remote.mux` 多路复用逻辑流。上行 `{type:'open',
 *   streamId, endpoint, payload}` / `{type:'cancel', streamId}`（exact-keys
 *   校验，非法帧 1008 关断）；下行 `{type:'item', streamId, value}` /
 *   `{type:'error', streamId, error:{code,message}}` / `{type:'end', streamId}`。
 *   服务端默认 2s ping 心跳（gateway 的 websocketHeartbeatIntervalMs 可调；ws 库自动回 pong）。断线 = 物理重连后重开全部逻辑流。
 * - $events 逻辑流（endpoint '$events'，payload {args:{}}）= 宿主级广播 + 可应答
 *   瀑布，item.value 四型：ready `{type:'ready', clientId, host:{home}}`（每代
 *   首张，clientId 绑定本代全部应答）/ emit `{type:'emit', event, args}`（目录
 *   失效信号 llm/adapters-updated、settings/document-updated 与 api-session/error
 *   等）/ waterfall `{type:'waterfall', event, eventId, agentId, request}`
 *   （approval/request 与 user-questions/request）/ cancel `{type:'cancel',
 *   eventId}`（瀑布撤回：他端已答或回合取消）。开流时服务端先重投全部未决瀑布
 *   再发 ready。
 * - 应答通道：POST /api/$events/result，payload {args:{clientId, eventId,
 *   outcome}}；outcome = {kind:'result', value?}（approval value =
 *   'allowed-once'|'rejected'；ask_user value = {answers:[{id, selected,
 *   custom?}]}）| {kind:'next'} | {kind:'rejected', error:{name, message, code?}}
 *   （整批取消提问用）。回执 = 普通 server-response；迟到/重复应答服务端幂等无视。
 * - 会话事件流：逻辑流 session/follow，payload {args:{request:{address:
 *   {kind:'session', sessionId}, assistantStream:true}}}}（assistantStream 是
 *   实时增量开关，缺省只下发 step 级 settlement）。首帧 snapshot
 *   `{type:'snapshot', header, cursor, records, hasMore, projections,
 *   assistantStream?}`（records = 逐条原始事件，不再有打包行；
 *   projections.values.modelSelection = {lastUsed, next} 是模型路由投影；
 *   projections.values.contextPressure = {pressureTokens?, projectedTokens?,
 *   contextWindow?} 是 token-meter 的上下文占用投影（原生 ContextMeter 口径：
 *   percent = (projectedTokens ?? pressureTokens) / contextWindow）；
 *   assistantStream = 进程内活跃 attempt 的紧凑基线 {revision,
 *   activeAttempt?}），随后 `{type:'event', event:{type, seq, time, data}}`
 *   与 `{type:'assistant-stream', frame}` 按观察顺序无缝续传（seq 跳号服务端
 *   直接断流）。重连重开后耐久事件按 seq 去重补档，实时文本拿基线紧凑 stream
 *   做前缀比对只补缺口。
 * - 实时增量：assistant-stream 帧是进程内瞬态、无 seq、不落盘 ——
 *   start `{attemptId, revision, startedAfterSeq, turn, step}` / chunk
 *   `{attemptId, revision, index, time, chunk:StreamChunk}` / end
 *   `{attemptId, revision, index, outcome:{kind:'committed', eventType, seq} |
 *   {kind:'abandoned'}}`。0.1.3 起持久日志不再有 assistant/chunk：每个模型
 *   attempt 只落一条 assistant/message（成功/中断，message + 内嵌紧凑 stream +
 *   usage）或 assistant/attempt（失败/取消/重试，日志-only 无 surface），
 *   settlement 先于 committed end 帧追加。
 * - session/prompt 必带客户端铸造的 requestId（落库为 user/message 的
 *   source.rpcId —— steer 确认凭据）；rc.1 的 prompt 斜杠拦截宿主端已删（'/'
 *   开头文本现在直接发给模型），/permission 等仍走 commands/execute Remote
 *   （未知名/非命令行 → ok:true 且无 value，不再是 unknown-command 错误）。
 * - 已移除的 rc8 面：host.describe（就绪=启动行，宿主事实只剩 ready 帧的 home）、
 *   session.models（当前路由 = follow 快照 modelSelection 投影）、llm.models
 *   （= session/modelCatalog，{default, routableProviders, groups, failures}）、
 *   /api/events.mux、/api/events.host、/api/respond、tool 事件的帧级 view 槽
 *   （ToolEventView 取消，官方 UI 改为按原始事件客户端侧派生卡片）。
 * - 0.1.3 起再移除：assistant/chunk 持久事件（并入 assistant/message 的内嵌
 *   stream 与 assistant-stream 实时帧）、chunkrow/* 历史打包行、tool 事件的
 *   tool/code-dispatch* 命名（→ tool/ptc-dispatch*）。
 *
 * 宽容解析约定：未知字段跳过、缺字段给默认、未知帧/事件/chunk 类型归一为
 * {kind:'unknown'}、整体解析失败返回 null —— 调用方（host/adapter）据此记
 * compatAudit。本模块不 import electron / logger，保持纯函数可单测。
 */

import { randomUUID } from 'node:crypto';
import {
  isObj,
  strOr,
  numOr,
  parseContextPressure,
  type DshContextPressure,
  type DshModelSelection,
} from './dshNormalize';

// ---------------------------------------------------------------- envelope

/** 已认证连接事实（origin + dsh-auth Cookie），host 持有，调用方逐次取。 */
export interface DshConnection {
  /** http://127.0.0.1:PORT（无尾斜杠）。 */
  origin: string;
  /** `dsh-auth-…=…`（Set-Cookie 首段），所有 /api 请求与 WS upgrade 的 Cookie 头。 */
  cookie: string;
}

/** client-request 全型（POST /api/<endpoint> 的 body）。 */
export interface DshClientRequest {
  type: 'client-request';
  rpcId: string;
  /** 必须等于 URL 端点（斜杠形），否则 bad-request。 */
  method: string;
  /** 恒为 {args:{...}}（恰好一个 args 键；args 内字段 = 方法参数名）。 */
  payload: { args: Record<string, unknown> };
}

/** server-response 的业务错误支（RpcError 的宽容读取面）。 */
export interface DshRpcError {
  code: string;
  message: string;
}

/** 构造 client-request 信封（rpcId 由发起方铸造；args 自动包 payload）。 */
export function buildClientRequest(endpoint: string, args: Record<string, unknown>): DshClientRequest {
  return { type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args } };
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

// ------------------------------------------------------- remote stream mux

/** WS 路由常量（packages/api/gateway/src/stream-protocol.ts）。 */
export const DSH_REMOTE_MUX_PATH = '/api/remote.mux';
export const DSH_EVENTS_ENDPOINT = '$events';
export const DSH_EVENTS_STREAM_ID = 'events';
export const DSH_EVENTS_RESULT_ENDPOINT = '$events/result';
export const DSH_FOLLOW_ENDPOINT = 'session/follow';
export const COMMANDS_EXECUTE_ENDPOINT = 'commands/execute';
/** 命令注册表读取（Typert Remote `commands/list(agentId)`，**按会话**解析生效命令集）。 */
export const COMMANDS_LIST_ENDPOINT = 'commands/list';
/** 插件组合包**只读**清单（Typert Remote `pluginManager/listBundles()`，无参）。
 *  本程序不做插件管理 UI，只读它取「已选中但加载失败」的诚实信号（见
 *  `parseBundleList` 的判据）。宿主未挂该服务时端点会以错误回执拒绝 —— 调用方
 *  按能力缺失静默记账（见 DshAdapter.checkPluginHealth）。 */
export const PLUGIN_BUNDLES_LIST_ENDPOINT = 'pluginManager/listBundles';
/** 会话投影读取（`{asOfSeq, values}`）。用于**压缩后的水位回流** —— follow 流的
 *  projections 只在**快照**里给（服务端不实时推送投影变化），压缩成功若不主动取
 *  一次，上下文占用环会一直停在压缩前读数。 */
export const SESSION_PROJECTIONS_ENDPOINT = 'session/projections';
/** 0.3.0-rc.3 起：交互端接管 CUA 阻塞提问后永久取消 Host deadline。 */
export const USER_QUESTIONS_HOLD_TIMEOUT_ENDPOINT = 'userQuestions/holdTimeout';

export function userQuestionHoldTimeoutArgs(sessionId: string, timeoutId: string): Record<string, unknown> {
  return { agent: sessionId, id: timeoutId };
}

/** 会话 follow 逻辑流的 streamId（一路流对应一个会话订阅）。 */
export function followStreamId(sessionId: string): string {
  return `follow:${sessionId}`;
}

/** open 帧（上行，exact-keys：四键不多不少）。返回待发送文本。 */
export function buildStreamOpen(streamId: string, endpoint: string, payload: unknown): string {
  return JSON.stringify({ type: 'open', streamId, endpoint, payload });
}

/** cancel 帧（上行）。返回待发送文本。 */
export function buildStreamCancel(streamId: string): string {
  return JSON.stringify({ type: 'cancel', streamId });
}

/** $events 开流载荷（REMOTE_EVENT_STREAM_PAYLOAD）。 */
export const DSH_EVENTS_OPEN_PAYLOAD: Record<string, unknown> = { args: {} };

/** session/follow 开流载荷（assistantStream:true 打开进程内实时增量帧面）。 */
export function followOpenPayload(sessionId: string): Record<string, unknown> {
  return { args: { request: { address: { kind: 'session', sessionId }, assistantStream: true } } };
}

/** 子代理子会话 follow 逻辑流的 streamId（与 `follow:` 前缀分域，同一 WS 多路复用）。 */
export function subagentFollowStreamId(childId: string): string {
  return `subfollow:${childId}`;
}

/** 子代理地址的 mode 值域（父流 `subagent/catalog` 的 mode 归一；未知值收敛为 unknown）。 */
export type DshSubagentAddressMode = 'one-shot' | 'continuable' | 'unknown';

/**
 * 子代理子会话的开流载荷（官方 UI openChild 同款通道）。
 *
 * 服务端语义（`session-controller` 的 `sourceFor`）：subagent 地址**强制
 * `projectionMode:'all'`** —— 打开快照即携子会话投影（`modelSelection` 权威路由 /
 * `tokenUsage` / `turnOutline`），随后按序续传 durable 事件（`tool/call`、
 * `assistant/message`…）与 `assistant-stream` 实时增量帧。校验：child 的 header 必须
 * 是本 parent 的 `origin:'subagent'` 子会话，否则拒绝（调用方按流错误兜底）。
 */
export function subagentFollowOpenPayload(
  parentSessionId: string,
  childId: string,
  mode: DshSubagentAddressMode,
  maxMessages?: number,
): Record<string, unknown> {
  return {
    args: {
      request: {
        address: { kind: 'subagent', parentSessionId, childSessionId: childId, mode },
        assistantStream: true,
        // 缺省 = 服务端的 50 条消息窗口。读**完整过程**必须显式抬高：窗口按消息数
        // 切（`paginate`），子代理跑满 50 条消息后任务书就被切在窗口外 —— 实测
        // 104 个 workflow 成员里 55 个因此丢掉任务书，且服务端只在 `hasMore` 里
        // 留一个布尔，读侧无从补齐。
        ...(maxMessages === undefined ? {} : { maxMessages }),
      },
    },
  };
}

/** 父流 catalog 的 mode 字符串 → 地址值域（未知/缺省一律 `unknown`，绝不猜）。 */
export function normalizeSubagentMode(mode: string | undefined): DshSubagentAddressMode {
  return mode === 'one-shot' || mode === 'continuable' ? mode : 'unknown';
}

/** 下行流帧（parseStreamMessage 的宽容读取面）。 */
export type DshStreamMessage =
  | { type: 'item'; streamId: string; value: unknown }
  | { type: 'error'; streamId: string; code: string; message: string }
  | { type: 'end'; streamId: string };

/** WS 文本消息宽容解析：非 JSON / 非已知帧形返回 null。 */
export function parseStreamMessage(text: string): DshStreamMessage | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(body)) return null;
  const streamId = strOr(body.streamId) ?? '';
  if (!streamId) return null;
  switch (body.type) {
    case 'item':
      return { type: 'item', streamId, value: body.value };
    case 'error': {
      const err = isObj(body.error) ? body.error : {};
      return { type: 'error', streamId, code: strOr(err.code) ?? 'internal', message: strOr(err.message) ?? 'stream error' };
    }
    case 'end':
      return { type: 'end', streamId };
    default:
      return null;
  }
}

// ------------------------------------------------------------- wire shapes
export {
  normalizeEventsItem,
  normalizeFollowItem,
  subagentSettlementStatus,
  jobSettlementStatus,
  assistantChunkKeyOf,
  assistantChunkRevisionOf,
  parseProjectionsResult,
  isObj,
  strOr,
  numOr,
} from './dshNormalize';
export type {
  DshTokenUsage,
  DshQuestion,
  DshModelSelection,
  DshContextPressure,
  DshTurnEndReason,
  DshImageAttachmentRef,
  DshDroppedImage,
  DshNormalizedEvent,
  DshEventsItem,
} from './dshNormalize';

// ------------------------------------------------------- request payloads

/** session/create 的 args（{request:{...}}；sessionId 可预分配；cwd/preset 可选）。 */
export function sessionCreateArgs(opts: { cwd?: string; sessionId?: string; agentPreset?: string }): Record<string, unknown> {
  return {
    request: {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.agentPreset ? { agentPreset: opts.agentPreset } : {}),
    },
  };
}

/**
 * session/prompt 的 args。requestId 客户端铸造（0.1.2 起必填，落库为
 * user/message 的 source.rpcId）；mode：queue→send 排队/发起，steer→注入在途回合。
 */
export function sessionPromptArgs(requestId: string, sessionId: string, mode: 'queue' | 'steer', content: Array<Record<string, unknown>>): Record<string, unknown> {
  return { request: { requestId, sessionId, mode, content } };
}

/** `session/updateQueue` 的 action（wire 三态；本端只用 `remove` 撤回引导）。
 *  `edit.content` 只接受 text 块（服务端 `session/attachment-invalid` 拒非文本）。 */
export type DshQueueAction =
  | { readonly kind: 'edit'; readonly content: Array<{ type: 'text'; text: string }> }
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' };

/**
 * `session/updateQueue` 的 args（session/* 恒为单个 request 参数）。
 *
 * `itemId` 是**引擎收件箱项 id**（`agent/inbox/spliced.inserted[].id`，即
 * user/message 的 message id），**不是** prompt 的 requestId —— 拿 requestId 当
 * itemId 会稳定落 `session/queue-item-not-found`（撤回被误判成「已被消费」）。
 */
export function sessionUpdateQueueArgs(sessionId: string, itemId: string, action: DshQueueAction): Record<string, unknown> {
  return { request: { sessionId, itemId, action } };
}

export function sessionCancelArgs(sessionId: string): Record<string, unknown> {
  return { request: { sessionId } };
}

export function sessionForkArgs(sessionId: string, atSeq?: number): Record<string, unknown> {
  return { request: atSeq === undefined ? { sessionId } : { sessionId, atSeq } };
}

export function sessionSelectModelArgs(sessionId: string, provider: string, model: string, reasoningEffort?: string): Record<string, unknown> {
  return { request: { sessionId, provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) } };
}

/** commands/execute 的 args（位置参数 → 命名字段；/permission 等斜杠命令走这里。
 *  第三参 0.1.3 起叫 submittedAttachments —— 旧名 images 会被 exact-keys 校验拒绝）。 */
export function commandsExecuteArgs(agentId: string, line: string, submittedAttachments: Array<Record<string, unknown>> = []): Record<string, unknown> {
  return { agentId, line, submittedAttachments };
}

/** commands/list 的 args：Typert 位置参数 `agent` 的 **wire 名是 `agentId`**
 *  （见 packages/interaction/commands/lib/typert.host.js 的 `wire: 'agentId'`），
 *  与 commands/execute 同源 —— 写成 `agent` 会被 exact-keys 校验拒绝。 */
export function commandsListArgs(agentId: string): Record<string, unknown> {
  return { agentId };
}

/** 一个**已选中却加载失败**的组合包（插件加载失败如实回声的载荷）。 */
export interface DshFailedBundle {
  name: string;
  /** 宿主给的错误码（`not-bundle` / `incompatible-version` / `not-found` …）；
   *  渲染方按需展示 —— 本端不做管理 UI，只把名字与码如实转述给用户。 */
  code: string;
  /** 宿主的诊断原文（可选；不翻译、不加工）。 */
  diagnostic?: string;
}

/** pluginManager/listBundles 归一化结果：形状不可用（`ok:false`）与「确实没有
 *  加载失败」（空清单）**严格二分** —— 与 parseCommandList 同纪律（契约 282：
 *  「读不到」不得当成「没问题」）。 */
export type DshBundleListParse = { ok: true; failed: DshFailedBundle[] } | { ok: false; reason: string };

/**
 * `pluginManager/listBundles()` 应答 → 「已选中但加载失败」列表。
 *
 * wire 事实（deepseek-harness packages/boot/plugin-manager/src/index.ts 的 `@Remote
 * listBundles`，`BundleInfo`）：
 * - `enabled` = **保存的选择**，不代表加载成功；「已选择但无法加载的组合包仍会出现
 *   在 listBundles 中，并携带 error」（README.zh.md）——这正是**不靠猜**的失败信号；
 * - 只有 `enabled && error` 才算「用户配了、却没生效」。判据只看 `enabled`，**不按错误码
 *   分类**：`not-bundle` 是「被选中的名字没有组合包 patch」的回声（index.ts:277 「listed,
 *   as a `not-bundle` problem, only while it is selected」、:310 仅 `enabled` 才附该码）
 *   —— 属应报面；同一个码也会挂在**未选中**的官方按需目录项上（:327 对 `offered` 条目
 *   无条件附诊断，此时 enabled=false），那才是管理面诊断（「这条为什么启不了」），报成
 *   加载失败就是谎报，故按 `enabled` 剔除（反向用例钉住）；
 * - 载荷不是数组 / 条目缺 name → `ok:false`（形状漂移必须审计，不许当成「无失败」）。
 */
export function parseBundleList(value: unknown): DshBundleListParse {
  if (!Array.isArray(value)) return { ok: false, reason: `expected array, got ${value === null ? 'null' : typeof value}` };
  const failed: DshFailedBundle[] = [];
  for (const item of value) {
    if (!isObj(item)) continue;
    if (item.enabled !== true) continue; // 未选中：其 error 是管理面诊断，非「配了没生效」
    const error = isObj(item.error) ? item.error : undefined;
    if (!error) continue; // 选中的组合包且能读到清单 = 正常加载路径
    const name = strOr(item.name);
    if (!name) return { ok: false, reason: 'entry without name' };
    const diagnostic = strOr(error.diagnostic);
    failed.push({ name, code: strOr(error.code) ?? 'unknown', ...(diagnostic === undefined ? {} : { diagnostic }) });
  }
  return { ok: true, failed };
}

/** `session/projections` 的 args（session/* 恒为单个 request 参数）。 */
export function sessionProjectionsArgs(sessionId: string): Record<string, unknown> {
  return { request: { sessionId } };
}

/** `session/projections` 回执 → 上下文占用投影（宽容读取：形状不同即 null）。
 *  与 follow 快照走**同一个** `parseContextPressure`，两条来源口径不可能漂移。 */
export function parseSessionProjections(value: unknown): DshContextPressure | null {
  if (!isObj(value)) return null;
  const values = isObj(value.values) ? value.values : undefined;
  if (!values) return null;
  return 'contextPressure' in values ? parseContextPressure(values.contextPressure) : null;
}

/** `session/projections` 的只读回显：权限 preset 与 plan.active（缺键/非对象 → undefined）。 */
export function parseSessionPermissionPreset(value: unknown): string | undefined {
  if (!isObj(value)) return undefined;
  const values = isObj(value.values) ? value.values : undefined;
  const permissions = values && isObj(values.permissions) ? values.permissions : undefined;
  return permissions ? strOr(permissions.currentValue) : undefined;
}

export function parseSessionPlanActive(value: unknown): boolean | undefined {
  if (!isObj(value)) return undefined;
  const values = isObj(value.values) ? value.values : undefined;
  const plan = values && isObj(values.plan) ? values.plan : undefined;
  return plan && typeof plan.active === 'boolean' ? plan.active : undefined;
}

/** 子代理**子会话**的明细（父流上拿不到的那些）。 */
export interface DshSubagentDetail {
  /** 引擎**实际路由**的模型（`provider/model`）。 */
  model?: string;
  /**
   * 逐回合过程（子会话 `turnOutline` 的**产出**）。
   *
   * 只带 `response`：`prompt` 字段（wire 上有）刻意**不解析** —— 卡面没有它的消费方
   * （任务书已在 `taskPrompt`；后续回合的续跑指令无展示位），按本仓「无消费方的字段
   * 删除而非保留」纪律不留。
   */
  turns?: Array<{ turn: number; response: string }>;
  /** 子会话自耗 tokens（`tokenUsage` 四桶求和；引擎自己的折叠，非本端估算）。 */
  totalTokens?: number;
  /** `totalTokens` 的四桶原值（同一 `tokenUsage` 投影、同一次解析）—— workflow
   *  run 终态入账（携带池 → 兜底台账）需要 input/cache 分账，只有合计不够。 */
  usage?: { input: number; cacheRead: number; cacheWrite: number; output: number };
  /** 子会话**真实 API 调用次数**（`sessionStats.steps`：已收口的 step 数；一次 step
   *  = 一次模型请求）。子代理/工作流成员的自耗调用不上父流，这是唯一真值 —— 此前
   *  按「1 次/成员」估算（实测 23 个成员 1538 次真实调用被记成 19 次，会话累计面板
   *  「API 调用」整块失真）。缺省 = 引擎未提供该投影（迁移期 / 旧版本）。 */
  calls?: number;
  /** 子会话**工具调用次数**（`sessionStats.toolCalls`；引擎未提供时缺省 —— 绝不填 0
   *  冒充「测到了」）。 */
  toolCalls?: number;
}

/**
 * `session/projections(childId)` 回执 → 子代理明细。
 *
 * **为什么读子会话**：dsh 的哲学是「子代理 = 一个独立新对话，要看就打开它」——
 * 父侧的 `subagentCatalog` 投影**刻意只给** `{id, createdAt, mode, label}`，模型、
 * 过程与用量都不上父流（官方 UI 亦如此：目录只渲染 label+status，另有 openChild）。
 * 上游不会为我们的卡片改这个哲学，故**主动读子会话**（用户 2026-09-30 裁定）。
 * 三样各有独立投影：模型 `modelSelection` / 过程 `turnOutline` / 用量 `tokenUsage`；
 * 子会话的 `subagent` 投影只有 `{mode, label}`（角色类别全链无此概念，如实不产）。
 *
 * **模型取 `lastUsed` 而非 `next`**：与 follow 快照的模型路由采纳相反 —— 那里关心
 * 「下一个请求用哪个」（`next`），这里要的是「它**实际用**了哪个」。真机实测两者同值，
 * 但语义必须取对，否则子代理刚被改路由时会报出未发生的值。
 */
export function parseSubagentDetail(value: unknown): DshSubagentDetail | null {
  if (!isObj(value)) return null;
  const values = isObj(value.values) ? value.values : undefined;
  if (!values) return null;
  const out: DshSubagentDetail = {};
  // 实际路由（lastUsed；缺则该子代理还没发过请求）
  const sel = isObj(values.modelSelection) ? values.modelSelection : undefined;
  const used = sel && isObj(sel.lastUsed) ? sel.lastUsed : undefined;
  const provider = used ? strOr(used.provider) : undefined;
  const model = used ? strOr(used.model) : undefined;
  if (provider && model) out.model = `${provider}/${model}`;
  // 逐回合过程（turnOutline 是本程序已消费的投影形态：{turn, seq, prompt, response}）。
  // ⚠ response/prompt 是**引擎侧的回合预览**（`session-turn-outline` 的 preview()：
  // 空白折叠、response 至多 ~120 字符、截断带「…」，与官方 UI 回合导轨同源同口径），
  // **非增量流**——粒度如实更高不上去（子会话的可读投影仅此一条），卡面照原样呈现
  // （含「…」标记），绝不回填或补全未读到的部分。
  const outline = Array.isArray(values.turnOutline) ? values.turnOutline : [];
  const turns = outline.flatMap((t) => {
    if (!isObj(t)) return [];
    const turn = numOr(t.turn);
    const response = strOr(t.response);
    // `turn` 作渲染层的 seq，须为整数（防御性：上游是回合号，绝不会是小数/NaN）。
    if (turn === undefined || !Number.isInteger(turn) || response === undefined) return [];
    return [{ turn, response }];
  });
  if (turns.length) out.turns = turns;
  // 调用次数 / 工具次数：`sessionStats` 投影（与 `tokenUsage` 同一次回执）。`steps` 是
  // **已收口 step 数**，一次 step 恰对应一次模型请求（子会话日志逐条可验：71 steps ↔
  // 71 条 assistant/message）；`toolCalls` 是该 fold 里 tool/call 的计数（引擎未提供
  // 时缺省）。两者都按非负整数宽容读取，畸形即不产 —— 统计只向少计方向容错。
  const stats = isObj(values.sessionStats) ? values.sessionStats : undefined;
  if (stats) {
    const steps = numOr(stats.steps);
    if (steps !== undefined && Number.isInteger(steps) && steps >= 0) out.calls = steps;
    const toolCalls = numOr(stats.toolCalls);
    if (toolCalls !== undefined && Number.isInteger(toolCalls) && toolCalls >= 0) out.toolCalls = toolCalls;
  }
  // 子会话自耗用量：`tokenUsage` 投影的 wire 形态 = 四桶 `totals`（`uncachedInputTokens`
  // / `cacheReadTokens` / `cacheWriteTokens` / `outputTokens`，源自
  // `packages/llm/token-meter` 对**本会话自己** `assistant/message` 用量样本的折叠）。
  // 四桶全零 = 该子代理还没发过请求（或 provider 不报用量）→ 如实不产，
  // 绝不填 0 冒充「测到了」。
  const usage = isObj(values.tokenUsage) ? values.tokenUsage : undefined;
  if (usage) {
    const buckets = {
      input: numOr(usage.uncachedInputTokens) ?? 0,
      cacheRead: numOr(usage.cacheReadTokens) ?? 0,
      cacheWrite: numOr(usage.cacheWriteTokens) ?? 0,
      output: numOr(usage.outputTokens) ?? 0,
    };
    const total = buckets.input + buckets.cacheRead + buckets.cacheWrite + buckets.output;
    if (total > 0) {
      out.totalTokens = total;
      out.usage = buckets;
    }
  }
  return out.model !== undefined || out.turns !== undefined || out.totalTokens !== undefined
    || out.calls !== undefined || out.toolCalls !== undefined
    ? out
    : null;
}

/** $events/result 的 args（瀑布应答；clientId = 本代 ready 帧回执值）。 */
export function eventsResultArgs(clientId: string, eventId: string, outcome: Record<string, unknown>): Record<string, unknown> {
  return { clientId, eventId, outcome };
}

/** approval 应答 outcome（value = ApprovalOutcome）。 */
export function approvalOutcome(outcome: 'allowed-once' | 'rejected'): Record<string, unknown> {
  return { kind: 'result', value: outcome };
}

/** ask_user 应答 outcome（整批一次作答）。 */
export function questionOutcome(answers: Array<{ id: string; selected: string[]; custom?: string }>): Record<string, unknown> {
  return { kind: 'result', value: { answers } };
}

/** 取消 ask_user 的 outcome（rejected 支；引擎侧以错误终结该工具调用，防死锁）。 */
export function questionCancelOutcome(): Record<string, unknown> {
  return { kind: 'rejected', error: { name: 'Error', message: 'cancelled by user', code: 'cancelled' } };
}

// --------------------------------------------------------- response shapes

/** session/create 响应值（{sessionId, agentPreset?}）宽容解析。 */
export function parseSessionCreated(value: unknown): { sessionId: string; agentPreset?: string } | null {
  if (!isObj(value)) return null;
  const sessionId = strOr(value.sessionId);
  if (!sessionId) return null;
  return { sessionId, agentPreset: strOr(value.agentPreset) };
}

/** session/fork 响应值（{sessionId}）宽容解析。 */
export function parseSessionForked(value: unknown): string | null {
  return isObj(value) ? strOr(value.sessionId) ?? null : null;
}

/** 模型目录分组（ModelProviderGroup 的宽容读取面）。 */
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

/** agent preset 下拉项（`agentPresets/list` 的宽容读取面；@shared/types 有同形镜像）。 */
export interface DshAgentPresetEntry {
  /** preset id —— 即 `session/create` 的 `agentPreset` 可接受值。 */
  id: string;
  /** 引擎给的展示名；缺省/与 id 相同 → undefined（UI 回落 id）。 */
  label?: string;
  description?: string;
  /** 引擎侧标记的默认项（本程序不据此选值：默认走 settings.engineDefaults）。 */
  isDefault?: true;
}

/** session/modelCatalog 响应值（ModelCatalog：groups + default + failures 局部失败不拖垮成功分组）。 */
export function parseModelCatalog(value: unknown): { groups: DshCatalogGroup[]; defaultSelection?: DshModelSelection } {
  if (!isObj(value)) return { groups: [] };
  return { groups: parseCatalogGroups(value.groups), defaultSelection: parseSelectionValue(value.default) };
}

/**
 * `agentPresets/list` 响应值（`AgentPresetRoster`：`{ presets: [{id, name?, description?,
 * order?, broken?, isDefault}] }`）→ 本程序的下拉项。
 *
 * 宽容读：未知/畸形项跳过（不因一项坏掉整表）；`id` 缺失即无意义（是 session/create
 * 的可接受值），故必须非空。`name` 缺省回落 id（内置 preset 的 `name` 可省）。
 * **不回传 `broken`/`order` 给 UI** —— 本程序只呈现可选值，坏 preset 由引擎侧拒绝
 * （适配器有 not-found 兜底），排序由引擎给的顺序承担。
 *
 * 类型定义在本文件（wire 层自包含，不依赖 @shared/types）；@shared/types 的
 * `DshAgentPresetEntry` 是它的对外镜像。
 */
export function parseAgentPresets(value: unknown): DshAgentPresetEntry[] {
  const roster = isObj(value) ? value : undefined;
  const list = roster && Array.isArray(roster.presets) ? roster.presets : [];
  const out: DshAgentPresetEntry[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!isObj(item)) continue;
    const id = strOr(item.id) ?? '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = strOr(item.name);
    out.push({
      id,
      label: name && name !== id ? name : undefined,
      description: strOr(item.description),
      isDefault: item.isDefault === true ? true : undefined,
    });
  }
  return out;
}

/** preset 拉取失败的降级原因（UI 可提示「清单可能不全」）。 */
export function agentPresetFallbackReason(call: { transport?: string; error?: { code: string; message: string } }): string {
  return 'transport' in call && call.transport
    ? call.transport
    : call.error
      ? `${call.error.code}: ${call.error.message}`
      : 'agentPresets/list unavailable';
}

/** ModelProviderGroup[] 宽容解析（efforts 取 adapter 实报的 reasoning.efforts[].id）。 */
export function parseCatalogGroups(value: unknown): DshCatalogGroup[] {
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

function parseSelectionValue(value: unknown): DshModelSelection | undefined {
  if (!isObj(value)) return undefined;
  const provider = strOr(value.provider);
  const model = strOr(value.model);
  return provider && model ? { provider, model, reasoningEffort: strOr(value.reasoningEffort) } : undefined;
}

/**
 * commands/execute 响应值（CommandExecution = {commandId, result}）宽容解析。
 * 未知名/非命令行 = ok:true 且无 value → matched:false。
 */
export function parseCommandExecution(value: unknown): { matched: boolean; ok: boolean; text?: string } {
  if (!isObj(value)) return { matched: false, ok: false };
  const result = isObj(value.result) ? value.result : undefined;
  if (!result) return { matched: true, ok: false };
  return { matched: true, ok: result.kind === 'success', text: strOr(result.text) };
}

/** 命令描述符的对外镜像（结构 = `@shared/types` 的 `SlashCommandInfo`；本模块保持
 *  零外部 import 的可单测纪律，故在此就地声明）。 */
export interface DshCommandEntry {
  name: string;
  description?: string;
  hint?: string;
  /** `input.attachments === true` 才置真（缺省 = 不接受附件，见 commands.execute 的
   *  admission：不声明就带附件会被引擎结算成 error 结果）。 */
  attachments?: boolean;
}

/** commands/list 归一化结果：形状不可用（`ok:false`）与「引擎确实没有命令」（空清单）
 *  **严格二分** —— 前者必须审计且**不得**用空清单覆盖已知目录（「读不到」≠「没有」）。 */
export type DshCommandListParse =
  | { ok: true; commands: DshCommandEntry[]; dropped: number }
  | { ok: false; reason: string };

/**
 * commands/list 响应值 → 斜杠命令归一化（宽容但**不把畸形当空**）。
 *
 * wire 事实（packages/interaction/commands/src/index.ts 的 `@Remote list`）：
 * `CommandDescriptor[]`，name 必填（`/^[a-z][a-z0-9_-]*$/u`）、description 必填、
 * `input.hint` / `input.attachments` 可选。归一化：name 去前导 `/` 并按小写去重
 * （首见胜），description 取 `description`、缺则退 `input.hint`，hint 与 attachments
 * 声明一并保留。
 *
 * 防御口径（三态二分，不许有第四态）：
 *  - 整包不是数组 → `ok:false`（含 `null`/字符串/对象包装 —— 这些是**形状漂移**，必须审计）；
 *  - 数组非空但**一条都没解析出来**（全畸形）→ `ok:false`：这是「上游描述符字段整体
 *    改名」的信号，与「引擎确实没有命令」在**结果**上同形但在**含义**上相反，推空会把
 *    旧目录连同用户的排障线索一起抹掉；
 *  - 只要还有可用条目就照常下发（部分可用优于全空），丢弃数照常计数。
 *  **空数组才是合法的「引擎真无命令」**。
 */
export function parseCommandList(value: unknown): DshCommandListParse {
  if (!Array.isArray(value)) {
    return { ok: false, reason: `expected descriptor array, got ${value === null ? 'null' : typeof value}` };
  }
  const commands: DshCommandEntry[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const item of value) {
    if (!isObj(item)) {
      dropped++;
      continue;
    }
    const raw = strOr(item.name) ?? '';
    const name = raw.replace(/^\//, '').trim();
    // 命令名不得含空白（含空白的触发名永远解析不出来 —— 菜单可见但点了即旁路）。
    if (!name || /\s/.test(name)) {
      dropped++;
      continue;
    }
    const key = name.toLowerCase();
    if (seen.has(key)) {
      dropped++;
      continue;
    }
    seen.add(key);
    const input = isObj(item.input) ? item.input : undefined;
    const hint = input ? strOr(input.hint) : undefined;
    const description = strOr(item.description) ?? hint;
    // `attachments === true` 才置真：描述符的缺省/显式 false 都是「不接受附件」，
    // 但把 false 也带上会让等价载荷形状抖动（只表达「声明支持」这一条正向事实）。
    const attachments = input?.attachments === true ? { attachments: true } : {};
    commands.push({ name, ...(description ? { description } : {}), ...(hint ? { hint } : {}), ...attachments });
  }
  if (commands.length === 0 && value.length > 0) {
    // 非空输入、零可用条目 = 整批畸形（不是「没有命令」）：按 ok:false 上报，
    // 调用方据此保留旧目录并记 parse-error 审计。
    return { ok: false, reason: `all ${value.length} descriptor(s) malformed (dropped ${dropped})` };
  }
  return { ok: true, commands, dropped };
}


// ------------------------------------------------------------- http carrier

/** RPC 调用结果：ok 分支携 value；error 分支携业务错误；transport 分支 = 载体失败（HTTP 非 200 / 网络 / 非信封响应）。 */
export type DshRpcCall =
  | { ok: true; value: unknown }
  | { ok: false; error: DshRpcError }
  | { ok: false; transport: string; timedOut?: true };

export const DSH_API_PREFIX = '/api/';

const DSH_TIMEOUT_MESSAGE_RE = /timed?\s*out|aborted due to timeout/i;

function readErrorSummary(err: unknown): { name?: string; message: string } {
  if (typeof err === 'object' && err !== null) {
    const rec = err as { name?: unknown; message?: unknown };
    return {
      ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
      message: typeof rec.message === 'string' ? rec.message : String(err),
    };
  }
  return { message: String(err) };
}

function isTimeoutFailure(err: unknown): boolean {
  const { name, message } = readErrorSummary(err);
  return name === 'TimeoutError' || DSH_TIMEOUT_MESSAGE_RE.test(message);
}

/** 判别 DshRpcCall 是否为超时失败（覆盖 AbortSignal.timeout / HTTP 504 / 测试桩超时文案）。 */
export function isDshRpcTimeout(call: DshRpcCall): boolean {
  if (call.ok || !('transport' in call)) return false;
  return call.timedOut === true || DSH_TIMEOUT_MESSAGE_RE.test(call.transport);
}

const DSH_TRANSIENT_FETCH_RE = /^(?:fetch failed|network error|socket hang up|other side closed|terminated|(?:(?:read|write|connect)\s+)?(?:ECONNRESET|EPIPE))$/i;

/** 判别是否为本机 loopback 瞬态传输失败（仅供幂等控制面命令显式开启重试，排除 HTTP 4xx/5xx 与非信封体）。 */
export function isDshTransientTransportFailure(call: DshRpcCall): boolean {
  if (call.ok || !('transport' in call)) return false;
  return DSH_TRANSIENT_FETCH_RE.test(call.transport.trim());
}

/** 提取 DshRpcCall 失败时的统一诊断文本。 */
export function dshRpcFailureDetail(call: Exclude<DshRpcCall, { ok: true }>): string {
  return 'transport' in call ? call.transport : `${call.error.code}: ${call.error.message}`;
}

/**
 * 一次 unary RPC：POST <origin>/api/<endpoint>。认证 Cookie 与信任栅栏
 * （Host 头 loopback + 无 Origin）由 conn.cookie 与直连 127.0.0.1 天然满足；
 * Content-Type 恒 application/json。响应非 server-response 形（含 401/404/415
 * 等载体错误的纯文本体）归一为 transport 失败。
 */
export async function dshRpc(conn: DshConnection, endpoint: string, args: Record<string, unknown>, timeoutMs = 15_000): Promise<DshRpcCall> {
  let res: Response;
  try {
    res = await fetch(`${conn.origin}${DSH_API_PREFIX}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: conn.cookie },
      body: JSON.stringify(buildClientRequest(endpoint, args)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const { message } = readErrorSummary(err);
    return {
      ok: false,
      transport: message,
      ...(isTimeoutFailure(err) ? { timedOut: true as const } : {}),
    };
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    return {
      ok: false,
      transport: `HTTP ${res.status}`,
      ...(res.status === 504 ? { timedOut: true as const } : {}),
    };
  }
  const parsed = parseServerResponse(text);
  if (!parsed) return { ok: false, transport: 'non-envelope response' };
  if (!parsed.ok) return { ok: false, error: parsed.error ?? { code: 'internal', message: 'unknown' } };
  return { ok: true, value: parsed.value };
}

/**
 * 幂等控制面 RPC 的超时重试封装：首轮遇到超时（或显式开启 `retryOnTransportError` 时的瞬态 fetch failed）且未中止时，按最新连接重试 1 次。
 * 用于 `session/create`（同 id 在服务端串行化并复用空白会话）、只读 `session/projections` 与幂等 `/permission`。
 */
export async function dshRpcWithTimeoutRetry(opts: {
  conn: () => DshConnection | undefined;
  endpoint: string;
  args: Record<string, unknown>;
  timeoutMs: number;
  isAborted?: () => boolean;
  retryOnTransportError?: boolean;
  onTimeoutRetry?: (detail: string) => void;
}): Promise<DshRpcCall | undefined> {
  const firstConn = opts.conn();
  if (!firstConn) return undefined;
  const firstCall = await dshRpc(firstConn, opts.endpoint, opts.args, opts.timeoutMs);
  const retryable =
    isDshRpcTimeout(firstCall) ||
    (opts.retryOnTransportError === true && isDshTransientTransportFailure(firstCall));
  if (firstCall.ok || !retryable || opts.isAborted?.()) return firstCall;
  opts.onTimeoutRetry?.(dshRpcFailureDetail(firstCall));
  const retryConn = opts.conn();
  if (!retryConn) return firstCall;
  return dshRpc(retryConn, opts.endpoint, opts.args, opts.timeoutMs);
}

/**
 * 启动 token 换认证 Cookie：GET /?token=<t>（redirect:manual）→ 303 +
 * Set-Cookie dsh-auth-*。返回 `name=value` 首段；任何一步不符返回 null
 * （调用方按协议漂移报错）。
 */
export async function exchangeAuthToken(origin: string, token: string, timeoutMs = 10_000): Promise<string | null> {
  let res: Response;
  try {
    res = await fetch(`${origin}/?token=${encodeURIComponent(token)}`, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
  if (res.status !== 303) return null;
  for (const header of res.headers.getSetCookie()) {
    const m = /^(dsh-auth-[^=]+=[^;]+)/.exec(header);
    if (m) return m[1]!;
  }
  return null;
}
