/**
 * KAP wire 选路纯函数叶子：版本解析、两轴选路、hello/帧自证、订阅编码、
 * transcript watermark 夹取。零 electron / 零 IO / 零全局状态。
 *
 * 协议事实（探针实测，勿按直觉改）：
 * - `server_hello.protocol_version` 在 2.3.3 / 2.4.1 / 2.5 上恒为 2，不能用于版本判定。
 * - `max_event_buffer_size` 只回答「legacy subscribe 是否可用」，不回答版本。
 * - 版本只比 major.minor：完整 semver 会把 `2.5.0-canary` 排在 `2.5.0` 前而误判。
 * - `transcript_since` 的值是逐 agent journal seq（键是 agentId）；出站禁止 `'*'`。
 */

import type { TranscriptOpsFrame, TranscriptResetFrame } from './kapTranscriptTypes';
import type { KapInteractionFrame } from './kapInteractionWire';

export type KapTransport = 'unknown' | 'legacy' | 'v2';
export type KapEventsWire = 'legacy' | 'transcript';
export type KapInteractionWire = 'legacy' | 'interaction';
export type KapWireSource = 'meta' | 'hello' | 'frame' | 'probe' | 'bootstrap' | 'fallback';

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
  /** 存在 = legacy subscribe 可用（不代表版本）。 */
  maxEventBufferSize?: number;
  heartbeatMs?: number;
}

