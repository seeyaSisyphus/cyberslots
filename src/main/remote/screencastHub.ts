/**
 * ScreencastHub — 手机画面观测/接管的统一枢纽（远程控制子系统）。
 *
 * 职责：
 * 1. 订阅管理：sessionId → 订阅设备集合（connId 粒度，断线即清）；同会话多设备
 *    共享同一条源流，最后退订才停源（browser 源随会话流，computer 源全局单例
 *    扇出——屏幕只有一块）；每订阅独立状态去重与可见性（device.setVisibility 联动，
 *    全隐藏宽限期后暂停采集省电省流，回前台秒续）。
 * 2. 源选择：desired=auto 时按 acting 活动源选择（browser/computer 并列时
 *    browser 优先），无活动源时粘性保持现源、唯一可用源兜底，否则挂起等待；
 *    acting 边沿/订阅变化/源异常都触发重估。
 * 3. 帧分发与端到端背压：
 *    - 零冗余 base64 往返：优先消费源帧自带的 `jpeg: Buffer` 直走二进制单播，
 *      仅存在老版本非 binary 订阅者时才惰性编码 base64。
 *    - 发送侧 `RelayLeg.bufferedAmount` 高水位背压 + 协商式 `ack` 滑动窗口
 *      （最多 MAX_IN_FLIGHT 帧在途，满窗期间按 latest-wins 留最新待发帧，ACK 回执
 *      或超阈超时自动放行），不升级 VPS relay.js 也能避免队头阻塞与 2MiB 慢消费强杀。
 * 4. 触控接管闸口：总开关 → 源档位（everyday/computer 可 off）→ 设备级口令放行
 *    （InputUnlockManager）→ 帧坐标反算（帧像素 → CSS 视口/桌面坐标）→ 滚轮方向
 *    归一（支持 `wheelMode='dom'` 统一自然滚动与横向 deltaX，且钳位防侧车阻塞）→
 *    服务层 remoteInput。全部校验不过一律 RemoteError，码见 SCREENCAST_ERR。
 * 5. 自适应降级：手机端滞后上报（screencast.stat behindMs）逐档降帧率/画质，
 *    触底档仍刷新降级时间戳防 45s 误升档；快速再降级触发升档冷却指数退避
 *    （45s→90s→180s）；多流 computer 源取最保守档（Math.max）；停流清零历史档位。
 * 6. acting 投影：订阅两服务 onStateChange，按会话 diff 出 acting 边沿 →
 *    session.toolActivity 广播（LivePill 数据源），摘要取该会话最新动作记录。
 */

import type {
  RemoteScreencastDesired,
  RemoteScreencastFrame,
  RemoteScreencastKind,
  RemoteScreencastState,
  RemoteScreencastSnapshotResult,
  RemoteScreencastSubscribeResult,
  RemoteToolActivity,
} from '@shared/remote';
import type { RemotePushFn, RemotePushToFn } from '@shared/remoteEventContracts';
import type { BrowserPanelState, ComputerPanelState, RemoteInputAction } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import type { BrowserService } from '../browser/BrowserService';
import type { ScreencastFrameOut, ScreencastStateOut } from '../browser/browserScreencast';
import type { ComputerService, ComputerStreamFrame, ComputerStreamState } from '../computer/ComputerService';
import { computerUseSessionSupported } from '../computer/platform';
import { log } from '../log/logger';
import { RemoteError } from './deviceRegistry';
import { wireClearField } from './RemoteProjectionSubscriber';
import { SCREENCAST_ERR, type InputUnlockManager } from './inputUnlock';
import { ScreencastHostRouter, type ScreencastHostMapping } from './screencastHostRouting';

export type { ScreencastHostMapping };

const SCOPE = 'remote.cast';

/** 推流画质档位（滞后逐级降、健康逐级升；CDP screencast 只认启动参数需重启源）。
 *  首档清晰优先（1920w/q80：1080p 桌面原生宽、双指放大文字可读），帧率让位带宽；
 *  弱网由滞后降档兜底。 */
const PROFILES = [
  { intervalMs: 400, quality: 80, maxWidth: 1920, maxHeight: 1080 },
  { intervalMs: 500, quality: 65, maxWidth: 1440, maxHeight: 810 },
  { intervalMs: 800, quality: 50, maxWidth: 1024, maxHeight: 576 },
] as const;

/** 源启动失败后的重试间隔（auto 挂起等待活动源的轮询同值）。 */
const SOURCE_RETRY_MS = 5000;
/** 手机端滞后超此值触发降档。 */
const DEGRADE_BEHIND_MS = 1500;
/** 降档最小间隔（防抖）。 */
const DEGRADE_GAP_MS = 5000;
/** 连续健康窗口（手机上报 behindMs 低于阈值）后允许回升档位的起步等待与退避上限。 */
const UPGRADE_AFTER_MS = 45_000;
const UPGRADE_MAX_COOLDOWN_MS = 180_000;
/** 升档后在此窗口内再次滞后降档，视为线路尚不稳并拉长下次升档冷却。 */
const RAPID_REDEGRADE_MS = 30_000;
const HEALTHY_BEHIND_MS = 800;
/** 档位回升扫描周期。 */
const UPGRADE_SCAN_MS = 15_000;
/** 注入坐标反算的帧新鲜度上限（过期帧的落点已不可信）。 */
const INPUT_FRAME_FRESH_MS = 10_000;
/** 端到端解码确认滑动窗口：最多允许未确认在途帧数。 */
const MAX_IN_FLIGHT_FRAMES = 2;
/** 窗口满载兜底解锁超时（单次 ACK 丢失也不致永久冻屏）。 */
const ACK_STALL_TIMEOUT_MS = 2500;
/** 全部订阅者进入后台后的暂停采集宽限（容忍瞬切应用）。 */
const HIDDEN_SUSPEND_MS = 3000;
/** 缓存帧可安全补发的最大年龄（防止重新附着时回放陈旧历史帧造成跳闪）。 */
const FRESH_REPLAY_MS = 5000;
/** 滚轮注入上限（防恶意或异常超大增量阻塞 Linux 侧车 xdotool）。 */
const MAX_BROWSER_WHEEL_DELTA = 2400;
const MAX_COMPUTER_WHEEL_DELTA = 600;

