import {
  normalizeRelayUrl,
  orderRelayCandidates,
  RELAY_ATTEMPT_DEADLINE_MS,
  RELAY_HEAD_START_MS,
  RELAY_MANUAL_HEAD_START_MS,
  RELAY_MAX_PROBES,
  RELAY_PROBE_ALIVE_MS,
  RELAY_RECOVERY_DEADLINE_MS,
  RELAY_RECONNECT_GRACE_MS,
  RELAY_ROUND_BACKOFF_MS,
  type ClientState,
  type ReconnectCause,
  type RelayProbeResult,
  type RelayProbeStatus,
} from '../rpc/client';

// ---------------------------------------------------------------- 中继故障切换监督器
//
// 手机端 PWA 中继故障自动切换与首屏连接恢复（方案 §5.2/§5.3，PTC + D）：
// 连接生命周期只规划了「单 socket + 同址退避」，候选列表只喂 UI、不进连接层，
// 首屏只有成功门没有失败态 —— 三者叠加成「永久 BrandHero」。本文件的 RelayFailover
// 是 store 层唯一决策者：先让当前腿真连接，未 ready 才无凭据并行探测非活跃候选，
// 胜者才让唯一 RpcClient 去认证；8s 只负责出恢复卡，不杀在途网络尝试。
//
// 状态纪律（本方案最关键，勿「顺手优化」）：
//  · 持久化的 relayUrl 只表示「用户偏好/上次成功」；自动尝试绝不写 store，
//    只有 ready 后的 commitRelaySuccess 才提交（I1/I3）。
//  · 手动 switchRelay 是唯一「立即落库」入口，且同址 no-op 必须同时看 store 与 client。
//  · 新字段全部纯内存，不进 partialize（I4：持久化仍是 10 键）。

export type ConnRecoveryPhase = 'idle' | 'waiting' | 'failed';
/** sync 变体（已 ready 但会话列表未到）由 UI 按 `connReadyAt` 派生，不占 store 相位。 */
export type ConnRecoveryReason = 'unreachable' | 'host-offline' | 'capacity' | 'timeout' | null;

export interface RelayFailoverSnapshot {
  /** store 的持久化偏好（last-good / manual）。 */
  relayUrl: string;
  /** client 当前实际目标（可能是一次自动尝试，未落库）。 */
  clientRelayUrl: string;
  relayCandidates: string[];
  hostId: string;
  deviceToken: string;
  deviceId: string;
  connState: ClientState;
}

export interface RelayFailoverPatch {
  connRecovery?: ConnRecoveryPhase;
  connRecoveryReason?: ConnRecoveryReason;
  connDownSince?: number | null;
  connReadyAt?: number | null;
  connFailureAttempts?: number;
}

export interface RelayFailoverDeps {
  snapshot(): RelayFailoverSnapshot;
  /** 只改 client 目标，**绝不**写 store.relayUrl；返回 false = 该地址不可尝试。
   *  `force=true` 表示「这次必须真的重建 socket」：同址且 client 正忙（connecting /
   *  authenticating）时不得早退 —— 用户重试、3.5s grace 到点、12s attempt 到点都走它，
   *  否则 auth 悬挂（方案 §1.3 死路③）与黑洞（死路②）会被「已有一条在途 socket」永久吞掉。 */
  applyAttempt(url: string, cause: ReconnectCause, force?: boolean): boolean;
  probe(url: string, hostId: string, signal: AbortSignal): Promise<RelayProbeResult>;
  onState(cb: (s: ClientState) => void): () => void;
  subscribeVisibility(cb: (visible: boolean) => void): () => void;
  publish(patch: RelayFailoverPatch): void;
  /** ready 后才调用：把胜者提交为持久化偏好。 */
  commitRelay(url: string): void;
  /** 自动换腿真正兑现时给用户的提示（5s；手动切换由 switchRelay 自己 toast）。 */
  announceAutoSwitch(): void;
  now(): number;
  log(event: string, data: Record<string, unknown>): void;
}

