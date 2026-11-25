/**
 * Kimi KAP WebSocket 连接管理、心跳保活、断线重连、冷订阅恢复、
 * 全局事件路由与 Conversation v1 / feed / task 帧分发（kimi-code 2.7.2 / KAP 1.0）。
 */

import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

import type { KimiCatalogModel } from '@shared/types';
import {
  DialectCensusTracker,
  reportProtocolIssues,
  type CanonicalFrameSink,
} from '../ir';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import type { KapServerHost, KapServerInfo } from './KapServerHost';
import {
  errorMessage,
  mergeGlobalPayload,
  KapRefreshDebouncer,
  type KapAuditSummary,
} from './kapCommon';
import { KAP_GLOBAL_EVENT_CATALOG } from './dialect';
import { kapRecord, parseKapJsonRecord } from './dialect/wireParse';
import { classifyKapWsFrame } from './kimiWireDecoder';
import type { KapInteractionFrame } from './kapInteractionWire';
import type { KapTranscriptIngress } from './kapTranscriptIngress';
import type {
  ConversationWsFrame,
  KapControlResponseFrame,
  KapFeedFrame,
} from './kapTranscriptTypes';
import {
  buildPong,
  isAgentFeedFrame,
  isControlResponseFrame,
  isConversationFrame,
  isInteractionFrame,
  KAP_MIN_VERSION,
  nextWireGen,
  selectKapWire,
  upgradeWireOnConvFrame,
  type KapServerMeta,
  type KapWireProfile,
} from './kapWireProtocol';
import type { KimiWireSocket, KimiWireSocketFactory } from './wireSocket';

type Json = Record<string, unknown>;

export const WS_RECONNECT_MIN_MS = 1_000;
export const WS_RECONNECT_MAX_MS = 10_000;
/** 建连后等待首个 `response`/Conversation v1 帧的握手超时（含 2s 单次 retry）。 */
export const KAP_SUBSCRIBE_TIMEOUT_MS = 4_500;
/** 服务端每 10s 发 `ping`（20s 无响应断开）；客户端 >25s 无任何入站帧视作半开断链重连。 */
export const KAP_INBOUND_STALE_MS = 25_000;
export const KAP_GLOBAL_SESSION_ID = '__global__';
const GLOBAL_REFRESH_DEBOUNCE_MS = 1_000;

export interface KapWsClientHost {
  emitFrame: CanonicalFrameSink;
  audit(kind: string, summary: KapAuditSummary): void;
  getServerHost(): Pick<KapServerHost, 'ensure' | 'fetchServerMeta'>;
  getSessionId(): string;
  isDisposed(): boolean;
  api(method: string, path: string, body?: unknown): Promise<Json>;
  feedWatchdog(): void;
  onControlResponse(msg: KapControlResponseFrame): void;
  resetSubscriptions(): void;
  sendSubscriptions(ws: KimiWireSocket): void;
  onInteractionFrame(msg: KapInteractionFrame): void;
  onConversationFrame(msg: ConversationWsFrame): void;
  onAgentFeedFrame(msg: KapFeedFrame): void;
  onTaskFrame(msg: Json): void;
  onTaskListFrame(msg: Json): void;
  onWorkChanged(p: Json): void;
  onContextFrame(frame: Json): void;
  onSessionTerminated(archived: boolean): void;
  onGenerationChanged(): void;
  onWsClosed(): void;
  refreshCatalog(force?: boolean): Promise<void>;
  refreshSkills(): Promise<void>;
  refreshStatus(): Promise<void>;
  reconcileActivePrompt(): Promise<void>;
  getCurModel(): string;
  getCatalogEntries(): KimiCatalogModel[];
  emitModels(current: string): void;
}

export class KapWsClient {
  server: KapServerInfo | undefined;
  ws: KimiWireSocket | undefined;
  wire: KapWireProfile | undefined;
  wireGen = -1;
  lastMeta: KapServerMeta | undefined;
  attachedAt = 0;
  subscribeRetries = 0;
  terminatedByEngine = false;

