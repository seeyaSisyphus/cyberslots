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
import { client, useRemoteStore } from './remoteStore';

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
  useRemoteStore.setState({ approvals: [] });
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
