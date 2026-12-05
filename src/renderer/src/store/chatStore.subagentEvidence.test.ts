// @vitest-environment jsdom
// chatStore 依赖链（logger.ts 等）模块级访问 window，故走 jsdom。
/**
 * 下发证据档（ack / assumed）的**单一真源**在主进程：
 *   ① subagent:apply-status 帧带 evidence → store 落档；
 *   ② 缺席 = 保持上次（「最近一次下发」语义，不被后续无关状态帧清空）；
 *   ③ 引擎事件 `subagents.update` **不再**在渲染层自行推导档位（两端各推一份必分叉）。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { applyEnvelope, useChatStore } from './chatStore';

const SID = 's-evidence';

beforeEach(() => {
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {};
  useChatStore.setState({
    ui: {},
    sessions: [{ id: SID, engine: 'claude' }] as never,
    subagentApply: {},
    subagentApplyDegraded: {},
    subagentApplyEvidence: {},
    settingEffectNotice: null,
  });
});

const feedEvent = (event: EngineEvent): void =>
  applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, { sessionId: SID, event, ts: Date.now() });

describe('下发证据档（主进程 SSOT）', () => {
  it('apply-status 带 evidence → 落档；degraded 清空不影响档位', () => {
    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 0, evidence: 'ack' });
    expect(useChatStore.getState().subagentApplyEvidence.claude).toBe('ack');
    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 0 });
    expect(useChatStore.getState().subagentApplyEvidence.claude).toBe('ack');
    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 0, evidence: 'assumed' });
    expect(useChatStore.getState().subagentApplyEvidence.claude).toBe('assumed');
  });

  it('引擎事件 subagents.update 不再在渲染层推导档位（SSOT 在主进程）', () => {
    feedEvent({ type: 'subagents.update', applied: true, key: 'k1' });
    expect(useChatStore.getState().subagentApplyEvidence.claude).toBeUndefined();
    feedEvent({ type: 'subagents.update', applied: true, key: 'k2', degraded: true });
    expect(useChatStore.getState().subagentApplyEvidence.claude).toBeUndefined();
  });

  it('P1-4：evidence=assumed 归零时不弹「已生效」；仅 ack 弹出', async () => {
    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 1 });
    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 0, evidence: 'assumed' });
    await Promise.resolve();
    expect(useChatStore.getState().settingEffectNotice).toBeNull();

    // 继承上次 assumed 档位且后续归零帧未带 evidence 时同样不误弹。
    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 1 });
    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 0 });
    await Promise.resolve();
    expect(useChatStore.getState().settingEffectNotice).toBeNull();

    // 后续重新获得 ack 档位归零时，恢复弹出「已生效」。
    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 1 });
    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 0, evidence: 'ack' });
    await Promise.resolve();
    expect(useChatStore.getState().settingEffectNotice?.item).toBe('subagents');
  });

  it('P2-2：reverted=true 归零时不得误弹「已生效」，且保留原有 evidence；后续正常归零可重新提示', async () => {
    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 1, evidence: 'ack' });
    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 0, evidence: 'ack', reverted: true });
    await Promise.resolve();
    expect(useChatStore.getState().settingEffectNotice).toBeNull();
    expect(useChatStore.getState().subagentApplyEvidence.claude).toBe('ack');

    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 1 });
    useChatStore.getState().setSubagentApply({ engine: 'claude', pending: 0, evidence: 'ack' });
    await Promise.resolve();
    expect(useChatStore.getState().settingEffectNotice?.item).toBe('subagents');
  });
});
