// @vitest-environment jsdom
// 需要 jsdom：shortcuts 的依赖链（chatStore → logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { DEFAULT_FILTER, useChatStore } from './store/chatStore';
import { installGlobalShortcuts, orderedSessionIds } from './shortcuts';

const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  engine: 'kimi',
  title: `t-${id}`,
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...patch,
});

describe('快捷键会话导航 · 序列只含侧栏成员', () => {
  it('Alt+↑/↓ 与 Alt+N 不跳进 sidechat 分支与赛马角色会话（侧栏不可见成员不入序列）', () => {
    const prev = useChatStore.getState();
    try {
      useChatStore.setState({
        sessions: [
          meta('a', { updatedAt: 3 }),
          meta('sc', { sidechat: true, updatedAt: 2 }),
          meta('rc', { raceId: 'r1', updatedAt: 1 }),
          meta('arch', { archived: true, updatedAt: 4 }),
        ],
        filter: DEFAULT_FILTER,
        worktreePending: {},
      });
      expect(orderedSessionIds()).toEqual(['a']);
    } finally {
      useChatStore.setState({ sessions: prev.sessions, filter: prev.filter, worktreePending: prev.worktreePending });
    }
  });

  it('家族冒泡排序与侧栏同源：不可见 sidechat 子孙的活动把父会话顶到最前', () => {
    const prev = useChatStore.getState();
    try {
      useChatStore.setState({
        sessions: [
          meta('p', { updatedAt: 10 }),
          meta('c', { updatedAt: 50 }),
          meta('sc', { parentId: 'p', sidechat: true, updatedAt: 90 }),
        ],
        filter: DEFAULT_FILTER,
        worktreePending: {},
      });
      expect(orderedSessionIds()).toEqual(['p', 'c']);
    } finally {
      useChatStore.setState({ sessions: prev.sessions, filter: prev.filter, worktreePending: prev.worktreePending });
    }
  });
});

describe('快捷键 Alt+W / Alt+P · 二级工作区与项目全量展开折叠', () => {
  it('Alt+W 智能翻转所有二级工作区折叠状态，且展开时联动展开一级大分类', () => {
    const ws1 = { id: 'ws-1', name: 'W1', folders: [], createdAt: 100 };
    const ws2 = { id: 'ws-2', name: 'W2', folders: [], createdAt: 200 };
    const prev = useChatStore.getState();

    useChatStore.setState({
      settings: { ...prev.settings!, workspaces: [ws1, ws2] },
      collapsedWorkspaces: {},
      wsCollapsed: true, // 假设一级之前被折叠
    });

    const uninstall = installGlobalShortcuts();
    try {
      // 初始：全部未折叠（all expanded）
      // 按 Alt+W -> 应当全部折叠
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', altKey: true, bubbles: true }));
      const s1 = useChatStore.getState();
      expect(s1.collapsedWorkspaces['ws-1']).toBe(true);
      expect(s1.collapsedWorkspaces['ws-2']).toBe(true);

      // 再次按 Alt+W -> 应当全部展开，且自动确保一级大分类 wsCollapsed 也变为 false（展开）
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'W', altKey: true, bubbles: true }));
      const s2 = useChatStore.getState();
      expect(s2.collapsedWorkspaces['ws-1']).toBe(false);
      expect(s2.collapsedWorkspaces['ws-2']).toBe(false);
      expect(s2.wsCollapsed).toBe(false);
    } finally {
      uninstall();
      useChatStore.setState(prev);
    }
  });

  it('Alt+P 智能翻转所有二级项目折叠状态，且展开时联动展开一级大分类', () => {
    const prev = useChatStore.getState();
    useChatStore.setState({
      settings: { ...prev.settings!, workspaces: [] },
      sessions: [
        meta('s1', { cwd: 'D:\\proj\\alpha', chatMode: 'work' }),
        meta('s2', { cwd: 'D:\\proj\\beta', chatMode: 'work' }),
      ],
      collapsedProjects: {},
      projCollapsed: true,
    });

    const uninstall = installGlobalShortcuts();
    try {
      // 初始：全部展开 -> 按 Alt+P 全部折叠
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', altKey: true, bubbles: true }));
      const s1 = useChatStore.getState();
      const pAlpha = 'd:/proj/alpha';
      const pBeta = 'd:/proj/beta';
      expect(s1.collapsedProjects[pAlpha]).toBe(true);
      expect(s1.collapsedProjects[pBeta]).toBe(true);

      // 再次按 Alt+P -> 全部展开，且 projCollapsed 变为 false
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', altKey: true, bubbles: true }));
      const s2 = useChatStore.getState();
      expect(s2.collapsedProjects[pAlpha]).toBe(false);
      expect(s2.collapsedProjects[pBeta]).toBe(false);
      expect(s2.projCollapsed).toBe(false);
    } finally {
      uninstall();
      useChatStore.setState(prev);
    }
  });
});
