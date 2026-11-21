/**
 * ScreencastHub — 手机画面观测/接管的统一枢纽（远程控制子系统）。
 *
 * 职责：
 * 1. 订阅管理：sessionId → 订阅设备集合（connId 粒度，断线即清）；同会话多设备
 *    共享同一条源流，最后退订才停源（browser 源随会话流，computer 源全局单例
 *    扇出——屏幕只有一块）。
 * 2. 源选择：desired=auto 时按 acting 活动源选择（browser/computer 并列时
 *    browser 优先），无活动源时粘性保持现源、唯一可用源兜底，否则挂起等待；
 *    acting 边沿/订阅变化/源异常都触发重估。
 * 3. 帧分发：源帧 → 打包 RemoteScreencastFrame（frameId/timestamp/kind/元数据）
 *    → 逐订阅 conn 单播；新订阅者立即补最新帧（秒显）。
 * 4. 触控接管闸口：总开关 → 源档位（everyday/computer 可 off）→ 设备级口令放行
 *    （InputUnlockManager）→ 帧坐标反算（帧像素 → CSS 视口/桌面物理像素）→
 *    服务层 remoteInput。全部校验不过一律 RemoteError，码见 SCREENCAST_ERR。
 * 5. 自适应降级：手机端滞后上报（screencast.stat behindMs）逐档降帧率/画质，
 *    持续健康 45s 逐档回升；降级经重启源生效（CDP screencast 只认启动参数）。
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
/** 连续健康窗口（手机上报 behindMs 低于阈值）后允许回升档位的等待。 */
const UPGRADE_AFTER_MS = 45_000;
const HEALTHY_BEHIND_MS = 800;
/** 档位回升扫描周期。 */
const UPGRADE_SCAN_MS = 15_000;
/** 注入坐标反算的帧新鲜度上限（过期帧的落点已不可信）。 */
const INPUT_FRAME_FRESH_MS = 10_000;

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

interface Subscription {
  connId: string;
  deviceId: string;
  desired: RemoteScreencastDesired;
  /** 二进制帧能力（subscribe params.binary=true 声明）：JPEG 直发去 base64 税。 */
  binary: boolean;
}

interface SessionStream {
  sessionId: string;
  subs: Map<string, Subscription>;
  desired: RemoteScreencastDesired;
  activeKind: RemoteScreencastKind | null;
  /** browser 源句柄（computer 源是 hub 全局单例，不在此）。 */
  browserCast?: { stop: () => Promise<void> };
  browserStarting: boolean;
  /** computer 源附着计数依据（true = 本流占了一份全局 computer 引用）。 */
  computerAttached: boolean;
  frameSeq: number;
  lastFrame?: RemoteScreencastFrame;
  profileIdx: number;
  retryTimer?: NodeJS.Timeout;
  lastDegradeAt: number;
  lastHealthyAt: number;
  /** 最近一次外发的状态快照 JSON（去重推送）。 */
  lastStateJson: string;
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
  /** 二进制帧单播（JPEG 原始字节；RemoteService 经腿 sendBinary → relay 原样转发）。 */
  pushBinaryTo: (connId: string, frame: RemoteScreencastFrame, jpeg: Buffer) => void;
  /** 会话远程事件可见性（非归档/非赛马；RemoteService metaOf + isRemoteEventVisible）。 */
  isSessionVisible: (sessionId: string) => boolean;
}

export class ScreencastHub {
  private readonly streams = new Map<string, SessionStream>();
  /** acting 投影的上一份快照（边沿 diff 用）。 */
  private acting: Record<RemoteScreencastKind, ReadonlyMap<string, number>> = {
    browser: new Map(),
    computer: new Map(),
  };
  private readonly toolActivities: Record<RemoteScreencastKind, Map<string, RemoteToolActivity>> = {
    browser: new Map(),
    computer: new Map(),
  };
  private unsubscribeServices: Array<() => void> = [];
  private upgradeTimer?: NodeJS.Timeout;
  private disposed = false;

  /** computer 全局单源流（多会话观测共享一次抓帧循环）。 */
  private computerHandle?: { stop: () => void };
  private computerRefs = 0;
  private computerLastRaw?: ComputerStreamFrame;
  private computerState: ComputerStreamState = { paused: false };
  private computerProfileIdx = 0;