/** 手机端逻辑键 → 目标键名（browser = playwright keyboard.press；computer = 侧车友好语法）。 */
const KEY_MAP: Record<string, { browser: string; computer: string }> = {
  enter: { browser: 'Enter', computer: 'enter' },
  escape: { browser: 'Escape', computer: 'escape' },
  tab: { browser: 'Tab', computer: 'tab' },
  backspace: { browser: 'Backspace', computer: 'backspace' },
  delete: { browser: 'Delete', computer: 'delete' },
  up: { browser: 'ArrowUp', computer: 'up' },
  down: { browser: 'ArrowDown', computer: 'down' },
  left: { browser: 'ArrowLeft', computer: 'left' },
  right: { browser: 'ArrowRight', computer: 'right' },
  home: { browser: 'Home', computer: 'home' },
  end: { browser: 'End', computer: 'end' },
  pageup: { browser: 'PageUp', computer: 'pageup' },
  pagedown: { browser: 'PageDown', computer: 'pagedown' },
};

interface DeferredFrame {
  frame: RemoteScreencastFrame;
  jpeg?: Buffer;
}

interface Subscription {
  connId: string;
  deviceId: string;
  desired: RemoteScreencastDesired;
  /** 二进制帧能力（subscribe params.binary=true 声明）：JPEG 直发去 base64 税。 */
  binary: boolean;
  /** 端到端解码确认流控能力（subscribe params.ack=true 声明；老手机缺省走旧路径）。 */
  ack: boolean;
  /** 手机端是否处于后台/锁屏（由 device.setVisibility 同步）。 */
  hidden: boolean;
  /** 本连接最近一次外发的状态快照 JSON（每连接独立去重，防多设备漏推状态）。 */
  lastStateJson: string;
  lastSentFrameId: number;
  lastAckedFrameId: number;
  lastSentAt: number;
  /** 满窗或宿主背压期间保留的最新待发帧（latest-wins）。 */
  deferred?: DeferredFrame;
}

interface SessionStream {
  sessionId: string;
  subs: Map<string, Subscription>;
  desired: RemoteScreencastDesired;
  activeKind: RemoteScreencastKind | null;
  /** browser 源句柄（computer 源是 hub 全局单例，不在此）。 */
  browserCast?: { stop: () => Promise<void> };
  /** 当前 browser 推流实际绑定的服务侧会话 ID（主会话自身或活跃 XAgent 子会话）。 */
  browserTargetSessionId?: string;
  /** 观测中的子会话退场后等待本宿主下一次真实 browser 活动/活页再启流（避免误回落无页父会话）。 */
  browserAwaitTarget?: boolean;
  /** browser 启动/切源代次：防止在途异步 start/回调写串。 */
  browserStartSeq: number;
  browserStarting: boolean;
  /** browser 启动期间收到档位重启请求时置位，启动收口后自动按最新档位重启。 */
  browserRestartPending: boolean;
  /** computer 源附着计数依据（true = 本流占了一份全局 computer 引用）。 */
  computerAttached: boolean;
  /** 全订阅隐藏宽限到期后已暂停采集源。 */
  suspended: boolean;
  hiddenSuspendTimer?: NodeJS.Timeout;
  frameSeq: number;
  lastFrame?: RemoteScreencastFrame;
  lastJpeg?: Buffer;
  profileIdx: number;
  retryTimer?: NodeJS.Timeout;
  lastDegradeAt: number;
  lastUpgradeAt: number;
  upgradeCooldownMs: number;
  /** 最近一次底层源产帧时刻（与客户端健康分离，防假健康振荡）。 */
  lastSourceFrameAt: number;
  /** 最近一次手机端回报健康延迟（< HEALTHY_BEHIND_MS）的时刻。 */
  lastClientHealthyAt: number;
  /** 最近一次宿主出站背压丢帧时刻。 */
  lastBackpressureAt: number;
  /** 语义状态累积（partial 合并基底：observers 等边沿更新不冲掉 paused/reason）。 */
  state: RemoteScreencastState;
}

export interface ScreencastHubDeps {
  settings: SettingsStore;
  unlock: InputUnlockManager;
  browser?: BrowserService;
  computer?: ComputerService;
  pushTo: RemotePushToFn;
  pushAll: RemotePushFn;
  /** 二进制帧单播（JPEG 原始字节；RemoteService 经腿 sendBinary → relay 原样转发；返回 false 表示背压丢弃）。 */
  pushBinaryTo: (connId: string, frame: RemoteScreencastFrame, jpeg: Buffer) => boolean | void;
  /** 会话远程事件可见性（非归档/非赛马；RemoteService metaOf + isRemoteEventVisible）。 */
  isSessionVisible: (sessionId: string) => boolean;
  /** 可选：将工具服务原始会话映射回手机端可见宿主会话（不传则按 isSessionVisible 恒等映射）。 */
  resolveHostSession?: (sessionId: string) => ScreencastHostMapping | undefined;
}

export class ScreencastHub {
  private readonly streams = new Map<string, SessionStream>();
  private readonly router: ScreencastHostRouter;
  private unsubscribeServices: Array<() => void> = [];
  private upgradeTimer?: NodeJS.Timeout;
  private disposed = false;

  /** computer 全局单源流（多会话观测共享一次抓帧循环）。 */
  private computerHandle?: { stop: () => void };
  private computerRefs = 0;
  private computerLastRaw?: ComputerStreamFrame;
  private computerLastRawAt = 0;
  private computerState: ComputerStreamState = { paused: false };
  private computerProfileIdx = 0;

  constructor(private readonly deps: ScreencastHubDeps) {
    this.router = new ScreencastHostRouter({
      isSessionVisible: deps.isSessionVisible,
      resolveHostSession: deps.resolveHostSession,
      getBrowserState: () =>
        (deps.browser as { getState?: () => BrowserPanelState } | undefined)?.getState?.(),
      readComputerState: () => {
        const fn = (deps.computer as { getState?: () => ComputerPanelState } | undefined)?.getState;
        return typeof fn === 'function' ? { supported: true, state: fn.call(deps.computer) } : { supported: false };
      },
      pushToolActivity: (activity) => {
        if (!this.disposed) this.deps.pushAll('session.toolActivity', activity);
      },
    });
    if (deps.browser) {
      this.unsubscribeServices.push(
        deps.browser.onStateChange((state, acting) => this.onServiceState('browser', state, acting)),
      );
    }
    if (deps.computer) {
      this.unsubscribeServices.push(
        deps.computer.onStateChange((state, acting, inFlightSummaries) =>
          this.onServiceState('computer', state, acting, inFlightSummaries),
        ),
      );
    }
    this.upgradeTimer = setInterval(() => this.scanUpgrades(), UPGRADE_SCAN_MS);
  }

  /** 口令放行管理器（rpcHandler 的 unlockInput 委托）。 */
  get unlock(): InputUnlockManager {
    return this.deps.unlock;
  }

  // ------------------------------------------------------------ 订阅管理