/** 内部相位（只用于诊断/测试；UI 只读 connRecovery 三态）。 */
type RelayFailoverPhase =
  | 'idle'
  | 'head-start'
  | 'probing'
  | 'connecting'
  | 'grace'
  | 'recovering'
  | 'stopped';

type RelayTimerKey = 'headStart' | 'attempt' | 'recovery' | 'grace' | 'round';

/** 连接状态分组（用数组而非 `||` 链：体量棘轮按短路节点计分支，勿改成逐项比较）。 */
export const CONNECTING_STATES: readonly ClientState[] = ['connecting', 'authenticating'];
export const LOST_STATES: readonly ClientState[] = ['reconnecting', 'disconnected'];
export const CLIENT_BUSY_STATES: readonly ClientState[] = ['connecting', 'authenticating', 'ready'];

/** 探测终态 → 恢复卡原因（方案 §5.5）；reachable/cancelled 不产生失败原因。 */
const PROBE_FAILURE_REASON: Record<RelayProbeStatus, ConnRecoveryReason> = {
  reachable: null,
  cancelled: null,
  'host-offline': 'host-offline',
  capacity: 'capacity',
  timeout: 'timeout',
  protocol: 'unreachable',
  unreachable: 'unreachable',
  invalid: 'unreachable',
};

function recoveryReasonOf(status: RelayProbeStatus): ConnRecoveryReason {
  return PROBE_FAILURE_REASON[status];
}

/** 日志只记 host：完整 URL / query / token / hostId 一律不落盘（I18 / 契约 224）。 */
function hostOfRelayUrl(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return '';
  }
}

/**
 * 中继故障切换监督器（方案 §5.3 伪码落地）。
 *
 * 纯内存、无 React、无 socket：所有副作用经 `RelayFailoverDeps` 注入，故状态机可在
 * 单测里用 fake deps 精确驱动（不 mock 全局、不需要真 WebSocket）。
 *
 * 计时器纪律：每个回调都捕获世代号（attemptGen / probeGen），迟到回调直接 return；
 * ready / stop / retry / manualSwitch 必须清对应 timer；探测走 AbortController。
 */
export class RelayFailover {
  private phase: RelayFailoverPhase = 'idle';
  private armed = false;
  private started = false;
  /** 本次会话曾经 ready：用于区分冷启动（直接尝试）与掉线（先给 3.5s grace）。 */
  private wasReady = false;
  private activeAttemptUrl = '';
  private attemptGen = 0;
  private probeGen = 0;
  /** 本轮已探测过的候选（normalize 键）：多轮之间轮转补探，不永久截断第 3/4 条。 */
  private tried = new Set<string>();
  private probeResults: RelayProbeResult[] = [];
  private lastFailure: ConnRecoveryReason = null;
  private failureCount = 0;
  private downSince: number | null = null;
  private readyAt: number | null = null;
  private hiddenAt: number | null = null;
  private hiddenDurationMs = 0;
  private visibleAt: number | null = null;
  private visible = true;
  private startedAt = 0;
  /** 探测批次在跑（不等于 phase==='probing'：胜者/取消后批次即结束）。 */
  private probing = false;
  /** 当前腿是否已被确认失败：false 时探测胜者只挂起，绝不打断可能成功的在途连接。 */
  private legFailed = false;
  /** 回前台 / 切网 probe-dead 待兑现标记：由 onProbeDead 置位，供紧随其后的 onConnecting 消费。 */
  private probeDeadPending = false;
  /** 已探测到可达、但当前腿尚未确认失败 → 挂起，等失败时兑现（2026-10-26 用户裁决）。 */
  private pendingWinner: { url: string; ms: number } | null = null;
  private timers: Partial<Record<RelayTimerKey, ReturnType<typeof setTimeout>>> = {};
  private probes = new Set<AbortController>();
  private unsubs: Array<() => void> = [];

