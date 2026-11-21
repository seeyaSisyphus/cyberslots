/**
 * KAP wire 选路纯函数叶子（kimi-code 2.6.0 Conversation v1 基准）：
 * 版本校验、订阅编码、入站帧分类与代次判定。零 electron / 零 IO / 零全局状态。
 *
 * 协议事实（kimi-code 2.6.0+）：
 * - 不再有 `client_hello` / `server_hello` 握手：WS 建连后直接发 `subscribe`。
 * - 服务端心跳为 `{ type: 'ping' }`，客户端回 `{ type: 'pong' }`（无 payload）。
 * - 最低支持版本为 2.6.0；< 2.6.0 或对端发回 `server_hello`（≤2.5）明确判 unsupported。
 * - 逐 agent 订阅：`subscribe.agent_ids` 缺省仅订阅 `['main']`，子代理需显式增量订阅。
 */

import { compareSemver, parseSemver } from '../semver';
import type {
  ConversationWsFrame,
  KapControlResponseFrame,
  KapFeedFrame,
} from './kapTranscriptTypes';
import type { KapInteractionFrame } from './kapInteractionWire';
/** 2.6.0 起 KAP 切入 Conversation v1；2.5.x 及更早版本明确不支持。 */
export const KAP_MIN_VERSION = '2.6.0';
/** 2.7.0 起服务端升级为 KAP 1.0.0（`:cancel`、WS `context`/`session`/`invalidated`/`config`、移除 `/goal`）。 */
export const KAP_1_0_MIN_VERSION = '2.7.0';

export type KapTransport = 'unknown' | 'v1' | 'unsupported';
export type KapEventsWire = 'conversation';
export type KapInteractionWire = 'interaction';
export type KapWireSource = 'meta' | 'frame';

export interface KapServerMeta {
  /** meta.data.server_version 原文。 */
  serverVersion?: string;
  /** meta.data.server_id，识别同端口换进程。 */
  serverId?: string;
  startedAt?: string;
  capabilities: Readonly<Record<string, unknown>>;
  fetchedAt: number;
  failure?: 'timeout' | 'http' | 'unauthorized' | 'bad-json';
  httpStatus?: number;
  errorCode?: number;
}

export interface KapWireProfile {
  /** 'unknown' = meta 失败但尚未见旧帧（可试发 v1 subscribe）；'unsupported' = 明确 < 2.6.0。 */
  transport: KapTransport;
  events?: KapEventsWire;
  interaction?: KapInteractionWire;
  source: KapWireSource;
  gen: number;
  serverVersion?: string;
  majorMinor?: { major: number; minor: number };
}

