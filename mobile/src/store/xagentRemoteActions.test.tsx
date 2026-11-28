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

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import type { XAgentReturnMode, XAgentTaskPublicView } from '@shared/xagent';
import { useRemoteStore } from './remoteStore';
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
  useRemoteStore.setState({ runtimeBySession: {}, ctxOverflowDismissed: {} });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

beforeEach(() => {
  resetMobileXAgentStore();
  useRemoteStore.setState({ runtimeBySession: {}, ctxOverflowDismissed: {} });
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

  it('always 降级态进入会话时不抹除既有 askReturn 横幅，且按 xagent.tasks 对账', async () => {
    const { useMobileXAgentBridge } = await import('../hooks/useMobileXAgentComposerPresence');
    const { createRoot } = await import('react-dom/client');
    const { act } = await import('react');
    const React = await import('react');

    handleXAgentRemoteEvent('xagent.askReturnReady', {
      parentSessionId: SID,
      tasks: [makeTask('t-degraded', 'completed')],
    });
    const callMock = vi.fn().mockResolvedValue({
      tasks: [makeTask('t-degraded', 'completed')],
    });
    registerXAgentRpcTransport({ call: callMock });

    let latestCount = -1;
    function Probe({
      mode,
      runtimeAskCount,
      paused = false,
    }: {
      mode: 'always' | 'off';
      runtimeAskCount?: number;
      paused?: boolean;
    }) {
      const bridge = useMobileXAgentBridge({
        sessionId: SID,
        text: '',
        hasDraft: false,
        paused,
        runtimeAskCount,
        defaultReturnMode: mode,
      });
      latestCount = bridge.askReturnCount;
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(Probe, { mode: 'always', runtimeAskCount: 1 }));
      });
      expect(callMock).toHaveBeenCalledWith('xagent.tasks', { sessionId: SID });
      expect(useMobileXAgentStore.getState().askReturn[SID]?.map((t) => t.taskId)).toEqual(['t-degraded']);
      expect(latestCount).toBe(1);

      // 权威空 askReturnReady 到达（即使陈旧 runtimeAskCount 尚未归零）：立即归零且重跑 effect 不复活旧横幅
      callMock.mockClear();
      await act(async () => {
        handleXAgentRemoteEvent('xagent.askReturnReady', { parentSessionId: SID, tasks: [] });
      });
      expect(useMobileXAgentStore.getState().askReturn[SID]).toBeUndefined();
      expect(latestCount).toBe(0);

      await act(async () => {
        root.render(React.createElement(Probe, { mode: 'always', runtimeAskCount: 1, paused: true }));
      });
      await act(async () => {
        root.render(React.createElement(Probe, { mode: 'always', runtimeAskCount: 1, paused: false }));
      });
      expect(callMock).not.toHaveBeenCalled();
      expect(latestCount).toBe(0);

      // runtimeAskCount 归零后复位 askCleared；随后再次收到 fresh runtimeAskCount=1 可正常水合
      await act(async () => {
        root.render(React.createElement(Probe, { mode: 'always', runtimeAskCount: 0 }));
      });
      await act(async () => {
        root.render(React.createElement(Probe, { mode: 'always', runtimeAskCount: 1 }));
      });
      expect(callMock).toHaveBeenCalledWith('xagent.tasks', { sessionId: SID });
      expect(latestCount).toBe(1);

      // 切到 off 模式即使 runtimeAskCount 仍残留 >0 也必须彻底归零不穿透
      await act(async () => {
        root.render(React.createElement(Probe, { mode: 'off', runtimeAskCount: 2 }));
      });
      expect(useMobileXAgentStore.getState().askReturn[SID]).toBeUndefined();
      expect(latestCount).toBe(0);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it('askCleared 在页面卸载回首页或断线重连跨越 1→0→1 后按 runtime 推送/新拉取自动复位，不永久吞掉后续降级横幅', async () => {
    const {
      acceptRuntimeSnapshot,
      foldMobileRuntimePush,
      foldMobileUsagePush,
      getRuntimePushGen,
      resetMobileRuntimeCursors,
    } = await import('./remoteRuntimePush');
    const { useMobileXAgentBridge } = await import('../hooks/useMobileXAgentComposerPresence');
    const { createRoot } = await import('react-dom/client');
    const { act } = await import('react');
    const React = await import('react');

    resetMobileRuntimeCursors();
    const callMock = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'xagent.dispatchReturn') return { dispatched: true, count: 1 };
      return { tasks: [makeTask('t-next', 'completed')] };
    });
    registerXAgentRpcTransport({ call: callMock });

    // Path A: 点发送置 askCleared -> 立即卸载页面（退回首页）-> 桌面 session.runtime 归零到达 -> askCleared 自动清零
    useMobileXAgentStore.getState().setAskReturn(SID, [makeTask('t-1', 'completed')]);
    expect(await useMobileXAgentStore.getState().dispatchReturn(SID)).toBe(true);
    expect(useMobileXAgentStore.getState().askCleared[SID]).toBeTypeOf('number');

    // usage.update（携带旧 xagentAskReturnCount=1）不得误解 askCleared
    const prevRt = {
      models: { current: 'm1', available: ['m1'] },
      modes: { current: 'default' as const, available: ['default' as const], planMode: false },
      xagentAskReturnCount: 1,
    };
    const usageFolded = foldMobileUsagePush({ sessionId: SID, used: 100, size: 1000 }, prevRt);
    expect(usageFolded).toBeDefined();
    expect(acceptRuntimeSnapshot(SID, usageFolded!.merged)).toBe(true);
    await Promise.resolve();
    expect(useMobileXAgentStore.getState().askCleared[SID]).toBeTypeOf('number');

    // 未挂载页面期间收到归零 session.runtime 推送 -> 微任务后立刻复位 askCleared
    foldMobileRuntimePush(
      {
        sessionId: SID,
        runtime: {
          models: { current: 'm1', available: ['m1'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        },
      },
      prevRt,
    );
    await Promise.resolve();
    expect(useMobileXAgentStore.getState().askCleared[SID]).toBeUndefined();

    // Path B: 停留在页但断线跨越 1→0→1（手机从未收到 0）：清空之后重新拉取 session.getRuntime(1) 自动复位并触发水合
    let latestCount = -1;
    function Probe({ runtimeAskCount }: { runtimeAskCount?: number }) {
      const bridge = useMobileXAgentBridge({
        sessionId: SID,
        text: '',
        hasDraft: false,
        paused: false,
        runtimeAskCount,
        defaultReturnMode: 'always',
      });
      latestCount = bridge.askReturnCount;
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      const staleGenBeforeClear = getRuntimePushGen(SID);
      await act(async () => {
        handleXAgentRemoteEvent('xagent.askReturnReady', { parentSessionId: SID, tasks: [] });
        root.render(React.createElement(Probe, { runtimeAskCount: 1 }));
      });
      expect(latestCount).toBe(0);
      callMock.mockClear();

      // 清空前已发出的陈旧 getRuntime(1) 被拒绝，不复位 askCleared
      expect(
        acceptRuntimeSnapshot(
          SID,
          { ...prevRt, xagentAskReturnCount: 1 },
          { expectedPushGen: staleGenBeforeClear },
        ),
      ).toBe(false);
      expect(useMobileXAgentStore.getState().askCleared[SID]).toBeTypeOf('number');

      // 断线重连后发起的新 session.getRuntime(1) 命中最新 pushGen -> 复位 askCleared 并立即触发 useEffect 水合
      const freshGen = getRuntimePushGen(SID);
      await act(async () => {
        expect(
          acceptRuntimeSnapshot(
            SID,
            { ...prevRt, producerEpoch: 1, runtimeSeq: 10, xagentAskReturnCount: 1 },
            { expectedPushGen: freshGen },
          ),
        ).toBe(true);
      });
      expect(useMobileXAgentStore.getState().askCleared[SID]).toBeUndefined();
      expect(callMock).toHaveBeenCalledWith('xagent.tasks', { sessionId: SID });
      expect(latestCount).toBe(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      resetMobileRuntimeCursors();
    }
  });

  it('ask 模式停留页面收到空 askReturnReady（无论 runtimeAskCount 为 0 或 1→0）均稳定归零且不重拉复活，新任务到达后正常重现', async () => {
    const { resetMobileRuntimeCursors } = await import('./remoteRuntimePush');
    const { useMobileXAgentBridge } = await import('../hooks/useMobileXAgentComposerPresence');
    const { createRoot } = await import('react-dom/client');
    const { act } = await import('react');
    const React = await import('react');

    resetMobileRuntimeCursors();
    let serverTasks = [makeTask('t-ask-1', 'completed')];
    const callMock = vi.fn().mockImplementation(async () => ({ tasks: serverTasks }));
    registerXAgentRpcTransport({ call: callMock });

    const baseRt = {
      models: { current: 'm1', available: ['m1'] },
      modes: { current: 'default' as const, available: ['default' as const], planMode: false },
    };

    let latestCount = -1;
    function AskProbe() {
      const runtimeAskCount = useRemoteStore((s) => s.runtimeBySession[SID]?.xagentAskReturnCount);
      const bridge = useMobileXAgentBridge({
        sessionId: SID,
        text: '',
        hasDraft: false,
        paused: false,
        runtimeAskCount,
        defaultReturnMode: 'ask',
      });
      latestCount = bridge.askReturnCount;
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      // 1) 初次进入 ask 会话（runtimeAskCount=1）水合展示横幅
      useRemoteStore.setState({
        runtimeBySession: { [SID]: { ...baseRt, xagentAskReturnCount: 1 } },
      });
      await act(async () => {
        root.render(React.createElement(AskProbe));
      });
      expect(callMock).toHaveBeenCalledTimes(1);
      expect(latestCount).toBe(1);

      // 2) 用户发新消息 -> 收到空 askReturnReady([]) + 真实 remoteStore.handleEvent('session.runtime')(0)：
      // 经微任务协同复位 askCleared 且无跨 store 撕裂读，横幅稳定归 0、绝不重拉 xagent.tasks 复活
      callMock.mockClear();
      await act(async () => {
        handleXAgentRemoteEvent('xagent.askReturnReady', { parentSessionId: SID, tasks: [] });
      });
      expect(latestCount).toBe(0);
      expect(callMock).not.toHaveBeenCalled();

      await act(async () => {
        useRemoteStore.getState().handleEvent('session.runtime', {
          sessionId: SID,
          runtime: baseRt,
        });
      });
      expect(useMobileXAgentStore.getState().askCleared[SID]).toBeUndefined();
      expect(latestCount).toBe(0);
      expect(useMobileXAgentStore.getState().askReturn[SID]).toBeUndefined();
      expect(callMock).not.toHaveBeenCalled();

      // 3) 即使初始 runtimeAskCount 本就为 0（如旧桌面），收到空 askReturnReady([]) 后仍稳定归 0 不复活
      await act(async () => {
        handleXAgentRemoteEvent('xagent.askReturnReady', { parentSessionId: SID, tasks: [makeTask('t-ask-1', 'completed')] });
      });
      expect(latestCount).toBe(1);
      callMock.mockClear();
      await act(async () => {
        handleXAgentRemoteEvent('xagent.askReturnReady', { parentSessionId: SID, tasks: [] });
      });
      expect(latestCount).toBe(0);
      expect(callMock).not.toHaveBeenCalled();

      // 4) 后续新任务完成（经真实 session.runtime 推送 runtimeAskCount: 0 → 2）正常水合并重现横幅
      serverTasks = [makeTask('t-ask-1', 'completed'), makeTask('t-ask-2', 'completed')];
      await act(async () => {
        useRemoteStore.getState().handleEvent('session.runtime', {
          sessionId: SID,
          runtime: { ...baseRt, xagentAskReturnCount: 2 },
        });
      });
      expect(callMock).toHaveBeenCalledWith('xagent.tasks', { sessionId: SID });
      expect(latestCount).toBe(2);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      resetMobileRuntimeCursors();
    }
  });

  it('P1-3 & P1-4：ask 消隐后返页重进遵循 askPendingCount=0 不复活；本地克隆/同序 Swarm setRuntime 不误清 askCleared', async () => {
    const {
      acceptRuntimeSnapshot,
      getRuntimePushGen,
      resetMobileRuntimeCursors,
    } = await import('./remoteRuntimePush');
    const { useMobileXAgentBridge } = await import('../hooks/useMobileXAgentComposerPresence');

    resetMobileRuntimeCursors();
    let askPendingCount: number | undefined = 0;
    const callMock = vi.fn().mockImplementation(async () => ({
      tasks: [makeTask('t-dismissed', 'completed')],
      ...(askPendingCount !== undefined ? { askPendingCount } : {}),
    }));
    registerXAgentRpcTransport({ call: callMock });

    const baseRt = {
      models: { current: 'm1', available: ['m1', 'm2'] },
      modes: { current: 'default' as const, available: ['default' as const], planMode: false },
    };

    let latestCount = -1;
    function BridgeProbe({ mode }: { mode: XAgentReturnMode }) {
      const runtimeAskCount = useRemoteStore((s) => s.runtimeBySession[SID]?.xagentAskReturnCount);
      const bridge = useMobileXAgentBridge({
        sessionId: SID,
        text: '',
        hasDraft: false,
        paused: false,
        runtimeAskCount,
        defaultReturnMode: mode,
      });
      latestCount = bridge.askReturnCount;
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push({ root, el: host });
    try {
      // 1) P1-3：ask 模式新回合消隐后退出重进，服务端返回 askPendingCount=0 -> 绝不复活横幅
      await act(async () => {
        root.render(React.createElement(BridgeProbe, { mode: 'ask' }));
      });
      expect(callMock).toHaveBeenCalledWith('xagent.tasks', { sessionId: SID });
      expect(latestCount).toBe(0);
      expect(useMobileXAgentStore.getState().askReturn[SID]).toBeUndefined();

      // 旧桌面缺省 askPendingCount 时仍兼容按 tasks 水合
      askPendingCount = undefined;
      await act(async () => {
        root.unmount();
      });
      roots.pop();
      const root2 = createRoot(host);
      roots.push({ root: root2, el: host });
      await act(async () => {
        root2.render(React.createElement(BridgeProbe, { mode: 'ask' }));
      });
      expect(latestCount).toBe(1);

      // 2) P1-4：先写入带序 runtime(seq=5, xagentAskReturnCount=1)，再权威清空置 askCleared
      await act(async () => {
        useRemoteStore.getState().handleEvent('session.runtime', {
          sessionId: SID,
          producerEpoch: 1,
          runtimeSeq: 5,
          runtime: { ...baseRt, xagentAskReturnCount: 1 },
        });
        handleXAgentRemoteEvent('xagent.askReturnReady', { parentSessionId: SID, tasks: [] });
      });
      expect(useMobileXAgentStore.getState().askCleared[SID]).toBeTypeOf('number');
      expect(latestCount).toBe(0);
      callMock.mockClear();

      // 无 expectedPushGen 的本地乐观克隆（如 SessionToolbar 切模型 / Tower 刷新）携带旧 count=1 -> 不得误清 askCleared
      const curRt = useRemoteStore.getState().runtimeBySession[SID]!;
      await act(async () => {
        useRemoteStore.getState().setRuntime(SID, { ...curRt, models: { current: 'm2', available: ['m1', 'm2'] } });
      });
      expect(useMobileXAgentStore.getState().askCleared[SID]).toBeTypeOf('number');
      expect(latestCount).toBe(0);
      expect(callMock).not.toHaveBeenCalled();

      // 带 expectedPushGen 但未推进 runtimeSeq 的同序本地克隆（如 SessionPage Swarm 刷新）-> cursorAdvanced=false，不得误清 askCleared
      const genAfterClear = getRuntimePushGen(SID);
      await act(async () => {
        expect(
          acceptRuntimeSnapshot(
            SID,
            { ...curRt, producerEpoch: 1, runtimeSeq: 5, xagentAskReturnCount: 1 },
            { expectedPushGen: genAfterClear },
          ),
        ).toBe(true);
      });
      expect(useMobileXAgentStore.getState().askCleared[SID]).toBeTypeOf('number');
      expect(latestCount).toBe(0);
      expect(callMock).not.toHaveBeenCalled();

      // 真正断线重连拉取到推进序号的新 getRuntime(seq=6, xagentAskReturnCount=1) -> 正常复位 askCleared 并水合
      askPendingCount = 1;
      await act(async () => {
        useRemoteStore.getState().setRuntime(
          SID,
          { ...baseRt, producerEpoch: 1, runtimeSeq: 6, xagentAskReturnCount: 1 },
          { expectedPushGen: genAfterClear },
        );
      });
      expect(useMobileXAgentStore.getState().askCleared[SID]).toBeUndefined();
      expect(callMock).toHaveBeenCalledWith('xagent.tasks', { sessionId: SID });
      expect(latestCount).toBe(1);
    } finally {
      for (const item of roots.splice(0)) {
        await act(async () => {
          item.root.unmount();
        });
      }
      host.remove();
      resetMobileRuntimeCursors();
    }
  });
});
