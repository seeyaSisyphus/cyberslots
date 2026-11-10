// @vitest-environment jsdom
/**
 * 总控台 → 侧栏定位回归（2026-11-10 用户实测）。
 *
 * 旧实现 `el.scrollIntoView({ block: 'nearest' })`：
 *   · 目标在视口下方 → 只把底边对齐视口底边（贴底、无上下文）；
 *   · 目标在折叠分组里 → 去滚 `.group-collapse-inner`（overflow:hidden 也是
 *     可编程滚动容器），侧栏列表本身不滚，展开后目标仍在视口外。
 *
 * 新实现只滚侧栏列表自身：目标行居中，已舒适则不动，滚动后短窗校正布局漂移。
 * jsdom 无布局引擎，这里按 `data-session-id` 注入确定性的矩形与滚动几何。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import Sidebar from './Sidebar';
import { DEFAULT_FILTER, useChatStore } from '../store/chatStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';

const ROW_H = 32;
const NAV_H = 400;
const CONTENT_TOP = 100;
const CONTENT_BOTTOM = 100;

const baseSession = (overrides: Partial<SessionMeta>): SessionMeta => ({
  id: 's-1',
  engine: 'kimi',
  title: '会话标题',
  createdAt: 300,
  updatedAt: 300,
  status: 'idle',
  cwd: '',
  chatMode: 'chat',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  archived: false,
  ...overrides,
});

const workspace: WorkspaceInfo = {
  id: 'ws-1',
  name: 'workspace',
  folders: ['/repo/alpha'],
  createdAt: 100,
};

const SESSION_COUNT = 20;
const sessions: SessionMeta[] = Array.from({ length: SESSION_COUNT }, (_, i) =>
  baseSession({
    id: `s-${i}`,
    title: `会话 ${i}`,
    workspaceId: 'ws-1',
    chatMode: 'work',
    createdAt: 1000 - i,
    updatedAt: 1000 - i,
  }),
);

const rect = (top: number, height: number): DOMRect =>
  ({
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 240,
    width: 240,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

interface Geometry {
  nav: HTMLElement;
  scrollTo: ReturnType<typeof vi.fn>;
  rowTops: Map<string, number>;
  rowTop: (id: string) => number;
}

/** 给列表与行注入确定性几何：行顶 = CONTENT_TOP + index*ROW_H（内容坐标）。 */
function installGeometry(nav: HTMLElement): Geometry {
  const rows = Array.from(nav.querySelectorAll<HTMLElement>('[data-session-id]'));
  const rowTops = new Map(rows.map((row, i) => [row.dataset.sessionId!, CONTENT_TOP + i * ROW_H]));
  Object.defineProperty(nav, 'clientHeight', { configurable: true, get: () => NAV_H });
  Object.defineProperty(nav, 'scrollHeight', {
    configurable: true,
    get: () => CONTENT_TOP + rows.length * ROW_H + CONTENT_BOTTOM,
  });
  nav.getBoundingClientRect = () => rect(0, NAV_H);
  for (const row of rows) {
    row.getBoundingClientRect = () => {
      const top = (rowTops.get(row.dataset.sessionId!) ?? 0) - nav.scrollTop;
      return rect(top, ROW_H);
    };
  }
  const scrollTo = vi.fn((arg?: ScrollToOptions | number, y?: number) => {
    const top = typeof arg === 'number' ? (y ?? 0) : (arg?.top ?? 0);
    nav.scrollTop = top;
  });
  nav.scrollTo = scrollTo as unknown as typeof nav.scrollTo;
  return {
    nav,
    scrollTo,
    rowTops,
    rowTop: (id) => (rowTops.get(id) ?? 0) - nav.scrollTop,
  };
}

