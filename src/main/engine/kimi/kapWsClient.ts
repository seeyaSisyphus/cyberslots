/**
 * Kimi KAP WebSocket 握手、断线重连、冷订阅恢复、全局事件路由、
 * interaction/transcript 线帧分发与引擎侧归档终态控制。
 */

import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

import type { KimiCatalogModel } from '@shared/types';
import type { CanonicalFrameSink } from '../ir';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import type { KapServerHost, KapServerInfo } from './KapServerHost';
import {
  asRecord,
  errorMessage,
  mergeGlobalPayload,
  KapRefreshDebouncer,
  type KapAuditSummary,
} from './kapCommon';
import type { KapInteractionFrame } from './kapInteractionWire';
import type { KapTranscriptIngress, TranscriptOpsFrame, TranscriptResetFrame } from './kapTranscriptIngress';
import {
  applyInboundEvidence,
  isInteractionFrame,
  isTranscriptFrame,
  KAP_MIN_VERSION,
  nextWireGen,
  parseServerHello,
  selectKapWire,
  type KapHello,
  type KapServerMeta,
  type KapWireProfile,
} from './kapWireProtocol';
import type { KimiWireSocket, KimiWireSocketFactory } from './wireSocket';

type Json = Record<string, unknown>;

export const WS_RECONNECT_MIN_MS = 1_000;
export const WS_RECONNECT_MAX_MS = 10_000;
export const KAP_HELLO_TIMEOUT_MS = 1_500;
export const KAP_GLOBAL_SESSION_ID = '__global__';
const GLOBAL_REFRESH_DEBOUNCE_MS = 1_000;

export interface KapWsClientHost {
  ingest: CanonicalFrameSink;
  audit(kind: string, summary: KapAuditSummary): void;
  getServerHost(): Pick<KapServerHost, 'ensure' | 'fetchServerMeta'>;
  getSessionId(): string;
  isDisposed(): boolean;
  api(method: string, path: string, body?: unknown): Promise<Json>;
  feedWatchdog(): void;
  onAck(payload: Json, id: string, code: number | undefined): void;
  resetSubscriptions(): void;
  sendSubscriptions(ws: KimiWireSocket): void;
  onInteractionFrame(msg: KapInteractionFrame): void;
  onTranscriptReset(msg: TranscriptResetFrame): void;
  onTranscriptOps(msg: TranscriptOpsFrame): void;
  onTaskFrame(msg: Json): void;
  onTaskListFrame(msg: Json): void;
  onWorkChanged(p: Json): void;
  onUsageFrame(frame: Json): void;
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
  serverHello: KapHello | undefined;
  attachedAt = 0;
  subscribeRetries = 0;
  terminatedByEngine = false;

  private wsBackoff = WS_RECONNECT_MIN_MS;
  private helloTimeouts = 0;
  private pendingResendAt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private transcriptTick: NodeJS.Timeout | undefined;
  private readonly globalRefresh: KapRefreshDebouncer;

  constructor(
    private readonly host: KapWsClientHost,
    private readonly openWebSocket: KimiWireSocketFactory,
    private readonly transcriptIngress: Pick<KapTranscriptIngress, 'onTick'>,
  ) {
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
    if (this.transcriptTick === undefined) return;
    clearInterval(this.transcriptTick);
    this.transcriptTick = undefined;
  }

  clearGlobalRefresh(): void {
    this.globalRefresh.clear();
  }