  private wsBackoff = WS_RECONNECT_MIN_MS;
  private subscribeTimeouts = 0;
  private pendingResendAt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private inboundWatchdog: ReturnType<typeof setTimeout> | undefined;
  private transcriptTick: NodeJS.Timeout | undefined;
  private readonly globalRefresh: KapRefreshDebouncer;
  readonly globalDialectCensus: DialectCensusTracker;
  private readonly pendingControlRequests = new Map<
    string,
    {
      resolve: (frame: KapControlResponseFrame) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(
    private readonly host: KapWsClientHost,
    private readonly openWebSocket: KimiWireSocketFactory,
    private readonly transcriptIngress: Pick<KapTranscriptIngress, 'onTick'>,
    dialectCensus = new DialectCensusTracker('kimi'),
  ) {
    this.globalDialectCensus = dialectCensus;
    this.globalRefresh = new KapRefreshDebouncer({
      debounceMs: GLOBAL_REFRESH_DEBOUNCE_MS,
      merge: mergeGlobalPayload,
      onError: (type, err) =>
        log.warn('engine.kimi', 'kap global event refresh failed', {
          sessionId: this.host.getSessionId(),
          type,
          detail: errorMessage(err),
        }),
      isDisposed: () => this.host.isDisposed(),
    });
  }

  startTranscriptTick(): void {
    if (this.transcriptTick !== undefined) return;
    this.transcriptTick = setInterval(() => this.transcriptIngress.onTick(Date.now()), 250);
    this.transcriptTick.unref?.();
  }

  stopTranscriptTick(): void {
    this.clearInboundWatchdog();
    if (this.transcriptTick === undefined) return;
    clearInterval(this.transcriptTick);
    this.transcriptTick = undefined;
  }

  clearGlobalRefresh(): void {
    this.globalRefresh.clear();
  }

  closeSocket(): void {
    this.clearInboundWatchdog();
    this.rejectPendingControlRequests('KAP WebSocket closed');
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const ws = this.ws;
    this.ws = undefined;
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  }

  /** 发送 WS 控制请求并等待匹配 `request_id` 的 `response` 帧（如 `task.stop`）。 */
  sendControlRequest(payload: Json, timeoutMs = 15_000): Promise<KapControlResponseFrame> {
    const ws = this.ws;
    if (this.host.isDisposed() || this.terminatedByEngine || !ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('KAP WebSocket is not open'));
    }
    const requestId = randomUUID();
    return new Promise<KapControlResponseFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControlRequests.delete(requestId);
        reject(new Error(`KAP WS request timed out: ${String(payload.type ?? 'unknown')}`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingControlRequests.set(requestId, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ ...payload, request_id: requestId }));
      } catch (err) {
        this.pendingControlRequests.delete(requestId);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rejectPendingControlRequests(reason: string): void {
    for (const [id, entry] of this.pendingControlRequests) {
      this.pendingControlRequests.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  }

  async refreshWireProfile(server: KapServerInfo, reason: 'start' | 'reconnect'): Promise<boolean> {
    const prevGen = this.wireGen;
    const prevServerId = this.lastMeta?.serverId;
    const prevStartedAt = this.lastMeta?.startedAt;
    let meta: KapServerMeta | undefined;
    try {
      meta = await this.host.getServerHost().fetchServerMeta(reason === 'reconnect');
    } catch {
      meta = undefined;
    }
    if (meta !== undefined && meta.failure === undefined) this.lastMeta = meta;
    this.wireGen = nextWireGen({
      wireGen: this.wireGen,
      serverGen: server.gen,
      prevServerId,
      metaServerId: meta?.failure === undefined ? meta?.serverId : undefined,
      prevStartedAt,
      metaStartedAt: meta?.failure === undefined ? meta?.startedAt : undefined,
    });
    const changed = prevGen >= 0 && this.wireGen !== prevGen;
    this.wire = selectKapWire({
      meta: this.lastMeta,
      gen: this.wireGen,
    });
    if (this.wire.transport === 'unsupported') {
      throw new Error(
        L(
          `Kimi Code 版本过低（当前 ${this.wire.serverVersion ?? '未知'}，最低要求 ${KAP_MIN_VERSION}），请升级 kimi-code 后重试`,
          `Kimi Code is too old (current ${this.wire.serverVersion ?? 'unknown'}, minimum ${KAP_MIN_VERSION}); upgrade kimi-code and retry`,
        ),
      );
    }
    log.info('engine.kimi', 'kap wire profile', {
      sessionId: this.host.getSessionId(),
      reason,
      gen: this.wireGen,
      transport: this.wire.transport,
      events: this.wire.events,
      interaction: this.wire.interaction,
      version: this.wire.serverVersion,
    });
    return changed;
  }

  requestPendingInteractions(): void {
    if (Date.now() - this.pendingResendAt < 1_000) return;
    this.pendingResendAt = Date.now();
    if (this.wire?.transport !== 'unsupported' && this.ws?.readyState === WebSocket.OPEN) {
      this.host.sendSubscriptions(this.ws);
    }
  }

  connectWs(): Promise<void> {
    const info = this.server;
    if (!info || this.host.isDisposed()) return Promise.reject(new Error('Kimi KAP session is not running'));
    return new Promise<void>((resolve, reject) => {
      const ws = this.openWebSocket(`${info.origin.replace(/^http/, 'ws')}/api/v1/ws`, [
        `kimi-code.bearer.${info.token}`,
      ]);
      this.ws = ws;
      let settled = false;
      let subTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        if (subTimer !== undefined) {
          clearTimeout(subTimer);
          subTimer = undefined;
        }
        if (err) reject(err);
        else resolve();
      };

      ws.on('open', () => {
        if (this.attachedAt === 0) this.attachedAt = Date.now();
        this.wsBackoff = WS_RECONNECT_MIN_MS;
        this.subscribeRetries = 0;
        this.host.resetSubscriptions();
        this.host.sendSubscriptions(ws);
        this.resetInboundWatchdog(ws);
        subTimer = setTimeout(() => {
          if (settled || this.ws !== ws) return;
          this.subscribeTimeouts += 1;
          log.warn('engine.kimi', 'kap subscribe handshake timeout', {
            sessionId: this.host.getSessionId(),
            count: this.subscribeTimeouts,
          });
          compatAudit.record('kimi', 'protocol-mismatch', 'kap subscribe timeout');
          try {
            ws.close();
          } catch {
            /* already closed */
          }
          if (this.ws === ws) this.ws = undefined;
          this.clearInboundWatchdog();
          this.scheduleReconnect();
          if (this.subscribeTimeouts >= 2) {
            this.host.emitFrame({
              kind: 'system.notice',
              turnId: -1,
              text: L('引擎订阅超时，未收到 response 回执', 'Engine subscribe timed out — no response received'),
            });
            finish(new Error('KAP subscribe timeout'));
          } else {
            finish();
          }
        }, KAP_SUBSCRIBE_TIMEOUT_MS);
        subTimer.unref?.();
      });

      ws.on('message', (raw) => {
        if (this.ws !== ws || this.host.isDisposed()) return;
        this.resetInboundWatchdog(ws);
        try {
          const msg = parseKapJsonRecord(String(raw));
          this.onWsMessage(msg);
          const type = String(msg.type ?? '');
          if (type === 'server_hello' || (type === 'response' && msg.code === 40930)) {
            finish(
              new Error(
                L(
                  `Kimi Code 版本过低（不支持 Conversation v1），最低要求 ${KAP_MIN_VERSION}，请升级 kimi-code 后重试`,
                  `Kimi Code is too old (Conversation v1 unsupported); minimum ${KAP_MIN_VERSION} — upgrade kimi-code and retry`,
                ),
              ),
            );
            try {
              ws.close();
            } catch {
              /* already closed */
            }
            return;
          }
          if (
            isControlResponseFrame(msg) ||
            isConversationFrame(msg) ||
            isAgentFeedFrame(msg) ||
            isInteractionFrame(msg) ||
            type === 'task' ||
            type === 'task.list'
          ) {
            this.subscribeTimeouts = 0;
            finish();
          }
        } catch (err) {
          compatAudit.record('kimi', 'parse-error', 'kap ws message', errorMessage(err));
        }
      });

      ws.on('error', (err) => {
        finish(new Error(`KAP WebSocket 连接失败: ${err.message}`));
      });

      ws.on('close', () => {
        if (this.ws !== ws) return;
        this.clearInboundWatchdog();
        this.rejectPendingControlRequests('KAP WebSocket closed');
        if (!settled) finish(new Error('KAP WebSocket closed before subscribe handshake'));
        this.ws = undefined;
        this.host.resetSubscriptions();
        this.host.onWsClosed();
        if (!this.host.isDisposed()) {
          log.warn('engine.kimi', 'kap ws closed, scheduling reconnect', {
            sessionId: this.host.getSessionId(),
            backoffMs: this.wsBackoff,
          });
          this.scheduleReconnect();
        }
      });
    });
  }

  private resetInboundWatchdog(ws: KimiWireSocket): void {
    this.clearInboundWatchdog();
    if (this.host.isDisposed() || this.ws !== ws) return;
    this.inboundWatchdog = setTimeout(() => {
      this.inboundWatchdog = undefined;
      if (this.ws !== ws || this.host.isDisposed()) return;
      log.warn('engine.kimi', 'kap ws inbound heartbeat stale, forcing reconnect', {
        sessionId: this.host.getSessionId(),
        staleMs: KAP_INBOUND_STALE_MS,
      });
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    }, KAP_INBOUND_STALE_MS);
    this.inboundWatchdog.unref?.();
  }

  private clearInboundWatchdog(): void {
    if (this.inboundWatchdog !== undefined) {
      clearTimeout(this.inboundWatchdog);
      this.inboundWatchdog = undefined;
    }
  }

  private scheduleReconnect(): void {
    if (this.host.isDisposed()) return;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const delay = this.wsBackoff;
    this.wsBackoff = Math.min(this.wsBackoff * 2, WS_RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.host.isDisposed() || this.ws) return;
      void this.host
        .getServerHost()
        .ensure()
        .then(async (server) => {
          this.server = server;
          const changed = await this.refreshWireProfile(server, 'reconnect');
          if (changed) this.host.onGenerationChanged();
          await this.connectWs();
        })
        .then(async () => {
          log.info('engine.kimi', 'kap ws reconnected', { sessionId: this.host.getSessionId() });
          await this.host.refreshCatalog(true).catch(() => undefined);
          void this.host.refreshStatus().catch(() => undefined);
          void this.host.reconcileActivePrompt().catch(() => undefined);
        })
        .catch(() => {
          if (this.host.isDisposed()) return;
          if (this.wire?.transport === 'unsupported') {
            this.host.emitFrame({
              kind: 'error',
              source: 'engine',
              message: L(
                `Kimi Code 版本过低，最低要求 ${KAP_MIN_VERSION}，请升级 kimi-code 后重试`,
                `Kimi Code is too old; minimum ${KAP_MIN_VERSION} — upgrade kimi-code and retry`,
              ),
            });
            return;
          }
          this.scheduleReconnect();
        });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  async recoverColdSubscription(): Promise<void> {
    if (this.host.isDisposed() || !this.ws) return;
    if (this.subscribeRetries >= 2) {
      this.host.audit('v1-session-not-found', { id: this.host.getSessionId(), count: this.subscribeRetries });
      this.host.emitFrame({
        kind: 'error',
        source: 'engine',
        message: L(
          'Kimi 会话不存在或已失效（重试后仍无法订阅），请重载或新建会话',
          'Kimi session is missing or invalid (subscription still failed after retries); reload or create a new session',
        ),
      });
      this.host.onSessionTerminated(false);
      return;
    }
    this.subscribeRetries++;
    try {
      const sess = await this.host.api('GET', `/sessions/${this.host.getSessionId()}`);
      if (sess.archived === true || sess.is_archived === true) {
        this.host.onSessionTerminated(true);
        return;
      }
    } catch (err) {
      log.warn('engine.kimi', 'kap cold-session probe failed', {
        sessionId: this.host.getSessionId(),
        error: errorMessage(err),
      });
      return;
    }
    const curWs = this.ws;
    if (!curWs || curWs.readyState !== WebSocket.OPEN) return;
    this.host.sendSubscriptions(curWs);
  }

  onWsMessage(msg: Json): void {
    if (this.host.isDisposed() || this.terminatedByEngine) return;
    const type = String(msg.type ?? '');
    const payload = (kapRecord(msg.payload) ?? {}) as Json;
    const isGlobalTarget =
      msg.session_id === KAP_GLOBAL_SESSION_ID ||
      msg.session_id === '*' ||
      (msg.session_id === undefined && type !== '' && KAP_GLOBAL_EVENT_CATALOG.classify(type) !== 'unknown');
    if (type && !isGlobalTarget) {
      const wsIssues = classifyKapWsFrame(type, msg, 'ws', this.globalDialectCensus);
      if (wsIssues.issues.length > 0) {
        reportProtocolIssues(wsIssues.issues);
      }
    }
    if (type === 'server_hello') {
      this.wire = selectKapWire({ meta: this.lastMeta, legacyHello: true, gen: this.wireGen });
      this.host.audit('transport-unsupported', { kind: 'server_hello' });
      return;
    }
    if (type === 'ping') {
      this.ws?.send(JSON.stringify(buildPong()));
      return;
    }
    if (isControlResponseFrame(msg)) {
      if (msg.code === 40930) {
        this.wire = selectKapWire({ meta: this.lastMeta, legacyHello: true, gen: this.wireGen });
      } else {
        this.upgradeWire();
      }
      const pending = this.pendingControlRequests.get(msg.request_id);
      if (pending) {
        this.pendingControlRequests.delete(msg.request_id);
        clearTimeout(pending.timer);
        pending.resolve(msg);
        return;
      }
      this.host.onControlResponse(msg);
      return;
    }
    if (isInteractionFrame(msg)) {
      this.upgradeWire();
      this.host.onInteractionFrame(msg);
      return;
    }
    if (isConversationFrame(msg)) {
      this.upgradeWire();
      if (msg.type !== 'turns' || msg.turns.length > 0) this.host.feedWatchdog();
      this.host.onConversationFrame(msg);
      return;
    }
    if (isAgentFeedFrame(msg)) {
      this.upgradeWire();
      this.host.feedWatchdog();
      this.host.onAgentFeedFrame(msg);
      if (msg.type === 'context' && msg.session_id === this.host.getSessionId()) {
        this.host.onContextFrame(msg);
      }
      return;
    }
    if (type === 'task') {
      this.host.onTaskFrame(msg);
      return;
    }
    if (type === 'task.list') {
      this.host.onTaskListFrame(msg);
      return;
    }
    if (isGlobalTarget) {
      this.onGlobalEvent(type, Object.keys(payload).length > 0 ? payload : msg);
      return;
    }
    if (msg.session_id === this.host.getSessionId()) {
      this.onSessionEvent(type);
    }
  }

  private upgradeWire(): void {
    if (this.wire) {
      const next = upgradeWireOnConvFrame(this.wire);
      if (next !== this.wire) this.wire = next;
    }
  }

  private onSessionEvent(type: string): void {
    if (type === 'event.session.archived' || type === 'event.session.deleted') {
      this.host.onSessionTerminated(type === 'event.session.archived');
      return;
    }
    this.host.feedWatchdog();
  }

  private scheduleModelCatalogRefresh(p: Json): void {
    this.globalRefresh.schedule('event.model_catalog.changed', p, async (payload) => {
      const prevModel = this.host.getCurModel();
      await this.host.refreshCatalog(true).catch(() => undefined);
      if (!this.host.getCurModel()) await this.host.refreshStatus();
      else this.host.emitModels(this.host.getCurModel());
      const retired = kapRecord(payload.retired_default);
      const from = typeof retired?.from === 'string' ? retired.from : '';
      if (from) {
        await this.host.refreshStatus().catch(() => undefined);
        const curModel = this.host.getCurModel();
        const to = typeof retired?.to === 'string' ? retired.to : '';
        const toLabel = this.host.getCatalogEntries().find((e) => e.model === to)?.displayName ?? to;
        const fromLabel =
          typeof retired?.from_display_name === 'string' && retired.from_display_name
            ? retired.from_display_name
            : from;
        if (prevModel !== from && curModel !== from) return;
        const followed = curModel !== from;
        this.host.emitFrame({
          kind: 'system.notice',
          turnId: -1,
          text: followed
            ? L(
                `模型 ${fromLabel}（${from}）已退役，当前会话已使用 ${toLabel}`,
                `Model ${fromLabel} (${from}) is retired — this session now uses ${toLabel}`,
              )
            : L(
                `当前模型 ${fromLabel}（${from}）将退役，建议迁移到 ${toLabel}`,
                `Current model ${fromLabel} (${from}) is retiring — migrate to ${toLabel}`,
              ),
        });
      }
    });
  }

  private scheduleConfigRefresh(p: Json, fullRefresh = false): void {
    const tagged = fullRefresh && !Array.isArray(p.changedFields) ? { ...p, fullRefresh: true } : p;
    this.globalRefresh.schedule('event.config.changed', tagged, async (payload) => {
      const full = payload.fullRefresh === true;
      const rawFields = payload.changedFields;
      const fields: string[] = Array.isArray(rawFields) ? rawFields.map(String) : [];
      if (full || fields.includes('models') || fields.includes('providers')) {
        await this.host.refreshCatalog(true).catch(() => undefined);
      }
      if (full || fields.some((f) => f === 'extraSkillDirs' || f === 'mergeAllAvailableSkills' || f === 'skills')) {
        await this.host.refreshSkills().catch(() => undefined);
      }
      await this.host.refreshStatus();
    });
  }

  private scheduleSkillsRefresh(): void {
    this.globalRefresh.schedule('event.plugin.changed', {}, async () => {
      await this.host.refreshSkills();
    });
  }

  private onGlobalEvent(type: string, p: Json): void {
    if (this.host.isDisposed() || this.terminatedByEngine) return;
    reportProtocolIssues(classifyKapWsFrame(type, p, 'global', this.globalDialectCensus).issues);
    switch (type) {
      case 'event.model_catalog.changed':
        this.scheduleModelCatalogRefresh(p);
        return;
      case 'invalidated': {
        const kind = typeof p.kind === 'string' ? p.kind : '';
        if (kind === 'models') this.scheduleModelCatalogRefresh(p);
        else if (kind === 'plugins') this.scheduleSkillsRefresh();
        return;
      }
      case 'event.config.changed':
        this.scheduleConfigRefresh(p, false);
        return;
      case 'config':
        if (Array.isArray(p.warnings) && !Array.isArray(p.changedFields)) return;
        this.scheduleConfigRefresh(p, true);
        return;
      case 'event.plugin.changed':
        this.scheduleSkillsRefresh();
        return;
      case 'session': {
        const sess = kapRecord(p.session);
        const target = sess?.id ?? p.sessionId ?? p.session_id;
        if (target == null || String(target) !== this.host.getSessionId()) return;
        const change = typeof p.change === 'string' ? p.change : '';
        if (change === 'archived' || change === 'deleted' || (sess?.archived === true && change !== 'restored')) {
          this.host.onSessionTerminated(change === 'archived' || sess?.archived === true);
          return;
        }
        this.host.feedWatchdog();
        if (sess) this.host.onWorkChanged(sess);
        return;
      }
      case 'event.session.archived':
      case 'event.session.deleted': {
        const target = p.sessionId ?? p.session_id;
        if (target == null || String(target) !== this.host.getSessionId()) return;
        this.host.onSessionTerminated(type === 'event.session.archived');
        return;
      }
      default:
        return;
    }
  }
}