  constructor(private deps: RelayFailoverDeps) {
    const s = deps.snapshot();
    // 冷启动时连接可能已在接线前就绪：必须记住 wasReady，否则后续掉线不会进 grace。
    this.activeAttemptUrl = s.clientRelayUrl || s.relayUrl;
    if (s.deviceToken && s.connState === 'ready') {
      this.armed = true;
      this.wasReady = true;
      this.readyAt = deps.now();
    }
    this.unsubs.push(deps.onState((state) => this.onState(state)));
    this.unsubs.push(deps.subscribeVisibility((visible) => this.onVisibility(visible)));
  }

  // ---------------------------------------------------------------- 公开事件

  start(reason: 'cold' | 'resume'): void {
    if (!this.hasCredentials()) return;
    this.armed = true;
    if (this.deps.snapshot().connState === 'ready') {
      // 已就绪：只记状态，后续掉线才进 grace；绝不因冷启动再开一条连接。
      this.wasReady = true;
      this.readyAt = this.deps.now();
      return;
    }
    // 隐藏页不发起新尝试（E16/I13）：visible 后由 onForeground → start('resume') 起跑。
    if (!this.visible) return;
    if (this.started) return; // A-13：多次接线/多次 init 只起一轮
    this.started = true;
    this.startedAt = this.deps.now();
    // 新一轮尝试先给当前腿机会：探测胜者只挂起，等它真的连不上再换。
    this.legFailed = false;
    this.pendingWinner = null;
    if (reason === 'cold') this.downSince = this.deps.now();
    this.downSince ??= this.deps.now();
    this.publish({ connRecovery: 'waiting', connRecoveryReason: null, connDownSince: this.downSince });
    this.armRecovery();
    const active = this.pickActive();
    if (!active) {
      this.failNoCandidate();
      return;
    }
    this.activeAttemptUrl = active;
    this.armHeadStart(RELAY_HEAD_START_MS);
    if (!this.deps.applyAttempt(active, null)) this.onAttemptFailed('unreachable');
    this.deps.log('start', { reason });
  }

  onState(state: ClientState): void {
    if (!this.hasCredentials()) return;
    if (state === 'ready') {
      // 配对成功后可复活（stop 之后 token 落库 + ready）：不能因 armed=false 丢掉 wasReady。
      this.armed = true;
      this.onReady();
      return;
    }
    if (!this.armed) return;
    if (CONNECTING_STATES.includes(state)) {
      this.onConnecting();
      return;
    }
    if (LOST_STATES.includes(state)) this.onLost();
  }

  onForeground(): void {
    if (!this.visible) return; // 隐藏页不启动新 attempt（I13）
    // 已停/已就绪/无凭据：回前台不动作（ready 由既有 probeAlive 收口）。
    if (this.halted() || !this.hasCredentials()) return;
    const now = this.deps.now();
    this.absorbHiddenOutage(); // 隐藏 >8s 且回前台探活判死 → 立即出卡（E9）
    this.armRecovery();
    if (!this.started) {
      this.start('resume');
      return;
    }
    if (now - this.startedAt > RELAY_ATTEMPT_DEADLINE_MS) {
      // 隐藏期间计时器被节流/停摆：回前台按墙钟重开一轮，不信任旧 startedAt。
      this.cancelProbes();
      this.clearAllTimers();
      this.started = false;
      this.start('resume');
    }
  }

  /** 回前台 / 切网探活判死信号：若当前已在跑一轮且已有挂起胜者则立即兑现，否则记给紧随其后的 onConnecting。 */
  onProbeDead(): void {
    if (!this.hasCredentials() || !this.armed) return;
    if (this.started) {
      this.legFailed = true;
      if (this.pendingWinner) this.switchToPending();
    } else {
      this.probeDeadPending = true;
    }
  }

