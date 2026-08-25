/**
 * RemoteService — 到 relay 的出站 WSS 连接 + 信封解析 + per-conn 认证状态机
 * （docs/远程控制实施规格.md §4.3）。
 *
 * 使用仓库现有依赖 ws@8.21.1（不新增依赖）。桌面只维持一条出站连接；
 * 多台手机在 relay 侧汇聚，靠 connId 区分逻辑通道。
 *
 * 硬规则（v3）：
 *  - push/pushTo 只遍历 authed conn；未认证 conn 只能收到自己的 auth 响应/错误
 *    与 relay 控制帧（防匿名连接监听会话/审批元数据）。
 *  - 未 auth conn 15s 内必须完成 auth，否则经 relay.closeClient 关闭。
 *  - 同一 deviceId 重复 auth：旧 conn 收 device.replaced 后由 relay 关闭。
 *  - 每个 conn 令牌桶限速：60 次/分钟持续、突发 30；超限回 4029，连续超限关连接。
 *  - 日志 scope remote / remote.rpc：只记连接/auth 结果/method 名/耗时/成败；
 *    禁止 token、invite、RPC params、消息正文。
 */

import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';

import { app, BrowserWindow, powerMonitor } from 'electron';
import WebSocket from 'ws';

import type { EngineEventEnvelope, NotificationCenterItem, SessionMeta } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import {
  REMOTE_PROTOCOL_VERSION,
  isRemoteVisible,
  type EngineInfo,
  type RelayEnvelope,
  type RemoteNotificationItem,
  type RemoteStatusView,
  type SessionRuntimeView,
  type SessionSummary,
} from '@shared/remote';
import { IPC } from '@shared/ipc';
import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import type { CronService } from '../cron/CronService';
import type { NotificationCenter } from '../notify/NotificationCenter';
import { log } from '../log/logger';
import { decryptSecret, isSecretStorageAvailable } from './secretStore';
import { DeviceRegistry, RemoteError, tokenFingerprint } from './deviceRegistry';
import { PairingManager } from './pairingManager';
import { ApprovalTracker } from './approvalTracker';
import { RpcHandler, type RpcCtx } from './rpcHandler';
import { toSessionSummary } from './settingsProjection';

const SCOPE = 'remote';

/** 未认证 conn 的 auth 完成期限。 */
const UNAUTH_TIMEOUT_MS = 15_000;
/** 连续未认证失败上限（达到即关连接）。 */
const MAX_AUTH_FAILURES = 5;
/** 每 conn 限速：突发容量与持续回填按「自家手机 UI 的真实突发」放宽 ——
 *  打开一个会话页 ≈ 12 个请求，快速切换会话极易短时打满；限流只防滥用，
 *  不应误杀正常使用（此前 30/60min 配置实测误关连接）。 */
const RATE_BURST = 90;
const RATE_REFILL_PER_SEC = 3;
const RATE_OVER_LIMIT_CLOSE = 50;
/** 断线重连退避：1s→2s→4s→8s→16s 上限 30s（±20% jitter）。 */
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/** host 被顶替（同 hostId 双实例）时的固定起步退避。 */
const REPLACED_BACKOFF_MS = 30_000;
/** session.updated 合批窗口。 */
const UPDATED_FLUSH_MS = 16;
/** turnEnded 下发延迟（给渲染层落盘留时间）。 */
const TURN_ENDED_DELAY_MS = 250;
/** session.listChanged 防抖。 */
const LIST_CHANGED_DEBOUNCE_MS = 500;
/** 流式快照节流：text.delta 攒批后以 append 增量推手机（实时回显）。
 *  600ms 一批把每会话广播频率压到 ~1.7 帧/s，个人 relay 带宽无压力。 */
const STREAM_FLUSH_MS = 600;
/** 存活超过该时长的连接才算「健康会话」：清退避特例与重连计数。
 *  relay 对坏密钥的拒绝是握手后 close(4003)，open 事件照常触发 ——
 *  若在 open 时清零计数，密钥错误会退化成 2s 级紧循环（实测踩坑）。 */
const HEALTHY_SESSION_MS = 60_000;
/** keepalive：主动 ping relay 的周期；超过该时长无任何 pong/入站数据判半开连接。
 *  睡眠/断网后 TCP 半开不会自动触发 close —— 没有应用层活性检测，唤醒后
 *  会长时间挂着「假在线」，手机端一直看不到 host 回来（实测反馈）。 */
const KEEPALIVE_INTERVAL_MS = 20_000;
const KEEPALIVE_DEAD_MS = 60_000;

interface ConnState {
  connId: string;
  authed: boolean;
  deviceId?: string;
  deviceName?: string;
  authFailures: number;
  lastSeenAt: number;
  unauthTimer?: NodeJS.Timeout;
  rate: { tokens: number; lastAt: number; overLimitStreak: number };
}

export interface RemoteServiceDeps {
  settings: SettingsStore;
  sessions: SessionManager;
  notifications: NotificationCenter;
  cron: CronService;
}

export class RemoteService {
  readonly registry: DeviceRegistry;
  readonly pairing: PairingManager;
  readonly tracker = new ApprovalTracker();
  readonly rpc: RpcHandler;