  subscribe(
    connId: string,
    deviceId: string,
    sessionId: string,
    desired: RemoteScreencastDesired,
    binary = false,
    ack = false,
  ): RemoteScreencastSubscribeResult {
    if (this.disposed) throw new RemoteError(SCREENCAST_ERR.unavailable, 'screencast_unavailable');
    let stream = this.streams.get(sessionId);
    if (!stream) {
      const now = Date.now();
      stream = {
        sessionId,
        subs: new Map(),
        desired,
        activeKind: null,
        browserStartSeq: 0,
        browserStarting: false,
        browserRestartPending: false,
        computerAttached: false,
        suspended: false,
        frameSeq: 0,
        profileIdx: 0,
        lastDegradeAt: 0,
        lastUpgradeAt: 0,
        upgradeCooldownMs: UPGRADE_AFTER_MS,
        lastSourceFrameAt: 0,
        lastClientHealthyAt: now,
        lastBackpressureAt: 0,
        state: { sessionId, ...wireClearField('activeKind') },
      };
      this.streams.set(sessionId, stream);
    }
    const sub: Subscription = {
      connId,
      deviceId,
      desired,
      binary,
      ack,
      hidden: false,
      lastStateJson: '',
      lastSentFrameId: 0,
      lastAckedFrameId: 0,
      lastSentAt: 0,
    };
    stream.subs.set(connId, sub);
    const prevDesired = stream.desired;
    stream.desired = desired; // 多设备分歧时以最新订阅意图为准
    if (desired === 'browser' && prevDesired !== 'browser') stream.browserAwaitTarget = false;
    this.cancelHiddenSuspend(stream);
    if (stream.suspended) {
      stream.suspended = false;
    }
    log.info(SCOPE, 'subscribed', { sessionId, desired, conns: stream.subs.size, binary, ack });
    this.reevaluate(stream);
    // 新订阅者立即补最新帧（秒显，仅当帧新鲜且非跨源旧帧）+ 状态快照。
    if (stream.lastFrame && Date.now() - stream.lastFrame.timestamp <= FRESH_REPLAY_MS) {
      this.sendFrame(stream, sub, stream.lastFrame, stream.lastJpeg);
    }
    this.pushStateTo(sub, stream, {}, true);
    this.updateObservers();
    return {
      ok: true,
      activeKind: stream.activeKind,
      ...(ack ? { ack: true } : {}),
      caps: { wheelDom: true },
    };
  }

  unsubscribe(connId: string, sessionId: string): void {
    const stream = this.streams.get(sessionId);
    if (!stream) return;
    stream.subs.delete(connId);
    if (stream.subs.size === 0) this.destroyStream(stream);
    else this.checkAllHidden(stream);
    this.updateObservers();
  }

  /** conn 断开清理（RemoteService 连接生命周期接线）。 */
  detachConn(connId: string): void {
    for (const stream of [...this.streams.values()]) {
      if (!stream.subs.has(connId)) continue;
      stream.subs.delete(connId);
      if (stream.subs.size === 0) this.destroyStream(stream);
      else this.checkAllHidden(stream);
    }
    this.updateObservers();
  }

  /** 手机前后台切换同步（device.setVisibility 接线）：
   *  hidden=true 立即停推该连接画面帧，全连接隐藏宽限到期则暂停采集省电省流；
   *  hidden=false 立即恢复采集/补发新鲜帧并触发即时捕帧。 */
  setConnHidden(connId: string, hidden: boolean): void {
    if (this.disposed) return;
    for (const stream of this.streams.values()) {
      const sub = stream.subs.get(connId);
      if (!sub || sub.hidden === hidden) continue;
      sub.hidden = hidden;
      if (hidden) {
        sub.deferred = undefined;
        this.checkAllHidden(stream);
      } else {
        this.cancelHiddenSuspend(stream);
        if (stream.suspended) {
          stream.suspended = false;
          if (this.resumeSuspendedSource(stream)) this.updateObservers();
        } else {
          if (stream.lastFrame && Date.now() - stream.lastFrame.timestamp <= FRESH_REPLAY_MS) {
            this.sendFrame(stream, sub, stream.lastFrame, stream.lastJpeg);
          }
          this.nudgeActiveSource(stream);
        }
        this.pushStateTo(sub, stream, {}, true);
      }
    }
  }

  private checkAllHidden(stream: SessionStream): void {
    if (stream.subs.size === 0 || stream.suspended) return;
    for (const s of stream.subs.values()) {
      if (!s.hidden) return;
    }
    if (stream.hiddenSuspendTimer) return;
    stream.hiddenSuspendTimer = setTimeout(() => {
      stream.hiddenSuspendTimer = undefined;
      if (this.disposed || stream.subs.size === 0) return;
      for (const s of stream.subs.values()) {
        if (!s.hidden) return;
      }
      stream.suspended = true;
      this.stopActiveSource(stream);
      log.info(SCOPE, 'stream suspended (all observers hidden)', { sessionId: stream.sessionId, activeKind: stream.activeKind });
    }, HIDDEN_SUSPEND_MS);
  }

  private cancelHiddenSuspend(stream: SessionStream): void {
    if (stream.hiddenSuspendTimer) {
      clearTimeout(stream.hiddenSuspendTimer);
      stream.hiddenSuspendTimer = undefined;
    }
  }

  private stopActiveSource(stream: SessionStream): void {
    stream.browserStartSeq++;
    if (stream.retryTimer) {
      clearTimeout(stream.retryTimer);
      stream.retryTimer = undefined;
    }
    if (stream.browserCast) {
      void stream.browserCast.stop();
      stream.browserCast = undefined;
    }
    stream.browserStarting = false;
    stream.browserRestartPending = false;
    if (
      stream.desired === 'browser' &&
      stream.browserTargetSessionId &&
      stream.browserTargetSessionId !== stream.sessionId
    ) {
      stream.browserAwaitTarget = true;
    }
    stream.browserTargetSessionId = undefined;
    stream.lastFrame = undefined;
    stream.lastJpeg = undefined;
    if (stream.computerAttached) {
      stream.computerAttached = false;
      this.releaseComputerStream();
    }
  }

  private resumeSuspendedSource(stream: SessionStream): boolean {
    log.info(SCOPE, 'stream resumed (observer visible)', { sessionId: stream.sessionId, activeKind: stream.activeKind });
    return this.reevaluate(stream);
  }

  private nudgeActiveSource(stream: SessionStream): void {
    if (stream.activeKind === 'browser') {
      const targetSid = stream.browserTargetSessionId ?? this.router.resolveBrowserTargetSessionId(stream.sessionId);
      (this.deps.browser as { nudgeScreencast?: (sid: string) => void } | undefined)?.nudgeScreencast?.(targetSid);
    } else if (stream.activeKind === 'computer') {
      (this.deps.computer as { nudgeScreenStream?: () => void } | undefined)?.nudgeScreenStream?.();
    }
  }

