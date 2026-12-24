// @vitest-environment jsdom
/**
 * 折叠侧栏左缘悬停浮出（peek）与设置按钮 / 侧栏弹层的层叠及生命周期回归。
 *
 * 复现根因（2026-12-10 用户实测）：
 * 1. 折叠态浮出侧栏容器在 App.tsx 处于 z-30，而 GearMenu / EnginePick / DotMenu 等
 *    PopoverSurface 仍按常驻侧栏的 z-20 / backdrop z-10 portal 到 document.body，
 *    点击齿轮设置按钮后菜单整块被 z-30 浮出侧栏压在下面不可见；
 * 2. 所有 PopoverSurface 与可交互 Tip 均 portal 到 document.body，不在浮出容器 DOM
 *    子树内，遮罩挂载或指针移入菜单瞬间即触发 onMouseLeave，250ms 后侧栏滑走并把
 *    锚定弹层一并拖出屏外。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, EngineMap, SessionMeta, WorkspaceInfo } from '@shared/types';
import App from './App';
import { useChatStore } from './store/chatStore';
import { useRaceStore } from './store/raceStore';
import { useSidebarLayoutStore } from './store/sidebarLayoutStore';

const roots: Root[] = [];

function makeRect(r: { left: number; top: number; width: number; height: number }): DOMRect {
  return {
    x: r.left,
    y: r.top,
    left: r.left,
    top: r.top,
    right: r.left + r.width,
    bottom: r.top + r.height,
    width: r.width,
    height: r.height,
    toJSON: () => ({}),
  } as DOMRect;
}

function baseSettings(workspaces: WorkspaceInfo[] = []): AppSettings {
  return {
    ...(useChatStore.getState().settings as AppSettings),
    language: 'zh',
    themeMode: 'dark',
    workspaces,
    engineOrder: ['codex', 'claude'],
    folderPickerMode: 'builtin',
    onboardingCompleted: true,
    errorRetry: { enabled: true, maxAttempts: 3, maxDelayMs: 60_000 },
  } as AppSettings;
}

function baseSession(overrides: Partial<SessionMeta>): SessionMeta {
  return {
    id: 's-1',
    engine: 'codex',
    title: '测试会话',
    createdAt: 1000,
    updatedAt: 1000,
    status: 'idle',
    cwd: '',
    chatMode: 'chat',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    archived: false,
    ...overrides,
  };
}

function installWindowMocks(): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });

  const noopUnsub = (): (() => void) => () => {};
  const bridge = new Proxy<Record<string, unknown>>(
    {
      platform: 'linux',
      systemThemeGet: vi.fn().mockResolvedValue(true),
      windowChromeState: vi.fn().mockResolvedValue({ focused: true, maximized: false }),
      notificationList: vi.fn().mockResolvedValue([]),
      raceList: vi.fn().mockResolvedValue([]),
      sessionList: vi.fn().mockResolvedValue([]),
      appUpdateGetState: vi.fn().mockResolvedValue({ status: 'idle', version: '1.1.0' }),
      providerQuota: vi.fn().mockResolvedValue([]),
      usageStats: vi.fn().mockResolvedValue({
        totals: { requests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPartial: false },
        byEngine: [],
        byModel: [],
        trend: [],
      }),
      engineConfigsSnapshot: vi.fn().mockResolvedValue({ engines: {} }),
      loginItemGet: vi.fn().mockResolvedValue({ openAtLogin: false }),
      contextMenuStatus: vi.fn().mockResolvedValue({ installed: false, supported: false }),
      deviceMetricsGet: vi.fn().mockResolvedValue(null),
      browserStatus: vi.fn().mockResolvedValue({ running: false }),
      computerStatus: vi.fn().mockResolvedValue({ running: false }),
      worktreeInspect: vi.fn().mockResolvedValue({ available: false, nonGitFolders: [] }),
      sessionChangesList: vi.fn().mockResolvedValue([]),
      sessionMessagesGet: vi.fn().mockResolvedValue([]),
    },
    {
      get(target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop in target) return target[prop];
        if (prop.startsWith('on')) return () => noopUnsub;
        return vi.fn().mockResolvedValue(undefined);
      },
    },
  );
  (window as unknown as { cyberslots: unknown }).cyberslots = bridge;
}

async function mountApp(): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<App />);
  });
  return host;
}

function peekHotzone(): HTMLElement {
  const el = document.querySelector<HTMLElement>('[data-sidebar-peek-hotzone]');
  if (!el) throw new Error('missing peek hotzone');
  return el;
}

function peekPanel(): HTMLElement {
  const el = document.querySelector<HTMLElement>('[data-sidebar-peek]');
  if (!el) throw new Error('missing peek panel');
  return el;
}

function popovers(): HTMLElement[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>('[data-airspace-popover]'));
}

function backdrops(): HTMLElement[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>('[data-airspace-safe="popover-surface"].fixed.inset-0'));
}

function gearButtonIn(scope: ParentNode): HTMLButtonElement {
  const btns = Array.from(scope.querySelectorAll('button'));
  const btn = btns.find((b) => b.querySelector('svg.lucide-settings'));
  if (!btn) throw new Error('missing gear button');
  return btn;
}

function pointerEvent(type: string, x: number, y: number): MouseEvent {
  return new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
}

function hoverPointer(el: Element): void {
  el.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body }));
  el.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: document.body }));
  el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
  el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
}

describe('App 折叠侧栏悬停浮出与设置按钮交互', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installWindowMocks();
    useSidebarLayoutStore.setState({ sidebarWidth: 256, collapsedBranches: new Set(), groupVisibleLimits: {} });
    useRaceStore.setState({ activeRaceId: null, races: {}, setupOpen: false, tuneOpen: false });
    useChatStore.setState({
      init: vi.fn().mockResolvedValue(undefined),
      refreshEngineConfigs: vi.fn().mockResolvedValue(undefined),
      sessions: [
        baseSession({ id: 's-ws', workspaceId: 'ws-1', title: '工作区会话' }),
        baseSession({ id: 's-proj', cwd: '/repo/demo', chatMode: 'work', title: '项目会话' }),
        baseSession({ id: 's-chat', cwd: '', chatMode: 'chat', title: '普通会话' }),
      ],
      activeSessionId: null,
      homeView: 'new-session',
      sidebarCollapsed: true,
      sidebarSearchOpen: false,
      shellView: null,
      settings: baseSettings([
        { id: 'ws-1', name: '多根工作区', folders: ['/repo/a', '/repo/b'], createdAt: 100 },
      ]),
      engineAvailability: { codex: true, claude: true } as EngineMap<boolean>,
    });
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('悬停左缘弹出侧栏后点击设置按钮：齿轮菜单层叠高于浮出侧栏且不闪收，点「设置」成功打开设置页并收起 peek', async () => {
    await mountApp();
    // 启动蒙层淡出（700 + 280ms）后进入正常交互态
    await act(async () => {
      vi.advanceTimersByTime(1100);
    });

    const hotzone = peekHotzone();
    const panel = peekPanel();
    expect(panel.getAttribute('data-sidebar-peek')).toBe('closed');

    // 1. 鼠标移到左缘热区弹出侧栏
    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('open');
    expect(panel.className).toContain('opacity-100');
    expect(panel.style.marginLeft).toBe('0px');

    // 2. 点击浮出侧栏里的设置齿轮按钮
    const gearBtn = gearButtonIn(panel);
    await act(async () => {
      gearBtn.click();
    });

    const pops = popovers();
    const bds = backdrops();
    expect(pops).toHaveLength(1);
    expect(bds).toHaveLength(1);

    const gearMenu = pops[0]!;
    const gearBackdrop = bds[0]!;
    // 浮出侧栏处于 z-30，GearMenu 与其遮罩必须高于 30 且低于 window root (60)
    expect(Number(gearBackdrop.style.zIndex)).toBeGreaterThan(30);
    expect(Number(gearBackdrop.style.zIndex)).toBeLessThan(Number(gearMenu.style.zIndex));
    expect(Number(gearMenu.style.zIndex)).toBeGreaterThan(30);
    expect(Number(gearMenu.style.zIndex)).toBeLessThan(60);

    // 3. 遮罩挂载或指针移入菜单导致侧栏容器触发 mouseleave，超过 250ms 后侧栏仍须保持展开
    await act(async () => {
      panel.dispatchEvent(pointerEvent('mouseout', 180, 680));
      vi.advanceTimersByTime(400);
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('open');
    expect(popovers()).toHaveLength(1);

    // 4. 悬停二级子菜单「界面语言」：子菜单层级高于主菜单且仍低于 60
    const langBtn = Array.from(gearMenu.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('界面语言'),
    )!;
    expect(langBtn).toBeTruthy();
    await act(async () => {
      hoverPointer(langBtn);
    });
    expect(popovers()).toHaveLength(2);
    const subMenu = popovers()[1]!;
    expect(Number(subMenu.style.zIndex)).toBeGreaterThan(Number(gearMenu.style.zIndex));
    expect(Number(subMenu.style.zIndex)).toBeLessThan(60);

    // 5. 点击「设置」菜单项：打开设置页并立即收起 peek 侧栏
    const openSettingsBtn = Array.from(gearMenu.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '设置',
    )!;
    expect(openSettingsBtn).toBeTruthy();
    await act(async () => {
      openSettingsBtn.click();
    });

    expect(useChatStore.getState().shellView?.kind).toBe('settings');
    expect(panel.getAttribute('data-sidebar-peek')).toBe('closed');
    expect(panel.className).toContain('opacity-0');
    const settingsInput = document.querySelector('input[aria-label="搜索设置项…"]');
    expect(settingsInput).not.toBeNull();
    expect(document.body.textContent).toContain('返回');
  });

  it('点击遮罩在侧栏外关闭齿轮菜单会延迟收起 peek；在侧栏内按 Esc 关闭则保持展开直到移出侧栏', async () => {
    await mountApp();
    await act(async () => {
      vi.advanceTimersByTime(1100);
    });

    const hotzone = peekHotzone();
    const panel = peekPanel();
    hotzone.getBoundingClientRect = () => makeRect({ left: 0, top: 40, width: 8, height: 700 });
    panel.getBoundingClientRect = () => makeRect({ left: 0, top: 40, width: 256, height: 700 });

    // 场景 A：打开菜单 → 点击侧栏外遮罩 (500, 300) → 离场动画 + 250ms 后收起
    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });
    await act(async () => {
      gearButtonIn(panel).click();
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('open');

    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 500, clientY: 300 }));
      backdrops()[0]!.click();
    });
    // 160ms leaving 期间仍保活，200ms 卸载释放锁后开始 250ms 倒计时
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(popovers()).toHaveLength(0);
    expect(panel.getAttribute('data-sidebar-peek')).toBe('open');

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('closed');

    // 场景 B：打开菜单 → 指针仍在侧栏内 (180, 680) → Esc 关闭菜单 → 仍保持展开，移出后才收起
    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });
    await act(async () => {
      gearButtonIn(panel).click();
    });
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 180, clientY: 680 }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(220);
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(popovers()).toHaveLength(0);
    expect(panel.getAttribute('data-sidebar-peek')).toBe('open');

    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 420, clientY: 300 }));
      vi.advanceTimersByTime(300);
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('closed');
  });

  it('浮出侧栏内 EnginePick / DotMenu / FilterMenu / 右键菜单均抬升至 z-30 之上并保活 peek', async () => {
    await mountApp();
    await act(async () => {
      vi.advanceTimersByTime(1100);
    });

    const hotzone = peekHotzone();
    const panel = peekPanel();
    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });

    // FilterMenu（原本 z-50/z-40，移出不收起）
    const filterBtn = Array.from(panel.querySelectorAll('button')).find((b) =>
      b.querySelector('svg.lucide-filter'),
    )!;
    await act(async () => {
      filterBtn.click();
    });
    expect(Number(popovers()[0]!.style.zIndex)).toBeGreaterThan(30);
    expect(Number(backdrops()[0]!.style.zIndex)).toBeGreaterThan(30);
    await act(async () => {
      panel.dispatchEvent(pointerEvent('mouseout', 200, 120));
      vi.advanceTimersByTime(400);
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('open');
    await act(async () => {
      backdrops()[0]!.click();
      vi.advanceTimersByTime(220);
    });

    // EnginePick（原 z-20/z-10，现在须 > 30）
    const plusBtn = Array.from(panel.querySelectorAll('button')).find(
      (b) => b.querySelector('svg.lucide-plus') && !b.textContent?.includes('新对话'),
    )!;
    await act(async () => {
      plusBtn.click();
    });
    expect(Number(popovers()[0]!.style.zIndex)).toBeGreaterThan(30);
    expect(Number(backdrops()[0]!.style.zIndex)).toBeGreaterThan(30);
    await act(async () => {
      backdrops()[0]!.click();
      vi.advanceTimersByTime(220);
    });

    // DotMenu（原 z-20/z-10，现在须 > 30）
    const dotBtn = Array.from(panel.querySelectorAll('button')).find(
      (b) => b.querySelectorAll('circle').length === 3,
    )!;
    await act(async () => {
      dotBtn.click();
    });
    expect(Number(popovers()[0]!.style.zIndex)).toBeGreaterThan(30);
    expect(Number(backdrops()[0]!.style.zIndex)).toBeGreaterThan(30);
    await act(async () => {
      backdrops()[0]!.click();
      vi.advanceTimersByTime(220);
    });

    // SessionRow 右键菜单（原 backdrop z-10 会被侧栏遮住，现在须 > 30）
    const sessionRowCard = Array.from(panel.querySelectorAll<HTMLElement>('[data-session-id]')).find((el) =>
      el.textContent?.includes('普通会话'),
    );
    const rowTarget =
      sessionRowCard ??
      Array.from(panel.querySelectorAll<HTMLElement>('div')).find(
        (el) => el.textContent?.trim() === '普通会话',
      );
    expect(rowTarget).toBeTruthy();
    await act(async () => {
      rowTarget!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 200 }));
    });
    expect(Number(popovers()[0]!.style.zIndex)).toBeGreaterThan(30);
    expect(Number(backdrops()[0]!.style.zIndex)).toBeGreaterThan(30);
  });

  it('浮出侧栏内悬浮用量小窗（探出 256px 侧栏右缘）与可交互工作区 Tip 期间保活 peek', async () => {
    await mountApp();
    await act(async () => {
      vi.advanceTimersByTime(1100);
    });

    const hotzone = peekHotzone();
    const panel = peekPanel();
    hotzone.getBoundingClientRect = () => makeRect({ left: 0, top: 40, width: 8, height: 700 });
    panel.getBoundingClientRect = () => makeRect({ left: 0, top: 40, width: 256, height: 700 });

    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });

    // 用量按钮悬浮小窗（w-[292px] 超出 256px 右缘）
    const usageBtn = Array.from(panel.querySelectorAll('button')).find((b) =>
      b.querySelector('svg.lucide-circle-gauge'),
    )!;
    const usageWrap = usageBtn.parentElement!;
    await act(async () => {
      usageWrap.dispatchEvent(pointerEvent('mouseover', 210, 710));
      vi.advanceTimersByTime(300);
    });
    expect(panel.textContent).toContain('今日用量');

    // 指针移到小窗右半部分 x=275（超出 256px 侧栏）时仍保活
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 275, clientY: 650 }));
      vi.advanceTimersByTime(400);
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('open');

    // 离开小窗回到外部后，小窗退场（200ms hide + 160ms pop-out）并释放 peek 锁 → 250ms 后收起
    await act(async () => {
      usageWrap.dispatchEvent(pointerEvent('mouseout', 500, 500));
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 500, clientY: 500 }));
    });
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    await act(async () => {
      vi.advanceTimersByTime(220);
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('closed');

    // 工作区名可交互 Tip（WorkspaceFoldersTip，delay 500ms）弹出后移入外部也不应提前收起
    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });
    const wsBtn = Array.from(panel.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('多根工作区'),
    )!;
    await act(async () => {
      hoverPointer(wsBtn);
    });
    await act(async () => {
      vi.advanceTimersByTime(550);
    });
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();
    await act(async () => {
      panel.dispatchEvent(pointerEvent('mouseout', 320, 160));
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 320, clientY: 160 }));
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('open');
  });

  it('未折叠的常驻侧栏中 GearMenu 保持原有 z-20 口径、不注入内联 zIndex', async () => {
    useChatStore.setState({ sidebarCollapsed: false });
    const host = await mountApp();
    await act(async () => {
      vi.advanceTimersByTime(1100);
    });

    expect(document.querySelector('[data-sidebar-peek]')).toBeNull();
    await act(async () => {
      gearButtonIn(host).click();
    });
    const pops = popovers();
    expect(pops).toHaveLength(1);
    expect(pops[0]!.className).toContain('z-20');
    expect(pops[0]!.style.zIndex).toBe('');
  });

  it('切对话不立即隐藏 peek，且在窗口失焦/指针离窗/侧栏外点击及关闭态防误触时可靠收起', async () => {
    useChatStore.setState({ activeSessionId: 's-ws', sidebarCollapsed: true });
    await mountApp();
    await act(async () => {
      vi.advanceTimersByTime(1100);
    });

    const hotzone = peekHotzone();
    const panel = peekPanel();
    hotzone.getBoundingClientRect = () => makeRect({ left: 0, top: 40, width: 8, height: 700 });
    panel.getBoundingClientRect = () => makeRect({ left: 0, top: 40, width: 256, height: 700 });

    // 关闭态应带 pointer-events-none，避免滑出动画期误吃悬停重开 peek
    expect(panel.getAttribute('data-sidebar-peek')).toBe('closed');
    expect(panel.className).toContain('pointer-events-none');

    // 1. 悬停左缘打开，点击其他对话 s-proj：保持展开直到离开，且 sidebarCollapsed 维持 true
    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('open');
    expect(panel.className).not.toContain('pointer-events-none');

    const projCard = panel.querySelector<HTMLElement>('[data-session-id="s-proj"] > .cursor-pointer')!;
    expect(projCard).toBeTruthy();
    await act(async () => {
      projCard.click();
      vi.advanceTimersByTime(300);
    });
    expect(useChatStore.getState().activeSessionId).toBe('s-proj');
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);
    expect(panel.getAttribute('data-sidebar-peek')).toBe('open');

    // 场景 A：窗口失焦（如点击内置浏览器 WebContentsView / 切窗）后延迟收起
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
      vi.advanceTimersByTime(300);
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('closed');
    expect(panel.className).toContain('pointer-events-none');

    // 场景 B：再次悬停并点击 s-chat 后指针直接离开视口（documentElement mouseleave）→ 收起
    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });
    const chatCard = panel.querySelector<HTMLElement>('[data-session-id="s-chat"] > .cursor-pointer')!;
    expect(chatCard).toBeTruthy();
    await act(async () => {
      chatCard.click();
      document.documentElement.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
      vi.advanceTimersByTime(300);
    });
    expect(useChatStore.getState().activeSessionId).toBe('s-chat');
    expect(panel.getAttribute('data-sidebar-peek')).toBe('closed');

    // 场景 C：在侧栏外直接 pointerdown（无前置 pointermove）→ 收起
    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 500, clientY: 300 }));
      vi.advanceTimersByTime(300);
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('closed');

    // 场景 D：可交互工作区 Tip 持锁期间窗口失焦 → Tip 退场释放锁后仍能补发收起 peek
    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });
    const wsBtn = Array.from(panel.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('多根工作区'),
    )!;
    await act(async () => {
      hoverPointer(wsBtn);
      vi.advanceTimersByTime(550);
    });
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('closed');

    // 场景 E：菜单持锁期间指针已离窗，随后 Esc 关菜单释放锁 → 也必须收起 peek
    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });
    await act(async () => {
      gearButtonIn(panel).click();
    });
    expect(popovers()).toHaveLength(1);
    await act(async () => {
      document.documentElement.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(220);
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(popovers()).toHaveLength(0);
    expect(panel.getAttribute('data-sidebar-peek')).toBe('closed');

    // 场景 F：Tip 持锁期间鼠标沿标题栏上沿边界 (y === 40) 移入标题栏 .drag 区，锁释放后仍判定已在侧栏外并收起
    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });
    await act(async () => {
      hoverPointer(wsBtn);
      vi.advanceTimersByTime(550);
    });
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();
    const headerEl = document.querySelector('header')!;
    await act(async () => {
      wsBtn.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: headerEl, clientX: 120, clientY: 40 }));
      wsBtn.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: headerEl, clientX: 120, clientY: 40 }));
    });
    await act(async () => {
      vi.advanceTimersByTime(220);
    });
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('closed');
  });

  it('折叠侧栏 peek 内打开 WorkspaceDialog 时，弹窗挂在 window LayerRoot (>= 60*1e5) 且不被 z-30 浮出侧栏压住', async () => {
    useChatStore.setState({ sidebarCollapsed: true });
    await mountApp();
    await act(async () => {
      vi.advanceTimersByTime(1100);
    });

    const hotzone = document.querySelector<HTMLElement>('[data-sidebar-peek-hotzone]')!;
    const panel = document.querySelector<HTMLElement>('[data-sidebar-peek]')!;
    await act(async () => {
      hotzone.dispatchEvent(pointerEvent('mouseover', 4, 300));
    });
    expect(panel.getAttribute('data-sidebar-peek')).toBe('open');

    const wsHeaderRow = Array.from(panel.querySelectorAll('div.group\\/head')).find((row) =>
      row.textContent?.includes('Workspaces'),
    );
    const newWsBtn = wsHeaderRow?.querySelector<HTMLButtonElement>('svg.lucide-plus')?.closest('button');
    expect(newWsBtn).toBeTruthy();
    await act(async () => {
      newWsBtn!.click();
    });

    const windowRoot = document.body.querySelector<HTMLElement>('[data-layer-root="window"]')!;
    expect(windowRoot).not.toBeNull();
    const wsSurface = windowRoot.querySelector<HTMLElement>('[data-layer-source="workspace.dialog"]')!;
    expect(wsSurface).not.toBeNull();
    expect(wsSurface.getAttribute('data-layer-scope')).toBe('window');
    expect(Number(wsSurface.style.zIndex)).toBeGreaterThanOrEqual(40 * 100_000);
    // 弹窗打开期间，peek 浮层仍处于 z-30 (< windowRoot 60)，不得覆盖在弹窗之上
    expect(panel.className).toContain('z-30');
    expect(Number(panel.style.zIndex || 30)).toBeLessThan(60);
    expect(windowRoot.style.zIndex).toBe('60');
  });
});
