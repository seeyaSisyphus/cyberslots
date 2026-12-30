/**
 * @vitest-environment jsdom
 *
 * `refreshDigests` 代次守卫、在途 XAgent 实时推送 pin 防竞态及归档/解绑清理回归。
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionDigest, SessionSummary } from '../rpc/protocol';
import { useBackgroundRunningIds } from '../hooks/useBackgroundRunningIds';
import { resetRefreshGate } from './remoteRefreshGate';
import { client, useRemoteStore } from './remoteStore';
import {
  handleXAgentRemoteEvent,
  resetMobileXAgentStore,
  useMobileXAgentStore,
} from './xagentRemoteActions';

function summary(id: string): SessionSummary {
  return {
    id,
    engine: 'claude',
    title: `会话 ${id}`,
    cwd: '/workspace/cyberslots',
    status: 'idle',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: 1_700_000_000_000,
  } as SessionSummary;
}

function readBgRunningIds(): string[] {
  let latest: ReadonlySet<string> = new Set();
  function Probe(): null {
    latest = useBackgroundRunningIds();
    return null;
  }
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root: Root = createRoot(el);
  act(() => {
    root.render(React.createElement(Probe));
  });
  act(() => {
    root.unmount();
  });
  el.remove();
  return [...latest].sort();
}

beforeEach(() => {
  vi.restoreAllMocks();
  // 刷新闸（单飞 + 2s 冷却）是模块级状态：用例间必须归零，否则后续用例拿不到真实 RPC。
  resetRefreshGate();
  resetMobileXAgentStore();
  useRemoteStore.setState({
    sessions: [],
    archivedSessions: [],
    digests: {},
    dispatching: {},
    toast: null,
    showToast: vi.fn(),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetMobileXAgentStore();
});

describe('remoteStore.refreshDigests · 代次守卫与 XAgent 快照对账', () => {
  it('★ 两个并发 session.digests 逆序返回：旧回包被丢弃，bgActive:true 与 active:true 不得复活', async () => {
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: 's1',
      tasks: [
        {
          taskId: 't1',
          parentSessionId: 's1',
          engine: 'claude',
          access: 'shared',
          status: 'running',
          startedAt: 1000,
          updatedAt: 2000,
          elapsedMs: 1000,
        },
      ],
    });

    const resolvers: Array<(v: SessionDigest[]) => void> = [];
    vi.spyOn(client, 'call').mockImplementation(
      () => new Promise((resolve) => resolvers.push(resolve as (v: SessionDigest[]) => void)) as never,
    );

    // 常态刷新是单飞（第二个调用复用第一个在途 Promise），要造「两个并发回包」必须 force。
    const reqOld = useRemoteStore.getState().refreshDigests(true);
    const reqNew = useRemoteStore.getState().refreshDigests(true);
    // 刷新闸把 run 推迟到微任务执行，先让两发 RPC 真正出队，resolver 才存在。
    await Promise.resolve();

    // 后发先回：已彻底完成（xagentActive: false，无 bgActive）
    resolvers[1]!([{ id: 's1', xagentActive: false, xagentAt: 5000 }]);
    await reqNew;
    expect(useRemoteStore.getState().digests.s1).toEqual({ id: 's1', xagentActive: false, xagentAt: 5000 });
    expect(useMobileXAgentStore.getState().parentSignals.s1).toEqual({ activeAt: 5000, active: false });
    expect(readBgRunningIds()).toEqual([]);

    // 先发后回：旧快照仍带 bgActive:true 与 xagentActive:true → 必须整体丢弃
    resolvers[0]!([{ id: 's1', bgActive: true, xagentActive: true, xagentAt: 2000 }]);
    await reqOld;
    expect(useRemoteStore.getState().digests.s1).toEqual({ id: 's1', xagentActive: false, xagentAt: 5000 });
    expect(useMobileXAgentStore.getState().parentSignals.s1).toEqual({ activeAt: 5000, active: false });
    expect(readBgRunningIds()).toEqual([]);
  });

  it('★ RPC 在途期间收到 live terminal：pinned 会话以 live 为准，旧 running 快照不得复活运行态', async () => {
    useRemoteStore.setState({
      digests: { s1: { id: 's1', bgActive: true, xagentActive: true, xagentAt: 2000 } },
    });
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: 's1',
      tasks: [
        {
          taskId: 't1',
          parentSessionId: 's1',
          engine: 'claude',
          access: 'shared',
          status: 'running',
          startedAt: 1000,
          updatedAt: 2000,
          elapsedMs: 1000,
        },
      ],
    });

    let resolveRpc!: (v: SessionDigest[]) => void;
    vi.spyOn(client, 'call').mockImplementation(
      () => new Promise((resolve) => { resolveRpc = resolve as (v: SessionDigest[]) => void; }) as never,
    );
    const inflight = useRemoteStore.getState().refreshDigests(true);
    await Promise.resolve(); // 让刷新闸的微任务把 RPC 发出去

    // RPC 仍在途，实时推送到达宣布终态
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: 's1',
      tasks: [
        {
          taskId: 't1',
          parentSessionId: 's1',
          engine: 'claude',
          access: 'shared',
          status: 'completed',
          startedAt: 1000,
          updatedAt: 6000,
          endedAt: 6000,
          elapsedMs: 5000,
        },
      ],
    });

    // 更早算出来的旧快照落地
    resolveRpc([
      { id: 's1', bgActive: true, xagentActive: true, xagentAt: 2000 },
      { id: 's2', xagentActive: false, xagentAt: 3000 },
    ]);
    await inflight;

    expect(useMobileXAgentStore.getState().parentSignals.s1).toEqual({ activeAt: 6000, active: false });
    expect(useRemoteStore.getState().digests.s1?.xagentActive).toBe(false);
    expect(useRemoteStore.getState().digests.s1?.bgActive).toBeUndefined();
    expect(readBgRunningIds()).toEqual([]);
  });

  it('若此前明确有普通后台任务在跑（prevDigest.bgActive && xagentActive===false），在途 live terminal 不误消 bgActive', async () => {
    useRemoteStore.setState({
      digests: { s1: { id: 's1', bgActive: true, xagentActive: false, xagentAt: 1000 } },
    });
    let resolveRpc!: (v: SessionDigest[]) => void;
    vi.spyOn(client, 'call').mockImplementation(
      () => new Promise((resolve) => { resolveRpc = resolve as (v: SessionDigest[]) => void; }) as never,
    );
    const inflight = useRemoteStore.getState().refreshDigests(true);
    await Promise.resolve(); // 让刷新闸的微任务把 RPC 发出去

    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: 's1',
      tasks: [
        {
          taskId: 't1',
          parentSessionId: 's1',
          engine: 'claude',
          access: 'shared',
          status: 'completed',
          startedAt: 1000,
          updatedAt: 4000,
          endedAt: 4000,
          elapsedMs: 3000,
        },
      ],
    });

    resolveRpc([{ id: 's1', bgActive: true, xagentActive: true, xagentAt: 2000 }]);
    await inflight;

    expect(useMobileXAgentStore.getState().parentSignals.s1).toEqual({ activeAt: 4000, active: false });
    expect(useRemoteStore.getState().digests.s1?.bgActive).toBe(true);
    expect(readBgRunningIds()).toEqual(['s1']);
  });

  it('形状异常回包不破坏已有 digests 与 parentSignals，且未写坏 state', async () => {
    useRemoteStore.setState({ digests: { s1: { id: 's1', activity: 'kept' } } });
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: 's1',
      tasks: [
        {
          taskId: 't1',
          parentSessionId: 's1',
          engine: 'claude',
          access: 'shared',
          status: 'running',
          startedAt: 1000,
          updatedAt: 2000,
          elapsedMs: 1000,
        },
      ],
    });
    vi.spyOn(client, 'call').mockResolvedValue({} as never);
    await useRemoteStore.getState().refreshDigests(true);
    expect(useRemoteStore.getState().digests.s1).toEqual({ id: 's1', activity: 'kept' });
    expect(useMobileXAgentStore.getState().parentSignals.s1?.active).toBe(true);
  });

  it('归档 / 删除与 unpair 立即清理 XAgent 状态并使旧在途 digests 失效', async () => {
    useRemoteStore.setState({ sessions: [summary('s-arch')], archivedSessions: [summary('s-del')] });
    handleXAgentRemoteEvent('xagent.tasksChanged', {
      parentSessionId: 's-arch',
      tasks: [
        {
          taskId: 't-a',
          parentSessionId: 's-arch',
          engine: 'claude',
          access: 'shared',
          status: 'running',
          startedAt: 1000,
          updatedAt: 2000,
          elapsedMs: 1000,
        },
      ],
    });
    useMobileXAgentStore.getState().setAskReturn('s-del', [
      {
        taskId: 't-d',
        parentSessionId: 's-del',
        engine: 'claude',
        access: 'shared',
        status: 'completed',
        startedAt: 1000,
        updatedAt: 2000,
        elapsedMs: 1000,
      },
    ]);

    vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    await useRemoteStore.getState().archiveSession('s-arch');
    expect(useMobileXAgentStore.getState().parentSignals['s-arch']).toBeUndefined();

    expect(await useRemoteStore.getState().deleteArchivedSession('s-del')).toBe(true);
    expect(useMobileXAgentStore.getState().askReturn['s-del']).toBeUndefined();

    // unpair 作废旧在途 digests 回包
    let resolveStale!: (v: SessionDigest[]) => void;
    vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.digests') {
        return new Promise((resolve) => { resolveStale = resolve as (v: SessionDigest[]) => void; }) as never;
      }
      return Promise.resolve(undefined as never);
    });
    const staleReq = useRemoteStore.getState().refreshDigests(true);
    await Promise.resolve(); // 让刷新闸的微任务把 RPC 发出去
    useRemoteStore.getState().unpair();
    resolveStale([{ id: 's-ghost', bgActive: true, xagentActive: true, xagentAt: 9999 }]);
    await staleReq;
    expect(useRemoteStore.getState().digests).toEqual({});
    expect(useMobileXAgentStore.getState().parentSignals).toEqual({});
  });
});
