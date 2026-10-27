import { describe, expect, it } from 'vitest';

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import { ApprovalTracker } from './approvalTracker';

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
