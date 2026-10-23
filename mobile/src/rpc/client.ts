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
import { BOOT_MARKS } from '@shared/bootTrace';
import { MOBILE_FRAME_MAX_BYTES, utf8ByteLength } from '@shared/mobileImagePolicy';
import { mark } from '../log/bootTrace';

export type ClientState = 'disconnected' | 'connecting' | 'authenticating' | 'ready' | 'reconnecting';

/** 重连触发原因（观测用）：关闭码只能说明「怎么断的」，这个字段说明「谁先动的手」。 */
export type ReconnectCause =
  | 'ping-fail' // 前台连续 3 次 ping 失败 → 客户端判死重连
  | 'high-rtt' // 前台连续 3 次 RTT 超阈 → 客户端判死重连
  | 'probe-dead' // 回前台短超时探活判死（僵尸 socket）→ 客户端判死重连
  | 'host-gone' // relay 通知 host 已下线 → 客户端主动断开重连
  | null; // 对端/网络断开（未标记：onclose 直接到达）

const DEFAULT_TIMEOUT_MS = 20_000;
/** device.ping 间隔：keepalive 兼作首页延迟显示的数据源 —— 20s 足够新鲜，
 *  流量相对 relay 限速可忽略（比 60s 更频繁也降低 NAT 超时概率）。 */
const PING_INTERVAL_MS = 20_000;
/** 手机侧观测上报（device.report）：
 *  手机才知道自己的 RTT 序列与重连原因，而这些正是「局域网延迟高/不稳」排查时
 *  唯一缺失的一环 —— 桌面侧只能看到连接断开，看不到断开前的抖动曲线。
 *  上报节流：至少间隔 5 分钟**且**窗口内有异常（高 RTT / 断连 / 超时）才发，
 *  全绿则只在满 10 分钟时补一条心跳 —— 观测本身绝不能变成新的流量源。 */
const REPORT_MIN_INTERVAL_MS = 5 * 60_000;
const REPORT_HEARTBEAT_MS = 10 * 60_000;
/** 高延迟自愈：前台连续 HIGH_RTT_STRIKES 次 ping RTT 超此值 → 主动断开重连换路径。
 *  阈值与 ConnIndicator 黄线（1500ms）同口径。烂连接（relay 侧发送积压 / 路由劣化 /
 *  射频省电降级）只靠 keepalive 永远不死、RTT 持续挂在秒级不自愈；重连成本仅一次
 *  握手 + auth + 全量刷新。3 次 × 20s ≈ 60s 持续劣化才动手：大历史分页/附件传输途中
 *  的瞬时拥塞不误伤。 */
const HIGH_RTT_MS = 1_500;
const HIGH_RTT_STRIKES = 3;
/** 「严重超阈」线：命中一次即可按 HIGH_RTT_STRIKES 连击断连（见 checkHighRtt）。
 *  取 HIGH_RTT_MS 的两倍 —— 远链路底噪 100–300ms 时，单次 1.5s 更像毛刺，
 *  单次 3s 才像真的劣化。 */
const SEVERE_RTT_MS = 3_000;
/** 非严重（1.5–3s）持续劣化的连击上限：**必须有出口**。
 *  若只认「严重超阈」，稳定在 1.8s 的链路会永远不断连 —— 对 100ms 底噪的远链路
 *  那是 18× 劣化，属于「该换路径」，把该修的问题变成不修。但 3 连击就掐也确实过激
 *  （每次重连带走一整轮全量刷新），故给非严重路径一个更高的上限（≈120s）。
 *  两个出口取先到者：3 连击且命中过严重线，或 6 连击（不论是否严重）。 */
const HIGH_RTT_STRIKES_SLOW = 6;
/** 回前台僵尸 socket 探活的超时。3s 对 100ms 底噪的远链路偏紧（一次 GC 或
 *  大响应解析就能顶穿），误判会走 forceReconnect → 全量刷新 → 更多负载。
 *  放宽到 6s：僵尸 socket 的判死最多晚 3s，但误杀率显著下降。
 *  **两处调用点共用这个常量**（client 内部的回前台探活 + SessionPage 的 syncForeground），
 *  否则同一语义两套阈值。注意 SessionPage 另有一处 `probeAlive(1500)` 是**首屏
 *  低延迟采样**，语义不同（决定走不走整段加载），不要跟着改。 */
