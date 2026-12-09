import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

import type { AntigravityFailoverResult } from '../../providers/antigravity/accountPool';
import { AntigravityRecovery, type AntigravityRecoveryHost } from './antigravityRecovery';

const quotaError: Extract<EngineEvent, { type: 'error' }> = {
  type: 'error', turnId: 1, source: 'provider', message: 'RESOURCE_EXHAUSTED', code: 'antigravity-quota-exhausted', quotaExhausted: true,
};
const quotaEnded: Extract<EngineEvent, { type: 'turn.ended' }> = {
  type: 'turn.ended', turnId: 1, stopReason: 'error', quotaExhausted: true,
};
const tool: Extract<EngineEvent, { type: 'tool.upsert' }> = {
  type: 'tool.upsert', turnId: 1, toolCallId: 'tool-1', title: 'write', toolKind: 'edit', status: 'completed', content: {},
};

function harness(decision: AntigravityFailoverResult = { kind: 'switch', slot: 2 }, overrides: Partial<AntigravityRecoveryHost> = {}) {
  const host: AntigravityRecoveryHost = {
    session: vi.fn(() => ({ slot: 1 as const, modelId: 'gemini-3.8-flash-low' })),
    autoSwitchEnabled: vi.fn(() => true),
    findFailover: vi.fn(async () => decision),
    cancelProbe: vi.fn(async () => undefined),
    markRestricted: vi.fn(),
    handover: vi.fn(async () => undefined),
    announce: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    resumeGoal: vi.fn(async () => undefined),
    ...overrides,
  };
  return { host, recovery: new AntigravityRecovery(host) };
}

