/**
 * @vitest-environment jsdom
 *
 * 手机端子代理配置「生效进度」消费（与桌面 SettingsSubagents 同一功能）：
 *  - subagent.applyStatus 实时事件 → 落库；排队→归零且非降级时给一次「已生效」轻反馈；
 *  - subagent.getApplyStatus 连接快照 → 整表替换（补齐断线期丢失的事件，清掉旧状态）；
 *  - 旧桌面没有这个方法（-32601）→ 清空而不是留着断线期的假排队。
 *
 * 状态真源只在主进程：本测试同样锁住「手机端不自行推测」——所有条目都来自这两条通道。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SUBAGENT_APPLY_EVENT, SUBAGENT_APPLY_RPC } from '@shared/subagentApply';
import { client, useRemoteStore } from './remoteStore';
import { RpcError } from '../rpc/client';
import { t } from '../i18n';

beforeEach(() => {
  useRemoteStore.setState({ subagentApply: {}, subagentApplyEvidence: {}, toast: null });
});

function push(status: unknown): void {
  useRemoteStore.getState().handleEvent(SUBAGENT_APPLY_EVENT, status);
}

describe('手机端 subagent.applyStatus 实时事件', () => {
  it('排队中落库；归零即删条目（不残留假状态）', () => {
    push({ engine: 'codex', pending: 3, degraded: false });
    expect(useRemoteStore.getState().subagentApply.codex).toEqual({ engine: 'codex', pending: 3 });

    push({ engine: 'codex', pending: 0, degraded: false });
    expect(useRemoteStore.getState().subagentApply.codex).toBeUndefined();
  });

  it('证据档（ack/assumed）随状态帧落库；无档位帧保持上次（「最近一次下发」语义）', () => {
    push({ engine: 'claude', pending: 0, evidence: 'ack' });
    expect(useRemoteStore.getState().subagentApplyEvidence.claude).toBe('ack');
    // 归零条目会被 merge 删掉（pending=0 且非降级），但证据档单独留库。
    expect(useRemoteStore.getState().subagentApply.claude).toBeUndefined();
    push({ engine: 'claude', pending: 2 });
    expect(useRemoteStore.getState().subagentApplyEvidence.claude).toBe('ack');
    push({ engine: 'claude', pending: 0, evidence: 'assumed' });
    expect(useRemoteStore.getState().subagentApplyEvidence.claude).toBe('assumed');
  });
  it('降级（外部实例接管）即使 pending=0 也留条目：必须继续显示「未应用」', () => {
    push({ engine: 'kimi', pending: 0, degraded: true });
    expect(useRemoteStore.getState().subagentApply.kimi?.degraded).toBe(true);
  });

  it('只动来事件的那个引擎（跨引擎互不干扰）', () => {
    push({ engine: 'codex', pending: 1 });
    push({ engine: 'omp-rpc', pending: 2 });
    push({ engine: 'codex', pending: 0 });
    expect(Object.keys(useRemoteStore.getState().subagentApply)).toEqual(['omp-rpc']);
  });

  it('非法载荷忽略，不清掉已有状态', () => {
    push({ engine: 'codex', pending: 1 });
    for (const bad of [undefined, null, 'codex', {}, { engine: 'codex' }, { engine: 'codex', pending: -1 }]) push(bad);
    expect(useRemoteStore.getState().subagentApply.codex).toEqual({ engine: 'codex', pending: 1 });
  });

  it('排队 → 归零 弹一次「已生效」；空闲时直接生效不弹', () => {
    push({ engine: 'codex', pending: 0 }); // 没见过排队：空闲改动立即生效，不打扰
    expect(useRemoteStore.getState().toast).toBeNull();

    push({ engine: 'codex', pending: 2 });
    expect(useRemoteStore.getState().toast).toBeNull(); // 还在排队 → 不提示
    push({ engine: 'codex', pending: 0 });
    expect(useRemoteStore.getState().toast?.message).toBe(t('settingEffectSubagents'));
  });

  it('降级落地绝不弹「已生效」（配置根本没写进对方进程）', () => {
    push({ engine: 'kimi', pending: 2 });
    push({ engine: 'kimi', pending: 0, degraded: true });
    expect(useRemoteStore.getState().toast).toBeNull();
  });
});

describe('手机端 subagent.getApplyStatus 快照补齐', () => {
  it('整表替换：快照里 pending=0 的引擎把本地旧状态清掉', async () => {
    useRemoteStore.setState({ subagentApply: { kimi: { engine: 'kimi', pending: 4 }, 'omp-rpc': { engine: 'omp-rpc', pending: 1 } } });
    const call = vi.spyOn(client, 'call').mockResolvedValue({
      statuses: [
        { engine: 'claude', pending: 0, degraded: false },
        { engine: 'codex', pending: 2, degraded: false },
        { engine: 'kimi', pending: 0, degraded: false },
        { engine: 'omp-rpc', pending: 0, degraded: false },
      ],
    } as never);
    await useRemoteStore.getState().refreshSubagentApplyStatus();
    expect(useRemoteStore.getState().subagentApply).toEqual({ codex: { engine: 'codex', pending: 2 } });
    expect(call.mock.calls.at(-1)![0]).toBe(SUBAGENT_APPLY_RPC);
    call.mockRestore();
  });

  it('快照里的脏条目逐条丢弃（其余照常生效）', async () => {
    const call = vi.spyOn(client, 'call').mockResolvedValue({
      statuses: [{ engine: 'codex', pending: 1 }, { engine: 'omp-rpc' }, null, { engine: 'kimi', pending: 2, degraded: true }],
    } as never);
    await useRemoteStore.getState().refreshSubagentApplyStatus();
    expect(useRemoteStore.getState().subagentApply).toEqual({
      codex: { engine: 'codex', pending: 1 },
      kimi: { engine: 'kimi', pending: 2, degraded: true },
    });
    call.mockRestore();
  });

  it('旧桌面无此方法（-32601）→ 清空本地，不留永不收敛的假排队', async () => {
    useRemoteStore.setState({ subagentApply: { 'omp-rpc': { engine: 'omp-rpc', pending: 3 } } });
    const call = vi.spyOn(client, 'call').mockRejectedValue(new RpcError(-32601, 'method not found'));
    await useRemoteStore.getState().refreshSubagentApplyStatus();
    expect(useRemoteStore.getState().subagentApply).toEqual({});
    call.mockRestore();
  });

  it('快照在途时到达的事件不被旧快照抹掉（事件必然更新，按引擎让位）', async () => {
    let resolveCall!: (v: unknown) => void;
    const call = vi.spyOn(client, 'call').mockImplementation(
      () => new Promise((resolve) => { resolveCall = resolve; }),
    );
    const inflight = useRemoteStore.getState().refreshSubagentApplyStatus();

    // 快照还在路上时，该引擎真的进了排队（RPC 是往返、事件是单程：事件先到是常态）
    push({ engine: 'omp-rpc', pending: 3 });

    resolveCall({
      statuses: [
        { engine: 'omp-rpc', pending: 0, degraded: false },
        { engine: 'codex', pending: 1, degraded: false },
      ],
    });
    await inflight;
    // omp-rpc 保留事件值（快照是更早算的），其余引擎照常吃快照
    expect(useRemoteStore.getState().subagentApply).toEqual({
      'omp-rpc': { engine: 'omp-rpc', pending: 3 },
      codex: { engine: 'codex', pending: 1 },
    });
    call.mockRestore();
  });

  it('反方向同理：在途期间归零的事件不会被旧快照恢复成假排队', async () => {
    let resolveCall!: (v: unknown) => void;
    const call = vi.spyOn(client, 'call').mockImplementation(
      () => new Promise((resolve) => { resolveCall = resolve; }),
    );
    const inflight = useRemoteStore.getState().refreshSubagentApplyStatus();
    push({ engine: 'omp-rpc', pending: 0 }); // 已落地
    resolveCall({ statuses: [{ engine: 'omp-rpc', pending: 5, degraded: false }] });
    await inflight;
    expect(useRemoteStore.getState().subagentApply).toEqual({});
    call.mockRestore();
  });

  it('两次刷新并发：后发先回的旧回包被丢弃，不覆盖新回包', async () => {
    const resolvers: Array<(v: unknown) => void> = [];
    const call = vi.spyOn(client, 'call').mockImplementation(
      () => new Promise((resolve) => { resolvers.push(resolve); }),
    );
    const first = useRemoteStore.getState().refreshSubagentApplyStatus();
    const second = useRemoteStore.getState().refreshSubagentApplyStatus();
    resolvers[1]!({ statuses: [{ engine: 'omp-rpc', pending: 2, degraded: false }] }); // 后发的先回
    await second;
    resolvers[0]!({ statuses: [{ engine: 'omp-rpc', pending: 9, degraded: false }] }); // 先发的后回
    await first;
    expect(useRemoteStore.getState().subagentApply['omp-rpc']?.pending).toBe(2);
    call.mockRestore();
  });

  it('超时/断连不误清：保留现状，等下一次事件或刷新纠正', async () => {
    useRemoteStore.setState({ subagentApply: { 'omp-rpc': { engine: 'omp-rpc', pending: 3 } } });
    const call = vi.spyOn(client, 'call').mockRejectedValue(new RpcError(-32000, 'timeout'));
    await useRemoteStore.getState().refreshSubagentApplyStatus();
    expect(useRemoteStore.getState().subagentApply).toEqual({ 'omp-rpc': { engine: 'omp-rpc', pending: 3 } });
    call.mockRestore();
  });
});
