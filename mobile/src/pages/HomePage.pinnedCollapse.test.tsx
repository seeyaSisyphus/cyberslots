/**
 * @vitest-environment jsdom
 *
 * HomePage 首页置顶栏目点击展开折叠测试：
 *  - 默认展开：存在置顶会话时渲染 PinnedGroup，初始 open 展开态，旋转 90°；
 *  - 点击头部收起：箭头旋转 0°，折叠容器收起，折叠状态持久化至 localStorage；
 *  - 再次点击展开：箭头恢复 90°，折叠容器展开，localStorage 同步更新；
 *  - localStorage 预设折叠态：加载即为折叠态。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import type * as RpcClientModule from '../rpc/client';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
Object.assign(globalThis, {
  ResizeObserver: ResizeObserverStub,
  IS_REACT_ACT_ENVIRONMENT: true,
});

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof RpcClientModule>();
  const impl = (): Promise<Record<string, never>> => Promise.resolve({});
  class RpcClientMock {
    call = vi.fn(impl);
    onEvent(): () => void {
      return () => undefined;
    }
    onState(): () => void {
      return () => undefined;
    }
    onRefresh(): () => void {
      return () => undefined;
    }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import HomePage from './HomePage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionSummary } from '../rpc/protocol';

function makeSession(id: string, title: string, pinned = false): SessionSummary {
  return {
    id,
    engine: 'kimi',
    title,
    cwd: 'D:\\repo\\alpha',
    status: 'idle',
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned,
    updatedAt: Date.now(),
  } as SessionSummary;
}

describe('HomePage 首页置顶栏目展开折叠', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    root = null;
    vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') return [];
      if (method === 'project.list') return [];
      if (method === 'workspace.list') return [];
      if (method === 'worktree.pendingSummary') return {};
      return {};
    });
    localStorage.clear();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'ready',
      sessions: [
        makeSession('s-pinned-1', '置顶会话一', true),
        makeSession('s-pinned-2', '置顶会话二', true),
        makeSession('s-regular-1', '普通会话一', false),
      ],
      approvals: [],
      notifications: [],
      crons: [],
      races: [],
      toast: null,
      sessionsLoaded: true,
      pendingMergeOnly: false,
      pendingMerge: null,
      refreshAll: vi.fn().mockResolvedValue(true),
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshRaces: vi.fn().mockResolvedValue(undefined),
    });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    host.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  async function flush(): Promise<void> {
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 0);
      await promise;
    });
  }

  async function renderHome(): Promise<Root> {
    root = createRoot(host);
    await act(async () => {
      root!.render(<HomePage />);
    });
    await flush();
    return root;
  }

  it('默认状态下置顶栏目为展开态，包含置顶会话且折叠箭头为 90°', async () => {
    await renderHome();

    // 找到包含「置顶对话」字样的头部按钮
    const pinnedBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('置顶对话'),
    ) as HTMLButtonElement | undefined;
    expect(pinnedBtn).toBeDefined();

    // 头部显示数量徽标为 2
    expect(pinnedBtn!.textContent).toContain('2');

    // 头部下方的箭头指示器为 90deg 旋转（展开）
    const arrowSpan = pinnedBtn!.querySelector('span.transition-transform') as HTMLElement | null;
    expect(arrowSpan).not.toBeNull();
    expect(arrowSpan!.style.transform).toBe('rotate(90deg)');

    // 会话内容可见
    expect(host.textContent).toContain('置顶会话一');
    expect(host.textContent).toContain('置顶会话二');

    // 折叠容器包含 open 类
    const parent = pinnedBtn!.parentElement!;
    const collapsible = parent.querySelector('.collapsible');
    expect(collapsible).not.toBeNull();
    expect(collapsible!.classList.contains('open')).toBe(true);
  });

  it('点击置顶栏目头部可折叠，再次点击可重新展开，且状态写入 localStorage', async () => {
    await renderHome();

    const pinnedBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('置顶对话'),
    ) as HTMLButtonElement;
    expect(pinnedBtn).toBeDefined();

    // 点击折叠
    await act(async () => {
      pinnedBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    // 箭头变成 rotate(0deg)
    const arrowSpan = pinnedBtn.querySelector('span.transition-transform') as HTMLElement;
    expect(arrowSpan.style.transform).toBe('rotate(0deg)');

    // 折叠容器移除 open 类
    const parent = pinnedBtn.parentElement!;
    const collapsible = parent.querySelector('.collapsible')!;
    expect(collapsible.classList.contains('open')).toBe(false);

    // localStorage 写入了折叠状态
    const rawStored = localStorage.getItem('cs.mobile.home.collapsedProjects');
    expect(rawStored).not.toBeNull();
    const parsed: Record<string, unknown> = JSON.parse(rawStored!);
    expect(parsed.__pinned__).toBe(true);

    // 再次点击展开
    await act(async () => {
      pinnedBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(arrowSpan.style.transform).toBe('rotate(90deg)');
    expect(collapsible.classList.contains('open')).toBe(true);

    const reStored: Record<string, unknown> = JSON.parse(localStorage.getItem('cs.mobile.home.collapsedProjects')!);
    expect(reStored.__pinned__).toBe(false);
  });

  it('localStorage 预设折叠状态时，初始渲染即为折叠态', async () => {
    localStorage.setItem('cs.mobile.home.collapsedProjects', JSON.stringify({ __pinned__: true }));

    await renderHome();

    const pinnedBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('置顶对话'),
    ) as HTMLButtonElement;
    expect(pinnedBtn).toBeDefined();

    const arrowSpan = pinnedBtn.querySelector('span.transition-transform') as HTMLElement;
    expect(arrowSpan.style.transform).toBe('rotate(0deg)');

    const parent = pinnedBtn.parentElement!;
    const collapsible = parent.querySelector('.collapsible')!;
    expect(collapsible.classList.contains('open')).toBe(false);
  });
});
