/**
 * KAP wire 选路纯函数叶子（kimi-code 2.5.0 基准）：版本校验、订阅编码、
 * 入站帧守卫与 watermark 夹取。零 electron / 零 IO / 零全局状态。
 *
 * 协议事实（探针实测，勿按直觉改）：
 * - `server_hello.protocol_version` 恒为 2，不能用于版本判定。
 * - 2.5 的 `server_hello` 不再带 `max_event_buffer_size`；该字段出现只说明
 *   对端仍是 2.4.x 及以下的 legacy server，不能据此走 legacy 订阅。
 * - 版本只比 major.minor；2.5.0 为最低基准，2.5.x / 3.x 均走同一 v2 wire。
 * - `transcript_since` 的值是逐 agent journal seq（键是 agentId）；出站禁止 `'*'`。
 */

import type { TranscriptOpsFrame, TranscriptResetFrame } from './kapTranscriptTypes';
import type { KapInteractionFrame } from './kapInteractionWire';

/** 2.5.0 起 KAP 只保留 v2 wire；更早版本明确不支持。 */
export const KAP_MIN_VERSION = '2.5.0';

export type KapTransport = 'unknown' | 'v2' | 'unsupported';
export type KapEventsWire = 'transcript';
export type KapInteractionWire = 'interaction';
export type KapWireSource = 'meta' | 'hello' | 'frame';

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

export interface KapHello {
  /** 恒为 2；只记录，不参与版本判定。 */
  protocolVersion: number;
  /** 2.4.x 及以下才有；出现即说明对端不是 2.5 baseline。 */
  maxEventBufferSize?: number;
  heartbeatMs?: number;
}

export interface KapWireProfile {
  /** 'unknown' = 尚未拿到可判定的 meta/hello；'unsupported' = 明确低于 2.5.0。 */
  transport: KapTransport;
  events?: KapEventsWire;
  interaction?: KapInteractionWire;
  source: KapWireSource;
  serverVersion?: string;
  serverId?: string;
  majorMinor?: { major: number; minor: number };
  gen: number;
}

export interface KapSubscribeV2Frame {
  type: 'subscribe_v2';
  id: string;
  payload: {
    session_id: string;
    transcript: { '*': 'delta' };
    transcript_since?: Record<string, number>;
  };
}

export interface KapVersionParts {
  major: number;
  minor: number;
  patch: number;
  prerelease: boolean;
}

const VERSION_PATTERN = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** 只拆数字段与预发布标记；不比较完整 semver。缺 patch 按 0 处理。 */
export function parseVersionParts(version: string | undefined): KapVersionParts | undefined {
  if (typeof version !== 'string') return undefined;
  const match = VERSION_PATTERN.exec(version.trim());
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] === undefined ? 0 : Number(match[3]);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return undefined;
  return { major, minor, patch, prerelease: match[4] !== undefined };
}

export function parseMajorMinor(version: string | undefined): { major: number; minor: number } | undefined {
  const parts = parseVersionParts(version);
  return parts ? { major: parts.major, minor: parts.minor } : undefined;
}

function isSupportedVersion(parts: KapVersionParts): boolean {
  return parts.major > 2 || (parts.major === 2 && parts.minor >= 5);
}

/**
 * 2.5 baseline 选路：
 * - meta 明确 <2.5.0 → unsupported（调用方必须给出升级错误，绝不发 legacy 订阅）；
 * - meta >=2.5.0 → v2（hello 未到前 transport=unknown，等 hello 后转 v2）；
 * - meta 缺失/失败：hello 无 buffer → v2；hello 有 buffer 或未到 → unknown。
 *   `max_event_buffer_size` 只说明对端是旧 server，不能据此退回 legacy。
 */
export function selectKapWire(input: {
  meta?: KapServerMeta;
  hello?: KapHello;
  gen: number;
}): KapWireProfile {
  const { meta, hello, gen } = input;
  const parsed = meta && meta.failure === undefined ? parseVersionParts(meta.serverVersion) : undefined;
  if (meta && parsed) {
    const shared = {
      serverVersion: meta.serverVersion,
      serverId: meta.serverId,
      majorMinor: { major: parsed.major, minor: parsed.minor },
      gen,
    };
    if (!isSupportedVersion(parsed)) {
      return { ...shared, transport: 'unsupported', source: 'meta' };
    }
    return {
      ...shared,
      transport: hello ? 'v2' : 'unknown',
      events: hello ? 'transcript' : undefined,
      interaction: hello ? 'interaction' : undefined,
      source: 'meta',
    };
  }

  if (!hello) return { transport: 'unknown', source: 'meta', gen };
  if (hello.maxEventBufferSize !== undefined) {
    // `max_event_buffer_size` 是 2.4 及以下专有信号：2.5 起已删除，直接判不支持。
    return { transport: 'unsupported', source: 'hello', gen };
  }
  return { transport: 'v2', events: 'transcript', interaction: 'interaction', source: 'hello', gen };
}

/**
 * 入站帧自证：只升不降。2.5 baseline 只认 interaction / transcript。
 * 纯函数不写审计；调用方可比较前后变化补 `wire-mismatch` 审计。
 */
export function applyInboundEvidence(
  profile: KapWireProfile,
  frame: { type: string; session_id?: string; kind?: string },
): KapWireProfile {
  switch (frame.type) {
    case 'interaction':
      if (profile.interaction === 'interaction') return profile;
      return { ...profile, interaction: 'interaction', source: 'frame' };
    case 'transcript.reset':
    case 'transcript.ops':
      if (profile.events === 'transcript' && profile.transport === 'v2') return profile;
      return { ...profile, transport: 'v2', events: 'transcript', interaction: 'interaction', source: 'frame' };
    default:
      return profile;
  }
}

