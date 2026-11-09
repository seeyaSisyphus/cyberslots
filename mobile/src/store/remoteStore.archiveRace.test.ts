// @vitest-environment jsdom
/**
 * 归档 / 重命名 / 归档刷新三方竞态回归（2026-11 四路审核）：
 *  - 迟到的 rename 回执不复活已归档会话：墓碑窗口内拦，墓碑过期后由「不在当前
 *    列表」的存在性守卫拦（回执只更新现有投影，绝不插回首页）；
 *  - refreshAll 与 refreshArchivedSessions 重叠：旧归档回包不覆盖新回包（独立 epoch）；
 *  - refreshAll 的归档切片按标题版本合并，旧快照不回退归档标题。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from './remoteStore';
import { __resetPendingSessionTitlesForTest } from './sessionListReconcile';

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    engine: 'codex',
    title: `会话 ${id}`,
    cwd: 'D:/lab/proj',
    status: 'idle',
    chatMode: 'chat',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: 1_700_000_000_000,
    titleUpdatedAt: 10,
    ...overrides,
  };
}

function ids(): string[] {
  return useRemoteStore.getState().sessions.map((s) => s.id);
}

function archivedTitle(id: string): string | undefined {
  return useRemoteStore.getState().archivedSessions.find((s) => s.id === id)?.title;
}

beforeEach(() => {
  vi.restoreAllMocks();
  __resetPendingSessionTitlesForTest();
  useRemoteStore.setState({
    sessions: [],
    archivedSessions: [],
    sessionsLoaded: true,
    archivedLoaded: true,
    dispatching: {},
    streamBySession: {},
    digests: {},
    toast: null,
    showToast: vi.fn(),
    refreshDigests: vi.fn().mockResolvedValue(undefined),
    refreshRaces: vi.fn().mockResolvedValue(undefined),
    refreshSubagentApplyStatus: vi.fn().mockResolvedValue(undefined),
  });
});

describe('迟到 rename 回执：不复活已归档会话', () => {
  it('归档成功后回执才到：墓碑守卫丢弃回执，卡片不回首页', async () => {
    useRemoteStore.setState({
      sessions: [summary('s-race-arch-1'), summary('s-race-arch-2')],
    });
    let resolveRename!: (value: SessionSummary) => void;
    vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'session.rename') {
        return new Promise((resolve) => {
          resolveRename = resolve as (value: SessionSummary) => void;
        });
      }
      if (method === 'session.setArchived') return Promise.resolve({});
      if (method === 'session.list') return Promise.resolve([summary('s-race-arch-2')]);
      if (method === 'session.listArchived') return Promise.resolve([summary('s-race-arch-1')]);
      return Promise.resolve([]);
    }) as typeof client.call);

    const renaming = useRemoteStore.getState().renameSession('s-race-arch-1', '新标题');
    await useRemoteStore.getState().archiveSession('s-race-arch-1');
    expect(ids()).toEqual(['s-race-arch-2']);

    resolveRename(summary('s-race-arch-1', { title: '新标题', titleUpdatedAt: 20 }));
    expect(await renaming).toBe(true);
    expect(ids()).toEqual(['s-race-arch-2']);
  });

  it('墓碑过期后回执才到：存在性守卫仍丢弃（不在当前列表即不插入）', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const base = Date.now();
      useRemoteStore.setState({
        sessions: [summary('s-race-arch-3'), summary('s-race-arch-4')],
      });
      let resolveRename!: (value: SessionSummary) => void;
      vi.spyOn(client, 'call').mockImplementation(((method: string) => {
        if (method === 'session.rename') {
          return new Promise((resolve) => {
            resolveRename = resolve as (value: SessionSummary) => void;
          });
        }
        if (method === 'session.setArchived') return Promise.resolve({});
        if (method === 'session.list') return Promise.resolve([summary('s-race-arch-4')]);
        if (method === 'session.listArchived') return Promise.resolve([summary('s-race-arch-3')]);
        return Promise.resolve([]);
      }) as typeof client.call);

      const renaming = useRemoteStore.getState().renameSession('s-race-arch-3', '新标题');
      await useRemoteStore.getState().archiveSession('s-race-arch-3');
      expect(ids()).toEqual(['s-race-arch-4']);

      vi.setSystemTime(base + 6_000); // 墓碑 5s 已过期
      resolveRename(summary('s-race-arch-3', { title: '新标题', titleUpdatedAt: 20 }));
      expect(await renaming).toBe(true);
      expect(ids()).toEqual(['s-race-arch-4']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('归档列表刷新：乱序与标题合并', () => {
  it('refreshAll 与 refreshArchivedSessions 重叠：旧归档回包不覆盖新回包', async () => {
    useRemoteStore.setState({
      archivedSessions: [summary('s-arch-vol-1', { title: '旧标题', titleUpdatedAt: 10 })],
    });
    const resolvers: ((value: SessionSummary[]) => void)[] = [];
    vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'session.listArchived') {
        return new Promise((resolve) => {
          resolvers.push(resolve as (value: SessionSummary[]) => void);
        });
      }
      if (method === 'session.list') return Promise.resolve([]);
      if (method === 'settings.getPublic') return Promise.resolve({ engineOrder: [] });
      return Promise.resolve([]);
    }) as typeof client.call);

    const all = useRemoteStore.getState().refreshAll('archive-race'); // 归档请求 #0
    const arch = useRemoteStore.getState().refreshArchivedSessions(); // 归档请求 #1

    resolvers[1]!([summary('s-arch-vol-1', { title: '新标题', titleUpdatedAt: 20 })]);
    await arch;
    expect(archivedTitle('s-arch-vol-1')).toBe('新标题');

    // 旧回包还多带一条已不存在的归档条目：只靠标题版本合并挡不住它，
    // 必须由独立 epoch 整份丢弃旧回包（红检锚点）。
    resolvers[0]!([
      summary('s-arch-vol-1', { title: '旧标题', titleUpdatedAt: 10 }),
      summary('s-arch-vol-stale'),
    ]);
    await all;
    expect(archivedTitle('s-arch-vol-1')).toBe('新标题');
    expect(useRemoteStore.getState().archivedSessions.map((s) => s.id)).toEqual(['s-arch-vol-1']);
  });

  it('refreshAll 归档切片按版本合并：旧快照不回退已更新的标题', async () => {
    useRemoteStore.setState({
      archivedSessions: [summary('s-arch-merge-1', { title: '新标题', titleUpdatedAt: 20 })],
    });
    vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'session.listArchived') {
        return Promise.resolve([summary('s-arch-merge-1', { title: '旧标题', titleUpdatedAt: 10 })]);
      }
      if (method === 'session.list') return Promise.resolve([]);
      if (method === 'settings.getPublic') return Promise.resolve({ engineOrder: [] });
      return Promise.resolve([]);
    }) as typeof client.call);

    await useRemoteStore.getState().refreshAll('archive-merge');
    expect(archivedTitle('s-arch-merge-1')).toBe('新标题');
  });
});