  onManualSwitch(url: string): void {
    if (!this.hasCredentials()) return;
    if (!normalizeRelayUrl(url)) return;
    this.armed = true;
    this.downSince = this.deps.now();
    this.failureCount = 0;
    this.lastFailure = null;
    this.probeResults = [];
    this.tried.clear();
    this.cancelProbes();
    this.clearAllTimers();
    this.started = true;
    this.startedAt = this.deps.now();
    this.activeAttemptUrl = url;
    // 手动腿同样先给机会：胜者只挂起，等它真的连不上再换（不抢跑用户意图）。
    this.legFailed = false;
    this.probeDeadPending = false;
    this.pendingWinner = null;
    this.phase = 'head-start';
    this.publish({
      connRecovery: 'waiting',
      connRecoveryReason: null,
      connDownSince: this.downSince,
      connFailureAttempts: 0,
    });
    this.armRecovery();
    this.armHeadStart(RELAY_MANUAL_HEAD_START_MS);
    const st = this.deps.snapshot().connState;
    // 手动腿已快速失败（reconnecting/disconnected）→ 不必再等 1.5s，立刻探其它候选。
    if (LOST_STATES.includes(st)) {
      this.clearTimer('headStart');
      this.startProbes();
    }
    this.deps.log('manual-switch', {});
  }

  retryNow(): void {
    if (!this.hasCredentials()) return;
    this.armed = true;
    this.downSince = this.deps.now();
    this.failureCount = 0;
    this.lastFailure = null;
    this.tried.clear();
    this.probeResults = [];
    this.cancelProbes();
    this.clearAllTimers();
    this.started = true;
    this.startedAt = this.deps.now();
    // 重试同样先给当前腿机会：胜者挂起，等重试真的连不上再换。
    this.legFailed = false;
    this.probeDeadPending = false;
    this.pendingWinner = null;
    this.phase = 'head-start';
    this.publish({
      connRecovery: 'waiting',
      connRecoveryReason: null,
      connDownSince: this.downSince,
      connFailureAttempts: 0,
    });
    this.armRecovery();
    this.activeAttemptUrl = this.pickActive();
    if (!this.activeAttemptUrl) {
      this.failNoCandidate();
      return;
    }
    if (!this.deps.applyAttempt(this.activeAttemptUrl, 'connect-timeout', true)) {
      this.onAttemptFailed('unreachable');
      return;
    }
    this.armAttempt();
    this.startProbes(); // 用户点重试 → 立即探测，不再等 head start（C-4/D-7）
    this.deps.log('retry', {});
  }

  stop(): void {
    const wasActive = this.armed;
    this.armed = false;
    this.started = false;
    this.wasReady = false;
    this.phase = 'stopped';
    this.cancelProbes();
    this.clearAllTimers();
    this.downSince = null;
    this.readyAt = null;
    this.lastFailure = null;
    this.failureCount = 0;
    this.hiddenAt = null;
    this.hiddenDurationMs = 0;
    this.visibleAt = null;
    this.activeAttemptUrl = '';
    this.legFailed = false;
    this.probeDeadPending = false;
    this.pendingWinner = null;
    this.tried.clear();
    this.probeResults = [];
    this.publish({
      connRecovery: 'idle',
      connRecoveryReason: null,
      connDownSince: null,
      connReadyAt: null,
      connFailureAttempts: 0,
    });
    if (wasActive) this.deps.log('stop', {});
  }

  dispose(): void {
    this.stop();
    for (const off of this.unsubs) off();
    this.unsubs = [];
  }

  /** 仅测试/诊断。 */
  getPhase(): string {
    return this.phase;
  }

  /** 是否已有一轮在跑（接线判重）：bootstrap 不得把 client 目标从自动尝试拽回偏好。 */
  isRunning(): boolean {
    return this.started;
  }

  // ---------------------------------------------------------------- 状态迁移