describe('AntigravityRecovery · 受控切号与同会话续跑', () => {
  it('无工具调用时换新 conversation 并安全重放原文与附件', async () => {
    const { host, recovery } = harness();
    recovery.notePrompt('s', { text: '修复登录', attachments: ['image.png'], effort: 'low' });
    recovery.observe('s', quotaError);
    recovery.observe('s', quotaEnded);
    await recovery.pending('s');
    expect(host.findFailover).toHaveBeenCalledWith(1, 'gemini-3.8-flash-low', { sessionId: 's' });
    expect(host.handover).toHaveBeenCalledWith('s', 2, true);
    expect(host.resume).toHaveBeenCalledWith('s', '修复登录', ['image.png'], 'low');
    expect(host.announce).toHaveBeenCalledOnce();
  });

  it('工具结果未知时不重放原 prompt，只发送继续且不重复附件', async () => {
    const { host, recovery } = harness();
    recovery.notePrompt('s', { text: '修改文件', attachments: ['image.png'], effort: 'low' });
    recovery.observe('s', tool);
    recovery.observe('s', quotaError);
    recovery.observe('s', quotaEnded);
    await recovery.pending('s');
    expect(host.handover).toHaveBeenCalledWith('s', 2, false);
    expect(host.resume).toHaveBeenCalledWith('s', '继续', undefined, 'low');
    expect(host.resume).not.toHaveBeenCalledWith('s', '修改文件', expect.anything(), expect.anything());
  });

  it('开关关闭或 /usage 未坐实时不切号也不续跑', async () => {
    const off = harness();
    off.host.autoSwitchEnabled = vi.fn(() => false);
    off.recovery.notePrompt('s', { text: 'task' });
    off.recovery.observe('s', quotaError);
    off.recovery.observe('s', quotaEnded);
    await off.recovery.pending('s');
    expect(off.host.findFailover).not.toHaveBeenCalled();

    const unknown = harness({ kind: 'unconfirmed' });
    unknown.recovery.notePrompt('s', { text: 'task' });
    unknown.recovery.observe('s', quotaError);
    unknown.recovery.observe('s', quotaEnded);
    await unknown.recovery.pending('s');
    expect(unknown.host.handover).not.toHaveBeenCalled();
    expect(unknown.host.resume).not.toHaveBeenCalled();
  });

  it('硬 403 / ToS 直接熔断，不查询其他账号，不续跑', async () => {
    const { host, recovery } = harness();
    recovery.notePrompt('s', { text: 'task' });
    recovery.observe('s', { ...quotaError, code: 'antigravity-account-restricted', quotaExhausted: false });
    recovery.observe('s', quotaEnded);
    await recovery.pending('s');
    expect(host.markRestricted).toHaveBeenCalledWith(1);
    expect(host.findFailover).not.toHaveBeenCalled();
    expect(host.handover).not.toHaveBeenCalled();
    expect(host.resume).not.toHaveBeenCalled();
  });

  it('单账号平台遇到硬 403 / ToS 播报单账号提示，不提及槽位号或自动切号链', async () => {
    const { host, recovery } = harness(undefined, { multiAccountSupported: () => false });
    recovery.notePrompt('s', { text: 'task' });
    recovery.observe('s', { ...quotaError, code: 'antigravity-account-restricted', quotaExhausted: false });
    recovery.observe('s', quotaEnded);
    await recovery.pending('s');
    expect(host.markRestricted).toHaveBeenCalledWith(1);
    expect(host.announce).toHaveBeenCalledOnce();
    const message = String(vi.mocked(host.announce).mock.calls[0]?.[1] ?? '');
    expect(message).toContain('默认账号返回账号限制');
    expect(message).not.toContain('账号 1');
    expect(message).not.toContain('#1');
    expect(message).not.toContain('自动切号链已熔断');
  });

  it('候选账号受限或全池耗尽时如实公告，不伪造恢复成功', async () => {
    for (const decision of [{ kind: 'restricted' }, { kind: 'exhausted' }] as const) {
      const { host, recovery } = harness(decision);
      recovery.notePrompt('s', { text: 'task' });
      recovery.observe('s', quotaError);
      recovery.observe('s', quotaEnded);
      await recovery.pending('s');
      expect(host.handover).not.toHaveBeenCalled();
      expect(host.resume).not.toHaveBeenCalled();
      expect(host.announce).toHaveBeenCalledOnce();
    }
  });

  it('同一失败重复到达只执行一次切号；正常回合清掉旧尝试', async () => {
    const { host, recovery } = harness();
    recovery.notePrompt('s', { text: 'task' });
    recovery.observe('s', quotaError);
    recovery.observe('s', quotaEnded);
    recovery.observe('s', quotaEnded);
    await recovery.pending('s');
    expect(host.findFailover).toHaveBeenCalledTimes(1);
    recovery.observe('s', quotaEnded);
    expect(recovery.pending('s')).toBeUndefined();
    expect(host.findFailover).toHaveBeenCalledTimes(1);

    recovery.observe('s', { ...quotaEnded, stopReason: 'end_turn' });
    recovery.observe('s', quotaError);
    recovery.observe('s', quotaEnded);
    expect(recovery.pending('s')).toBeUndefined();
  });

  it('等待期间用户关闭自动切号后不得交接', async () => {
    let resolve: ((result: AntigravityFailoverResult) => void) | undefined;
    const { host, recovery } = harness();
    let enabled = true;
    host.autoSwitchEnabled = vi.fn(() => enabled);
    host.findFailover = vi.fn(() => new Promise<AntigravityFailoverResult>((done) => { resolve = done; }));
    recovery.notePrompt('s', { text: 'task' });
    recovery.observe('s', quotaError);
    recovery.observe('s', quotaEnded);
    const pending = recovery.pending('s');
    enabled = false;
    resolve?.({ kind: 'switch', slot: 2 });
    await pending;
    expect(host.handover).not.toHaveBeenCalled();
    expect(host.resume).not.toHaveBeenCalled();
  });

  it('退出后即使额度查询迟到完成也不再交接或发送', async () => {
    let resolve: ((result: AntigravityFailoverResult) => void) | undefined;
    const { host, recovery } = harness();
    host.findFailover = vi.fn(() => new Promise<AntigravityFailoverResult>((done) => { resolve = done; }));
    recovery.notePrompt('s', { text: 'task' });
    recovery.observe('s', quotaError);
    recovery.observe('s', quotaEnded);
    const pending = recovery.pending('s');
    void recovery.dispose();
    resolve?.({ kind: 'switch', slot: 2 });
    await pending;
    expect(host.handover).not.toHaveBeenCalled();
    expect(host.resume).not.toHaveBeenCalled();
  });

  it('Goal 失败重放保留附件，steer 后只采用最新输入', async () => {
    const goal = harness();
    goal.recovery.noteGoal('s', 'finish task', ['brief.pdf']);
    goal.recovery.observe('s', quotaError);
    goal.recovery.observe('s', quotaEnded);
    await goal.recovery.pending('s');
    expect(goal.host.resumeGoal).toHaveBeenCalledWith('s', 'finish task', ['brief.pdf']);
    expect(goal.host.resume).not.toHaveBeenCalled();

    const steer = harness();
    steer.recovery.notePrompt('s', { text: 'old input' });
    steer.recovery.noteSteer('s', 'latest input', ['new.png'], 'low');
    steer.recovery.observe('s', quotaError);
    steer.recovery.observe('s', quotaEnded);
    await steer.recovery.pending('s');
    expect(steer.host.resume).toHaveBeenCalledWith('s', 'latest input', ['new.png'], 'low');
    expect(steer.host.resume).not.toHaveBeenCalledWith('s', 'old input', expect.anything(), expect.anything());
  });

  it('第二次切换失败会排队续跑，取消后不再发起下一次切换', async () => {
    const { host, recovery } = harness();
    let slot: 1 | 2 | 3 | 4 = 1;
    host.session = vi.fn(() => ({ slot, modelId: 'gemini-3.8-flash-low' }));
    host.findFailover = vi.fn(async (current): Promise<AntigravityFailoverResult> => ({ kind: 'switch', slot: current === 1 ? 2 : 3 }));
    host.handover = vi.fn(async (_sessionId, next) => { slot = next; });
    recovery.notePrompt('s', { text: 'first' });
    recovery.observe('s', quotaError);
    recovery.observe('s', quotaEnded);
    let failures = 0;
    host.resume = vi.fn(async () => {
      if (failures++ > 0) return;
      recovery.notePrompt('s', { text: 'second' });
      recovery.observe('s', { ...quotaError, turnId: 2 });
      recovery.observe('s', { ...quotaEnded, turnId: 2 });
    });
    await recovery.pending('s');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.findFailover).toHaveBeenCalledTimes(2);
    expect(host.handover).toHaveBeenNthCalledWith(2, 's', 3, true);

    const cancelled = harness();
    let resolveDecision: ((result: AntigravityFailoverResult) => void) | undefined;
    cancelled.host.findFailover = vi.fn(() => new Promise<AntigravityFailoverResult>((resolve) => { resolveDecision = resolve; }));
    cancelled.host.cancelProbe = vi.fn(async () => { resolveDecision?.({ kind: 'unconfirmed' }); });
    cancelled.recovery.notePrompt('s', { text: 'first' });
    cancelled.recovery.observe('s', quotaError);
    cancelled.recovery.observe('s', quotaEnded);
    cancelled.recovery.observe('s', { ...quotaEnded, turnId: 2 });
    await cancelled.recovery.cancel('s');
    expect(cancelled.host.cancelProbe).toHaveBeenCalledWith(1);
    expect(cancelled.host.handover).not.toHaveBeenCalled();
    expect(cancelled.host.resume).not.toHaveBeenCalled();
  });

  it('新提问作废旧额度查询，旧恢复不得重放或删除新尝试', async () => {
    const { host, recovery } = harness();
    const decisions: Array<(result: AntigravityFailoverResult) => void> = [];
    host.findFailover = vi.fn(() => new Promise<AntigravityFailoverResult>((resolve) => { decisions.push(resolve); }));
    host.cancelProbe = vi.fn(async () => { for (const resolve of decisions.splice(0)) resolve({ kind: 'unconfirmed' }); });
    recovery.notePrompt('s', { text: 'old input' });
    recovery.observe('s', quotaError);
    recovery.observe('s', quotaEnded);
    recovery.notePrompt('s', { text: 'new input' });
    decisions[0]?.({ kind: 'switch', slot: 2 });
    await recovery.pending('s');
    expect(host.handover).not.toHaveBeenCalled();
    expect(host.resume).not.toHaveBeenCalled();

    recovery.observe('s', { type: 'turn.started', turnId: 2 });
    recovery.observe('s', { ...quotaError, turnId: 2 });
    recovery.observe('s', { ...quotaEnded, turnId: 2 });
    expect(host.findFailover).toHaveBeenCalledTimes(2);
    await recovery.cancel('s');
    expect(host.handover).not.toHaveBeenCalled();
    expect(host.resume).not.toHaveBeenCalled();
  });

  it('官方硬额度按回合 resolvedModel 与显式 reset 进入安全切号判断', async () => {
    const { host, recovery } = harness();
    recovery.notePrompt('s', { text: 'task' });
    recovery.observe('s', { type: 'turn.started', turnId: 1 });
    recovery.observe('s', {
      ...quotaError,
      message: 'Antigravity quota is exhausted: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h7m24s.',
    });
    recovery.observe('s', { ...quotaEnded, resolvedModel: 'claude-sonnet-5-5-high' });
    await recovery.pending('s');
    expect(host.findFailover).toHaveBeenCalledWith(1, 'claude-sonnet-5-5-high', {
      sessionId: 's',
      quotaResetMs: 4_044_000,
    });
    expect(host.handover).toHaveBeenCalledWith('s', 2, true);
  });

  it('原生 continuation 作废旧恢复且保留新 attempt；恢复器 origin:user 续跑不误判', async () => {
    const { host, recovery } = harness();
    const decisions: Array<(result: AntigravityFailoverResult) => void> = [];
    host.findFailover = vi.fn(() => new Promise<AntigravityFailoverResult>((resolve) => { decisions.push(resolve); }));
    recovery.notePrompt('s', { text: 'first' });
    recovery.observe('s', quotaError);
    recovery.observe('s', quotaEnded);
    const firstOutcome = recovery.pendingOutcome('s');

    recovery.observe('s', { type: 'turn.started', turnId: 2, origin: 'continuation' });
    expect(host.cancelProbe).toHaveBeenCalledWith(1);
    decisions[0]?.({ kind: 'switch', slot: 2 });
    await expect(firstOutcome).resolves.toBe('cancelled');
    expect(host.handover).not.toHaveBeenCalled();
    expect(host.resume).not.toHaveBeenCalled();

    recovery.observe('s', { ...quotaError, turnId: 2 });
    recovery.observe('s', { ...quotaEnded, turnId: 2 });
    decisions[1]?.({ kind: 'switch', slot: 3 });
    await recovery.pending('s');
    expect(host.handover).toHaveBeenCalledWith('s', 3, false);
    expect(host.resume).toHaveBeenCalledWith('s', '继续', undefined, undefined);

    const own = harness();
    own.recovery.notePrompt('s', { text: 'own' });
    own.recovery.observe('s', quotaError);
    own.recovery.observe('s', quotaEnded);
    own.host.resume = vi.fn(async () => {
      own.recovery.observe('s', { type: 'turn.started', turnId: 2, origin: 'user' });
    });
    await expect(own.recovery.pendingOutcome('s')).resolves.toBe('resumed');
    expect(own.host.cancelProbe).not.toHaveBeenCalled();
    expect(own.host.handover).toHaveBeenCalledTimes(1);
    expect(own.host.resume).toHaveBeenCalledTimes(1);
    expect(own.host.announce).toHaveBeenCalledTimes(1);
  });
});


