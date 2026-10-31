/** KAP 叶子公共件 — 纯工具/注入类型，零 electron。asRecord 是 adapter、KapServerHost、kapApprovalDisplay 三处同款实现的唯一真源。 */

import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';

import type { GoalInfo, PermissionMode } from '@shared/types';

import { L } from '../../i18n';
import {
  buildLegacySubscribe,
  buildSubscribeV2,
  decideV2Ack,
  type KapWireProfile,
} from './kapWireProtocol';
import type {
  TranscriptAttachment,
  TranscriptInteraction,
  TranscriptMeta,
  TranscriptOp,
  TranscriptPrompt,
  TranscriptSnapshot,
  TranscriptTask,
  TranscriptTodo,
} from './kapTranscriptTypes';

/** compat-audit 的结构化摘要白名单 — 只允许标量计数/标识，禁止原始帧。 */
export interface KapAuditSummary {
  id?: string; agentId?: string; kind?: string; phase?: string; code?: string;
  count?: number; bytes?: number; expected?: number; got?: number;
}

/** 叶子模块的日志注入面（由 adapter 用 engine.kimi scope 绑定）。 */
export interface KapLeafLogger {
  debug(msg: string, data?: KapAuditSummary): void;
  info(msg: string, data?: KapAuditSummary): void;
  warn(msg: string, data?: KapAuditSummary): void;
}

/** 非数组对象 → 可安全按键读取的字典；与 KimiKapAdapter/KapServerHost 逐字节同口径。 */
export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 工具输出全文（v2 数据层不截断）；null/undefined 返回 undefined，空串原样返回。 */
export function stringifyOutputFull(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/** 附件扩展名 → MIME；图片白名单由 kapAttachments 先判。 */
const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.html': 'text/html',
  '.xml': 'application/xml',
};