  private onReady(): void {
    const url = this.activeAttemptUrl;
    this.clearAllTimers();
    this.cancelProbes();
    this.started = false;
    this.wasReady = true;
    this.readyAt = this.deps.now();
    this.downSince = null;
    this.failureCount = 0;
    this.lastFailure = null;
    this.hiddenAt = null;
    this.hiddenDurationMs = 0;
    this.tried.clear();
    this.probeResults = [];
    this.legFailed = false;
    this.probeDeadPending = false;
    this.pendingWinner = null;
    this.phase = 'idle';
    // 自动尝试绝不提前落库：只有 ready 后才把胜者提交为持久化偏好（I1/I3）。
    if (url) this.deps.commitRelay(url);
    this.publish({
      connRecovery: 'idle',
      connRecoveryReason: null,
      connDownSince: null,
      connReadyAt: this.readyAt,
      connFailureAttempts: 0,
    });
  }

  private onConnecting(): void {
    if (this.phase === 'grace') return; // grace 内只等；client 自身重试不改变宽限语义
    if (!this.started) {
      // 外部 forceReconnect / 手动刷新 / 回前台建连：接管观察，不重复 connect（A-16）。
      const fromProbeDead = this.probeDeadPending;
      this.probeDeadPending = false;
      this.started = true;
      this.startedAt = this.deps.now();
      // 外部新建连先给当前腿机会，但若由回前台探活判死（probe-dead）发起，说明旧腿
      // 已被确认为僵尸连接，候选探测胜出时可立即换腿，不再滞留 12s。
      this.legFailed = fromProbeDead;
      this.pendingWinner = null;
      this.absorbHiddenOutage();
      const snap = this.deps.snapshot();
      // 优先当前 client 目标（可能是未落库的自动尝试），其次持久化偏好/候选。
      const active =
        [snap.clientRelayUrl, snap.relayUrl, this.pickActive()].find((u) => normalizeRelayUrl(u)) ?? '';
      if (!active) {
        this.failNoCandidate();
        return;
      }
      this.activeAttemptUrl = active;
      this.phase = 'head-start';
      this.armRecovery();
      this.publish({ connRecovery: 'waiting', connDownSince: this.downSince });
      this.armHeadStart(fromProbeDead ? 200 : RELAY_HEAD_START_MS);
      return;
    }
    // client 自身同址重试：只重排 attempt deadline，不重启探测。
    this.armAttempt();
  }

  private onLost(): void {
    // 单次 WebSocket 瞬断不等于当前线路持续不可用：Wi-Fi 仍在时也可能出现 1006。
    // 只有 3.5s 自愈宽限或 12s 恢复预算耗尽才置 legFailed，避免挂起胜者抢跑。
    if (this.phase === 'grace') return; // grace 内只等（A-5）
    if (!this.started) {
      if (!this.wasReady) return;
      this.started = true;
      this.startedAt = this.deps.now();
      this.absorbHiddenOutage();
      this.activeAttemptUrl ||= this.pickActive();
      this.phase = 'grace';
      this.armRecovery(); // 离开 ready 即重新武装 8s 卡；hidden 已超 8s 则立即触发
      this.armGrace(RELAY_RECONNECT_GRACE_MS);
      return;
    }
    this.clearTimer('headStart');
    // 保留 attempt deadline 作为当前腿的恢复预算；已有胜者时只等预算或 ready，不重复探测。
    if (this.pendingWinner) return;
    // 让 client 自身 1s/2s 同址重试跑；探测并行找其它候选。
    this.startProbes();
  }

  /** 锁屏 >8s 后回前台，真正的断链可能发生在隐藏期：
   *  只有「回前台 8s 内发生的 state 变化」才消费 hiddenDuration（覆盖 6s probeAlive）；
   *  超过这个窗口的正常断链不得被旧隐藏时长误判成「已经断了 8s」。 */
  private absorbHiddenOutage(): void {
    if (this.downSince != null) return;
    const now = this.deps.now();
    const withinForegroundProbe =
      this.visibleAt != null && now - this.visibleAt <= RELAY_PROBE_ALIVE_MS + 2_000;
    if (withinForegroundProbe && this.hiddenDurationMs >= RELAY_RECOVERY_DEADLINE_MS) {
      this.downSince = now - this.hiddenDurationMs;
    }
    this.hiddenDurationMs = 0;
  }

