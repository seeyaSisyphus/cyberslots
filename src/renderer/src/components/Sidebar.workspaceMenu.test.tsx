// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import Sidebar from './Sidebar';
import { useChatStore } from '../store/chatStore';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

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

describe('Sidebar Workspace 操作菜单契约', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useChatStore.setState({
      sessions: [],
      archivedOpen: false,
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces: [],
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
    };
  });

  it('多根工作区（Workspace）菜单不包含「用外部程序打开」区块，保持主管理菜单轻量纯净', async () => {
    const ws: WorkspaceInfo = {
      id: 'ws-multi',
      name: 'workspace-a',
      folders: ['D:\\ai-agent\\cyberslots\\ws-a', 'D:\\ai-agent\\cyberslots\\ws-b'],
      createdAt: 100,
    };
    useChatStore.setState({
      settings: {
        ...useChatStore.getState().settings!,
        workspaces: [ws],
      },
      sessions: [baseSession({ id: 's-ws', workspaceId: 'ws-multi', title: '工作区会话' })],
    });

    root = createRoot(container);
    await act(async () => {
      root?.render(<Sidebar />);
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    // 找 DotMenu 的按钮（MoreHorizontal 图标含 3 个 circle）
    const dotBtns = buttons.filter((b) => b.querySelectorAll('circle').length === 3);
    expect(dotBtns.length).toBeGreaterThan(0);
    const dotBtn = dotBtns[0]!;

    // 点击打开 DotMenu 浮层（通过 createPortal 渲染到 document.body）
    await act(async () => {
      dotBtn.click();
    });

    // 获取弹出的 DotMenu 浮层容器
    const menu = document.body.querySelector('div.z-20');
    expect(menu).not.toBeNull();

    // 确认菜单包含基础工作区管理命令
    expect(menu!.textContent).toContain('重命名工作区');
    expect(menu!.textContent).toContain('归档全部对话');
    // 批量任务入口已收归「自动任务」面板，侧栏菜单不再提供该项。
    expect(menu!.textContent).not.toContain('批量任务');
    expect(menu!.textContent).toContain('从侧栏移除');

    // 核心断言：工作区菜单绝对不应展示「用外部程序打开」标题以及子文件夹列表
    expect(menu!.textContent).not.toContain('用外部程序打开');
    expect(menu!.textContent).not.toContain('ws-b');
  });
  it('普通单项目（Project）菜单依然保留「用外部程序打开」及工具项', async () => {
    useChatStore.setState({
      settings: {
        ...useChatStore.getState().settings!,
        workspaces: [],
      },
      sessions: [
        baseSession({
          id: 's-proj',
          cwd: 'D:\\ai-agent\\single-project',
          chatMode: 'work',
          title: '单项目会话',
        }),
      ],
    });

    root = createRoot(container);
    await act(async () => {
      root?.render(<Sidebar />);
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const dotBtns = buttons.filter((b) => b.querySelectorAll('circle').length === 3);
    expect(dotBtns.length).toBeGreaterThan(0);
    const dotBtn = dotBtns[0]!;

    await act(async () => {
      dotBtn.click();
    });

    const menu = document.body.querySelector('div.z-20');
    expect(menu).not.toBeNull();

    // 单项目依然保留「用外部程序打开」区块及工具项
    expect(menu!.textContent).toContain('用外部程序打开');
    expect(menu!.textContent).toContain('VS Code');
  });
});
