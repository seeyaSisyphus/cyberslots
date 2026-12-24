// @vitest-environment jsdom
/**
 * ControlStatusBadges & 方案 A 收口回归测试：
 * 1. 全局顶栏双胶囊（browser / computer）按需显隐、平时 off 零占位、并发 busy 保留各自类别图标、160ms 离场不硬切；
 * 2. 触发按钮与 PopoverSurface 面板均显式携带 no-drag（titlebar 拖拽区安全）、Portal 内零 [title]、Esc 可关闭；
 * 3. 控制卡内支持跨视图/跨会话跳转（退出总控台与赛马）、builtin 查看内置浏览器、stop/ensure 错误 toast、跳转已打开的 tool-browser 设置页；
 * 4. RightDock / 真实 ChatView 不再存在 browser/computer 独立入口与面板，且 legacy activeTab 自动回退；
 * 5. WebBrowserPanel 以运行时 browser.mode 为准（覆盖 running/acting/starting/error/off），真实 AddMenu + triggerControlMenuAction 完整闭环。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, BrowserPanelState, ComputerPanelState, SessionMeta } from '@shared/types';
import { WEB_VIEW_OFF } from '@shared/webBrowser';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { useToastStore } from '../store/toastStore';
import ChatView from './ChatView';
import { AddMenu } from './Composer';
import { triggerControlMenuAction } from './composer/ComposerBars';
import { ControlStatusBadges, shouldShowBrowserControlBadge, shouldShowComputerControlBadge } from './ControlStatusBadges';
import RightDock from './RightDock';
import SettingsView from './SettingsView';
import WebBrowserPanel from './WebBrowserPanel';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const roots: Root[] = [];
let origCyberslots: typeof window.cyberslots;
let origScrollIntoView: typeof HTMLElement.prototype.scrollIntoView | undefined;

function mountEl(node: JSX.Element): { host: HTMLDivElement; root: Root } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => {
    root.render(node);
  });
  return { host, root };
}

function makeSession(id: string, title: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title,
    cwd: '/tmp/proj',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  };
}

function makeSettings(over: Partial<AppSettings> = {}): AppSettings {
  return {
    language: 'zh',
    engineOrder: ['codex', 'kimi', 'opencode', 'omp', 'claude', 'dsh', 'pi', 'antigravity'],
    workspaces: [],
    browserUse: {
      enabled: true,
      mode: 'builtin',
      warmStart: false,
      navWhitelist: [],
      devtoolsWhitelist: [],
      agentTabs: true,
      devtoolsReadPolicy: 'ask',
    },
    computerUse: true,
    computerUseMode: 'background',
    browser: { tabLimit: 8 },
    errorRetry: { enabled: true, maxAttempts: 3, initialDelayMs: 1000, maxDelayMs: 60_000 },
    ...over,
  } as unknown as AppSettings;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('ControlStatusBadges & 右侧控制面板收口', () => {
  let browserEnsureSpy: ReturnType<typeof vi.fn>;
  let browserStopSpy: ReturnType<typeof vi.fn>;
  let browserRevealSpy: ReturnType<typeof vi.fn>;
  let computerEnsureSpy: ReturnType<typeof vi.fn>;
  let computerStopSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    origCyberslots = window.cyberslots;
    origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    browserEnsureSpy = vi.fn(async () => ({ status: 'running', actions: [] }));
    browserStopSpy = vi.fn(async () => undefined);
    browserRevealSpy = vi.fn(async () => ({ ok: true, mode: 'dock', tabId: 't1', pageId: 'p1' }));
    computerEnsureSpy = vi.fn(async () => ({ status: 'running', locked: false, actions: [] }));
    computerStopSpy = vi.fn(async () => undefined);

    const ipcStubs: Record<string, unknown> = {
      browserEnsure: browserEnsureSpy,
      browserStop: browserStopSpy,
      browserRevealSessionPage: browserRevealSpy,
      computerEnsure: computerEnsureSpy,
      computerStop: computerStopSpy,
      sessionChangesList: vi.fn(async () => []),
      sessionMessagesGet: vi.fn(async () => []),
      sessionSetRightPanel: vi.fn(async () => undefined),
      sessionMarkRead: vi.fn(async () => undefined),
      sessionHistory: vi.fn(async () => []),
      sessionWarmUp: vi.fn(async () => undefined),
      sessionUsageCost: vi.fn(async () => null),
      fsList: vi.fn(async () => []),
      fsGitStatus: vi.fn(async () => ({ modified: [], untracked: [], ignored: [] })),
      webSetBounds: vi.fn(async () => undefined),
      webAnnotationsSnapshot: vi.fn(async () => []),
      webRecordSnapshot: vi.fn(async () => ({ sessionId: 's1', tabId: 't1', steps: [], active: false, paused: false, startedAt: 0 })),
      webChromeHistory: vi.fn(async () => []),
      webBookmarkList: vi.fn(async () => []),
      webUrlPool: vi.fn(async () => []),
      webDebugWatch: vi.fn(async () => undefined),
      cliStatusesGet: vi.fn(async () => []),
      engineConfigsGet: vi.fn(async () => undefined),
      skillsList: vi.fn(async () => []),
      agentPresetsList: vi.fn(async () => []),
      mcpList: vi.fn(async () => []),
      appLogsTail: vi.fn(async () => []),
    };
    window.cyberslots = new Proxy(ipcStubs, {
      get: (target, key) => {
        if (typeof key === 'string' && key in target) return target[key];
        // on* 订阅必须返回卸载函数，而不是 Promise（否则 hook 清理期调用 unsub() 会炸）。
        if (typeof key === 'string' && /^on[A-Z]/.test(key)) {
          const unsubscribe = () => undefined;
          const subscribe = vi.fn(() => unsubscribe);
          target[key] = subscribe;
          return subscribe;
        }
        return () => Promise.resolve(undefined);
      },
    }) as unknown as typeof window.cyberslots;

    useChatStore.setState({
      activeSessionId: 's1',
      homeView: 'new-session',
      sessions: [makeSession('s1', '主会话'), makeSession('s2', '测试会话')],
      settings: makeSettings(),
      browser: { status: 'off', actions: [], acting: false },
      computer: { status: 'off', locked: false, actions: [], acting: false },
      rightPanels: {},
      sidechats: {},
      shellView: null,
      changesRefreshTick: {},
      webViews: {},
      webAnnotations: {},
      webRecordings: {},
      ui: {},
    });
    useRaceStore.setState({ activeRaceId: null, raceViews: {}, races: {} });
    useToastStore.setState({ active: null });
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
    useChatStore.setState({
      activeSessionId: null,
      homeView: 'new-session',
      sessions: [],
      settings: null,
      browser: { status: 'off', actions: [], acting: false },
      computer: { status: 'off', locked: false, actions: [], acting: false },
      rightPanels: {},
      sidechats: {},
      shellView: null,
      webViews: {},
      webAnnotations: {},
      webRecordings: {},
    });
    useRaceStore.setState({ activeRaceId: null, raceViews: {}, races: {} });
    useToastStore.setState({ active: null });
    window.cyberslots = origCyberslots;
    if (origScrollIntoView) HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('纯可见性判据：off 且无有效占用/观测时隐藏（含过期 ownerExpiresAt），非 off 或有效占用/观测时显示', () => {
    const now = Date.now();
    expect(shouldShowBrowserControlBadge({ status: 'off', remoteObservers: 0 })).toBe(false);
    expect(shouldShowBrowserControlBadge({ status: 'running' })).toBe(true);
    expect(shouldShowBrowserControlBadge({ status: 'error' })).toBe(true);
    expect(shouldShowBrowserControlBadge({ status: 'off', remoteObservers: 1 })).toBe(true);

    expect(shouldShowComputerControlBadge({ status: 'off', remoteObservers: 0 })).toBe(false);
    expect(shouldShowComputerControlBadge({ status: 'starting' })).toBe(true);
    expect(shouldShowComputerControlBadge({ status: 'off', ownerSessionId: 's2' })).toBe(true);
    expect(shouldShowComputerControlBadge({ status: 'off', ownerSessionId: 's2', ownerExpiresAt: now + 60_000 })).toBe(true);
    expect(shouldShowComputerControlBadge({ status: 'off', ownerSessionId: 's2', ownerExpiresAt: now - 10_000 })).toBe(false);
    expect(shouldShowComputerControlBadge({ status: 'off', ownerSessionId: 's2', ownerExpiresAt: 0 })).toBe(false);
    expect(shouldShowComputerControlBadge({ status: 'off', remoteObservers: 2 })).toBe(true);
  });

  it('off 零占位；并发 busy 时保留各自类别图标与锁标；Esc 关闭与 160ms 离场不硬切；Portal 零 [title]', () => {
    const { host } = mountEl(<ControlStatusBadges />);
    expect(host.querySelector('[data-testid="control-badge-browser"]')).toBeNull();
    expect(host.querySelector('[data-testid="control-badge-computer"]')).toBeNull();

    // 双方同时 busy（browser starting + computer running acting & locked）
    act(() => {
      useChatStore.setState({
        browser: { status: 'starting', mode: 'builtin', actions: [], acting: false },
        computer: { status: 'running', locked: true, acting: true, ownerSessionId: 's2', ownerExpiresAt: Date.now() + 180_000, actions: [], remoteObservers: 1 },
      });
    });

    const bBtn = host.querySelector<HTMLButtonElement>('[data-testid="control-badge-browser"]')!;
    const cBtn = host.querySelector<HTMLButtonElement>('[data-testid="control-badge-computer"]')!;
    expect(bBtn.className).toContain('no-drag');
    expect(bBtn.className).toContain('px-2');
    expect(cBtn.className).toContain('no-drag');
    expect(cBtn.className).toContain('px-2');
    // 并发 busy 时各自保留 AppWindow 与 Monitor 类别图标 + BrandSpinner + Lock
    expect(bBtn.querySelector('svg.lucide-app-window')).not.toBeNull();
    expect(bBtn.querySelector('.brand-sparkle')).not.toBeNull();
    expect(cBtn.querySelector('svg.lucide-monitor')).not.toBeNull();
    expect(cBtn.querySelector('.brand-sparkle')).not.toBeNull();
    expect(cBtn.querySelector('svg.lucide-lock')).not.toBeNull();
    expect(host.querySelectorAll('[title]')).toHaveLength(0);

    // 打开面板后验证 Portal 内零 [title] 且 Esc 可关闭
    act(() => bBtn.click());
    const panel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-browser"]');
    expect(panel).not.toBeNull();
    expect(panel!.className).toContain('no-drag');
    expect(panel!.querySelectorAll('[title]')).toHaveLength(0);

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(bBtn.getAttribute('aria-expanded')).toBe('false');

    // 验证停机/隐藏时保持 160ms 离场动画期间不硬切卸载 PopoverSurface
    vi.useFakeTimers();
    act(() => {
      useChatStore.setState({
        browser: { status: 'running', mode: 'builtin', actions: [], acting: false },
      });
    });
    act(() => bBtn.click());
    expect(document.body.querySelector('[data-testid="control-badge-panel-browser"]')).not.toBeNull();

    act(() => {
      useChatStore.setState({
        browser: { status: 'off', mode: 'builtin', actions: [], acting: false },
      });
    });
    // 停机瞬间仍在 pop-out 离场期，面板尚在 DOM 中（未硬切）
    expect(document.body.querySelector('[data-testid="control-badge-panel-browser"]')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(document.body.querySelector('[data-testid="control-badge-panel-browser"]')).toBeNull();
  });

  it('浏览器活动中心：入口保持纯图标简洁；多会话/多页签/折叠展开；reveal 区分 dock/popup/stale；二段确认停止与 toast', async () => {
    useChatStore.setState({
      activeSessionId: 's1',
      homeView: 'dashboard',
      sessions: [
        makeSession('s1', '当前对话'),
        makeSession('s2', '测试会话'),
        makeSession('s3', '待批会话'),
      ],
      browser: {
        status: 'running',
        mode: 'builtin',
        focusSessionId: 's2',
        actions: [],
        acting: true,
        sessions: [
          {
            sessionId: 's2',
            order: 1,
            state: 'acting',
            pageId: 'p-s2-a',
            pageTitle: '报告管理',
            pageUrl: 'https://publish.example.test/reports?tab=1',
            tabCount: 2,
            tabs: [
              { pageId: 'p-s2-a', title: '报告管理', url: 'https://publish.example.test/reports?tab=1', active: true, tabOwner: 'agent', canReveal: true },
              { pageId: 'p-s2-b', title: '配置详情', url: 'https://publish.example.test/settings', active: false, tabOwner: 'agent', canReveal: true },
            ],
            inFlight: { tool: 'click', summary: '点击 uid=7', startedAt: Date.now() },
            recentActions: [{ id: 'a1', sessionId: 's2', tool: 'snapshot', tier: 'read', summary: '快照', at: Date.now() - 2000, ok: true }],
            canReveal: true,
          },
          {
            sessionId: 's3',
            order: 2,
            state: 'awaiting',
            pageId: 'p-s3',
            pageTitle: '接口数据',
            pageUrl: 'https://api.example.test/',
            tabCount: 1,
            tabs: [{ pageId: 'p-s3', title: '接口数据', url: 'https://api.example.test/', active: true, tabOwner: 'agent', canReveal: true }],
            pendingApproval: { requestId: 'browser:1', summary: '读取 network 缓冲（最近 100 条，含 body）', requestedAt: Date.now() },
            recentActions: [],
            canReveal: true,
          },
        ],
      } satisfies BrowserPanelState,
    });
    useRaceStore.setState({ activeRaceId: 'r1', raceViews: { s1: 'r-self', s2: 'r1' }, races: {} });

    const { host } = mountEl(<ControlStatusBadges />);
    const bBtn = host.querySelector<HTMLButtonElement>('[data-testid="control-badge-browser"]')!;
    // 入口按钮本身保持极简：不显示「N 个对话 / 操作中」文字计数器，优先展示琥珀待确认图标
    expect(bBtn.textContent?.trim()).toBe('');
    expect(bBtn.querySelector('svg.lucide-app-window')).not.toBeNull();
    expect(bBtn.querySelector('svg.lucide-circle-help')).not.toBeNull();
    expect(bBtn.getAttribute('aria-label')).toContain('2 个对话');

    act(() => bBtn.click());
    const panel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-browser"]')!;
    expect(panel.className).toContain('w-96');
    expect(panel.textContent).toContain('2 个对话');
    expect(panel.textContent).toContain('待批会话');
    expect(panel.textContent).toContain('测试会话');
    expect(panel.textContent).toContain('共 2 页');
    expect(panel.textContent).toContain('等待批准：读取 network 缓冲');

    // 1. 展开 s2 多页签明细并验证折叠态 aria-controls 不悬空、展开后指向真实 DOM，随后查看第 2 个页签（dock 模式）
    const expandBtn = panel.querySelector<HTMLButtonElement>('[data-testid="browser-activity-expand-s2"]')!;
    expect(expandBtn.getAttribute('aria-expanded')).toBe('false');
    expect(expandBtn.getAttribute('aria-controls')).toBeNull();
    act(() => expandBtn.click());
    expect(expandBtn.getAttribute('aria-expanded')).toBe('true');
    const detailsId = expandBtn.getAttribute('aria-controls');
    expect(detailsId).toBe('browser-activity-details-s2');
    expect(panel.querySelector(`#${detailsId}`)).not.toBeNull();
    expect(panel.textContent).toContain('关联页面（2）');
    expect(panel.textContent).toContain('https://publish.example.test/reports?tab=1');
    act(() => panel.querySelector<HTMLButtonElement>('[data-testid="browser-activity-reveal-tab-p-s2-b"]')!.click());
    await flushMicrotasks();
    expect(browserRevealSpy).toHaveBeenCalledWith('s2', 'p-s2-b');
    expect(useChatStore.getState().activeSessionId).toBe('s2');
    expect(useRaceStore.getState().activeRaceId).toBeNull();
    expect(useChatStore.getState().rightPanels.s2).toEqual({ activeTab: 'web', open: true });

    // 2. popup 模式 reveal：已由主进程置前独立弹出窗，不切主窗会话也不打开 dock
    browserRevealSpy.mockResolvedValueOnce({ ok: true, mode: 'popup', tabId: 'tab-3', pageId: 'p-s3' });
    useChatStore.setState({ activeSessionId: 's1', rightPanels: {} });
    act(() => bBtn.click());
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="browser-activity-reveal-s3"]')!.click());
    await flushMicrotasks();
    expect(useChatStore.getState().activeSessionId).toBe('s1');
    expect(useChatStore.getState().rightPanels.s3).toBeUndefined();

    // 3. 页面已失效（stale）提示 Toast 且不打开面板
    browserRevealSpy.mockResolvedValueOnce({ ok: false, reason: 'stale' });
    act(() => bBtn.click());
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="browser-activity-reveal-s3"]')!.click());
    await flushMicrotasks();
    expect(useToastStore.getState().active).toMatchObject({ message: '目标页面已关闭或换代', kind: 'warn' });

    // 4. 点「去审批」切到会话（不打开 web 面板）
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="browser-activity-open-s3"]')!.click());
    await flushMicrotasks();
    expect(useChatStore.getState().activeSessionId).toBe('s3');
    expect(useChatStore.getState().rightPanels.s3).toBeUndefined();

    // 5. everyday / managed 模式不提供内置浏览器查看按钮，且长说明收进底层提示按钮
    act(() => {
      useChatStore.setState({
        browser: {
          status: 'running',
          mode: 'managed',
          actions: [],
          sessions: [
            {
              sessionId: 's2',
              order: 1,
              state: 'idle',
              pageId: 'p-m',
              pageTitle: 'Managed',
              pageUrl: 'https://m.test/',
              tabCount: 1,
              tabs: [],
              recentActions: [],
              canReveal: false,
            },
          ],
        },
      });
    });
    act(() => bBtn.click());
    const managedPanel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-browser"]')!;
    expect(managedPanel.textContent).toContain('受管浏览器');
    expect(managedPanel.querySelector('[data-testid="browser-activity-reveal-s2"]')).toBeNull();

    // 6. 停止服务必须经过原位二段确认，首击不直接调用 browserStop；错误时透出 toast
    browserStopSpy.mockRejectedValueOnce(new Error('stop crash'));
    act(() => managedPanel.querySelector<HTMLButtonElement>('[data-testid="control-stop-browser"]')!.click());
    expect(browserStopSpy).not.toHaveBeenCalled();
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="control-stop-confirm-browser"]')!.click());
    await flushMicrotasks();
    expect(browserStopSpy).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().active).toMatchObject({ message: 'stop crash', kind: 'error' });

    browserEnsureSpy.mockResolvedValueOnce({ status: 'error', error: 'cdp port busy', actions: [] });
    act(() => {
      useChatStore.setState({ browser: { status: 'error', error: 'CDP failed', actions: [] } });
    });
    act(() => bBtn.click());
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="control-start-browser"]')!.click());
    await flushMicrotasks();
    expect(useToastStore.getState().active).toMatchObject({ message: 'cdp port busy', kind: 'error' });
  });

  it('多会话空闲自动折收与赛马子会话打开路由', async () => {
    const manySessions = [
      makeSession('s1', '当前'),
      ...Array.from({ length: 7 }, (_, i) => makeSession(`idle-${i + 1}`, `空闲会话 ${i + 1}`)),
      makeSession('racer-1', '选手甲', { raceId: 'race-99' }),
    ];
    useChatStore.setState({
      activeSessionId: 's1',
      sessions: manySessions,
      browser: {
        status: 'running',
        mode: 'builtin',
        actions: [],
        sessions: [
          {
            sessionId: 'racer-1',
            order: 1,
            state: 'acting',
            pageId: 'p-r1',
            pageTitle: 'Race Target',
            pageUrl: 'https://race.test/',
            tabCount: 1,
            tabs: [],
            recentActions: [],
            canReveal: true,
          },
          ...Array.from({ length: 7 }, (_, i) => ({
            sessionId: `idle-${i + 1}`,
            order: i + 2,
            state: 'idle' as const,
            pageId: `p-i-${i + 1}`,
            pageTitle: `Page ${i + 1}`,
            pageUrl: `https://idle-${i + 1}.test/`,
            tabCount: 1,
            tabs: [],
            recentActions: [],
            canReveal: true,
          })),
        ],
      },
    });
    useRaceStore.setState({
      activeRaceId: null,
      raceViews: {},
      races: {
        'race-99': { id: 'race-99', parentSessionId: 's1' } as never,
      },
    });

    const { host } = mountEl(<ControlStatusBadges />);
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="control-badge-browser"]')!.click());

    const panel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-browser"]')!;
    expect(panel.textContent).toContain('另有 7 个空闲对话');
    expect(panel.textContent).not.toContain('空闲会话 7');

    // 展开空闲组（验证 aria-expanded 与 aria-controls 随开合同步）
    const idleToggle = panel.querySelector<HTMLButtonElement>('[data-testid="browser-activity-idle-toggle"]')!;
    expect(idleToggle.getAttribute('aria-expanded')).toBe('false');
    expect(idleToggle.getAttribute('aria-controls')).toBeNull();
    act(() => idleToggle.click());
    expect(idleToggle.getAttribute('aria-expanded')).toBe('true');
    expect(idleToggle.getAttribute('aria-controls')).toBe('browser-activity-idle-list');
    expect(panel.querySelector('#browser-activity-idle-list')).not.toBeNull();
    expect(panel.textContent).toContain('空闲会话 7');

    // 赛马子会话不渲染无对应宿主网页的「查看页面」死入口
    expect(panel.querySelector('[data-testid="browser-activity-reveal-racer-1"]')).toBeNull();

    // 点击赛马选手会话的「打开对话」→ 自动切到宿主对话并打开赛马全屏
    act(() => panel.querySelector<HTMLButtonElement>('[data-testid="browser-activity-open-racer-1"]')!.click());
    await flushMicrotasks();
    expect(useChatStore.getState().activeSessionId).toBe('s1');
    expect(useRaceStore.getState().activeRaceId).toBe('race-99');
  });

  it('空态 BrandHero、关闭/状态切换复位展开与停止确认、sidechat 与 ChatView 联动、孤儿失败 toast、unsupported/reject 及观测角标', async () => {
    // 1. starting 空态应使用 BrandHero 面板占位
    useChatStore.setState({
      activeSessionId: 'p1',
      sidechats: {},
      sessions: [
        makeSession('p1', '主对话'),
        makeSession('s-norm', '普通对话'),
        makeSession('side-1', '旁白分支', { sidechat: true, parentId: 'p1' }),
        makeSession('side-orphan', '孤儿分支', { sidechat: true, parentId: 'missing' }),
      ],
      browser: { status: 'starting', mode: 'builtin', actions: [], remoteObservers: 3, sessions: [] },
    });
    const { host } = mountEl(
      <>
        <ControlStatusBadges />
        <ChatView sessionId="p1" />
      </>,
    );
    const bBtn = host.querySelector<HTMLButtonElement>('[data-testid="control-badge-browser"]')!;
    expect(bBtn.textContent).toContain('3');
    expect(bBtn.getAttribute('aria-label')).toContain('3');
    act(() => bBtn.click());
    const startPanel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-browser"]')!;
    expect(startPanel.querySelector('svg g.brand-machine')).not.toBeNull();
    act(() => bBtn.click());

    // 2. sidechat 隐藏无效 reveal 按钮；会话出错态同步进 aria-label；unsupported / reject / 孤儿打开均弹 warn 且不误关
    act(() => {
      useChatStore.setState({
        browser: {
          status: 'running',
          mode: 'builtin',
          actions: [],
          sessions: [
            {
              sessionId: 'side-1',
              order: 1,
              state: 'error',
              pageId: 'p-side',
              pageTitle: 'Side',
              pageUrl: 'https://side.test/',
              tabCount: 1,
              tabs: [],
              lastAction: { id: 'e1', sessionId: 'side-1', tool: 'click', tier: 'write', summary: '点击', error: '未命中', at: Date.now(), ok: false },
              recentActions: [{ id: 'e1', sessionId: 'side-1', tool: 'click', tier: 'write', summary: '点击', error: '未命中', at: Date.now(), ok: false }],
              canReveal: true,
            },
            {
              sessionId: 's-norm',
              order: 2,
              state: 'idle',
              pageId: 'p-norm',
              pageTitle: 'Norm',
              pageUrl: 'https://norm.test/',
              tabCount: 1,
              tabs: [],
              recentActions: [],
              canReveal: true,
            },
            {
              sessionId: 'side-orphan',
              order: 3,
              state: 'idle',
              pageId: 'p-orp',
              pageTitle: 'Orphan',
              pageUrl: 'https://orphan.test/',
              tabCount: 1,
              tabs: [],
              recentActions: [],
              canReveal: true,
            },
          ],
        },
      });
    });
    expect(bBtn.className).toContain('text-err');
    expect(bBtn.getAttribute('aria-label')).toContain('1 出错');
    act(() => bBtn.click());
    const panel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-browser"]')!;
    expect(panel.textContent).toContain('1 出错');
    // sidechat / 孤儿分支不渲染「查看页面」死入口
    expect(panel.querySelector('[data-testid="browser-activity-reveal-side-1"]')).toBeNull();
    expect(panel.querySelector('[data-testid="browser-activity-reveal-side-orphan"]')).toBeNull();

    act(() => panel.querySelector<HTMLButtonElement>('[data-testid="browser-activity-expand-side-1"]')!.click());
    expect(panel.querySelector('[data-testid="browser-activity-expand-side-1"]')?.getAttribute('aria-expanded')).toBe('true');

    browserRevealSpy.mockResolvedValueOnce({ ok: false, reason: 'unsupported' });
    act(() => panel.querySelector<HTMLButtonElement>('[data-testid="browser-activity-reveal-s-norm"]')!.click());
    await flushMicrotasks();
    expect(useToastStore.getState().active).toMatchObject({ message: '暂时无法打开目标页面', kind: 'warn' });
    expect(document.body.querySelector('[data-testid="control-badge-panel-browser"]')).not.toBeNull();

    browserRevealSpy.mockRejectedValueOnce(new Error('ipc down'));
    act(() => panel.querySelector<HTMLButtonElement>('[data-testid="browser-activity-reveal-s-norm"]')!.click());
    await flushMicrotasks();
    expect(useToastStore.getState().active).toMatchObject({ message: '暂时无法打开目标页面', kind: 'warn' });

    // 点击孤儿分支「打开对话」：fail-closed 提示并保留面板，不得静默关闭
    act(() => panel.querySelector<HTMLButtonElement>('[data-testid="browser-activity-open-side-orphan"]')!.click());
    await flushMicrotasks();
    expect(useToastStore.getState().active).toMatchObject({ message: '该对话已不可用或已关闭', kind: 'warn' });
    expect(document.body.querySelector('[data-testid="control-badge-panel-browser"]')).not.toBeNull();

    // 点停服一次进入 confirmStop，关闭后再快速打开：confirmStop 与 expandedIds 均必须已复位
    act(() => panel.querySelector<HTMLButtonElement>('[data-testid="control-stop-browser"]')!.click());
    expect(panel.querySelector('[data-testid="control-stop-confirm-browser"]')).not.toBeNull();
    act(() => bBtn.click());
    act(() => bBtn.click());
    const reopened = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-browser"]')!;
    expect(reopened.querySelector('[data-testid="control-stop-confirm-browser"]')).toBeNull();
    expect(reopened.querySelector('[data-testid="browser-activity-expand-side-1"]')?.getAttribute('aria-expanded')).toBe('false');

    // 点 sidechat 打开 → 补齐 sidechats.p1 映射、ChatView 保留 side:side-1 且真实渲染 SideChatPanel
    act(() => reopened.querySelector<HTMLButtonElement>('[data-testid="browser-activity-open-side-1"]')!.click());
    await flushMicrotasks();
    expect(useChatStore.getState().activeSessionId).toBe('p1');
    expect(useChatStore.getState().sidechats.p1).toContain('side-1');
    expect(useChatStore.getState().rightPanels.p1).toEqual({ activeTab: 'side:side-1', open: true });
    expect(host.querySelector('textarea[placeholder]')?.getAttribute('placeholder')).toContain('分支');
  });

  it('点击控制卡「设置」即使 SettingsView 已停留在通用页也能直达 tool-browser 子页', async () => {
    useChatStore.setState({
      shellView: { kind: 'settings' },
      browser: { status: 'error', error: 'CDP failed', actions: [] },
    });
    const { host } = mountEl(
      <>
        <ControlStatusBadges />
        <SettingsView />
      </>,
    );
    await flushMicrotasks();

    // 初始 SettingsView 处于 general（未挂载 tool-browser 专属白名单输入项）
    expect(host.textContent).not.toContain('域名白名单');

    const bBtn = host.querySelector<HTMLButtonElement>('[data-testid="control-badge-browser"]')!;
    act(() => bBtn.click());
    const settingsBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="control-settings-browser"]')!;
    act(() => settingsBtn.click());
    await flushMicrotasks();

    expect(useChatStore.getState().shellView).toEqual({ kind: 'settings', focusEngine: null, focusCategory: null });
    expect(host.textContent).toContain('Browser use');
  });

  it('电脑控制卡：过期 lease 不显示陈旧占用者、starting 无停止按钮、locked/observers/error 重连与报错 toast', async () => {
    const now = Date.now();
    // 1. 过期 ownerExpiresAt 但 status='running' -> 不应展示过期会话占用文案
    useChatStore.setState({
      computer: {
        status: 'running',
        locked: false,
        ownerSessionId: 's2',
        ownerExpiresAt: now - 5_000,
        actions: [],
      } satisfies ComputerPanelState,
    });
    const { host } = mountEl(<ControlStatusBadges />);
    const cBtn = host.querySelector<HTMLButtonElement>('[data-testid="control-badge-computer"]')!;
    act(() => cBtn.click());
    expect(document.body.querySelector('[data-testid="control-badge-panel-computer"]')!.textContent).not.toContain('测试会话');
    act(() => cBtn.click());

    // 2. 活跃占用 + 锁屏 + 手机观测 + 未知占用者跳转失败保留面板 + stop
    act(() => {
      useChatStore.setState({
        computer: {
          status: 'running',
          locked: true,
          ownerSessionId: 'missing-owner',
          ownerExpiresAt: now + 120_000,
          actions: [],
          remoteObservers: 2,
        },
      });
    });
    act(() => cBtn.click());
    const missingPanel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-computer"]')!;
    const missingJumpBtn = Array.from(missingPanel.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('切换到该会话'),
    );
    expect(missingJumpBtn).toBeDefined();
    act(() => {
      missingJumpBtn!.click();
    });
    await flushMicrotasks();
    expect(useToastStore.getState().active).toMatchObject({ message: '该对话已不可用或已关闭', kind: 'warn' });
    expect(document.body.querySelector('[data-testid="control-badge-panel-computer"]')).not.toBeNull();
    act(() => cBtn.click());

    act(() => {
      useChatStore.setState({
        computer: {
          status: 'running',
          locked: true,
          ownerSessionId: 's2',
          ownerExpiresAt: now + 120_000,
          actions: [],
          remoteObservers: 2,
        },
      });
    });
    expect(cBtn.getAttribute('aria-label')).toContain('手机观测中：2');
    act(() => cBtn.click());
    const panel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-computer"]')!;
    expect(panel.textContent).toContain('已锁屏');
    expect(panel.textContent).toContain('测试会话');
    expect(panel.textContent).toContain('手机观测中：2');
    act(() => panel.querySelector<HTMLButtonElement>('[data-testid="control-stop-computer"]')!.click());
    expect(computerStopSpy).toHaveBeenCalledTimes(1);

    // 有效占用者跳转：异步解档期间禁用按钮防连击，完成后切过去并关闭 popover
    let resolveUnarchive!: () => void;
    const unarchiveSpy = vi.fn(
      (sid: string, archived: boolean) =>
        new Promise<void>((res) => {
          resolveUnarchive = () => {
            useChatStore.setState((s) => ({
              sessions: s.sessions.map((m) => (m.id === sid ? { ...m, archived } : m)),
            }));
            res();
          };
        }),
    );
    act(() => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === 's2' ? { ...m, archived: true } : m)),
        archiveSession: unarchiveSpy as never,
      }));
      cBtn.click();
    });
    const jumpPanel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-computer"]')!;
    const jumpBtn = Array.from(jumpPanel.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('切换到该会话'),
    );
    expect(jumpBtn).toBeDefined();
    act(() => jumpBtn!.click());
    expect(jumpBtn!.disabled).toBe(true);
    act(() => jumpBtn!.click());
    expect(unarchiveSpy).toHaveBeenCalledTimes(1);
    resolveUnarchive();
    await flushMicrotasks();
    expect(useChatStore.getState().activeSessionId).toBe('s2');
    expect(cBtn.getAttribute('aria-expanded')).toBe('false');

    // 3. starting 态展示启动中且无启动/停止按钮
    act(() => {
      useChatStore.setState({ computer: { status: 'starting', locked: false, actions: [] } });
    });
    act(() => cBtn.click());
    const startPanel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-computer"]')!;
    expect(startPanel.textContent).toContain('启动中');
    expect(startPanel.querySelector('[data-testid="control-start-computer"]')).toBeNull();
    expect(startPanel.querySelector('[data-testid="control-stop-computer"]')).toBeNull();
    act(() => cBtn.click());

    // 4. error 态重连报错透出 toast
    computerEnsureSpy.mockRejectedValueOnce(new Error('sidecar timeout'));
    act(() => {
      useChatStore.setState({ computer: { status: 'error', locked: false, error: 'sidecar down', actions: [] } });
    });
    act(() => cBtn.click());
    expect(document.body.querySelector('[data-testid="control-badge-panel-computer"]')!.textContent).toContain('sidecar down');
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="control-start-computer"]')!.click());
    await flushMicrotasks();
    expect(useToastStore.getState().active).toMatchObject({ message: 'sidecar timeout', kind: 'error' });
  });

  it('未进入渲染列表的 xagent 会话隐藏查看/打开死入口、在途 reveal 禁用整行操作，且顶栏观测与出错文案对齐', async () => {
    let resolveReveal!: (res: { ok: true; mode: 'popup' }) => void;
    browserRevealSpy.mockImplementationOnce(
      () =>
        new Promise<{ ok: true; mode: 'popup' }>((res) => {
          resolveReveal = res;
        }),
    );

    useChatStore.setState({
      activeSessionId: 's1',
      sessions: [
        makeSession('s1', '主会话'),
        makeSession('s2', '第二会话'),
      ],
      browser: {
        status: 'running',
        mode: 'builtin',
        actions: [],
        remoteObservers: 2,
        sessions: [
          {
            // 按主进程 sessionList 契约，xagent 子会话不会出现在 useChatStore.sessions 中
            sessionId: 'xa-hidden-1',
            order: 1,
            state: 'error',
            pageId: 'p-xa',
            pageUrl: 'https://xa.test/',
            tabCount: 1,
            tabs: [],
            recentActions: [],
            canReveal: true,
          },
          {
            sessionId: 's2',
            order: 2,
            state: 'idle',
            pageId: 'p-s2',
            pageUrl: 'https://s2.test/',
            tabCount: 1,
            tabs: [],
            recentActions: [],
            canReveal: true,
          },
        ],
      },
    });

    const { host } = mountEl(<ControlStatusBadges />);
    const bBtn = host.querySelector<HTMLButtonElement>('[data-testid="control-badge-browser"]')!;
    expect(bBtn.getAttribute('aria-label')).toContain('1 出错');
    expect(bBtn.getAttribute('aria-label')).toContain('手机观测中：2');

    act(() => bBtn.click());
    const panel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-browser"]')!;
    expect(panel.querySelector('[data-testid="browser-activity-reveal-xa-hidden-1"]')).toBeNull();
    expect(panel.querySelector('[data-testid="browser-activity-open-xa-hidden-1"]')).toBeNull();
    expect(Array.from(panel.querySelectorAll('button')).some((b) => b.textContent === 'xa-hidde')).toBe(false);

    const revealBtn = panel.querySelector<HTMLButtonElement>('[data-testid="browser-activity-reveal-s2"]')!;
    const openBtn = panel.querySelector<HTMLButtonElement>('[data-testid="browser-activity-open-s2"]')!;
    const titleBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent === '第二会话',
    );
    expect(titleBtn).toBeDefined();
    act(() => revealBtn.click());
    expect(revealBtn.disabled).toBe(true);
    expect(openBtn.disabled).toBe(true);
    expect(titleBtn!.disabled).toBe(true);
    act(() => openBtn.click());
    act(() => titleBtn!.click());
    expect(useChatStore.getState().activeSessionId).toBe('s1');

    resolveReveal({ ok: true, mode: 'popup' });
    await flushMicrotasks();
    expect(bBtn.getAttribute('aria-expanded')).toBe('false');
  });

  it('RightDock 与真实 ChatView 不再渲染 browser/computer 标签和 Bot 控制按钮，legacy activeTab 自动回退', async () => {
    const meta = makeSession('s1', 'Work');
    const { host } = mountEl(
      <RightDock
        sessionId="s1"
        meta={meta}
        activeTab="files"
        terms={[]}
        sidechatIds={[]}
        creating={false}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onAddTerminal={vi.fn()}
        onAddSidechat={vi.fn()}
      />,
    );
    await flushMicrotasks();
    expect(host.textContent).not.toContain('浏览器控制');
    expect(host.textContent).not.toContain('电脑控制');
    expect(host.textContent).toContain('浏览器');

    // 挂载真实 ChatView 并喂入历史 legacy activeTab: 'browser' / 'computer'
    useChatStore.setState({
      rightPanels: { s1: { open: true, activeTab: 'browser' as never } },
    });
    const chatMount = mountEl(<ChatView sessionId="s1" />);
    await flushMicrotasks();
    expect(chatMount.host.textContent).not.toContain('浏览器控制');
    expect(chatMount.host.textContent).not.toContain('电脑控制');

    act(() => {
      useChatStore.setState({
        rightPanels: { s1: { open: true, activeTab: 'computer' as never } },
      });
    });
    await flushMicrotasks();
    expect(chatMount.host.textContent).not.toContain('浏览器控制');
    expect(chatMount.host.textContent).not.toContain('电脑控制');

    const chatViewSrc = readFileSync(join(process.cwd(), 'src/renderer/src/components/ChatView.tsx'), 'utf8');
    expect(chatViewSrc).not.toContain('railBrowser');
    expect(chatViewSrc).not.toContain('railComputer');
    expect(chatViewSrc).not.toContain('<Bot');
  });

  it('WebBrowserPanel 不再渲染内置浏览器控制运行中态势条（无论 running/acting/starting/error 态）', async () => {
    useChatStore.setState({
      settings: makeSettings({
        browserUse: {
          enabled: true,
          mode: 'builtin',
          warmStart: false,
          navWhitelist: [],
          devtoolsWhitelist: [],
          agentTabs: true,
          devtoolsReadPolicy: 'ask',
        },
      }),
      webViews: { s1: { ...WEB_VIEW_OFF, sessionId: 's1', status: 'ready', url: 'https://example.com' } },
      rightPanels: { s1: { open: true, activeTab: 'web' } },
      browser: { status: 'running', mode: 'builtin', actions: [], acting: false },
    });
    const meta = makeSession('s1', 'Work');
    const { host } = mountEl(<WebBrowserPanel sessionId="s1" meta={meta} width={520} />);
    await flushMicrotasks();
    expect(host.querySelector('[data-builtin-control-strip]')).toBeNull();
    expect(host.textContent).not.toContain('内置浏览器控制运行中');

    for (const nextBrowser of [
      { status: 'starting', mode: 'builtin', actions: [], acting: false },
      { status: 'running', mode: 'builtin', actions: [], acting: true },
      { status: 'error', mode: 'builtin', error: 'Builtin CDP error', actions: [] },
    ] as BrowserPanelState[]) {
      act(() => {
        useChatStore.setState({ browser: nextBrowser });
      });
      expect(host.querySelector('[data-builtin-control-strip]')).toBeNull();
    }
  });

  it('真实 AddMenu（AppWindow 图标、kimi 置灰无角标、starting 禁用防误关）与 triggerControlMenuAction 完整闭环', async () => {
    const onToolBlocked = vi.fn();
    useChatStore.setState({
      sessions: [makeSession('s-codex', 'Codex'), makeSession('s-kimi', 'Kimi', { engine: 'kimi' })],
      settings: makeSettings({
        browserUse: { enabled: false, mode: 'managed' } as never,
        computerUse: true,
      }),
      browser: { status: 'off', actions: [] },
      computer: { status: 'starting', locked: false, actions: [] },
    });

    // 1. 挂载 codex AddMenu DOM
    const { host } = mountEl(
      <AddMenu
        sessionId="s-codex"
        menuActions={['files', 'expand']}
        goalMode={false}
        goalActive={false}
        onExpand={vi.fn()}
        onPickFiles={vi.fn()}
        onToolBlocked={onToolBlocked}
      />,
    );
    const plusBtn = host.querySelector('button')!;
    act(() => plusBtn.click());

    const browserRow = document.body.querySelector<HTMLButtonElement>('[data-testid="add-menu-control-browser"]')!;
    const computerRow = document.body.querySelector<HTMLButtonElement>('[data-testid="add-menu-control-computer"]')!;
    expect(browserRow.querySelector('svg.lucide-app-window')).not.toBeNull();
    expect(browserRow.querySelector('svg.lucide-globe')).toBeNull();
    expect(computerRow.querySelector('svg.lucide-monitor')).not.toBeNull();
    expect(browserRow.textContent).toContain('未启用');
    // starting 态：禁用防静默关菜单，且展示 BrandSpinner
    expect(computerRow.disabled).toBe(true);
    expect(computerRow.querySelector('.brand-sparkle')).not.toBeNull();
    act(() => computerRow.click());
    expect(computerEnsureSpy).not.toHaveBeenCalled();

    // 切换到 running / error 状态验证角标文案
    act(() => {
      useChatStore.setState({
        settings: makeSettings({
          browserUse: { enabled: true, mode: 'managed' } as never,
          computerUse: true,
        }),
        browser: { status: 'running', actions: [] },
        computer: { status: 'error', locked: false, error: 'boom', actions: [] },
      });
    });
    expect(browserRow.textContent).toContain('运行中');
    expect(computerRow.textContent).toContain('错误');

    // 2. 挂载不支持 MCP 注入的 kimi AddMenu：置灰且隐藏状态角标，点击触发 onToolBlocked
    const kimiMount = mountEl(
      <AddMenu
        sessionId="s-kimi"
        menuActions={['files', 'expand']}
        goalMode={false}
        goalActive={false}
        onExpand={vi.fn()}
        onPickFiles={vi.fn()}
        onToolBlocked={onToolBlocked}
      />,
    );
    act(() => kimiMount.host.querySelector('button')!.click());
    const kimiBrowserRows = document.body.querySelectorAll<HTMLButtonElement>('[data-testid="add-menu-control-browser"]');
    const kimiRow = kimiBrowserRows[kimiBrowserRows.length - 1]!;
    expect(kimiRow.className).toContain('opacity-45');
    expect(kimiRow.textContent).not.toContain('运行中');
    expect(kimiRow.textContent).not.toContain('待命');
    act(() => kimiRow.click());
    expect(onToolBlocked).toHaveBeenCalledWith('unsupported');

    // 3. triggerControlMenuAction 各路径（含 reject 错误消息透传与 starting 提示）
    const t = (k: string): string => k;
    useChatStore.setState({
      settings: makeSettings({ browserUse: { enabled: false, mode: 'managed' } as never, computerUse: true }),
      browser: { status: 'off', actions: [] },
      computer: { status: 'starting', locked: false, actions: [] },
    });
    triggerControlMenuAction('browser', t as never);
    expect(useChatStore.getState().shellView).toEqual({ kind: 'settings', focusEngine: null, focusCategory: 'tool-browser' });

    triggerControlMenuAction('computer', t as never);
    expect(useToastStore.getState().active?.message).toBe('computerStatusStarting');

    useChatStore.setState({ computer: { status: 'running', locked: false, actions: [] } });
    triggerControlMenuAction('computer', t as never);
    await flushMicrotasks();
    expect(computerStopSpy).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().active?.message).toBe('controlStoppedToast');

    computerStopSpy.mockRejectedValueOnce(new Error('kill refused'));
    triggerControlMenuAction('computer', t as never);
    await flushMicrotasks();
    expect(useToastStore.getState().active).toMatchObject({ message: 'kill refused', kind: 'error' });

    useChatStore.setState({ computer: { status: 'off', locked: false, actions: [] } });
    computerEnsureSpy.mockRejectedValueOnce(new Error('spawn failed'));
    triggerControlMenuAction('computer', t as never);
    await flushMicrotasks();
    expect(useToastStore.getState().active).toMatchObject({ message: 'spawn failed', kind: 'error' });

    const barsSrc = readFileSync(join(process.cwd(), 'src/renderer/src/components/composer/ComposerBars.tsx'), 'utf8');
    expect(barsSrc).toContain('icon: AppWindow');
    expect(barsSrc).not.toContain('Globe');
  });

  it('xagent 派生子会话：活动中心展示宿主标题与角色、去审批与查看页面跳回父会话，电脑控制胶囊展示并跳转宿主会话', async () => {
    browserRevealSpy.mockResolvedValueOnce({
      ok: true,
      mode: 'dock',
      tabId: 'tab-child-1',
      pageId: 'p-child-1',
      hostSessionId: 's2',
    });

    useChatStore.setState({
      activeSessionId: 's1',
      homeView: 'new-session',
      sessions: [makeSession('s1', '主会话'), makeSession('s2', '测试会话')],
      browser: {
        status: 'running',
        mode: 'builtin',
        actions: [],
        acting: false,
        sessions: [
          {
            sessionId: 'child-xagent-1',
            hostSessionId: 's2',
            hostLabel: 'Codex · reviewer',
            order: 1,
            state: 'awaiting',
            pageId: 'p-child-1',
            pageTitle: '子代理页面',
            pageUrl: 'https://subagent.example.test/',
            tabCount: 1,
            tabs: [
              {
                pageId: 'p-child-1',
                title: '子代理页面',
                url: 'https://subagent.example.test/',
                active: true,
                tabOwner: 'agent',
                canReveal: true,
              },
            ],
            pendingApproval: {
              requestId: 'browser:child-req-1',
              summary: '点击 uid=7',
              requestedAt: Date.now(),
            },
            recentActions: [],
            canReveal: true,
          },
        ],
      } satisfies BrowserPanelState,
      computer: {
        status: 'running',
        locked: false,
        acting: false,
        ownerSessionId: 'child-xagent-1',
        ownerHostSessionId: 's2',
        ownerHostLabel: 'Codex · reviewer',
        ownerExpiresAt: Date.now() + 180_000,
        actions: [],
      },
    });

    const { host } = mountEl(<ControlStatusBadges />);

    // 1. 浏览器活动中心行显示宿主标题 + 子代理标签，「去审批」跳转到父会话 s2
    const bBtn = host.querySelector<HTMLButtonElement>('[data-testid="control-badge-browser"]')!;
    act(() => bBtn.click());
    const bPanel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-browser"]')!;
    expect(bPanel.textContent).toContain('测试会话 · Codex · reviewer');

    act(() => bPanel.querySelector<HTMLButtonElement>('[data-testid="browser-activity-open-child-xagent-1"]')!.click());
    await flushMicrotasks();
    expect(useChatStore.getState().activeSessionId).toBe('s2');

    // 2. 重开面板点击「查看页面」：仍以原始 childSessionId 调 reveal，再切回父会话 s2 展开 web 面板
    useChatStore.setState({ activeSessionId: 's1', rightPanels: {} });
    act(() => bBtn.click());
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="browser-activity-reveal-child-xagent-1"]')!.click());
    await flushMicrotasks();
    expect(browserRevealSpy).toHaveBeenCalledWith('child-xagent-1', 'p-child-1');
    expect(useChatStore.getState().activeSessionId).toBe('s2');
    expect(useChatStore.getState().rightPanels.s2).toEqual({ activeTab: 'web', open: true });

    // 3. 电脑控制胶囊显示宿主标题 + 子代理标签，点击「切换到该会话」跳回父会话 s2
    useChatStore.setState({ activeSessionId: 's1' });
    const cBtn = host.querySelector<HTMLButtonElement>('[data-testid="control-badge-computer"]')!;
    act(() => cBtn.click());
    const cPanel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-computer"]')!;
    expect(cPanel.textContent).toContain('测试会话 · Codex · reviewer');
    const jumpBtn = Array.from(cPanel.querySelectorAll('button')).find((b) => b.textContent?.includes('切换到该会话'));
    expect(jumpBtn).toBeDefined();
    act(() => jumpBtn!.click());
    await flushMicrotasks();
    expect(useChatStore.getState().activeSessionId).toBe('s2');
  });
});
