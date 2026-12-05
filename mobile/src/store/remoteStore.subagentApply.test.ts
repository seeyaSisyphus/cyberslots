/**
 * @vitest-environment jsdom
 *
 * P1-4 回归锁：Claude 降级/拒收/超时（evidence: 'assumed'）归零时，
 * 手机端不得弹出「已生效」toast；仅 ack（或无降级非 assumed 引擎）可弹。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SUBAGENT_APPLY_EVENT, SUBAGENT_APPLY_RPC } from '@shared/subagentApply';
import { client, useRemoteStore } from './remoteStore';
import { t } from '../i18n';

beforeEach(() => {
  useRemoteStore.setState({ subagentApply: {}, subagentApplyEvidence: {}, toast: null });
});

function push(status: unknown): void {
  useRemoteStore.getState().handleEvent(SUBAGENT_APPLY_EVENT, status);
}

describe('手机端 subagent.applyStatus 证据档与轻反馈门控（P1-4）', () => {
  it('evidence=assumed 归零时不弹「已生效」toast', () => {
    push({ engine: 'claude', pending: 1 });
    expect(useRemoteStore.getState().toast).toBeNull();

    push({ engine: 'claude', pending: 0, evidence: 'assumed' });
    expect(useRemoteStore.getState().subagentApplyEvidence.claude).toBe('assumed');
    expect(useRemoteStore.getState().toast).toBeNull();
  });

  it('evidence=ack 归零时正常弹出「已生效」toast', () => {
    push({ engine: 'claude', pending: 1 });
    push({ engine: 'claude', pending: 0, evidence: 'ack' });
    expect(useRemoteStore.getState().subagentApplyEvidence.claude).toBe('ack');
    expect(useRemoteStore.getState().toast?.message).toBe(t('settingEffectSubagents'));
  });

  it('历史 evidence=assumed 且当帧缺省 evidence（含 reverted 归零）时不得弹出「已生效」toast', () => {
    useRemoteStore.setState({ subagentApplyEvidence: { claude: 'assumed' } });
    push({ engine: 'claude', pending: 1 });
    push({ engine: 'claude', pending: 0 });
    expect(useRemoteStore.getState().toast).toBeNull();

    // K1 超时 assumed → K2 pending → reverted 回 K1 归零（帧不重传 assumed）
    useRemoteStore.setState({ subagentApply: {}, subagentApplyEvidence: {}, toast: null });
    push({ engine: 'claude', pending: 1 });
    push({ engine: 'claude', pending: 0, evidence: 'assumed' });
    expect(useRemoteStore.getState().toast).toBeNull();
    push({ engine: 'claude', pending: 1 });
    push({ engine: 'claude', pending: 0 });
    expect(useRemoteStore.getState().toast).toBeNull();
  });

  it('refreshSubagentApplyStatus 快照携带 evidence=assumed 时恢复证据表，后续缺省 evidence 归零不得误弹「已生效」', async () => {
    const spy = vi.spyOn(client, 'call').mockResolvedValueOnce({
      statuses: [{ engine: 'claude', pending: 0, degraded: false, evidence: 'assumed' }],
    } as never);
    try {
      await useRemoteStore.getState().refreshSubagentApplyStatus();
      expect(spy.mock.calls.at(-1)?.[0]).toBe(SUBAGENT_APPLY_RPC);
      expect(useRemoteStore.getState().subagentApplyEvidence.claude).toBe('assumed');

      // 后续若再经历 pending: 1 → pending: 0 且帧未重传 evidence，必须继承快照恢复出的 assumed
      push({ engine: 'claude', pending: 1 });
      push({ engine: 'claude', pending: 0 });
      expect(useRemoteStore.getState().toast).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('refreshSubagentApplyStatus 在途时实时推送的 assumed 不被旧快照 ack 覆盖', async () => {
    let resolveCall!: (v: unknown) => void;
    const spy = vi.spyOn(client, 'call').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCall = resolve;
        }),
    );
    try {
      const inflight = useRemoteStore.getState().refreshSubagentApplyStatus();
      push({ engine: 'claude', pending: 0, evidence: 'assumed' });
      resolveCall({ statuses: [{ engine: 'claude', pending: 0, degraded: false, evidence: 'ack' }] });
      await inflight;
      expect(useRemoteStore.getState().subagentApplyEvidence.claude).toBe('assumed');
    } finally {
      spy.mockRestore();
    }
  });

  it('P2-2：reverted=true 归零时不得误弹「已生效」，且保留原 evidence', () => {
    useRemoteStore.setState({ subagentApply: {}, subagentApplyEvidence: { claude: 'ack' }, toast: null });
    push({ engine: 'claude', pending: 1 });
    push({ engine: 'claude', pending: 0, degraded: false, evidence: 'ack', reverted: true });
    expect(useRemoteStore.getState().toast).toBeNull();
    expect(useRemoteStore.getState().subagentApplyEvidence.claude).toBe('ack');

    push({ engine: 'claude', pending: 1 });
    push({ engine: 'claude', pending: 0, degraded: false, evidence: 'ack' });
    expect(useRemoteStore.getState().toast?.message).toBe(t('settingEffectSubagents'));
  });
});
