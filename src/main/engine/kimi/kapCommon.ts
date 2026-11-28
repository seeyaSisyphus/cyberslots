/** KAP 叶子公共件 — 纯工具/注入类型，零 electron。asRecord 是 adapter、KapServerHost、kapApprovalDisplay 三处同款实现的唯一真源。 */

import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';

import type { GoalInfo, PermissionMode } from '@shared/types';
import { optNum } from '@shared/jsonNarrow';
import { shellCommandLabel } from '@shared/shellCommand';
import { truncateOneLine } from '@shared/text';

import { L } from '../../i18n';
import {
  buildSubscribe,
  decideSubscribeResponse,
  KAP_MIN_VERSION,
  type KapWireProfile,
} from './kapWireProtocol';
import type {
  ConversationTurn,
  KapControlResponseFrame,
  TranscriptTask,
} from './kapTranscriptTypes';

/** compat-audit 的结构化摘要白名单 — 只允许标量计数/标识，禁止原始帧。 */
/**
 * 交互本地收口的权威来源（ingress tombstone 与 lifecycle resolve 共用）：
 *   · authoritative-ended —— 服务端 `interaction ended` / 定性终态错误（40404/40902/41001/41002）；
 *   · answered            —— 本端 POST 2xx（唯一「用户真答了」的出口）；
 *   · reconcile-absent    —— 权威 pending 列表缺席；
 *   · local-cancel        —— 会话终态/显式停止/回合末前台清理/换代时本地全收。
 */
export type KapInteractionTerminalSource =
  | 'authoritative-ended'
  | 'answered'
  | 'reconcile-absent'
  | 'local-cancel';

export interface KapAuditSummary {
  /** 冲突归属会话（仅 tombstone 冲突审计携带；用于运行时按会话路由不变量）。 */
  sessionId?: string;
  id?: string; agentId?: string; kind?: string; phase?: string; code?: string;
  source?: string;
  count?: number; bytes?: number; expected?: number; got?: number;
}

/** 叶子模块的日志注入面（由 adapter 用 engine.kimi scope 绑定）。 */
export interface KapLeafLogger {
  debug(msg: string, data?: KapAuditSummary): void;
  info(msg: string, data?: KapAuditSummary): void;
  warn(msg: string, data?: KapAuditSummary): void;
}

import { asRecord as kapRecord } from './dialect/wireParse';
export { asRecord } from './dialect/wireParse';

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

/** 协议错误码整码表（契约 496）：只收录已核实码（来自 kimi-code `llm-adapter/protocol/errors.ts` 与 `profile/errors.ts`）；禁止前缀/子串推导；未登记码回落 engine/非瞬时/非配额，调用侧按本表记 unknown-error-code。 */
export const KAP_ERROR_META: Readonly<Record<string, { source: KapNoticeSource; transient?: boolean; quota?: boolean }>> = {
  'model.not_configured': { source: 'engine' },
  'provider.api_error': { source: 'provider' },
  'provider.auth_error': { source: 'provider', transient: false },
  'provider.connection_error': { source: 'provider', transient: true },
  'provider.filtered': { source: 'provider', transient: false },
  'provider.rate_limit': { source: 'provider', transient: true },
  'provider.timeout': { source: 'provider', transient: true },
  'provider.overloaded': { source: 'provider', transient: true },
  'context.overflow': { source: 'provider', transient: true },
};

/** notice 标题与详情拼接口径：两者均非空且不等时以冒号拼接。 */
export function formatKapNoticeMessage(title: string | undefined, detail: string | undefined): string {
  return detail && title && detail !== title ? `${title}: ${detail}` : title || detail || '';
}

/** kimi-code 协议层在月度/周期额度耗尽时仍用 `provider.api_error`，以精确类名区分。 */
export const KAP_QUOTA_EXHAUSTED_ERROR_NAME = 'APIProviderQuotaExhaustedError';