  closeSocket(): void {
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
      hello: this.serverHello,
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

  onServerHello(msg: Json): void {
    this.serverHello = parseServerHello(msg);
    this.attachedAt = Date.now();
    this.wire = selectKapWire({
      meta: this.lastMeta,
      hello: this.serverHello,
      gen: this.wireGen,
    });
    if (this.ws?.readyState === WebSocket.OPEN) this.host.sendSubscriptions(this.ws);
  }

  requestPendingInteractions(): void {
    if (Date.now() - this.pendingResendAt < 1_000) return;
    this.pendingResendAt = Date.now();
    if (this.wire?.transport === 'v2' && this.ws?.readyState === WebSocket.OPEN) {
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
      let helloTimer: NodeJS.Timeout | undefined;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        if (helloTimer !== undefined) clearTimeout(helloTimer);
        if (err) reject(err);
        else resolve();
      };

      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'client_hello', id: randomUUID(), payload: { client_id: randomUUID() } }));
        this.wsBackoff = WS_RECONNECT_MIN_MS;
        this.subscribeRetries = 0;
        this.host.resetSubscriptions();
        helloTimer = setTimeout(() => {
          if (settled || this.ws !== ws) return;
          this.helloTimeouts += 1;
          log.warn('engine.kimi', 'kap server_hello timeout', {
            sessionId: this.host.getSessionId(),
            count: this.helloTimeouts,
          });
          compatAudit.record('kimi', 'protocol-mismatch', 'kap server_hello timeout');
          try {
            ws.close();
          } catch {
            /* already closed */
          }
          if (this.ws === ws) this.ws = undefined;
          this.scheduleReconnect();
          if (this.helloTimeouts >= 2) {
            this.host.ingest({
              kind: 'system.notice',
              turnId: -1,
              text: L('引擎握手超时，未收到 server_hello', 'Engine handshake timed out — no server_hello received'),
            });
            finish(new Error('KAP server_hello timeout'));
          } else {
            finish();
          }
        }, KAP_HELLO_TIMEOUT_MS);
      });
      ws.on('message', (raw) => {
        if (this.ws !== ws || this.host.isDisposed()) return;
        try {
          const msg = JSON.parse(String(raw)) as Json;
          this.onWsMessage(msg);
          if (String(msg.type) === 'server_hello') {
            this.helloTimeouts = 0;
            if (this.wire?.transport === 'unsupported') {
              finish(
                new Error(
                  L(
                    `Kimi Code 版本过低（2.4 及以下 legacy server），最低要求 ${KAP_MIN_VERSION}，请升级 kimi-code 后重试`,
                    `Kimi Code is too old (2.4 or older legacy server); minimum ${KAP_MIN_VERSION} — upgrade kimi-code and retry`,
                  ),
                ),
              );
              return;
            }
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
        if (!settled) finish(new Error('KAP server_hello closed before handshake'));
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
            this.host.ingest({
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
  }

  async recoverColdSubscription(): Promise<void> {
    if (this.host.isDisposed() || !this.ws) return;
    if (this.subscribeRetries >= 2) {
      this.host.audit('v2-session-not-found', { id: this.host.getSessionId(), count: this.subscribeRetries });
      this.host.ingest({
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
    const v2ws = this.ws;
    if (!v2ws || v2ws.readyState !== WebSocket.OPEN) return;
    this.host.sendSubscriptions(v2ws);
  }

  onWsMessage(msg: Json): void {
    if (this.host.isDisposed() || this.terminatedByEngine) return;
    const type = String(msg.type ?? '');
    const payload = (msg.payload ?? {}) as Json;
    if (type === 'server_hello') {
      this.onServerHello(msg);
      return;
    }
    if (isInteractionFrame(msg)) {
      this.onInteractionFrame(msg);
      return;
    }
    if (isTranscriptFrame(msg)) {
      this.onTranscriptFrame(msg);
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
    if (msg.session_id === KAP_GLOBAL_SESSION_ID) {
      this.onGlobalEvent(type, payload);
      return;
    }
    if (type === 'ack') {
      this.host.onAck(payload, String(msg.id ?? ''), typeof msg.code === 'number' ? msg.code : undefined);
      return;
    }
    if (type === 'ping') {
      this.ws?.send(JSON.stringify({ type: 'pong', payload }));
      return;
    }
    if (msg.session_id === this.host.getSessionId()) {
      this.onV2SessionEvent(type, payload, msg);
    }
  }

  private onInteractionFrame(msg: KapInteractionFrame): void {
    if (this.wire) {
      const evidence = {
        type: String(msg.type ?? ''),
        session_id: msg.session_id == null ? undefined : String(msg.session_id),
        kind: msg.kind == null ? undefined : String(msg.kind),
      };
      const next = applyInboundEvidence(this.wire, evidence);
      if (next !== this.wire) {
        if (this.wire.interaction === undefined) this.host.audit('wire-mismatch', { kind: 'interaction' });
        this.wire = next;
      }
    }
    this.host.onInteractionFrame(msg);
  }

  private onTranscriptFrame(msg: (TranscriptResetFrame | TranscriptOpsFrame) & Json): void {
    if (this.wire) {
      const evidence = {
        type: String(msg.type ?? ''),
        session_id: msg.session_id == null ? undefined : String(msg.session_id),
      };
      const next = applyInboundEvidence(this.wire, evidence);
      if (next !== this.wire) this.wire = next;
    }
    if (msg.type === 'transcript.reset') {
      this.host.onTranscriptReset(msg);
      return;
    }
    if (msg.type !== 'transcript.ops') return;
    this.host.feedWatchdog();
    this.host.onTranscriptOps(msg);
  }

  private onV2SessionEvent(type: string, p: Json, frame: Json): void {
    if (type === 'event.session.archived' || type === 'event.session.deleted') {
      this.host.onSessionTerminated(type === 'event.session.archived');
      return;
    }
    this.host.feedWatchdog();
    if (type === 'usage') this.host.onUsageFrame(frame ?? p);
    else if (type === 'event.session.work_changed') this.host.onWorkChanged(p);
    else if (type === 'session.meta.updated') void this.host.refreshStatus().catch(() => undefined);
  }

  private onGlobalEvent(type: string, p: Json): void {
    if (this.host.isDisposed() || this.terminatedByEngine) return;
    switch (type) {
      case 'event.model_catalog.changed': {
        this.globalRefresh.schedule(type, p, async (payload) => {
          const prevModel = this.host.getCurModel();
          await this.host.refreshCatalog(true).catch(() => undefined);
          if (!this.host.getCurModel()) await this.host.refreshStatus();
          else this.host.emitModels(this.host.getCurModel());
          const retired = asRecord(payload.retired_default);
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
            this.host.ingest({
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
        return;
      }
      case 'event.config.changed': {
        this.globalRefresh.schedule(type, p, async (payload) => {
          const fields = Array.isArray(payload.changedFields) ? payload.changedFields.map(String) : [];
          if (fields.includes('models') || fields.includes('providers')) {
            await this.host.refreshCatalog(true).catch(() => undefined);
          }
          if (fields.some((f) => f === 'extraSkillDirs' || f === 'mergeAllAvailableSkills' || f === 'skills')) {
            await this.host.refreshSkills().catch(() => undefined);
          }
          await this.host.refreshStatus();
        });
        return;
      }
      case 'event.plugin.changed': {
        this.globalRefresh.schedule(type, p, async () => {
          await this.host.refreshSkills();
        });
        return;
      }
      case 'event.session.archived':
      case 'event.session.deleted': {
        const target = p.sessionId ?? p.session_id;
        if (target == null || String(target) !== this.host.getSessionId()) return;
        this.host.onSessionTerminated(type === 'event.session.archived');
        return;
      }
      case 'event.workspace.created':
      case 'event.workspace.updated':
      case 'event.workspace.deleted':
      case 'event.capability.changed':
      case 'event.config.warning':
      case 'event.di.unit_changed':
        return;
      default:
        compatAudit.record('kimi', 'unknown-event', `kap-global:${type}`, { kind: type } satisfies KapAuditSummary);
    }
  }
}
