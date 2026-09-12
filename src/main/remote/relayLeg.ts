/**
 * RelayLeg — 到单个 relay 的一条出站连接（RemoteService 多归 multi-homing 的单位）。
 *
 * 每条腿独立维护：握手认证（Authorization: Bearer hostSecret）、指数退避重连、
 * 应用层 keepalive（半开 TCP 检测）、「健康会话」判定（坏密钥防紧循环）。
 * connId 的作用域仅在单腿内有效 —— 业务侧 conn 表以腿区分来源（见
 * RemoteService.ensureConn 的命名空间键），跨腿同 id 绝不互通。
 */

import WebSocket from 'ws';

import type { RelayEnvelope } from '@shared/remote';
import { log } from '../log/logger';

const SCOPE = 'remote';

/** 断线重连退避：1s→2s→4s→8s→16s 上限 30s（±20% jitter）。 */
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/** host 被顶替（同 hostId 双实例）时的固定起步退避。 */
const REPLACED_BACKOFF_MS = 30_000;
/** 存活超过该时长的连接才算「健康会话」：清退避特例与重连计数。
 *  relay 对坏密钥的拒绝是握手后 close(4003)，open 事件照常触发 ——
 *  若在 open 时清零计数，密钥错误会退化成 2s 级紧循环（实测踩坑）。 */
const HEALTHY_SESSION_MS = 60_000;
/** keepalive：主动 ping relay 的周期；超过该时长无任何 pong/入站数据判半开连接。
 *  睡眠/断网后 TCP 半开不会自动触发 close —— 没有应用层活性检测，唤醒后
 *  会长时间挂着「假在线」，手机端一直看不到 host 回来（实测反馈）。 */
const KEEPALIVE_INTERVAL_MS = 20_000;
const KEEPALIVE_DEAD_MS = 90_000;
const KEEPALIVE_STALL_TOLERANCE_MS = KEEPALIVE_INTERVAL_MS * 2;

export interface RelayLegCallbacks {
  /** 连接前取凭据；解密失败/配置缺失返回 undefined（fail closed，本腿保持离线）。 */
  resolveAuth: () => { hostId: string; secret: string } | undefined;
  /** 自定义 CA（内置局域网中继的自签证书）；返回 undefined 走默认证书库。 */
  resolveCa?: (url: string) => string | undefined;
  /** 是否还应保持连接（service 未 dispose 且远程已启用）。 */
  alive: () => boolean;
  /** 业务/控制帧入口（pong 活性已在腿内刷新）。 */
  onMessage: (leg: RelayLeg, data: WebSocket.RawData) => void;
  /** open 后回调：service 清该腿 conn 表（重连后旧 conn 全部失效）+ pushStatus。 */
  onOpen: (leg: RelayLeg) => void;
  /** close 后回调：service 清该腿 conn 表 + pushStatus（重连排程由腿自理）。 */
  onClose: (leg: RelayLeg) => void;
  /** 其余状态变化（重连排程/错误更新/凭据失败）→ pushStatus。 */
  onState: () => void;
}

export class RelayLeg {
  private ws?: WebSocket;
  connected = false;
  reconnectAttempt = 0;
  private replacedBackoff = false;
  private reconnectTimer?: NodeJS.Timeout;
  lastError?: string;
  /** keepalive 活性时间戳：收到 pong 或任何入站帧即刷新。 */
  private lastRelayPong = 0;
  private lastKeepaliveTickAt = 0;
  private keepaliveTimer?: NodeJS.Timeout;
  /** 当前连接的建立时刻（onOpen）；用于 onClose 判定会话是否健康存活过。 */
  private connectedAt = 0;

  constructor(
    readonly url: string,
    /** 日志/conn 命名空间用的短标签（r0/r1…，按创建序；同一 URL 重用同腿不变）。 */
    readonly tag: string,
    private readonly cb: RelayLegCallbacks,
  ) {}