/** notice/error 归一：显式字段优先，其次整码表（及精确协议类名），最后安全默认（绝不猜）。 */
export function mapKapNotice(event: {
  code?: string;
  name?: string;
  source?: string;
  retryable?: boolean;
  quotaExhausted?: boolean;
}): { source: KapNoticeSource; transient: boolean; quotaExhausted: boolean } {
  const meta = event.code ? KAP_ERROR_META[event.code] : undefined;
  const source =
    event.source === 'provider' || event.source === 'engine' || event.source === 'client'
      ? event.source
      : (meta?.source ?? 'engine');
  const quotaExhausted =
    event.quotaExhausted === undefined
      ? (meta?.quota === true || event.name === KAP_QUOTA_EXHAUSTED_ERROR_NAME)
      : event.quotaExhausted === true;
  return {
    source,
    transient: event.retryable === true || (event.retryable === undefined && meta?.transient === true),
    quotaExhausted,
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
    const rec = kapRecord(this.details);
    return typeof rec?.sessionId === 'string' ? rec.sessionId : undefined;
  }

  get holder(): KapLockHolder | undefined {
    const h = kapRecord(kapRecord(this.details)?.holder);
    if (!h) return undefined;
    return {
      ...(optNum(h.version) !== undefined ? { version: optNum(h.version) } : {}),
      ...(typeof h.token === 'string' ? { token: h.token } : {}),
      ...(optNum(h.pid) !== undefined ? { pid: optNum(h.pid) } : {}),
      ...(typeof h.hostname === 'string' ? { hostname: h.hostname } : {}),
      ...(optNum(h.startedAt) !== undefined ? { startedAt: optNum(h.startedAt) } : {}),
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
  const budget = kapRecord(raw.budget) ?? {};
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

// ------------------------------------------------------- v2 订阅协调（B3/M7）

export interface KapSubscriptionSocket {
  readyState: number;
  send(data: string): void;
  close(): void;
}

/** 订阅协调器宿主：只暴露状态读写与既有事件出口，决策全部留在本叶子。 */
export interface KapSubscriptionHost {
  wire(): KapWireProfile | undefined;
  sessionId(): string;
  accepted(): void;
  recoverCold(): void;
  engineError(message: string): void;
  audit(kind: string, summary: KapAuditSummary): void;
  hasObservedTurns?(): boolean;
}

const SUBSCRIBE_ACK_TIMEOUT_MS = 2_000;

/**
 * Conversation v1 WS `subscribe` 协调与 2s `response` 看护（kimi-code 2.7.2 / KAP 1.0 基准）。
 * - 默认订阅 `['main']`，后续发现子代理 `agent_id` 时调用 `subscribeAgent(id)` 增量加订；
 * - response 超时/失败 → 重试一次 subscribe，仍失败 → 显式 error；
 * - 40401（会话不存在）在无 turns 证据时转交 `recoverCold()` 终止会话；
 * - 旧 server（< 2.7.2 或发来 `server_hello` / 40930）直接拒绝。
 */
export class KapSubscriptionCoordinator {
  private ackTimer: NodeJS.Timeout | undefined;
  private ackRetries = 0;
  private socket: KapSubscriptionSocket | undefined;
  /** 本连接待回执的 subscribe request_id → 订阅 agentIds。 */
  private readonly pendingRequests = new Map<string, string[]>();
  /** 主/子 agentId 订阅集合（重连时整批恢复）。 */
  private readonly subscribedAgents = new Set<string>(['main']);
  /** 当前连接代次内已发出订阅的 agentId（避免重复 subscribe）。 */
  private readonly sentOnSocket = new Set<string>();
  private primaryRequestId: string | undefined;

  constructor(private readonly host: KapSubscriptionHost) {}

  send(socket: KapSubscriptionSocket): void {
    this.socket = socket;
    const wire = this.host.wire();
    if (wire?.transport === 'unsupported') {
      this.host.audit('transport-unsupported', { id: this.host.sessionId() });
      this.host.engineError(
        L(
          `Kimi Code 版本过低：本程序以 ${KAP_MIN_VERSION} 为最低版本，请升级 kimi-code 后重试`,
          `Kimi Code is too old: this app requires ${KAP_MIN_VERSION} or newer — upgrade kimi-code and retry`,
        ),
      );
      return;
    }
    this.sentOnSocket.clear();
    this.sendInitialSubscribe();
  }

  /** 动态增量订阅子代理；若当前无可用连接，仅登记待连接时一并订阅。 */
  subscribeAgent(agentId: string): void {
    if (!agentId) return;
    this.subscribedAgents.add(agentId);
    if (this.sentOnSocket.has(agentId)) return;
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return;
    const requestId = randomUUID();
    this.sentOnSocket.add(agentId);
    this.pendingRequests.set(requestId, [agentId]);
    socket.send(JSON.stringify(buildSubscribe(this.host.sessionId(), requestId, [agentId])));
  }

  onResponse(frame: KapControlResponseFrame | Record<string, unknown>): void {
    const requestId = typeof frame.request_id === 'string' ? frame.request_id : '';
    const code = typeof frame.code === 'number' ? frame.code : undefined;
    const msg = typeof frame.msg === 'string' ? frame.msg : undefined;
    if (!requestId || !this.pendingRequests.has(requestId)) return;
    this.pendingRequests.delete(requestId);
    const isPrimary = requestId === this.primaryRequestId;
    if (isPrimary) this.clearAck();

    const decision = decideSubscribeResponse({
      code,
      msg,
      subscribeRetries: isPrimary ? this.ackRetries : 1,
      sessionFoundInTurns: this.host.hasObservedTurns?.() ?? false,
    });
    switch (decision.action) {
      case 'accepted':
        if (isPrimary) {
          this.ackRetries = 0;
          this.host.accepted();
        }
        break;
      case 'retry-subscribe':
        if (isPrimary) {
          this.ackRetries += 1;
          this.sendInitialSubscribe();
        }
        break;
      case 'session-not-found':
        this.host.audit('v1-session-not-found', { id: requestId });
        this.host.recoverCold();
        break;
      case 'unsupported':
        this.host.audit('transport-unsupported', { id: requestId, code: String(code ?? '') });
        this.host.engineError(
          L(
            `Kimi Code 版本过低：本程序以 ${KAP_MIN_VERSION} 为最低版本，请升级 kimi-code 后重试`,
            `Kimi Code is too old: this app requires ${KAP_MIN_VERSION} or newer — upgrade kimi-code and retry`,
          ),
        );
        break;
      case 'reject':
        if (isPrimary) {
          this.host.audit('v1-subscribe-rejected', { id: requestId, code: String(code ?? '') });
          this.host.engineError(
            L(
              `Kimi 会话订阅被拒绝（${decision.reason}），未能接收事件`,
              `Kimi session subscription rejected (${decision.reason}) — no events received`,
            ),
          );
        } else {
          this.host.audit('subagent-subscribe-rejected', { id: requestId, code: String(code ?? '') });
        }
        break;
    }
  }

  /** 新连接/关闭：清计时器与挂起请求（保留 subscribedAgents 以便重连自动恢复）。 */
  reset(): void {
    this.clearAck();
    this.ackRetries = 0;
    this.primaryRequestId = undefined;
    this.pendingRequests.clear();
    this.sentOnSocket.clear();
  }

  dispose(): void {
    this.reset();
    this.subscribedAgents.clear();
    this.subscribedAgents.add('main');
    this.socket = undefined;
  }

  private sendInitialSubscribe(): void {
    const socket = this.socket;
    if (!socket) return;
    const agents = [...this.subscribedAgents];
    const requestId = randomUUID();
    this.primaryRequestId = requestId;
    this.pendingRequests.set(requestId, agents);
    for (const id of agents) this.sentOnSocket.add(id);
    socket.send(JSON.stringify(buildSubscribe(this.host.sessionId(), requestId, agents)));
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
    if (this.ackRetries < 1) {
      this.ackRetries += 1;
      this.sendInitialSubscribe();
      return;
    }
    this.host.audit('v1-subscribe-timeout', { id: this.host.sessionId() });
    this.host.engineError(
      L(
        `Kimi 事件订阅无响应，未能接收事件；请确认 kimi-code ${KAP_MIN_VERSION}+ 正常运行`,
        `Kimi event subscription timed out — make sure kimi-code ${KAP_MIN_VERSION}+ is running`,
      ),
    );
  }

  private clearAck(): void {
    if (this.ackTimer !== undefined) {
      clearTimeout(this.ackTimer);
      this.ackTimer = undefined;
    }
  }
}

// --------------------------------------------------- per-agent turns catch-up（Conversation v1）

export interface KapTranscriptCatchupHost {
  sessionId(): string;
  api(method: string, path: string): Promise<Record<string, unknown>>;
  applyTurnsPage(agentId: string, turns: ConversationTurn[], hasMore: boolean): void;
  audit(kind: string, summary: KapAuditSummary): void;
  notice(text: string): void;
}

/** `turns.failed` / 按 agent 回补：拉取 `/sessions/{id}/agents/{agentId}/turns`。 */
export class KapTranscriptCatchup {
  constructor(private readonly host: KapTranscriptCatchupHost) {}

  async run(agentId: string, reason: 'turns-failed' | 'resync'): Promise<void> {
    const safeAgent = encodeURIComponent(agentId);
    try {
      const data = await this.host.api(
        'GET',
        `/sessions/${this.host.sessionId()}/agents/${safeAgent}/turns?page_size=50`,
      );
      const turns = Array.isArray(data.turns) ? (data.turns as ConversationTurn[]) : [];
      const hasMore = data.has_more === true;
      this.host.applyTurnsPage(agentId, turns, hasMore);
      this.host.audit('turns-rebuilt', { agentId, kind: reason, count: turns.length });
    } catch (err) {
      this.host.audit('turns-rebuild-failed', { agentId, kind: reason, code: errorMessage(err) });
      this.host.notice(
        L(
          '对话同步失败，已停止自动恢复（重连后重试）',
          'Conversation sync failed; automatic recovery stopped until reconnect',
        ),
      );
    }
  }
}

// --------------------------------------------------- 上下文水位归一（context 帧 + step 测量）

export interface KapContextState {
  used: number;
  size: number;
}

export type KapContextUpdateInput =
  | { source: 'context-frame'; frame?: Record<string, unknown> }
  | { source: 'step'; stepUsage?: Record<string, unknown>; calls?: unknown }
  | { source: 'compaction'; rawUsed?: unknown; rawSize?: unknown }
  | { source: 'agent-status'; rawUsed?: unknown; rawSize?: unknown }

function finiteNonNeg(raw: unknown): number | undefined {
  if (raw == null || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function resolveKapContextSize(
  rawSize: unknown,
  lastCtx: KapContextState | undefined,
  catalogEntries: ReadonlyArray<{ model: string; maxContextSize?: number }> | undefined,
  modelId: string | undefined,
): number {
  const reported = finiteNonNeg(rawSize);
  if (reported !== undefined && reported > 0) return reported;
  if (lastCtx && lastCtx.size > 0) return lastCtx.size;
  if (modelId && catalogEntries?.length) {
    const entry = catalogEntries.find((e) => e.model === modelId);
    if (entry?.maxContextSize && entry.maxContextSize > 0) return entry.maxContextSize;
  }
  return 0;
}

/**
 * 归一 Kimi 上下文占用更新（覆盖 WS `context` 帧、`turn.step.completed` 步级测量、
 * `compaction.completed` 压缩后水位与 `agent.status.updated`）。
 */
export function resolveKapContextUpdate(
  input?: KapContextUpdateInput,
  mainAgentId?: string,
  lastCtx?: KapContextState,
  catalogEntries?: ReadonlyArray<{ model: string; maxContextSize?: number }>,
  modelId?: string,
): { nextCtx?: KapContextState; emit?: KapContextState } {
  if (!input) return {};
  switch (input.source) {
    case 'context-frame': {
      const f = input.frame;
      if (!f) return {};
      const rawAgent = f.agent_id ?? f.agentId;
      const agentId = rawAgent == null || String(rawAgent) === '' ? 'main' : String(rawAgent);
      const fromMain = !mainAgentId ? agentId === 'main' : agentId === mainAgentId || agentId === 'main';
      if (!fromMain) return {};
      const used = finiteNonNeg(f.context_tokens ?? f.contextTokens);
      if (used === undefined) return {};
      const size = resolveKapContextSize(f.max_context_tokens ?? f.maxContextTokens, lastCtx, catalogEntries, modelId);
      if (size <= 0) return {};
      if (lastCtx?.used === used && lastCtx?.size === size) return {};
      const next = { used, size };
      // 新建/刚从其它引擎分叉的会话在 subscribe_v2 时会收到 context_tokens:0：
      // 记下窗口上限，但不向外发 used=0（防首轮前冲掉交接种子 branchSeedTokens）。
      const shouldEmit = used > 0 || (lastCtx !== undefined && lastCtx.used > 0);
      return { nextCtx: next, ...(shouldEmit ? { emit: next } : {}) };
    }
    case 'step': {
      const u = input.stepUsage;
      const calls = Number(input.calls ?? 1);
      if (!u || !(calls > 0)) return {};
      const used =
        (finiteNonNeg(u.inputOther) ?? 0) +
        (finiteNonNeg(u.inputCacheRead) ?? 0) +
        (finiteNonNeg(u.inputCacheCreation) ?? 0) +
        (finiteNonNeg(u.output) ?? 0);
      if (used <= 0) return {};
      const size = resolveKapContextSize(undefined, lastCtx, catalogEntries, modelId);
      if (size <= 0) return {};
      if (lastCtx?.used === used && lastCtx?.size === size) return {};
      const next = { used, size };
      return { nextCtx: next, emit: next };
    }
    case 'compaction': {
      const used = finiteNonNeg(input.rawUsed);
      if (used === undefined || used <= 0) return {};
      const size = resolveKapContextSize(input.rawSize, lastCtx, catalogEntries, modelId);
      if (size <= 0) return {};
      if (lastCtx?.used === used && lastCtx?.size === size) return {};
      const next = { used, size };
      return { nextCtx: next, emit: next };
    }
    case 'agent-status': {
      const used = finiteNonNeg(input.rawUsed);
      if (used === undefined) return {};
      const size = resolveKapContextSize(input.rawSize, lastCtx, catalogEntries, modelId);
      if (size <= 0) return {};
      if (lastCtx?.used === used && lastCtx?.size === size) return {};
      const next = { used, size };
      return { nextCtx: next, emit: next };
    }
  }
}

/** dist `toTaskState` 的 kind 枚举逐值对齐：shell→shell、subagent→subagent、其余→other。
 *  漏映射会让后台 Bash 落成 other（rail 显示 job），或让子代理落成 other（不开卡）。 */
function kapTaskKind(raw: unknown): TranscriptTask['kind'] {
  if (raw === 'shell') return 'shell';
  if (raw === 'subagent') return 'subagent';
  return 'other';
}

/**
 * 扁平 `type:'task'` 帧 → `TranscriptTask`（shell / subagent / other 同一映射，
 * 2.5 唯一入口）。三处旧硬编码（kind='subagent'、child_agent_id 必填、detached
 * 缺省 false）正是后台 Bash 不进账本 / 前台任务被误判后台的根因：
 *  - `detached` 是**唯一**权威后台标志（kapTranscriptStore.normalizeTask 同规则：
 *    shell 缺省 false，其余 true），不是「是不是子代理」；
 *  - `parent_tool_call_id` 对 shell 也要带上 —— rail 的 link 与父卡绑定同源；
 *  - 标题：人写 description 优先；shell 缺 description 时回退 `shellCommandLabel`
 *    （**单行**语义，剥壳/剥 cd），绝不让命令原文整段进标题（契约 199 / 04-326 §15）。
 */
export function buildKapTask(
  msg: Record<string, unknown>,
  taskId: string,
  state: TranscriptTask['state'],
  cwd?: string,
): TranscriptTask | undefined {
  const text = (key: string): string | undefined => {
    const value = msg[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  };
  const kind = kapTaskKind(msg.kind);
  const childAgentId = text('child_agent_id');
  // 子代理没有 child_agent_id 就无法寻址子会话（过程流/⤢/成员历史），交调用方审计。
  if (kind === 'subagent' && childAgentId === undefined) return undefined;
  const command = text('command');
  const parentToolCallId = text('parent_tool_call_id');
  // `shellCommandLabel` 的「单行」保证只覆盖**被壳包装**的命令；未包装的多行命令
  // 原样返回（内含换行）。标题口径要求不得含换行（契约 199），故这里再钳一次首行；
  // 随后按契约 199 的 60 字上限压成单行（共享件 truncateOneLine，代理对安全）。
  // 只钳 commandLabel 分支：description 是人写文案（模型给的标题），不受命令标题上限约束。
  const commandText =
    kind === 'shell' && command !== undefined
      ? shellCommandLabel(command, { cwd }).split(/\r?\n/, 1)[0]?.trim()
      : undefined;
  const commandLabel =
    commandText === undefined ? undefined : truncateOneLine(commandText, 60) || undefined;
  const description = text('description') ?? commandLabel;
  const startedAt = text('started_at');
  const endedAt = text('ended_at');
  const resultSummary = text('result_summary');
  const error = text('error');
  const stateReason = text('state_reason');
  const model = text('model');
  const thinkingEffort = text('thinking');
  return {
    taskId,
    kind,
    state,
    // 与 kapTranscriptStore.normalizeTask 同一规则；2.5 的 detached 在 schema 里是
    // 必填（toTaskState 恒发），此处仅防御。
    detached: typeof msg.detached === 'boolean' ? msg.detached : kind !== 'shell',
    ...(kind === 'subagent' && childAgentId !== undefined ? { agentId: childAgentId } : {}),
    ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
    ...(typeof msg.swarm_index === 'number' && Number.isFinite(msg.swarm_index)
      ? { swarmIndex: msg.swarm_index }
      : {}),
    outputTail: '',
    ...(description === undefined ? {} : { description }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(resultSummary === undefined ? {} : { resultSummary }),
    ...(error === undefined ? {} : { error }),
    ...(stateReason === undefined ? {} : { stateReason }),
    ...(model === undefined ? {} : { model }),
    ...(thinkingEffort === undefined ? {} : { thinkingEffort }),
  };
}

/** `task` / `task.list` 帧的 status/outcome → 投影状态（纯函数，便于体量预算与复用）。
 *  `status:'ended'` 本身就是引擎声明的终态，outcome 只是分类；分类不可读时按
 *  completed 收口（与 kapBackgroundTaskTerminalStatus 同口径：有终态帧即结束，
 *  引擎没报失败就不虚报失败）。脱敏夹具里的 `<text:length=N>` 占位正落此分支，
 *  回放因此不会把成功收尾误判成 failed/lost；只有 token 形状的**新枚举**才回报审计。 */
export interface KapTaskStateProbe {
  state?: TranscriptTask['state'];
  mismatch: boolean;
}

export function kapTaskStateFromFrame(msg: Record<string, unknown>): KapTaskStateProbe {
  const status = String(msg['status'] ?? '');
  if (status === 'running') return { state: 'running', mismatch: false };
  if (status !== 'ended') return { mismatch: true };
  const outcome = String(msg['outcome'] ?? '');
  if (
    outcome === 'completed' ||
    outcome === 'failed' ||
    outcome === 'timed_out' ||
    outcome === 'killed' ||
    outcome === 'lost'
  ) {
    return { state: outcome, mismatch: false };
  }
  return { state: 'completed', mismatch: /^[a-z0-9_]{1,40}$/.test(outcome) };
}

/** `task.list` 的 `tasks` 数组 → 实体列表 + 拒收 id。
 *
 *  `rejected` 是「**带 task_id 但解析失败**」的条目（status 非法 / 子代理缺
 *  child_agent_id）。它们必须回传给调用方：列表里有但没解析出来 ≠ 列表里没有，
 *  若当成缺席交给对账清扫，一次条目级形态漂移就会把在跑任务判 lost
 *  （tombstone + 终态粘滞，不可复活 —— BP-ENG-008 条目级同型）。
 *  连 task_id 都没有的条目无法寻址、也无从对账，只能跳过。
 *  `stateOf` 由调用方注入，因为形态异常要落协议审计。 */
export interface KapTaskListEntries {
  entries: TranscriptTask[];
  rejected: string[];
}

export function buildKapTaskListEntries(
  tasks: readonly unknown[],
  cwd: string | undefined,
  stateOf: (rec: Record<string, unknown>, taskId: string) => TranscriptTask['state'] | undefined,
  onRejected?: (taskId: string) => void,
): KapTaskListEntries {
  const entries: TranscriptTask[] = [];
  const rejected: string[] = [];
  for (const raw of tasks) {
    const rec = kapRecord(raw);
    if (!rec) continue;
    const taskId = String(rec['task_id'] ?? '');
    if (!taskId) continue;
    const state = stateOf(rec, taskId);
    if (!state) {
      rejected.push(taskId);
      onRejected?.(taskId);
      continue;
    }
    const task = buildKapTask(rec, taskId, state, cwd);
    if (!task) {
      rejected.push(taskId);
      onRejected?.(taskId);
      continue;
    }
    entries.push(task);
  }
  return { entries, rejected };
}

/** 扁平 `task` 帧待绑定的最小条目：parent 工具卡出现前先按 taskId 记最新一帧。 */
export interface KapPendingTaskFrame {
  agentId: string;
  parentToolCallId: string;
  frame: Record<string, unknown>;
}

/** 待绑定帧写入（按 taskId 重插 = LRU）：超限丢最旧并回报被淘汰的 id（调用方落审计，
 *  否则被丢的帧永不 flush、卡面静默缺失）。 */
export function parkKapPendingTaskFrame(
  pending: Map<string, KapPendingTaskFrame>,
  taskId: string,
  entry: KapPendingTaskFrame,
  max = 32,
): string[] {
  pending.delete(taskId);
  pending.set(taskId, entry);
  const evicted: string[] = [];
  while (pending.size > max) {
    const oldest = pending.keys().next();
    if (oldest.done) break;
    pending.delete(oldest.value);
    evicted.push(String(oldest.value));
  }
  return evicted;
}

/** `task.list` 是 per-agent 全量：只作废该 agent 的待绑定帧（绝不跨 agent 清理）。 */
export function dropKapPendingTaskFrames(
  pending: Map<string, KapPendingTaskFrame>,
  agentId: string,
): void {
  for (const [taskId, entry] of [...pending]) {
    if (entry.agentId === agentId) pending.delete(taskId);
  }
}