  private destroyStream(stream: SessionStream): void {
    this.cancelHiddenSuspend(stream);
    this.stopActiveSource(stream);
    this.streams.delete(stream.sessionId);
    log.info(SCOPE, 'stream destroyed', { sessionId: stream.sessionId });
  }

  /** 远程停用/凭据轮换：停全部观测流但保持枢纽可复活（dispose 是终态，勿混用）。 */
  stopAll(): void {
    for (const stream of [...this.streams.values()]) this.destroyStream(stream);
    this.updateObservers();
  }

  dispose(): void {
    this.disposed = true;
    for (const stream of [...this.streams.values()]) this.destroyStream(stream);
    for (const off of this.unsubscribeServices) off();
    this.unsubscribeServices = [];
    if (this.upgradeTimer) clearInterval(this.upgradeTimer);
    this.updateObservers();
  }

  // ------------------------------------------------------------ 源选择

  private kindAvailable(kind: RemoteScreencastKind): boolean {
    const s = this.deps.settings.get();
    if (kind === 'browser') return !!this.deps.browser && s.browserUse?.enabled === true;
    return !!this.deps.computer && s.computerUse === true && computerUseSessionSupported();
  }

  private chooseKind(stream: SessionStream): RemoteScreencastKind | null {
    const hasBrowserTarget = this.router.hasKnownBrowserTarget(stream.sessionId);
    if (hasBrowserTarget) stream.browserAwaitTarget = false;
    if (stream.desired !== 'auto') {
      if (stream.desired === 'browser') {
        if (!this.kindAvailable('browser')) return null;
        const mode = this.deps.settings.get().browserUse?.mode ?? 'managed';
        const exitedChild = Boolean(stream.browserTargetSessionId && stream.browserTargetSessionId !== stream.sessionId);
        const waitUnpagedNonBuiltin = mode !== 'builtin' && this.router.hasAuthoritativeBrowserSessions();
        if (!hasBrowserTarget && (stream.browserAwaitTarget || exitedChild || waitUnpagedNonBuiltin)) {
          stream.browserAwaitTarget = true;
          return null;
        }
        return 'browser';
      }
      return this.kindAvailable(stream.desired) ? stream.desired : null;
    }
    const act = this.router.activityFor(stream.sessionId);
    const bActing = act.browser > 0 && this.kindAvailable('browser') && hasBrowserTarget;
    const cActing = act.computer > 0 && this.kindAvailable('computer');
    if (bActing) return 'browser'; // 并列时 browser 优先（冻结决策）
    if (cActing) return 'computer';
    if (stream.activeKind && this.kindAvailable(stream.activeKind)) {
      if (stream.activeKind !== 'browser' || hasBrowserTarget) return stream.activeKind; // 粘性
    }
    const avail = (['browser', 'computer'] as const).filter(
      (k) => this.kindAvailable(k) && (k !== 'browser' || hasBrowserTarget),
    );
    return avail.length === 1 ? avail[0]! : null; // 唯一可用源兜底；都无/两可 → 挂起等待
  }

  private reevaluate(stream: SessionStream): boolean {
    if (this.disposed || stream.subs.size === 0 || stream.suspended) return false;
    const prevKind = stream.activeKind;
    const want = this.chooseKind(stream);
    if (want === 'browser') {
      const wantTarget = this.router.resolveBrowserTargetSessionId(stream.sessionId);
      if (
        stream.activeKind === 'browser' &&
        stream.browserTargetSessionId === wantTarget &&
        (stream.browserCast || stream.browserStarting || Boolean(stream.retryTimer))
      ) {
        return false;
      }
      this.applyKind(stream, want, wantTarget);
      return stream.activeKind !== prevKind;
    }
    if (want === stream.activeKind && (want === null || stream.browserCast || stream.computerAttached || stream.browserStarting)) {
      return false;
    }
    this.applyKind(stream, want);
    return stream.activeKind !== prevKind;
  }

  private applyKind(stream: SessionStream, kind: RemoteScreencastKind | null, browserTargetSessionId?: string): void {
    stream.browserStartSeq++;
    if (stream.browserCast) {
      void stream.browserCast.stop();
      stream.browserCast = undefined;
    }
    stream.browserStarting = false;
    if (stream.activeKind === 'computer' && stream.computerAttached) {
      stream.computerAttached = false;
      this.releaseComputerStream();
    }
    if (stream.retryTimer) {
      clearTimeout(stream.retryTimer);
      stream.retryTimer = undefined;
    }
    stream.browserRestartPending = false;
    stream.activeKind = kind;
    stream.browserTargetSessionId =
      kind === 'browser' ? (browserTargetSessionId ?? this.router.resolveBrowserTargetSessionId(stream.sessionId)) : undefined;
    stream.lastFrame = undefined;
    stream.lastJpeg = undefined;
    for (const sub of stream.subs.values()) sub.deferred = undefined;
    this.pushState(stream, { activeKind: kind, paused: kind === null, reason: kind === null ? 'unavailable' : undefined, degraded: undefined, message: undefined });
    if (kind === 'browser') this.startBrowserSource(stream);
    if (kind === 'computer') this.attachComputerStream(stream);
  }

  private scheduleRetry(stream: SessionStream): void {
    if (stream.retryTimer || stream.suspended) return;
    stream.retryTimer = setTimeout(() => {
      stream.retryTimer = undefined;
      if (this.disposed || stream.subs.size === 0 || stream.suspended) return;
      if (this.reevaluate(stream)) this.updateObservers();
      // 源启动失败但源类型未变时（ensure 抛错等）主动再试。
      if (stream.activeKind === 'browser' && !stream.browserCast && !stream.browserStarting) this.startBrowserSource(stream);
      if (stream.activeKind === 'computer' && !stream.computerAttached) this.attachComputerStream(stream);
    }, SOURCE_RETRY_MS);
  }

  // ------------------------------------------------------------ 帧分发与端到端流控

