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
});
