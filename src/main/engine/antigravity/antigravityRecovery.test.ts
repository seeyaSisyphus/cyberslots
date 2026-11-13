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
    expect(host.findFailover).toHaveBeenCalledWith(1, 'gemini-3.8-flash-low');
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
