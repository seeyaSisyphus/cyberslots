/**
 * RpcClient — 浏览器 WebSocket 客户端（docs/远程控制实施规格.md §5.2）。
 *
 * 不感知 connId；断线/重连/重认证全部由 relay 控制帧驱动：
 *  - relay.peerConnected(role='host') → 重新 auth（作废旧在途响应）→ 全量刷新
 *  - relay.peerGone(role='host')     → 置 offline，主动 close 并进入重连
 *  - 关闭码 4001/4004/4029 只触发重连，绝不清 token（仅 auth RPC 的 4001 才清）
 */

import type { AuthResult, Envelope, RemoteScreencastFrame } from './protocol';
import { REMOTE_PROTOCOL_VERSION } from './protocol';
import { parseScreencastBinary } from './screencastBinary';

export type ClientState = 'disconnected' | 'connecting' | 'authenticating' | 'ready' | 'reconnecting';

const DEFAULT_TIMEOUT_MS = 20_000;
/** device.ping 间隔：keepalive 兼作首页延迟显示的数据源 —— 20s 足够新鲜，
 *  流量相对 relay 限速可忽略（比 60s 更频繁也降低 NAT 超时概率）。 */
const PING_INTERVAL_MS = 20_000;
/** 高延迟自愈：前台连续 HIGH_RTT_STRIKES 次 ping RTT 超此值 → 主动断开重连换路径。
 *  阈值与 ConnIndicator 黄线（1500ms）同口径。烂连接（relay 侧发送积压 / 路由劣化 /
 *  射频省电降级）只靠 keepalive 永远不死、RTT 持续挂在秒级不自愈；重连成本仅一次
 *  握手 + auth + 全量刷新。3 次 × 20s ≈ 60s 持续劣化才动手：大历史分页/附件传输途中
 *  的瞬时拥塞不误伤。 */
const HIGH_RTT_MS = 1_500;
const HIGH_RTT_STRIKES = 3;
const TIMEOUT_OVERRIDES: Record<string, number> = {
  // session.send 桌面已即时应答（prompt 后台投递、状态走事件推送）：只覆盖
  // 附件落盘 + 网络往返。缩短到 15s，响应丢失时手机端更快降级本机队列，
  // 同 nonce 去重保证不会重复投递。带附件的调用由 SessionPage 按 payload
  // 体积显式传入缩放后的超时（sendTimeoutMs），本值只兜底无附件调用。
  'session.send': 15_000,
  // 删除会话会级联清理定时任务/赛马/消息文件，给足磁盘与引擎清理时间。
  'session.delete': 120_000,
  'session.steerQueued': 120_000,
  'session.fork': 120_000,
  'session.forkToEngine': 120_000,
  // engineSwitchPlan 是纯测量（读历史估 token、解析目标窗口），无副作用也不 spawn
  // 引擎：比默认 20s 略宽 —— 长会话全量统计要遍历消息文件，慢链路下别误判超时，
  // 但也不能给 fork 级的 120s：预检失败即降级全量切，久等没有收益。
  'session.engineSwitchPlan': 30_000,
  // 压缩可能等完整 /compact 回合收尾（kimi/claude/omp），也可能提交即返回
  // （codex/KAP）；统一放宽到 180s，避免长回合被客户端误判超时。
  'session.compact': 180_000,
  'session.warmUp': 60_000,
  'session.setModel': 60_000,
  'session.setMode': 60_000,
  'session.setPlanMode': 60_000,
  'fs.tree': 30_000,
  'fs.read': 30_000,
  // 选区快照按需拉取：快照本体可能达数万字符，放宽到 30s。
  'session.selectionSnapshot': 30_000,
  'fs.gitStatus': 30_000,
  'fs.gitBase': 30_000,
  'session.changesList': 30_000,
  'session.changesDiff': 30_000,
  // worktree 合流：逐仓 merge / ff + 清理检出，git 操作给足磁盘时间。
  'worktree.mergeApply': 30_000,
  'worktree.mergeFinalize': 30_000,
  // 引擎目录：桌面侧要探 opencode/dsh 目录并 spawn `omp models --json`，
  // 冷启动实测可达 4–46s（20s 默认值会把设置页的模型/档位选择器砍成空表）。
  'engine.settingsCatalog': 60_000,
};

interface Listeners {
  state: Set<(state: ClientState) => void>;
  refresh: Set<() => void>;
  replaced: Set<() => void>;
  revoked: Set<() => void>;
  event: Set<(method: string, params: unknown) => void>;
  latency: Set<(ms: number | null) => void>;
  /** auth 成功响应携带的桌面中继候选列表（多归地址切换数据源）。 */
  relays: Set<(relays: string[]) => void>;
}

function deviceNameFromUA(): string {
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet';
  return 'Browser';
}

