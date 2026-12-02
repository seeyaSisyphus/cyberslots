/**
 * @vitest-environment jsdom
 *
 * 手机端归档批量删除 / 批量还原 store 级回归测试：
 * 1. 批量删除走真实 deleteArchivedSession + client.call('session.delete') 时，
 *    逐条不弹「已删除归档会话」toast，只在流程结束弹 1 次汇总 toast；
 * 2. 单条 deleteArchivedSession('id') 仍正常弹出「已删除归档会话」；
 * 3. 部分失败时逐条不弹「删除失败，请重试」且循环内不发 listArchived，只在收尾汇总并刷新一次；
 * 4. 批量还原走真实 restoreArchivedSession 时逐条不刷屏 toast / 列表刷新，收尾统一提示与刷新一次；
 * 5. 执行期解绑（unpair）/ 换主机立即复位进度并使旧在途循环失效，不误弹旧主机完成提示。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { useI18nStore } from '../i18n';
import type { SessionSummary } from '../rpc/protocol';
import { bumpArchiveBatchEpoch } from './archiveBatchActions';
import { client, useRemoteStore, type ToastInput } from './remoteStore';

function archivedSummary(id: string): SessionSummary {
  return {
    id,
    engine: 'codex',
    title: `归档 ${id}`,
    cwd: 'D:/work',
    status: 'idle',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: 1_700_000_000_000,
    archivedAt: 1_700_000_100_000,
  };
}

function toastMessage(input: ToastInput): string {
  return typeof input === 'string' ? input : input.message;
}

const originalShowToast = useRemoteStore.getState().showToast;

beforeAll(() => {
  useI18nStore.setState({ locale: 'zh' });
});

beforeEach(() => {
  vi.restoreAllMocks();
  bumpArchiveBatchEpoch();
  useRemoteStore.setState({
    connState: 'ready',
    deviceToken: 'tok-1',
    hostId: 'host-1',
    relayUrl: 'wss://relay.test',
    sessions: [],
    archivedLoaded: true,
    archivedSessions: [],
    archiveDeleteFlow: null,
    archiveBatchRestoring: false,
    toast: null,
    showToast: originalShowToast,
    refreshDigests: vi.fn().mockResolvedValue(undefined),
    refreshRaces: vi.fn().mockResolvedValue(undefined),
    refreshSubagentApplyStatus: vi.fn().mockResolvedValue(undefined),
  });
});

afterEach(() => {
  bumpArchiveBatchEpoch();
  useRemoteStore.setState({
    archiveDeleteFlow: null,
    archiveBatchRestoring: false,
    showToast: originalShowToast,
  });
});

describe('remoteStore · 归档批量清理静默与进度生命周期', () => {
  it('批量删除 5 条走真实 deleteArchivedSession：逐条不弹「已删除归档会话」，收尾只弹 1 条汇总', async () => {
    const items = ['s1', 's2', 's3', 's4', 's5'].map(archivedSummary);
    useRemoteStore.setState({ archivedSessions: items });

    const toasts: string[] = [];
    useRemoteStore.setState({
      showToast: (input) => {
        toasts.push(toastMessage(input));
      },
    });
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);

    await useRemoteStore.getState().runArchiveDeleteFlow(items, 'cleanup');

    expect(callSpy).toHaveBeenCalledTimes(5);
    expect(useRemoteStore.getState().archiveDeleteFlow).toBeNull();
    expect(useRemoteStore.getState().archivedSessions).toEqual([]);
    expect(toasts).toEqual(['已清理 5 个归档会话']);
  });

  it('清空全部只弹 1 条「已清空全部归档会话」，而单条 deleteArchivedSession 仍弹「已删除归档会话」', async () => {
    const items = ['c1', 'c2', 'c3'].map(archivedSummary);
    useRemoteStore.setState({ archivedSessions: [...items, archivedSummary('single-1')] });

    const toasts: string[] = [];
    useRemoteStore.setState({
      showToast: (input) => {
        toasts.push(toastMessage(input));
      },
    });
    vi.spyOn(client, 'call').mockResolvedValue(undefined as never);

    await useRemoteStore.getState().runArchiveDeleteFlow(items, 'clearAll');
    expect(toasts).toEqual(['已清空全部归档会话']);

    expect(await useRemoteStore.getState().deleteArchivedSession('single-1')).toBe(true);
    expect(toasts).toEqual(['已清空全部归档会话', '已删除归档会话']);
  });

  it('批量删除部分失败：循环内不刷「删除失败」toast 或 listArchived，收尾报部分失败并刷新 1 次', async () => {
    const items = ['f1', 'f2', 'f3'].map(archivedSummary);
    useRemoteStore.setState({ archivedSessions: items });

    const toasts: string[] = [];
    useRemoteStore.setState({
      showToast: (input) => {
        toasts.push(toastMessage(input));
      },
    });
    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'session.delete' && (params as { sessionId?: string })?.sessionId === 'f2') {
        throw new Error('delete failed');
      }
      if (method === 'session.listArchived') return [items[1]] as never;
      return undefined as never;
    });

    await useRemoteStore.getState().runArchiveDeleteFlow(items, 'manual');

    expect(toasts).toEqual(['已清理 2 个，1 个删除失败']);
    const listArchivedCalls = callSpy.mock.calls.filter(([method]) => method === 'session.listArchived');
    expect(listArchivedCalls).toHaveLength(1);
    await vi.waitFor(() => {
      expect(useRemoteStore.getState().archivedSessions.map((s) => s.id)).toEqual(['f2']);
    });
  });

  it('批量还原 3 条：逐条不弹「已还原到会话列表」，收尾只弹 1 条 toast 且只各刷新 1 次', async () => {
    const items = ['r1', 'r2', 'r3'].map(archivedSummary);
    useRemoteStore.setState({ archivedSessions: items, sessions: [] });

    const toasts: string[] = [];
    useRemoteStore.setState({
      showToast: (input) => {
        toasts.push(toastMessage(input));
      },
    });
    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'session.list') return items as never;
      if (method === 'session.listArchived') return [] as never;
      return undefined as never;
    });

    const count = await useRemoteStore.getState().runArchiveBatchRestore(items.map((s) => s.id));

    expect(count).toBe(3);
    expect(useRemoteStore.getState().archiveBatchRestoring).toBe(false);
    expect(toasts).toEqual(['已还原到会话列表']);
    expect(callSpy.mock.calls.filter(([m]) => m === 'session.list')).toHaveLength(1);
    expect(callSpy.mock.calls.filter(([m]) => m === 'session.listArchived')).toHaveLength(1);
  });

  it('在途期间 unpair 复位进度并使旧批量循环静默退出，不覆盖后续状态也不弹旧提示', async () => {
    const items = ['u1', 'u2'].map(archivedSummary);
    useRemoteStore.setState({ archivedSessions: items });

    const toasts: string[] = [];
    useRemoteStore.setState({
      showToast: (input) => {
        toasts.push(toastMessage(input));
      },
    });

    let resolveFirst!: () => void;
    vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.delete') {
        return new Promise((resolve) => {
          resolveFirst = () => resolve(undefined);
        }) as never;
      }
      return Promise.resolve(undefined as never);
    });

    const flowPromise = useRemoteStore.getState().runArchiveDeleteFlow(items, 'cleanup');
    expect(useRemoteStore.getState().archiveDeleteFlow).toEqual({
      kind: 'cleanup',
      current: 1,
      total: 2,
      stopRequested: false,
    });

    useRemoteStore.getState().unpair();
    expect(useRemoteStore.getState().archiveDeleteFlow).toBeNull();

    resolveFirst();
    await flowPromise;

    expect(useRemoteStore.getState().archiveDeleteFlow).toBeNull();
    expect(toasts).toEqual([]);
  });
});