  constructor(private readonly deps: ScreencastHubDeps) {
    if (deps.browser) {
      this.unsubscribeServices.push(
        deps.browser.onStateChange((state, acting) => this.onServiceState('browser', state, acting)),
      );
    }
    if (deps.computer) {
      this.unsubscribeServices.push(
        deps.computer.onStateChange((state, acting) => this.onServiceState('computer', state, acting)),
      );
    }
    this.upgradeTimer = setInterval(() => this.scanUpgrades(), UPGRADE_SCAN_MS);
  }

  /** 口令放行管理器（rpcHandler 的 unlockInput 委托）。 */
  get unlock(): InputUnlockManager {
    return this.deps.unlock;
  }

  // ------------------------------------------------------------ 订阅管理

  subscribe(connId: string, deviceId: string, sessionId: string, desired: RemoteScreencastDesired, binary = false): RemoteScreencastSubscribeResult {
    if (this.disposed) throw new RemoteError(SCREENCAST_ERR.unavailable, 'screencast_unavailable');
    let stream = this.streams.get(sessionId);
    if (!stream) {
      stream = {
        sessionId,
        subs: new Map(),
        desired,
        activeKind: null,
        browserStarting: false,
        computerAttached: false,
        frameSeq: 0,
        profileIdx: 0,
        lastDegradeAt: 0,
        lastHealthyAt: Date.now(),
        lastStateJson: '',
        state: { sessionId, ...wireClearField('activeKind') },
      };
      this.streams.set(sessionId, stream);
    }
    const sub: Subscription = { connId, deviceId, desired, binary };
    stream.subs.set(connId, sub);
    stream.desired = desired; // 多设备分歧时以最新订阅意图为准
    log.info(SCOPE, 'subscribed', { sessionId, desired, conns: stream.subs.size, binary });
    this.reevaluate(stream);
    // 新订阅者立即补最新帧（秒显）+ 状态快照（force 绕过流级去重——去重键是流
    // 而非 conn，否则同状态会挡住后订阅设备的首次下发）。
    if (stream.lastFrame) this.sendFrame(sub, stream.lastFrame);
    this.pushStateTo(connId, stream, {}, true);
    this.updateObservers();
    return { ok: true, activeKind: stream.activeKind };
  }

  unsubscribe(connId: string, sessionId: string): void {
    const stream = this.streams.get(sessionId);
    if (!stream) return;
    stream.subs.delete(connId);
    if (stream.subs.size === 0) this.destroyStream(stream);
    this.updateObservers();
  }

  /** conn 断开清理（RemoteService 连接生命周期接线）。 */
  detachConn(connId: string): void {
    for (const stream of [...this.streams.values()]) {
      if (!stream.subs.has(connId)) continue;
      stream.subs.delete(connId);
      if (stream.subs.size === 0) this.destroyStream(stream);
    }
    this.updateObservers();
  }

  private destroyStream(stream: SessionStream): void {
    if (stream.retryTimer) clearTimeout(stream.retryTimer);
    void stream.browserCast?.stop();
    stream.browserCast = undefined;
    if (stream.computerAttached) {
      stream.computerAttached = false;
      this.releaseComputerStream();
    }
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
    if (stream.desired !== 'auto') return this.kindAvailable(stream.desired) ? stream.desired : null;
    const bActing = (this.acting.browser.get(stream.sessionId) ?? 0) > 0 && this.kindAvailable('browser');
    const cActing = (this.acting.computer.get(stream.sessionId) ?? 0) > 0 && this.kindAvailable('computer');
    if (bActing) return 'browser'; // 并列时 browser 优先（冻结决策）
    if (cActing) return 'computer';
    if (stream.activeKind && this.kindAvailable(stream.activeKind)) return stream.activeKind; // 粘性
    const avail = (['browser', 'computer'] as const).filter((k) => this.kindAvailable(k));
    return avail.length === 1 ? avail[0]! : null; // 唯一可用源兜底；都无/两可 → 挂起等待
  }

  private reevaluate(stream: SessionStream): void {
    if (this.disposed || stream.subs.size === 0) return;
    const want = this.chooseKind(stream);
    if (want === stream.activeKind && (want === null || stream.browserCast || stream.computerAttached || stream.browserStarting)) return;
    this.applyKind(stream, want);
  }

