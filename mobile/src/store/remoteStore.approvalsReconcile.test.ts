/**
 * @vitest-environment jsdom
 *
 * 待审批快照对账（`reconcileApprovals`）的出口判据。
 *
 * 事故背景（真机）：手机端首页横幅挂着 2 个「等待授权」，点进去两端都没有卡、
 * 点横幅也没反应 —— 桌面侧那两条浏览器审批早已 120s 超时，`permission.resolved`
 * 推送落在手机断线窗口里丢了，而手机端 approvals 只有「推送 + 整轮 refreshAll
 * 快照」两个更新源，于是幽灵卡一直留着。本文件钉住对账动作的四条出口：
 * 成功整表替换、失败/断连保持现值、非数组回包不制造空列表、重叠调用单飞。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PendingApproval } from '../rpc/protocol';
import {
  __resetNavigateRefreshForTest,
  client,
  refreshAllOnNavigate,
  useRemoteStore,
} from './remoteStore';
import { remoteSyncGate } from './syncRequestGate';

function card(requestId: string): PendingApproval {
  return {
    sessionId: 's1',
    requestId,
    isQuestion: false,
    title: '浏览器工具审批',
    options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }],
    createdAt: Date.now(),
  } as PendingApproval;
}

const approvals = (): PendingApproval[] => useRemoteStore.getState().approvals;

beforeEach(() => {
  vi.restoreAllMocks();
  remoteSyncGate.resetAll();
  __resetNavigateRefreshForTest();
  useRemoteStore.setState({
    connState: 'ready',
    sessionsLoaded: true,
    sessions: [],
    approvals: [],
    notifications: [],
    crons: [],
    settings: null,
    refreshDigests: vi.fn().mockResolvedValue(undefined),
    refreshRaces: vi.fn().mockResolvedValue(undefined),
    refreshSubagentApplyStatus: vi.fn().mockResolvedValue(undefined),
  });
  vi.spyOn(client, 'isConnected').mockReturnValue(true);
});

describe('reconcileApprovals · 待审批快照对账', () => {
  it('成功：整表替换为宿主快照（幽灵卡消失），并返回该快照', async () => {
    const stale = card('browser:stale');
    useRemoteStore.setState({ approvals: [stale] });
    const call = vi.spyOn(client, 'call').mockResolvedValue([card('browser:fresh')] as never);

    const list = await useRemoteStore.getState().reconcileApprovals();

    expect(call).toHaveBeenCalledWith('approval.list', undefined, 8_000);
    expect(list?.map((a) => a.requestId)).toEqual(['browser:fresh']);
    expect(approvals().map((a) => a.requestId)).toEqual(['browser:fresh']);
  });

  it('宿主返回空快照：幽灵卡被清掉（这正是「实际没有卡」时该发生的收敛）', async () => {
    useRemoteStore.setState({ approvals: [card('browser:gone')] });
    vi.spyOn(client, 'call').mockResolvedValue([] as never);

    const list = await useRemoteStore.getState().reconcileApprovals();

    expect(list).toEqual([]);
    expect(approvals()).toEqual([]);
  });

  it('失败（断连/限流/超时）保持现值并返回 null：不能把页面误刷成「无待审批」', async () => {
    const kept = card('browser:kept');
    useRemoteStore.setState({ approvals: [kept] });
    vi.spyOn(client, 'call').mockRejectedValue(new Error('offline') as never);

    await expect(useRemoteStore.getState().reconcileApprovals()).resolves.toBeNull();
    expect(approvals().map((a) => a.requestId)).toEqual(['browser:kept']);
  });

  it('未连接：不打 RPC，直接返回 null', async () => {
    vi.spyOn(client, 'isConnected').mockReturnValue(false);
    const call = vi.spyOn(client, 'call');
    await expect(useRemoteStore.getState().reconcileApprovals()).resolves.toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it('回包形状异常（非数组）：保持现值，不制造空列表', async () => {
    useRemoteStore.setState({ approvals: [card('browser:x')] });
    vi.spyOn(client, 'call').mockResolvedValue({} as never);
    await expect(useRemoteStore.getState().reconcileApprovals()).resolves.toBeNull();
    expect(approvals().map((a) => a.requestId)).toEqual(['browser:x']);
  });

  it('重叠调用单飞：横幅点按 + 低频轮询并发时只发一条 RPC，共用同一回包', async () => {
    let release: (v: PendingApproval[]) => void = () => undefined;
    const pending = new Promise<PendingApproval[]>((resolve) => {
      release = resolve;
    });
    const call = vi.spyOn(client, 'call').mockReturnValue(pending as never);

    const p1 = useRemoteStore.getState().reconcileApprovals();
    const p2 = useRemoteStore.getState().reconcileApprovals();
    expect(call).toHaveBeenCalledTimes(1);

    release([card('browser:once')]);
    const r1 = await p1;
    const r2 = await p2;
    expect(r1?.map((a) => a.requestId)).toEqual(['browser:once']);
    expect(r2?.map((a) => a.requestId)).toEqual(['browser:once']);
    expect(approvals().map((a) => a.requestId)).toEqual(['browser:once']);
  });
});

describe('refreshAll 并发竞态下待审批/提问卡不丢失（2026-12-03 真机事故回归）', () => {
  it('refreshAll 在途期间并发 refreshSessions（如进出会话 markRead），approvals / settings 仍正常落地', async () => {
    const questionCard: PendingApproval = {
      sessionId: 'ses-agy',
      requestId: 'elicitation-1:0',
      isQuestion: true,
      title: '请确认下一步处理方式',
      options: [{ optionId: '1', name: '选项 1', kind: 'allow_once' }],
      dangerous: false,
      createdAt: 1_700_000_000_000,
    };
    let releaseArchived!: (v: unknown) => void;
    vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'session.list') return Promise.resolve([{ id: 'ses-agy', status: 'awaiting', updatedAt: 100 }]);
      if (method === 'session.listArchived') return new Promise((resolve) => { releaseArchived = resolve; });
      if (method === 'approval.list') return Promise.resolve([questionCard]);
      if (method === 'notification.list') return Promise.resolve([{ id: 'n1', kind: 'question', title: 'q', body: '', createdAt: 1, read: false }]);
      if (method === 'cron.list') return Promise.resolve([{ id: 'c1', name: 'cron' }]);
      if (method === 'settings.getPublic') return Promise.resolve({ engineOrder: ['antigravity'] });
      return Promise.resolve([]);
    }) as unknown as typeof client.call);

    const allTask = useRemoteStore.getState().refreshAll('session-mount');
    // 模拟 SessionPage 挂载期 visitSessionMarkRead -> refreshSessions 抢先完成并抬高 sessionListEpoch。
    await useRemoteStore.getState().refreshSessions();
    releaseArchived([]);
    await allTask;

    const st = useRemoteStore.getState();
    expect(st.approvals.map((a) => a.requestId)).toEqual(['elicitation-1:0']);
    expect(st.notifications.map((n) => n.id)).toEqual(['n1']);
    expect(st.crons.map((c) => c.id)).toEqual(['c1']);
    expect(st.settings?.engineOrder).toEqual(['antigravity']);
  });

  it('refreshAll 中 session.list 失败时，已成功的 approval.list 仍写入 store（不丢失）', async () => {
    const questionCard = card('elicitation-2:0');
    vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'session.list') return Promise.reject(new Error('temporary glitch'));
      if (method === 'approval.list') return Promise.resolve([questionCard]);
      if (method === 'settings.getPublic') return Promise.resolve({ engineOrder: ['codex'] });
      return Promise.resolve([]);
    }) as unknown as typeof client.call);

    const ok = await useRemoteStore.getState().refreshAll('auth-ok');
    expect(ok).toBe(false);
    expect(approvals().map((a) => a.requestId)).toEqual(['elicitation-2:0']);
    expect(useRemoteStore.getState().settings?.engineOrder).toEqual(['codex']);
  });

  it('前一次 refreshAll 被更新的 refreshAll 取代时，旧轮次不覆盖新结果也不抢先刷新新鲜度', async () => {
    let releaseFirstApprovals!: (v: PendingApproval[]) => void;
    let releaseSecondApprovals!: (v: PendingApproval[]) => void;
    let approvalCalls = 0;
    vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'approval.list') {
        approvalCalls += 1;
        if (approvalCalls === 1) {
          return new Promise<PendingApproval[]>((resolve) => { releaseFirstApprovals = resolve; });
        }
        return new Promise<PendingApproval[]>((resolve) => { releaseSecondApprovals = resolve; });
      }
      if (method === 'session.list') return Promise.resolve([{ id: 's1', status: 'awaiting', updatedAt: 100 }]);
      if (method === 'settings.getPublic') return Promise.resolve({ engineOrder: ['codex'] });
      return Promise.resolve([]);
    }) as unknown as typeof client.call);

    const first = useRemoteStore.getState().refreshAll('auth-ok');
    const second = useRemoteStore.getState().refreshAll('manual');

    // 第一轮先返回旧空列表，但已被第二轮取代：不得写入也不得抢刷 lastRefreshAllOkAt。
    releaseFirstApprovals([]);
    await first;
    expect(approvals()).toEqual([]);

    // 第二轮随后返回最新审批卡，应正确落地。
    releaseSecondApprovals([card('req-latest')]);
    await second;
    expect(approvals().map((a) => a.requestId)).toEqual(['req-latest']);
  });

  it('refreshAll 在途期间 refreshAllOnNavigate 不叠发第二轮重复 refreshAll', async () => {
    let releaseFirst!: (v: unknown) => void;
    const call = vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'session.listArchived') return new Promise((resolve) => { releaseFirst = resolve; });
      if (method === 'session.list') return Promise.resolve([{ id: 's1', status: 'idle', updatedAt: 100 }]);
      if (method === 'approval.list') return Promise.resolve([card('req-in-flight')]);
      if (method === 'settings.getPublic') return Promise.resolve({ engineOrder: ['codex'] });
      return Promise.resolve([]);
    }) as unknown as typeof client.call);

    useRemoteStore.setState({ sessionsLoaded: false });
    const first = useRemoteStore.getState().refreshAll('auth-ok');
    // 在途期间用户切到 SessionPage：refreshAllOnNavigate 应直接复用在途轮次，不重复发第二轮。
    refreshAllOnNavigate('session-mount');
    const approvalCalls = call.mock.calls.filter((c) => c[0] === 'approval.list').length;
    expect(approvalCalls).toBe(1);

    releaseFirst([]);
    await first;
    expect(approvals().map((a) => a.requestId)).toEqual(['req-in-flight']);
  });

  it('自动 refreshAll 在途单飞：auth-ok / foreground 不叠发，结束后可重新对账', async () => {
    const archivedResolvers: Array<(v: unknown) => void> = [];
    const call = vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'session.listArchived') {
        return new Promise((resolve) => { archivedResolvers.push(resolve); });
      }
      if (method === 'session.list') return Promise.resolve([{ id: 's1', status: 'idle', updatedAt: 100 }]);
      if (method === 'settings.getPublic') return Promise.resolve({ engineOrder: ['codex'] });
      return Promise.resolve([]);
    }) as unknown as typeof client.call);
    const listCalls = () => call.mock.calls.filter((c) => c[0] === 'session.list').length;

    const first = useRemoteStore.getState().refreshAll('auth-ok');
    const second = useRemoteStore.getState().refreshAll('foreground');
    const callsWhileInFlight = listCalls();
    call.mockImplementation(((method: string) => {
      if (method === 'session.list') return Promise.resolve([{ id: 's1', status: 'idle', updatedAt: 100 }]);
      if (method === 'settings.getPublic') return Promise.resolve({ engineOrder: ['codex'] });
      return Promise.resolve([]);
    }) as unknown as typeof client.call);
    for (const release of archivedResolvers) release([]);
    await Promise.all([first, second]);

    expect(callsWhileInFlight).toBe(1);
    await useRemoteStore.getState().refreshAll('auth-ok');
    expect(listCalls()).toBe(2);
  });
});
