/**
 * @vitest-environment jsdom
 *
 * HomePage 新建对话「隔离 worktree」创建条测试：
 *  - 选定项目目标 → worktree.inspect 预查 → 创建条出现（开关 + 开始）；
 *  - 开关状态随目标切换重置（不记忆）；
 *  - available=false 开关置灰并点名非 git 目录；
 *  - 开始 → session.create 携带 worktree:true；
 *  - WORKTREE_ 前缀失败 → 既有 Toast 通道透出本地化文案；
 *  - 会话卡 worktreeBranch 徽标。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import type * as RpcClientModule from '../rpc/client';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof RpcClientModule>();
  const impl = (): Promise<Record<string, never>> => Promise.resolve({});
  class RpcClientMock {
    call = vi.fn(impl);
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import HomePage from './HomePage';
import { useRemoteStore, client } from '../store/remoteStore';
import { RpcError } from '../rpc/client';
import { useI18nStore } from '../i18n';
import type { SessionSummary } from '../rpc/protocol';

const PROJECT = { cwd: 'D:\\repo\\alpha', name: 'alpha' };

function makeSession(id: string): SessionSummary {
  return {
    id,
    engine: 'kimi',
    title: '新会话',
    cwd: PROJECT.cwd,
    status: 'idle',
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now(),
  } as SessionSummary;
}

describe('HomePage 隔离 worktree 创建条', () => {
  let host: HTMLDivElement;
  let createParams: Record<string, unknown> | null;
  let inspectResult: { available: boolean; nonGitFolders: string[] };
  let createError: Error | null;

  beforeEach(() => {
    createParams = null;
    createError = null;
    inspectResult = { available: true, nonGitFolders: [] };
    vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown): Promise<unknown> => {
      if (method === 'engine.listAvailable') return [{ id: 'kimi', label: 'Kimi', available: true }];
      if (method === 'project.list') return [PROJECT];
      if (method === 'workspace.list') return [];
      if (method === 'worktree.inspect') return inspectResult;
      if (method === 'session.create') {
        createParams = (params ?? {}) as Record<string, unknown>;
        if (createError) throw createError;
        return { sessionId: 'sess-wt-1', session: makeSession('sess-wt-1') };
      }
      return {};
    });
    localStorage.clear();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'ready',
      sessions: [],
      approvals: [],
      notifications: [],
      crons: [],
      races: [],
      toast: null,
      sessionsLoaded: true,
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshRaces: vi.fn().mockResolvedValue(undefined),
    });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  /** 渲染首页 → 点 FAB 打开新建抽屉。 */
  async function openCreateSheet(): Promise<ReturnType<typeof createRoot>> {
    const root = createRoot(host);
    await act(async () => {
      root.render(<HomePage />);
    });
    const fab = host.querySelector('button[aria-label="新建对话"]') as HTMLButtonElement | null;
    expect(fab).not.toBeNull();
    await act(async () => {
      fab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    return root;
  }

  async function click(el: Element | null): Promise<void> {
    expect(el).not.toBeNull();
    await act(async () => {
      el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  function projectButton(): HTMLButtonElement | null {
    return [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === PROJECT.name) ?? null;
  }

  function toggleRow(): HTMLButtonElement | null {
    return [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('隔离 worktree')) ?? null;
  }

  it('选定项目目标后出现创建条并发起 worktree.inspect 预查；开关随目标切换重置', async () => {
    const root = await openCreateSheet();

    await click(projectButton());
    expect(host.textContent).toContain('在 alpha 中创建');
    expect(client.call).toHaveBeenCalledWith('worktree.inspect', { cwd: PROJECT.cwd, workspaceId: undefined });

    // inspect 返回可用 → 开关可点开
    const toggle = toggleRow();
    expect(toggle).not.toBeNull();
    expect(toggle!.disabled).toBe(false);
    await click(toggle);
    expect(toggleRow()!.getAttribute('aria-pressed')).toBe('true');

    // 取消选定再重选 → 开关重置为关（不记忆）
    await click(projectButton());
    expect(host.textContent).not.toContain('在 alpha 中创建');
    await click(projectButton());
    expect(toggleRow()!.getAttribute('aria-pressed')).toBe('false');

    await act(async () => root.unmount());
  });

  it('开启隔离后点开始：session.create 携带 worktree:true 并插入会话投影', async () => {
    const root = await openCreateSheet();
    await click(projectButton());
    await click(toggleRow());
    const startBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '开始') ?? null;
    await click(startBtn);

    expect(createParams).toEqual({ engineId: 'kimi', cwd: PROJECT.cwd, workspaceId: undefined, worktree: true });
    expect(useRemoteStore.getState().sessions.some((s) => s.id === 'sess-wt-1')).toBe(true);

    await act(async () => root.unmount());
  });

  it('未开隔离直接开始：不带 worktree 参数', async () => {
    const root = await openCreateSheet();
    await click(projectButton());
    const startBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '开始') ?? null;
    await click(startBtn);

    expect(createParams).toEqual({ engineId: 'kimi', cwd: PROJECT.cwd, workspaceId: undefined, worktree: false });

    await act(async () => root.unmount());
  });

  it('目录非 git（available=false）：开关置灰并点名目录；无法开启隔离', async () => {
    inspectResult = { available: false, nonGitFolders: [PROJECT.cwd] };
    const root = await openCreateSheet();
    await click(projectButton());

    const toggle = toggleRow();
    expect(toggle).not.toBeNull();
    expect(toggle!.disabled).toBe(true);
    expect(host.textContent).toContain('alpha 不是 git 仓库，无法开启隔离');

    await act(async () => root.unmount());
  });

  it('工作区部分目录无 git（available=true + nonGitFolders 非空）：给直通源目录说明', async () => {
    inspectResult = { available: true, nonGitFolders: ['D:\\repo\\beta'] };
    const root = await openCreateSheet();
    await click(projectButton());

    expect(toggleRow()!.disabled).toBe(false);
    expect(host.textContent).toContain('部分目录无 git 将直写源目录：beta');

    await act(async () => root.unmount());
  });

  it('创建失败带 WORKTREE_ 前缀：经既有 Toast 透出本地化文案', async () => {
    createError = new RpcError(-32603, 'WORKTREE_NOT_GIT: D:\\repo\\alpha');
    const root = await openCreateSheet();
    await click(projectButton());
    await click(toggleRow());
    const startBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '开始') ?? null;
    await click(startBtn);

    expect(useRemoteStore.getState().toast?.message).toBe('隔离工作区创建失败，请改用普通模式重试');

    await act(async () => root.unmount());
  });
  it('开始创建在途（creating）期间：开始按钮渲染 BrandSpinner 三星芒 loading 动效，保持实色背景与稳定尺寸', async () => {
    const { promise: pendingPromise, resolve: resolveCreate } = Promise.withResolvers<unknown>();
    vi.spyOn(client, 'call').mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.create') return pendingPromise as Promise<never>;
      if (method === 'worktree.inspect') return Promise.resolve(inspectResult);
      return Promise.resolve({});
    });

    const root = await openCreateSheet();
    await click(projectButton());
    const startBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '开始') as HTMLButtonElement | null;
    expect(startBtn).not.toBeNull();
    expect(startBtn?.className).toContain('min-w-[54px]');

    // 点击开始，进入 creating 状态
    await click(startBtn);

    // 此时按钮内应展示 BrandSpinner（带 loading 语义与 24x24 viewBox）
    const spinner = host.querySelector('button svg[aria-label="loading"]');
    expect(spinner).not.toBeNull();
    expect(spinner?.getAttribute('viewBox')).toBe('0 0 24 24');

    // 按钮处于禁用状态，但透明度不被淡化为 0.5
    const creatingBtn = spinner?.closest('button') as HTMLButtonElement | null;
    expect(creatingBtn?.disabled).toBe(true);
    expect(creatingBtn?.style.opacity).toBe('1');

    // 完成创建
    await act(async () => {
      resolveCreate?.({ sessionId: 'sess-wt-1', session: makeSession('sess-wt-1') });
    });
    await act(async () => root.unmount());
  });

  it('点击 Chat 卡片直接创建在途（creating）期间：Chat 卡渲染 BrandSpinner 动效且文字变为「正在创建…」', async () => {
    const { promise: pendingPromise, resolve: resolveCreate } = Promise.withResolvers<unknown>();
    vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.create') return pendingPromise as Promise<never>;
      return Promise.resolve({});
    });

    const root = await openCreateSheet();
    const chatBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Chat')) as HTMLButtonElement | null;
    expect(chatBtn).not.toBeNull();

    // 点击 Chat 开始创建
    await click(chatBtn);

    // 此时 Chat 按钮内部应展示 BrandSpinner，且提示文字变为「正在创建…」
    const spinner = chatBtn?.querySelector('svg[aria-label="loading"]');
    expect(spinner).not.toBeNull();
    expect(chatBtn?.textContent).toContain('正在创建…');

    await act(async () => {
      resolveCreate?.({ sessionId: 'sess-chat-1', session: makeSession('sess-chat-1') });
    });
    await act(async () => root.unmount());
  });

  it('会话卡：worktreeBranch 存在时显示 GitBranch 徽标（只读）', async () => {
    const wtSession = { ...makeSession('sess-wt-2'), title: '隔离会话', worktreeBranch: 'cs/0906-ab12' };
    useRemoteStore.setState({ sessions: [wtSession] });
    const root = createRoot(host);
    await act(async () => {
      root.render(<HomePage />);
    });

    const badge = host.querySelector('[role="img"][aria-label^="隔离 worktree"]');
    expect(badge).not.toBeNull();
    expect(badge!.getAttribute('aria-label')).toContain('cs/0906-ab12'); // 分支名进 aria-label（默认不外显）

    await act(async () => root.unmount());
  });

  it('会话卡与分组：worktree 会话显示源项目名（worktreeSource），不显示检出目录名', async () => {
    const wtSession = {
      ...makeSession('sess-wt-3'),
      title: '隔离会话',
      cwd: 'C:\\Users\\x\\AppData\\Roaming\\CyberSlots\\worktrees\\e4d32c21\\cs-0906-abcc',
      worktreeBranch: 'cs/0906-abcc',
      worktreeSource: PROJECT.cwd,
    };
    useRemoteStore.setState({ sessions: [wtSession] });
    const root = createRoot(host);
    await act(async () => {
      root.render(<HomePage />);
    });

    expect(host.textContent).toContain('alpha'); // 源项目名（分组标签 + 卡内元信息行）
    expect(host.textContent).not.toContain('cs-0906-abcc'); // 检出目录名不外显

    await act(async () => root.unmount());
  });
});