  /** 按订阅能力分流：跳过后台连接、执行 ack 滑动窗口与宿主背压门控、按需复用 JPEG Buffer。 */
  private sendFrame(stream: SessionStream, sub: Subscription, frame: RemoteScreencastFrame, sharedJpeg?: Buffer): void {
    if (sub.hidden) return;
    const now = Date.now();
    if (sub.ack) {
      const inFlight = sub.lastSentFrameId - sub.lastAckedFrameId;
      if (inFlight >= MAX_IN_FLIGHT_FRAMES && now - sub.lastSentAt < ACK_STALL_TIMEOUT_MS) {
        sub.deferred = { frame, jpeg: sharedJpeg };
        return;
      }
    }
    if (sub.binary) {
      const jpeg = sharedJpeg ?? (frame.data ? Buffer.from(frame.data, 'base64') : undefined);
      if (!jpeg) return;
      const ok = this.deps.pushBinaryTo(sub.connId, frame, jpeg);
      if (ok === false) {
        stream.lastBackpressureAt = now;
        sub.deferred = { frame, jpeg };
        return;
      }
      sub.lastSentFrameId = frame.frameId;
      sub.lastSentAt = now;
      sub.deferred = undefined;
      return;
    }
    // 兼容老客户端 JSON base64 通道：仅在存在老客户端时惰性编码。
    const wireFrame = frame.data
      ? frame
      : sharedJpeg
        ? { ...frame, data: sharedJpeg.toString('base64') }
        : frame;
    if (!wireFrame.data) return;
    this.deps.pushTo(sub.connId, 'screencast.frame', wireFrame);
    sub.lastSentFrameId = frame.frameId;
    sub.lastSentAt = now;
    sub.deferred = undefined;
  }

  private fanoutFrame(stream: SessionStream, frame: RemoteScreencastFrame, rawJpeg?: Buffer): void {
    let jpeg = rawJpeg;
    let jsonFrame: RemoteScreencastFrame | undefined;
    for (const sub of stream.subs.values()) {
      if (sub.hidden) continue;
      if (sub.binary) {
        if (!jpeg && frame.data) jpeg = Buffer.from(frame.data, 'base64');
        this.sendFrame(stream, sub, frame, jpeg);
      } else {
        if (!jsonFrame) {
          jsonFrame = frame.data ? frame : jpeg ? { ...frame, data: jpeg.toString('base64') } : frame;
        }
        this.sendFrame(stream, sub, jsonFrame, jpeg);
      }
    }
  }

  // ------------------------------------------------------------ browser 源

