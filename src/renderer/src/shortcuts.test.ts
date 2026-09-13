// @vitest-environment jsdom
// 需要 jsdom：shortcuts 的依赖链（chatStore → logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { DEFAULT_FILTER, useChatStore } from './store/chatStore';
import { orderedSessionIds } from './shortcuts';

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
