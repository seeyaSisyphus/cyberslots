// @vitest-environment jsdom
/**
 * DockedWebViewController 状态机与边界单测：
 *   1. 切会话 A → B 在 t=0ms 同步发出 webSetBounds('A', null)，不等 React 卸载；
 *   2. 路由切至 Usage/Settings/Cron/Archived/MissionControl/NewSession/Race 时 t=0ms 即隐；
 *   3. 壳层视图离场动画期间（shellView=null 但 view.* reason 仍在）持续保持隐藏，注销后经 rAF 恢复；
 *   4. DockReveal 收起动画期（panel.open=false 但 host 仍挂载且 activeTab='web'）继续跟手裁剪矩形，
 *      中途切路由/切会话/切离 web tab 立即归零；
 *   5. overlay 登记触发冻帧抓图；在途升级为 view/route 立即取消冻帧并同步归零；在途恢复经 rAF 复显；
 *   6. blocking 立即归零；popped / off 空态零 IPC；boot-overlay 未上屏前不误抓冻帧；
 *   7. StrictMode 双挂载未上屏前零 IPC；resetKey 变更作废旧冻帧；
 *   8. 144Hz 高刷屏收敛窗口按时间（≥380ms）而非纯帧数维持追踪。
 */

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebViewState } from '@shared/webBrowser';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { dockedWebViewController, resolveDesiredDockMode } from './dockedWebViewController';

function readyView(sessionId: string, overrides: Partial<WebViewState> = {}): WebViewState {
  return {
    sessionId,
    status: 'ready',
    url: 'http://127.0.0.1:5173/',
    title: 'dev',
    canBack: false,
    canForward: false,
    annotating: false,
    recording: { active: false, paused: false, stepCount: 0 },
    consoleErrorCount: 0,
    netErrorCount: 0,
    downloadActive: 0,
    downloadUnread: 0,
    downloadFailed: 0,
    narrowViewport: false,
    viewportPreset: 'adaptive',
    visible: false,
    popped: false,
    ownership: 'local',
    annotateSupported: true,
    devtoolsOpen: false,
    devtoolsMode: 'detach',
    tabs: [{ id: 't1', title: 'dev', url: 'http://127.0.0.1:5173/', frozen: false, keepAlive: true, owner: 'user', sessionId }],
    activeTabId: 't1',
    tabLimit: 8,
    ...overrides,
  };
}

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

let rafCallbacks: Array<FrameRequestCallback> = [];
let nextRafId = 1;
const rafMap = new Map<number, FrameRequestCallback>();

function flushOneRaf(time = 0): void {
  const entries = [...rafMap.entries()];
  rafMap.clear();
  rafCallbacks = [];
  for (const [, cb] of entries) cb(time);
}

function makeHostEl(rect = { left: 500, top: 60, width: 420, height: 700 }): HTMLElement {
  const el = document.createElement('div');
  el.getBoundingClientRect = () =>
    ({
      x: rect.left,
      y: rect.top,
      left: rect.left,
      top: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      width: rect.width,
      height: rect.height,
      toJSON: () => ({}),
    }) as DOMRect;
  document.body.appendChild(el);
  return el;
}

const webSetBounds = vi.fn(async (_sid: string, _rect: unknown) => undefined);
const webFreezeFrame = vi.fn(async (_sid: string): Promise<string | null> => null);

beforeEach(() => {
  dockedWebViewController.resetForTest();
  rafCallbacks = [];
  rafMap.clear();
  nextRafId = 1;
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafMap.set(id, cb);
    rafCallbacks.push(cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafMap.delete(id);
  });
  webSetBounds.mockClear();
  webFreezeFrame.mockClear();
  webFreezeFrame.mockImplementation(async () => null);
  window.cyberslots = {
    ...window.cyberslots,
    webSetBounds,
    webFreezeFrame,
  } as unknown as typeof window.cyberslots;
  useAirspaceStore.getState().clear();
  useRaceStore.setState({ activeRaceId: null });
  useChatStore.setState({
    activeSessionId: 'A',
    homeView: 'dashboard',
    shellView: null,
    sidebarCollapsed: false,
    webViews: { A: readyView('A'), B: readyView('B') },
    rightPanels: {
      A: { open: true, activeTab: 'web' },
      B: { open: true, activeTab: 'web' },
    },
  });
});