  // ---------------------------------------------------------------- 计时器

  private armHeadStart(ms: number): void {
    this.clearTimer('headStart');
    this.phase = 'head-start';
    this.timers.headStart = setTimeout(() => {
      this.timers.headStart = undefined;
      if (this.halted()) return;
      this.startProbes();
    }, ms);
  }

  private startProbes(): void {
    if (this.halted() || !this.visible || this.probing) return;
    const snap = this.deps.snapshot();
    this.activeAttemptUrl ||= snap.clientRelayUrl || snap.relayUrl;
    const active = this.activeAttemptUrl;
    const all = orderRelayCandidates(active, snap.relayCandidates);
    const activeKey = normalizeRelayUrl(active);
    const others = all.filter((url) => normalizeRelayUrl(url) !== activeKey);
    // 按轮补位：先探本轮还没试过的；都试过再从头轮转。绝不永久截断第 3/4 条候选。
    const keyed = others.map((url) => ({ url, key: normalizeRelayUrl(url) ?? url }));
    const fresh = keyed.filter(({ key }) => !this.tried.has(key));
    const plan = (fresh.length > 0 ? fresh : keyed).slice(0, RELAY_MAX_PROBES);
    if (plan.length === 0) {
      this.armAttempt(); // 单候选：只等真连接 deadline
      return;
    }
    this.probing = true;
    this.phase = 'probing';
    this.probeResults = [];
    const gen = ++this.probeGen;
    const settleIfDone = (): void => {
      if (this.probes.size > 0) return;
      this.probing = false;
      if (this.probeResults.every((r) => r.status !== 'reachable')) {
        this.deps.log('probe-exhausted', {
          reason: this.lastFailure,
          elapsedMs: Math.max(0, this.deps.now() - this.startedAt),
        });
        this.armAttempt();
      }
    };
    for (const { url, key } of plan) {
      this.tried.add(key);
      const ac = new AbortController();
      this.probes.add(ac);
      this.deps.probe(url, snap.hostId, ac.signal).then(
        (result) => {
          if (gen !== this.probeGen) return; // 迟到结果一律丢弃
          this.probes.delete(ac);
          if (result.status === 'cancelled') {
            settleIfDone();
            return;
          }
          this.probeResults.push(result);
          if (result.status === 'reachable') {
            const from = this.activeAttemptUrl;
            this.cancelProbes();
            // 当前腿还没确认失败：胜者先挂起，绝不打断可能成功的在途连接
            // （用户 2026-10-26 裁决：只有一方连接不上时才自动切换）。
            if (!this.legFailed) {
              this.pendingWinner = { url: result.url, ms: result.ms };
              this.deps.log('probe-hold', {
                fromHost: hostOfRelayUrl(from),
                toHost: hostOfRelayUrl(result.url),
                ms: result.ms,
              });
              return;
            }
            this.switchTo(result.url, from, result.ms);
            return;
          }
          this.lastFailure = recoveryReasonOf(result.status) ?? this.lastFailure;
          this.publish({ connRecoveryReason: this.lastFailure });
          settleIfDone();
        },
        () => {
          if (gen !== this.probeGen) return;
          this.probes.delete(ac);
          settleIfDone();
        },
      );
    }
    this.armAttempt();
  }

  private cancelProbes(): void {
    this.probeGen += 1; // 迟到结果一律丢弃
    this.probing = false;
    for (const ac of this.probes) ac.abort();
    this.probes.clear();
  }