  private startBrowserSource(stream: SessionStream): void {
    const browser = this.deps.browser;
    if (!browser || stream.browserStarting || this.disposed || stream.suspended) return;
    const targetSessionId = stream.browserTargetSessionId ?? this.router.resolveBrowserTargetSessionId(stream.sessionId);
    stream.browserTargetSessionId = targetSessionId;
    const startSeq = ++stream.browserStartSeq;
    stream.browserStarting = true;
    stream.browserRestartPending = false;
    const profile = PROFILES[stream.profileIdx] ?? PROFILES[0];
    browser
      .startScreencast(
        targetSessionId,
        { intervalMs: profile.intervalMs, quality: profile.quality, maxWidth: profile.maxWidth, maxHeight: profile.maxHeight },
        {
          onFrame: (f) => {
            if (stream.browserStartSeq === startSeq) this.onBrowserFrame(stream, f);
          },
          onState: (s) => {
            if (stream.browserStartSeq === startSeq) this.onBrowserState(stream, s);
          },
        },
      )
      .then((handle) => {
        if (stream.browserStartSeq !== startSeq) {
          void handle.stop();
          return;
        }
        stream.browserStarting = false;
        // 等待期间订阅已空/已切源/已暂停 → 立即停掉新流。
        if (this.disposed || stream.subs.size === 0 || stream.activeKind !== 'browser' || stream.suspended) {
          void handle.stop();
          return;
        }
        stream.browserCast = handle;
        // 启动期间档位发生变化 → 立即按最新档位重建，不静默丢流。
        if (stream.browserRestartPending) {
          stream.browserRestartPending = false;
          this.restartSource(stream);
        }
      })
      .catch((err) => {
        if (stream.browserStartSeq !== startSeq) return;
        stream.browserStarting = false;
        stream.browserRestartPending = false;
        if (err instanceof Error && err.name === 'ReuseNoPageError') {
          log.info(SCOPE, 'browser source awaiting live page', { sessionId: stream.sessionId, targetSessionId });
          if (stream.subs.size === 0 || stream.suspended) return;
          stream.browserAwaitTarget = true;
          const prevKind = stream.activeKind;
          this.applyKind(stream, null);
          if (stream.activeKind !== prevKind) this.updateObservers();
          return;
        }
        log.warn(SCOPE, 'browser source start failed', {
          sessionId: stream.sessionId,
          targetSessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        if (stream.subs.size === 0 || stream.suspended) return;
        this.pushState(stream, { paused: true, reason: 'unavailable', message: err instanceof Error ? err.message : String(err) });
        this.scheduleRetry(stream);
      });
  }

  private onBrowserFrame(stream: SessionStream, f: ScreencastFrameOut): void {
    if (stream.subs.size === 0 || stream.suspended) return;
    const now = Date.now();
    stream.lastSourceFrameAt = now;
    const frame: RemoteScreencastFrame = {
      sessionId: stream.sessionId,
      frameId: ++stream.frameSeq,
      timestamp: now,
      kind: 'browser',
      data: f.data,
      width: f.width,
      height: f.height,
      metadata: {
        ...(f.title ? { title: f.title } : {}),
        ...(f.url ? { url: f.url } : {}),
        ...(f.deviceWidth ? { deviceWidth: f.deviceWidth } : {}),
        ...(f.deviceHeight ? { deviceHeight: f.deviceHeight } : {}),
      },
    };
    stream.lastFrame = frame;
    stream.lastJpeg = f.jpeg;
    this.fanoutFrame(stream, frame, f.jpeg);
  }

  private onBrowserState(stream: SessionStream, s: ScreencastStateOut): void {
    if (stream.subs.size === 0 || stream.suspended) return;
    this.pushState(stream, { paused: s.paused, reason: s.reason, degraded: s.degraded, message: s.message });
    if (s.reason === 'error') {
      // 页关闭/崩溃：源已自停，等重估重建（页可能随后被工具链重新拉起）。
      stream.browserCast = undefined;
      this.scheduleRetry(stream);
    }
  }

  // ------------------------------------------------------------ computer 源（全局单例）

  private attachComputerStream(stream: SessionStream): void {
    const computer = this.deps.computer;
    if (!computer || this.disposed || stream.suspended) return;
    stream.computerAttached = true;
    this.computerRefs++;
    if (!this.computerHandle) {
      const profile = PROFILES[this.computerProfileIdx] ?? PROFILES[0];
      this.computerHandle = computer.startScreenStream(
        { intervalMs: Math.max(profile.intervalMs, 500), quality: profile.quality, maxDim: profile.maxWidth },
        { onFrame: (f) => this.onComputerFrame(f), onState: (s) => this.onComputerState(s) },
      );
    }
    // 附着即补最新桌面帧（仅当帧足够新鲜，防跨订阅回放陈旧历史帧跳闪）。
    if (this.computerLastRaw && Date.now() - this.computerLastRawAt <= FRESH_REPLAY_MS) {
      this.routeComputerFrame(stream, this.computerLastRaw, this.computerLastRawAt);
    }
    if (this.computerState.paused) {
      this.pushState(stream, { paused: true, reason: this.computerState.reason, message: this.computerState.message });
    }
  }

  private releaseComputerStream(): void {
    this.computerRefs = Math.max(0, this.computerRefs - 1);
    if (this.computerRefs === 0) {
      if (this.computerHandle) {
        this.computerHandle.stop();
        this.computerHandle = undefined;
      }
      this.computerState = { paused: false };
      this.computerLastRaw = undefined;
      this.computerLastRawAt = 0;
      this.computerProfileIdx = 0;
    }
  }

  private onComputerFrame(raw: ComputerStreamFrame): void {
    const capturedAt = Date.now();
    this.computerLastRaw = raw;
    this.computerLastRawAt = capturedAt;
    for (const stream of this.streams.values()) {
      if (stream.activeKind === 'computer' && stream.computerAttached && !stream.suspended) {
        this.routeComputerFrame(stream, raw, capturedAt);
      }
    }
  }

  private routeComputerFrame(stream: SessionStream, raw: ComputerStreamFrame, capturedAt: number): void {
    if (stream.subs.size === 0 || stream.suspended) return;
    stream.lastSourceFrameAt = capturedAt;
    const frame: RemoteScreencastFrame = {
      sessionId: stream.sessionId,
      frameId: ++stream.frameSeq,
      timestamp: capturedAt,
      kind: 'computer',
      data: raw.data,
      width: raw.width,
      height: raw.height,
      metadata: { screenWidth: raw.screenWidth, screenHeight: raw.screenHeight },
    };
    stream.lastFrame = frame;
    stream.lastJpeg = raw.jpeg;
    this.fanoutFrame(stream, frame, raw.jpeg);
  }

  private onComputerState(s: ComputerStreamState): void {
    this.computerState = s;
    for (const stream of this.streams.values()) {
      if (stream.activeKind !== 'computer' || !stream.computerAttached || stream.suspended) continue;
      this.pushState(stream, { paused: s.paused, reason: s.reason, message: s.message });
    }
  }

  // ------------------------------------------------------------ 状态推送与观测者计数

  private pushState(stream: SessionStream, partial: Partial<RemoteScreencastState>): void {
    const merged = this.mergeStreamState(stream, partial);
    const json = JSON.stringify(merged);
    for (const sub of stream.subs.values()) {
      if (sub.lastStateJson === json) continue;
      sub.lastStateJson = json;
      this.deps.pushTo(sub.connId, 'screencast.state', merged);
    }
  }

  private pushStateTo(sub: Subscription, stream: SessionStream, partial: Partial<RemoteScreencastState>, force = false): void {
    const merged = this.mergeStreamState(stream, partial);
    const json = JSON.stringify(merged);
    if (!force && sub.lastStateJson === json) return;
    sub.lastStateJson = json;
    this.deps.pushTo(sub.connId, 'screencast.state', merged);
  }

  private mergeStreamState(stream: SessionStream, partial: Partial<RemoteScreencastState>): RemoteScreencastState {
    // 语义合并：缺省字段沿用上轮值（observer 计数等边沿推送不得冲掉 paused/reason）；
    // 显式 undefined 字段视为清除（如 reason 恢复时）。
    const merged: RemoteScreencastState = { ...stream.state };
    const bag = merged as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(partial)) {
      if (v === undefined) delete bag[k];
      else bag[k] = v;
    }
    merged.sessionId = stream.sessionId;
    merged.activeKind = stream.activeKind;
    merged.observers = this.countObservers();
    stream.state = merged;
    return merged;
  }

  private countObservers(): number {
    let n = 0;
    for (const s of this.streams.values()) n += s.subs.size;
    return n;
  }

  /** 面板知悉徽标：按活跃源分别计数（browser/computer 各自观测设备数）。 */
  private updateObservers(): void {
    let nB = 0;
    let nC = 0;
    for (const s of this.streams.values()) {
      if (s.activeKind === 'browser') nB += s.subs.size;
      else if (s.activeKind === 'computer') nC += s.subs.size;
    }
    this.deps.browser?.setRemoteObservers(nB);
    this.deps.computer?.setRemoteObservers(nC);
    for (const s of this.streams.values()) this.pushState(s, {});
  }

  // ------------------------------------------------------------ 宿主归属解析与 acting 聚合投影

  private onServiceState(
    kind: RemoteScreencastKind,
    state: BrowserPanelState | ComputerPanelState,
    acting: ReadonlyMap<string, number>,
    inFlightSummaries?: ReadonlyMap<string, string>,
  ): void {
    if (this.disposed) return;
    this.router.ingestServiceState(kind, state, acting, inFlightSummaries);
    // acting 边沿驱动 auto 源重估，以及显式/活跃 browser 目标切换与退场跟随。
    let kindChanged = false;
    for (const stream of this.streams.values()) {
      if (stream.desired === 'auto' || (kind === 'browser' && stream.desired === 'browser')) {
        if (this.reevaluate(stream)) kindChanged = true;
      }
    }
    if (kindChanged) this.updateObservers();
  }

  /** 会话关闭/删除清理：回收路由缓存与不可见会话流，并重估受影响流。 */
  dropSession(sessionId: string, opts?: { deleted?: boolean }): void {
    if (this.disposed || !sessionId) return;
    this.router.dropSession(sessionId);
    let changed = false;
    const ownStream = this.streams.get(sessionId);
    if (ownStream) {
      if (opts?.deleted || !this.router.isHostVisible(sessionId)) {
        this.destroyStream(ownStream);
        changed = true;
      } else if (this.reevaluate(ownStream)) {
        changed = true;
      }
    }
    for (const stream of this.streams.values()) {
      if (stream.browserTargetSessionId === sessionId || stream.desired === 'auto') {
        if (this.reevaluate(stream)) changed = true;
      }
    }
    if (changed) this.updateObservers();
  }

  /** 会话列表/归档变更对账：清理失效映射与已归档/删除宿主观测流。 */
  reconcileSessions(): void {
    if (this.disposed) return;
    this.router.reconcileSessions();
    let changed = false;
    for (const [sid, stream] of [...this.streams.entries()]) {
      if (!this.router.isHostVisible(sid)) {
        this.destroyStream(stream);
        changed = true;
      } else if ((stream.desired === 'auto' || stream.desired === 'browser') && this.reevaluate(stream)) {
        changed = true;
      }
    }
    if (changed) this.updateObservers();
  }

  /** 某会话当前是否有工具活动（LivePill 之外，手机端订阅前预查可用）。 */
  activityFor(sessionId: string): { browser: number; computer: number } {
    return this.router.activityFor(sessionId);
  }

  toolActivitiesFor(sessionId: string): RemoteToolActivity[] {
    return this.router.toolActivitiesFor(sessionId);
  }

  // ------------------------------------------------------------ 手动单帧

  async snapshot(sessionId: string): Promise<RemoteScreencastSnapshotResult> {
    const stream = this.streams.get(sessionId);
    const kind =
      stream?.activeKind ??
      (this.kindAvailable('browser') && this.router.hasKnownBrowserTarget(sessionId)
        ? 'browser'
        : this.kindAvailable('computer')
          ? 'computer'
          : null);
    if (kind === 'browser' && this.deps.browser) {
      const targetSid = stream?.browserTargetSessionId ?? this.router.resolveBrowserTargetSessionId(sessionId);
      const r = await this.deps.browser.captureNow(targetSid).catch(() => undefined);
      return { frame: r ? { kind: 'browser', data: r.data, width: r.width, height: r.height, timestamp: Date.now() } : null };
    }
    if (kind === 'computer' && this.deps.computer) {
      const r = await this.deps.computer.captureNow().catch(() => undefined);
      return { frame: r ? { kind: 'computer', data: r.data, width: r.width, height: r.height, timestamp: Date.now() } : null };
    }
    return { frame: null };
  }

  // ------------------------------------------------------------ 触控接管

  /** screencast.input 闸口：总开关 → 源档位 → 设备口令放行 → 坐标反算 → 服务层注入。 */
  async input(deviceId: string, params: Record<string, unknown>): Promise<{ ok: true }> {
    const cfg = this.deps.settings.get().remote?.screencastInput ?? {};
    if (cfg.enabled === false) throw new RemoteError(SCREENCAST_ERR.inputDisabled, 'input_disabled');
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const stream = this.streams.get(sessionId);
    const kind = stream?.activeKind ?? null;
    if (!stream || !kind) throw new RemoteError(SCREENCAST_ERR.unavailable, 'no_active_source');
    // 源档位（无 always 档：pin 源与低风险源一样要口令，off = 结构性禁止）。
    if (kind === 'browser') {
      const mode = this.deps.settings.get().browserUse?.mode ?? 'managed';
      if (mode === 'everyday' && cfg.everyday === 'off') throw new RemoteError(SCREENCAST_ERR.inputDisabled, 'input_disabled_everyday');
    }
    if (kind === 'computer' && cfg.computer === 'off') throw new RemoteError(SCREENCAST_ERR.inputDisabled, 'input_disabled_computer');
    if (!this.deps.unlock.isUnlocked(deviceId)) {
      throw new RemoteError(SCREENCAST_ERR.inputLocked, 'input_locked', { pinSet: this.deps.unlock.pinSet });
    }
    const action = this.buildAction(kind, stream, params);
    const svc = kind === 'browser' ? this.deps.browser : this.deps.computer;
    if (!svc) throw new RemoteError(SCREENCAST_ERR.unavailable, 'screencast_unavailable');
    const targetSid =
      kind === 'browser'
        ? (stream.browserTargetSessionId ?? this.router.resolveBrowserTargetSessionId(sessionId))
        : this.router.resolveComputerInputSessionId(sessionId);
    try {
      await svc.remoteInput(targetSid, action);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RemoteError(SCREENCAST_ERR.unavailable, msg === 'locked' ? 'desktop_locked' : 'input_failed', { detail: msg.slice(0, 120) });
    }
    return { ok: true };
  }

  /** 帧像素坐标 → 目标空间（browser CSS 视口 / computer 桌面坐标）。 */
  private buildAction(kind: RemoteScreencastKind, stream: SessionStream, params: Record<string, unknown>): RemoteInputAction {
    const inputKind = typeof params.kind === 'string' ? params.kind : '';
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const clamp = (v: number, limit: number): number => Math.max(-limit, Math.min(limit, v));
    const mapPoint = (): { x: number; y: number } => {
      const x = num(params.x);
      const y = num(params.y);
      if (x === undefined || y === undefined) throw new RemoteError(-32602, 'invalid_params: x/y');
      const f = stream.lastFrame;
      if (!f || f.width <= 0 || f.height <= 0 || Date.now() - f.timestamp > INPUT_FRAME_FRESH_MS) {
        // 无新鲜帧时按原样透传（帧与目标同空间的概率高；过期帧宁缺毋滥由下方 clamp 兜住）。
        return { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) };
      }
      const m = f.metadata ?? {};
      const tw = kind === 'browser' ? (m.deviceWidth ?? f.width) : (m.screenWidth ?? f.width);
      const th = kind === 'browser' ? (m.deviceHeight ?? f.height) : (m.screenHeight ?? f.height);
      return {
        x: Math.max(0, Math.min(tw - 1, Math.round((x * tw) / f.width))),
        y: Math.max(0, Math.min(th - 1, Math.round((y * th) / f.height))),
      };
    };
    switch (inputKind) {
      case 'click':
      case 'rightClick': {
        const p = mapPoint();
        return { kind: inputKind, x: p.x, y: p.y };
      }
      case 'wheel': {
        const p = mapPoint();
        const rawDeltaY = num(params.deltaY) ?? 0;
        const rawDeltaX = num(params.deltaX) ?? 0;
        const wheelDom = params.wheelMode === 'dom';
        const f = stream.lastFrame;
        if (kind === 'browser') {
          const scaleY = f && f.height > 0 ? (f.metadata?.deviceHeight ?? f.height) / f.height : 1;
          const scaleX = f && f.width > 0 ? (f.metadata?.deviceWidth ?? f.width) / f.width : 1;
          const deltaY = clamp(Math.round(rawDeltaY * scaleY), MAX_BROWSER_WHEEL_DELTA);
          const deltaX = clamp(Math.round(rawDeltaX * scaleX), MAX_BROWSER_WHEEL_DELTA);
          return { kind: 'wheel', x: p.x, y: p.y, deltaY, ...(deltaX !== 0 ? { deltaX } : {}) };
        }
        // computer：Win32 MOUSEEVENTF_WHEEL / X11 button4-5 均以正值向上、120/格；
        // wheelMode='dom' 时按标准 DOM（正=下）取反并按 120 刻度归一化，且钳位防阻塞侧车。
        if (wheelDom) {
          const notches = rawDeltaY === 0 ? 0 : Math.sign(-rawDeltaY) * Math.max(1, Math.round(Math.abs(rawDeltaY) / 80));
          const deltaY = clamp(notches * 120, MAX_COMPUTER_WHEEL_DELTA);
          return { kind: 'wheel', x: p.x, y: p.y, deltaY };
        }
        const scale = f && f.height > 0 ? (f.metadata?.screenHeight ?? f.height) / f.height : 1;
        return { kind: 'wheel', x: p.x, y: p.y, deltaY: clamp(Math.round(rawDeltaY * scale), MAX_COMPUTER_WHEEL_DELTA) };
      }
      case 'key': {
        const key = typeof params.key === 'string' ? KEY_MAP[params.key] : undefined;
        if (!key) throw new RemoteError(-32602, 'invalid_params: key');
        return { kind: 'key', key: kind === 'browser' ? key.browser : key.computer };
      }
      case 'text': {
        const text = typeof params.text === 'string' ? params.text : '';
        if (!text || text.length > 2000) throw new RemoteError(-32602, 'invalid_params: text');
        return { kind: 'text', text };
      }
      default:
        throw new RemoteError(-32602, 'invalid_params: kind');
    }
  }