export class RpcClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private listeners: Listeners = { state: new Set(), refresh: new Set(), replaced: new Set(), revoked: new Set(), event: new Set(), latency: new Set(), relays: new Set() };
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private backoffMs = 1000;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private pingFailures = 0;
  private highRttStrikes = 0;
  private authGeneration = 0;

  state: ClientState = 'disconnected';
  /** 最近一次 device.ping 往返延迟（ms）；断线即 null。首页「已连接」旁显示。 */
  latencyMs: number | null = null;
  /** 连接目标（store 持久化值镜像）。 */
  relayUrl = '';
  hostId = '';
  token = '';
  deviceId = '';

  // ---------------------------------------------------------------- events

  onState(cb: (state: ClientState) => void): () => void {
    this.listeners.state.add(cb);
    return () => this.listeners.state.delete(cb);
  }
  onRefresh(cb: () => void): () => void {
    this.listeners.refresh.add(cb);
    return () => this.listeners.refresh.delete(cb);
  }
  onReplaced(cb: () => void): () => void {
    this.listeners.replaced.add(cb);
    return () => this.listeners.replaced.delete(cb);
  }
  onRevoked(cb: () => void): () => void {
    this.listeners.revoked.add(cb);
    return () => this.listeners.revoked.delete(cb);
  }
  /** 业务事件（approval.new / session.turnEnded / …）。 */
  onEvent(cb: (method: string, params: unknown) => void): () => void {
    this.listeners.event.add(cb);
    return () => this.listeners.event.delete(cb);
  }
  /** 延迟测量更新（device.ping RTT；断线 null）。 */
  onLatency(cb: (ms: number | null) => void): () => void {
    this.listeners.latency.add(cb);
    return () => this.listeners.latency.delete(cb);
  }
  /** auth 成功响应带来桌面中继候选列表时触发（多归地址切换数据源）。 */
  onRelays(cb: (relays: string[]) => void): () => void {
    this.listeners.relays.add(cb);
    return () => this.listeners.relays.delete(cb);
  }

  private emitRelays(relays: string[] | undefined): void {
    if (!relays || relays.length === 0) return;
    const clean = [...new Set(relays.filter((u) => typeof u === 'string' && !!u.trim()))];
    if (clean.length === 0) return;
    for (const cb of this.listeners.relays) cb(clean);
  }

  private setState(s: ClientState): void {
    if (this.state === s) return;
    this.state = s;
    for (const cb of this.listeners.state) cb(s);
  }

  // ------------------------------------------------------------ lifecycle

  configure(relayUrl: string, hostId: string, token: string, deviceId?: string): void {
    this.relayUrl = relayUrl.replace(/^http/, 'ws');
    this.hostId = hostId;
    this.token = token;
    this.deviceId = deviceId ?? this.deviceId;
  }

  connect(): void {
    if (!this.relayUrl || !this.hostId || this.ws) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.setState(this.token ? 'authenticating' : 'connecting');
    const sep = this.relayUrl.includes('?') ? '&' : '?';
    const ws = new WebSocket(`${this.relayUrl}${sep}role=client&id=${encodeURIComponent(this.hostId)}`);
    this.ws = ws;
    // 二进制帧（screencast 画面，去 base64 税）：要求 ArrayBuffer 交付（默认 Blob 会多一次异步读）。
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      this.backoffMs = 1000;
      this.pingFailures = 0;
      this.highRttStrikes = 0;
      if (this.token) void this.authenticate();
      else this.setState('connecting'); // 配对页等用户提交 invite
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') this.handleMessage(ev.data);
      else if (ev.data instanceof ArrayBuffer) this.handleBinary(ev.data);
    };
    ws.onclose = (ev) => {
      this.ws = null;
      this.stopPing();
      this.rejectAllPending('connection closed');
      this.setLatency(null);
      // 关闭码语义（规格 §3.8）：只触发重连，绝不清 token。
      this.setState('reconnecting');
      this.scheduleReconnect();
      void ev.code;
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
  }

  disconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.stopPing();
    this.setLatency(null);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.onmessage = null;
      ws.onopen = null;
      ws.onerror = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    this.rejectAllPending('client disconnected');
    this.setState('disconnected');
  }

  isConnected(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || !this.relayUrl) return;
    const delay = Math.min(30_000, this.backoffMs);
    this.backoffMs = Math.min(30_000, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  /** 前台恢复三通道：visibilitychange / pageshow(bfcache) / online。 */
  ensureForegroundConnection(): void {
    if (this.isConnected() && this.state === 'ready') {
      // 回前台 ready 态可能是僵尸 socket：系统挂起期间链路已被掐死但浏览器
      // 未派发 onclose（state 仍停在 ready）。直接广播刷新会让全部 RPC 在
      // 黑洞里各耗 20s 超时，ping 要 3 次失败（约 60s）才判死重连。先短超时
      // 探活：活着才广播全量刷新；死了立即重建连接。
      void this.probeAlive(3000).then((alive) => {
        if (!alive) {
          this.forceReconnect();
          return;
        }
        this.emitRefresh();
      });
      return;
    }
    if (this.ws) return; // connecting/authenticating 中
    this.backoffMs = 1000;
    this.connect();
  }

  /** 手动刷新等待连接就绪：达到 ready resolve(true)；超时仍未就绪 resolve(false)。 */
  waitReady(timeoutMs: number): Promise<boolean> {
    if (this.state === 'ready') return Promise.resolve(true);
    // mobile lib 止步 ES2022、无 Promise.withResolvers —— 经典 new Promise 写法，勿升级回去。
    let resolve!: (ready: boolean) => void;
    const promise = new Promise<boolean>((r) => {
      resolve = r;
    });
    const off = this.onState((s) => {
      if (s !== 'ready') return;
      clearTimeout(timer);
      off();
      resolve(true);
    });
    const timer = setTimeout(() => {
      off();
      resolve(false);
    }, timeoutMs);
    return promise;
  }

  /** 立即重建连接：清重连退避、丢弃当前（疑似僵尸/退避中的）socket、
   *  踢掉全部在途请求后重新建连。手动强刷与探活失败共用。 */
  forceReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.backoffMs = 1000;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      // 先摘 handlers 再 close：旧 socket 的 onclose 会异步派发，不摘会把
      // 新连接的 this.ws 置空、reject 全部新在途请求并打回 reconnecting。
      ws.onopen = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    this.rejectAllPending('connection reset');
    this.connect();
  }

  // ----------------------------------------------------------------- auth

  /** 用 invite 配对：成功返回并落库 token/deviceId。 */
  async pairWithInvite(invite: string, deviceName: string): Promise<AuthResult> {
    return this.pairWithAuthToken(invite.trim(), 'invite', deviceName);
  }

  /** 用一次性迁移票兑换新设备令牌（独立 PWA / 浏览器上下文导入）。 */
  async pairWithTransfer(ticket: string, deviceName: string): Promise<AuthResult> {
    return this.pairWithAuthToken(ticket.trim(), 'transfer', deviceName);
  }

  private async pairWithAuthToken(token: string, type: 'invite' | 'transfer', deviceName: string): Promise<AuthResult> {
    if (!this.isConnected()) throw new Error('not connected');
    const gen = ++this.authGeneration;
    const res = (await this.call(
      'auth',
      { token, type, deviceName, protocolVersion: REMOTE_PROTOCOL_VERSION },
      DEFAULT_TIMEOUT_MS,
    )) as AuthResult;
    if (gen !== this.authGeneration) throw new Error('stale auth response');
    this.token = res.deviceToken!;
    this.deviceId = res.deviceId;
    this.emitRelays(res.relays);
    this.setState('ready');
    this.startPing();
    return res;
  }

  private async authenticate(): Promise<void> {
    const gen = ++this.authGeneration;
    this.setState('authenticating');
    try {
      const res = (await this.call(
        'auth',
        { token: this.token, type: 'device', deviceName: deviceNameFromUA(), protocolVersion: REMOTE_PROTOCOL_VERSION },
        DEFAULT_TIMEOUT_MS,
      )) as AuthResult;
      if (gen !== this.authGeneration) return; // 已被 peerConnected 作废
      this.deviceId = res.deviceId;
      this.emitRelays(res.relays);
      this.setState('ready');
      this.startPing();
      this.emitRefresh();
    } catch (err) {
      const code = err instanceof RpcError ? err.code : 0;
      if (code === 4001 || code === -32001) {
        // token 失效/版本不匹配 → 清 token 回配对页（撤销后 socket 的 4001 close 不重复清）。
        this.clearToken();
        for (const cb of this.listeners.revoked) cb();
        return;
      }
      // 其它错误走 close 重连路径。
    }
  }

  clearToken(): void {
    this.token = '';
    this.deviceId = '';
  }

  private rejectAllPending(msg: string): void {
    for (const [, p] of [...this.pending]) {
      clearTimeout(p.timer);
      p.reject(new Error(msg));
    }
    this.pending.clear();
  }

  // -------------------------------------------------------------- messages

  /** 二进制帧入口：解析后复用事件通道下发 screencast.frame——JPEG 不进 base64，
   *  直接 Blob URL 上屏（overlay 双缓冲翻层时负责 revoke 旧 URL）。 */
  private handleBinary(buf: ArrayBuffer): void {
    const parsed = parseScreencastBinary(buf);
    if (!parsed) return;
    const blobUrl = URL.createObjectURL(new Blob([parsed.jpeg], { type: 'image/jpeg' }));
    const frame: RemoteScreencastFrame = { ...parsed.frame, data: blobUrl, blob: true };
    for (const cb of this.listeners.event) cb('screencast.frame', frame);
  }

  private handleMessage(raw: string): void {
    let frame: Envelope & { relay?: boolean };
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    // relay 控制帧（v1 + relay:true）。
    if ((frame as { relay?: boolean }).relay === true) {
      const rpc = frame.rpc as unknown as { method?: string; params?: Record<string, unknown> };
      const method = rpc.method ?? '';
      const params = rpc.params ?? {};
      if (method === 'relay.peerConnected' && params.role === 'host') {
        // host 重连：作废旧在途 auth 响应，重新认证后全量刷新。
        this.setState('authenticating');
        if (this.token) void this.authenticate();
      } else if (method === 'relay.peerGone' && params.role === 'host') {
        this.setState('reconnecting');
        try {
          this.ws?.close();
        } catch {
          /* ignore */
        }
      }
      return;
    }
    const rpc = frame.rpc;
    if (!rpc || rpc.jsonrpc !== '2.0') return;
    if ('id' in rpc && typeof rpc.id === 'number') {
      const p = this.pending.get(rpc.id);
      if (!p) return;
      this.pending.delete(rpc.id);
      clearTimeout(p.timer);
      const resp = rpc as Envelope['rpc'] extends infer _T ? { result?: unknown; error?: { code: number; message: string; data?: unknown } } : never;
      if (resp.error) p.reject(new RpcError(resp.error.code, resp.error.message, resp.error.data));
      else p.resolve(resp.result);
      return;
    }
    if ('method' in rpc && typeof rpc.method === 'string') {
      for (const cb of this.listeners.event) cb(rpc.method, rpc.params);
    }
  }

  // ------------------------------------------------------------------ rpc

  call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new RpcError(-32000, 'not connected'));
    const id = this.nextId++;
    const payload: Envelope = { v: 1, rpc: { jsonrpc: '2.0', id, method, params } };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(-32000, 'timeout'));
      }, timeoutMs ?? TIMEOUT_OVERRIDES[method] ?? DEFAULT_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error('send failed'));
      }
    });
  }

  // ----------------------------------------------------------- keepalive

  private setLatency(ms: number | null): void {
    if (this.latencyMs === ms) return;
    this.latencyMs = ms;
    for (const cb of this.listeners.latency) cb(ms);
  }

  /** 短超时探活（僵尸 socket 检测）：成功顺带清 ping 失败计数并刷新延迟
   *  显示；失败只返回 false、不累计 pingFailures（是否重建由调用方决定）。 */
  probeAlive(timeoutMs: number): Promise<boolean> {
    const t0 = performance.now();
    return this.call('device.ping', undefined, timeoutMs)
      .then(() => {
        this.pingFailures = 0;
        const rtt = Math.round(performance.now() - t0);
        this.setLatency(rtt);
        this.checkHighRtt(rtt);
        return true;
      })
      .catch(() => false);
  }

  /** 单次探测兼延迟测量：RTT 记入 latencyMs（首页「已连接 · Nms」数据源）。 */
  pingOnce(): Promise<void> {
    const t0 = performance.now();
    return this.call('device.ping')
      .then(() => {
        this.pingFailures = 0;
        const rtt = Math.round(performance.now() - t0);
        this.setLatency(rtt);
        this.checkHighRtt(rtt);
      })
      .catch(() => {
        this.pingFailures += 1;
        if (this.pingFailures >= 3) {
          // host 不可达：进入重连（不发业务请求由 ready 态判定兜底）。
          this.setState('reconnecting');
          try {
            this.ws?.close();
          } catch {
            /* ignore */
          }
        }
      });
  }

  /** 高延迟自愈：仅前台计数（后台射频休眠天然高 RTT，不值得为此换连接）；
   *  连续超限主动断开，走 onclose 统一重连路径 —— 与 ping 连续失败同策略。 */
  private checkHighRtt(rtt: number): void {
    if (document.visibilityState === 'visible' && rtt > HIGH_RTT_MS) {
      this.highRttStrikes += 1;
      if (this.highRttStrikes >= HIGH_RTT_STRIKES) {
        this.highRttStrikes = 0;
        this.setState('reconnecting');
        try {
          this.ws?.close();
        } catch {
          /* ignore */
        }
      }
    } else {
      this.highRttStrikes = 0;
    }
  }

  private startPing(): void {
    this.stopPing();
    void this.pingOnce(); // 连接即测一次，首页立刻有数（不等首个间隔）
    this.pingTimer = setInterval(() => void this.pingOnce(), PING_INTERVAL_MS);
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  private emitRefresh(): void {
    for (const cb of this.listeners.refresh) cb();
  }
}

export class RpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}
