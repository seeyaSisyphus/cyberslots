// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { EngineEvent, UnifiedMessage } from '@shared/types';

import { foldMessages as foldMessage } from '@shared/messageFold';
import { applyOps, diffMessages } from '@shared/messageOps';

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

  it('非尾 sessionLevel 回填重挂尾部换新 id，不触发 diffMessages 重排错误', () => {
    const first = foldMessage([], planEvent({ turnId: 0, sessionLevel: true }));
    const withLater: UnifiedMessage[] = [
      ...first,
      { kind: 'text', id: 'later-1', turnId: 1, text: '后续回复', streaming: false, createdAt: 2 },
    ];
    const next = foldMessage(
      withLater,
      planEvent({ turnId: 0, sessionLevel: true, entries: [{ content: '任务C', status: 'in_progress' }] }),
    );
    expect(planMsgs(next)).toHaveLength(1);
    expect(next[next.length - 1]).toMatchObject({ kind: 'plan', turnId: 0, sessionLevel: true });
    expect(next[next.length - 1]!.id).not.toBe(first[0]!.id);
    expect(next[next.length - 1]!.createdAt).toBe(first[0]!.createdAt);
    const ops = diffMessages(withLater, next);
    expect(applyOps(withLater, ops)).toEqual(next);
  });
});

// claude ExitPlanMode 改投 plan.document 后，交互会话会同时存在两条同源通道
// （assistant tool_use 的 plan.document 与 control_request 的
// permission.request.planReview.body），二者到达次序由 CLI 事件顺序决定 ——
// 按文本去重必须两条时序都收得住，否则计划全文会以「正文 + planDoc 卡」双份出现。
const PLAN_TEXT = '# 修改 thinkSplitter\n\n1. 会话落库证据核对\n- 围栏代码块感知';

const docEvent = (text: string): Extract<EngineEvent, { type: 'plan.document' }> => ({
  type: 'plan.document',
  turnId: 3,
  text,
});

const planReviewEvent = (body: string): Extract<EngineEvent, { type: 'permission.request' }> => ({
  type: 'permission.request',
  turnId: 3,
  requestId: 'r-plan-review',
  isQuestion: false,
  title: '批准计划并开始执行？',
  body,
  planReview: true,
  options: [],
});

const planDocMsgs = (messages: UnifiedMessage[]) =>
  messages.filter((m): m is Extract<UnifiedMessage, { kind: 'text' }> => m.kind === 'text' && m.planDoc === true);

describe('foldMessage plan.document：计划文档卡与同文评审正文卡只出一张', () => {
  it('plan.document 先到 → 同文 permission.request(planReview) 后到：单卡', () => {
    const after = foldMessage(foldMessage([], docEvent(PLAN_TEXT)), planReviewEvent(PLAN_TEXT));
    expect(planDocMsgs(after)).toHaveLength(1);
    expect(planDocMsgs(after)[0]!.text).toBe(PLAN_TEXT);
    // 只数 planDoc 卡会被 collapsePlanDocsPerTurn 遮蔽：去重若失效，多余卡会被
    // 降级成 planDoc:false 的普通正文而非丢弃，计数仍是 1（假绿）。故连文本全等的
    // 全部 text 消息一起数 —— 这才是「计划全文不会双份出现」的真正守卫。
    expect(after.filter((m) => m.kind === 'text' && m.text === PLAN_TEXT)).toHaveLength(1);
  });

  it('permission.request(planReview) 先到 → 同文 plan.document 后到：单卡', () => {
    const after = foldMessage(foldMessage([], planReviewEvent(PLAN_TEXT)), docEvent(PLAN_TEXT));
    expect(planDocMsgs(after)).toHaveLength(1);
    expect(planDocMsgs(after)[0]!.text).toBe(PLAN_TEXT);
    expect(after.filter((m) => m.kind === 'text' && m.text === PLAN_TEXT)).toHaveLength(1);
  });
});