  // ------------------------------------------------------------ 自适应降级与 ACK 释放

  /** 手机端滞后上报与解码确认（screencast.stat）：
   *  - ackFrameId 推进该 conn 滑动窗口，并立即释放挂起的最新待发帧；
   *  - behindMs 超阈值无论是否已触底均刷新 lastDegradeAt（杜绝触底 45s 误升档振荡）；
   *  - 升档后短时间内再次降档则指数拉长升档冷却（45s→90s→180s）。 */
  stat(
    sessionId: string,
    behindMs: unknown,
    opts?: { connId?: string; ackFrameId?: unknown },
  ): void {
    const stream = this.streams.get(sessionId);
    if (!stream) return;
    const now = Date.now();
    // 1. 端到端滑动窗口确认
    const sub = opts?.connId ? stream.subs.get(opts.connId) : undefined;
    if (sub && typeof opts?.ackFrameId === 'number' && Number.isFinite(opts.ackFrameId)) {
      if (opts.ackFrameId > sub.lastAckedFrameId) {
        sub.lastAckedFrameId = opts.ackFrameId;
      }
      if (sub.deferred && !sub.hidden) {
        const pending = sub.deferred;
        sub.deferred = undefined;
        this.sendFrame(stream, sub, pending.frame, pending.jpeg);
      }
    }
    // 2. 滞后降档 / 健康回执
    if (typeof behindMs !== 'number' || !Number.isFinite(behindMs)) return;
    if (behindMs > DEGRADE_BEHIND_MS) {
      const prevDegradeAt = stream.lastDegradeAt;
      stream.lastDegradeAt = now;
      if (stream.lastUpgradeAt > 0 && now - stream.lastUpgradeAt < RAPID_REDEGRADE_MS) {
        stream.upgradeCooldownMs = Math.min(UPGRADE_MAX_COOLDOWN_MS, stream.upgradeCooldownMs * 2);
      }
      if (stream.profileIdx < PROFILES.length - 1 && now - prevDegradeAt > DEGRADE_GAP_MS) {
        stream.profileIdx++;
        log.info(SCOPE, 'profile degraded', { sessionId, profileIdx: stream.profileIdx, behindMs: Math.round(behindMs) });
        this.restartSource(stream);
      }
      return;
    }
    if (behindMs < HEALTHY_BEHIND_MS) {
      stream.lastClientHealthyAt = now;
    }
  }

