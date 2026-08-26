// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { EngineEvent, UnifiedMessage } from '@shared/types';

import { foldMessage } from './chatStore';

type PlanEvent = Extract<EngineEvent, { type: 'plan.update' }>;

const planEvent = (overrides?: Partial<PlanEvent>): PlanEvent => ({
  type: 'plan.update',
  turnId: 3,
  entries: [{ content: '任务A', status: 'in_progress' }],
  ...overrides,
});

const planMsgs = (messages: UnifiedMessage[]) =>
  messages.filter((m): m is Extract<UnifiedMessage, { kind: 'plan' }> => m.kind === 'plan');

describe('foldMessage plan.update：会话级回填卡不进对话流', () => {
  it('sessionLevel 回填：落卡带标记（turnId=0），供 PlanWidget 尾扫取用', () => {
    const msgs = foldMessage([], planEvent({ turnId: 0, sessionLevel: true }));
    expect(planMsgs(msgs)).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ kind: 'plan', turnId: 0, sessionLevel: true });
  });

  it('重复回填：旧卡摘除、新卡挂尾，id 与 createdAt 保持稳定', () => {
    const first = foldMessage([], planEvent({ turnId: 0, sessionLevel: true }));
    const second = foldMessage(
      first,
      planEvent({ turnId: 0, sessionLevel: true, entries: [{ content: '任务B', status: 'pending' }] }),
    );
    expect(planMsgs(second)).toHaveLength(1);
    expect(second[0]!.id).toBe(first[0]!.id);
    expect(second[0]!.createdAt).toBe(first[0]!.createdAt);
    expect(second[0]).toMatchObject({ entries: [{ content: '任务B', status: 'pending' }] });
  });

  it('回合级更新不走回填分支：同回合就地刷新、无 sessionLevel 标记', () => {
    const live = foldMessage([], planEvent());
    expect(planMsgs(live)).toHaveLength(1);
    expect(live[0]).not.toHaveProperty('sessionLevel');
    const refreshed = foldMessage(live, planEvent({ entries: [{ content: '任务A', status: 'completed' }] }));
    expect(planMsgs(refreshed)).toHaveLength(1);
    expect(refreshed[0]!.id).toBe(live[0]!.id);
    expect(refreshed[0]).toMatchObject({ entries: [{ content: '任务A', status: 'completed' }] });
  });

  it('回填重挂尾：旧回合内联卡之后追加回填卡，回合卡不被误动', () => {
    const live = foldMessage([], planEvent()); // 旧回合内联卡（turnId 3）
    const backfill = foldMessage(live, planEvent({ turnId: 0, sessionLevel: true }));
    expect(backfill.map((m) => (m.kind === 'plan' ? m.turnId : -1))).toEqual([3, 0]);
    expect(backfill[0]!.id).toBe(live[0]!.id);
    expect(backfill[1]).toMatchObject({ sessionLevel: true });
  });
});