export interface KapWireProfile {
  /** 'unknown' 是显式未决态，不是第三种可订阅传输。 */
  transport: KapTransport;
  events?: KapEventsWire;
  interaction?: KapInteractionWire;
  source: KapWireSource;
  serverVersion?: string;
  serverId?: string;
  majorMinor?: { major: number; minor: number };
  gen: number;
  degraded?: '2.4.0-legacy' | '2.4.1-v2-rejected' | 'meta-unknown-legacy' | 'transport-unknown';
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

export interface KapLegacySubscribeFrame {
  type: 'subscribe';
  id: string;
  payload: { session_ids: string[]; cursors?: Record<string, { seq: number; epoch?: string }> };
}

export interface KapVersionParts {
  major: number;
  minor: number;
  patch: number;
  prerelease: boolean;
}

interface KapWireFacts {
  meta?: KapServerMeta;
  hello?: KapHello;
  gen: number;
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

function helloSupportsLegacy(hello: KapHello | undefined): boolean {
  return typeof hello?.maxEventBufferSize === 'number';
}

function isAtLeast24(parts: KapVersionParts): boolean {
  return parts.major > 2 || (parts.major === 2 && parts.minor >= 4);
}

function isExact240(parts: KapVersionParts): boolean {
  return parts.major === 2 && parts.minor === 4 && parts.patch === 0;
}

/**
 * 两轴选路：版本只来自 meta；hello 只决定 hello 到达后 transport 是否可定。
 * `legacyFallbackGen` 是同代次一次性回退标记：只有 2.4.x 允许强制回 legacy；
 * 2.5+ ack 失败只能重试 subscribe_v2。
 */
export function selectKapWire(input: {
  meta?: KapServerMeta;
  hello?: KapHello;
  gen: number;
  legacyFallbackGen?: number;
}): KapWireProfile {
  return applyLegacyFallback(selectFromFacts(input), input);
}

function selectFromFacts(input: KapWireFacts): KapWireProfile {
  const { meta, hello, gen } = input;
  const parsed = meta && meta.failure === undefined ? parseVersionParts(meta.serverVersion) : undefined;
  if (meta && parsed) {
    const shared = {
      serverVersion: meta.serverVersion,
      serverId: meta.serverId,
      majorMinor: { major: parsed.major, minor: parsed.minor },
      gen,
    };
    if (!isAtLeast24(parsed)) {
      return { ...shared, transport: 'legacy', events: 'legacy', interaction: 'legacy', source: 'meta' };
    }
    if (isExact240(parsed)) {
      // 2.4.0 无 live 证据：不订阅 legacy。hello 无 buffer 时只剩 v2；
      // 有 buffer 时保持 unknown 作为 probe gate，由 v2 ack 成功/失败定案。
      return {
        ...shared,
        transport: hello && !helloSupportsLegacy(hello) ? 'v2' : 'unknown',
        events: 'transcript',
        interaction: 'interaction',
        source: 'meta',
        degraded: '2.4.0-legacy',
      };
    }
    return {
      ...shared,
      transport: hello ? 'v2' : 'unknown',
      events: 'transcript',
      interaction: 'interaction',
      source: 'meta',
    };
  }

  if (!hello) return { transport: 'unknown', source: 'meta', gen };
  if (helloSupportsLegacy(hello)) {
    // 有界兼容引导：legacy 可用但不宣称版本，interaction 轴保持未定。
    return {
      transport: 'legacy',
      events: 'legacy',
      source: 'bootstrap',
      degraded: 'meta-unknown-legacy',
      gen,
    };
  }
  return { transport: 'v2', events: 'transcript', source: 'hello', gen };
}

function applyLegacyFallback(
  profile: KapWireProfile,
  input: KapWireFacts & { legacyFallbackGen?: number },
): KapWireProfile {
  const sameGeneration = input.legacyFallbackGen !== undefined && input.legacyFallbackGen === input.gen;
  const on24Line = profile.majorMinor?.major === 2 && profile.majorMinor.minor === 4;
  if (!sameGeneration || !on24Line || profile.events === 'legacy') return profile;
  if (!helloSupportsLegacy(input.hello)) {
    // 无 legacy buffer 时不允许回退：显式未决错误态，由适配器转用户可见错误。
    return { ...profile, transport: 'unknown', events: undefined, source: 'fallback', degraded: 'transport-unknown' };
  }
  return {
    ...profile,
    transport: 'legacy',
    events: 'legacy',
    source: 'fallback',
    degraded: profile.degraded === '2.4.0-legacy' ? '2.4.0-legacy' : '2.4.1-v2-rejected',
  };
}

/**
 * 入站帧自证：只升不降。纯函数不写审计；调用方可比较前后 interaction/events
 * 变化来补 `wire-mismatch` 审计。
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
      return { ...profile, transport: 'v2', events: 'transcript', source: 'frame', degraded: undefined };
    case 'event.approval.requested':
    case 'event.question.requested':
      // 已见扁平 interaction 帧后，旧事件不得把 interaction 轴降回 legacy。
      if (profile.interaction !== undefined) return profile;
      return { ...profile, interaction: 'legacy', source: 'frame' };
    default:
      // 带 seq 的 legacy agent 事件不构成降级证据（seq 判定在适配器路由层）。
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
 * seq（spec §3.6 的 `min(watermark,lastSeen)`）。wire 签名只带 watermarks，
 * 调用方应传入 lastSeen，或在 ingress.watermarks() 里先夹取。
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

/** 与 KimiKapAdapter 现有 legacy subscribe payload 逐字节等形。 */
export function buildLegacySubscribe(
  sessionId: string,
  cursor: { seq: number; epoch?: string } | undefined,
  requestId: string,
): KapLegacySubscribeFrame {
  const payload: KapLegacySubscribeFrame['payload'] = { session_ids: [sessionId] };
  if (cursor) {
    payload.cursors = {
      [sessionId]: cursor.epoch === undefined ? { seq: cursor.seq } : { seq: cursor.seq, epoch: cursor.epoch },
    };
  }
  return { type: 'subscribe', id: requestId, payload };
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
export type KapV2AckAction = 'accepted' | 'legacy-fallback' | 'retry-subscribe' | 'reject' | 'none';

export interface KapV2AckInput {
  /** subscribe_v2 ack 的 payload 原文（accepted/not_found/resync_required）。 */
  payload: Record<string, unknown>;
  sessionId: string;
  majorMinor?: { major: number; minor: number };
  hasHelloBuffer: boolean;
  legacyFallbackGen?: number;
  gen: number;
  subscribeRetries: number;
  now: number;
  lastResyncAt: number;
}

export interface KapV2AckDecision {
  action: KapV2AckAction;
  /** ack 把本会话列入 not_found：走冷会话探测/补订阅。 */
  recoverCold: boolean;
  /** 需要归零并重订（30s 内最多一次）。 */
  resync: boolean;
}

/**
 * 2.4.x 被拒 → 同代次一次可见 legacy 兼容；2.5+/未知 → 重试一次后显式失败。
 * accepted 优先；not_found 非空时不做任何兼容判定（交给冷会话恢复）。
 */
export function decideV2Ack(input: KapV2AckInput): KapV2AckDecision {
  const { sessionId, majorMinor, hasHelloBuffer, legacyFallbackGen, gen, subscribeRetries } = input;
  const accepted = Array.isArray(input.payload.accepted) ? input.payload.accepted.map(String) : [];
  const notFound = Array.isArray(input.payload.not_found) ? input.payload.not_found.map(String) : [];
  const recoverCold = notFound.includes(sessionId);
  const resyncRequired = input.payload.resync_required;
  const resync =
    (Array.isArray(resyncRequired) ? resyncRequired.length > 0 : resyncRequired != null) &&
    input.now - input.lastResyncAt >= 30_000;
  if (accepted.includes(sessionId)) return { action: 'accepted', recoverCold, resync };
  if (
    notFound.length === 0 &&
    majorMinor?.major === 2 &&
    majorMinor.minor === 4 &&
    hasHelloBuffer &&
    legacyFallbackGen !== gen
  ) {
    return { action: 'legacy-fallback', recoverCold, resync };
  }
  if (notFound.length === 0) {
    return { action: subscribeRetries < 1 ? 'retry-subscribe' : 'reject', recoverCold, resync };
  }
  return { action: 'none', recoverCold, resync };
}

// ------------------------------------------------------------ 握手/代次纯判定

/** `server_hello` 帧 → KapHello（protocol_version 恒为 2；max_event_buffer_size
 *  只回答 legacy 是否可用，不参与版本判定）。 */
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

// ------------------------------------------------------------ legacy 订阅 ack 决策

export interface KapLegacyAckInput {
  payload: Record<string, unknown>;
  sessionId: string;
  lastSeq: number;
  epoch?: string;
}

export interface KapLegacyAckDecision {
  /** 首次附着 adopt 服务端游标（仅当 ack 带回该会话游标）。 */
  seedSeq?: number;
  seedEpoch?: string;
  /** 归零广播后台账本（首次附着 / 换代续订）。 */
  resetLedger: boolean;
  resetRetries: boolean;
  recoverCold: boolean;
}

/** legacy subscribe ack：游标 adopt、换代判据与冷会话恢复判定。 */
export function decideLegacyAck(input: KapLegacyAckInput): KapLegacyAckDecision {
  // 与旧实现同口径：cursors 按字典读取（畸形载荷下也不改变既有判定）。
  const cursors = (input.payload.cursors ?? {}) as Record<string, unknown>;
  const cur = cursors[input.sessionId] as Record<string, unknown> | undefined;
  let resetLedger = false;
  let seedSeq: number | undefined;
  let seedEpoch: string | undefined;
  if (cur && input.lastSeq === 0) {
    if (cur.seq != null) seedSeq = Number(cur.seq);
    if (cur.epoch != null) seedEpoch = String(cur.epoch);
    resetLedger = true;
  } else if (input.lastSeq > 0) {
    // 回执缺游标/缺 epoch（老服务端说不清代际）时保守归零 —— 只向少计容错。
    const ackEpoch = cur?.epoch != null ? String(cur.epoch) : undefined;
    if (ackEpoch === undefined || ackEpoch !== input.epoch) resetLedger = true;
  }
  const accepted = Array.isArray(input.payload.accepted) ? input.payload.accepted.map(String) : [];
  const notFound = Array.isArray(input.payload.not_found) ? input.payload.not_found.map(String) : [];
  return {
    seedSeq,
    seedEpoch,
    resetLedger,
    resetRetries: accepted.includes(input.sessionId),
    recoverCold: notFound.includes(input.sessionId),
  };
}