afterEach(() => {
  dockedWebViewController.resetForTest();
  useAirspaceStore.getState().clear();
  useRaceStore.setState({ activeRaceId: null });
  useChatStore.setState({
    activeSessionId: null,
    homeView: 'dashboard',
    shellView: null,
    webViews: {},
    rightPanels: {},
  });
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('resolveDesiredDockMode priority ordering', () => {
  const base = {
    hostSessionId: 'A',
    view: { status: 'ready', popped: false },
    panel: { open: true, activeTab: 'web' },
    chat: { activeSessionId: 'A', homeView: 'dashboard' as const, shellView: null },
    activeRaceId: null,
    reasons: new Map(),
  };

  it('popped / off / missing view always win over blocking and route', () => {
    expect(resolveDesiredDockMode({ ...base, view: { status: 'crashed', popped: true } })).toEqual({ kind: 'detached' });
    expect(resolveDesiredDockMode({ ...base, view: { status: 'off' } })).toEqual({ kind: 'detached' });
    expect(resolveDesiredDockMode({ ...base, view: undefined })).toEqual({ kind: 'detached' });
  });

  it('route allow-list and activeTab win over panel.open=false and airspace overlay', () => {
    expect(
      resolveDesiredDockMode({
        ...base,
        chat: { ...base.chat, shellView: { kind: 'usage' } },
      }),
    ).toEqual({ kind: 'hidden-immediate', sessionId: 'A' });
    expect(
      resolveDesiredDockMode({
        ...base,
        activeRaceId: 'r1',
      }),
    ).toEqual({ kind: 'hidden-immediate', sessionId: 'A' });
    expect(
      resolveDesiredDockMode({
        ...base,
        panel: { open: true, activeTab: 'files' },
      }),
    ).toEqual({ kind: 'hidden-immediate', sessionId: 'A' });
    // panel.open=false alone stays visible while DockReveal collapses!
    expect(
      resolveDesiredDockMode({
        ...base,
        panel: { open: false, activeTab: 'web' },
      }),
    ).toEqual({ kind: 'visible', sessionId: 'A' });
  });
});

describe('DockedWebViewController runtime transitions', () => {
  it('hides A synchronously at t=0ms on session switch A→B and route changes (usage/settings/cron/archived/race/dashboard)', () => {
    const elA = makeHostEl();
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(10);
    expect(webSetBounds).toHaveBeenLastCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });

    // Switch session A -> B synchronously (before unmount)
    webSetBounds.mockClear();
    useChatStore.setState({ activeSessionId: 'B' });
    expect(webSetBounds).toHaveBeenCalledTimes(1);
    expect(webSetBounds).toHaveBeenCalledWith('A', null);

    // Detach A after already hidden -> zero duplicate hide IPC
    webSetBounds.mockClear();
    dockedWebViewController.detachHost('A', elA);
    expect(webSetBounds).not.toHaveBeenCalled();

    // Test shell views & race & dashboard
    for (const mutate of [
      () => useChatStore.setState({ shellView: { kind: 'usage' } }),
      () => useChatStore.setState({ shellView: { kind: 'settings' } }),
      () => useChatStore.setState({ shellView: { kind: 'cron', scope: { mode: 'all' } } }),
      () => useChatStore.setState({ shellView: { kind: 'archived' } }),
      () => useRaceStore.setState({ activeRaceId: 'r1' }),
      () => useChatStore.setState({ activeSessionId: null, homeView: 'dashboard' }),
    ]) {
      useChatStore.setState({ activeSessionId: 'A', shellView: null, homeView: 'dashboard' });
      useRaceStore.setState({ activeRaceId: null });
      dockedWebViewController.attachHost('A', elA, 'A|1|t1');
      flushOneRaf(20);
      webSetBounds.mockClear();
      mutate();
      expect(webSetBounds).toHaveBeenCalledWith('A', null);
      dockedWebViewController.detachHost('A', elA);
    }
  });

  it('keeps hidden during leaving animation (shellView=null while view.* reason remains), then restores strictly via rAF', () => {
    const elA = makeHostEl();
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(10);

    // Opening Usage: shellView hides synchronously AND view.usage registers
    webSetBounds.mockClear();
    let releaseView: () => void = () => undefined;
    useChatStore.setState({ shellView: { kind: 'usage' } });
    releaseView = useAirspaceStore.getState().register({ kind: 'view', source: 'view.usage' });
    expect(webSetBounds).toHaveBeenCalledWith('A', null);

    // Closing Usage: shellView flips null first, leaving animation keeps view.usage alive for 280ms
    webSetBounds.mockClear();
    useChatStore.setState({ shellView: null });
    flushOneRaf(100);
    expect(webSetBounds).not.toHaveBeenCalled();

    // After leaving animation ends, releaseView unregisters -> restore ONLY via rAF
    releaseView();
    expect(webSetBounds).not.toHaveBeenCalled();
    flushOneRaf(300);
    expect(webSetBounds).toHaveBeenCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });
  });

  it('tracks clipped rect during DockReveal collapse (panel.open=false), but hides at t=0ms on mid-collapse route/tab switch', () => {
    const clipParent = document.createElement('div');
    clipParent.style.overflowX = 'clip';
    let clipWidth = 420;
    clipParent.getBoundingClientRect = () =>
      ({
        x: 500,
        y: 60,
        left: 500,
        top: 60,
        right: 500 + clipWidth,
        bottom: 760,
        width: clipWidth,
        height: 700,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.appendChild(clipParent);
    const elA = makeHostEl({ left: 500, top: 60, width: 420, height: 700 });
    clipParent.appendChild(elA);

    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(10);
    expect(webSetBounds).toHaveBeenLastCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });

    // Start collapsing DockReveal -> panel.open=false, width shrinks to 200px
    webSetBounds.mockClear();
    clipWidth = 200;
    useChatStore.setState((s) => ({
      rightPanels: { ...s.rightPanels, A: { open: false, activeTab: 'web' } },
    }));
    flushOneRaf(50);
    expect(webSetBounds).toHaveBeenLastCalledWith('A', { x: 504, y: 60, width: 196, height: 700 });

    // Mid-collapse navigate to Usage -> hides immediately at t=0ms!
    webSetBounds.mockClear();
    useChatStore.setState({ shellView: { kind: 'usage' } });
    expect(webSetBounds).toHaveBeenCalledWith('A', null);
  });

  it('captures freeze frame on overlay hide, cancels cleanly on mid-flight escalation to shellView or restore', async () => {
    let resolveFreeze!: (v: string | null) => void;
    webFreezeFrame.mockImplementation(() => new Promise<string | null>((r) => { resolveFreeze = r; }));

    const elA = makeHostEl();
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(10);

    // Overlay opens -> starts capture synchronously
    const releaseOverlay = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.search' });
    expect(webFreezeFrame).toHaveBeenCalledWith('A');
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: null, capturing: true });

    // Escalate mid-flight to Settings shellView -> immediate hide, stale capture ignored
    webSetBounds.mockClear();
    useChatStore.setState({ shellView: { kind: 'settings' } });
    expect(webSetBounds).toHaveBeenCalledWith('A', null);
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: null, capturing: false });

    await act(async () => {
      resolveFreeze('data:image/jpeg;base64,c3RhbGU=');
      await Promise.resolve();
    });
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: null, capturing: false });
    releaseOverlay();

    // Restore back to visible and test mid-flight restore cancel
    useChatStore.setState({ shellView: null });
    flushOneRaf(20);
    let resolveFreeze2!: (v: string | null) => void;
    webFreezeFrame.mockImplementation(() => new Promise<string | null>((r) => { resolveFreeze2 = r; }));
    const releaseOverlay2 = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.two' });
    expect(dockedWebViewController.getFreezeSnapshot('A').capturing).toBe(true);
    releaseOverlay2();
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: null, capturing: false });
    webSetBounds.mockClear();
    await act(async () => {
      resolveFreeze2('data:image/jpeg;base64,bGF0ZQ==');
      await Promise.resolve();
    });
    expect(webSetBounds).not.toHaveBeenCalled();
    flushOneRaf(40);
    expect(webSetBounds).toHaveBeenCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });
  });

  it('invalidates in-flight/displayed freeze image when resetKey changes', async () => {
    webFreezeFrame.mockResolvedValueOnce('data:image/jpeg;base64,Zm9v');
    const elA = makeHostEl();
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(10);

    useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.x' });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({
      freezeSrc: 'data:image/jpeg;base64,Zm9v',
      capturing: false,
    });

    dockedWebViewController.updateResetKey('A', 'A|1|t2');
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({
      freezeSrc: null,
      capturing: false,
    });
  });

  it('sends zero IPC on StrictMode double mount before first rAF, on boot-overlay mount, and on off/popped views', () => {
    const elA = makeHostEl();
    // StrictMode mount -> unmount before rAF
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    dockedWebViewController.detachHost('A', elA);
    expect(webSetBounds).not.toHaveBeenCalled();
    expect(webFreezeFrame).not.toHaveBeenCalled();

    // Boot overlay active before view ever shown -> no webFreezeFrame
    const releaseBoot = useAirspaceStore.getState().register({ kind: 'overlay', source: 'boot-overlay' });
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    expect(webFreezeFrame).not.toHaveBeenCalled();
    releaseBoot();
    flushOneRaf(10);
    expect(webSetBounds).toHaveBeenCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });

    // Transition to popped -> never call webSetBounds(null)
    webSetBounds.mockClear();
    useChatStore.setState((s) => ({ webViews: { ...s.webViews, A: readyView('A', { popped: true }) } }));
    expect(webSetBounds).not.toHaveBeenCalled();
    dockedWebViewController.detachHost('A', elA);
    expect(webSetBounds).not.toHaveBeenCalled();

    // Off (empty state) -> zero IPC
    useChatStore.setState((s) => ({ webViews: { ...s.webViews, A: readyView('A', { status: 'off' }) } }));
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    dockedWebViewController.detachHost('A', elA);
    expect(webSetBounds).not.toHaveBeenCalled();
  });

  it('keeps tracking rAF across sidebarWidth changes and high-refresh 380ms window', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const elA = makeHostEl();
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(now);
    // Simulate 30 frames in only 200ms (150Hz) -> must keep scheduling until >=380ms
    for (let i = 0; i < 30; i += 1) {
      now += 6.6;
      flushOneRaf(now);
    }
    expect(rafMap.size).toBe(1);
    // Advance past 380ms -> settles cleanly
    now += 250;
    flushOneRaf(now);
    expect(rafMap.size).toBe(0);

    // Changing sidebarWidth wakes the loop again
    useSidebarLayoutStore.setState({ sidebarWidth: 320 });
    expect(rafMap.size).toBe(1);
  });
});