export interface ParsedKapVersion {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

/** `2.6.0` / `2.6.0-canary.20261113...` → 主次修订号；非法返回 undefined。 */
export function parseVersionParts(raw: string | undefined): ParsedKapVersion | undefined {
  const parsed = parseSemver(raw);
  if (!parsed) return undefined;
  return { major: parsed.major, minor: parsed.minor, patch: parsed.patch, raw: parsed.raw };
}

export function parseMajorMinor(raw: string | undefined): { major: number; minor: number } | undefined {
  const parts = parseVersionParts(raw);
  return parts ? { major: parts.major, minor: parts.minor } : undefined;
}

/** 2.6.0 为最低基准：major > 2 或 (major === 2 && minor >= 6) 均走 Conversation v1。 */
export function isSupportedVersion(raw: string | undefined): boolean {
  const parts = parseVersionParts(raw);
  if (!parts) return false;
  return compareSemver(`${parts.major}.${parts.minor}.${parts.patch}`, KAP_MIN_VERSION) >= 0;
}

/** 2.7.0+ (KAP 1.0.0) 判别：启用 `session:cancel` 等 1.0 契约并跳过已移除的旧 REST `/goal`。 */
export function isKap10Version(raw: string | undefined): boolean {
  const parts = parseVersionParts(raw);
  if (!parts) return false;
  return compareSemver(`${parts.major}.${parts.minor}.${parts.patch}`, KAP_1_0_MIN_VERSION) >= 0;
}
/**
 * 纯函数 wire 选路（2.6.0+ Conversation v1）：
 * - 收到旧版 `server_hello`（≤ 2.5）→ unsupported；
 * - meta 明确 < 2.6.0 → unsupported；
 * - meta >= 2.6.0 → v1；
 * - meta 缺失/失败 → unknown（允许发 v1 subscribe 探测；若对端返 server_hello 或 40930 则降 unsupported）。
 */
export function selectKapWire(input: {
  meta?: KapServerMeta;
  legacyHello?: boolean;
  gen: number;
}): KapWireProfile {
  const { meta, legacyHello, gen } = input;
  const majorMinor = parseMajorMinor(meta?.serverVersion);
  const serverVersion = meta?.serverVersion;

  if (legacyHello) {
    return {
      transport: 'unsupported',
      source: 'frame',
      gen,
      ...(serverVersion ? { serverVersion } : {}),
      ...(majorMinor ? { majorMinor } : {}),
    };
  }
  if (majorMinor && !isSupportedVersion(serverVersion)) {
    return {
      transport: 'unsupported',
      source: 'meta',
      gen,
      ...(serverVersion ? { serverVersion } : {}),
      majorMinor,
    };
  }
  if (majorMinor) {
    return {
      transport: 'v1',
      events: 'conversation',
      interaction: 'interaction',
      source: 'meta',
      gen,
      ...(serverVersion ? { serverVersion } : {}),
      majorMinor,
    };
  }
  return {
    transport: 'unknown',
    events: 'conversation',
    interaction: 'interaction',
    source: 'meta',
    gen,
    ...(serverVersion ? { serverVersion } : {}),
  };
}

/** 若运行期收到 Conversation v1 / task / agent 帧而此前处于 unknown，则锁定为 v1。 */
export function upgradeWireOnConvFrame(profile: KapWireProfile): KapWireProfile {
  if (profile.transport !== 'unknown') return profile;
  return {
    ...profile,
    transport: 'v1',
    events: 'conversation',
    interaction: 'interaction',
    source: 'frame',
  };
}

export const CONVERSATION_FRAME_TYPES: ReadonlySet<string> = new Set([
  'turns',
  'turns.removed',
  'turns.failed',
  'turn.started',
  'turn.ended',
  'turn.updated',
  'item.started',
  'item.ended',
  'item.updated',
  'item.delta',
  'item.removed',
  'notice',
]);

export const AGENT_FEED_FRAME_TYPES: ReadonlySet<string> = new Set([
  'agent',
  'usage',
  'context',
  'goal',
  'todo',
]);

export function isConversationFrame(msg: Record<string, unknown>): msg is ConversationWsFrame & Record<string, unknown> {
  return typeof msg.type === 'string' && CONVERSATION_FRAME_TYPES.has(msg.type);
}

export function isAgentFeedFrame(msg: Record<string, unknown>): msg is KapFeedFrame & Record<string, unknown> {
  return typeof msg.type === 'string' && AGENT_FEED_FRAME_TYPES.has(msg.type);
}

export function isControlResponseFrame(msg: Record<string, unknown>): msg is KapControlResponseFrame & Record<string, unknown> {
  return (
    msg.type === 'response' &&
    typeof msg.request_id === 'string' &&
    typeof msg.code === 'number'
  );
}

export function isInteractionFrame(msg: Record<string, unknown>): msg is KapInteractionFrame & Record<string, unknown> {
  return (
    msg.type === 'interaction' &&
    typeof msg.interaction_id === 'string' &&
    msg.interaction_id.length > 0 &&
    (msg.status === 'pending' || msg.status === 'ended') &&
    (msg.kind === 'approval' || msg.kind === 'question')
  );
}

/** 构造 Conversation v1 WS `subscribe` 帧。agentIds 省略时服务端默认订阅 `['main']`。 */
export function buildSubscribe(
  sessionId: string,
  requestId: string,
  agentIds?: readonly string[],
): {
  type: 'subscribe';
  request_id: string;
  session_id: string;
  agent_ids?: string[];
} {
  const cleanAgents = agentIds?.filter((id) => typeof id === 'string' && id.length > 0);
  return {
    type: 'subscribe',
    request_id: requestId,
    session_id: sessionId,
    ...(cleanAgents && cleanAgents.length > 0 ? { agent_ids: [...cleanAgents] } : {}),
  };
}

/** 构造 Conversation v1 WS `unsubscribe` 帧。 */
export function buildUnsubscribe(
  sessionId: string,
  requestId: string,
  agentIds?: readonly string[],
): {
  type: 'unsubscribe';
  request_id: string;
  session_id: string;
  agent_ids?: string[];
} {
  const cleanAgents = agentIds?.filter((id) => typeof id === 'string' && id.length > 0);
  return {
    type: 'unsubscribe',
    request_id: requestId,
    session_id: sessionId,
    ...(cleanAgents && cleanAgents.length > 0 ? { agent_ids: [...cleanAgents] } : {}),
  };
}

/** 2.6.0+ 服务端 ping 的标准回执（无 payload）。 */
export function buildPong(): { type: 'pong' } {
  return { type: 'pong' };
}

export interface KapSubscribeResponseInput {
  code?: number;
  msg?: string;
  subscribeRetries: number;
  sessionFoundInTurns: boolean;
}

export type KapSubscribeResponseDecision =
  | { action: 'accepted' }
  | { action: 'session-not-found' }
  | { action: 'unsupported'; reason: string }
  | { action: 'retry-subscribe' }
  | { action: 'reject'; reason: string };

/** WS subscribe 的 `response` 回执分类（code 0 = 成功；40401 = 会话不存在；40930 = 协议过旧）。 */
export function decideSubscribeResponse(
  input: KapSubscribeResponseInput,
): KapSubscribeResponseDecision {
  const { code, msg, subscribeRetries, sessionFoundInTurns } = input;
  if (code === 0) return { action: 'accepted' };
  if (code === 40401) {
    if (sessionFoundInTurns || subscribeRetries === 0) return { action: 'retry-subscribe' };
    return { action: 'session-not-found' };
  }
  if (code === 40930) {
    return {
      action: 'unsupported',
      reason: msg || `KAP wire version too low (requires ${KAP_MIN_VERSION})`,
    };
  }
  if (subscribeRetries === 0) return { action: 'retry-subscribe' };
  return { action: 'reject', reason: msg || `subscribe failed (code=${String(code ?? 'unknown')})` };
}

/** 连接代次推进：server 进程换代 +1；同端口换进程（serverId/startedAt 任一变化）也 +1。 */
export function nextWireGen(input: {
  wireGen: number;
  serverGen: number;
  prevServerId?: string;
  metaServerId?: string;
  prevStartedAt?: string;
  metaStartedAt?: string;
}): number {
  if (input.wireGen < 0) return input.serverGen;
  if (input.serverGen !== input.wireGen) return input.wireGen + 1;
  const serverChanged =
    input.prevServerId !== undefined &&
    input.metaServerId !== undefined &&
    input.metaServerId !== input.prevServerId;
  const processRestarted =
    input.prevStartedAt !== undefined &&
    input.metaStartedAt !== undefined &&
    input.metaStartedAt !== input.prevStartedAt;
  if (serverChanged || processRestarted) return input.wireGen + 1;
  return input.wireGen;
}