describe('AntigravityRecovery · 停止与事件归属', () => {
  it('续跑尚未落地时 cancel 不等待整个回合', async () => {
    const { host, recovery } = harness();
    host.resume = vi.fn(() => new Promise<void>(() => undefined));
    recovery.notePrompt('s', { text: 'task' });
    recovery.observe('s', quotaError);
    recovery.observe('s', quotaEnded);
    await vi.waitFor(() => expect(host.resume).toHaveBeenCalled());
    await recovery.cancel('s');
    expect(host.cancelProbe).toHaveBeenCalledWith(1);
  });

  it('迟到 error 不污染下一回合；compact 状态卡不等于工具已执行', async () => {
    const { host, recovery } = harness();
    recovery.notePrompt('s', { text: 'first' });
    recovery.observe('s', { type: 'turn.started', turnId: 1 });
    recovery.observe('s', quotaError);
    recovery.observe('s', { ...quotaEnded, turnId: 2 });
    expect(host.findFailover).not.toHaveBeenCalled();
    recovery.observe('s', { ...tool, toolKind: 'compact', turnId: 2 });
    recovery.observe('s', { type: 'turn.started', turnId: 2 });
    recovery.observe('s', { ...quotaEnded, turnId: 2 });
    await recovery.pending('s');
    expect(host.handover).toHaveBeenCalledWith('s', 2, true);
  });
});

