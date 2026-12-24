/**
 * dockedWebViewController — 主窗右侧停靠 WebContentsView 的唯一 IPC 写者与生命周期状态机。
 *
 * 纪律：
 *   - 全渲染层仅允许本模块调用 `webSetBounds` 与（经 `startWebFreezeCapture`）`webFreezeFrame`；
 *   - 严格按白名单优先级判定目标模式：detached > hidden-immediate(route/tab/blocking/view)
 *     > hidden-freeze(overlay/popover) > visible；
 *   - 隐藏在 store 变化瞬间同步发出（t=0ms，不等 React passive effect）；
 *     恢复显示一律经 `requestAnimationFrame`，不在同步 store 订阅里直接报矩形；
 *   - 不以 `panel.open` 判隐藏：让 `DockReveal` 280ms 滑出期间持续跟踪裁剪矩形，
 *     但中途若切会话/切路由/切离 web tab 仍立即归零；
 *   - 订阅 `sidebarCollapsed` / `sidebarWidth` 仅唤醒 rAF，零 React 重渲染。
 */

import { rlog } from '../log/logger';
import { useAirspaceStore, type AirspaceReason } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { resolveActiveChatSessionId } from '../store/shellRoute';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { startWebFreezeCapture } from './useWebFreezeFrame';

export interface FreezeSnapshot {
  readonly freezeSrc: string | null;
  readonly capturing: boolean;
}

export const EMPTY_FREEZE_SNAPSHOT: FreezeSnapshot = Object.freeze({
  freezeSrc: null,
  capturing: false,
});

interface DockHost {
  sessionId: string;
  element: HTMLElement | null;
  resetKey: string;
}

type ControllerMode =
  | { kind: 'detached' }
  | { kind: 'visible'; sessionId: string }
  | { kind: 'hidden-freeze'; sessionId: string; opSeq: number; capturing: boolean; freezeSrc: string | null }
  | { kind: 'hidden-immediate'; sessionId: string };

export type DesiredDockMode =
  | { kind: 'detached' }
  | { kind: 'hidden-immediate'; sessionId: string }
  | { kind: 'hidden-freeze'; sessionId: string }
  | { kind: 'visible'; sessionId: string };

export interface DesiredDockModeInput {
  hostSessionId: string | null;
  view: { status: string; popped?: boolean } | undefined;
  panel: { open: boolean; activeTab: string } | undefined;
  chat: Parameters<typeof resolveActiveChatSessionId>[0];
  activeRaceId: string | null;
  reasons: ReadonlyMap<string, AirspaceReason>;
}

/** 最小收敛帧数（兼顾 jsdom 测试）与时间窗口（覆盖 144Hz 下 DockReveal 280ms / 侧栏 300ms 动画）。 */
const CALM_MIN_FRAMES = 24;
const CALM_WINDOW_MS = 380;

/** 纯函数：计算停靠 WebContentsView 的期望模式（判定顺序不可颠倒）。 */
export function resolveDesiredDockMode(input: DesiredDockModeInput): DesiredDockMode {
  const { hostSessionId, view, panel, chat, activeRaceId, reasons } = input;
  if (!hostSessionId) return { kind: 'detached' };
  // 契约 771/794：无视图 / off / popped 一律 detached（不发无效 IPC、不碰独立弹出窗）。
  if (!view || view.status === 'off' || view.popped) return { kind: 'detached' };
  // 白名单路由门禁：仅顶层路由恰好为 chat(hostSessionId) 时允许可见（t=0ms）。
  if (resolveActiveChatSessionId(chat, activeRaceId) !== hostSessionId) {
    return { kind: 'hidden-immediate', sessionId: hostSessionId };
  }
  // 刻意不判 panel.open：保留 DockReveal 收起动画期裁剪跟随；切离 web tab 立即归零。
  if (panel?.activeTab !== 'web') {
    return { kind: 'hidden-immediate', sessionId: hostSessionId };
  }
  if (view.status === 'crashed' || view.status === 'unresponsive' || view.status === 'error') {
    return { kind: 'hidden-immediate', sessionId: hostSessionId };
  }
  for (const r of reasons.values()) {
    if (r.kind === 'view') return { kind: 'hidden-immediate', sessionId: hostSessionId };
  }
  if (reasons.size > 0) return { kind: 'hidden-freeze', sessionId: hostSessionId };
  return { kind: 'visible', sessionId: hostSessionId };
}