  /** 档位变化经重启源生效（CDP screencast 只认启动参数；computer 循环即改即生效）。 */
  private restartSource(stream: SessionStream): void {
    if (stream.suspended) return;
    if (stream.activeKind === 'browser') {
      if (stream.browserStarting) {
        stream.browserRestartPending = true;
        return;
      }
      if (stream.browserCast) {
        void stream.browserCast.stop();
        stream.browserCast = undefined;
      }
      this.startBrowserSource(stream);
      return;
    }
    if (stream.activeKind === 'computer') {
      // computer 全局单例流：档位取所有附着流的最低（最保守，即 profileIdx 最大）档。
      const targetIdx = this.targetComputerProfileIdx();
      if (targetIdx !== this.computerProfileIdx) {
        this.computerProfileIdx = targetIdx;
        this.restartComputerLoop();
      }
    }
  }

  private targetComputerProfileIdx(): number {
    let worst = 0;
    for (const s of this.streams.values()) {
      if (s.activeKind === 'computer' && s.computerAttached && !s.suspended && s.profileIdx > worst) {
        worst = s.profileIdx;
      }
    }
    return worst;
  }

  private restartComputerLoop(): void {
    const c = this.deps.computer;
    if (!this.computerHandle || !c) return;
    this.computerHandle.stop();
    const profile = PROFILES[this.computerProfileIdx] ?? PROFILES[0];
    this.computerHandle = c.startScreenStream(
      { intervalMs: Math.max(profile.intervalMs, 500), quality: profile.quality, maxDim: profile.maxWidth },
      { onFrame: (f) => this.onComputerFrame(f), onState: (s) => this.onComputerState(s) },
    );
  }

  private scanUpgrades(): void {
    if (this.disposed) return;
    const now = Date.now();
    for (const stream of this.streams.values()) {
      if (stream.suspended || stream.profileIdx === 0) continue;
      if (now - stream.lastDegradeAt < stream.upgradeCooldownMs) continue;
      if (now - stream.lastBackpressureAt < stream.upgradeCooldownMs) continue;
      if (stream.lastSourceFrameAt === 0 || now - stream.lastSourceFrameAt > UPGRADE_AFTER_MS) continue;
      const hasAckSub = [...stream.subs.values()].some((s) => s.ack && !s.hidden);
      if (hasAckSub && now - stream.lastClientHealthyAt > UPGRADE_AFTER_MS) continue;
      stream.profileIdx--;
      stream.lastUpgradeAt = now;
      stream.lastDegradeAt = now;
      log.info(SCOPE, 'profile upgraded', { sessionId: stream.sessionId, profileIdx: stream.profileIdx });
      this.restartSource(stream);
    }
    // computer 全局档位跟随附着流的最保守档（Math.max）回升。
    const targetIdx = this.targetComputerProfileIdx();
    if (targetIdx !== this.computerProfileIdx && this.computerHandle) {
      this.computerProfileIdx = targetIdx;
      this.restartComputerLoop();
    }
  }
}