/** 出站 transcript 永远用通配 delta；transcript_since 只允许具体 agentId。 */
export function buildSubscribeV2(
  sessionId: string,
  transcriptSince: Readonly<Record<string, number>>,
  requestId: string,
): KapSubscribeV2Frame {
  const since = clampTranscriptSince(transcriptSince);
  const payload: KapSubscribeV2Frame['payload'] = { session_id: sessionId, transcript: { '*': 'delta' } };
  if (Object.keys(since).length > 0) payload.transcript_since = since;
  return { type: 'subscribe_v2', id: requestId, payload };
}

/**
 * 过滤 `'*'`、非正数与非有限值；可选 `lastSeen` 是适配器已知的逐 agent 最大
 * seq（spec §3.6 的 `min(watermark,lastSeen)`）。
 */
export function clampTranscriptSince(
  watermarks: Readonly<Record<string, number>>,
  lastSeen?: Readonly<Record<string, number>>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [agentId, watermark] of Object.entries(watermarks)) {
    if (agentId === '*' || agentId.length === 0) continue;
    if (!Number.isFinite(watermark) || watermark <= 0) continue;
    const seen = lastSeen?.[agentId];
    const bounded = typeof seen === 'number' && Number.isFinite(seen) ? Math.min(watermark, seen) : watermark;
    const seq = Math.floor(bounded);
    if (seq > 0) out[agentId] = seq;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** transcript 信封：payload 自带同 type 与 agent_id；reset 带 snapshot，ops 带数组。 */
export function isTranscriptFrame(
  msg: Record<string, unknown>,
): msg is (TranscriptResetFrame | TranscriptOpsFrame) & Record<string, unknown> {
  const type = msg.type;
  if (type !== 'transcript.reset' && type !== 'transcript.ops') return false;
  const payload = msg.payload;
  if (!isRecord(payload) || payload.type !== type) return false;
  if (typeof payload.agent_id !== 'string' || payload.agent_id.length === 0) return false;
  return type === 'transcript.reset' ? isRecord(payload.snapshot) : Array.isArray(payload.ops);
}

/** interaction 是扁平帧（无 seq / 无 payload），必须与 transcript 信封分开判定。 */
export function isInteractionFrame(
  msg: Record<string, unknown>,
): msg is KapInteractionFrame & Record<string, unknown> {
  if (msg.type !== 'interaction') return false;
  if (typeof msg.interaction_id !== 'string' || msg.interaction_id.length === 0) return false;
  if (msg.status !== 'pending' && msg.status !== 'ended') return false;
  if (msg.kind !== 'approval' && msg.kind !== 'question') return false;
  return msg.status === 'ended' || isRecord(msg.request);
}

// ------------------------------------------------------------ v2 订阅 ack 决策

/** subscribe_v2 ack 的动作（adapter 只 apply，不再自行判定）。 */
export type KapV2AckAction = 'accepted' | 'retry-subscribe' | 'reject' | 'none';

export interface KapV2AckInput {
  /** subscribe_v2 ack 的 payload 原文（accepted/not_found/resync_required）。 */
  payload: Record<string, unknown>;
  sessionId: string;
  subscribeRetries: number;
  now: number;
  lastResyncAt: number;
  /** ack 顶层 code（0 = 成功；非 0 = 显式拒绝，直接 reject 不再重试）。 */
  code?: number;
}

export interface KapV2AckDecision {
  action: KapV2AckAction;
  /** ack 把本会话列入 not_found：走冷会话探测/补订阅。 */
  recoverCold: boolean;
  /** 需要归零并重订（30s 内最多一次）。 */
  resync: boolean;
}

/** accepted 优先；not_found 非空时交给冷会话恢复；其余重试一次后显式失败。 */
export function decideV2Ack(input: KapV2AckInput): KapV2AckDecision {
  const { sessionId, subscribeRetries } = input;
  const accepted = Array.isArray(input.payload.accepted) ? input.payload.accepted.map(String) : [];
  const notFound = Array.isArray(input.payload.not_found) ? input.payload.not_found.map(String) : [];
  const recoverCold = notFound.includes(sessionId);
  const resyncRequired = input.payload.resync_required;
  const resync =
    (Array.isArray(resyncRequired) ? resyncRequired.length > 0 : resyncRequired === true) &&
    input.now - input.lastResyncAt >= 30_000;
  if (accepted.includes(sessionId)) return { action: 'accepted', recoverCold, resync };
  if (notFound.length === 0) {
    if (input.code !== undefined && input.code !== 0) {
      return { action: 'reject', recoverCold, resync };
    }
    return { action: subscribeRetries < 1 ? 'retry-subscribe' : 'reject', recoverCold, resync };
  }
  return { action: 'none', recoverCold, resync };
}

// ------------------------------------------------------------ 握手/代次纯判定

/** `server_hello` 帧 → KapHello（protocol_version 恒为 2；buffer 只作旧 server 诊断）。 */
export function parseServerHello(msg: Record<string, unknown>): KapHello {
  const payload = isRecord(msg.payload) ? msg.payload : {};
  const max = payload.max_event_buffer_size;
  return {
    protocolVersion: Number(payload.protocol_version ?? msg.protocol_version ?? 2),
    ...(typeof max === 'number' && Number.isFinite(max) ? { maxEventBufferSize: max } : {}),
  };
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