describe('AntigravityRecovery · pendingOutcome / isHandovering / activateSlot', () => {
  it('pendingOutcome 分别在成功切号/探测失败/取消/非配额场景返回 resumed / failed / cancelled / undefined', async () => {
    const ok = harness();
    ok.recovery.notePrompt('s', { text: 'ok' });
    ok.recovery.observe('s', quotaError);
    ok.recovery.observe('s', quotaEnded);
    await expect(ok.recovery.pendingOutcome('s')).resolves.toBe('resumed');
    expect(ok.recovery.pendingOutcome('s')).toBeUndefined();

    const exhausted = harness({ kind: 'exhausted' });
    exhausted.recovery.notePrompt('s', { text: 'exhausted' });
    exhausted.recovery.observe('s', quotaError);
    exhausted.recovery.observe('s', quotaEnded);
    await expect(exhausted.recovery.pendingOutcome('s')).resolves.toBe('failed');

    const cancelled = harness();
    const probes: Array<(result: AntigravityFailoverResult) => void> = [];
    cancelled.host.findFailover = vi.fn(() => new Promise<AntigravityFailoverResult>((resolve) => { probes.push(resolve); }));
    cancelled.host.cancelProbe = vi.fn(async () => { for (const resolve of probes.splice(0)) resolve({ kind: 'unconfirmed' }); });
    cancelled.recovery.notePrompt('s', { text: 'cancel' });
    cancelled.recovery.observe('s', quotaError);
    cancelled.recovery.observe('s', quotaEnded);
    const outcome = cancelled.recovery.pendingOutcome('s');
    expect(outcome).toBeDefined();
    await cancelled.recovery.cancel('s');
    await expect(outcome).resolves.toBe('cancelled');

    const nonQuota = harness();
    nonQuota.recovery.notePrompt('s', { text: 'transient' });
    nonQuota.recovery.observe('s', { type: 'error', turnId: 1, source: 'provider', message: '429', code: 'antigravity-transient', transient: true });
    nonQuota.recovery.observe('s', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    expect(nonQuota.recovery.pendingOutcome('s')).toBeUndefined();

    const disabled = harness({ kind: 'switch', slot: 2 }, { autoSwitchEnabled: vi.fn(() => false) });
    disabled.recovery.notePrompt('s', { text: 'disabled' });
    disabled.recovery.observe('s', quotaError);
    disabled.recovery.observe('s', quotaEnded);
    expect(disabled.recovery.pendingOutcome('s')).toBeUndefined();
  });

  it('连续切号排队时先登记下一轮 pendingOutcome 再兑现上一轮；后续非配额失败则按 failed 落定', async () => {
    const chain = harness();
    let resumeCount = 0;
    chain.host.findFailover = vi.fn()
      .mockResolvedValueOnce({ kind: 'switch', slot: 2 })
      .mockResolvedValueOnce({ kind: 'switch', slot: 3 });
    chain.host.resume = vi.fn(async () => {
      resumeCount += 1;
      if (resumeCount === 1) {
        chain.recovery.observe('s', { type: 'turn.started', turnId: 2 });
        chain.recovery.observe('s', { ...quotaError, turnId: 2 });
        chain.recovery.observe('s', { ...quotaEnded, turnId: 2 });
      }
    });
    chain.recovery.notePrompt('s', { text: 'chain' });
    chain.recovery.observe('s', quotaError);
    chain.recovery.observe('s', quotaEnded);
    const first = chain.recovery.pendingOutcome('s');
    expect(first).toBeDefined();
    let secondFromCallback: ReturnType<typeof chain.recovery.pendingOutcome>;
    await first?.then((res) => {
      expect(res).toBe('resumed');
      secondFromCallback = chain.recovery.pendingOutcome('s');
    });
    expect(secondFromCallback).toBeDefined();
    expect(secondFromCallback).not.toBe(first);
    await expect(secondFromCallback).resolves.toBe('resumed');

    const chainThenTransient = harness();
    chainThenTransient.host.resume = vi.fn(async () => {
      chainThenTransient.recovery.observe('s', { type: 'turn.started', turnId: 2 });
      chainThenTransient.recovery.observe('s', { type: 'error', turnId: 2, source: 'provider', message: '500', code: 'antigravity-transient', transient: true });
      chainThenTransient.recovery.observe('s', { type: 'turn.ended', turnId: 2, stopReason: 'error' });
    });
    chainThenTransient.recovery.notePrompt('s', { text: 'chain-nonquota' });
    chainThenTransient.recovery.observe('s', quotaError);
    chainThenTransient.recovery.observe('s', quotaEnded);
    await expect(chainThenTransient.recovery.pendingOutcome('s')).resolves.toBe('failed');
    expect(chainThenTransient.recovery.pendingOutcome('s')).toBeUndefined();
  });

  it('isHandovering 仅在 host.handover 期间为 true（含抛错恢复），activateSlot 透传宿主实现', async () => {
    const activateSlot = vi.fn();
    let releaseHandover: (() => void) | undefined;
    const { host, recovery } = harness({ kind: 'switch', slot: 2 }, {
      activateSlot,
      handover: vi.fn(() => new Promise<void>((resolve, reject) => {
        releaseHandover = () => reject(new Error('handover-failed'));
        void resolve;
      })),
    });
    expect(recovery.isHandovering('s')).toBe(false);
    recovery.notePrompt('s', { text: 'handover-window' });
    recovery.observe('s', quotaError);
    recovery.observe('s', quotaEnded);
    await vi.waitFor(() => expect(host.handover).toHaveBeenCalled());
    expect(recovery.isHandovering('s')).toBe(true);
    const outcome = recovery.pendingOutcome('s');
    releaseHandover?.();
    await expect(outcome).resolves.toBe('failed');
    expect(recovery.isHandovering('s')).toBe(false);

    recovery.activateSlot(3);
    expect(activateSlot).toHaveBeenCalledWith(3);
  });

  it('Pro 会员掉落（antigravity-model-unavailable）带 model-unavailable 上下文切到可用 Pro 槽并原会话续跑', async () => {
    const noteModelUnavailable = vi.fn();
    const { host, recovery } = harness(
      { kind: 'switch', slot: 3 },
      {
        session: vi.fn(() => ({ slot: 1 as const, modelId: 'gemini-4-hydrogen' })),
        noteModelUnavailable,
      },
    );
    recovery.notePrompt('s', { text: '继续架构优化', effort: 'xhigh' });
    recovery.observe('s', {
      type: 'error',
      turnId: 1,
      source: 'provider',
      message: 'Thinking level "xhigh" is not offered for model "Gemini 3.8 Flash"',
      code: 'antigravity-model-unavailable',
      transient: false,
    });
    recovery.observe('s', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    await recovery.pending('s');

    expect(noteModelUnavailable).toHaveBeenCalledWith(1, 'gemini-4-hydrogen');
    expect(host.findFailover).toHaveBeenCalledWith(1, 'gemini-4-hydrogen', {
      reason: 'model-unavailable',
      sessionId: 's',
    });
    expect(host.handover).toHaveBeenCalledWith('s', 3, true);
    expect(host.resume).toHaveBeenCalledWith('s', '继续架构优化', undefined, 'xhigh');
    expect(String(vi.mocked(host.announce).mock.calls[0]?.[1] ?? '')).toContain('gemini-4-hydrogen');

    const unavailable = harness(
      { kind: 'model-unavailable' },
      { session: vi.fn(() => ({ slot: 1 as const, modelId: 'gemini-4-hydrogen' })) },
    );
    unavailable.recovery.notePrompt('s', { text: '继续' });
    unavailable.recovery.observe('s', {
      type: 'error',
      turnId: 1,
      source: 'provider',
      message: 'selected model "gemini-4-hydrogen" is not available',
      code: 'antigravity-model-unavailable',
      transient: false,
    });
    unavailable.recovery.observe('s', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    await unavailable.recovery.pending('s');
    expect(unavailable.host.handover).not.toHaveBeenCalled();
    expect(unavailable.host.resume).not.toHaveBeenCalled();
    expect(String(vi.mocked(unavailable.host.announce).mock.calls[0]?.[1] ?? '')).toContain('不支持模型 gemini-4-hydrogen');
  });

  it('recoverModelUnavailableBeforeTurn 在首包发出前完成切号交接且 replayOriginal=false', async () => {
    const { host, recovery } = harness(
      { kind: 'switch', slot: 2 },
      { session: vi.fn(() => ({ slot: 5, modelId: 'gemini-4-hydrogen' })) },
    );
    const ok = await recovery.recoverModelUnavailableBeforeTurn('s');
    expect(ok).toBe(true);
    expect(host.findFailover).toHaveBeenCalledWith(5, 'gemini-4-hydrogen', {
      reason: 'model-unavailable',
      sessionId: 's',
    });
    expect(host.handover).toHaveBeenCalledWith('s', 2, false);
    expect(host.resume).not.toHaveBeenCalled();
  });

  it('candidates-unconfirmed 提示备用账号探测失败而非均无可用额度，且不交接续跑', async () => {
    const quotaCase = harness({ kind: 'candidates-unconfirmed' });
    quotaCase.recovery.notePrompt('s', { text: '继续' });
    quotaCase.recovery.observe('s', quotaError);
    quotaCase.recovery.observe('s', quotaEnded);
    await quotaCase.recovery.pending('s');
    expect(quotaCase.host.handover).not.toHaveBeenCalled();
    expect(quotaCase.host.resume).not.toHaveBeenCalled();
    expect(String(vi.mocked(quotaCase.host.announce).mock.calls[0]?.[1] ?? '')).toContain('未能核实备用账号的可用额度');

    const modelCase = harness(
      { kind: 'candidates-unconfirmed' },
      { session: vi.fn(() => ({ slot: 1 as const, modelId: 'gemini-4-hydrogen' })) },
    );
    modelCase.recovery.notePrompt('s', { text: '继续' });
    modelCase.recovery.observe('s', {
      type: 'error',
      turnId: 1,
      source: 'provider',
      message: 'selected model "gemini-4-hydrogen" is not available',
      code: 'antigravity-model-unavailable',
      transient: false,
    });
    modelCase.recovery.observe('s', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    await modelCase.recovery.pending('s');
    expect(modelCase.host.handover).not.toHaveBeenCalled();
    expect(String(vi.mocked(modelCase.host.announce).mock.calls[0]?.[1] ?? '')).toContain('部分备用账号探测失败');
  });

  it('无人值守自动任务（unattendedAuto=true）禁止自动跨账号轮换续跑，但遇到 403 / ToS 仍执行粘性熔断', async () => {
    const { host, recovery } = harness(
      { kind: 'switch', slot: 2 },
      { session: vi.fn(() => ({ slot: 1 as const, modelId: 'gemini-4-hydrogen' })) },
    );

    recovery.notePrompt('s-cron', { text: 'scheduled job', unattendedAuto: true });

    // 首包前预检亦禁止对无人值守定时任务跨号轮换
    await expect(recovery.recoverModelUnavailableBeforeTurn('s-cron')).resolves.toBe(false);
    expect(host.findFailover).not.toHaveBeenCalled();
    expect(host.handover).not.toHaveBeenCalled();

    // 回合内额度耗尽：不查备用号、不切号、不续跑
    recovery.observe('s-cron', quotaError);
    recovery.observe('s-cron', quotaEnded);
    await recovery.pending('s-cron');
    expect(host.findFailover).not.toHaveBeenCalled();
    expect(host.handover).not.toHaveBeenCalled();
    expect(host.resume).not.toHaveBeenCalled();

    // 回合内命中 403 / ToS：仍必须调用 markRestricted(1) 锁死槽位
    recovery.notePrompt('s-cron', { text: 'scheduled job 2', unattendedAuto: true });
    recovery.observe('s-cron', { ...quotaError, code: 'antigravity-account-restricted', quotaExhausted: false });
    recovery.observe('s-cron', quotaEnded);
    await recovery.pending('s-cron');
    expect(host.markRestricted).toHaveBeenCalledWith(1);
    expect(host.handover).not.toHaveBeenCalled();

    // Goal 路径同样支持 unattendedAuto：额度耗尽不切号，403 仍执行熔断
    recovery.noteGoal('s-cron', 'scheduled goal', undefined, { unattendedAuto: true });
    recovery.observe('s-cron', quotaError);
    recovery.observe('s-cron', quotaEnded);
    await recovery.pending('s-cron');
    expect(host.findFailover).not.toHaveBeenCalled();
    expect(host.resumeGoal).not.toHaveBeenCalled();

    recovery.noteGoal('s-cron', 'scheduled goal 2', undefined, { unattendedAuto: true });
    recovery.observe('s-cron', { ...quotaError, code: 'antigravity-account-restricted', quotaExhausted: false });
    recovery.observe('s-cron', quotaEnded);
    await recovery.pending('s-cron');
    expect(host.markRestricted).toHaveBeenCalledTimes(2);
    expect(host.handover).not.toHaveBeenCalled();
  });

  it('首轮 end_turn 结束后，后台自起接续回合（self-resumed / transcript）命中配额耗尽仍自动切号并发“继续”续跑', async () => {
    const { host, recovery } = harness(
      { kind: 'switch', slot: 8 },
      { session: vi.fn(() => ({ slot: 7 as const, modelId: 'gemini-4-hydrogen', effort: 'xhigh' })) },
    );

    // Turn 1: 用户发起 prompt，派发后台任务后以 end_turn 正常收束
    recovery.notePrompt('s', { text: '按计划推进架构整改', effort: 'xhigh' });
    recovery.observe('s', { type: 'turn.started', turnId: 1 });
    recovery.observe('s', tool);
    recovery.observe('s', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true });

    // Turn 2: 后台子代理完成后自起接续，正常 background 收束
    recovery.observe('s', { type: 'turn.started', turnId: 2 });
    recovery.observe('s', { type: 'turn.ended', turnId: 2, stopReason: 'background', backgroundPending: true });

    // Turn 3: 下一轮自起接续回合中途命中额度耗尽（无新的 notePrompt）
    recovery.observe('s', { type: 'turn.started', turnId: 3 });
    recovery.observe('s', { ...quotaError, turnId: 3 });
    recovery.observe('s', { ...quotaEnded, turnId: 3 });
    await recovery.pending('s');

    expect(host.findFailover).toHaveBeenCalledWith(7, 'gemini-4-hydrogen', { sessionId: 's' });
    expect(host.handover).toHaveBeenCalledWith('s', 8, false);
    expect(host.resume).toHaveBeenCalledWith('s', '继续', undefined, 'xhigh');
    expect(host.announce).toHaveBeenCalledOnce();

    // 无人值守定时任务的后台接续回合同样继承 unattendedAuto=true，不自动切号但 403 仍熔断
    const cron = harness(
      { kind: 'switch', slot: 2 },
      { session: vi.fn(() => ({ slot: 1 as const, modelId: 'gemini-4-hydrogen' })) },
    );
    cron.recovery.notePrompt('s-cron-bg', { text: 'cron task', unattendedAuto: true });
    cron.recovery.observe('s-cron-bg', { type: 'turn.started', turnId: 1 });
    cron.recovery.observe('s-cron-bg', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    cron.recovery.observe('s-cron-bg', { type: 'turn.started', turnId: 2 });
    cron.recovery.observe('s-cron-bg', { ...quotaError, turnId: 2 });
    cron.recovery.observe('s-cron-bg', { ...quotaEnded, turnId: 2 });
    await cron.recovery.pending('s-cron-bg');
    expect(cron.host.findFailover).not.toHaveBeenCalled();
    expect(cron.host.handover).not.toHaveBeenCalled();

    cron.recovery.observe('s-cron-bg', { type: 'turn.started', turnId: 3 });
    cron.recovery.observe('s-cron-bg', {
      ...quotaError,
      turnId: 3,
      code: 'antigravity-account-restricted',
      quotaExhausted: false,
    });
    cron.recovery.observe('s-cron-bg', { ...quotaEnded, turnId: 3 });
    await cron.recovery.pending('s-cron-bg');
    expect(cron.host.markRestricted).toHaveBeenCalledWith(1);
  });
});

describe('AntigravityRecovery · Signal (b) 观测打点与 Pre-Turn 静默交接', () => {
  it('observe() 仅在真实成功回合调用 markSlotChannelHealthy，配额失败同步调用 noteQuotaSuspect', () => {
    const markSlotChannelHealthy = vi.fn();
    const noteQuotaSuspect = vi.fn();
    const { recovery } = harness(
      { kind: 'switch', slot: 2 },
      {
        session: vi.fn(() => ({ slot: 3 as const, modelId: 'claude-sonnet-4-6' })),
        autoSwitchEnabled: vi.fn(() => false),
        markSlotChannelHealthy,
        noteQuotaSuspect,
      },
    );

    // 1) 无统计无用量的空 background（如压缩回合）不标健康
    recovery.observe('s', { type: 'turn.started', turnId: 1 });
    recovery.observe('s', { type: 'turn.ended', turnId: 1, stopReason: 'background' });
    expect(markSlotChannelHealthy).not.toHaveBeenCalled();

    // 2) 带 showStats: true 的 background 成功回合标健康（优先使用 resolvedModel）
    recovery.observe('s', { type: 'turn.started', turnId: 2 });
    recovery.observe('s', {
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'background',
      showStats: true,
      resolvedModel: 'claude-opus-4-6',
    });
    expect(markSlotChannelHealthy).toHaveBeenCalledWith(3, 'claude-opus-4-6');

    // 3) end_turn 带非零 usage 正常回合标健康；userStopped 不标健康
    markSlotChannelHealthy.mockClear();
    recovery.observe('s', { type: 'turn.started', turnId: 3 });
    recovery.observe('s', {
      type: 'turn.ended',
      turnId: 3,
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 20 },
    });
    expect(markSlotChannelHealthy).toHaveBeenCalledWith(3, 'claude-sonnet-4-6');

    markSlotChannelHealthy.mockClear();
    recovery.observe('s', { type: 'turn.started', turnId: 4 });
    recovery.observe('s', { type: 'turn.ended', turnId: 4, stopReason: 'end_turn', userStopped: true });
    expect(markSlotChannelHealthy).not.toHaveBeenCalled();

    // 4) 同 turnId 先收到 error 后非 error 收尾不标健康
    recovery.observe('s', { type: 'turn.started', turnId: 5 });
    recovery.observe('s', { type: 'error', turnId: 5, source: 'provider', message: 'boom' });
    recovery.observe('s', { type: 'turn.ended', turnId: 5, stopReason: 'end_turn' });
    expect(markSlotChannelHealthy).not.toHaveBeenCalled();

    // 5) 配额怀疑在 turn.ended 结算；error 到达时不提前污染主会话当前模型通道
    recovery.observe('s', { type: 'turn.started', turnId: 6 });
    recovery.observe('s', { ...quotaError, turnId: 6 });
    expect(noteQuotaSuspect).not.toHaveBeenCalled();
    recovery.observe('s', { type: 'turn.ended', turnId: 6, stopReason: 'error', userStopped: true });
    expect(noteQuotaSuspect).toHaveBeenCalledTimes(1);
    expect(noteQuotaSuspect).toHaveBeenCalledWith(3, 'claude-sonnet-4-6');

    // 6) turn.ended 携带 resolvedModel 时按实际执行模型打点
    noteQuotaSuspect.mockClear();
    recovery.observe('s', { type: 'turn.started', turnId: 7 });
    recovery.observe('s', { ...quotaError, turnId: 7 });
    expect(noteQuotaSuspect).not.toHaveBeenCalled();
    recovery.observe('s', { ...quotaEnded, turnId: 7, resolvedModel: 'claude-opus-4-6' });
    expect(noteQuotaSuspect).toHaveBeenCalledTimes(1);
    expect(noteQuotaSuspect).toHaveBeenLastCalledWith(3, 'claude-opus-4-6');
  });

  it('recoverCooledSlotBeforeTurn 遵循全部门禁、handovering/pending 锁与 skipSeed/公告契约', async () => {
    const activeHints = [{ sessionId: 'other', slot: 2 as const, modelId: 'gemini-3-flash' }];
    let releaseHandover!: () => void;
    const handoverGate = new Promise<void>((r) => { releaseHandover = r; });
    const pickPreTurnFailover = vi.fn<NonNullable<AntigravityRecoveryHost['pickPreTurnFailover']>>(() => ({
      kind: 'switch',
      fromSlot: 1,
      toSlot: 2,
      reason: 'cached-quota',
    }));
    const handover = vi.fn(async () => { await handoverGate; });
    const { host, recovery } = harness(undefined, {
      session: vi.fn(() => ({ slot: 1 as const, modelId: 'gemini-3-flash' })),
      pickPreTurnFailover,
      handover,
      activeSessions: () => activeHints,
    });

    // 1) skipSeed: true → activateSlot:false, skipSeed:true，不发公告，且执行期 isHandovering=true 且纳入 pending()
    const p1 = recovery.recoverCooledSlotBeforeTurn('s', { replayOriginal: false, skipSeed: true });
    expect(recovery.isHandovering('s')).toBe(true);
    const pendingDuringPreTurn = recovery.pending('s');
    expect(pendingDuringPreTurn).toBeInstanceOf(Promise);
    releaseHandover();
    await expect(pendingDuringPreTurn).resolves.toBeUndefined();
    await expect(p1).resolves.toBe(true);
    expect(recovery.isHandovering('s')).toBe(false);
    expect(recovery.pending('s')).toBeUndefined();
    expect(pickPreTurnFailover).toHaveBeenCalledWith(1, 'gemini-3-flash', {
      sessionId: 's',
      activeSessions: activeHints,
    });
    expect(handover).toHaveBeenCalledWith('s', 2, false, { activateSlot: false, skipSeed: true });
    expect(host.announce).not.toHaveBeenCalled();

    // 2) skipSeed: false 且 announce 失败 → 仍返回 true 且不回滚，公告内容为非告警式事实提示
    handover.mockResolvedValue(undefined);
    vi.mocked(host.announce).mockRejectedValueOnce(new Error('announce failed'));
    await expect(
      recovery.recoverCooledSlotBeforeTurn('s', { replayOriginal: true, skipSeed: false, modelId: 'claude-sonnet-4-6' }),
    ).resolves.toBe(true);
    expect(handover).toHaveBeenLastCalledWith('s', 2, true, { activateSlot: false, skipSeed: false });
    expect(String(vi.mocked(host.announce).mock.calls[0]?.[1] ?? '')).toContain('仍在额度冷却中');

    // 3) unattendedAuto / autoSwitchEnabled=false / stay 门禁拦截
    recovery.notePrompt('s-cron', { text: 'cron', unattendedAuto: true });
    await expect(recovery.recoverCooledSlotBeforeTurn('s-cron', { replayOriginal: false, skipSeed: true })).resolves.toBe(false);

    vi.mocked(host.autoSwitchEnabled).mockReturnValue(false);
    await expect(recovery.recoverCooledSlotBeforeTurn('s', { replayOriginal: false, skipSeed: true })).resolves.toBe(false);

    vi.mocked(host.autoSwitchEnabled).mockReturnValue(true);
    pickPreTurnFailover.mockReturnValueOnce({ kind: 'stay' });
    await expect(recovery.recoverCooledSlotBeforeTurn('s', { replayOriginal: false, skipSeed: true })).resolves.toBe(false);
  });

  it('切号续跑透传 commandId、resume 内部 notePrompt 不覆写 resumed 结果、失败/取消通知 onRecoveryAborted', async () => {
    const onRecoveryAborted = vi.fn();
    let recoveryRef!: AntigravityRecovery;
    const { host, recovery } = harness(
      { kind: 'switch', slot: 2 },
      {
        onRecoveryAborted,
        resume: vi.fn(async (sessionId, text, attachments, effort, commandId) => {
          // 模拟真实 SessionManager.prompt 在 resume 内部同步 notePrompt 替换 attempt
          recoveryRef.notePrompt(sessionId, { text, attachments, effort, commandId });
        }),
      },
    );
    recoveryRef = recovery;

    recovery.notePrompt('s', { text: 'race task', effort: 'xhigh', commandId: 'cmd-race-1' });
    recovery.observe('s', quotaError);
    recovery.observe('s', quotaEnded);
    const outcomePromise = recovery.pendingOutcome('s');
    expect(outcomePromise).toBeDefined();
    await expect(outcomePromise).resolves.toBe('resumed');
    expect(host.resume).toHaveBeenCalledWith('s', 'race task', undefined, 'xhigh', 'cmd-race-1');
    expect(onRecoveryAborted).not.toHaveBeenCalled();

    // bindCommandId 可在 turn.ended 时补挂 commandId，且 exhausted 时回调 onRecoveryAborted(error)
    const aborted = vi.fn();
    const exhaustedHarness = harness({ kind: 'exhausted' }, { onRecoveryAborted: aborted });
    exhaustedHarness.recovery.notePrompt('s-ex', { text: 'plan' });
    exhaustedHarness.recovery.observe('s-ex', quotaError);
    exhaustedHarness.recovery.observe('s-ex', quotaEnded);
    exhaustedHarness.recovery.bindCommandId('s-ex', 'cmd-late');
    await expect(exhaustedHarness.recovery.pendingOutcome('s-ex')).resolves.toBe('failed');
    expect(aborted).toHaveBeenCalledWith('s-ex', 'error', 'cmd-late');

    // 探测中 cancel 时回调 onRecoveryAborted(cancelled)
    let resolveProbe!: (v: AntigravityFailoverResult) => void;
    const cancelAborted = vi.fn();
    const cancelHarness = harness(undefined, {
      onRecoveryAborted: cancelAborted,
      findFailover: vi.fn(() => new Promise<AntigravityFailoverResult>((r) => { resolveProbe = r; })),
    });
    cancelHarness.recovery.notePrompt('s-can', { text: 'plan', commandId: 'cmd-can' });
    cancelHarness.recovery.observe('s-can', quotaError);
    cancelHarness.recovery.observe('s-can', quotaEnded);
    const cancelOutcome = cancelHarness.recovery.pendingOutcome('s-can');
    await cancelHarness.recovery.cancel('s-can');
    resolveProbe({ kind: 'switch', slot: 2 });
    await expect(cancelOutcome).resolves.toBe('cancelled');
    expect(cancelAborted).toHaveBeenCalledWith('s-can', 'cancelled', 'cmd-can');

    // resume 内部先 notePrompt 再抛错时，outcome 必须保持 failed（绝不误判为 cancelled）且触发 onRecoveryAborted(error)
    const resumeFailAborted = vi.fn();
    let failRef!: AntigravityRecovery;
    const resumeFailHarness = harness(
      { kind: 'switch', slot: 2 },
      {
        onRecoveryAborted: resumeFailAborted,
        resume: vi.fn(async (sessionId, text, attachments, effort, commandId) => {
          failRef.notePrompt(sessionId, { text, attachments, effort, commandId });
          throw new Error('slot 2 start failed');
        }),
      },
    );
    failRef = resumeFailHarness.recovery;
    resumeFailHarness.recovery.notePrompt('s-rf', { text: 'plan', commandId: 'cmd-rf' });
    resumeFailHarness.recovery.observe('s-rf', quotaError);
    resumeFailHarness.recovery.observe('s-rf', quotaEnded);
    await expect(resumeFailHarness.recovery.pendingOutcome('s-rf')).resolves.toBe('failed');
    expect(resumeFailAborted).toHaveBeenCalledWith('s-rf', 'error', 'cmd-rf');

    // resume 抛出 AbortError（如交接后新槽就绪前中止）：outcome 必须为 cancelled 且绝不发虚假续跑公告
    const abortAborted = vi.fn();
    const abortHarness = harness(
      { kind: 'switch', slot: 2 },
      {
        onRecoveryAborted: abortAborted,
        resume: vi.fn(async () => {
          const err = new Error('aborted before start');
          err.name = 'AbortError';
          throw err;
        }),
      },
    );
    abortHarness.recovery.notePrompt('s-ab', { text: 'plan', commandId: 'cmd-ab' });
    abortHarness.recovery.observe('s-ab', quotaError);
    abortHarness.recovery.observe('s-ab', quotaEnded);
    await expect(abortHarness.recovery.pendingOutcome('s-ab')).resolves.toBe('cancelled');
    expect(abortHarness.host.announce).not.toHaveBeenCalled();
    expect(abortAborted).toHaveBeenCalledWith('s-ab', 'cancelled', 'cmd-ab');

    // 探测中被外部新 prompt 抢占（superseded）：仍须通知 onRecoveryAborted 清理旧 commandId
    let resolveSuperseded!: (v: AntigravityFailoverResult) => void;
    const supersededAborted = vi.fn();
    const supersededHarness = harness(undefined, {
      onRecoveryAborted: supersededAborted,
      findFailover: vi.fn(() => new Promise<AntigravityFailoverResult>((r) => { resolveSuperseded = r; })),
    });
    supersededHarness.recovery.notePrompt('s-sup', { text: 'old', commandId: 'cmd-old' });
    supersededHarness.recovery.observe('s-sup', quotaError);
    supersededHarness.recovery.observe('s-sup', quotaEnded);
    const supOutcome = supersededHarness.recovery.pendingOutcome('s-sup');
    supersededHarness.recovery.notePrompt('s-sup', { text: 'new', commandId: 'cmd-new' });
    resolveSuperseded({ kind: 'switch', slot: 2 });
    await expect(supOutcome).resolves.toBe('cancelled');
    expect(supersededAborted).toHaveBeenCalledWith('s-sup', 'cancelled', 'cmd-old');

    // noteGoal / resumeGoal 透传 commandId
    const goalHarness = harness({ kind: 'switch', slot: 2 });
    goalHarness.recovery.noteGoal('s-goal', 'ship feature', undefined, { commandId: 'cmd-goal-1' });
    goalHarness.recovery.observe('s-goal', quotaError);
    goalHarness.recovery.observe('s-goal', quotaEnded);
    await expect(goalHarness.recovery.pendingOutcome('s-goal')).resolves.toBe('resumed');
    expect(goalHarness.host.resumeGoal).toHaveBeenCalledWith('s-goal', 'ship feature', undefined, 'cmd-goal-1');
  });

  it('pickBalancedSlot 透传活跃会话快照并在单账号或已释放时安全返回 undefined', async () => {
    const activeHints = [{ sessionId: 'r1', slot: 1 as const, modelId: 'gemini-4-hydrogen' }];
    const pickBalancedSlot = vi.fn(() => 2 as const);
    let supported = true;
    const { recovery } = harness(undefined, {
      multiAccountSupported: () => supported,
      activeSessions: () => activeHints,
      pickBalancedSlot,
    });

    expect(
      recovery.pickBalancedSlot({ sessionId: 'r2', modelId: 'gemini-4-hydrogen', preferredSlot: 1 }),
    ).toBe(2);
    expect(pickBalancedSlot).toHaveBeenCalledWith({
      sessionId: 'r2',
      modelId: 'gemini-4-hydrogen',
      preferredSlot: 1,
      activeSessions: activeHints,
    });

    supported = false;
    expect(recovery.pickBalancedSlot({ sessionId: 'r3', modelId: 'gemini-4-hydrogen' })).toBeUndefined();

    supported = true;
    await recovery.dispose();
    expect(recovery.pickBalancedSlot({ sessionId: 'r4', modelId: 'gemini-4-hydrogen' })).toBeUndefined();
  });

  it('自动切号与限流熔断公告统一以 #N (email) 展示账号 ID，缺邮箱时仅展示 #N', async () => {
    const emails: Record<number, string> = {
      9: 'nine@example.com',
      3: 'three@example.com',
    };
    const slotEmail = vi.fn((slot: number) => emails[slot]);

    // 1) 回合内配额耗尽自动切号
    const quotaCase = harness(
      { kind: 'switch', slot: 3 },
      { session: vi.fn(() => ({ slot: 9, modelId: 'gemini-4-hydrogen' })), slotEmail },
    );
    quotaCase.recovery.notePrompt('s-q', { text: 'task' });
    quotaCase.recovery.observe('s-q', quotaError);
    quotaCase.recovery.observe('s-q', quotaEnded);
    await quotaCase.recovery.pending('s-q');
    const quotaMsg = String(vi.mocked(quotaCase.host.announce).mock.calls[0]?.[1] ?? '');
    expect(quotaMsg).toContain('#9 (nine@example.com)');
    expect(quotaMsg).toContain('#3 (three@example.com)');
    expect(quotaMsg).not.toContain('账号 9');

    // 2) 回合内模型不可用自动切号
    const modelCase = harness(
      { kind: 'switch', slot: 3 },
      { session: vi.fn(() => ({ slot: 9, modelId: 'claude-sonnet-4-6' })), slotEmail },
    );
    modelCase.recovery.notePrompt('s-m', { text: 'task' });
    modelCase.recovery.observe('s-m', {
      type: 'error',
      turnId: 1,
      source: 'provider',
      message: 'model unavailable',
      code: 'antigravity-model-unavailable',
    });
    modelCase.recovery.observe('s-m', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    await modelCase.recovery.pending('s-m');
    const modelMsg = String(vi.mocked(modelCase.host.announce).mock.calls[0]?.[1] ?? '');
    expect(modelMsg).toContain('#9 (nine@example.com)');
    expect(modelMsg).toContain('#3 (three@example.com)');

    // 3) 首包前模型不可用预检切号 & Pre-Turn 冷却预切
    const preModel = harness(
      { kind: 'switch', slot: 3 },
      { session: vi.fn(() => ({ slot: 9, modelId: 'gemini-4-hydrogen' })), slotEmail },
    );
    await expect(preModel.recovery.recoverModelUnavailableBeforeTurn('s-pm')).resolves.toBe(true);
    const preModelMsg = String(vi.mocked(preModel.host.announce).mock.calls[0]?.[1] ?? '');
    expect(preModelMsg).toContain('#9 (nine@example.com)');
    expect(preModelMsg).toContain('#3 (three@example.com)');

    const preCool = harness(undefined, {
      session: vi.fn(() => ({ slot: 9, modelId: 'gemini-3-flash' })),
      pickPreTurnFailover: vi.fn(() => ({ kind: 'switch' as const, fromSlot: 9, toSlot: 3, reason: 'cached-quota' as const })),
      slotEmail,
    });
    await expect(preCool.recovery.recoverCooledSlotBeforeTurn('s-pc', { replayOriginal: false, skipSeed: false })).resolves.toBe(true);
    const preCoolMsg = String(vi.mocked(preCool.host.announce).mock.calls[0]?.[1] ?? '');
    expect(preCoolMsg).toContain('#9 (nine@example.com)');
    expect(preCoolMsg).toContain('#3 (three@example.com)');

    // 4) 账号受限熔断与无邮箱回落
    const restricted = harness(undefined, {
      session: vi.fn(() => ({ slot: 9, modelId: 'gemini-4-hydrogen' })),
      slotEmail,
    });
    restricted.recovery.notePrompt('s-r', { text: 'task' });
    restricted.recovery.observe('s-r', { ...quotaError, code: 'antigravity-account-restricted', quotaExhausted: false });
    restricted.recovery.observe('s-r', quotaEnded);
    await restricted.recovery.pending('s-r');
    expect(String(vi.mocked(restricted.host.announce).mock.calls[0]?.[1] ?? '')).toContain('#9 (nine@example.com)');

    const noEmail = harness(
      { kind: 'switch', slot: 4 },
      { session: vi.fn(() => ({ slot: 2, modelId: 'gemini-4-hydrogen' })), slotEmail },
    );
    noEmail.recovery.notePrompt('s-ne', { text: 'task' });
    noEmail.recovery.observe('s-ne', quotaError);
    noEmail.recovery.observe('s-ne', quotaEnded);
    await noEmail.recovery.pending('s-ne');
    const noEmailMsg = String(vi.mocked(noEmail.host.announce).mock.calls[0]?.[1] ?? '');
    expect(noEmailMsg).toContain('#2');
    expect(noEmailMsg).toContain('#4');
    expect(noEmailMsg).not.toContain('()');
  });

  it('unattendedAutoFor 与 lastContext 边界：Cron 经 steer/continuation/自起继承，被新 user/auto/goal 立即清除', async () => {
    const { host, recovery } = harness(
      { kind: 'switch', slot: 2 },
      { session: vi.fn(() => ({ slot: 1 as const, modelId: 'gemini-4-hydrogen' })) },
    );

    expect(recovery.unattendedAutoFor('s-ctx')).toBe(false);

    // 1) Cron 起回合 + steer 保留 unattendedAuto
    recovery.notePrompt('s-ctx', { text: 'cron job', unattendedAuto: true });
    expect(recovery.unattendedAutoFor('s-ctx')).toBe(true);
    recovery.noteSteer('s-ctx', 'steer detail');
    expect(recovery.unattendedAutoFor('s-ctx')).toBe(true);

    // 2) 非配额错误结束删掉 Attempt 后，仍从 lastContext 读回 true（供瞬时重试起链快照）
    recovery.observe('s-ctx', { type: 'turn.started', turnId: 1 });
    recovery.observe('s-ctx', { type: 'error', turnId: 1, source: 'provider', message: '503', quotaExhausted: false });
    recovery.observe('s-ctx', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    expect(recovery.unattendedAutoFor('s-ctx')).toBe(true);

    // 3) 自起接续回合继承 Cron 标记
    recovery.observe('s-ctx', { type: 'turn.started', turnId: 2 });
    expect(recovery.unattendedAutoFor('s-ctx')).toBe(true);
    recovery.observe('s-ctx', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    expect(recovery.unattendedAutoFor('s-ctx')).toBe(true);

    // 4) 新普通 auto / user prompt（如 XAgent 回传、赛马交付、手动运行）立即清除旧 Cron 标记并允许切号
    recovery.notePrompt('s-ctx', { text: 'xagent return payload' });
    expect(recovery.unattendedAutoFor('s-ctx')).toBe(false);
    recovery.observe('s-ctx', { type: 'turn.started', turnId: 3 });
    recovery.observe('s-ctx', { ...quotaError, turnId: 3 });
    recovery.observe('s-ctx', { ...quotaEnded, turnId: 3 });
    await recovery.pending('s-ctx');
    expect(host.findFailover).toHaveBeenCalledTimes(1);
    expect(host.handover).toHaveBeenCalledWith('s-ctx', 2, true);

    // 5) Cron 之后用户发起 noteGoal 同样清除旧 Cron 标记
    recovery.notePrompt('s-ctx', { text: 'cron again', unattendedAuto: true });
    expect(recovery.unattendedAutoFor('s-ctx')).toBe(true);
    recovery.noteGoal('s-ctx', 'user goal');
    expect(recovery.unattendedAutoFor('s-ctx')).toBe(false);

    // 6) dispose 清空上下文
    recovery.notePrompt('s-ctx', { text: 'cron before dispose', unattendedAuto: true });
    await recovery.dispose();
    expect(recovery.unattendedAutoFor('s-ctx')).toBe(false);
  });

  it('Attempt 被正常 turn.ended 清理后区分调用上下文：Prompt 预切与显式 Cron 仍拦截，非 Prompt 冷启动不被历史 lastContext 误拦', async () => {
    const pickPreTurnFailover = vi.fn(() => ({
      kind: 'switch' as const,
      fromSlot: 1 as const,
      toSlot: 2 as const,
      reason: 'cached-quota' as const,
    }));
    const { host, recovery } = harness(
      { kind: 'switch', slot: 2 },
      {
        session: vi.fn(() => ({ slot: 1 as const, modelId: 'gemini-4-hydrogen' })),
        pickPreTurnFailover,
      },
    );

    // 1) Cron 写入 Attempt + lastContext，随后正常 turn.ended 清掉 Attempt 但保留 lastContext
    recovery.notePrompt('s-cleared', { text: 'cron job', unattendedAuto: true });
    recovery.observe('s-cleared', { type: 'turn.started', turnId: 1 });
    recovery.observe('s-cleared', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    expect(recovery.unattendedAutoFor('s-cleared')).toBe(true);

    // Prompt 预切（includeLastContext）与显式 Cron 启动（unattendedAuto:true）仍必须拦截
    await expect(recovery.recoverModelUnavailableBeforeTurn('s-cleared')).resolves.toBe(false);
    await expect(
      recovery.recoverCooledSlotBeforeTurn('s-cleared', { replayOriginal: false, skipSeed: true }),
    ).resolves.toBe(false);
    await expect(
      recovery.failoverModelUnavailableSlot('s-cleared', { deferNotice: true, unattendedAuto: true }),
    ).resolves.toEqual({ kind: 'failed' });
    expect(host.findFailover).not.toHaveBeenCalled();
    expect(pickPreTurnFailover).not.toHaveBeenCalled();
    expect(host.handover).not.toHaveBeenCalled();

    // 非 Prompt 冷启动（如用户选择会话 warmUp / 手动压缩）未传 unattendedAuto 且无活跃 Attempt：绝不得被历史 lastContext 误拦
    await expect(recovery.failoverModelUnavailableSlot('s-cleared', { deferNotice: true })).resolves.toEqual({
      kind: 'switch',
      fromSlot: 1,
      toSlot: 2,
      modelId: 'gemini-4-hydrogen',
    });
    expect(host.findFailover).toHaveBeenCalledTimes(1);

    // 2) 异步 findFailover 期间切入 Cron：Prompt 预切与冷启动均在决策返回后重查并拒绝切号
    let resolveProbe!: (res: { kind: 'switch'; slot: 2 }) => void;
    const asyncProbe = new Promise<{ kind: 'switch'; slot: 2 }>((resolve) => {
      resolveProbe = resolve;
    });
    const racing = harness(
      { kind: 'switch', slot: 2 },
      {
        session: vi.fn(() => ({ slot: 1 as const, modelId: 'gemini-4-hydrogen' })),
        findFailover: vi.fn(() => asyncProbe),
      },
    );
    racing.recovery.notePrompt('s-race', { text: 'user prompt' });
    const pendingRecover = racing.recovery.recoverModelUnavailableBeforeTurn('s-race');
    racing.recovery.notePrompt('s-race', { text: 'cron took over', unattendedAuto: true });
    resolveProbe({ kind: 'switch', slot: 2 });
    await expect(pendingRecover).resolves.toBe(false);
    expect(racing.host.handover).not.toHaveBeenCalled();

    // 2b) 实时 getter 形式的 unattendedAuto：在 await findFailover 期间动态翻为 true（即便无活跃 Attempt），返回后重查同样拒绝切号
    let resolveDynamicProbe!: (res: { kind: 'switch'; slot: 2 }) => void;
    const dynamicProbe = new Promise<{ kind: 'switch'; slot: 2 }>((resolve) => {
      resolveDynamicProbe = resolve;
    });
    const dynamicRacing = harness(
      { kind: 'switch', slot: 2 },
      {
        session: vi.fn(() => ({ slot: 1 as const, modelId: 'gemini-4-hydrogen' })),
        findFailover: vi.fn(() => dynamicProbe),
      },
    );
    let liveUnattended: boolean | undefined;
    const pendingDynamic = dynamicRacing.recovery.failoverModelUnavailableSlot('s-dyn', {
      deferNotice: true,
      unattendedAuto: () => liveUnattended,
    });
    liveUnattended = true;
    resolveDynamicProbe({ kind: 'switch', slot: 2 });
    await expect(pendingDynamic).resolves.toEqual({ kind: 'failed' });

    // 3) 随后新普通 auto/user 回合清除标记后，Prompt 预切能力恢复
    recovery.notePrompt('s-cleared', { text: 'manual run' });
    expect(recovery.unattendedAutoFor('s-cleared')).toBe(false);
    await expect(recovery.recoverModelUnavailableBeforeTurn('s-cleared')).resolves.toBe(true);
    expect(host.handover).toHaveBeenCalledWith('s-cleared', 2, false);
  });

  it('切号续跑仅在首轮尚未触发工具前透传 userMsgExtras（sessionLink / dispatchContext），工具后继续保持 turnRetryText 且不重复注参', async () => {
    const preTool = harness({ kind: 'switch', slot: 2 });
    const replayExtras = {
      dispatchContext: '<dispatch_source_context id="A">Snapshot</dispatch_source_context>',
      sessionLink: {
        version: 1 as const,
        linkId: 'sl_agy_1',
        source: { sessionId: 'A', title: 'Host A' },
        awaitReturn: true,
      },
      sessionLinks: [{ id: 'r1', targetSessionId: 'C', mode: 'read' as const, readScope: 'last_turn' as const }],
    };
    preTool.recovery.notePrompt('s-pre', {
      text: 'Fix auth bug',
      effort: 'low',
      commandId: 'cmd-sl-1',
      extras: replayExtras,
    });
    preTool.recovery.observe('s-pre', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'error',
      error: 'quota',
      quotaExhausted: true,
      modelId: 'gemini-4-hydrogen',
    } as never);
    await vi.waitFor(() => {
      expect(preTool.host.resume).toHaveBeenCalledWith(
        's-pre',
        'Fix auth bug',
        undefined,
        'low',
        'cmd-sl-1',
        replayExtras,
      );
    });

    const postTool = harness({ kind: 'switch', slot: 2 });
    postTool.recovery.notePrompt('s-post', {
      text: 'Fix auth bug',
      effort: 'low',
      commandId: 'cmd-sl-2',
      extras: replayExtras,
    });
    postTool.recovery.observe('s-post', {
      type: 'tool.upsert',
      callId: 'c1',
      title: 'read',
      toolKind: 'read',
      toolName: 'read',
      status: 'completed',
    } as never);
    postTool.recovery.observe('s-post', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'error',
      error: 'quota',
      quotaExhausted: true,
      modelId: 'gemini-4-hydrogen',
    } as never);
    await vi.waitFor(() => {
      expect(postTool.host.resume).toHaveBeenCalled();
    });
    expect(vi.mocked(postTool.host.resume).mock.calls[0]).toHaveLength(5);
  });
});