  private wss?: WebSocket;
  private connected = false;
  private disposed = false;
  private startedOnce = false;
  private reconnectAttempt = 0;
  private replacedBackoff = false;
  private reconnectTimer?: NodeJS.Timeout;
  private lastError?: string;

  /** 断线重连时整体清空；host 重连后手机会因 relay.peerConnected 重新 auth。 */
  private conns = new Map<string, ConnState>();
  private runtimeCache = new Map<string, Partial<SessionRuntimeView>>();
  private runtimePushedJson = new Map<string, string>();

  private eventQueue: EngineEventEnvelope[] = [];
  private eventTimer?: NodeJS.Timeout;
  private updatedPending = new Set<string>();
  private updatedTimer?: NodeJS.Timeout;
  private turnEndedTimers = new Map<string, NodeJS.Timeout>();
  private listChangedTimer?: NodeJS.Timeout;

  /** keepalive 活性时间戳：收到 pong 或任何入站帧即刷新。 */
  private lastRelayPong = 0;
  private keepaliveTimer?: NodeJS.Timeout;
  /** 当前连接的建立时刻（onOpen）；用于 onClose 判定会话是否健康存活过。 */
  private connectedAt = 0;
  /** powerMonitor 唤醒/解锁即时重连（dispose 时摘除）。 */
  private readonly onPowerWake = (): void => this.handlePowerWake();

  /** 流式回显缓冲（sessionId → 回合增量批）：text.delta 攒批节流推送。 */
  private streamBuffers = new Map<string, { turnId: number; chunks: string[]; timer?: NodeJS.Timeout }>();

  constructor(
    private readonly deps: RemoteServiceDeps,
    private readonly getMainWindow: () => BrowserWindow | undefined,
  ) {
    this.registry = new DeviceRegistry(deps.settings);
    this.pairing = new PairingManager(this.registry, () => ({
      relayUrl: this.settings().relayUrl,
      hostId: this.settings().hostId,
    }));
    this.rpc = new RpcHandler({
      settings: deps.settings,
      sessions: deps.sessions,
      notifications: deps.notifications,
      cron: deps.cron,
      registry: this.registry,
      tracker: this.tracker,
      service: this,
    });
    // 系统唤醒/解锁：半开 TCP 不会自动触发 close，按 keepalive 活性立即判死重连。
    powerMonitor.on('resume', this.onPowerWake);
    powerMonitor.on('unlock-screen', this.onPowerWake);
  }

  private handlePowerWake(): void {
    if (this.disposed || !this.enabled()) return;
    log.info(SCOPE, 'system wake — checking relay connection');
    const ws = this.wss;
    if (!ws) {
      // 睡眠期间退避定时器可能仍在排队：清掉并立即连接（重置退避计数）。
      this.clearReconnectTimer();
      this.reconnectAttempt = 0;
      this.connect();
      return;
    }
    if (Date.now() - this.lastRelayPong > KEEPALIVE_INTERVAL_MS + KEEPALIVE_DEAD_MS / 2) {
      log.warn(SCOPE, 'stale relay socket after wake, forcing reconnect');
      try {
        ws.terminate(); // onClose → scheduleReconnect
      } catch {
        /* onClose 兜底 */
      }
    }
  }

  // ------------------------------------------------------------- lifecycle

  /** createWindow 后调用（did-finish-load）：enabled 且 secret 可解密才 connect。 */
  start(): void {
    if (this.disposed || this.startedOnce) return;
    this.startedOnce = true;
    if (!this.enabled()) return;
    this.connect();
    this.pushStatus();
  }

  private enabled(): boolean {
    const r = this.deps.settings.get().remote;
    return !!r?.enabled && !!r.hostSecretEncrypted && isSecretStorageAvailable();
  }

  private settings(): NonNullable<ReturnType<SettingsStore['get']>['remote']> {
    const r = this.deps.settings.get().remote;
    return {
      enabled: r?.enabled ?? false,
      relayUrl: r?.relayUrl ?? '',
      hostId: r?.hostId ?? '',
      hostSecretEncrypted: r?.hostSecretEncrypted ?? '',
      devices: Array.isArray(r?.devices) ? r.devices : [],
    };
  }

