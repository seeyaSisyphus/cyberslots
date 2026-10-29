import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import { ApprovalTracker, TOOL_APPROVAL_MAX_AGE_MS } from './approvalTracker';

/** 造一张 permission.request 卡（origin 决定它是工具类还是引擎类）。 */
function requestEnvelope(
  requestId: string,
  origin?: 'engine' | 'browser' | 'computer',
): EngineEventEnvelope {
  return {
    sessionId: 'session-1',
    event: {
      type: 'permission.request',
      turnId: 1,
      requestId,
      isQuestion: false,
      title: '动作审批',
      options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }],
      ...(origin ? { origin } : {}),
    },
  } as EngineEventEnvelope;
}

describe('ApprovalTracker 计划选项投影', () => {
  it('plan_review 的 description 全量透传到手机端', () => {
    const tracker = new ApprovalTracker();
    const meta = { id: 'session-1' } as SessionMeta;
    const env = {
      sessionId: meta.id,
      event: {
        type: 'permission.request',
        turnId: 1,
        requestId: 'approval-1',
        isQuestion: false,
        title: 'ExitPlanMode',
        planReview: true,
        options: [
          { optionId: 'plan:0', name: '方案 A', kind: 'allow_once', description: '复用现有适配层' },
          { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
        ],
      },
    } as EngineEventEnvelope;

    const card = tracker.add(meta, env);
    expect(card?.options).toEqual([
      { optionId: 'plan:0', name: '方案 A', kind: 'allow_once', description: '复用现有适配层' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once', description: undefined },
    ]);
  });
});

describe('ApprovalTracker 工具类审批卡寿命上界（resolved 推送丢失兜底）', () => {
  const meta = { id: 'session-1' } as SessionMeta;
  const T0 = 1_700_000_000_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('browser / computer 卡超过 130s 从快照淘汰；引擎卡与刚创建的卡不受影响', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const tracker = new ApprovalTracker();
    tracker.add(meta, requestEnvelope('browser:1', 'browser'));
    tracker.add(meta, requestEnvelope('computer:1', 'computer'));
    tracker.add(meta, requestEnvelope('engine:1', 'engine'));
    tracker.add(meta, requestEnvelope('legacy-no-origin'));

    // 120s（服务侧硬超时刚过、余量未到）：仍在快照里 —— 不能提前清掉还可能被答的卡。
    vi.setSystemTime(T0 + 120_000);
    expect(tracker.list().map((c) => c.requestId)).toEqual([
      'browser:1',
      'computer:1',
      'engine:1',
      'legacy-no-origin',
    ]);

    // 130s + 1ms：工具类两张淘汰，引擎/旧卡（无 origin）永久保留。
    vi.setSystemTime(T0 + TOOL_APPROVAL_MAX_AGE_MS + 1);
    expect(tracker.list().map((c) => c.requestId)).toEqual(['engine:1', 'legacy-no-origin']);
    // 幂等：再取快照仍是同一结果，不会误删引擎卡。
    vi.setSystemTime(T0 + 10 * TOOL_APPROVAL_MAX_AGE_MS);
    expect(tracker.list().map((c) => c.requestId)).toEqual(['engine:1', 'legacy-no-origin']);
  });

  it('pruneExpiredToolCards 返回被淘汰的卡（调用方可用于补发 resolved），且不误伤未过期卡', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const tracker = new ApprovalTracker();
    tracker.add(meta, requestEnvelope('browser:old', 'browser'));

    // 边界只吃「超过」，恰好 130s 仍保留。
    vi.setSystemTime(T0 + TOOL_APPROVAL_MAX_AGE_MS);
    expect(tracker.pruneExpiredToolCards()).toEqual([]);
    expect(tracker.list().map((c) => c.requestId)).toEqual(['browser:old']);

    vi.setSystemTime(T0 + TOOL_APPROVAL_MAX_AGE_MS + 1);
    const removed = tracker.pruneExpiredToolCards();
    expect(removed.map((c) => c.requestId)).toEqual(['browser:old']);
    expect(tracker.list()).toEqual([]);
  });
});
