// @vitest-environment jsdom
/**
 * RightDock 按对话隔离宽度回归测试：
 *  1. 在对话 A 拖拽调宽只持久化对话 A，不修改全局 settings.panelDefaultWidth，不影响对话 B；
 *  2. 切换 A → B → A 与模拟重启后均保留各自持久化宽度；
 *  3. 仅点击/微颤（<3px）不写入会话覆盖；settings 缺失时兜底 PANEL_DEF（800）；双击复位后跟随设置更新；
 *  4. 小窗与展开侧栏下拖拽不丢失宽屏设定（顶在可用上限松手保留原宽屏设定，主动拖窄才落盘）；window resize 动态重钳制；
 *  5. pointercancel / lostpointercapture / 悬停失焦 / 右键 / 多指触控 / 删除后松手均不误持久化；
 *  6. dockFocus 放大模式不污染原会话宽度、window resize 保留用户放大拖拽宽、双击复位回放大满宽、窄窗退出重钳制；
 *  7. 网页面板在拖拽期间关闭 width 过渡动画（resizing=true）以 1:1 跟手；
 *  8. 真实 store 集成：deleteSession 清理宽度、forkToEngine / adoptBranchedSession 继承宽度、init 对账孤儿键。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { cleanupSessionRuntime } from '../store/chatStoreRuntime';
import { resetAllRightPanelMemoryForTest } from '../store/rightPanelMemoryStore';
import {
  RIGHT_PANEL_WIDTHS_KEY,
  reloadRightDockSessionWidthsFromStorage,
  useRightDockLayoutStore,
} from '../store/rightDockLayoutStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import RightDock from './RightDock';

const roots: Root[] = [];
let origCyberslots: typeof window.cyberslots;
let origInnerWidth: number;
let metasChangedCb: ((list: SessionMeta[]) => void) | undefined;

function makeSession(id: string, title: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title,
    cwd: `/tmp/${id}`,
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

function makeSettings(panelDefaultWidth = 800): AppSettings {
  return {
    language: 'zh',
    engineOrder: ['codex'],
    workspaces: [],
    browser: { tabLimit: 8 },
    browserUse: { enabled: false },
    computerUse: false,
    panelDefaultWidth,
  } as unknown as AppSettings;
}

async function flushAsyncRender(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function mountDock(sessionId: string, activeTab = 'files'): Promise<{ host: HTMLDivElement; root: Root }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <RightDock
        sessionId={sessionId}
        meta={makeSession(sessionId, sessionId)}
        activeTab={activeTab}
        terms={[]}
        sidechatIds={[]}
        creating={false}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onAddTerminal={vi.fn()}
        onAddSidechat={vi.fn()}
      />,
    );
  });
  await flushAsyncRender();
  return { host, root };
}

function renderedAside(host: HTMLElement): HTMLElement {
  const aside = host.querySelector('aside[style]') as HTMLElement | null;
  expect(aside).toBeTruthy();
  return aside!;
}

function renderedPanelWidth(host: HTMLElement): number {
  return parseInt(renderedAside(host).style.width, 10);
}

function resizerOf(host: HTMLElement): HTMLElement {
  const el = host.querySelector('[data-right-dock-resizer="true"]') as HTMLElement | null;
  expect(el).toBeTruthy();
  return el!;
}

function dispatchPointer(
  target: HTMLElement,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'lostpointercapture',
  clientX: number,
  extra: Partial<PointerEventInit> = {},
): Event {
  const Evt = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
  const evt = new Evt(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    pointerId: 1,
    button: 0,
    ...extra,
  } as PointerEventInit);
  act(() => {
    target.dispatchEvent(evt);
  });
  return evt;
}

async function resizeWindowTo(width: number): Promise<void> {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  await act(async () => {
    window.dispatchEvent(new Event('resize'));
    await Promise.resolve();
  });
}

describe('RightDock：右侧面板宽度按对话隔离与持久化', () => {
  beforeEach(() => {
    origCyberslots = window.cyberslots;
    origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1920 });
    localStorage.removeItem(RIGHT_PANEL_WIDTHS_KEY);
    reloadRightDockSessionWidthsFromStorage();
    useRightDockLayoutStore.setState({ sessionWidths: {} });
    useSidebarLayoutStore.setState({ sidebarWidth: 256 });
    resetAllRightPanelMemoryForTest();

    metasChangedCb = undefined;
    const baseApi: Record<string, unknown> = {
      sessionList: vi.fn(async () => [makeSession('sA', 'A'), makeSession('sB', 'B')]),
      settingsGet: vi.fn(async () => makeSettings(800)),
      outboxLoad: vi.fn(async () => ({})),
      worktreePendingSummary: vi.fn(async () => ({})),
      engineConfigsSnapshot: vi.fn(async () => ({ configs: {} })),
      ompCatalog: vi.fn(async () => []),
      openersDetect: vi.fn(async () => ({})),
      appVersions: vi.fn(async () => ({})),
      cronList: vi.fn(async () => []),
      cronRunsList: vi.fn(async () => []),
      onSessionMetasChanged: vi.fn((cb: (list: SessionMeta[]) => void) => {
        metasChangedCb = cb;
        return () => undefined;
      }),
      sessionCreate: vi.fn(async () => makeSession('sC', 'C')),
      sessionFork: vi.fn(async (id: string) => makeSession(`${id}-cloned`, `${id}-cloned`, { parentId: id })),
      sessionSetArchived: vi.fn(async () => undefined),
      sessionDelete: vi.fn(async () => undefined),
      sessionMessagesGet: vi.fn(async () => []),
      sessionForkEngine: vi.fn(async (id: string, engine: SessionMeta['engine']) =>
        makeSession(`${id}-forked`, `${id}-forked`, { engine, parentId: id }),
      ),
      sessionChangesList: vi.fn(async () => []),
      fsList: vi.fn(async () => []),
      fsGitStatus: vi.fn(async () => ({ modified: [], untracked: [], ignored: [] })),
      webSetBounds: vi.fn(async () => undefined),
      webAnnotationsSnapshot: vi.fn(async () => []),
      webRecordSnapshot: vi.fn(async () => ({ sessionId: 's', tabId: 't', steps: [], active: false, paused: false, startedAt: 0 })),
      webChromeHistory: vi.fn(async () => []),
      webBookmarkList: vi.fn(async () => []),
      webUrlPool: vi.fn(async () => []),
      webDebugWatch: vi.fn(async () => undefined),
      settingsSave: vi.fn(async (patch: Partial<AppSettings>) => makeSettings(patch.panelDefaultWidth ?? 800)),
    };
    window.cyberslots = new Proxy(baseApi as unknown as typeof window.cyberslots, {
      get(target, prop) {
        if (prop in target) return (target as unknown as Record<string, unknown>)[prop as string];
        if (typeof prop === 'string') {
          if (prop.startsWith('on')) return () => () => undefined;
          if (!prop.startsWith('__')) return () => Promise.resolve(undefined);
        }
        return undefined;
      },
    });

    useChatStore.setState({
      settings: makeSettings(800),
      activeSessionId: 'sA',
      rightPanels: {},
      dockFocusBySession: {},
      dockFocusSidebar: null,
      sidebarCollapsed: false,
      workspaceViews: {},
      changesRefreshTick: {},
      ui: {},
      sessions: [makeSession('sA', 'A'), makeSession('sB', 'B')],
    });
  });

  afterEach(async () => {
    await flushAsyncRender();
    while (roots.length) {
      const r = roots.pop()!;
      act(() => r.unmount());
    }
    document.body.innerHTML = '';
    window.cyberslots = origCyberslots;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
    vi.restoreAllMocks();
  });

  it('在对话 A 拖拽调宽只持久保存到 A，不影响全局默认设置与对话 B', async () => {
    const saveSettingsSpy = vi.fn(async () => undefined);
    useChatStore.setState({ saveSettings: saveSettingsSpy as unknown as ReturnType<typeof useChatStore.getState>['saveSettings'] });

    const dockA = await mountDock('sA');
    expect(renderedPanelWidth(dockA.host)).toBe(800);

    const handleA = resizerOf(dockA.host);
    // 左缘把手向左拖 220px：800 + 220 = 1020
    dispatchPointer(handleA, 'pointerdown', 1000);
    dispatchPointer(handleA, 'pointermove', 780);
    expect(renderedPanelWidth(dockA.host)).toBe(1020);
    expect(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY)).toBeNull(); // 拖拽中仅内存

    dispatchPointer(handleA, 'pointerup', 780);
    expect(saveSettingsSpy).not.toHaveBeenCalled();
    expect(useChatStore.getState().settings?.panelDefaultWidth).toBe(800);
    expect(JSON.parse(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY) ?? '{}')).toEqual({ sA: 1020 });

    // 切到对话 B：仍使用全局默认 800
    act(() => dockA.root.unmount());
    const dockB = await mountDock('sB');
    expect(renderedPanelWidth(dockB.host)).toBe(800);

    // 对话 B 调窄 180px：800 - 180 = 620（测试松手时按最后一次 clientX 结算）
    const handleB = resizerOf(dockB.host);
    dispatchPointer(handleB, 'pointerdown', 1000);
    dispatchPointer(handleB, 'pointermove', 1170);
    dispatchPointer(handleB, 'pointerup', 1180);
    expect(renderedPanelWidth(dockB.host)).toBe(620);

    // 模拟重启后从 localStorage 重载，切回 A/B 各自保持原宽度
    act(() => dockB.root.unmount());
    useRightDockLayoutStore.setState({ sessionWidths: {} });
    reloadRightDockSessionWidthsFromStorage();

    const dockA2 = await mountDock('sA');
    expect(renderedPanelWidth(dockA2.host)).toBe(1020);
    const dockB2 = await mountDock('sB');
    expect(renderedPanelWidth(dockB2.host)).toBe(620);
  });

  it('仅点击或微颤(<3px)不写入覆盖；settings 缺失兜底 800；双击复位并跟随设置页更新', async () => {
    await act(async () => {
      useChatStore.setState({ settings: null });
    });
    const dockA = await mountDock('sA');
    expect(renderedPanelWidth(dockA.host)).toBe(800);

    await act(async () => {
      useChatStore.setState({ settings: makeSettings(800) });
    });
    const handleA = resizerOf(dockA.host);

    // 单击与 2px 微颤均不落库
    dispatchPointer(handleA, 'pointerdown', 900);
    dispatchPointer(handleA, 'pointermove', 898);
    dispatchPointer(handleA, 'pointerup', 898);
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({});
    expect(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY)).toBeNull();

    // 拖宽到 980 后双击复位
    dispatchPointer(handleA, 'pointerdown', 900);
    dispatchPointer(handleA, 'pointermove', 720);
    dispatchPointer(handleA, 'pointerup', 720);
    expect(renderedPanelWidth(dockA.host)).toBe(980);

    act(() => {
      handleA.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    });
    expect(renderedPanelWidth(dockA.host)).toBe(800);
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({});
    expect(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY)).toBeNull();

    // 复位后的对话跟随全局设置变化；有自定义覆盖的对话 B 保持自己的宽度
    act(() => {
      useRightDockLayoutStore.getState().setSessionWidth('sB', 650);
    });
    const dockB = await mountDock('sB');
    await act(async () => {
      useChatStore.setState({ settings: makeSettings(720) });
    });
    expect(renderedPanelWidth(dockA.host)).toBe(720);
    expect(renderedPanelWidth(dockB.host)).toBe(650);
  });

  it('小窗下响应 resize 重钳制且顶在窗口上限拖拽松手不丢失原有宽屏设定；主动拖窄才覆盖', async () => {
    useRightDockLayoutStore.getState().setSessionWidth('sA', 1020);
    const dockA = await mountDock('sA');
    expect(renderedPanelWidth(dockA.host)).toBe(1020);

    // 窗口缩小到 1000px → 面板自动重钳制到 324px (1000 - 420 - 256)
    await resizeWindowTo(1000);
    expect(renderedPanelWidth(dockA.host)).toBe(324);

    // 在小窗里向左拖拽试图拉宽（仍被夹在 324px），松手不得把 1020 覆写成 324
    const handleA = resizerOf(dockA.host);
    dispatchPointer(handleA, 'pointerdown', 420);
    dispatchPointer(handleA, 'pointermove', 340);
    dispatchPointer(handleA, 'pointerup', 340);
    expect(useRightDockLayoutStore.getState().sessionWidths.sA).toBe(1020);

    // 恢复宽屏窗口后，原 1020px 宽屏设定完整保留
    await resizeWindowTo(1920);
    expect(renderedPanelWidth(dockA.host)).toBe(1020);

    // 再次缩窗并主动向右拖窄到 260px（低于窗口上限 324），此时才持久化 260
    await resizeWindowTo(1000);
    dispatchPointer(handleA, 'pointerdown', 420);
    dispatchPointer(handleA, 'pointermove', 484);
    dispatchPointer(handleA, 'pointerup', 484);
    expect(useRightDockLayoutStore.getState().sessionWidths.sA).toBe(260);

    // 卸载时清理 window resize 监听（若未清理会在旧组件已卸载后引发异常）
    act(() => dockA.root.unmount());
    await resizeWindowTo(1400);
  });

  it('issue #48：普通模式扣除展开侧栏，侧栏加宽同步收窄且左缘把手可拖窄对话面板', async () => {
    await resizeWindowTo(1056);
    const dockA = await mountDock('sA', 'web');

    expect(renderedPanelWidth(dockA.host)).toBe(380);
    expect(resizerOf(dockA.host).getAttribute('aria-valuenow')).toBe('380');
    expect(resizerOf(dockA.host).getAttribute('aria-valuemax')).toBe('380');

    await act(async () => {
      useSidebarLayoutStore.setState({ sidebarWidth: 356 });
    });
    expect(renderedPanelWidth(dockA.host)).toBe(280);
    expect(resizerOf(dockA.host).getAttribute('aria-valuenow')).toBe('280');
    expect(resizerOf(dockA.host).getAttribute('aria-valuemax')).toBe('280');

    const handleA = resizerOf(dockA.host);
    dispatchPointer(handleA, 'pointerdown', 700);
    dispatchPointer(handleA, 'pointermove', 800);
    dispatchPointer(handleA, 'pointerup', 800);
    expect(renderedPanelWidth(dockA.host)).toBe(200);
    expect(useRightDockLayoutStore.getState().sessionWidths.sA).toBe(200);
  });

  it('pointercancel / lostpointercapture / 失焦悬停 / 右键 / 多指 / 会话已删除均不误持久化', async () => {
    const dockA = await mountDock('sA');
    const handleA = resizerOf(dockA.host);
    // 模拟无 pointer capture 或异常环境的兜底分支
    handleA.setPointerCapture = () => {
      throw new Error('no capture');
    };
    handleA.hasPointerCapture = () => {
      throw new Error('no capture');
    };

    // 1. pointercancel：拖拽期间变宽到 950，cancel 后视觉回弹、绝不落盘
    dispatchPointer(handleA, 'pointerdown', 900);
    dispatchPointer(handleA, 'pointermove', 750);
    expect(renderedPanelWidth(dockA.host)).toBe(950);
    dispatchPointer(handleA, 'pointercancel', 750);
    expect(renderedPanelWidth(dockA.host)).toBe(800);
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({});

    // 2. lostpointercapture：同样回滚不落盘
    dispatchPointer(handleA, 'pointerdown', 900);
    dispatchPointer(handleA, 'pointermove', 740);
    expect(renderedPanelWidth(dockA.host)).toBe(960);
    dispatchPointer(handleA, 'lostpointercapture', 740);
    expect(renderedPanelWidth(dockA.host)).toBe(800);
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({});

    // 3. 失焦后按键已松开（buttons=0）的悬停 pointermove：自动取消残留拖拽
    dispatchPointer(handleA, 'pointerdown', 900, { buttons: 1 });
    dispatchPointer(handleA, 'pointermove', 760, { buttons: 1 });
    expect(renderedPanelWidth(dockA.host)).toBe(940);
    dispatchPointer(handleA, 'pointermove', 700, { buttons: 0 });
    expect(renderedPanelWidth(dockA.host)).toBe(800);
    dispatchPointer(handleA, 'pointerup', 700, { buttons: 0 });
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({});

    // 4. 右键不拦截也不触发拖拽
    const rightDown = dispatchPointer(handleA, 'pointerdown', 900, { button: 2, buttons: 2 });
    expect(rightDown.defaultPrevented).toBe(false);
    dispatchPointer(handleA, 'pointermove', 700, { button: 2, buttons: 2 });
    expect(renderedPanelWidth(dockA.host)).toBe(800);

    // 5. 多指触控：另一 pointerId 不打断或覆盖正在进行的拖拽
    dispatchPointer(handleA, 'pointerdown', 900, { pointerId: 1 });
    dispatchPointer(handleA, 'pointerdown', 500, { pointerId: 2 });
    dispatchPointer(handleA, 'pointermove', 600, { pointerId: 2 });
    expect(renderedPanelWidth(dockA.host)).toBe(800);
    dispatchPointer(handleA, 'pointermove', 720, { pointerId: 1 });
    expect(renderedPanelWidth(dockA.host)).toBe(980);
    dispatchPointer(handleA, 'pointerup', 600, { pointerId: 2 });
    expect(renderedPanelWidth(dockA.host)).toBe(980);
    dispatchPointer(handleA, 'pointerup', 720, { pointerId: 1 });
    expect(useRightDockLayoutStore.getState().sessionWidths.sA).toBe(980);

    // 6. 拖拽期间远端删除当前会话：松手不再复活孤儿键
    act(() => {
      useRightDockLayoutStore.getState().clearSessionWidth('sA');
    });
    dispatchPointer(handleA, 'pointerdown', 900);
    dispatchPointer(handleA, 'pointermove', 750);
    await act(async () => {
      useChatStore.setState({ sessions: [makeSession('sB', 'B')] });
    });
    await flushAsyncRender();
    dispatchPointer(handleA, 'pointerup', 750);
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({});
  });

  it('dockFocus 放大模式：缩窗保拖拽宽、双击回满宽、窄窗退出重钳制、切会话各恢复自身宽度', async () => {
    useRightDockLayoutStore.getState().setSessionWidth('sA', 1020);
    useRightDockLayoutStore.getState().setSessionWidth('sB', 620);

    const dockA = await mountDock('sA', 'web');
    expect(renderedPanelWidth(dockA.host)).toBe(1020);

    // 进入放大模式（收起侧栏 = 1920 - 420 = 1500）
    await act(async () => {
      useChatStore.setState({ dockFocusBySession: { sA: true }, sidebarCollapsed: true });
    });
    expect(renderedPanelWidth(dockA.host)).toBe(1500);

    // 拖拽期间网页面板移除 width 过渡类以 1:1 跟手，松手后恢复过渡类
    const handleA = resizerOf(dockA.host);
    expect(renderedAside(dockA.host).className).toContain('transition-[width]');
    dispatchPointer(handleA, 'pointerdown', 500);
    dispatchPointer(handleA, 'pointermove', 650);
    expect(renderedAside(dockA.host).className).not.toContain('transition-[width]');
    expect(renderedPanelWidth(dockA.host)).toBe(1350);
    dispatchPointer(handleA, 'pointerup', 650);
    expect(renderedAside(dockA.host).className).toContain('transition-[width]');
    expect(useRightDockLayoutStore.getState().sessionWidths.sA).toBe(1020);

    // 放大模式下窗口微缩到 1800（上限 1380 > 1350）：保留用户拖拽出的 1350，而不是重置成 1380
    await resizeWindowTo(1800);
    expect(renderedPanelWidth(dockA.host)).toBe(1350);

    // 放大模式下窗口继续缩到 1600（上限 1180 < 1350）：按新上限钳制到 1180
    await resizeWindowTo(1600);
    expect(renderedPanelWidth(dockA.host)).toBe(1180);

    // 放大模式下双击把手：从被缩到 1180 拖窄到 980 后双击，重置回当前放大上限 1500，不影响 sA 原持久化宽度
    await resizeWindowTo(1920);
    expect(renderedPanelWidth(dockA.host)).toBe(1180);
    dispatchPointer(handleA, 'pointerdown', 500);
    dispatchPointer(handleA, 'pointermove', 700);
    dispatchPointer(handleA, 'pointerup', 700);
    expect(renderedPanelWidth(dockA.host)).toBe(980);
    act(() => {
      handleA.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    });
    expect(renderedPanelWidth(dockA.host)).toBe(1500);
    expect(useRightDockLayoutStore.getState().sessionWidths.sA).toBe(1020);

    // 放大期间窗口缩窄到 1000 后退出放大模式：sA 按当前小窗与 256px 侧栏重钳制到 324；回宽窗后仍是 1020
    await resizeWindowTo(1000);
    await act(async () => {
      useChatStore.setState({ dockFocusBySession: {}, sidebarCollapsed: false });
    });
    expect(renderedPanelWidth(dockA.host)).toBe(324);
    await resizeWindowTo(1920);
    expect(renderedPanelWidth(dockA.host)).toBe(1020);

    // 切到对话 B 在放大模式退出：B 恢复 B 自己的 620
    act(() => dockA.root.unmount());
    await act(async () => {
      useChatStore.setState({ activeSessionId: 'sB', dockFocusBySession: { sB: true }, sidebarCollapsed: true });
    });
    const dockB = await mountDock('sB', 'web');
    expect(renderedPanelWidth(dockB.host)).toBe(1500);
    await act(async () => {
      useChatStore.setState({ dockFocusBySession: {}, sidebarCollapsed: false });
    });
    expect(renderedPanelWidth(dockB.host)).toBe(620);
  });

  it('store 真实链路：deleteSession 清理、forkToEngine/adoptBranchedSession 继承、init 对账孤儿键', async () => {
    useRightDockLayoutStore.getState().setSessionWidth('sA', 1020);
    useRightDockLayoutStore.getState().setSessionWidth('sB', 620);
    useRightDockLayoutStore.getState().setSessionWidth('stale-orphan', 740);

    // 1. init() 启动对账清理不在 sessionList 中的孤儿键
    await useChatStore.getState().init();
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({ sA: 1020, sB: 620 });

    // 2. forkToEngine（新建分支 id）继承源会话宽度且互相独立
    await useChatStore.getState().forkToEngine('sA', 'claude');
    expect(useRightDockLayoutStore.getState().sessionWidths['sA-forked']).toBe(1020);

    // 3. adoptBranchedSession 带 parentId 继承原会话宽度
    useChatStore.getState().adoptBranchedSession(
      makeSession('sB-worktree', 'B worktree', { parentId: 'sB' }),
    );
    expect(useRightDockLayoutStore.getState().sessionWidths['sB-worktree']).toBe(620);

    // 4. onSessionMetasChanged 远端回收同步清理孤儿宽度
    expect(metasChangedCb).toBeDefined();
    metasChangedCb!([
      makeSession('sA', 'A'),
      makeSession('sB', 'B'),
      makeSession('sA-forked', 'A forked', { engine: 'claude', parentId: 'sA' }),
    ]);
    expect(useRightDockLayoutStore.getState().sessionWidths['sB-worktree']).toBeUndefined();

    // 5. deleteSession 真实删除路径清理宽度
    await useChatStore.getState().deleteSession('sA');
    expect(useRightDockLayoutStore.getState().sessionWidths.sA).toBeUndefined();
    expect(useRightDockLayoutStore.getState().sessionWidths['sA-forked']).toBe(1020);

    // 6. cleanupSessionRuntime 直接清理路径
    cleanupSessionRuntime('sB');
    expect(useRightDockLayoutStore.getState().sessionWidths.sB).toBeUndefined();
  });

  it('全 Tab（files / search / sidechat / side:pending / plan / web）在放大/缩小保留 300ms width 过渡且左缘拖拽期关闭', async () => {
    useChatStore.setState({
      sessions: [makeSession('sA', 'A'), makeSession('sA-side', 'Side', { parentId: 'sA' })],
      activeSessionId: 'sA',
      rightPanels: { sA: { open: true, activeTab: 'files' } },
      dockFocusBySession: {},
      dockFocusSidebar: null,
      sidebarCollapsed: false,
    });

    const cases: Array<{
      label: string;
      props: { activeTab: string; pendingSidechat?: boolean; planText?: string; sidechatIds?: string[] };
      targetOf: (host: HTMLElement) => HTMLElement;
    }> = [
      {
        label: 'files',
        props: { activeTab: 'files' },
        targetOf: (h) => h.querySelector('[data-workspace-pane="list"]') as HTMLElement,
      },
      {
        label: 'search',
        props: { activeTab: 'search' },
        targetOf: (h) => h.querySelector('div[style*="width"]:not(.hidden)') as HTMLElement,
      },
      {
        label: 'sidechat',
        props: { activeTab: 'side:sA-side', sidechatIds: ['sA-side'] },
        targetOf: (h) => renderedAside(h),
      },
      {
        label: 'side:pending',
        props: { activeTab: 'side:pending', pendingSidechat: true },
        targetOf: (h) => h.querySelector('.panel-in[style*="width"]') as HTMLElement,
      },
      {
        label: 'plan',
        props: { activeTab: 'plan', planText: '# Plan\n- step 1' },
        targetOf: (h) => renderedAside(h),
      },
      {
        label: 'web',
        props: { activeTab: 'web' },
        targetOf: (h) => renderedAside(h),
      },
    ];

    for (const c of cases) {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push(root);
      await act(async () => {
        root.render(
          <RightDock
            sessionId="sA"
            meta={makeSession('sA', 'A')}
            activeTab={c.props.activeTab}
            terms={[]}
            sidechatIds={c.props.sidechatIds ?? []}
            pendingSidechat={c.props.pendingSidechat}
            planText={c.props.planText}
            creating={false}
            onSelectTab={vi.fn()}
            onCloseTab={vi.fn()}
            onAddTerminal={vi.fn()}
            onAddSidechat={vi.fn()}
          />,
        );
      });
      await flushAsyncRender();

      const target = c.targetOf(host);
      expect(target, c.label).toBeTruthy();
      expect(target.style.width, c.label).toBe('800px');
      expect(target.className, c.label).toContain('transition-[width]');
      expect(target.className, c.label).toContain('duration-300');

      const focusBtn = host.querySelector<HTMLButtonElement>('button[data-action="dock-focus"]')!;
      await act(async () => focusBtn.click());
      await flushAsyncRender();
      expect(parseInt(c.targetOf(host).style.width, 10), c.label).toBe(1500);
      expect(c.targetOf(host).className, c.label).toContain('transition-[width]');

      await act(async () => focusBtn.click());
      await flushAsyncRender();
      expect(c.targetOf(host).style.width, c.label).toBe('800px');
      expect(c.targetOf(host).className, c.label).toContain('transition-[width]');

      const handle = resizerOf(host);
      dispatchPointer(handle, 'pointerdown', 1000);
      dispatchPointer(handle, 'pointermove', 900);
      expect(c.targetOf(host).className, c.label).not.toContain('transition-[width]');
      dispatchPointer(handle, 'pointerup', 900);
      expect(c.targetOf(host).className, c.label).toContain('transition-[width]');

      act(() => root.unmount());
      useRightDockLayoutStore.setState({ sessionWidths: {} });
      useChatStore.setState({ dockFocusBySession: {}, dockFocusSidebar: null, sidebarCollapsed: false });
    }
  });

  it('放大状态严格按会话隔离：切会话/新建会话/切总控台/收起面板/归档删除均不串态并自动同步侧栏', async () => {
    useRightDockLayoutStore.getState().setSessionWidth('sA', 920);
    useRightDockLayoutStore.getState().setSessionWidth('sB', 640);
    useChatStore.setState({
      sessions: [makeSession('sA', 'A'), makeSession('sB', 'B')],
      activeSessionId: 'sA',
      homeView: 'new-session',
      rightPanels: {
        sA: { open: true, activeTab: 'files' },
        sB: { open: true, activeTab: 'files' },
      },
      dockFocusBySession: {},
      dockFocusSidebar: null,
      sidebarCollapsed: false,
    });

    // 1. 放大对话 A：只置 sA=true，侧栏自动收起并记住原折叠态 false
    const dockA = await mountDock('sA', 'web');
    const focusBtnA = dockA.host.querySelector<HTMLButtonElement>('button[data-action="dock-focus"]')!;
    await act(async () => focusBtnA.click());
    expect(useChatStore.getState().dockFocusBySession).toEqual({ sA: true });
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);
    expect(useChatStore.getState().dockFocusSidebar).toBe(false);
    expect(renderedPanelWidth(dockA.host)).toBe(1500);

    // 2. 切到对话 B：B 未放大、保持 B 自己的 640px，且侧栏自动恢复为 false
    act(() => dockA.root.unmount());
    await act(async () => {
      useChatStore.getState().selectSession('sB');
    });
    expect(useChatStore.getState().dockFocusBySession).toEqual({ sA: true });
    expect(useChatStore.getState().sidebarCollapsed).toBe(false);
    expect(useChatStore.getState().dockFocusSidebar).toBeNull();
    const dockB = await mountDock('sB', 'web');
    expect(renderedPanelWidth(dockB.host)).toBe(640);

    // 3. 切回对话 A：A 仍保持放大态，侧栏自动重新收起
    act(() => dockB.root.unmount());
    await act(async () => {
      useChatStore.getState().selectSession('sA');
    });
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);
    expect(useChatStore.getState().dockFocusSidebar).toBe(false);

    // 4. 在放大态对话 A 中「新建对话」并创建新会话 sC：侧栏恢复、新会话不放大，展开面板走默认宽 800px
    await act(async () => {
      useChatStore.getState().openNewSession();
    });
    expect(useChatStore.getState().activeSessionId).toBeNull();
    expect(useChatStore.getState().sidebarCollapsed).toBe(false);
    expect(useChatStore.getState().dockFocusSidebar).toBeNull();

    await act(async () => {
      useChatStore.getState().selectSession('sA');
    });
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);

    await act(async () => {
      await useChatStore.getState().createSession({ engine: 'claude', cwd: '/repo' });
    });
    expect(useChatStore.getState().activeSessionId).toBe('sC');
    expect(useChatStore.getState().dockFocusBySession.sC).toBeUndefined();
    expect(useChatStore.getState().sidebarCollapsed).toBe(false);
    const dockC = await mountDock('sC', 'web');
    expect(renderedPanelWidth(dockC.host)).toBe(800);
    act(() => dockC.root.unmount());

    // 5. 两个放大态会话（sA ↔ sB）之间互切：保留 dockFocusSidebar=false 不被覆写为 true；退出 sB 恢复侧栏但保留 sA 放大态
    await act(async () => {
      useChatStore.getState().selectSession('sA');
      useChatStore.getState().toggleDockFocus('sB');
    });
    expect(useChatStore.getState().dockFocusBySession).toEqual({ sA: true, sB: true });
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);
    expect(useChatStore.getState().dockFocusSidebar).toBe(false);
    await act(async () => {
      useChatStore.getState().selectSession('sB');
    });
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);
    expect(useChatStore.getState().dockFocusSidebar).toBe(false);
    await act(async () => {
      useChatStore.getState().toggleDockFocus('sB');
    });
    expect(useChatStore.getState().dockFocusBySession).toEqual({ sA: true });
    expect(useChatStore.getState().sidebarCollapsed).toBe(false);
    expect(useChatStore.getState().dockFocusSidebar).toBeNull();

    // 6. 放大态会话收起右侧面板（open: false）时释放侧栏；重新展开（open: true）自动重新接管
    await act(async () => {
      useChatStore.getState().selectSession('sA');
    });
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);
    await act(async () => {
      useChatStore.getState().setRightPanel('sA', { open: false });
    });
    expect(useChatStore.getState().sidebarCollapsed).toBe(false);
    expect(useChatStore.getState().dockFocusBySession.sA).toBe(true);
    await act(async () => {
      useChatStore.getState().setRightPanel('sA', { open: true });
    });
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);

    // 7. 切总控台 / 归档 / 删除激活中的放大态会话：均释放侧栏，删除同步清理键
    await act(async () => {
      useChatStore.getState().openDashboard();
    });
    expect(useChatStore.getState().sidebarCollapsed).toBe(false);
    expect(useChatStore.getState().dockFocusSidebar).toBeNull();

    await act(async () => {
      useChatStore.getState().selectSession('sA');
    });
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);
    await act(async () => {
      await useChatStore.getState().archiveSession('sA', true);
    });
    expect(useChatStore.getState().activeSessionId).toBeNull();
    expect(useChatStore.getState().sidebarCollapsed).toBe(false);

    // 8. 派生隔离：forkToEngine 承接原会话放大态，forkSession / adoptBranchedSession 不串放大态
    await act(async () => {
      useChatStore.getState().selectSession('sA');
    });
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);
    await act(async () => {
      await useChatStore.getState().forkSession('sA');
    });
    expect(useChatStore.getState().activeSessionId).toBe('sA-cloned');
    expect(useChatStore.getState().dockFocusBySession['sA-cloned']).toBeUndefined();
    expect(useChatStore.getState().sidebarCollapsed).toBe(false);

    await act(async () => {
      useChatStore.getState().selectSession('sA');
      useChatStore.getState().adoptBranchedSession(makeSession('sA-wt', 'A wt', { parentId: 'sA' }));
    });
    expect(useChatStore.getState().activeSessionId).toBe('sA-wt');
    expect(useChatStore.getState().dockFocusBySession['sA-wt']).toBeUndefined();
    expect(useChatStore.getState().sidebarCollapsed).toBe(false);

    await act(async () => {
      useChatStore.getState().selectSession('sA');
      await useChatStore.getState().forkToEngine('sA', 'codex');
    });
    expect(useChatStore.getState().activeSessionId).toBe('sA-forked');
    expect(useChatStore.getState().dockFocusBySession['sA-forked']).toBe(true);
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);

    // 9. 删除当前放大态会话 sA-forked：键被移除且侧栏恢复
    await act(async () => {
      await useChatStore.getState().deleteSession('sA-forked');
    });
    expect(useChatStore.getState().dockFocusBySession['sA-forked']).toBeUndefined();
    expect(useChatStore.getState().sidebarCollapsed).toBe(false);
    expect(useChatStore.getState().dockFocusSidebar).toBeNull();
  });
});