  private connect(): void {
    if (this.disposed || this.wss) return;
    const cfg = this.settings();
    let secret: string;
    try {
      secret = decryptSecret(cfg.hostSecretEncrypted);
    } catch (err) {
      // fail closed：secret 解不开绝不回退明文/明文存储。
      this.lastError = 'host secret unavailable';
      log.warn(SCOPE, 'host secret decrypt failed; remote stays offline', undefined, err);
      this.pushStatus();
      return;
    }
    let url: URL;
    try {
      url = new URL(cfg.relayUrl);
    } catch {
      this.lastError = 'invalid relay url';
      log.warn(SCOPE, 'invalid relay url; remote stays offline', { relayUrl: cfg.relayUrl });
      this.pushStatus();
      return;
    }
    if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
      this.lastError = 'invalid relay url scheme';
      this.pushStatus();
      return;
    }
    url.searchParams.set('role', 'host');
    url.searchParams.set('id', cfg.hostId.toLowerCase());
    const wss = new WebSocket(url.toString(), {
      headers: { Authorization: `Bearer ${secret}` },
      handshakeTimeout: 10_000,
      maxPayload: 8 * 1024 * 1024,
    });
    this.wss = wss;
    this.connectedAt = Date.now();
    wss.on('open', () => this.onOpen());
    wss.on('close', (code, reason) => this.onClose(code, reason.toString('utf8')));
    wss.on('error', (err) => {
      log.warn(SCOPE, 'relay connection error', { message: err.message });
      this.lastError = err.message.slice(0, 120);
    });
    wss.on('message', (data) => this.onMessage(data));
    // 主动 ping 的回包（relay 对 ping 自动 pong）：活性判定数据源。
    wss.on('pong', () => {
      this.lastRelayPong = Date.now();
    });
    this.lastRelayPong = Date.now();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private scheduleReconnect(): void {
    if (this.disposed || !this.enabled()) return;
    this.clearReconnectTimer();
    const base = this.replacedBackoff ? REPLACED_BACKOFF_MS : Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.reconnectAttempt);
    const jitter = base * (0.8 + Math.random() * 0.4);
    this.reconnectAttempt += 1;
    log.info(SCOPE, 'reconnect scheduled', { attempt: this.reconnectAttempt, delayMs: Math.round(jitter) });
    this.pushStatus();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, jitter);
  }

  private onOpen(): void {
    log.info(SCOPE, 'relay connected');
    this.connected = true;
    this.connectedAt = Date.now();
    // 注意：不在此处清 replacedBackoff / reconnectAttempt —— relay 对坏密钥的
    // 拒绝是「先完成握手再 close(4003)」，open 事件照常触发；若在这里重置，
    // 密钥错误会退化成 ~2s 一次的紧循环（实测 6 分钟锤出 201 次）。
    // 清零时机移到 onClose：连接存活超过 HEALTHY_SESSION_MS 才视为真正健康。
    this.lastError = undefined;
    // 重连后所有旧 conn 状态失效；手机收到 relay.peerConnected 会重新 auth。
    this.clearConns();
    this.startKeepalive();
    this.pushStatus();
  }

  /** 应用层活性检测：睡眠/断网后的半开 TCP 不会自己触发 close，
   *  60s 无 pong 即 terminate 走 onClose 重连，不等 OS 超时。 */
  private startKeepalive(): void {
    this.stopKeepalive();
    this.keepaliveTimer = setInterval(() => {
      const ws = this.wss;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastRelayPong > KEEPALIVE_DEAD_MS) {
        log.warn(SCOPE, 'relay connection dead (no pong), reconnecting');
        try {
          ws.terminate();
        } catch {
          /* onClose 兜底 */
        }
        return;
      }
      try {
        ws.ping();
      } catch {
        /* 发送失败走 error/close 路径 */
      }
    }, KEEPALIVE_INTERVAL_MS);
    this.keepaliveTimer.unref();
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = undefined;
  }

  private onClose(code: number, reason: string): void {
    if (!this.wss) return;
    const livedMs = Date.now() - this.connectedAt;
    log.info(SCOPE, 'relay closed', { code, livedMs, replaced: code === 4001 && reason.includes('replaced') });
    this.wss = undefined;
    this.connected = false;
    this.stopKeepalive();
    this.clearConns();
    // 健康长连接：清退避特例与计数，恢复正常指数曲线起点。
    if (livedMs > HEALTHY_SESSION_MS) {
      this.replacedBackoff = false;
      this.reconnectAttempt = 0;
    }
    // 握手即被拒（4003 密钥错 / 4000 参数错）：固定 30s 档慢速重试，
    // 并把原因顶到设置页 —— 用户需要去同步 VPS env，而不是看它疯狂重试。
    if (code === 4003 || code === 4000) {
      this.replacedBackoff = true;
      this.lastError =
        code === 4003 ? 'host secret rejected by relay — 请核对 VPS /etc/relay.env 与设置页 Secret 是否一致' : 'relay rejected host params';
      this.pushStatus();
    }
    if (this.disposed) return;
    // 同 hostId 被新连接顶替 → 固定 30s 起步，避免双实例互相抢位。
    if (code === 4001 && reason.includes('replaced')) {
      this.replacedBackoff = true;
      this.lastError = 'replaced by another host connection';
    }
    this.scheduleReconnect();
  }

  private disconnect(): void {
    this.clearReconnectTimer();
    const wss = this.wss;
    this.wss = undefined;
    this.connected = false;
    if (wss) {
      wss.removeAllListeners();
      try {
        wss.close();
      } catch {
        /* already gone */
      }
    }
  }

  /** 设置变更后调用：断开 → 按新配置决定是否重连；禁用时清空全部状态。 */
  updateConfig(): void {
    this.disconnect();
    this.clearConns();
    this.runtimeCache.clear();
    this.runtimePushedJson.clear();
    for (const t of this.turnEndedTimers.values()) clearTimeout(t);
    this.turnEndedTimers.clear();
    if (!this.enabled()) {
      this.tracker.reconcile([]);
      this.reconnectAttempt = 0;
    }
    if (this.enabled()) this.connect();
    this.pushStatus();
  }

  dispose(): void {
    this.disposed = true;
    this.disconnect();
    this.stopKeepalive();
    powerMonitor.off('resume', this.onPowerWake);
    powerMonitor.off('unlock-screen', this.onPowerWake);
    for (const [sid, buf] of this.streamBuffers) clearTimeout(buf.timer);
    this.streamBuffers.clear();
    this.clearConns();
    if (this.eventTimer) clearTimeout(this.eventTimer);
    if (this.updatedTimer) clearTimeout(this.updatedTimer);
    if (this.listChangedTimer) clearTimeout(this.listChangedTimer);
    for (const t of this.turnEndedTimers.values()) clearTimeout(t);
    this.turnEndedTimers.clear();
    this.eventQueue = [];
    log.info(SCOPE, 'disposed');
  }

  // ------------------------------------------------------------ conn state

  private clearConns(): void {
    for (const conn of this.conns.values()) {
      if (conn.unauthTimer) clearTimeout(conn.unauthTimer);
    }
    this.conns.clear();
  }

  private ensureConn(connId: string): ConnState {
    let conn = this.conns.get(connId);
    if (!conn) {
      conn = {
        connId,
        authed: false,
        authFailures: 0,
        lastSeenAt: Date.now(),
        rate: { tokens: RATE_BURST, lastAt: Date.now(), overLimitStreak: 0 },
      };
      this.conns.set(connId, conn);
      this.startUnauthTimer(conn);
    }
    return conn;
  }

  private startUnauthTimer(conn: ConnState): void {
    if (conn.authed) return;
    if (conn.unauthTimer) clearTimeout(conn.unauthTimer);
    conn.unauthTimer = setTimeout(() => {
      if (this.conns.get(conn.connId) === conn && !conn.authed) {
        log.info(SCOPE, 'unauth conn timeout, closing', { conn: conn.connId });
        this.closeClient(conn.connId);
      }
    }, UNAUTH_TIMEOUT_MS);
  }

  /** 经 relay 管理帧让 relay 关闭指定 client（host 唯一管理帧）。 */
  private closeClient(connId: string): void {
    const conn = this.conns.get(connId);
    if (conn?.unauthTimer) clearTimeout(conn.unauthTimer);
    this.conns.delete(connId);
    this.sendRaw({
      v: 1,
      relay: true,
      rpc: { jsonrpc: '2.0', method: 'relay.closeClient', params: { conn: connId } },
    });
  }

  private sendRaw(frame: RelayEnvelope): void {
    if (!this.wss || this.wss.readyState !== WebSocket.OPEN) return;
    try {
      this.wss.send(JSON.stringify(frame));
    } catch (err) {
      log.warn(SCOPE, 'send failed', undefined, err instanceof Error ? err : undefined);
    }
  }

  // -------------------------------------------------------------- messages

  private onMessage(data: WebSocket.RawData): void {
    this.lastRelayPong = Date.now(); // 任何入站帧都证明连接活着
    let frame: RelayEnvelope;
    try {
      frame = JSON.parse(String(data)) as RelayEnvelope;
    } catch {
      return;
    }
    if (!frame || frame.v !== 1 || !frame.rpc || typeof frame.rpc !== 'object') return;
    const rpcFrame = frame.rpc as { jsonrpc?: string; method?: unknown; id?: unknown; params?: unknown };

    if (frame.relay === true) {
      this.handleRelayControl(rpcFrame.method as string, rpcFrame.params);
      return;
    }
    if (typeof frame.conn !== 'string' || !this.conns.has(frame.conn)) return; // 未知 conn：丢弃
    void this.handleClientRpc(frame.conn, rpcFrame);
  }

  private handleRelayControl(method: string | undefined, params: unknown): void {
    const p = (params ?? {}) as { role?: string; conn?: string; clients?: unknown };
    if (method === 'relay.peerConnected') {
      if (p.role === 'client' && typeof p.conn === 'string') {
        this.ensureConn(p.conn);
        log.info(SCOPE, 'client connected', { conn: p.conn });
      }
      return;
    }
    if (method === 'relay.peerSnapshot') {
      // host 上线/重连后下发现存 client 列表：重建 conn 表与未认证定时器
      //（已存在且已 auth 的状态保留）。
      if (Array.isArray(p.clients)) {
        for (const c of p.clients) {
          if (typeof c === 'string') this.ensureConn(c);
        }
        log.info(SCOPE, 'peer snapshot applied', { count: p.clients.length });
      }
      return;
    }
    if (method === 'relay.peerGone') {
      if (p.role === 'client' && typeof p.conn === 'string') {
        const conn = this.conns.get(p.conn);
        if (conn?.unauthTimer) clearTimeout(conn.unauthTimer);
        this.conns.delete(p.conn);
        log.info(SCOPE, 'client gone', { conn: p.conn });
      }
      return;
    }
  }

  private consumeRate(conn: ConnState): boolean {
    const now = Date.now();
    const refill = ((now - conn.rate.lastAt) / 1000) * RATE_REFILL_PER_SEC;
    conn.rate.tokens = Math.min(RATE_BURST, conn.rate.tokens + refill);
    conn.rate.lastAt = now;
    if (conn.rate.tokens < 1) {
      conn.rate.overLimitStreak += 1;
      return false;
    }
    conn.rate.tokens -= 1;
    conn.rate.overLimitStreak = Math.max(0, conn.rate.overLimitStreak - 1);
    return true;
  }

  private async handleClientRpc(
    connId: string,
    rpc: { jsonrpc?: string; method?: unknown; id?: unknown; params?: unknown },
  ): Promise<void> {
    const conn = this.conns.get(connId);
    if (!conn) return;
    const id = typeof rpc.id === 'number' ? rpc.id : undefined;
    const method = typeof rpc.method === 'string' ? rpc.method : '';
    const params = (rpc.params ?? {}) as Record<string, unknown>;
    const started = Date.now();

    if (id === undefined) return; // 手机端不发事件帧；无法应答的帧直接忽略

    if (method === 'auth') {
      this.handleAuth(conn, id, params);
      return;
    }
    if (!conn.authed) {
      conn.authFailures += 1;
      log.info(SCOPE, 'unauth request rejected', { conn: connId, method });
      this.respondError(connId, id, 4001, 'unauthorized');
      if (conn.authFailures >= MAX_AUTH_FAILURES) {
        log.warn(SCOPE, 'too many auth failures, closing conn', { conn: connId });
        this.closeClient(connId);
      }
      return;
    }
    if (!this.consumeRate(conn)) {
      this.respondError(connId, id, 4029, 'rate_limited');
      if (conn.rate.overLimitStreak >= RATE_OVER_LIMIT_CLOSE) {
        log.warn(SCOPE, 'rate limit streak exceeded, closing conn', { conn: connId });
        this.closeClient(connId);
      }
      return;
    }
    const ctx: RpcCtx = { connId, deviceId: conn.deviceId!, deviceName: conn.deviceName };
    try {
      const result = await this.rpc.handle(method, params, ctx);
      this.respond(connId, id, result ?? {});
      log.info(SCOPE, 'rpc ok', { method, ms: Date.now() - started, conn: connId });
    } catch (err) {
      if (err instanceof RemoteError) {
        this.respondError(connId, id, err.code, err.message, err.data);
        log.info(SCOPE, 'rpc error', { method, code: err.code, ms: Date.now() - started, conn: connId });
      } else {
        log.error(SCOPE, 'rpc internal error', { method, ms: Date.now() - started, conn: connId }, err instanceof Error ? err : undefined);
        this.respondError(connId, id, -32603, 'internal_error');
      }
    }
  }

  private handleAuth(conn: ConnState, id: number, params: Record<string, unknown>): void {
    const fail = (code: number, message: string): void => {
      conn.authFailures += 1;
      this.respondError(conn.connId, id, code, message);
      log.info(SCOPE, 'auth failed', { conn: conn.connId, code });
      if (conn.authFailures >= MAX_AUTH_FAILURES) this.closeClient(conn.connId);
    };
    if (conn.authed) {
      this.respondError(conn.connId, id, -32600, 'already_authed');
      return;
    }
    const token = typeof params.token === 'string' ? params.token : '';
    const type = params.type === 'invite' ? 'invite' : params.type === 'device' ? 'device' : '';
    const deviceName = typeof params.deviceName === 'string' ? params.deviceName.slice(0, 64) : '';
    const protocolVersion = typeof params.protocolVersion === 'number' ? params.protocolVersion : NaN;
    if (!token || !type) {
      fail(4001, 'invalid_token');
      return;
    }
    if (protocolVersion !== REMOTE_PROTOCOL_VERSION) {
      this.respondError(conn.connId, id, -32001, 'version_mismatch');
      return;
    }
    let deviceId: string;
    let effectiveName: string;
    let deviceToken: string | undefined;
    if (type === 'invite') {
      try {
        const consumed = this.pairing.consumeInvite(token, deviceName || 'device');
        deviceId = consumed.deviceId;
        effectiveName = consumed.deviceName;
        deviceToken = consumed.token;
      } catch (err) {
        if (err instanceof RemoteError) {
          this.respondError(conn.connId, id, err.code, err.message);
          return;
        }
        fail(4001, err instanceof Error && err.message === 'invalid_invite' ? 'invalid_invite' : 'invalid_invite');
        return;
      }
    } else {
      const dev = this.registry.authenticate(token);
      if (!dev) {
        // 指纹 = sha256(token) 前 8 位（不可逆）：用于核对手机端持有令牌与台账是否同源。
        log.info(SCOPE, 'auth failed', {
          conn: conn.connId,
          code: 4001,
          kind: 'device',
          tokenFp: tokenFingerprint(token),
          knownDevices: this.registry.list().length,
        });
        fail(4001, 'invalid_token');
        return;
      }
      deviceId = dev.deviceId;
      effectiveName = dev.deviceName;
    }
    conn.authed = true;
    conn.deviceId = deviceId;
    conn.deviceName = effectiveName;
    conn.authFailures = 0;
    conn.lastSeenAt = Date.now();
    if (conn.unauthTimer) clearTimeout(conn.unauthTimer);
    conn.unauthTimer = undefined;
    this.registry.touchLastSeen(deviceId);
    // 同 deviceId 只保留最新 conn：旧 conn 收 device.replaced 后由 relay 关闭。
    for (const other of [...this.conns.values()]) {
      if (other !== conn && other.authed && other.deviceId === deviceId) {
        log.info(SCOPE, 'replacing older conn of same device', { conn: other.connId });
        this.pushTo(other.connId, 'device.replaced', {});
        this.closeClient(other.connId);
      }
    }
    log.info(SCOPE, 'auth ok', { conn: conn.connId, deviceId, invite: type === 'invite', tokenFp: tokenFingerprint(token) });
    this.respond(conn.connId, id, {
      ok: true,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      deviceId,
      deviceName: effectiveName,
      hostName: hostname(),
      appVersion: app.getVersion(),
      ...(deviceToken ? { deviceToken } : {}),
    });
  }

  // ------------------------------------------------------------- responses

  private respond(connId: string, id: number, result: unknown): void {
    this.sendRaw({ v: 1, conn: connId, rpc: { jsonrpc: '2.0', id, result } });
  }

  private respondError(connId: string, id: number, code: number, message: string, data?: unknown): void {
    this.sendRaw({ v: 1, conn: connId, rpc: { jsonrpc: '2.0', id, error: { code, message, data } } });
  }

  /** 广播事件：仅遍历 authed conn（未认证 conn 收不到业务事件）。 */
  push(method: string, params: unknown): void {
    if (!this.connected) return;
    for (const conn of this.conns.values()) {
      if (conn.authed) this.sendRaw({ v: 1, rpc: { jsonrpc: '2.0', method, params } });
    }
  }

  /** 单播事件：仅当目标 conn 已认证。 */
  pushTo(connId: string, method: string, params: unknown): void {
    const conn = this.conns.get(connId);
    if (!conn?.authed) return;
    this.sendRaw({ v: 1, conn: connId, rpc: { jsonrpc: '2.0', method, params } });
  }

  // ------------------------------------------------------- engine event tap

  /** engine:event 旁路（SessionManager flushBatch / Browser/Computer 直发点）。
   *  disabled 时直接 return（tap 常驻但零副作用）。 */
  ingestEngineEvents(batch: EngineEventEnvelope[]): void {
    if (this.disposed || !this.enabled()) return;
    try {
      for (const env of batch) this.ingestEnvelope(env);
    } catch (err) {
      log.warn(SCOPE, 'ingest failed', undefined, err instanceof Error ? err : undefined);
    }
  }

  private metaOf(sessionId: string): SessionMeta | undefined {
    return this.deps.sessions.list().find((m) => m.id === sessionId);
  }

  private ingestEnvelope(env: EngineEventEnvelope): void {
    const ev = env.event;
    const meta = this.metaOf(env.sessionId);
    switch (ev.type) {
      case 'models.update':
        if (meta) {
          this.runtimeFor(meta).models = { current: ev.current, available: ev.available };
          this.pushRuntime(meta);
        }
        break;
      case 'thinking.update':
        if (meta) {
          this.runtimeFor(meta).thinking = { current: ev.current, available: ev.available };
          this.pushRuntime(meta);
        }
        break;
      case 'modes.update':
        if (meta) {
          this.runtimeFor(meta).modes = { current: ev.current, available: ev.available, planMode: ev.planMode };
          // opencode plan_exit 的 planDocument 卡随退出计划模式解除。
          if (ev.planMode === false) {
            const removed = this.tracker.clearPlanDocument(meta.id);
            if (removed) this.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
          }
          this.pushRuntime(meta);
        }
        break;
      case 'session.meta': {
        if (!meta) break;
        // modelId/effort/capabilities/kimiChannel 变化：缓存缺省字段本就以最新
        // meta 兜底，这里只重推（JSON 去重防刷屏）；models/modes 的事件喂值保留。
        const keys = ['modelId', 'effort', 'capabilities', 'kimiChannel'] as const;
        if (keys.some((k) => k in ev.patch)) {
          const cached = this.runtimeCache.get(meta.id);
          if (cached?.models && typeof ev.patch.modelId === 'string') cached.models.current = ev.patch.modelId;
          this.pushRuntime(meta);
        }
        break;
      }
      case 'turn.ended': {
        // 清掉本回合残留审批并补发 resolved（正常应答路径已移除的不会重复推）。
        for (const removed of this.tracker.clearSession(env.sessionId)) {
          this.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
        }
        // 冲刷流式尾巴并结束该会话的实时回显（整页 refetch 收口最终态）。
        const sb = this.streamBuffers.get(env.sessionId);
        if (sb) {
          if (sb.chunks.length > 0) this.flushStream(env.sessionId, sb);
          clearTimeout(sb.timer);
          this.streamBuffers.delete(env.sessionId);
        }
        this.markUpdated(env.sessionId);
        this.scheduleTurnEnded(env.sessionId, ev.turnId);
        break;
      }
      case 'turn.started':
        this.markUpdated(env.sessionId);
        break;
      case 'session.status':
        this.markUpdated(env.sessionId);
        break;
      case 'error':
        this.markUpdated(env.sessionId);
        break;
      case 'permission.request': {
        const card = this.tracker.add(meta, env);
        if (card) this.push('approval.new', card);
        break;
      }
      case 'permission.resolved': {
        const optionId = Array.isArray(ev.optionId) ? undefined : ev.optionId;
        const removed = this.tracker.remove(env.sessionId, ev.requestId);
        if (removed) this.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId, optionId });
        break;
      }
      case 'plan.document': {
        const card = this.tracker.addPlanDocument(meta, ev.questionRequestId, ev.text);
        if (card) this.push('approval.new', card);
        break;
      }
      case 'session.dispatching':
        this.push('session.dispatching', { sessionId: env.sessionId, active: ev.active });
        break;
      case 'text.delta':
        // 实时回显：仅可见会话、攒批节流推增量（规格 MVP 曾排除，应用户要求补充）。
        if (meta && isRemoteVisible(meta)) this.noteStreamDelta(env.sessionId, ev.turnId, ev.text);
        break;
      case 'session.contextLost':
        // 不推给手机；只清审批残留。
        for (const removed of this.tracker.clearSession(env.sessionId)) {
          this.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
        }
        break;
      default:
        break; // 明确丢弃（MVP）：text.delta/tool.upsert/plan.update 等
    }
  }

  /** runtime 视图缓存句柄：miss 时建骨架（models/modes 由 meta 兜底）。 */
  runtimeFor(meta: SessionMeta): Partial<SessionRuntimeView> {
    let cached = this.runtimeCache.get(meta.id);
    if (!cached) {
      cached = {};
      this.runtimeCache.set(meta.id, cached);
    }
    return cached;
  }

  /** 完整视图：优先级 = 事件喂的缓存 > SessionManager 快照 > meta 兜底。
   *  models.available 过滤设置页隐藏黑名单（opencode/omp/antigravity，同桌面
   *  渲染层选择器口径；当前模型始终保留）。thinking 另有目录兜底。 */
  buildRuntimeView(meta: SessionMeta): SessionRuntimeView {
    const c = this.runtimeCache.get(meta.id) ?? {};
    const snap = this.deps.sessions.remoteRuntimeSnapshot(meta.id);
    const rawModels = c.models ?? snap?.models ?? { current: meta.modelId, available: [meta.modelId] };
    const models = { ...rawModels, available: this.filterHiddenModels(meta, rawModels.available) };
    let thinking = c.thinking ?? snap?.thinking;
    if (!thinking && meta.effort != null) {
      // 目录兜底（codex/kimi 等不发 thinking.update 的引擎）：有档位才出选择器。
      const efforts = this.thinkingFallbacks.get(`${meta.engine}|${meta.modelId}`);
      if (efforts?.length) {
        thinking = { current: meta.effort, available: efforts.includes(meta.effort) ? efforts : [meta.effort, ...efforts] };
      }
    }
    return {
      models,
      thinking,
      modes: c.modes ?? snap?.modes ?? { current: meta.permissionMode, available: [meta.permissionMode], planMode: meta.planMode },
      capabilities: c.capabilities ?? meta.capabilities,
      kimiChannel: c.kimiChannel ?? meta.kimiChannel,
    };
  }

  /** 设置页隐藏模型黑名单过滤（与桌面 Composer/OpencodeModelPicker 同口径）。 */
  private filterHiddenModels(meta: SessionMeta, available: string[]): string[] {
    const s = this.deps.settings.get();
    const hidden =
      meta.engine === 'antigravity'
        ? (s.antigravityHiddenModels ?? [])
        : meta.engine === 'omp'
          ? (s.ompHiddenModels ?? [])
          : meta.engine === 'opencode'
            ? (s.opencodeHiddenModels ?? [])
            : [];
    if (hidden.length === 0) return available;
    return available.filter((m) => m === meta.modelId || !hidden.includes(m));
  }

  /** 引擎目录兜底的思考档位表（`${engine}|${modelId}` → efforts）。 */
  private readonly thinkingFallbacks = new Map<string, string[]>();

  /** rpcHandler 目录水合结果落位（sync 读取方为 buildRuntimeView）。 */
  setThinkingFallback(engine: string, modelId: string, efforts: string[]): void {
    if (efforts.length > 0) this.thinkingFallbacks.set(`${engine}|${modelId}`, efforts);
  }

  private pushRuntime(meta: SessionMeta): void {
    const view = this.buildRuntimeView(meta);
    const json = JSON.stringify(view);
    if (this.runtimePushedJson.get(meta.id) === json) return;
    this.runtimePushedJson.set(meta.id, json);
    this.push('session.runtime', { sessionId: meta.id, runtime: view });
  }

  /** RPC 配置类写动作（setModel/setEffort/setMode/setPlanMode）后刷新推送。 */
  pushRuntimeFor(sessionId: string): void {
    const meta = this.metaOf(sessionId);
    if (meta && isRemoteVisible(meta)) this.pushRuntime(meta);
  }

  /** 设备撤销：在线 conn 立即单播 device.revoked 并经 relay 关闭。 */
  notifyRevoked(deviceId: string): void {
    for (const conn of [...this.conns.values()]) {
      if (conn.authed && conn.deviceId === deviceId) {
        this.pushTo(conn.connId, 'device.revoked', {});
        log.info(SCOPE, 'revoked device conn closed', { conn: conn.connId });
        this.closeClient(conn.connId);
      }
    }
  }

  // ------------------------------------------------------- stream snapshot

  private noteStreamDelta(sessionId: string, turnId: number, text: string): void {
    if (!text) return;
    let buf = this.streamBuffers.get(sessionId);
    if (!buf || buf.turnId !== turnId) {
      // 新回合：冲刷上一回合尾巴后换新缓冲。
      if (buf && buf.chunks.length > 0) this.flushStream(sessionId, buf);
      if (buf?.timer) clearTimeout(buf.timer);
      buf = { turnId, chunks: [], timer: undefined };
      this.streamBuffers.set(sessionId, buf);
    }
    buf.chunks.push(text);
    buf.timer ??= setTimeout(() => {
      const cur = this.streamBuffers.get(sessionId);
      if (cur === buf && cur.chunks.length > 0) this.flushStream(sessionId, cur);
    }, STREAM_FLUSH_MS);
    if (buf.timer.unref) buf.timer.unref();
  }

  private flushStream(sessionId: string, buf: { turnId: number; chunks: string[]; timer?: NodeJS.Timeout }): void {
    const append = buf.chunks.join('');
    buf.chunks = [];
    if (buf.timer) clearTimeout(buf.timer);
    buf.timer = undefined;
    if (!append) return;
    this.push('session.stream', { sessionId, turnId: buf.turnId, append });
  }

  private markUpdated(sessionId: string): void {
    this.updatedPending.add(sessionId);
    if (!this.updatedTimer) {
      this.updatedTimer = setTimeout(() => {
        this.updatedTimer = undefined;
        const ids = [...this.updatedPending];
        this.updatedPending.clear();
        for (const id of ids) {
          const meta = this.metaOf(id);
          if (meta && isRemoteVisible(meta)) this.push('session.updated', toSummary(meta));
        }
      }, UPDATED_FLUSH_MS);
    }
  }

  private scheduleTurnEnded(sessionId: string, turnId: number): void {
    const prev = this.turnEndedTimers.get(sessionId);
    if (prev) clearTimeout(prev);
    this.turnEndedTimers.set(
      sessionId,
      setTimeout(() => {
        this.turnEndedTimers.delete(sessionId);
        const meta = this.metaOf(sessionId);
        if (meta && isRemoteVisible(meta)) this.push('session.turnEnded', { sessionId, turnId });
      }, TURN_ENDED_DELAY_MS),
    );
  }

  // ------------------------------------------------- notifications & metas

  /** NotificationCenter.push 回调：全量列表推送（disabled 零副作用）。 */
  handleNotificationsChanged(items: NotificationCenterItem[]): void {
    if (this.disposed || !this.enabled()) return;
    this.push('notification.updated', { items: items.map(toRemoteNotification) });
  }

  /** onMetasChanged 订阅入口：防抖后推 listChanged 并对账 tracker/缓存。 */
  scheduleListChanged(): void {
    if (this.disposed || !this.enabled()) return;
    if (this.listChangedTimer) return;
    this.listChangedTimer = setTimeout(() => {
      this.listChangedTimer = undefined;
      // 对账：删除不存在/不可见会话的审批残留与 runtime 缓存。
      const metas = this.deps.sessions.list();
      for (const removed of this.tracker.reconcile(metas)) {
        this.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
      }
      const alive = new Set(metas.map((m) => m.id));
      for (const id of [...this.runtimeCache.keys()]) {
        if (!alive.has(id)) {
          this.runtimeCache.delete(id);
          this.runtimePushedJson.delete(id);
        }
      }
      this.push('session.listChanged', { reason: 'metas' });
    }, LIST_CHANGED_DEBOUNCE_MS);
  }

  // ---------------------------------------------------------------- status

  statusView(): RemoteStatusView {
    const cfg = this.settings();
    return {
      enabled: cfg.enabled,
      connected: this.connected,
      relayUrl: cfg.relayUrl,
      hostId: cfg.hostId,
      hostSecretPresent: !!cfg.hostSecretEncrypted,
      devices: this.registry.list(),
      lastError: this.lastError,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      reconnectAttempt: this.connected ? 0 : this.reconnectAttempt,
      safeStorageAvailable: isSecretStorageAvailable(),
    };
  }

  /** renderer 状态推送（remote:status-changed）。 */
  pushStatus(): void {
    const win = this.getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isLoading()) return;
    win.webContents.send(IPC.remoteStatusChanged, this.statusView());
  }

  /** 引擎可用性查询（engine.listAvailable 数据源；10s 本地缓存）。 */
  async listEngines(force: boolean): Promise<EngineInfo[]> {
    return this.rpc.engineList(force);
  }
}

// ------------------------------------------------------------------ helpers

function toSummary(m: SessionMeta): SessionSummary {
  return {
    id: m.id,
    engine: m.engine,
    title: m.title,
    cwd: m.cwd,
    status: m.status,
    chatMode: m.chatMode,
    modelId: m.modelId,
    effort: m.effort,
    permissionMode: m.permissionMode,
    planMode: m.planMode,
    unread: m.unread,
    pinned: m.pinned,
    updatedAt: m.updatedAt,
    completedAt: m.completedAt,
    interrupted: m.interrupted ? { at: m.interrupted.at } : undefined,
  };
}

function toRemoteNotification(n: NotificationCenterItem): RemoteNotificationItem {
  return {
    id: n.id,
    sessionId: n.sessionId,
    kind: n.kind,
    title: n.title,
    body: n.body,
    createdAt: n.createdAt,
    read: n.read,
  };
}
