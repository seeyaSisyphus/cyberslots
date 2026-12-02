// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';

import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import {
  isLiveProjectMember,
  isLiveWorkspaceMember,
  liveProjectKeySet,
  liveWorkspaceIdSet,
} from '../components/sidebar/sidebarModel';
import type { SessionUiState } from '../store/chatStoreTypes';
import { pathKey } from '../workspaceContext';
import { selectBackgroundRunningChatSignature } from './useBackgroundRunningIds';

function mkSession(id: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'omp',
    title: id,
    cwd: '/repo/a',
    chatMode: 'work',
    modelId: 'm1',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  };
}

function mkUi(over: Partial<SessionUiState> = {}): SessionUiState {
  return {
    messages: [],
    models: { current: '', available: [] },
    modes: { current: 'default', available: [], planMode: false },
    commands: [],
    ...over,
  };
}

describe('侧栏/后台运行选择器缓存同源性', () => {
  it('selectBackgroundRunningChatSignature 只扫活跃 ui 键并按 (sessions, ui) 引用缓存', () => {
    const sessions = [mkSession('s1'), mkSession('s2'), mkSession('s3')];
    const ui: Record<string, SessionUiState> = {
      s2: mkUi({ bgPending: { alive: 1, pending: 0 } }),
      orphan: mkUi({ bgPending: { alive: 2, pending: 0 } }),
    };

    expect(selectBackgroundRunningChatSignature(sessions, ui)).toBe('s2');
    // 同引用再次调用命中缓存且结果一致
    expect(selectBackgroundRunningChatSignature(sessions, ui)).toBe('s2');

    const ui2: Record<string, SessionUiState> = {
      ...ui,
      s1: mkUi({ bgPending: { alive: 0, pending: 1 } }),
    };
    expect(selectBackgroundRunningChatSignature(sessions, ui2)).toBe('s1,s2');

    // 会话删除后即使 ui 仍有旧键，也不再出现在签名中
    const trimmedSessions = [sessions[1]!];
    expect(selectBackgroundRunningChatSignature(trimmedSessions, ui2)).toBe('s2');
  });

  it('liveWorkspaceIdSet 与 isLiveWorkspaceMember 逐项同源，并按 sessions 引用复用', () => {
    const sessions = [
      mkSession('w-live', { workspaceId: 'ws-1' }),
      mkSession('w-arch', { workspaceId: 'ws-2', archived: true }),
      mkSession('w-sidechat', { workspaceId: 'ws-3', sidechat: true }),
      mkSession('w-race', { workspaceId: 'ws-4', raceId: 'r1' }),
    ];
    const set1 = liveWorkspaceIdSet(sessions);
    const set2 = liveWorkspaceIdSet(sessions);
    expect(set1).toBe(set2);

    for (const wsId of ['ws-1', 'ws-2', 'ws-3', 'ws-4', 'ws-none']) {
      expect(set1.has(wsId)).toBe(sessions.some((m) => isLiveWorkspaceMember(m, wsId)));
    }
  });

  it('liveProjectKeySet 与 isLiveProjectMember 逐项同源（含孤儿 workspaceId 与 worktree）', () => {
    const workspaces: WorkspaceInfo[] = [
      { id: 'ws-1', name: 'WS1', folders: ['/repo/ws'], createdAt: 1 },
    ];
    const wsIds = new Set(workspaces.map((w) => w.id));
    const sessions = [
      mkSession('p-live', { cwd: '/repo/a' }),
      mkSession('p-arch', { cwd: '/repo/archived', archived: true }),
      mkSession('p-ws', { cwd: '/repo/ws', workspaceId: 'ws-1' }),
      mkSession('p-orphan-ws', { cwd: '/repo/orphan', workspaceId: 'ws-deleted' }),
      mkSession('p-chat', { cwd: '/repo/chat', chatMode: 'chat' }),
      mkSession('p-wt', {
        cwd: '/repo/wt-checkout',
        worktree: {
          branch: 'feat',
          entries: [
            {
              sourceRepo: '/repo/main-root',
              repoRoot: '/repo/main-root',
              branch: 'feat',
              path: '/repo/wt-checkout',
              managed: true,
              baseCommit: 'abc123',
            },
          ],
        },
      }),
    ];

    const keys1 = liveProjectKeySet(sessions, workspaces);
    const keys2 = liveProjectKeySet(sessions, workspaces);
    expect(keys1).toBe(keys2);

    for (const cwd of ['/repo/a', '/repo/archived', '/repo/ws', '/repo/orphan', '/repo/chat', '/repo/main-root', '/repo/wt-checkout']) {
      expect(keys1.has(pathKey(cwd))).toBe(sessions.some((m) => isLiveProjectMember(m, cwd, wsIds)));
    }
  });
});