  private applyKind(stream: SessionStream, kind: RemoteScreencastKind | null): void {
    if (stream.activeKind === 'browser' && stream.browserCast) {
      void stream.browserCast.stop();
      stream.browserCast = undefined;
    }
    if (stream.activeKind === 'computer' && stream.computerAttached) {
      stream.computerAttached = false;
      this.releaseComputerStream();
    }
    stream.activeKind = kind;
    stream.lastFrame = undefined;
    this.pushState(stream, { activeKind: kind, paused: kind === null, reason: kind === null ? 'unavailable' : undefined, degraded: undefined, message: undefined });
    if (kind === 'browser') this.startBrowserSource(stream);
    if (kind === 'computer') this.attachComputerStream(stream);
  }

  private scheduleRetry(stream: SessionStream): void {
    if (stream.retryTimer) return;
    stream.retryTimer = setTimeout(() => {
      stream.retryTimer = undefined;
      if (this.disposed || stream.subs.size === 0) return;
      this.reevaluate(stream);
      // 源启动失败但源类型未变时（ensure 抛错等）主动再试。
      if (stream.activeKind === 'browser' && !stream.browserCast && !stream.browserStarting) this.startBrowserSource(stream);
      if (stream.activeKind === 'computer' && !stream.computerAttached) this.attachComputerStream(stream);
    }, SOURCE_RETRY_MS);
  }

  // ------------------------------------------------------------ 帧分发

  /** 按订阅能力分流：binary conn 走 JPEG 直发（解码一次复用），其余保持 JSON base64。 */
  private sendFrame(sub: Subscription, frame: RemoteScreencastFrame, sharedJpeg?: Buffer): void {
    if (sub.binary) {
      this.deps.pushBinaryTo(sub.connId, frame, sharedJpeg ?? Buffer.from(frame.data, 'base64'));
      return;
    }
    this.deps.pushTo(sub.connId, 'screencast.frame', frame);
  }

  private fanoutFrame(stream: SessionStream, frame: RemoteScreencastFrame): void {
    let jpeg: Buffer | undefined;
    for (const sub of stream.subs.values()) {
      if (sub.binary && !jpeg) jpeg = Buffer.from(frame.data, 'base64');
      this.sendFrame(sub, frame, jpeg);
    }
  }

  // ------------------------------------------------------------ browser 源

  private startBrowserSource(stream: SessionStream): void {
    const browser = this.deps.browser;
    if (!browser || stream.browserStarting || this.disposed) return;
    stream.browserStarting = true;
    const profile = PROFILES[stream.profileIdx] ?? PROFILES[0];
    browser
      .startScreencast(stream.sessionId, { intervalMs: profile.intervalMs, quality: profile.quality, maxWidth: profile.maxWidth, maxHeight: profile.maxHeight }, {
        onFrame: (f) => this.onBrowserFrame(stream, f),
        onState: (s) => this.onBrowserState(stream, s),
      })
      .then((handle) => {
        stream.browserStarting = false;
        // 等待期间订阅已空/已切源 → 立即停掉新流。
        if (this.disposed || stream.subs.size === 0 || stream.activeKind !== 'browser') {
          void handle.stop();
          return;
        }
        stream.browserCast = handle;
      })
      .catch((err) => {
        stream.browserStarting = false;
        log.warn(SCOPE, 'browser source start failed', { sessionId: stream.sessionId, error: err instanceof Error ? err.message : String(err) });
        if (stream.subs.size === 0) return;
        this.pushState(stream, { paused: true, reason: 'unavailable', message: err instanceof Error ? err.message : String(err) });
        this.scheduleRetry(stream);
      });
  }