/** 祖先 overflow clip/hidden/auto 裁剪后的实际可见矩形。 */
function visibleRectOf(el: HTMLElement): { x: number; y: number; width: number; height: number } {
  let r = el.getBoundingClientRect();
  let node: HTMLElement | null = el.parentElement;
  while (node) {
    const cs = getComputedStyle(node);
    if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') {
      const c = node.getBoundingClientRect();
      const left = Math.max(r.left, c.left);
      const top = Math.max(r.top, c.top);
      const right = Math.min(r.right, c.right);
      const bottom = Math.min(r.bottom, c.bottom);
      r = {
        x: left,
        y: top,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top),
        left,
        top,
        right,
        bottom,
      } as DOMRect;
    }
    node = node.parentElement;
  }
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

function sendHideBounds(sessionId: string): void {
  if (typeof window === 'undefined') return;
  const fn = window.cyberslots?.webSetBounds;
  if (typeof fn === 'function') {
    void Promise.resolve(fn(sessionId, null)).catch(() => undefined);
  }
}

function sendShowBounds(sessionId: string, rect: { x: number; y: number; width: number; height: number }): void {
  if (typeof window === 'undefined') return;
  const fn = window.cyberslots?.webSetBounds;
  if (typeof fn === 'function') {
    void Promise.resolve(fn(sessionId, rect)).catch(() => undefined);
  }
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export class DockedWebViewController {
  private host: DockHost | null = null;
  private mode: ControllerMode = { kind: 'detached' };
  private lastShownSessionId: string | null = null;
  private lastBoundsKey = '';
  private raf = 0;
  private calmFrames = 0;
  private lastChangeAt = 0;
  private opSeq = 0;
  private freezeSnapshot: FreezeSnapshot = EMPTY_FREEZE_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private ro: ResizeObserver | null = null;
  private mo: MutationObserver | null = null;
  private resizeBound = false;
  private storeUnsubs: Array<() => void> = [];

  private readonly onWindowResize = (): void => {
    this.wakeBoundsLoop();
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getFreezeSnapshot = (sessionId: string): FreezeSnapshot => {
    if (this.mode.kind === 'hidden-freeze' && this.mode.sessionId === sessionId) {
      return this.freezeSnapshot;
    }
    return EMPTY_FREEZE_SNAPSHOT;
  };

  private emitFreeze(next: FreezeSnapshot): void {
    if (this.freezeSnapshot.freezeSrc === next.freezeSrc && this.freezeSnapshot.capturing === next.capturing) {
      return;
    }
    this.freezeSnapshot = next;
    for (const fn of this.listeners) fn();
  }

  private clearFreezeState(): void {
    this.emitFreeze(EMPTY_FREEZE_SNAPSHOT);
  }

  private ensureStoreSubscriptions(): void {
    if (this.storeUnsubs.length > 0) return;
    this.storeUnsubs.push(
      useChatStore.subscribe((s, prev) => {
        if (
          s.activeSessionId !== prev.activeSessionId ||
          s.shellView !== prev.shellView ||
          s.homeView !== prev.homeView ||
          s.webViews !== prev.webViews ||
          s.rightPanels !== prev.rightPanels
        ) {
          this.reconcile();
        }
        if (s.sidebarCollapsed !== prev.sidebarCollapsed) {
          this.wakeBoundsLoop();
        }
        if (this.host) {
          const sid = this.host.sessionId;
          if (s.rightPanels[sid]?.open !== prev.rightPanels[sid]?.open) {
            this.wakeBoundsLoop();
          }
        }
      }),
      useRaceStore.subscribe((s, prev) => {
        if (s.activeRaceId !== prev.activeRaceId) this.reconcile();
      }),
      useAirspaceStore.subscribe((s, prev) => {
        if (s.reasons !== prev.reasons) this.reconcile();
      }),
      useSidebarLayoutStore.subscribe((s, prev) => {
        if (s.sidebarWidth !== prev.sidebarWidth) this.wakeBoundsLoop();
      }),
    );
  }

  private teardownStoreSubscriptionsIfIdle(): void {
    if (this.host !== null || this.lastShownSessionId !== null) return;
    if (this.storeUnsubs.length === 0) return;
    for (const unsub of this.storeUnsubs.splice(0)) unsub();
  }

  private attachDomObservers(el: HTMLElement): void {
    this.detachDomObservers();
    if (typeof ResizeObserver === 'function') {
      this.ro = new ResizeObserver(() => this.wakeBoundsLoop());
      this.ro.observe(el);
    }
    const parent = el.parentElement;
    if (parent && typeof MutationObserver === 'function') {
      this.mo = new MutationObserver(() => this.wakeBoundsLoop());
      this.mo.observe(parent, { childList: true });
    }
    if (typeof window !== 'undefined' && !this.resizeBound) {
      window.addEventListener('resize', this.onWindowResize);
      this.resizeBound = true;
    }
  }

  private detachDomObservers(): void {
    this.ro?.disconnect();
    this.ro = null;
    this.mo?.disconnect();
    this.mo = null;
    if (this.resizeBound && typeof window !== 'undefined') {
      window.removeEventListener('resize', this.onWindowResize);
      this.resizeBound = false;
    }
  }

  private cancelRaf(): void {
    if (this.raf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.raf);
    }
    this.raf = 0;
  }

  private wakeBoundsLoop(): void {
    if (this.mode.kind !== 'visible' || !this.host?.element) return;
    this.calmFrames = 0;
    this.lastChangeAt = nowMs();
    if (!this.raf && typeof requestAnimationFrame === 'function') {
      this.raf = requestAnimationFrame(this.runFrame);
    }
  }

  private readonly runFrame = (): void => {
    this.raf = 0;
    if (this.mode.kind !== 'visible' || !this.host?.element) return;
    const { sessionId, element } = this.host;
    const r = visibleRectOf(element);
    // 左缘内缩 4px：让出 dock 左缘 col-resize 把手（w-1），与 data-web-dock-placeholder 口径一致。
    const rect = { x: r.x + 4, y: r.y, width: Math.max(0, r.width - 4), height: r.height };
    const key = `${rect.x}|${rect.y}|${rect.width}|${rect.height}`;
    const now = nowMs();
    if (key !== this.lastBoundsKey) {
      this.lastBoundsKey = key;
      this.calmFrames = 0;
      this.lastChangeAt = now;
      this.lastShownSessionId = sessionId;
      rlog.debug('web.panel', 'report bounds', { sessionId, x: rect.x, y: rect.y, w: rect.width, h: rect.height });
      sendShowBounds(sessionId, rect);
      this.raf = requestAnimationFrame(this.runFrame);
    } else if (this.calmFrames < CALM_MIN_FRAMES || now - this.lastChangeAt < CALM_WINDOW_MS) {
      this.calmFrames += 1;
      this.raf = requestAnimationFrame(this.runFrame);
    }
  };

  private canSafelyHideSession(sessionId: string): boolean {
    const view = useChatStore.getState().webViews[sessionId];
    return Boolean(view && view.status !== 'off' && !view.popped);
  }

  private hideLastShownIfOther(keepSessionId: string | null): void {
    const prev = this.lastShownSessionId;
    if (!prev || prev === keepSessionId) return;
    if (this.canSafelyHideSession(prev)) {
      sendHideBounds(prev);
    }
    this.lastShownSessionId = null;
  }

  attachHost(sessionId: string, element: HTMLElement | null, resetKey: string): void {
    if (this.host && this.host.sessionId === sessionId && this.host.element === element) {
      this.updateResetKey(sessionId, resetKey);
      return;
    }
    // 切换宿主前先隐藏旧宿主（除非新旧同 sessionId 或旧已 popped/off）。
    this.cancelRaf();
    this.opSeq += 1;
    this.lastBoundsKey = '';
    this.clearFreezeState();
    this.hideLastShownIfOther(sessionId);
    this.host = { sessionId, element, resetKey };
    this.mode = { kind: 'detached' };
    this.ensureStoreSubscriptions();
    if (element) this.attachDomObservers(element);
    else this.detachDomObservers();
    this.reconcile();
  }

  updateResetKey(sessionId: string, resetKey: string): void {
    if (!this.host || this.host.sessionId !== sessionId) return;
    if (this.host.resetKey === resetKey) return;
    this.host.resetKey = resetKey;
    if (this.mode.kind === 'hidden-freeze' && this.mode.sessionId === sessionId) {
      // 页签 / 组代次变更：作废在途冻帧与旧截图（保持隐藏，不重抓错页签）。
      this.opSeq += 1;
      this.mode = { kind: 'hidden-freeze', sessionId, opSeq: this.opSeq, capturing: false, freezeSrc: null };
      this.clearFreezeState();
    }
  }

  detachHost(sessionId: string, element: HTMLElement | null): void {
    if (!this.host || this.host.sessionId !== sessionId || this.host.element !== element) return;
    this.cancelRaf();
    this.detachDomObservers();
    this.opSeq += 1;
    this.lastBoundsKey = '';
    this.clearFreezeState();
    this.host = null;
    this.mode = { kind: 'detached' };
    if (this.lastShownSessionId !== null) {
      const target = this.lastShownSessionId;
      this.lastShownSessionId = null;
      if (this.canSafelyHideSession(target)) {
        sendHideBounds(target);
      }
    }
    this.teardownStoreSubscriptionsIfIdle();
  }

  reconcile(): void {
    const chat = useChatStore.getState();
    const race = useRaceStore.getState();
    const airspace = useAirspaceStore.getState();
    const hostSid = this.host?.sessionId ?? null;
    const desired = resolveDesiredDockMode({
      hostSessionId: hostSid,
      view: hostSid ? chat.webViews[hostSid] : undefined,
      panel: hostSid ? chat.rightPanels[hostSid] : undefined,
      chat,
      activeRaceId: race.activeRaceId,
      reasons: airspace.reasons,
    });

    if (desired.kind === 'detached') {
      if (this.mode.kind === 'detached' && this.lastShownSessionId === null) {
        this.teardownStoreSubscriptionsIfIdle();
        return;
      }
      this.cancelRaf();
      this.opSeq += 1;
      this.lastBoundsKey = '';
      this.clearFreezeState();
      const target = this.lastShownSessionId;
      this.lastShownSessionId = null;
      this.mode = { kind: 'detached' };
      if (target && this.canSafelyHideSession(target)) {
        sendHideBounds(target);
      }
      this.teardownStoreSubscriptionsIfIdle();
      return;
    }

    const sid = desired.sessionId;
    if (desired.kind === 'hidden-immediate') {
      const alreadyHidden = this.mode.kind === 'hidden-immediate' && this.mode.sessionId === sid;
      if (alreadyHidden && (this.lastShownSessionId === null || this.lastShownSessionId === sid)) return;
      this.cancelRaf();
      this.opSeq += 1;
      this.lastBoundsKey = '';
      this.clearFreezeState();
      this.hideLastShownIfOther(sid);
      this.mode = { kind: 'hidden-immediate', sessionId: sid };
      this.lastShownSessionId = null;
      sendHideBounds(sid);
      return;
    }

    if (desired.kind === 'hidden-freeze') {
      if (this.mode.kind === 'hidden-freeze' && this.mode.sessionId === sid) return;
      const hadShown = this.lastShownSessionId === sid;
      this.cancelRaf();
      this.opSeq += 1;
      this.lastBoundsKey = '';
      this.hideLastShownIfOther(sid);
      const seq = this.opSeq;
      if (!hadShown) {
        // 此前未上屏（如启动蒙层期间）：无需抓冻帧，直接维持隐藏态。
        this.mode = { kind: 'hidden-freeze', sessionId: sid, opSeq: seq, capturing: false, freezeSrc: null };
        this.clearFreezeState();
        return;
      }
      const freezeFn = typeof window !== 'undefined' ? window.cyberslots?.webFreezeFrame : undefined;
      if (typeof freezeFn !== 'function') {
        this.mode = { kind: 'hidden-freeze', sessionId: sid, opSeq: seq, capturing: false, freezeSrc: null };
        this.clearFreezeState();
        this.lastShownSessionId = null;
        sendHideBounds(sid);
        return;
      }
      this.mode = { kind: 'hidden-freeze', sessionId: sid, opSeq: seq, capturing: true, freezeSrc: null };
      this.emitFreeze({ freezeSrc: null, capturing: true });
      startWebFreezeCapture(sid, freezeFn, (src) => {
        if (this.opSeq !== seq || this.mode.kind !== 'hidden-freeze' || this.mode.sessionId !== sid) {
          return;
        }
        const nextSrc = src ?? null;
        this.mode = { kind: 'hidden-freeze', sessionId: sid, opSeq: seq, capturing: false, freezeSrc: nextSrc };
        this.emitFreeze({ freezeSrc: nextSrc, capturing: false });
        this.lastShownSessionId = null;
        sendHideBounds(sid);
      });
      return;
    }

    // desired.kind === 'visible'
    if (this.mode.kind === 'visible' && this.mode.sessionId === sid) return;
    this.opSeq += 1;
    this.lastBoundsKey = '';
    this.clearFreezeState();
    this.hideLastShownIfOther(sid);
    this.mode = { kind: 'visible', sessionId: sid };
    this.wakeBoundsLoop();
  }

  /** 仅测试用：彻底复位单例状态与订阅。 */
  resetForTest(): void {
    this.cancelRaf();
    this.detachDomObservers();
    for (const unsub of this.storeUnsubs.splice(0)) unsub();
    this.host = null;
    this.mode = { kind: 'detached' };
    this.lastShownSessionId = null;
    this.lastBoundsKey = '';
    this.calmFrames = 0;
    this.lastChangeAt = 0;
    this.opSeq += 1;
    this.freezeSnapshot = EMPTY_FREEZE_SNAPSHOT;
    this.listeners.clear();
  }
}

export const dockedWebViewController = new DockedWebViewController();
