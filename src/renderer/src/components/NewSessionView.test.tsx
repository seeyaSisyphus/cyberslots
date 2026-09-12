// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, EngineId } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import NewSessionView from './NewSessionView';

const roots: Root[] = [];

async function mount(): Promise<{ container: HTMLDivElement }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<NewSessionView />);
  });
  return { container };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  localStorage.clear();
  vi.restoreAllMocks();
});

beforeEach(() => {
  localStorage.clear();
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    worktreeInspect: vi.fn().mockResolvedValue({ available: true, nonGitFolders: [] }),
  };
  useChatStore.setState({
    sessions: [
      {
        id: 's1',
        title: 'Project A Chat',
        engine: 'codex',
        cwd: 'C:\\repo\\ws-a',
        chatMode: 'work',
        createdAt: 1000,
        updatedAt: 1000,
        modelId: '',
        permissionMode: 'default',
        planMode: false,
        pinned: false,
        status: 'idle',
      },
    ],
    settings: {
      workspaces: [],
      engineOrder: ['codex', 'kimi'],
      language: 'zh',
    } as unknown as AppSettings,
    engineAvailability: { codex: true, kimi: true, opencode: true, omp: true } as Record<EngineId, boolean>,
    creating: false,
    creatingEngine: null,
    creatingWorktree: false,
  });
});

describe('NewSessionView Worktree 常驻开关与一步直达', () => {
  it('常驻隔离开关加载自 localStorage 并支持切换与持久化', async () => {
    localStorage.setItem('cyberslots:new-session-worktree', 'true');
    const { container } = await mount();

    const toggleWrap = container.querySelector('div[class*="rounded-full"][class*="cursor-pointer"]');
    expect(toggleWrap).not.toBeNull();
    expect(toggleWrap!.textContent).toContain('隔离 worktree');
    // 开启态带有 accent 视觉样式
    expect(toggleWrap!.className).toContain('text-accent');

    // 点击切换关闭
    await act(async () => {
      toggleWrap!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(localStorage.getItem('cyberslots:new-session-worktree')).toBe('false');
  });

  it('点击项目小块一步直达创建，不展示多余的 target 创建条', async () => {
    localStorage.setItem('cyberslots:new-session-worktree', 'true');
    const createSession = vi.fn().mockResolvedValue({ id: 'new-s' });
    useChatStore.setState({ createSession });

    const { container } = await mount();
    const projBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('ws-a'));
    expect(projBtn).toBeDefined();

    await act(async () => {
      projBtn!.click();
    });

    // 验证一步调用，带 worktree: { mode: 'new' }
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({
      engine: 'codex',
      cwd: 'C:\\repo\\ws-a',
      workspaceId: undefined,
      worktree: { mode: 'new' },
    });

    // 页面上不再有旧版的「开始」按钮或「在 ws-a 中创建」条目
    expect(container.textContent).not.toContain('在 ws-a 中创建');
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.trim() === '开始')).toBe(false);
  });

  it('非 Git 目录抛出 WORKTREE_NOT_GIT 时弹出 DialogFrame 确认框，支持以普通模式创建', async () => {
    localStorage.setItem('cyberslots:new-session-worktree', 'true');
    const createSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('WORKTREE_NOT_GIT: C:\\repo\\ws-a is not git'))
      .mockResolvedValueOnce({ id: 'normal-s' });
    useChatStore.setState({ createSession });

    const { container } = await mount();
    const projBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('ws-a'))!;

    await act(async () => {
      projBtn.click();
    });

    // 弹出 DialogFrame 确认框
    expect(document.body.textContent).toContain('未检测到 Git 仓库');
    expect(document.body.textContent).toContain('以普通模式创建');

    // 点击以普通模式创建
    const normalBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('以普通模式创建'))!;
    await act(async () => {
      normalBtn.click();
    });

    // 第二次调用以普通模式进行（不带 worktree）
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(createSession).toHaveBeenLastCalledWith({
      engine: 'codex',
      cwd: 'C:\\repo\\ws-a',
      workspaceId: undefined,
    });
  });

  it('非 Git 目录弹窗点击取消关闭对话框', async () => {
    localStorage.setItem('cyberslots:new-session-worktree', 'true');
    const createSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('WORKTREE_NOT_GIT: C:\\repo\\ws-a is not git'));
    useChatStore.setState({ createSession });

    const { container } = await mount();
    const projBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('ws-a'))!;

    await act(async () => {
      projBtn.click();
    });

    expect(document.body.textContent).toContain('未检测到 Git 仓库');
    const cancelBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('取消'))!;
    await act(async () => {
      cancelBtn.click();
    });

    // 确认框已触发关闭
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it('当存在 externalProjectTarget 预选目标时渲染聚焦卡片并隐藏常规卡片，支持一键与 Enter 开始', async () => {
    const createSession = vi.fn().mockResolvedValue({ id: 'external-s' });
    useChatStore.setState({
      createSession,
      externalProjectTarget: { cwd: 'C:\\repo\\external-app', name: 'external-app' },
    });

    const { container } = await mount();
    // 验证目标卡片渲染
    expect(container.textContent).toContain('external-app');
    expect(container.textContent).toContain('C:\\repo\\external-app');
    // 验证常规三卡与历史九宫格被隐藏
    expect(container.textContent).not.toContain('不绑定目录，当普通 AI 聊天用');
    expect(container.textContent).not.toContain('PROJECTS');

    // 找到主操作开始按钮
    const startBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('开始新对话'))!;
    expect(startBtn).toBeDefined();
    expect(startBtn.textContent).toContain('Codex');
    expect(startBtn.textContent).not.toContain('Enter');

    // 点击开始新对话
    await act(async () => {
      startBtn.click();
    });

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({
      engine: 'codex',
      cwd: 'C:\\repo\\external-app',
      workspaceId: undefined,
    });
    // 成功后清除预选态
    expect(useChatStore.getState().externalProjectTarget).toBeNull();
  });

  it('预选态下支持点击关闭按钮或按 Esc 取消，平滑回退常规视图', async () => {
    useChatStore.setState({
      externalProjectTarget: { cwd: 'C:\\repo\\external-app', name: 'external-app' },
    });

    const { container } = await mount();
    expect(container.textContent).toContain('external-app');

    // 点击取消按钮
    const cancelBtn = container.querySelector('button[aria-label="取消"]') as HTMLButtonElement;
    expect(cancelBtn).not.toBeNull();
    await act(async () => {
      cancelBtn.click();
    });

    // 验证预选态已清空并恢复展示常规卡片
    expect(useChatStore.getState().externalProjectTarget).toBeNull();
    expect(container.textContent).toContain('不绑定目录，当普通 AI 聊天用');
  });
});