const PROBE_ALIVE_TIMEOUT_MS = 6_000;
export { PROBE_ALIVE_TIMEOUT_MS };
const TIMEOUT_OVERRIDES: Record<string, number> = {
  // session.send 桌面已即时应答（prompt 后台投递、状态走事件推送）：只覆盖
  // 附件落盘 + 网络往返。缩短到 15s，响应丢失时手机端更快降级本机队列，
  // 同 nonce 去重保证不会重复投递。调用方按 payload 体积显式传入缩放后的
  // 超时（sendTimeoutMs：附件 + **文本**，长文同样计入），本值只兜底无载荷调用。
  'session.send': 15_000,
  // 删除会话会级联清理定时任务/赛马/消息文件，给足磁盘与引擎清理时间。
  'session.delete': 120_000,
  // 技能提案保存要写 SKILL.md、登记注册表并逐目标投影（多次磁盘 IO + 目录复制）；
  // 慢链路/机械盘上别让 20s 默认值把已完成写盘误报成超时（幂等，重试安全）。
  'skill.proposalSave': 120_000,
  // 状态查询只读，但 discovered 目标要扫技能目录；给 30s 余量，避免慢盘误报超时。
  'skill.proposalStatus': 30_000,
  'session.steerQueued': 120_000,
  'session.cancelSteer': 30_000,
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
  // 单独取消后台子代理：引擎侧硬杀 + 等待 tombstone 落盘，给足余量（默认 20s 偏紧）。
  'session.cancelSubagents': 65_000,
  'session.setMode': 60_000,
  'session.setPlanMode': 60_000,
  // 开关塔：开塔前主进程要跑两道 git 前置校验（各 8s 上限）+ 引擎 agent_config
  // 下发，默认 20s 在慢链路/大仓库下会被误判超时 —— 与 setPlanMode 同档。
  'session.setTower': 60_000,
  // 收件箱：一次最多回 50 条消息**全文**（单条可达数 KB，整包可能数百 KB），
  // 慢链路下别误判超时；纯读盘无副作用，重试代价低。
  'session.towerInbox': 30_000,
  // 手动刷新塔看板：纯读一次 state.json（无 git 子进程），与收件箱同档。
  'session.towerSnapshot': 30_000,
  'fs.tree': 30_000,
  'fs.read': 30_000,
  // 相对引用解析：直拼不中会走工作区全树模糊定位（限深 10），与 fs.read 同档。
  'fs.resolve': 30_000,
  // 失效探针：单次 stat，给足网络抖动余量即可（同 read 档的一半）。
  'fs.exists': 15_000,
  // 选区快照按需拉取：快照本体可能达数万字符，放宽到 30s。
  'session.selectionSnapshot': 30_000,
  // 工具卡大正文按需拉取（展开时）：单条 shell 输出可达 MB 级，与快照同档。
  'session.messageBody': 30_000,
  // Workflow 子代理转录（展开执行过程时）：读盘 + 尾部窗口，同档放宽。
  'session.workflowTranscript': 30_000,
  // 赛马泳道同款（角色会话带 raceId，会话面守卫会拒 → 单独一条）。
  'race.messageBody': 30_000,
  // 泳道内 Workflow 子代理转录（同 race.messageBody 的信任边界与耗时档）。
  'race.workflowTranscript': 30_000,
  'fs.gitStatus': 30_000,
  'fs.gitBase': 30_000,
  'session.changesList': 30_000,
  'session.changesDiff': 30_000,
  // worktree 合流全链路：precheck/classify 要在源仓跑 diff+status（慢机 + WAN 链路
  // 下 30s 是 git 子进程自身的超时上限，客户端必须更宽）；finalize/apply/quickCommit
  // 是 stash+merge+apply 多步串行 git 写操作，还会与影子 git 快照争 .git/index.lock
  // （实测 pendingSummary 被锁争用拖到 10–107s）——默认 20s 会把正常合流误判超时，
  // 手机端弹红条（服务端其实已成功，重试反而幂等重入）。
  'worktree.mergePrecheck': 60_000,
  'worktree.mergeApply': 120_000,
  'worktree.mergeAbort': 60_000,
  'worktree.mergeFinalize': 180_000,
  'worktree.mergeDispatch': 60_000,
  'worktree.pendingSummary': 120_000,
  'worktree.quickCommit': 120_000,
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
  /** 本轮连续超阈里是否出现过「严重超阈」（见 checkHighRtt 的判据）。 */
  private highRttSevere = false;
  /** 观测窗口（上报用）：RTT 序列与断开原因，窗口清空后重新累计。 */
  private obsRtts: number[] = [];
  private obsDisconnects: {
    code: number | undefined;
    livedMs: number;
    at: number;
    cause: ReconnectCause;
    /** 该连接存活期间 RTT 窗口的摘要（见 noteDisconnect 的说明）。 */
    rttMax?: number;
    rttP50?: number;
  }[] = [];
  private obsPingTimeouts = 0;
  private obsSince = Date.now();
  private obsLastSentAt = 0;
  /** 待归因的重连原因：客户端**主动**断开前设置，由随后的 onclose 消费。
   *  只有关闭码分不清「是我们自己判死重连，还是对端/网络断的」—— 而这两者的
   *  处置完全不同（前者说明判死阈值可能过敏，后者说明链路真有问题）。 */
  private pendingCause: ReconnectCause = null;
  /** 当前 socket 建立时刻（观测：断线时算存活时长；0 = 尚未 open）。 */
  private connectedAt = 0;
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
    const next = relayUrl.replace(/^http/, 'ws');
    // 换址即清观测窗口：换腿走的是 configure→disconnect→connect，**不经过 onclose**，
    // 所以 noteDisconnect 的清空覆盖不到这条路径。不清的话，下一份上报会用新腿的
    // relayHost 去标注旧腿的样本（实测到的「VPS 腿上出现 10ms」正是这么来的）。
    // 同址水合（重连/配对页重进）不清，避免把同一连接的样本误丢。
    if (next !== this.relayUrl) this.obsRtts = [];
    this.relayUrl = next;
    this.hostId = hostId;
    this.token = token;
    this.deviceId = deviceId ?? this.deviceId;
  }

  connect(): void {
    if (!this.relayUrl || !this.hostId || this.ws) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    // 记「打算连接」：这是区分「配对页从未打算连（正常）」与「打算连但连接没建起来
    // （真闪退）」的唯一依据。必须早于 ws_open —— 后者只在连接真的建起来时才有。
    mark(BOOT_MARKS.connectIntent);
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
      this.highRttSevere = false;
      this.connectedAt = Date.now();
      mark(BOOT_MARKS.wsOpen);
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
      // 观测：记这次断开的关闭码与存活时长（上报窗口用，见 maybeReportObs）。
      this.noteDisconnect(ev.code, this.connectedAt ? Date.now() - this.connectedAt : 0);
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
      void this.probeAlive(PROBE_ALIVE_TIMEOUT_MS).then((alive) => {
        if (!alive) {
          this.forceReconnect('probe-dead');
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
   *  踢掉全部在途请求后重新建连。手动强刷与探活失败共用。
   *  `cause` 仅用于观测归因（探活判死传 'probe-dead'）：这条路径**摘掉 handlers
   *  后 close，onclose 不会到达**，不显式记账就等于整条判死链在观测里不可见
   *  （锁屏僵尸 socket 正是它最常见的形态）。手动强刷不传 —— 那是用户主动行为，
   *  不是链路信号，记进去只会污染判读。 */
  forceReconnect(cause?: ReconnectCause): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.backoffMs = 1000;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      if (cause) this.noteDisconnect(undefined, this.connectedAt ? Date.now() - this.connectedAt : 0, cause);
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
      mark(BOOT_MARKS.authOk);
      this.startPing();
      mark(BOOT_MARKS.ready);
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
        this.pendingCause = 'host-gone';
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
        const wire = JSON.stringify(payload);
        // 完整帧安全闸（解压后字节数口径与 relay ⇄ host 的 32MiB 硬闸同源）：
        // 只分别校验文本与图片额度仍可能拼出越闸整帧（文本最坏 ~24MiB + 图片 7MiB），
        // 越闸不是干净报错而是 ws 1009 断连，故必须在 send 之前按真实 JSON 字节拒绝。
        const wireBytes = utf8ByteLength(wire);
        if (wireBytes > MOBILE_FRAME_MAX_BYTES) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new RpcError(-32602, 'frame_too_large', { bytes: wireBytes, limit: MOBILE_FRAME_MAX_BYTES }));
          return;
        }
        ws.send(wire);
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

  /** 记一次成功 RTT 并（按节流）上报观测窗口。 */
  private noteRtt(rtt: number): void {
    this.obsRtts.push(rtt);
    if (this.obsRtts.length > 500) this.obsRtts.shift(); // 兜底封顶（正常远达不到）
    this.maybeReportObs();
  }

  /** 记一次断开（含原因与寿命）并（按节流）上报。
   *  `cause` 显式给出时优先（主动重建路径没有 onclose 可消费标记）。
   *  同时复位 `connectedAt`：不复位会让连续两次主动重建后的「寿命」从第一次
   *  建连算起（虚高），上报里的 `livedMs` 就失去判读价值。
   *
   *  **先取 RTT 摘要、再清空窗口**：断线那一刻 `maybeReportObs` 会被
   *  `isConnected()` 挡回（onclose 已把 ws 置空），紧接着窗口被清 —— 于是
   *  「断开前那段 RTT」（恰恰是最有诊断价值的一段：抖动到多少才断的）会静默丢失，
   *  链路恢复后的上报只剩 `samples:0` + 一条 cause。把摘要随断开行带出去，
   *  既保住了证据，也让「哪次断开的抖动最凶」在日志里可聚合。
   *
   *  **清空窗口的理由**：不清会让一份上报横跨多个连接、甚至两条腿
   *  （实测见过 VPS 腿的上报里 `rttMin=10ms` —— 那是局域网腿的样本混进来了，
   *  以及 `windowMs` 达 7 小时而 `samples=2`）。跨连接的 RTT 不可比：链路、
   *  代理路径、甚至中继地址都可能换过，混在一起算出的分位与 min 会系统性失真，
   *  而排查恰恰依赖这些分位。样本在节流窗口内可能因此不被上报 —— 这是有意的
   *  取舍：**宁可少几个样本，也不要脏样本**（摘要已随断开行保留）。 */
  private noteDisconnect(code: number | undefined, livedMs: number, cause?: ReconnectCause): void {
    const rtts = this.obsRtts;
    const sorted = [...rtts].sort((a, b) => a - b);
    this.obsDisconnects.push({
      code,
      livedMs,
      at: Date.now(),
      cause: cause !== undefined ? cause : this.pendingCause,
      ...(rtts.length
        ? {
            rttMax: sorted[sorted.length - 1]!,
            rttP50: sorted[Math.floor(sorted.length * 0.5)]!,
          }
        : {}),
    });
    this.pendingCause = null; // 一次性：下一条 close 未标记即视为对端/网络断开
    this.connectedAt = 0;
    this.obsRtts = []; // 见上：跨连接的样本不可比
    if (this.obsDisconnects.length > 50) this.obsDisconnects.shift();
    this.maybeReportObs();
  }

  /** 上报节流：有异常 → 5 分钟一条；全绿 → 10 分钟一条心跳。
   *  上报失败静默（观测链路绝不能影响主链路）。 */
  private maybeReportObs(): void {
    const now = Date.now();
    const sinceLast = now - this.obsLastSentAt;
    if (sinceLast < REPORT_MIN_INTERVAL_MS) return;
    const hasAnomaly = this.obsDisconnects.length > 0 || this.obsPingTimeouts > 0 || this.highRttStrikes > 0;
    if (!hasAnomaly && sinceLast < REPORT_HEARTBEAT_MS) return;
    if (!this.isConnected()) return;
    const rtts = [...this.obsRtts];
    const sorted = [...rtts].sort((a, b) => a - b);
    const pick = (f: number): number | null => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))]! : null);
    const payload = {
      windowMs: now - this.obsSince,
      samples: rtts.length,
      // 样本所属腿（host 部分）：断线会清空窗口，所以一个窗口内的样本必然同腿。
      // 没有这个字段时，日志里 r0/r1 的样本无法区分，排查会把两条腿的分位混算。
      relayHost: (() => {
        try {
          return new URL(this.relayUrl).host;
        } catch {
          return '';
        }
      })(),
      rttMin: sorted.length ? sorted[0] : null,
      rttP50: pick(0.5),
      rttP90: pick(0.9),
      rttMax: sorted.length ? sorted[sorted.length - 1]! : null,
      over1500: rtts.filter((x) => x > 1_500).length,
      pingTimeouts: this.obsPingTimeouts,
      disconnects: this.obsDisconnects.length,
      // 断开原因只留最近 8 条（低基数：关闭码 + 寿命 + 触发方），便于聚合出「谁在关」
      reasons: this.obsDisconnects.slice(-8).map((d) => ({
        code: d.code ?? 0,
        livedMs: d.livedMs,
        cause: d.cause ?? 'remote',
        // 该连接存活期间的 RTT 摘要：断线那一刻窗口会被清空，这里是它唯一的出口
        ...(d.rttMax !== undefined ? { rttMax: d.rttMax, rttP50: d.rttP50 } : {}),
      })),
    };
    // 清窗口（无论发送成败）：否则失败会无限累积，下一次上报变成超大帧。
    this.obsRtts = [];
    this.obsDisconnects = [];
    this.obsPingTimeouts = 0;
    this.obsSince = now;
    this.obsLastSentAt = now;
    void this.call('device.report', payload).catch(() => undefined);
  }

  /** 短超时探活（僵尸 socket 检测）：成功顺带清 ping 失败计数并刷新延迟
   *  显示；失败只返回 false、不累计 pingFailures（是否重建由调用方决定）。
   *  失败仍计入观测窗口：探活是「客户端自己判死」的另一条入口，漏记会让上报
   *  里的 ping 超时数与实际不符（回前台判死是锁屏场景的典型形态）。 */
  probeAlive(timeoutMs: number): Promise<boolean> {
    const t0 = performance.now();
    return this.call('device.ping', undefined, timeoutMs)
      .then(() => {
        this.pingFailures = 0;
        const rtt = Math.round(performance.now() - t0);
        this.setLatency(rtt);
        this.noteRtt(rtt);
        this.checkHighRtt(rtt);
        // 成功也过一遍上报闸门：断开时 socket 已不可用，异常只能攒到「链路恢复后」
        // 才送得出去（探活判死那条尤其如此 —— 它发生在断开之前、送不出去）。
        // 心跳同理：只在失败路径调用会让「全绿 10 分钟一条」永远不可达。
        this.maybeReportObs();
        return true;
      })
      .catch(() => {
        this.obsPingTimeouts += 1;
        this.maybeReportObs();
        return false;
      });
  }

  /** 单次探测兼延迟测量：RTT 记入 latencyMs（首页「已连接 · Nms」数据源）。 */
  pingOnce(): Promise<void> {
    const t0 = performance.now();
    return this.call('device.ping')
      .then(() => {
        this.pingFailures = 0;
        const rtt = Math.round(performance.now() - t0);
        this.setLatency(rtt);
        this.noteRtt(rtt);
        this.checkHighRtt(rtt);
        // 成功路径也过上报闸门：异常窗口只能靠「链路活着」的时刻送出，而心跳
        // （全绿 10 分钟一条）更是只有在这里才可能触发 —— 只在失败路径调用等于
        // 让它永远不可达。闸门自带节流，不会变成新的流量源。
        this.maybeReportObs();
      })
      .catch(() => {
        this.pingFailures += 1;
        this.obsPingTimeouts += 1;
        this.maybeReportObs();
        if (this.pingFailures >= 3) {
          // 后台不因此重连：射频休眠/系统挂起期的 ping 失败是常态（与高延迟自愈同一条
          // 判断），而每次重连都会带走一整轮刷新。回前台由 ensureForegroundConnection 的
          // 短超时探活统一收口 —— 那里才分得清「僵尸 socket」与「真断了」。
          if (document.visibilityState !== 'visible') return;
          // host 不可达：进入重连（不发业务请求由 ready 态判定兜底）。
          this.pendingCause = 'ping-fail';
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
   *  连续超限主动断开，走 onclose 统一重连路径 —— 与 ping 连续失败同策略。
   *
   *  **单次毛刺必须被"连续"挡住**：一次卡顿（GC、大响应解析、屏幕点亮）就能把
   *  单次 RTT 顶到秒级，而 `ConnIndicator` 显示的正是这个单次值。若按单次判死，
   *  会把「本来只有几十毫秒底噪的链路」反复掐断 —— 每次重连都带走一整轮全量
   *  刷新，反而制造出更多超阈样本（自激回路）。
   *
   *  两个出口取先到者（见 HIGH_RTT_STRIKES / HIGH_RTT_STRIKES_SLOW）：
   *  - 3 连击 **且** 其中至少一次严重超阈（≥3s）→ 断连（明显劣化）；
   *  - 6 连击（不论严重与否）→ 断连（1.5–3s 的**持续**劣化同样要换路径，
   *    否则这条链路永远不自愈）。 */
  private checkHighRtt(rtt: number): void {
    if (document.visibilityState !== 'visible' || rtt <= HIGH_RTT_MS) {
      this.highRttStrikes = 0;
      this.highRttSevere = false;
      return;
    }
    this.highRttStrikes += 1;
    if (rtt >= SEVERE_RTT_MS) this.highRttSevere = true;
    const fire = this.highRttStrikes >= HIGH_RTT_STRIKES_SLOW || (this.highRttStrikes >= HIGH_RTT_STRIKES && this.highRttSevere);
    if (fire) {
      this.highRttStrikes = 0;
      this.highRttSevere = false;
      this.pendingCause = 'high-rtt';
      this.setState('reconnecting');
      try {
        this.ws?.close();
      } catch {
        /* ignore */
      }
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
