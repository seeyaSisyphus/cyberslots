/**
 * @vitest-environment jsdom
 *
 * xagentRemoteActions + useMobileXAgentBridge 规格单测：
 * - `xagent.askReturnReady` / `xagent.tasksChanged` 事件水合与清空边界；
 * - `dispatchReturn` 并发防重入、`no_pending` 兜底清空、失败返回 false；
 * - `cancelTask` 剥离 `xagent:` 前缀后下发 `xagent.cancel`；
 * - `useMobileXAgentBridge` 4s 节流 + 8s 心跳 + 清空/暂停/卸载发 false + runtimeAskCount 自动水合。
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { XAgentReturnMode, XAgentTaskPublicView } from '@shared/xagent';
import {
  beginMobileXAgentDigestSync,
  clearMobileXAgentAskReturn,
  commitMobileXAgentDigestSnapshot,
  finishMobileXAgentDigestSync,
  handleXAgentRemoteEvent,
  mergeMobileXAgentSignals,
  registerXAgentRpcTransport,
  resetMobileXAgentStore,
  useMobileXAgentStore,
} from './xagentRemoteActions';
import {
  useMobileXAgentBridge,
  useMobileXAgentComposerPresence,
} from '../hooks/useMobileXAgentComposerPresence';

const SID = 'sess-mob-xagent';

function makeTask(id: string, status: XAgentTaskPublicView['status'], extra: Partial<XAgentTaskPublicView> = {}): XAgentTaskPublicView {
  return {
    taskId: id,
    parentSessionId: SID,
    engine: 'claude',
    access: 'shared',
    status,
    startedAt: 1000,
    updatedAt: 2000,
    elapsedMs: 1000,
    ...extra,
  };
}

let roots: Array<{ root: Root; el: HTMLElement }> = [];

afterEach(() => {
  for (const { root, el } of roots.splice(0)) {
    act(() => root.unmount());
    el.remove();
  }
  registerXAgentRpcTransport(null);
  resetMobileXAgentStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

beforeEach(() => {
  resetMobileXAgentStore();
});

describe('xagentRemoteActions & useMobileXAgentBridge', () => {
  it('handleXAgentRemoteEvent 水合 askReturnReady 并在 tasksChanged 无终态任务时清空', () => {
    const handled1 = handleXAgentRemoteEvent('xagent.askReturnReady', {
      parentSessionId: SID,
      tasks: [
        makeTask('t1', 'completed'),
        makeTask('t2', 'failed', { returnedToParent: true }),
        makeTask('t3', 'running'),
      ],
    });
    expect(handled1).toBe(true);
    expect(useMobileXAgentStore.getState().askReturn[SID]?.map((t) => t.taskId)).toEqual(['t1']);

    // 还留有未回传终态任务时保留
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: SID,
      tasks: [makeTask('t1', 'completed'), makeTask('t4', 'running')],
    });
    expect(useMobileXAgentStore.getState().askReturn[SID]?.map((t) => t.taskId)).toEqual(['t1']);

    // 全部清理或已回传后清空
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: SID,
      tasks: [makeTask('t4', 'running')],
    });
    expect(useMobileXAgentStore.getState().askReturn[SID]).toBeUndefined();

    // 无关事件返回 false
    expect(handleXAgentRemoteEvent('session.updated', { sessionId: SID })).toBe(false);
  });

  it('dispatchReturn 成功清空、防并发重入、失败返回 false 且可 clear', async () => {
    let resolveRpc!: (val: unknown) => void;
    const callMock = vi.fn().mockImplementation(
      () =>
        new Promise((res) => {
          resolveRpc = res;
        }),
    );
    registerXAgentRpcTransport({ call: callMock });
    useMobileXAgentStore.getState().setAskReturn(SID, [makeTask('t1', 'completed')]);

    const p1 = useMobileXAgentStore.getState().dispatchReturn(SID);
    const p2 = useMobileXAgentStore.getState().dispatchReturn(SID);
    expect(useMobileXAgentStore.getState().dispatching[SID]).toBe(true);
    expect(callMock).toHaveBeenCalledTimes(1);
    expect(callMock).toHaveBeenCalledWith('xagent.dispatchReturn', { sessionId: SID }, 60_000);

    // 并发调用被拦截直接 false
    expect(await p2).toBe(false);

    resolveRpc({ dispatched: true, count: 1 });
    expect(await p1).toBe(true);
    expect(useMobileXAgentStore.getState().askReturn[SID]).toBeUndefined();
    expect(useMobileXAgentStore.getState().dispatching[SID]).toBeUndefined();

    // 失败场景保留 askReturn 并返回 false
    useMobileXAgentStore.getState().setAskReturn(SID, [makeTask('t2', 'completed')]);
    callMock.mockResolvedValueOnce({ dispatched: false, reason: 'parent_busy' });
    expect(await useMobileXAgentStore.getState().dispatchReturn(SID)).toBe(false);
    expect(useMobileXAgentStore.getState().askReturn[SID]).toHaveLength(1);

    clearMobileXAgentAskReturn(SID);
    expect(useMobileXAgentStore.getState().askReturn[SID]).toBeUndefined();
  });

  it('cancelTask 自动剥离 xagent: 前缀并发送 xagent.cancel', async () => {
    const callMock = vi.fn().mockResolvedValue({ cancelled: true });
    registerXAgentRpcTransport({ call: callMock });

    const ok = await useMobileXAgentStore.getState().cancelTask(SID, 'xagent:task-99');
    expect(ok).toBe(true);
    expect(callMock).toHaveBeenCalledWith('xagent.cancel', { sessionId: SID, taskId: 'task-99' }, 30_000);
  });

  it('useMobileXAgentComposerPresence 按 4s 节流、8s 心跳并随清空/卸载发 false', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const callMock = vi.fn().mockResolvedValue({ ok: true });
    registerXAgentRpcTransport({ call: callMock });

    function Probe({ text, hasDraft, paused }: { text: string; hasDraft: boolean; paused: boolean }): null {
      useMobileXAgentComposerPresence(SID, text, hasDraft, paused);
      return null;
    }

    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    roots.push({ root, el });

    act(() => {
      root.render(<Probe text="a" hasDraft paused={false} />);
    });
    expect(callMock).toHaveBeenCalledWith('xagent.composerPresence', { sessionId: SID, active: true });

    // 4s 节流窗内不重复发
    vi.advanceTimersByTime(1500);
    act(() => {
      root.render(<Probe text="ab" hasDraft paused={false} />);
    });
    expect(callMock).toHaveBeenCalledTimes(1);

    // 8s 心跳触发续期
    vi.advanceTimersByTime(8000);
    expect(callMock).toHaveBeenCalledTimes(2);
    expect(callMock).toHaveBeenLastCalledWith('xagent.composerPresence', { sessionId: SID, active: true });

    // 清空草稿发 false
    act(() => {
      root.render(<Probe text="" hasDraft={false} paused={false} />);
    });
    expect(callMock).toHaveBeenCalledTimes(3);
    expect(callMock).toHaveBeenLastCalledWith('xagent.composerPresence', { sessionId: SID, active: false });

    // 再次激活并卸载 → 发 false
    vi.advanceTimersByTime(5000);
    act(() => {
      root.render(<Probe text="z" hasDraft paused={false} />);
    });
    expect(callMock).toHaveBeenCalledTimes(4);
    act(() => {
      root.unmount();
    });
    roots = [];
    el.remove();
    expect(callMock).toHaveBeenLastCalledWith('xagent.composerPresence', { sessionId: SID, active: false });
  });

  it('useMobileXAgentBridge 根据 runtimeAskCount 水合 xagent.tasks 并返回 askReturnCount', async () => {
    const callMock = vi.fn().mockImplementation((method: string) => {
      if (method === 'xagent.tasks') {
        return Promise.resolve({
          tasks: [makeTask('t1', 'completed'), makeTask('t2', 'failed')],
        });
      }
      return Promise.resolve({ ok: true });
    });
    registerXAgentRpcTransport({ call: callMock });

    let latest!: ReturnType<typeof useMobileXAgentBridge>;
    function Probe({ runtimeAskCount, mode }: { runtimeAskCount?: number; mode?: XAgentReturnMode }): null {
      latest = useMobileXAgentBridge({
        sessionId: SID,
        text: '',
        hasDraft: false,
        paused: false,
        runtimeAskCount,
        defaultReturnMode: mode,
      });
      return null;
    }

    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    roots.push({ root, el });

    await act(async () => {
      root.render(<Probe runtimeAskCount={1} mode="always" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(callMock).toHaveBeenCalledWith('xagent.tasks', { sessionId: SID });
    expect(latest.askReturnCount).toBe(2);
    expect(useMobileXAgentStore.getState().askReturn[SID]).toHaveLength(2);
  });

  it('即使无 askReturn，xagent.tasksChanged 仍同步 parentSignals 且 mergeMobileXAgentSignals 兼容冷启动与实时合并', () => {
    expect(
      handleXAgentRemoteEvent('xagent.tasksChanged', {
        parentSessionId: SID,
        tasks: [makeTask('t-run', 'running', { startedAt: 1000, updatedAt: 3500 })],
      }),
    ).toBe(true);
    expect(useMobileXAgentStore.getState().parentSignals[SID]).toEqual({ activeAt: 3500, active: true });
    expect(useMobileXAgentStore.getState().askReturn[SID]).toBeUndefined();

    const merged = mergeMobileXAgentSignals(
      {
        cold: { xagentAt: 4000, bgActive: true },
        bgOnlyNewDesktop: { xagentAt: 4100, bgActive: true, xagentActive: false },
        [SID]: { xagentAt: 2000, bgActive: false },
      },
      useMobileXAgentStore.getState().parentSignals,
    );
    expect(merged.cold).toEqual({ activeAt: 4000, active: true });
    expect(merged.bgOnlyNewDesktop).toEqual({ activeAt: 4100, active: false });
    expect(merged[SID]).toEqual({ activeAt: 3500, active: true });
  });

  it('commitMobileXAgentDigestSnapshot 精确收敛断线期残留的 active:true 并裁剪已归档/删除父会话', () => {
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: SID,
      tasks: [makeTask('t-run', 'running', { startedAt: 1000, updatedAt: 3500 })],
    });
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: 's-archived',
      tasks: [makeTask('t-arch', 'running', { parentSessionId: 's-archived', startedAt: 1000, updatedAt: 2500 })],
    });
    useMobileXAgentStore.getState().setAskReturn('s-archived', [
      makeTask('t-arch-done', 'completed', { parentSessionId: 's-archived' }),
    ]);

    const seq = beginMobileXAgentDigestSync();
    const committed = commitMobileXAgentDigestSnapshot(seq, [
      { id: SID, xagentActive: false, xagentAt: 4200 },
      { id: 's-bg-only', bgActive: true, xagentActive: false, xagentAt: 3000 },
    ]);
    finishMobileXAgentDigestSync(seq);

    expect(committed?.[SID]?.xagentActive).toBe(false);
    expect(useMobileXAgentStore.getState().parentSignals[SID]).toEqual({ activeAt: 4200, active: false });
    expect(useMobileXAgentStore.getState().parentSignals['s-bg-only']).toEqual({ activeAt: 3000, active: false });
    expect(useMobileXAgentStore.getState().parentSignals['s-archived']).toBeUndefined();
    expect(useMobileXAgentStore.getState().askReturn['s-archived']).toBeUndefined();
  });

  it('快照在途期间收到 live push：pinned 会话保留 live，其他会话正常按快照收敛', () => {
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: 's-other',
      tasks: [makeTask('t-o', 'running', { parentSessionId: 's-other', startedAt: 1000, updatedAt: 2000 })],
    });

    const seq = beginMobileXAgentDigestSync();
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: SID,
      tasks: [makeTask('t-done', 'completed', { startedAt: 1000, updatedAt: 5000, endedAt: 5000 })],
    });

    const committed = commitMobileXAgentDigestSnapshot(seq, [
      { id: SID, bgActive: true, xagentActive: true, xagentAt: 1500 },
      { id: 's-other', xagentActive: false, xagentAt: 2500 },
    ]);
    finishMobileXAgentDigestSync(seq);

    expect(useMobileXAgentStore.getState().parentSignals[SID]).toEqual({ activeAt: 5000, active: false });
    expect(committed?.[SID]?.xagentActive).toBe(false);
    expect(committed?.[SID]?.bgActive).toBeUndefined();
    expect(useMobileXAgentStore.getState().parentSignals['s-other']).toEqual({ activeAt: 2500, active: false });
  });

  it('老桌面缺省 xagentActive 时不猜 false，走 xagent.tasks 补拉；不支持时不制造假 idle', async () => {
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: SID,
      tasks: [makeTask('t-run', 'running', { startedAt: 1000, updatedAt: 3500 })],
    });
    const callMock = vi.fn().mockResolvedValue({
      tasks: [makeTask('t-run', 'completed', { startedAt: 1000, updatedAt: 4800, endedAt: 4800 })],
    });
    registerXAgentRpcTransport({ call: callMock });

    const seq1 = beginMobileXAgentDigestSync();
    commitMobileXAgentDigestSnapshot(seq1, [{ id: SID, bgActive: false, xagentAt: 3500 }]);
    finishMobileXAgentDigestSync(seq1);

    // 同步阶段未直接翻成 false，而是触发 xagent.tasks 对账
    expect(useMobileXAgentStore.getState().parentSignals[SID]?.active).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(callMock).toHaveBeenCalledWith('xagent.tasks', { sessionId: SID });
    expect(useMobileXAgentStore.getState().parentSignals[SID]).toEqual({ activeAt: 4800, active: false });

    // 老桌面 xagent.tasks 抛错（-32601）时保留当前实时信号
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: 's-old',
      tasks: [makeTask('t-old', 'running', { parentSessionId: 's-old', startedAt: 1000, updatedAt: 3500 })],
    });
    callMock.mockRejectedValueOnce(new Error('method_not_found'));
    const seq2 = beginMobileXAgentDigestSync();
    commitMobileXAgentDigestSnapshot(seq2, [{ id: 's-old', bgActive: false, xagentAt: 3500 }]);
    finishMobileXAgentDigestSync(seq2);
    await Promise.resolve();
    await Promise.resolve();
    expect(useMobileXAgentStore.getState().parentSignals['s-old']?.active).toBe(true);
  });

  it('reset() 使旧在途 xagent.tasks 回包作废且不影响新一轮水合，空 askReturnReady 具备清空语义', async () => {
    const resolvers: Array<(v: unknown) => void> = [];
    const callMock = vi.fn().mockImplementation(
      () => new Promise((res) => { resolvers.push(res); }),
    );
    registerXAgentRpcTransport({ call: callMock });

    const p1 = useMobileXAgentStore.getState().hydrateAskReturn(SID, true);
    resetMobileXAgentStore();
    const p2 = useMobileXAgentStore.getState().hydrateAskReturn(SID, true);
    expect(callMock).toHaveBeenCalledTimes(2);

    // 旧在途回包先到：不得写回 store，也不得删掉第二轮在途句柄
    resolvers[0]!({ tasks: [makeTask('stale-t', 'completed')] });
    await p1;
    expect(useMobileXAgentStore.getState().askReturn[SID]).toBeUndefined();

    // 若第二轮仍在途，再次调用同会话水合应复用 p2（未被 p1 finally 误删，不发第 3 次 RPC）
    const p2Dup = useMobileXAgentStore.getState().hydrateAskReturn(SID, true);
    expect(callMock).toHaveBeenCalledTimes(2);

    resolvers[1]!({ tasks: [makeTask('fresh-t', 'completed')] });
    await Promise.all([p2, p2Dup]);
    expect(useMobileXAgentStore.getState().askReturn[SID]?.map((t) => t.taskId)).toEqual(['fresh-t']);

    // 空 askReturnReady 快照应清空既有 askReturn
    handleXAgentRemoteEvent('xagent.askReturnReady', { parentSessionId: SID, tasks: [] });
    expect(useMobileXAgentStore.getState().askReturn[SID]).toBeUndefined();
  });
});