  private onBrowserFrame(stream: SessionStream, f: ScreencastFrameOut): void {
    if (stream.subs.size === 0) return;
    stream.lastHealthyAt = Date.now();
    const frame: RemoteScreencastFrame = {
      sessionId: stream.sessionId,
      frameId: ++stream.frameSeq,
      timestamp: Date.now(),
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
    this.fanoutFrame(stream, frame);
  }

  private onBrowserState(stream: SessionStream, s: ScreencastStateOut): void {
    if (stream.subs.size === 0) return;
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
    if (!computer || this.disposed) return;
    stream.computerAttached = true;
    this.computerRefs++;
    if (!this.computerHandle) {
      const profile = PROFILES[this.computerProfileIdx] ?? PROFILES[0];
      this.computerHandle = computer.startScreenStream(
        { intervalMs: Math.max(profile.intervalMs, 500), quality: profile.quality, maxDim: profile.maxWidth },
        { onFrame: (f) => this.onComputerFrame(f), onState: (s) => this.onComputerState(s) },
      );
    }
    // 附着即补最新桌面帧（秒显）。
    if (this.computerLastRaw) this.routeComputerFrame(stream, this.computerLastRaw);
    if (this.computerState.paused) {
      this.pushState(stream, { paused: true, reason: this.computerState.reason, message: this.computerState.message });
    }
  }

  private releaseComputerStream(): void {
    this.computerRefs = Math.max(0, this.computerRefs - 1);
    if (this.computerRefs === 0 && this.computerHandle) {
      this.computerHandle.stop();
      this.computerHandle = undefined;
      this.computerState = { paused: false };
    }
  }

  private onComputerFrame(raw: ComputerStreamFrame): void {
    this.computerLastRaw = raw;
    for (const stream of this.streams.values()) {
      if (stream.activeKind === 'computer' && stream.computerAttached) this.routeComputerFrame(stream, raw);
    }
  }

  private routeComputerFrame(stream: SessionStream, raw: ComputerStreamFrame): void {
    if (stream.subs.size === 0) return;
    stream.lastHealthyAt = Date.now();
    const frame: RemoteScreencastFrame = {
      sessionId: stream.sessionId,
      frameId: ++stream.frameSeq,
      timestamp: Date.now(),
      kind: 'computer',
      data: raw.data,
      width: raw.width,
      height: raw.height,
      metadata: { screenWidth: raw.screenWidth, screenHeight: raw.screenHeight },
    };
    stream.lastFrame = frame;
    this.fanoutFrame(stream, frame);
  }

  private onComputerState(s: ComputerStreamState): void {
    this.computerState = s;
    for (const stream of this.streams.values()) {
      if (stream.activeKind !== 'computer' || !stream.computerAttached) continue;
      this.pushState(stream, { paused: s.paused, reason: s.reason, message: s.message });
    }
  }

  // ------------------------------------------------------------ 状态推送与观测者计数

  private pushState(stream: SessionStream, partial: Partial<RemoteScreencastState>): void {
    for (const connId of stream.subs.keys()) this.pushStateTo(connId, stream, partial);
  }

  private pushStateTo(connId: string, stream: SessionStream, partial: Partial<RemoteScreencastState>, force = false): void {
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
    const json = JSON.stringify(merged);
    if (!force && json === stream.lastStateJson) return;
    stream.lastStateJson = json;
    this.deps.pushTo(connId, 'screencast.state', merged);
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

  // ------------------------------------------------------------ acting 投影

  private onServiceState(kind: RemoteScreencastKind, state: BrowserPanelState | ComputerPanelState, acting: ReadonlyMap<string, number>): void {
    if (this.disposed) return;
    const prev = this.acting[kind];
    const allKeys = new Set([...prev.keys(), ...acting.keys()]);
    for (const sid of allKeys) {
      const was = prev.get(sid) ?? 0;
      const now = acting.get(sid) ?? 0;
      const summary = now > 0 ? state.actions.find((a) => a.sessionId === sid)?.summary : undefined;
      const activity: RemoteToolActivity = {
        sessionId: sid,
        kind,
        acting: now > 0,
        running: now,
        ...(summary ? { summary } : {}),
        at: Date.now(),
      };
      if (now > 0) this.toolActivities[kind].set(sid, activity);
      else this.toolActivities[kind].delete(sid);
      if (was === now || !this.deps.isSessionVisible(sid)) continue;
      this.deps.pushAll('session.toolActivity', activity);
    }
    // 必须快照拷贝：acting 是 ActingLedger 内部的活 Map（原地增删），持有引用会让
    // 下一次 diff 变成「自己比自己」——边沿事件永远不再触发（实测首条后全静默）。
    this.acting[kind] = new Map(acting);
    // acting 边沿驱动 auto 源重估。
    for (const stream of this.streams.values()) {
      if (stream.desired === 'auto') this.reevaluate(stream);
    }
  }

  /** 某会话当前是否有工具活动（LivePill 之外，手机端订阅前预查可用）。 */
  activityFor(sessionId: string): { browser: number; computer: number } {
    return { browser: this.acting.browser.get(sessionId) ?? 0, computer: this.acting.computer.get(sessionId) ?? 0 };
  }

  toolActivitiesFor(sessionId: string): RemoteToolActivity[] {
    const activities: RemoteToolActivity[] = [];
    for (const kind of ['browser', 'computer'] as const) {
      const activity = this.toolActivities[kind].get(sessionId);
      if (activity && activity.running > 0) activities.push({ ...activity });
    }
    return activities;
  }

  // ------------------------------------------------------------ 手动单帧

  async snapshot(sessionId: string): Promise<RemoteScreencastSnapshotResult> {
    const stream = this.streams.get(sessionId);
    const kind = stream?.activeKind ?? (this.kindAvailable('browser') ? 'browser' : this.kindAvailable('computer') ? 'computer' : null);
    if (kind === 'browser' && this.deps.browser) {
      const r = await this.deps.browser.captureNow(sessionId).catch(() => undefined);
      return { frame: r ? { kind: 'browser', data: r.data, width: r.width, height: r.height } : null };
    }
    if (kind === 'computer' && this.deps.computer) {
      const r = await this.deps.computer.captureNow().catch(() => undefined);
      return { frame: r ? { kind: 'computer', data: r.data, width: r.width, height: r.height } : null };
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
    try {
      await svc.remoteInput(sessionId, action);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RemoteError(SCREENCAST_ERR.unavailable, msg === 'locked' ? 'desktop_locked' : 'input_failed', { detail: msg.slice(0, 120) });
    }
    return { ok: true };
  }

  /** 帧像素坐标 → 目标空间（browser CSS 视口 / computer 桌面物理像素）。 */
  private buildAction(kind: RemoteScreencastKind, stream: SessionStream, params: Record<string, unknown>): RemoteInputAction {
    const inputKind = typeof params.kind === 'string' ? params.kind : '';
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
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
        const deltaY = num(params.deltaY) ?? 0;
        const f = stream.lastFrame;
        const scale = f && f.height > 0 ? (kind === 'browser' ? (f.metadata?.deviceHeight ?? f.height) : (f.metadata?.screenHeight ?? f.height)) / f.height : 1;
        return { kind: 'wheel', x: p.x, y: p.y, deltaY: Math.round(deltaY * scale) };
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

  // ------------------------------------------------------------ 自适应降级

  /** 手机端滞后上报（screencast.stat）：超阈值逐档降；健康则刷新健康时间戳。 */
  stat(sessionId: string, behindMs: unknown): void {
    const stream = this.streams.get(sessionId);
    if (!stream || typeof behindMs !== 'number' || !Number.isFinite(behindMs)) return;
    if (behindMs > DEGRADE_BEHIND_MS && stream.profileIdx < PROFILES.length - 1 && Date.now() - stream.lastDegradeAt > DEGRADE_GAP_MS) {
      stream.profileIdx++;
      stream.lastDegradeAt = Date.now();
      log.info(SCOPE, 'profile degraded', { sessionId, profileIdx: stream.profileIdx, behindMs: Math.round(behindMs) });
      this.restartSource(stream);
      return;
    }
    if (behindMs < HEALTHY_BEHIND_MS) stream.lastHealthyAt = Date.now();
  }

  /** 档位变化经重启源生效（CDP screencast 只认启动参数；computer 循环即改即生效）。 */
  private restartSource(stream: SessionStream): void {
    if (stream.activeKind === 'browser') {
      if (stream.browserCast) {
        void stream.browserCast.stop();
        stream.browserCast = undefined;
      }
      this.startBrowserSource(stream);
      return;
    }
    if (stream.activeKind === 'computer') {
      // computer 全局单例流：档位取所有附着流的最低（最保守）档。
      if (stream.profileIdx > this.computerProfileIdx) this.computerProfileIdx = stream.profileIdx;
      this.restartComputerLoop();
    }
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
    for (const stream of this.streams.values()) {
      if (stream.profileIdx === 0) continue;
      if (Date.now() - stream.lastDegradeAt < UPGRADE_AFTER_MS) continue;
      if (Date.now() - stream.lastHealthyAt > UPGRADE_AFTER_MS) continue;
      stream.profileIdx--;
      stream.lastDegradeAt = Date.now();
      log.info(SCOPE, 'profile upgraded', { sessionId: stream.sessionId, profileIdx: stream.profileIdx });
      this.restartSource(stream);
    }
    // computer 全局档位跟随附着流的最低档回升。
    const attached = [...this.streams.values()].filter((s) => s.activeKind === 'computer' && s.computerAttached);
    const minIdx = attached.length ? Math.min(...attached.map((s) => s.profileIdx)) : 0;
    if (minIdx < this.computerProfileIdx && this.computerHandle) {
      this.computerProfileIdx = minIdx;
      this.restartComputerLoop();
    }
  }
}
