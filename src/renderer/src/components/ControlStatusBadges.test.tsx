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
  let computerEnsureSpy: ReturnType<typeof vi.fn>;
  let computerStopSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    origCyberslots = window.cyberslots;
    origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    browserEnsureSpy = vi.fn(async () => ({ status: 'running', actions: [] }));
    browserStopSpy = vi.fn(async () => undefined);
    computerEnsureSpy = vi.fn(async () => ({ status: 'running', locked: false, actions: [] }));
    computerStopSpy = vi.fn(async () => undefined);

    const ipcStubs: Record<string, unknown> = {
      browserEnsure: browserEnsureSpy,
      browserStop: browserStopSpy,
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
      get: (target, key) => (typeof key === 'string' && key in target ? target[key] : () => Promise.resolve(undefined)),
    }) as unknown as typeof window.cyberslots;

    useChatStore.setState({
      activeSessionId: 's1',
      dashboardOpen: false,
      sessions: [makeSession('s1', '主会话'), makeSession('s2', '测试会话')],
      settings: makeSettings(),
      browser: { status: 'off', actions: [], acting: false },
      computer: { status: 'off', locked: false, actions: [], acting: false },
      rightPanels: {},
      settingsOpen: false,
      settingsFocusEngine: null,
      settingsFocusCategory: null,
      usageOpen: false,
      archivedOpen: false,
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
      dashboardOpen: false,
      sessions: [],
      settings: null,
      browser: { status: 'off', actions: [], acting: false },
      computer: { status: 'off', locked: false, actions: [], acting: false },
      rightPanels: {},
      settingsOpen: false,
      settingsFocusEngine: null,
      settingsFocusCategory: null,
      usageOpen: false,
      archivedOpen: false,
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

  it('浏览器卡：无 url 不留尾随破折号；openBuiltinWeb 直达（不先点切换）退出总控台与赛马；everyday/managed 与错误 toast', async () => {
    useChatStore.setState({
      activeSessionId: 's1',
      dashboardOpen: true,
      browser: {
        status: 'running',
        mode: 'builtin',
        focusSessionId: 's2',
        pageTitle: 'OnlyTitle',
        actions: [],
        acting: false,
      } satisfies BrowserPanelState,
    });
    useRaceStore.setState({ activeRaceId: 'r1', raceViews: { s1: 'r-self', s2: 'r1' }, races: {} });

    const { host } = mountEl(<ControlStatusBadges />);
    const bBtn = host.querySelector<HTMLButtonElement>('[data-testid="control-badge-browser"]')!;
    act(() => bBtn.click());

    const panel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-browser"]')!;
    expect(panel.textContent).toContain('OnlyTitle');
    expect(panel.textContent).not.toContain('OnlyTitle —');
    expect(panel.textContent).toContain('测试会话');

    // 1. 直接点「在内置浏览器查看」（未预先点击「切换到该会话」）：必须真切到 s2 + 关总控台 + 退赛马 + 开 web
    const openWebBtn = Array.from(panel.querySelectorAll('button')).find((b) => b.textContent?.includes('在内置浏览器查看'))!;
    act(() => openWebBtn.click());
    expect(useChatStore.getState().activeSessionId).toBe('s2');
    expect(useChatStore.getState().dashboardOpen).toBe(false);
    expect(useRaceStore.getState().activeRaceId).toBeNull();
    expect(useChatStore.getState().rightPanels.s2).toEqual({ activeTab: 'web', open: true });

    // 2. 同会话在赛马全屏下点「在内置浏览器查看」也能退出赛马并打开 web
    act(() => {
      useChatStore.setState({
        browser: {
          status: 'running',
          mode: 'builtin',
          focusSessionId: 's2',
          pageTitle: 'SameSession',
          pageUrl: 'https://example.com',
          actions: [],
        },
      });
      useRaceStore.setState({ activeRaceId: 'r2', raceViews: { s2: 'r2' } });
    });
    act(() => bBtn.click());
    const openWebSame = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('在内置浏览器查看'))!;
    act(() => openWebSame.click());
    expect(useRaceStore.getState().activeRaceId).toBeNull();
    expect(useRaceStore.getState().raceViews.s2).toBeUndefined();

    // 3. 跨会话「切换到该会话」退出总控台并切换会话
    act(() => {
      useChatStore.setState({ activeSessionId: 's1', dashboardOpen: true });
    });
    act(() => bBtn.click());
    const jumpBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('切换到该会话'))!;
    act(() => jumpBtn.click());
    expect(useChatStore.getState().activeSessionId).toBe('s2');
    expect(useChatStore.getState().dashboardOpen).toBe(false);

    // 4. everyday / managed 模式展示无重复前缀
    act(() => {
      useChatStore.setState({
        browser: { status: 'running', mode: 'everyday', actions: [] },
      });
    });
    act(() => bBtn.click());
    const everydayPanel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-browser"]')!;
    expect(everydayPanel.textContent).toContain('日常浏览器');
    expect(everydayPanel.textContent).toContain('复用你的登录态与标签页');
    expect(everydayPanel.textContent).not.toContain('日常浏览器（复用');
    act(() => bBtn.click());

    act(() => {
      useChatStore.setState({
        browser: { status: 'running', mode: 'managed', actions: [] },
      });
    });
    act(() => bBtn.click());
    expect(document.body.querySelector('[data-testid="control-badge-panel-browser"]')?.textContent).toContain('受管浏览器');
    act(() => bBtn.click());

    // 5. stop 与 ensure 错误时透出 toast error
    browserStopSpy.mockRejectedValueOnce(new Error('stop crash'));
    act(() => bBtn.click());
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="control-stop-browser"]')!.click());
    await flushMicrotasks();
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

  it('点击控制卡「设置」即使 SettingsView 已停留在通用页也能直达 tool-browser 子页', async () => {
    useChatStore.setState({
      settingsOpen: true,
      browser: { status: 'error', error: 'CDP failed', actions: [] },
    });
    const { host } = mountEl(
      <>
        <ControlStatusBadges />
        <SettingsView />
      </>,
    );
    await flushMicrotasks();

    // 初始 SettingsView 处于 general（未消费任何 tool-browser）
    expect(host.textContent).not.toContain('Browser use（受管 Chrome');

    const bBtn = host.querySelector<HTMLButtonElement>('[data-testid="control-badge-browser"]')!;
    act(() => bBtn.click());
    const settingsBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="control-settings-browser"]')!;
    act(() => settingsBtn.click());
    await flushMicrotasks();

    expect(useChatStore.getState().settingsOpen).toBe(true);
    expect(useChatStore.getState().settingsFocusCategory).toBeNull();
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

    // 2. 活跃占用 + 锁屏 + 手机观测 + stop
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
    act(() => cBtn.click());
    const panel = document.body.querySelector<HTMLElement>('[data-testid="control-badge-panel-computer"]')!;
    expect(panel.textContent).toContain('已锁屏');
    expect(panel.textContent).toContain('测试会话');
    expect(panel.textContent).toContain('手机观测中 2');
    act(() => panel.querySelector<HTMLButtonElement>('[data-testid="control-stop-computer"]')!.click());
    expect(computerStopSpy).toHaveBeenCalledTimes(1);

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

  it('WebBrowserPanel 以运行时 browserSvc.mode 为准（覆盖 running/acting/starting/error/off 态）', async () => {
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
      // 设置虽是 builtin，但运行时仍是 managed -> 不应显示 builtin 态势条
      browser: { status: 'running', mode: 'managed', actions: [], acting: false },
    });
    const meta = makeSession('s1', 'Work');
    const { host } = mountEl(<WebBrowserPanel sessionId="s1" meta={meta} width={520} />);
    await flushMicrotasks();
    expect(host.querySelector('[data-builtin-control-strip]')).toBeNull();

    // 设置翻成 managed，但运行时仍是 builtin -> 仍显示 builtin 态势条
    act(() => {
      useChatStore.setState({
        settings: makeSettings({
          browserUse: {
            enabled: true,
            mode: 'managed',
            warmStart: false,
            navWhitelist: [],
            devtoolsWhitelist: [],
            agentTabs: true,
            devtoolsReadPolicy: 'ask',
          },
        }),
        browser: { status: 'running', mode: 'builtin', actions: [], acting: false },
      });
    });
    expect(host.querySelector('[data-builtin-control-strip]')?.textContent).toContain('内置浏览器控制运行中');

    act(() => {
      useChatStore.setState({
        browser: { status: 'starting', mode: 'builtin', actions: [], acting: false },
      });
    });
    expect(host.querySelector('[data-builtin-control-strip]')?.textContent).toContain('启动中');

    act(() => {
      useChatStore.setState({
        browser: { status: 'running', mode: 'builtin', actions: [], acting: true },
      });
    });
    const strip = host.querySelector<HTMLElement>('[data-builtin-control-strip]')!;
    expect(strip.textContent).toContain('Agent 正在控制内置浏览器');
    act(() => strip.querySelector('button')!.click());
    expect(browserStopSpy).toHaveBeenCalledTimes(1);

    const longErr = 'Builtin CDP stream failed due to target tab navigation error beyond normal length';
    act(() => {
      useChatStore.setState({
        browser: { status: 'error', mode: 'builtin', error: longErr, actions: [] },
      });
    });
    expect(host.querySelector('[data-builtin-control-strip]')?.textContent).toContain(longErr);

    act(() => {
      useChatStore.setState({
        browser: { status: 'off', mode: 'builtin', actions: [] },
      });
    });
    expect(host.querySelector('[data-builtin-control-strip]')).toBeNull();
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
    expect(useChatStore.getState().settingsOpen).toBe(true);
    expect(useChatStore.getState().settingsFocusCategory).toBe('tool-browser');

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
    const settingsComposerSrc = readFileSync(join(process.cwd(), 'src/renderer/src/components/SettingsComposer.tsx'), 'utf8');
    expect(barsSrc).toContain('AppWindow');
    expect(barsSrc).not.toContain('Globe');
    expect(settingsComposerSrc).toContain('icon: AppWindow');
  });
});