/** 上传 MIME 猜测 — 未知扩展名回落 application/octet-stream（与旧 guessMime 尾部一致）。 */
export function mimeOf(path: string): string {
  return MIME_BY_EXT[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

export type KapNoticeSource = 'provider' | 'engine' | 'client';

/** 协议错误码整码表（契约 496）：只收录已核实码；禁止前缀/子串推导；未登记码回落 engine/非瞬时/非配额，调用侧按本表记 unknown-error-code。 */
export const KAP_ERROR_META: Readonly<Record<string, { source: KapNoticeSource; transient?: boolean; quota?: boolean }>> = {
  'model.not_configured': { source: 'engine' },
  'provider.rate_limit': { source: 'provider', transient: true },
  'provider.timeout': { source: 'provider', transient: true },
  'provider.overloaded': { source: 'provider', transient: true },
};

/** notice/error 归一：显式字段优先，其次整码表，最后安全默认（绝不猜）。 */
export function mapKapNotice(event: {
  code?: string;
  source?: string;
  retryable?: boolean;
  quotaExhausted?: boolean;
}): { source: KapNoticeSource; transient: boolean; quotaExhausted: boolean } {
  const meta = event.code ? KAP_ERROR_META[event.code] : undefined;
  const source =
    event.source === 'provider' || event.source === 'engine' || event.source === 'client'
      ? event.source
      : (meta?.source ?? 'engine');
  return {
    source,
    transient: event.retryable === true || (event.retryable === undefined && meta?.transient === true),
    quotaExhausted: event.quotaExhausted === undefined ? meta?.quota === true : event.quotaExhausted === true,
  };
}

// ---------------------------------------------------------------- REST 信封错误

/** KAP 会话锁错误码（kap-server transport/errors.ts）。 */
export const KAP_SESSION_OCCUPIED = 40931;
export const KAP_SESSION_STALE = 40932;

/** 40931 的 `details.holder`（sessionLock.ts）。token 只用于内部识别，
 *  **绝不进 UI 文案**。 */
export interface KapLockHolder {
  version?: number;
  token?: string;
  pid?: number;
  hostname?: string;
  startedAt?: number;
  clientIdentity?: string;
  clientDisplayName?: string;
}

/** KAP REST 信封错误。消息保持既有的 `KAP <method> <path> → … (code …)` 形状，
 *  调用方按 `occupied`/`stale` 分支；`details` 只对 40931/40932 透出
 *  （kap-server 的 PUBLIC_DETAIL_CODES），其它错误码不暴露内部细节。 */
export class KapApiError extends Error {
  override readonly name = 'KapApiError';

  constructor(
    readonly code: number,
    readonly msg: string,
    readonly method: string,
    readonly path: string,
    readonly httpStatus: number,
    readonly requestId?: string,
    readonly details?: unknown,
  ) {
    super(`KAP ${method} ${path} → ${msg} (code ${code})`);
  }

  get occupied(): boolean {
    return this.code === KAP_SESSION_OCCUPIED;
  }

  get stale(): boolean {
    return this.code === KAP_SESSION_STALE;
  }

  get sessionId(): string | undefined {
    const rec = asRecord(this.details);
    return typeof rec?.sessionId === 'string' ? rec.sessionId : undefined;
  }

  get holder(): KapLockHolder | undefined {
    const h = asRecord(asRecord(this.details)?.holder);
    if (!h) return undefined;
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    return {
      ...(num(h.version) !== undefined ? { version: num(h.version) } : {}),
      ...(typeof h.token === 'string' ? { token: h.token } : {}),
      ...(num(h.pid) !== undefined ? { pid: num(h.pid) } : {}),
      ...(typeof h.hostname === 'string' ? { hostname: h.hostname } : {}),
      ...(num(h.startedAt) !== undefined ? { startedAt: num(h.startedAt) } : {}),
      ...(typeof h.clientIdentity === 'string' ? { clientIdentity: h.clientIdentity } : {}),
      ...(typeof h.clientDisplayName === 'string' ? { clientDisplayName: h.clientDisplayName } : {}),
    };
  }

  /** 人类可读的持有者标签（上游展示名 / pid / hostname / startedAt）；
   *  永远不包含 token。 */
  holderLabel(): string | undefined {
    const h = this.holder;
    if (!h) return undefined;
    const parts: string[] = [];
    if (h.clientDisplayName) parts.push(h.clientDisplayName);
    if (h.pid !== undefined) parts.push(`pid ${h.pid}`);
    if (h.hostname) parts.push(`@ ${h.hostname}`);
    if (!h.clientDisplayName && h.clientIdentity) parts.push(`(${h.clientIdentity})`);
    if (h.startedAt !== undefined) {
      const at = new Date(h.startedAt);
      if (!Number.isNaN(at.getTime())) parts.push(`since ${at.toISOString()}`);
    }
    return parts.length > 0 ? parts.join(' ') : undefined;
  }
}

export function isKapApiError(e: unknown): e is KapApiError {
  return e instanceof KapApiError;
}

/** 信封 → KapApiError；`details` 仅 40931/40932 透出（PUBLIC_DETAIL_CODES）。 */
export function kapErrorFromEnvelope(
  env: { code?: number; msg?: string; request_id?: string; details?: unknown },
  method: string,
  path: string,
  httpStatus: number,
): KapApiError {
  const code = Number(env.code ?? httpStatus);
  const details =
    code === KAP_SESSION_OCCUPIED || code === KAP_SESSION_STALE ? env.details : undefined;
  return new KapApiError(code, env.msg ?? 'error', method, path, httpStatus, env.request_id, details);
}

// ---------------------------------------------------------------- 权限/停止/错误映射

/** cyberslots PermissionMode → KAP permission_mode（plan 是独立开关，不在此折叠）。 */
export function mapModeToKap(mode: PermissionMode): 'manual' | 'auto' | 'yolo' {
  return mode === 'auto' ? 'auto' : mode === 'yolo' ? 'yolo' : 'manual';
}

/** KAP permission_mode → cyberslots PermissionMode（plan 轴独立回传，不在此折叠）。 */
export function mapKapPerm(permission: string): PermissionMode {
  if (permission === 'auto') return 'auto';
  if (permission === 'yolo') return 'yolo';
  return 'default';
}

export function mapStopReason(reason: string): string {
  if (reason === 'completed') return 'end_turn';
  if (reason === 'aborted') return 'cancelled';
  if (reason === 'failed') return 'error';
  return reason || 'end_turn';
}

export function classifyError(err: unknown): 'client' | 'engine' | 'provider' {
  const msg = errorMessage(err).toLowerCase();
  if (msg.includes('auth') || msg.includes('401')) return 'provider';
  if (msg.includes('timeout') || msg.includes('fetch failed') || msg.includes('econnrefused')) return 'client';
  return 'engine';
}

// ---------------------------------------------------------------- 全局刷新 / goal 投影

/** 同一去抖窗口内的多帧不能简单取最后一帧：config.changed 的 changedFields
 *  是并集语义；model_catalog.changed 的 retired_default 只在部分帧出现，也必须
 *  跨帧保留。纯合并，无 IO。 */
export function mergeGlobalPayload(
  type: string,
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> {
  if (type === 'event.config.changed') {
    const prevFields = Array.isArray(prev.changedFields) ? prev.changedFields.map(String) : [];
    const nextFields = Array.isArray(next.changedFields) ? next.changedFields.map(String) : [];
    return {
      ...prev,
      ...next,
      changedFields: [...new Set([...prevFields, ...nextFields])],
    };
  }
  if (type === 'event.model_catalog.changed') {
    return {
      ...prev,
      ...next,
      ...(prev.retired_default !== undefined && next.retired_default === undefined
        ? { retired_default: prev.retired_default }
        : {}),
    };
  }
  return next;
}

/** goal 快照 → GoalInfo（缺失字段按既有口径兜底；不产生任何副作用）。 */
export function mapGoalInfo(raw: Record<string, unknown>): GoalInfo {
  const budget = asRecord(raw.budget) ?? {};
  return {
    objective: String(raw.objective ?? ''),
    status: String(raw.status ?? 'active') as GoalInfo['status'],
    tokensUsed: Number(raw.tokensUsed ?? 0),
    timeUsedSeconds: Math.round(Number(raw.wallClockMs ?? 0) / 1000),
    tokenBudget: budget.tokenBudget == null ? undefined : Number(budget.tokenBudget),
  };
}

// ---------------------------------------------------------------- 权限/计划模式回声

export interface KapModeSyncInput {
  reported: { perm?: PermissionMode; plan?: boolean };
  desiredPlan: boolean;
  planActiveAck: boolean;
  plan: boolean;
  desiredMode: PermissionMode;
  mode: PermissionMode;
}

export interface KapModeSyncDecision {
  plan: boolean;
  planActiveAck: boolean;
  desiredPlan: boolean;
  mode: PermissionMode;
  changed: boolean;
  /** 需要重写回引擎（客户端强制档与回声不一致）。 */
  reassert: boolean;
}

/**
 * 引擎回声 → 本地权限/plan 状态。plan 仅在开启未确认时重断言；planActiveAck
 * 只认引擎 true 回声，其后的退出是权威事实。纯函数，副作用由 adapter apply。
 */
export function decideModeSync(input: KapModeSyncInput): KapModeSyncDecision {
  const { reported } = input;
  let plan = input.plan;
  let planActiveAck = input.planActiveAck;
  let desiredPlan = input.desiredPlan;
  let mode = input.mode;
  let changed = false;
  let reassert = false;
  if (reported.plan !== undefined) {
    if (reported.plan) planActiveAck = true;
    if (desiredPlan && !reported.plan && !planActiveAck) {
      if (!plan) {
        plan = true;
        changed = true;
      }
      reassert = true;
    } else if (reported.plan !== plan) {
      plan = reported.plan;
      if (!reported.plan) {
        desiredPlan = false;
        planActiveAck = false;
      }
      changed = true;
    }
  }
  if (reported.perm !== undefined) {
    if (input.desiredMode !== 'default' && reported.perm !== input.desiredMode) {
      if (mode !== input.desiredMode) {
        mode = input.desiredMode;
        changed = true;
      }
      reassert = true;
    } else if (reported.perm !== mode) {
      mode = reported.perm;
      changed = true;
    }
  }
  return { plan, planActiveAck, desiredPlan, mode, changed, reassert };
}

// ---------------------------------------------------------------- 会话锁错误文案

/** KAP 40931/40932 → 用户可见错误摘要；非锁错误返回 undefined（调用方走 classifyError）。 */
export function describeSessionLockError(
  err: unknown,
): { code: 'session-occupied' | 'session-stale'; message: string } | undefined {
  if (!isKapApiError(err) || !(err.occupied || err.stale)) return undefined;
  if (err.occupied) {
    const holder = err.holderLabel();
    return {
      code: 'session-occupied',
      message: L(
        `会话正被另一个 Kimi Code 进程占用${holder ? `（${holder}）` : ''}，请等对方空闲后重试；确认对方已退出可接管会话。`,
        `This session is in use by another Kimi Code process${holder ? ` (${holder})` : ''}. Retry after it goes idle, or take over if that process has exited.`,
      ),
    };
  }
  return {
    code: 'session-stale',
    message: L(
      '会话已被其他客户端更新，请重载后重试。',
      'This session was updated by another client — reload and retry.',
    ),
  };
}

// ---------------------------------------------------------------- 定时器叶子

/** 全局事件尾部去抖（1s，按类型合并 payload）；归档/删除不走这里。 */
export class KapRefreshDebouncer {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly payloads = new Map<string, Record<string, unknown>>();

  constructor(
    private readonly opts: {
      debounceMs: number;
      merge: (
        type: string,
        prev: Record<string, unknown>,
        next: Record<string, unknown>,
      ) => Record<string, unknown>;
      onError: (type: string, err: unknown) => void;
      isDisposed: () => boolean;
    },
  ) {}

  schedule(
    type: string,
    payload: Record<string, unknown>,
    run: (payload: Record<string, unknown>) => Promise<void>,
  ): void {
    if (this.opts.isDisposed()) return;
    const merged = this.opts.merge(type, this.payloads.get(type) ?? {}, payload);
    this.payloads.set(type, merged);
    const prev = this.timers.get(type);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.timers.delete(type);
      const latest = this.payloads.get(type) ?? {};
      this.payloads.delete(type);
      void run(latest).catch((err) => this.opts.onError(type, err));
    }, this.opts.debounceMs);
    timer.unref?.();
    this.timers.set(type, timer);
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.payloads.clear();
  }
}

/** active goal 快照轮询：active 期间保证在跑，非 active 停止（幂等）。 */
export class KapGoalPoller {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly opts: {
      intervalMs: number;
      isDisposed: () => boolean;
      onStart: () => void;
      fetch: () => Promise<void>;
    },
  ) {}

  sync(status: string): void {
    if (this.opts.isDisposed() || status !== 'active') {
      this.stop();
      return;
    }
    if (this.timer) return;
    this.opts.onStart();
    this.timer = setInterval(() => void this.opts.fetch(), this.opts.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

// ------------------------------------------------------- v2 订阅协调（B3/M7）

export interface KapSubscriptionSocket {
  readyState: number;
  send(data: string): void;
  close(): void;
}

/** 订阅协调器宿主：只暴露状态读写与既有事件出口，决策全部留在本叶子。 */
export interface KapSubscriptionHost {
  wire(): KapWireProfile | undefined;
  gen(): number;
  legacyFallbackGen(): number | undefined;
  markLegacyFallback(): void;
  hasHelloBuffer(): boolean;
  sessionId(): string;
  watermarks(): Record<string, number>;
  cursor(): { seq: number; epoch?: string };
  accepted(): void;
  recoverCold(): void;
  resync(): void;
  engineError(message: string): void;
  audit(kind: string, summary: KapAuditSummary): void;
  notice(text: string): void;
}

const SUBSCRIBE_ACK_TIMEOUT_MS = 2_000;
const TRANSCRIPT_PROBE_TIMEOUT_MS = 2_000;

/**
 * subscribe_v2 的 2s ack 看护与 2.4.0 首个 prompt 的 transcript 探针。
 * - 2.4.x：ack 超时或显式拒绝 → 同代次一次性 legacy 降级（可见 notice）；
 * - 2.5+/未知：重试一次 subscribe_v2，仍失败 → 显式 error（绝不静默）；
 * - 2.4.0 ack 成功但首个 prompt 后 2s 无 reset/ops → 同代次一次性 legacy 降级。
 */
export class KapSubscriptionCoordinator {
  private ackTimer: NodeJS.Timeout | undefined;
  private probeTimer: NodeJS.Timeout | undefined;
  private ackRetries = 0;
  private lastResyncAt = 0;
  private awaitTranscript = false;
  private promptProbed = false;
  private socket: KapSubscriptionSocket | undefined;

  constructor(private readonly host: KapSubscriptionHost) {}

  send(socket: KapSubscriptionSocket): void {
    this.socket = socket;
    const wire = this.host.wire();
    if (wire?.events === 'transcript') {
      this.sendV2();
      return;
    }
    if (wire?.transport !== 'legacy') {
      this.host.audit('transport-unknown', { id: this.host.sessionId() });
      this.host.notice(
        L('Kimi 引擎版本未知，未能建立事件订阅', 'Kimi engine version is unknown — event subscription not established'),
      );
      return;
    }
    const cursor = this.host.cursor();
    socket.send(
      JSON.stringify(
        buildLegacySubscribe(
          this.host.sessionId(),
          cursor.seq > 0 ? cursor : undefined,
          randomUUID(),
        ),
      ),
    );
  }

  onAck(payload: Record<string, unknown>, id: string): void {
    this.clearAck();
    const now = Date.now();
    const wire = this.host.wire();
    const decision = decideV2Ack({
      payload,
      sessionId: this.host.sessionId(),
      majorMinor: wire?.majorMinor,
      hasHelloBuffer: this.host.hasHelloBuffer(),
      legacyFallbackGen: this.host.legacyFallbackGen(),
      gen: this.host.gen(),
      subscribeRetries: this.ackRetries,
      now,
      lastResyncAt: this.lastResyncAt,
    });
    switch (decision.action) {
      case 'accepted':
        this.ackRetries = 0;
        this.host.accepted();
        this.awaitTranscript = wire?.degraded === '2.4.0-legacy';
        break;
      case 'legacy-fallback':
        this.fallback(id, 'v2 ack rejected');
        return;
      case 'retry-subscribe':
        this.ackRetries += 1;
        this.sendV2();
        break;
      case 'reject':
        this.host.audit('v2-ack-rejected', { id });
        this.host.engineError(
          L('Kimi transcript 订阅被拒绝，未能接收事件', 'Kimi transcript subscription was rejected — no events received'),
        );
        break;
      default:
        break;
    }
    if (decision.recoverCold) this.host.recoverCold();
    if (decision.resync) {
      this.lastResyncAt = now;
      this.host.audit('v2-resync-required', { id });
      this.host.resync();
    }
  }

  /** 任何 transcript.reset/ops 都是「v2 确实在推送」的证据。 */
  onTranscript(): void {
    this.awaitTranscript = false;
    this.clearProbe();
  }

  /** 首个 prompt 已提交：2.4.0 需要 2s 内看到 transcript，否则降级 legacy。 */
  onPrompt(): void {
    if (!this.awaitTranscript || this.promptProbed) return;
    this.promptProbed = true;
    this.clearProbe();
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined;
      if (!this.awaitTranscript) return;
      this.fallback(this.host.sessionId(), '2.4.0 transcript probe timeout');
    }, TRANSCRIPT_PROBE_TIMEOUT_MS);
    this.probeTimer.unref?.();
  }

  /** 新连接/关闭：清计时器与一次性探针状态（重连后重新判定）。 */
  reset(): void {
    this.clearAck();
    this.clearProbe();
    this.ackRetries = 0;
    this.awaitTranscript = false;
    this.promptProbed = false;
  }

  dispose(): void {
    this.reset();
    this.socket = undefined;
  }

  private sendV2(): void {
    const socket = this.socket;
    if (!socket) return;
    socket.send(
      JSON.stringify(buildSubscribeV2(this.host.sessionId(), this.host.watermarks(), randomUUID())),
    );
    // 同一连接的重复重发（pending 回放）不得刷新首包的 2s 期限，否则 ack 永远等不到。
    if (this.ackTimer === undefined) this.armAck();
  }

  private armAck(): void {
    this.clearAck();
    this.ackTimer = setTimeout(() => {
      this.ackTimer = undefined;
      this.onAckTimeout();
    }, SUBSCRIBE_ACK_TIMEOUT_MS);
    this.ackTimer.unref?.();
  }

  private onAckTimeout(): void {
    const wire = this.host.wire();
    const on24Line = wire?.majorMinor?.major === 2 && wire.majorMinor.minor === 4;
    if (
      on24Line &&
      this.host.hasHelloBuffer() &&
      this.host.legacyFallbackGen() !== this.host.gen()
    ) {
      this.fallback(this.host.sessionId(), 'subscribe_v2 ack timeout');
      return;
    }
    if (this.ackRetries < 1) {
      this.ackRetries += 1;
      this.sendV2();
      return;
    }
    this.host.audit('v2-ack-rejected', { id: this.host.sessionId() });
    this.host.engineError(
      L('Kimi transcript 订阅无响应，未能接收事件', 'Kimi transcript subscription got no acknowledgement — no events received'),
    );
  }

  private fallback(id: string, kind: string): void {
    this.host.markLegacyFallback();
    this.host.audit('v2-ack-rejected', { id, kind });
    this.host.notice(L('transcript 不可用，已降级 legacy 兼容', 'Transcript unavailable — downgraded to legacy compatibility'));
    this.clearAck();
    this.clearProbe();
    try {
      this.socket?.close();
    } catch {
      /* already closed */
    }
  }

  private clearAck(): void {
    if (this.ackTimer !== undefined) {
      clearTimeout(this.ackTimer);
      this.ackTimer = undefined;
    }
  }

  private clearProbe(): void {
    if (this.probeTimer !== undefined) {
      clearTimeout(this.probeTimer);
      this.probeTimer = undefined;
    }
  }
}

// --------------------------------------------------- per-agent transcript catch-up（B4）

export interface KapTranscriptCatchupHost {
  sessionId(): string;
  api(method: string, path: string): Promise<Record<string, unknown>>;
  watermarkFor(agentId: string): number | undefined;
  applyOps(agentId: string, ops: TranscriptOp[], seq: number | undefined): void;
  applySnapshot(agentId: string, snapshot: TranscriptSnapshot): void;
  audit(kind: string, summary: KapAuditSummary): void;
  notice(text: string): void;
}


/**
 * seq gap 的按 agent 恢复：先 `/transcript/ops?since_seq` 精确回放（complete:true），
 * 失败/不完整才对该 agent 用 `/transcript` 快照重建；绝不 resetAll 其它 agent。
 */
export class KapTranscriptCatchup {
  constructor(private readonly host: KapTranscriptCatchupHost) {}

  async run(agentId: string, reason: 'seq-gap' | 'catchup-incomplete'): Promise<void> {
    const sinceSeq = this.host.watermarkFor(agentId) ?? 0;
    const query = `agent_id=${encodeURIComponent(agentId)}`;
    try {
      const data = await this.host.api(
        'GET',
        `/sessions/${this.host.sessionId()}/transcript/ops?${query}&since_seq=${sinceSeq}`,
      );
      const batches = Array.isArray(data.batches) ? (data.batches as Record<string, unknown>[]) : [];
      const latest = typeof data.latest_seq === 'number' ? data.latest_seq : undefined;
      if (data.complete === true) {
        let applied = 0;
        for (const batch of batches) {
          const ops = Array.isArray(batch.ops) ? (batch.ops as TranscriptOp[]) : [];
          const seq = typeof batch.seq === 'number' ? batch.seq : latest;
          this.host.applyOps(agentId, ops, seq);
          applied += ops.length;
        }
        this.host.audit('transcript-catchup', { agentId, kind: reason, count: applied });
        return;
      }
      this.host.audit('transcript-catchup-incomplete', { agentId, kind: reason });
    } catch (err) {
      this.host.audit('transcript-catchup-failed', { agentId, kind: reason, code: errorMessage(err) });
    }
    try {
      const data = await this.host.api(
        'GET',
        `/sessions/${this.host.sessionId()}/transcript?${query}&page_size=100`,
      );
      const snapshot: TranscriptSnapshot = {
        items: Array.isArray(data.items) ? data.items : [],
        tasks: Array.isArray(data.tasks) ? (data.tasks as TranscriptTask[]) : [],
        interactions: Array.isArray(data.interactions)
          ? (data.interactions as TranscriptInteraction[])
          : [],
        attachments: Array.isArray(data.attachments)
          ? (data.attachments as TranscriptAttachment[])
          : [],
        todos: Array.isArray(data.todos) ? (data.todos as TranscriptTodo[]) : [],
        prompts: Array.isArray(data.prompts) ? (data.prompts as TranscriptPrompt[]) : [],
        meta: (asRecord(data.meta) ?? {}) as TranscriptMeta,
      };
      this.host.applySnapshot(agentId, snapshot);
      this.host.audit('transcript-rebuilt', { agentId, kind: reason });
    } catch (err) {
      this.host.audit('transcript-rebuild-failed', { agentId, kind: reason, code: errorMessage(err) });
      this.host.notice(
        L(
          '转录同步失败，已停止自动恢复（重连后重试）',
          'Transcript catch-up failed; automatic recovery stopped until reconnect',
        ),
      );
    }
  }
}