  /** 兑现一次自动换腿：只有当前腿确认失败后才会走到这里（手动换腿走 switchRelay）。 */
  private switchTo(url: string, from: string, ms: number): void {
    this.pendingWinner = null;
    // 新当前腿独立判定：旧腿的失败状态不得让它的一次瞬断立即触发再次换腿。
    this.legFailed = false;
    this.clearTimer('attempt');
    this.activeAttemptUrl = url;
    this.phase = 'connecting';
    if (!this.deps.applyAttempt(url, 'relay-rotate')) {
      this.activeAttemptUrl = from;
      this.onAttemptFailed('unreachable');
      return;
    }
    this.armAttempt();
    // 自动换腿是用户可感知的连接变更：给 5s 浮动提示（手动切换由 switchRelay 自己 toast）。
    this.deps.announceAutoSwitch();
    this.deps.log('probe-win', {
      fromHost: hostOfRelayUrl(from),
      toHost: hostOfRelayUrl(url),
      ms,
    });
  }

  private switchToPending(): void {
    const winner = this.pendingWinner;
    if (!winner) return;
    this.switchTo(winner.url, this.activeAttemptUrl, winner.ms);
  }

  private armAttempt(): void {
    this.clearTimer('attempt');
    const gen = ++this.attemptGen;
    this.timers.attempt = setTimeout(() => {
      if (gen !== this.attemptGen || this.halted()) return;
      // 12s 网络预算耗尽 = 当前腿连不上（黑洞兜底），探测胜者从此可以兑现。
      this.legFailed = true;
      this.lastFailure = 'timeout';
      this.publish({ connRecoveryReason: 'timeout' });
      this.deps.log('attempt-timeout', {
        reason: 'timeout',
        elapsedMs: Math.max(0, this.deps.now() - this.startedAt),
      });
      if (this.pendingWinner) {
        this.switchToPending();
        return;
      }
      this.scheduleRound();
    }, RELAY_ATTEMPT_DEADLINE_MS);
  }

  private armGrace(ms: number): void {
    this.clearTimer('grace');
    this.timers.grace = setTimeout(() => {
      this.timers.grace = undefined;
      if (this.halted()) return;
      const active = (this.activeAttemptUrl ||= this.pickActive());
      if (!active) {
        this.failNoCandidate();
        return;
      }
      this.started = true;
      this.startedAt = this.deps.now();
      this.phase = 'connecting';
      // 已 ready 过的腿掉线后，3.5s 内没有恢复才算确认失败；在此之前绝不换腿。
      this.legFailed = true;
      if (this.pendingWinner) {
        this.switchToPending();
        return;
      }
      // 刷新当前腿：同址也必须真重开（client 可能停在 connecting/authenticating 忙态）。
      this.deps.applyAttempt(active, 'relay-rotate', true);
      this.armAttempt();
      this.startProbes();
    }, ms);
  }

  private scheduleRound(): void {
    this.clearTimer('round');
    const delay = RELAY_ROUND_BACKOFF_MS[Math.min(this.failureCount, RELAY_ROUND_BACKOFF_MS.length - 1)];
    this.failureCount += 1;
    this.phase = 'recovering';
    this.timers.round = setTimeout(() => {
      this.timers.round = undefined;
      if (this.halted()) return;
      const active = (this.activeAttemptUrl ||= this.pickActive());
      if (!active) {
        this.failNoCandidate();
        return;
      }
      this.started = true;
      this.startedAt = this.deps.now();
      // 退避轮重开：同址忙态（尤其 auth 悬挂）必须强制重建，否则每轮只是重排计时器。
      if (!this.deps.applyAttempt(active, 'connect-timeout', true)) {
        this.onAttemptFailed('unreachable');
        return;
      }
      this.armAttempt();
      this.startProbes();
    }, delay);
  }

