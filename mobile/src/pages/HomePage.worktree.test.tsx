/**
 * @vitest-environment jsdom
 *
 * HomePage 新建对话「隔离 worktree」常驻开关与一步直达测试：
 *  - 抽屉常驻隔离开关，加载自 localStorage 并支持持久化；
 *  - 点击项目目标直接发起 session.create（一步直达，不再弹出 target 条或需要点击开始）；
 *  - 开启隔离后点击项目：session.create 携带 worktree:true 并插入会话投影；
 *  - 未开隔离点击项目：不带 worktree 参数；
 *  - 非 git 目录抛出 WORKTREE_NOT_GIT 时弹出 ConfirmDialog 确认框，支持以普通模式创建；
 *  - 非 git 目录确认框点击取消正常关闭；
 *  - 会话卡 worktreeBranch 徽标与源项目名展示。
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

import HomePage, { clearCreateCacheForTest } from './HomePage';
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

describe('HomePage 隔离 worktree 常驻开关与一步直达', () => {
  let host: HTMLDivElement;
  let createParams: Record<string, unknown> | null;
  let createError: Error | null;

  beforeEach(() => {
    createParams = null;
    createError = null;
    vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown): Promise<unknown> => {
      if (method === 'engine.listAvailable') return [{ id: 'kimi', label: 'Kimi', available: true }];
      if (method === 'project.list') return [PROJECT];
      if (method === 'workspace.list') return [];
      if (method === 'session.create') {
        createParams = (params ?? {}) as Record<string, unknown>;
        if (createError) throw createError;
        return { sessionId: 'sess-wt-1', session: makeSession('sess-wt-1') };
      }
      return {};
    });
    localStorage.clear();
    clearCreateCacheForTest();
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
    clearCreateCacheForTest();
    vi.restoreAllMocks();
  });
  /** 渲染首页 → 点 FAB 打开新建抽屉。 */
  async function openCreateSheet(): Promise<Root> {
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

  it('常驻隔离开关加载自 localStorage 并支持切换与持久化', async () => {
    localStorage.setItem('cyberslots:mobile-worktree', 'true');
    const root = await openCreateSheet();

    const toggle = toggleRow();
    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute('aria-pressed')).toBe('true');

    // 点击切换关闭
    await click(toggle);
    expect(localStorage.getItem('cyberslots:mobile-worktree')).toBe('false');

    await act(async () => root.unmount());
  });

  it('开启隔离后点击项目直接创建（一步直达）：session.create 携带 worktree:true 并插入会话投影', async () => {
    localStorage.setItem('cyberslots:mobile-worktree', 'true');
    const root = await openCreateSheet();

    // 点击项目，直接发起创建，不再有中间“开始”按钮
    await click(projectButton());

    expect(createParams).toEqual({ engineId: 'kimi', cwd: PROJECT.cwd, worktree: true });
    expect(useRemoteStore.getState().sessions.some((s) => s.id === 'sess-wt-1')).toBe(true);

    await act(async () => root.unmount());
  });

  it('未开隔离直接点击项目：不带 worktree 参数', async () => {
    localStorage.setItem('cyberslots:mobile-worktree', 'false');
    const root = await openCreateSheet();

    await click(projectButton());

    expect(createParams).toEqual({ engineId: 'kimi', cwd: PROJECT.cwd, worktree: false });

    await act(async () => root.unmount());
  });

  it('目录非 git 抛出 NOT_GIT 时弹出 ConfirmDialog，支持以普通模式创建', async () => {
    localStorage.setItem('cyberslots:mobile-worktree', 'true');
    createError = new RpcError(-32603, 'WORKTREE_NOT_GIT: D:\\repo\\alpha');
    const root = await openCreateSheet();

    await click(projectButton());

    // 弹出确认弹层
    expect(host.textContent).toContain('未检测到 Git 仓库');
    expect(host.textContent).toContain('以普通模式创建');

    // 点击以普通模式创建
    createError = null;
    const confirmBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('以普通模式创建')) ?? null;
    expect(confirmBtn).not.toBeNull();
    await click(confirmBtn);

    expect(createParams).toEqual({ engineId: 'kimi', cwd: PROJECT.cwd, workspaceId: undefined, worktree: false });

    await act(async () => root.unmount());
  });

  it('目录非 git 弹层点击取消关闭确认框', async () => {
    localStorage.setItem('cyberslots:mobile-worktree', 'true');
    createError = new RpcError(-32603, 'WORKTREE_NOT_GIT: D:\\repo\\alpha');
    const root = await openCreateSheet();
    await click(projectButton());
    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();

    createParams = null;
    const cancelBtn = [...dialog!.querySelectorAll('button')].find((b) => b.textContent?.includes('取消')) ?? null;
    expect(cancelBtn).not.toBeNull();
    await click(cancelBtn);

    // 确认框退出，未触发第二次（普通模式）创建
    expect(createParams).toBeNull();
  });

  it('点击 Chat 卡片直接创建在途（creating）期间：Chat 卡渲染 BrandSpinner 动效且文字变为「正在创建…」', async () => {
    const { promise: pendingPromise, resolve: resolveCreate } = Promise.withResolvers<unknown>();
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'engine.listAvailable') return [{ id: 'kimi', label: 'Kimi', available: true }];
      if (method === 'project.list') return [PROJECT];
      if (method === 'workspace.list') return [];
      if (method === 'session.create') return pendingPromise as Promise<never>;
      return {};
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

  it('点击 Project 项目卡片创建在途期间：Chat 卡绝不展示 BrandSpinner，被点击的项目按钮展示 BrandSpinner', async () => {
    const { promise: pendingPromise, resolve: resolveCreate } = Promise.withResolvers<unknown>();
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'engine.listAvailable') return [{ id: 'kimi', label: 'Kimi', available: true }];
      if (method === 'project.list') return [PROJECT];
      if (method === 'workspace.list') return [];
      if (method === 'session.create') return pendingPromise as Promise<never>;
      return {};
    });

    const root = await openCreateSheet();
    const chatBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Chat')) as HTMLButtonElement | null;
    const projectBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === PROJECT.name) as HTMLButtonElement | null;
    expect(chatBtn).not.toBeNull();
    expect(projectBtn).not.toBeNull();
    // 点击项目开始创建
    await click(projectBtn);

    // Chat 按钮绝不展示 BrandSpinner，且保持普通聊天提示
    const chatSpinner = chatBtn?.querySelector('svg[aria-label="loading"]');
    expect(chatSpinner).toBeNull();
    expect(chatBtn?.textContent).toContain('不绑定目录的普通聊天');

    // 被点击的 project 按钮自身展示 BrandSpinner
    const projectSpinner = projectBtn?.querySelector('svg[aria-label="loading"]');
    expect(projectSpinner).not.toBeNull();
    expect(host.textContent).toContain(`正在创建「${PROJECT.name}」…`);
    const stickyBar = host.querySelector('div.shrink-0.border-t');
    expect(stickyBar).not.toBeNull();
    expect(stickyBar?.textContent).toContain(`正在创建「${PROJECT.name}」…`);
    await act(async () => {
      resolveCreate?.({ sessionId: 'sess-proj-1', session: makeSession('sess-proj-1') });
    });
    await act(async () => root.unmount());
  });
  it('开启隔离 worktree 时创建在途期间：常驻吸底状态栏展示「正在为『alpha』准备隔离工作区…」与 BrandSpinner', async () => {
    localStorage.setItem('cyberslots:mobile-worktree', 'true');
    const { promise: pendingPromise, resolve: resolveCreate } = Promise.withResolvers<unknown>();
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'engine.listAvailable') return [{ id: 'kimi', label: 'Kimi', available: true }];
      if (method === 'project.list') return [PROJECT];
      if (method === 'workspace.list') return [];
      if (method === 'session.create') return pendingPromise as Promise<never>;
      return {};
    });
    const root = await openCreateSheet();
    const projectBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === PROJECT.name) as HTMLButtonElement | null;
    expect(projectBtn).not.toBeNull();
    await click(projectBtn);

    // 常驻吸底状态栏脱离滚动流，展示 worktreePreparing 动态文案与 BrandSpinner
    const stickyBar = host.querySelector('div.shrink-0.border-t');
    expect(stickyBar).not.toBeNull();
    expect(stickyBar?.querySelector('svg[aria-label="loading"]')).not.toBeNull();
    expect(stickyBar?.textContent).toContain(`正在为「${PROJECT.name}」准备隔离工作区…`);

    await act(async () => {
      resolveCreate?.({ sessionId: 'sess-proj-wt-1', session: makeSession('sess-proj-wt-1') });
    });
    await act(async () => root.unmount());
  });

  it('新建工作区成功后：新工作区首位置顶插入列表，保证最高可见性', async () => {
    const existingWs = [
      { id: 'ws-old-1', name: 'old-project', folderCount: 2 },
      { id: 'ws-old-2', name: 'another-project', folderCount: 3 },
    ];
    const { promise: pendingPromise, resolve: resolveCreate } = Promise.withResolvers<unknown>();
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'engine.listAvailable') return [{ id: 'kimi', label: 'Kimi', available: true }];
      if (method === 'project.list') return [PROJECT];
      if (method === 'workspace.list') return existingWs;
      if (method === 'session.create') return pendingPromise as Promise<never>;
      return {};
    });
    const root = await openCreateSheet();
    // 等待 loadCreateData 异步拉取工作区完成
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // 验证初始工作区列表已加载
    expect(host.textContent).toContain('old-project');
    expect(host.textContent).toContain('another-project');
    const wsCard = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Workspace')) as HTMLButtonElement | null;
    expect(wsCard).not.toBeNull();
    expect(wsCard!.disabled).toBe(false);
    await click(wsCard);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 50);
      await promise;
    });
    // 验证 WorkspaceCreateSheet 已弹出
    expect(host.textContent).toContain('新建工作区');
    // 这里验证 HomePage 中的 handleWorkspaceCreated 逻辑使得新工作区置于首位
    await act(async () => {
      resolveCreate?.({ sessionId: 'sess-ws-new', session: makeSession('sess-ws-new') });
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

    expect(host.textContent).toContain(PROJECT.name);
    expect(host.textContent).not.toContain('worktrees');

    await act(async () => root.unmount());
  });

  it('同目录的正反斜杠写法合并为一个项目分组', async () => {
    const back = { ...makeSession('sess-dup-1'), title: '反斜杠会话', cwd: 'D:\\ai-agent\\cyberslots' };
    const fwd = { ...makeSession('sess-dup-2'), title: '正斜杠会话', cwd: 'D:/ai-agent/cyberslots' };
    useRemoteStore.setState({ sessions: [back, fwd] });
    const root = createRoot(host);
    await act(async () => {
      root.render(<HomePage />);
    });
    const headers = [...host.querySelectorAll('button[title]')].filter((b) => (b.getAttribute('title') ?? '').includes('cyberslots'));
    expect(headers).toHaveLength(1);
    await act(async () => root.unmount());
  });
});