  connect(): void {
    if (!this.cb.alive() || this.ws) return;
    const auth = this.cb.resolveAuth();
    if (!auth) {
      // fail closed：secret 解不开绝不回退明文/明文存储。
      this.lastError = 'host secret unavailable';
      log.warn(SCOPE, 'host secret decrypt failed; leg stays offline', { leg: this.tag });
      this.cb.onState();
      return;
    }
    let url: URL;
    try {
      url = new URL(this.url);
    } catch {
      this.lastError = 'invalid relay url';
      log.warn(SCOPE, 'invalid relay url; leg stays offline', { leg: this.tag, relayUrl: this.url });
      this.cb.onState();
      return;
    }
    if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
      this.lastError = 'invalid relay url scheme';
      this.cb.onState();
      return;
    }
    url.searchParams.set('role', 'host');
    url.searchParams.set('id', auth.hostId.toLowerCase());
    // 内置局域网中继的自签证书：CA 即证书本体，逐腿注入（默认证书库不含它）。
    const ca = this.cb.resolveCa?.(this.url);
    const ws = new WebSocket(url.toString(), {
      headers: { Authorization: `Bearer ${auth.secret}` },
      handshakeTimeout: 10_000,
      maxPayload: 8 * 1024 * 1024,
      ...(ca ? { ca } : {}),
      // 与 relay 侧配置对齐（resources/relay-server/relay.js）：JSON 业务帧压缩省手机流量；
      // 双端 noContextTakeover 不保留压缩上下文。浏览器 client 自动协商、无需配置。
      perMessageDeflate: { serverNoContextTakeover: true, clientNoContextTakeover: true, threshold: 1024 },
    });
    this.ws = ws;
    this.connectedAt = Date.now();
    ws.on('open', () => this.onOpen());
    ws.on('close', (code, reason) => this.onClose(code, reason.toString('utf8')));
    ws.on('error', (err) => {
      log.warn(SCOPE, 'relay connection error', { leg: this.tag, message: err.message });
      this.lastError = err.message.slice(0, 120);
    });
    ws.on('message', (data) => {
      this.lastRelayPong = Date.now(); // 任何入站帧都证明连接活着
      this.cb.onMessage(this, data);
    });
    // 主动 ping 的回包（relay 对 ping 自动 pong）：活性判定数据源。
    ws.on('pong', () => {
      this.lastRelayPong = Date.now();
    });
    this.lastRelayPong = Date.now();
  }

  /** 发送一帧；连接不在 OPEN 时静默丢弃（与单腿时代 sendRaw 语义一致）。 */
  sendRaw(frame: RelayEnvelope): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(frame));
    } catch (err) {
      log.warn(SCOPE, 'send failed', { leg: this.tag }, err instanceof Error ? err : undefined);
    }
  }

  /** 发送二进制帧（screencast 画面）：不压缩（JPEG 不可压，省 e2-micro CPU）。 */
  sendBinary(buf: Buffer): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(buf, { binary: true, compress: false });
    } catch (err) {
      log.warn(SCOPE, 'binary send failed', { leg: this.tag }, err instanceof Error ? err : undefined);
    }
  }

  /** 系统唤醒/解锁：无连接立即连（清掉睡眠期间排队的退避）；半开连接判死重连。 */
  checkWake(): void {
    if (!this.cb.alive()) return;
    const ws = this.ws;
    if (!ws) {
      this.clearReconnectTimer();
      this.reconnectAttempt = 0;
      this.connect();
      return;
    }
    if (Date.now() - this.lastRelayPong > KEEPALIVE_INTERVAL_MS + KEEPALIVE_DEAD_MS / 2) {
      log.warn(SCOPE, 'stale relay socket after wake, forcing reconnect', { leg: this.tag });
      try {
        ws.terminate(); // onClose → scheduleReconnect
      } catch {
        /* onClose 兜底 */
      }
    }
  }

  /** 停止并摘除连接（不移除状态视图字段；service 通常在删除腿后自行清 conn 表）。 */
  dispose(): void {
    this.clearReconnectTimer();
    this.stopKeepalive();
    const ws = this.ws;
    this.ws = undefined;
    this.connected = false;
    if (ws) {
      ws.removeAllListeners();
      try {
        ws.close();
      } catch {
        /* already gone */
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private scheduleReconnect(): void {
    if (!this.cb.alive()) return;
    this.clearReconnectTimer();
    const base = this.replacedBackoff ? REPLACED_BACKOFF_MS : Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.reconnectAttempt);
    const jitter = base * (0.8 + Math.random() * 0.4);
    this.reconnectAttempt += 1;
    log.info(SCOPE, 'reconnect scheduled', { leg: this.tag, attempt: this.reconnectAttempt, delayMs: Math.round(jitter) });
    this.cb.onState();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, jitter);
  }

  private onOpen(): void {
    log.info(SCOPE, 'relay connected', { leg: this.tag });
    this.connected = true;
    this.connectedAt = Date.now();
    // 注意：不在此处清 replacedBackoff / reconnectAttempt —— relay 对坏密钥的
    // 拒绝是「先完成握手再 close(4003)」，open 事件照常触发；若在这里重置，
    // 密钥错误会退化成 ~2s 一次的紧循环（实测 6 分钟锤出 201 次）。
    // 清零时机移到 onClose：连接存活超过 HEALTHY_SESSION_MS 才视为真正健康。
    this.lastError = undefined;
    this.startKeepalive();
    // 重连后该腿所有旧 conn 状态失效；手机收到 relay.peerConnected 会重新 auth。
    this.cb.onOpen(this);
  }

  /** 应用层活性检测：睡眠/断网后的半开 TCP 不会自己触发 close，
   *  60s 无 pong 即 terminate 走 onClose 重连，不等 OS 超时。 */
  private startKeepalive(): void {
    this.stopKeepalive();
    this.lastKeepaliveTickAt = Date.now();
    this.lastRelayPong = Date.now();
    this.keepaliveTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      const sinceTick = this.lastKeepaliveTickAt ? now - this.lastKeepaliveTickAt : KEEPALIVE_INTERVAL_MS;
      this.lastKeepaliveTickAt = now;
      if (now - this.lastRelayPong > KEEPALIVE_DEAD_MS) {
        if (sinceTick > KEEPALIVE_STALL_TOLERANCE_MS) {
          log.warn(SCOPE, 'keepalive stall: grace ping', { leg: this.tag });
          this.lastRelayPong = now - KEEPALIVE_DEAD_MS; // 下一个 tick 未收到任何帧即判死
          try {
            ws.ping();
          } catch {
            /* ignore */
          }
          return;
        }
        log.warn(SCOPE, 'relay connection dead (no pong), reconnecting', { leg: this.tag });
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
    if (!this.ws) return;
    const livedMs = Date.now() - this.connectedAt;
    log.info(SCOPE, 'relay closed', { leg: this.tag, code, livedMs, replaced: code === 4001 && reason.includes('replaced') });
    this.ws = undefined;
    this.connected = false;
    this.stopKeepalive();
    this.cb.onClose(this); // service 清该腿 conn 表
    // 健康长连接：清退避特例与计数，恢复正常指数曲线起点。
    if (livedMs > HEALTHY_SESSION_MS) {
      this.replacedBackoff = false;
      this.reconnectAttempt = 0;
    }
    // 握手即被拒（4003 密钥错 / 4000 参数错）：固定 30s 档慢速重试，
    // 并把原因顶到设置页 —— 用户需要去同步 relay env，而不是看它疯狂重试。
    if (code === 4003 || code === 4000) {
      this.replacedBackoff = true;
      this.lastError =
        code === 4003 ? 'host secret rejected by relay — 请核对 relay 的 RELAY_HOST_SECRET 与设置页 Secret 是否一致' : 'relay rejected host params';
      this.cb.onState();
    }
    if (!this.cb.alive()) return;
    // 同 hostId 被新连接顶替 → 固定 30s 起步，避免双实例互相抢位。
    if (code === 4001 && reason.includes('replaced')) {
      this.replacedBackoff = true;
      this.lastError = 'replaced by another host connection';
    }
    this.scheduleReconnect();
  }
}