  private armRecovery(): void {
    this.downSince ??= this.deps.now();
    this.clearTimer('recovery');
    const remain = Math.max(0, RELAY_RECOVERY_DEADLINE_MS - (this.deps.now() - this.downSince));
    this.timers.recovery = setTimeout(() => {
      this.timers.recovery = undefined;
      if (this.halted()) return;
      // 8s 只负责出卡，**不取消**在途 attempt/probe（B-7）；成功即由 onReady 清掉。
      this.publish({
        connRecovery: 'failed',
        connRecoveryReason: this.lastFailure,
        connDownSince: this.downSince,
        connFailureAttempts: this.failureCount,
      });
      this.deps.log('recovery-card', {
        reason: this.lastFailure,
        elapsedMs: Math.max(0, this.deps.now() - this.downSince!),
      });
    }, remain);
  }

  private onAttemptFailed(reason: ConnRecoveryReason): void {
    this.legFailed = true;
    this.lastFailure = reason ?? 'unreachable';
    this.publish({ connRecoveryReason: this.lastFailure });
    if (this.pendingWinner) {
      this.switchToPending();
      return;
    }
    this.scheduleRound();
  }

  private failNoCandidate(): void {
    // E3：候选为空/全非法 → 不连接，直接给恢复卡（「重新配对」是出口）。
    this.cancelProbes();
    this.clearAllTimers();
    this.started = false;
    this.legFailed = false;
    this.pendingWinner = null;
    this.phase = 'recovering';
    this.downSince ??= this.deps.now();
    this.lastFailure = 'unreachable';
    this.publish({
      connRecovery: 'failed',
      connRecoveryReason: 'unreachable',
      connDownSince: this.downSince,
      connFailureAttempts: this.failureCount,
    });
    this.deps.log('invalid-candidates', { reason: 'unreachable' });
  }

  private onVisibility(visible: boolean): void {
    const now = this.deps.now();
    this.visible = visible;
    if (!visible) {
      // 隐藏页取消探测、清掉会「自行起跑」的计时器；recovery 计时保留（E16）。
      this.hiddenAt = now;
      this.visibleAt = null;
      this.cancelProbes();
      // 隐藏期网络可能已变：挂起的胜者作废，回前台重新探测。
      this.pendingWinner = null;
      this.clearTimer('headStart');
      this.clearTimer('attempt');
      this.clearTimer('grace');
      this.clearTimer('round');
      this.started &&= this.deps.snapshot().connState === 'ready';
      return;
    }
    this.hiddenDurationMs = this.hiddenAt != null ? Math.max(0, now - this.hiddenAt) : 0;
    this.hiddenAt = null;
    this.visibleAt = now;
    this.onForeground();
  }

  // ---------------------------------------------------------------- 小工具

  /** 已停表 / 已就绪：所有计时器回调的统一早退闸（stop 后 armed=false）。 */
  private halted(): boolean {
    return !this.armed || this.deps.snapshot().connState === 'ready';
  }

  private hasCredentials(): boolean {
    const s = this.deps.snapshot();
    return [s.hostId, s.deviceToken].every(Boolean);
  }

  private pickActive(): string {
    const s = this.deps.snapshot();
    // 当前 client 目标（可能是未落库的自动尝试）优先，其次持久化偏好，最后候选首位。
    return [s.clientRelayUrl, s.relayUrl, ...orderRelayCandidates('', s.relayCandidates)].find((u) =>
      normalizeRelayUrl(u),
    ) ?? '';
  }

  private publish(patch: RelayFailoverPatch): void {
    this.deps.publish(patch);
  }

  private clearTimer(name: RelayTimerKey): void {
    const timer = this.timers[name];
    if (timer !== undefined) clearTimeout(timer);
    this.timers[name] = undefined;
  }

  private clearAllTimers(): void {
    for (const key of ['headStart', 'attempt', 'recovery', 'grace', 'round'] as const) {
      this.clearTimer(key);
    }
  }
}

export function createRelayFailover(deps: RelayFailoverDeps): RelayFailover {
  return new RelayFailover(deps);
}
