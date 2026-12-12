/**
 * @vitest-environment jsdom
 *
 * 手机端归档批量删除 / 批量还原 store 级回归测试（契约 188 跨端收口）：
 * 1. 批量删除**只在宿主跑**：手机端只发 `archive.deleteFlowStart` 并投影进度，本机不再逐条 `session.delete`；
 * 2. 进度与停止钮来自宿主投影（推送 / `archive.deleteFlowStatus` 拉取）—— PWA 退出重进后仍能恢复；
 * 3. 收尾提示按 flowId 去重，且只补弹保鲜窗内的结果；
 * 4. 宿主单飞 busy（4009）→ 提示「已有批量删除在进行」，不静默吞；
 * 5. 旧桌面（-32601）回落到端内循环，行为不硬回归；
 * 6. 批量还原仍端内逐条执行，收尾统一提示与刷新一次。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ArchiveDeleteFlowSnapshot } from '@shared/archiveDeleteFlow';
import { useI18nStore } from '../i18n';
import { RpcError } from '../rpc/client';
import type { SessionSummary } from '../rpc/protocol';
import { bumpArchiveBatchEpoch, resetArchiveDeleteOutcomeToastsForTest } from './archiveBatchActions';
import { client, useRemoteStore, type ToastInput } from './remoteStore';
import { readRailOpen } from '@shared/interactionState';
import { resetMobileInteractionStateForTest, useMobileInteractionStateStore } from './interactionStateStore';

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

function runningFlow(patch: Partial<ArchiveDeleteFlowSnapshot> = {}): ArchiveDeleteFlowSnapshot {
  return {
    flowId: 'flow-1',
    kind: 'manual',
    phase: 'running',
    current: 1,
    total: 2,
    deleted: 0,
    failed: 0,
    skipped: 0,
    stopRequested: false,
    aborted: false,
    startedAt: Date.now(),
    origin: 'remote',
    ...patch,
  };
}

function doneFlow(patch: Partial<ArchiveDeleteFlowSnapshot> = {}): ArchiveDeleteFlowSnapshot {
  return runningFlow({ phase: 'done', current: 2, deleted: 2, endedAt: Date.now(), ...patch });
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
  resetMobileInteractionStateForTest();
  bumpArchiveBatchEpoch();
  resetArchiveDeleteOutcomeToastsForTest();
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
  resetMobileInteractionStateForTest();
  bumpArchiveBatchEpoch();
  resetArchiveDeleteOutcomeToastsForTest();
  useRemoteStore.setState({
    archiveDeleteFlow: null,
    archiveBatchRestoring: false,
    showToast: originalShowToast,
  });
});

describe('remoteStore · 归档批量删除宿主执行与投影', () => {
  it('发起只走宿主 archive.deleteFlowStart，本机不再逐条 session.delete', async () => {
    const items = ['s1', 's2', 's3'].map(archivedSummary);
    useRemoteStore.setState({ archivedSessions: items });

    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'archive.deleteFlowStart') return runningFlow({ kind: 'cleanup', total: 3 }) as never;
      return undefined as never;
    });

    await useRemoteStore.getState().runArchiveDeleteFlow(items, 'cleanup');

    const startCalls = callSpy.mock.calls.filter(([method]) => method === 'archive.deleteFlowStart');
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]?.[1]).toEqual({ kind: 'cleanup', sessionIds: ['s1', 's2', 's3'] });
    expect(callSpy.mock.calls.filter(([method]) => method === 'session.delete')).toHaveLength(0);
    expect(useRemoteStore.getState().archiveDeleteFlow).toMatchObject({ flowId: 'flow-1', phase: 'running' });
  });

  it('清空全部不下发 sessionIds（由宿主按 live 台账解析），单条删除仍走 session.delete', async () => {
    const items = ['c1', 'c2'].map(archivedSummary);
    useRemoteStore.setState({ archivedSessions: [...items, archivedSummary('single-1')] });

    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'archive.deleteFlowStart') return runningFlow({ kind: 'clearAll', total: 2 }) as never;
      return undefined as never;
    });

    await useRemoteStore.getState().runArchiveDeleteFlow(items, 'clearAll');
    const startCalls = callSpy.mock.calls.filter(([method]) => method === 'archive.deleteFlowStart');
    expect(startCalls[0]?.[1]).toEqual({ kind: 'clearAll' });

    useMobileInteractionStateStore.getState().setRailExpanded('host-1', 'single-1', 'plan', true);
    useMobileInteractionStateStore.getState().setRailExpanded('host-other', 'single-1', 'plan', false);
    expect(await useRemoteStore.getState().deleteArchivedSession('single-1')).toBe(true);
    expect(callSpy.mock.calls.some(([method]) => method === 'session.delete')).toBe(true);
    expect(readRailOpen(useMobileInteractionStateStore.getState().railSnapshot, 'host-1', 'single-1', 'plan')).toBeUndefined();
    expect(readRailOpen(useMobileInteractionStateStore.getState().railSnapshot, 'host-other', 'single-1', 'plan')).toBe(false);
  });

  it('退出重进：refreshArchiveDeleteFlow 拉回宿主在途进度与停止钮', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'archive.deleteFlowStatus') {
        return { flow: runningFlow({ current: 14, total: 509 }), lastOutcome: null } as never;
      }
      if (method === 'archive.deleteFlowStop') return { stopped: true } as never;
      return undefined as never;
    });

    // 模拟 PWA 被杀掉后重进：store 内存态已清空
    useRemoteStore.setState({ archiveDeleteFlow: null });
    await useRemoteStore.getState().refreshArchiveDeleteFlow();
    expect(useRemoteStore.getState().archiveDeleteFlow).toMatchObject({ current: 14, total: 509, stopRequested: false });

    const stopSpy = vi.spyOn(client, 'call');
    useRemoteStore.getState().stopArchiveDeleteFlow();
    // 乐观置灰（防连点）+ 真正中止交给宿主
    expect(useRemoteStore.getState().archiveDeleteFlow?.stopRequested).toBe(true);
    expect(stopSpy.mock.calls.some(([method]) => method === 'archive.deleteFlowStop')).toBe(true);
  });

  it('收尾提示按 flowId 去重：同一流程的重复投影只弹 1 条汇总', async () => {
    const toasts: string[] = [];
    useRemoteStore.setState({
      showToast: (input) => {
        toasts.push(toastMessage(input));
      },
    });

    const status = { flow: null, lastOutcome: doneFlow({ kind: 'cleanup', total: 5, deleted: 5 }) };
    useRemoteStore.getState().applyArchiveDeleteFlowStatus(status);
    useRemoteStore.getState().applyArchiveDeleteFlowStatus(status);

    expect(toasts).toEqual(['已清理 5 个归档会话']);
    expect(useRemoteStore.getState().archiveDeleteFlow).toBeNull();
  });

  it('中止 / 部分失败的收尾文案如实汇报', async () => {
    const toasts: string[] = [];
    useRemoteStore.setState({
      showToast: (input) => {
        toasts.push(toastMessage(input));
      },
    });

    useRemoteStore.getState().applyArchiveDeleteFlowStatus({
      flow: null,
      lastOutcome: doneFlow({ flowId: 'flow-abort', total: 3, deleted: 1, aborted: true }),
    });
    useRemoteStore.getState().applyArchiveDeleteFlowStatus({
      flow: null,
      lastOutcome: doneFlow({ flowId: 'flow-partial', total: 3, deleted: 2, failed: 1 }),
    });

    expect(toasts).toEqual(['已中止：已删除 1 条，保留 2 条', '已清理 2 个，1 个删除失败']);
  });

  it('保鲜窗外的旧收尾结果不再补弹（避免旧结果突然冒出来）', () => {
    const toasts: string[] = [];
    useRemoteStore.setState({
      showToast: (input) => {
        toasts.push(toastMessage(input));
      },
    });

    useRemoteStore.getState().applyArchiveDeleteFlowStatus({
      flow: null,
      lastOutcome: doneFlow({ flowId: 'flow-stale', endedAt: Date.now() - 10 * 60_000 }),
    });

    expect(toasts).toEqual([]);
  });

  it('宿主单飞 busy（4009）→ 提示「已有批量删除在进行」', async () => {
    const items = ['b1'].map(archivedSummary);
    useRemoteStore.setState({ archivedSessions: items });
    const toasts: string[] = [];
    useRemoteStore.setState({
      showToast: (input) => {
        toasts.push(toastMessage(input));
      },
    });
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'archive.deleteFlowStart') throw new RpcError(4009, 'archive_delete_flow_busy');
      return undefined as never;
    });

    await useRemoteStore.getState().runArchiveDeleteFlow(items, 'manual');

    expect(toasts).toEqual(['已有批量删除在进行，请等待其完成或先停止']);
    expect(useRemoteStore.getState().archiveDeleteFlow).toBeNull();
  });

  it('旧桌面（-32601）回落到端内循环：逐条删除 + 收尾统一汇总', async () => {
    const items = ['f1', 'f2', 'f3'].map(archivedSummary);
    useRemoteStore.setState({ archivedSessions: items });
    const toasts: string[] = [];
    useRemoteStore.setState({
      showToast: (input) => {
        toasts.push(toastMessage(input));
      },
    });
    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'archive.deleteFlowStart') throw new RpcError(-32601, 'method_not_found');
      if (method === 'session.delete' && (params as { sessionId?: string })?.sessionId === 'f2') {
        throw new Error('delete failed');
      }
      if (method === 'session.listArchived') return [items[1]] as never;
      return undefined as never;
    });

    await useRemoteStore.getState().runArchiveDeleteFlow(items, 'manual');

    expect(callSpy.mock.calls.filter(([method]) => method === 'session.delete')).toHaveLength(3);
    expect(toasts).toEqual(['已清理 2 个，1 个删除失败']);
    expect(useRemoteStore.getState().archiveDeleteFlow).toBeNull();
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

  it('unpair 立即复位投影（换主机后不残留旧主机的进度横幅）', () => {
    useRemoteStore.setState({ archiveDeleteFlow: runningFlow() });
    useRemoteStore.getState().unpair();
    expect(useRemoteStore.getState().archiveDeleteFlow).toBeNull();
  });
});
