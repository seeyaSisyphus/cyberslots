// @vitest-environment jsdom
/**
 * 侧栏窄宽度与防溢出契约测试：
 * 验证侧栏在缩小时（如 224px 极窄宽度下），会话行、loading 状态指示器与
 * 项目（Project/Workspace）操作按钮结构不被超长标题撑爆溢出。
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import fs from 'fs';
import path from 'path';

import Sidebar from './Sidebar';
import { DEFAULT_FILTER, useChatStore } from '../store/chatStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import type { SessionMeta } from '@shared/types';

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
  cwd: '/path/to/project',
  chatMode: 'chat',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  archived: false,
  ...overrides,
});

describe('侧栏窄宽度布局防撑宽与操作可见性', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({
      sidebarWidth: 224, // 模拟窄宽度
      pinnedCollapsed: false,
      chatsCollapsed: false,
      collapsedBranches: new Set(),
      groupVisibleLimits: {},
    });
    useChatStore.setState({
      sessions: [
        baseSession({
          id: 's-running',
          title: 'Terminal Scrollbar Overlapping Text Very Long Title Here In Narrow Mode',
          cwd: '/path/to/project',
          chatMode: 'work',
          status: 'running',
        }),
      ],
      activeSessionId: 's-running',
      archivedOpen: false,
      filter: DEFAULT_FILTER,
      collapsedWorkspaces: {},
      collapsedProjects: {},
      wsCollapsed: true,
      projCollapsed: false,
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

  const mount = async (): Promise<void> => {
    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });
  };

  it('CSS 规则：.group-collapse 与 .group-collapse-inner 必须显式声明 min-width: 0（防 nowrap 文字撑爆侧栏）', () => {
    const cssPath = path.resolve(__dirname, '../styles/index.css');
    const css = fs.readFileSync(cssPath, 'utf8');

    const collapseBlock = css.match(/\.group-collapse \{[\s\S]*?\}/)?.[0] ?? '';
    expect(collapseBlock, '应存在 .group-collapse 规则').not.toBe('');
    expect(collapseBlock).toMatch(/min-width:\s*0/);

    const innerBlock = css.match(/\.group-collapse > \.group-collapse-inner \{[\s\S]*?\}/)?.[0] ?? '';
    expect(innerBlock, '应存在 .group-collapse > .group-collapse-inner 规则').not.toBe('');
    expect(innerBlock).toMatch(/min-width:\s*0/);
  });

  it('Sidebar nav 容器必须声明 overflow-x-hidden 阻断横向溢出', async () => {
    await mount();
    const nav = container.querySelector('nav');
    expect(nav).not.toBeNull();
    expect(nav?.className).toContain('overflow-x-hidden');
  });

  it('会话行与项目头部均拥有 min-w-0，且 running 会话正常渲染 BrandSpinner 行尾指示器', async () => {
    await mount();

    // 检查会话行根节点 min-w-0
    const sessionRow = container.querySelector('[data-session-id="s-running"]');
    expect(sessionRow).not.toBeNull();
    expect(sessionRow?.className).toContain('min-w-0');

    // 检查会话行内 running loading spinner（BrandSpinner）
    const spinner = sessionRow?.querySelector('.brand-sparkle');
    expect(spinner, '运行中的会话必须显示 BrandSpinner loading 指示器').not.toBeNull();

    // 检查项目组外层与头部均有 min-w-0
    const projectBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('project'));
    expect(projectBtn).toBeDefined();
    const projHeader = projectBtn?.closest('.group.flex');
    expect(projHeader?.className).toContain('min-w-0');

    // 检查项目头部包含 DotMenu 更多操作与 EnginePick 快捷创建按钮
    const actions = projHeader?.querySelectorAll('button');
    expect(actions && actions.length >= 2, '项目头部应包含项目按钮与操作按钮').toBe(true);
  });
});