describe('总控台打开对话 → 侧栏定位', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({
      pinnedCollapsed: false,
      chatsCollapsed: false,
      collapsedBranches: new Set(),
      groupVisibleLimits: {},
    });
    useChatStore.setState({
      sessions,
      activeSessionId: null,
      archivedOpen: false,
      filter: DEFAULT_FILTER,
      collapsedWorkspaces: {},
      collapsedProjects: {},
      wsCollapsed: false,
      projCollapsed: false,
      sidebarSearchOpen: false,
      sidebarReveal: null,
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces: [workspace],
      },
    });
    return () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      container.remove();
      document.body.innerHTML = '';
      vi.useRealTimers();
      vi.restoreAllMocks();
    };
  });

  const mount = async (): Promise<void> => {
    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });
  };

  const reveal = async (id: string): Promise<void> => {
    await act(async () => {
      useChatStore.getState().requestSidebarReveal(id);
    });
  };

  const advance = (ms: number): void => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };

  it('目标在视口下方：居中滚动侧栏列表，而不是贴到底边', async () => {
    await mount();
    vi.useFakeTimers();
    await reveal('s-15');
    const nav = container.querySelector('nav') as HTMLElement;
    const geo = installGeometry(nav);
    nav.scrollTop = 0;

    advance(200);

    // 分页切片放大到「目标 + 4 行上下文」：7 → 20（否则目标成为最后一行，只能贴底）。
    expect(useSidebarLayoutStore.getState().groupVisibleLimits['ws:ws-1']).toBe(20);
    // s-15 内容顶 = 100 + 15*32 = 580；居中 = 580 - (400-32)/2 = 396。
    expect(geo.scrollTo).toHaveBeenCalledTimes(1);
    expect(geo.scrollTo).toHaveBeenCalledWith({ top: 396, behavior: 'smooth' });
    expect(nav.scrollTop).toBe(396);
    expect(geo.rowTop('s-15')).toBe(184);
  });

  it('目标已在舒适区：不滚动，不打断用户当前视口', async () => {
    await mount();
    vi.useFakeTimers();
    await reveal('s-15');
    const nav = container.querySelector('nav') as HTMLElement;
    const geo = installGeometry(nav);
    // 580 - 300 = 280，行在 280..312，上下都有充足留白。
    nav.scrollTop = 300;

    advance(200);

    expect(geo.scrollTo).not.toHaveBeenCalled();
  });

  it('目标在折叠工作区分组内：仍滚侧栏列表自身（不被隐藏滚动容器吞掉）', async () => {
    useChatStore.setState({ collapsedWorkspaces: { 'ws-1': true } });
    await mount();
    vi.useFakeTimers();
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
    await reveal('s-15');
    const nav = container.querySelector('nav') as HTMLElement;
    const geo = installGeometry(nav);
    nav.scrollTop = 0;

    advance(200);

    expect(geo.scrollTo).toHaveBeenCalledWith({ top: 396, behavior: 'smooth' });
    // 关键回归：绝不再用 scrollIntoView（它会去滚折叠组的 overflow:hidden 内层）。
    expect(scrollIntoView).not.toHaveBeenCalled();
    // 分组被定位请求展开（旧实现也会展开，但列表不动）。
    expect(useChatStore.getState().collapsedWorkspaces['ws-1']).toBeFalsy();
  });

  it('滚动后布局漂移（重排/展开把目标顶走）：校正窗口内补滚一次', async () => {
    await mount();
    vi.useFakeTimers();
    await reveal('s-15');
    const nav = container.querySelector('nav') as HTMLElement;
    const geo = installGeometry(nav);
    nav.scrollTop = 0;

    advance(200);
    expect(geo.scrollTo).toHaveBeenCalledTimes(1);

    // 模拟排序把 s-15 顶到列表最前：内容坐标 100，而当前 scrollTop 仍是 396。
    geo.rowTops.set('s-15', CONTENT_TOP);
    advance(700); // 越过 smooth 落定 420ms + 一次校正采样

    expect(geo.scrollTo).toHaveBeenCalledTimes(2);
    expect(geo.scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'auto' });
    expect(nav.scrollTop).toBe(0);
  });

  it('用户主动滚轮后立即放弃校正，不抢滚动位置', async () => {
    await mount();
    vi.useFakeTimers();
    await reveal('s-15');
    const nav = container.querySelector('nav') as HTMLElement;
    const geo = installGeometry(nav);
    nav.scrollTop = 0;

    advance(200);
    expect(geo.scrollTo).toHaveBeenCalledTimes(1);

    act(() => {
      nav.dispatchEvent(new Event('wheel', { bubbles: true }));
    });
    geo.rowTops.set('s-15', CONTENT_TOP);
    advance(1200);

    expect(geo.scrollTo).toHaveBeenCalledTimes(1);
  });
});
