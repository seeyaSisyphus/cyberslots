// @vitest-environment jsdom
/**
 * 重命名失败回滚回归（2026-11 四路审核）：
 *  - RPC 失败必须回滚乐观标题/版本，且只在本地仍是本次乐观值时才回滚
 *    （期间另一端已改名时不得把权威值回滚掉）；
 *  - 返回 false 供 SessionPage 区分成败：失败只提示失败，不关弹层、不弹「已重命名」；
 *  - 失败清掉旧桌面 pending 账，避免 2 分钟内的旧列表继续被这笔账压制。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RpcError } from '../rpc/client';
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

function mockRenameFailure(list: SessionSummary[] = [summary()]): void {
  vi.spyOn(client, 'call').mockImplementation(((method: string) => {
    if (method === 'session.rename') return Promise.reject(new RpcError(4000, 'rename failed'));
    if (method === 'session.list') return Promise.resolve(list);
    return Promise.resolve([]);
  }) as typeof client.call);
}

function toastSpy(): ReturnType<typeof vi.fn> {
  return useRemoteStore.getState().showToast as unknown as ReturnType<typeof vi.fn>;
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
    toast: null,
    showToast: vi.fn(),
    refreshDigests: vi.fn().mockResolvedValue(undefined),
    refreshRaces: vi.fn().mockResolvedValue(undefined),
    refreshSubagentApplyStatus: vi.fn().mockResolvedValue(undefined),
  });
});

describe('重命名失败：回滚与成败口径', () => {
  it('失败回滚到调用前标题/版本，返回 false，并清掉 pending 账', async () => {
    mockRenameFailure();

    expect(await useRemoteStore.getState().renameSession('s1', '新标题')).toBe(false);

    expect(useRemoteStore.getState().sessions[0]).toMatchObject({ title: '旧标题', titleUpdatedAt: 10 });
    expect(__peekPendingSessionTitleForTest('s1')).toBeUndefined();
  });

  it('失败不弹「已重命名」成功提示（成功提示归 SessionPage，只在 true 时弹）', async () => {
    mockRenameFailure();

    await useRemoteStore.getState().renameSession('s1', '新标题');

    const shown = toastSpy().mock.calls.map((call) => String(call[0]));
    expect(shown.some((msg) => msg.includes('已重命名') || msg === 'Renamed')).toBe(false);
  });

  it('失败时若期间已收到更新的权威标题，不回滚（版本/标题守卫）', async () => {
    let rejectRename!: (err: unknown) => void;
    vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'session.rename') {
        return new Promise((_resolve, reject) => {
          rejectRename = reject;
        });
      }
      // 断网/失败时 refreshSessions 拉不到权威列表：回滚守卫必须是唯一兜底，
      // 否则「只按本地乐观值回滚」会把另一端的更新冲掉（红检锚点）。
      if (method === 'session.list') return Promise.reject(new Error('offline'));
      return Promise.resolve([]);
    }) as typeof client.call);

    const pending = useRemoteStore.getState().renameSession('s1', '新标题');
    useRemoteStore.getState().handleEvent(
      'session.updated',
      summary({ title: '另一端标题', titleUpdatedAt: 21 }),
    );
    rejectRename(new RpcError(4000, 'rename failed'));

    expect(await pending).toBe(false);
    expect(useRemoteStore.getState().sessions[0]).toMatchObject({
      title: '另一端标题',
      titleUpdatedAt: 21,
    });
  });
});
