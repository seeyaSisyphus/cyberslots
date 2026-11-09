// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from './remoteStore';
import { __peekPendingSessionTitleForTest, __resetPendingSessionTitlesForTest } from './sessionListReconcile';

function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    engine: 'antigravity',
    title: '旧标题',
    cwd: '/repo',
    status: 'idle',
    chatMode: 'work',
    modelId: 'gemini',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: 1,
    titleUpdatedAt: 10,
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  __resetPendingSessionTitlesForTest();
  useRemoteStore.setState({
    sessions: [summary()],
    archivedSessions: [],
    sessionsLoaded: true,
    dispatching: {},
    streamBySession: {},
    showToast: vi.fn(),
    refreshDigests: vi.fn().mockResolvedValue(undefined),
    refreshRaces: vi.fn().mockResolvedValue(undefined),
    refreshSubagentApplyStatus: vi.fn().mockResolvedValue(undefined),
  });
});

describe('手机端重命名权威回执与乱序防护', () => {
  it('RPC 返回新标题后，迟到的旧推送和旧整表只更新状态、不回退标题', async () => {
    const renamed = summary({ title: '新标题', titleUpdatedAt: 20 });
    vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'session.rename') return Promise.resolve(renamed);
      if (method === 'session.list') return Promise.resolve([summary({ title: '旧标题', titleUpdatedAt: 10, status: 'running' })]);
      if (method === 'settings.getPublic') return Promise.resolve({ engineOrder: [] });
      return Promise.resolve([]);
    }) as typeof client.call);

    await useRemoteStore.getState().renameSession('s1', '新标题');
    expect(useRemoteStore.getState().sessions[0]?.title).toBe('新标题');

    useRemoteStore.getState().handleEvent('session.updated', summary({ title: '旧标题', titleUpdatedAt: 10, status: 'running' }));
    expect(useRemoteStore.getState().sessions[0]).toMatchObject({ title: '新标题', titleUpdatedAt: 20, status: 'running' });

    await useRemoteStore.getState().refreshSessions();
    expect(useRemoteStore.getState().sessions[0]).toMatchObject({ title: '新标题', titleUpdatedAt: 20, status: 'running' });

    await useRemoteStore.getState().refreshAll('rename-test');
    expect(useRemoteStore.getState().sessions[0]).toMatchObject({ title: '新标题', titleUpdatedAt: 20, status: 'running' });
  });

  it('另一端的更新标题仍被接受；旧桌面无版本数据保持兼容', async () => {
    useRemoteStore.getState().handleEvent('session.updated', summary({ title: '另一端新标题', titleUpdatedAt: 21 }));
    expect(useRemoteStore.getState().sessions[0]?.title).toBe('另一端新标题');

    useRemoteStore.getState().handleEvent('session.updated', summary({ title: '无版本旧快照', titleUpdatedAt: undefined }));
    expect(useRemoteStore.getState().sessions[0]?.title).toBe('另一端新标题');

    useRemoteStore.setState({ sessions: [summary({ title: '旧数据', titleUpdatedAt: undefined })] });
    useRemoteStore.getState().handleEvent('session.updated', summary({ title: '旧协议改名', titleUpdatedAt: undefined }));
    expect(useRemoteStore.getState().sessions[0]?.title).toBe('旧协议改名');
  });

  it('旧桌面只回空对象时不插入无 id 会话', async () => {
    vi.spyOn(client, 'call').mockResolvedValue({} as never);
    await useRemoteStore.getState().renameSession('s1', '新标题');
    expect(useRemoteStore.getState().sessions).toHaveLength(1);
    expect(useRemoteStore.getState().sessions[0]?.id).toBe('s1');
  });

  it('旧桌面空回包：无版本旧列表/旧推送不得把乐观标题盖回去', async () => {
    // 旧协议会话本地没有 titleUpdatedAt：没有 pending 账时 incoming 会无脑胜出。
    useRemoteStore.setState({ sessions: [summary({ titleUpdatedAt: undefined })] });
    vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'session.rename') return Promise.resolve({});
      if (method === 'session.list') return Promise.resolve([summary({ title: '旧标题', titleUpdatedAt: undefined })]);
      return Promise.resolve([]);
    }) as typeof client.call);

    expect(await useRemoteStore.getState().renameSession('s1', '新标题')).toBe(true);
    expect(useRemoteStore.getState().sessions[0]?.title).toBe('新标题');

    useRemoteStore.getState().handleEvent('session.updated', summary({ title: '旧标题', titleUpdatedAt: undefined }));
    expect(useRemoteStore.getState().sessions[0]?.title).toBe('新标题');

    await useRemoteStore.getState().refreshSessions();
    expect(useRemoteStore.getState().sessions[0]?.title).toBe('新标题');
    expect(__peekPendingSessionTitleForTest('s1')).toBe('新标题');
  });

  it('旧桌面空回包后，带版本的同标题回执结算 pending 账', async () => {
    useRemoteStore.setState({ sessions: [summary({ titleUpdatedAt: undefined })] });
    vi.spyOn(client, 'call').mockResolvedValue({} as never);
    await useRemoteStore.getState().renameSession('s1', '新标题');
    expect(__peekPendingSessionTitleForTest('s1')).toBe('新标题');

    useRemoteStore.getState().handleEvent('session.updated', summary({ title: '新标题', titleUpdatedAt: 21 }));
    expect(useRemoteStore.getState().sessions[0]).toMatchObject({ title: '新标题', titleUpdatedAt: 21 });
    expect(__peekPendingSessionTitleForTest('s1')).toBeUndefined();
  });
});
