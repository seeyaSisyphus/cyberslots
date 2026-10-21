/**
 * workflowSettle 单测 —— 共享真源 `src/shared/workflowSettle.ts`（run 终态时成员
 * 结局落定与「该收口到哪个终态」的唯一判据）。
 *
 * 每条用例都标注「能红点」：把实现还原成事故形态（只改 run 状态、不落定成员）时，
 * 哪条断言会失败。
 */

import { describe, expect, it } from 'vitest';

import type { WorkflowRunView } from './types';
import {
  healWorkflowCardMessage,
  isWorkflowAgentActive,
  settleWorkflowView,
  workflowMemberCounts,
  workflowSettleTarget,
  workflowViewHasActiveMembers,
} from './workflowSettle';

function view(overrides: Partial<WorkflowRunView> = {}): WorkflowRunView {
  return {
    name: 'p5-quality-gate-implementation',
    status: 'in_progress',
    phases: [
      {
        title: 'Audit',
        agents: [
          { id: 'a1', label: 'audit:core-failure', state: 'running', lastToolSummary: 'ls -la' },
          { id: 'a2', label: 'audit:done', state: 'done' },
          { id: 'a3', label: 'audit:queued', state: 'queued' },
        ],
      },
    ],
    agentsTotal: 3,
    agentsDone: 1,
    ...overrides,
  };
}

describe('settleWorkflowView：run 终态时成员结局落定', () => {
  it('★ 事故形态：canceled 的 run 不得留下 running 成员（否则成员行永久转圈）', () => {
    // 能红点：旧 claude `task_notification` 只写 `view.status = 'canceled'` →
    // a1 仍是 running，双端成员行转圈（用户 2026-10-21 实拍）。
    const settled = settleWorkflowView(view(), 'canceled');
    expect(settled.status).toBe('canceled');
    expect(settled.phases[0]!.agents.map((a) => a.state)).toEqual(['cancelled', 'done', 'cancelled']);
    expect(settled.agentsDone).toBe(3);
    expect(settled.agentsTotal).toBe(3);
  });

  it('completed → 在途成员落 done（不猜 failed）；failed → 落 failed', () => {
    // 能红点：一律标 failed（旧「收尾修复」若写成 failed）→ completed 的 run 里
    // 已完成成员被标红叉，读起来像整场失败。
    expect(settleWorkflowView(view(), 'completed').phases[0]!.agents.map((a) => a.state)).toEqual([
      'done', 'done', 'done',
    ]);
    expect(settleWorkflowView(view(), 'failed').phases[0]!.agents.map((a) => a.state)).toEqual([
      'failed', 'done', 'failed',
    ]);
  });

  it('已有结局不被 run 终态抹平（failed / cancelled 原样保留）', () => {
    const v = view({
      phases: [{
        title: 'Core',
        agents: [
          { id: 'a1', label: 'x', state: 'failed' },
          { id: 'a2', label: 'y', state: 'cancelled' },
          { id: 'a3', label: 'z', state: 'running' },
        ],
      }],
    });
    const settled = settleWorkflowView(v, 'completed');
    expect(settled.phases[0]!.agents.map((a) => a.state)).toEqual(['failed', 'cancelled', 'done']);
    expect(settled.agentsDone).toBe(3);
  });

  it('不修改入参（生产者与折叠各持一份，互不污染）', () => {
    // 能红点：原地改 `agent.state` → 已 emit 的卡内容被后续变更污染。
    const v = view();
    settleWorkflowView(v, 'canceled');
    expect(v.status).toBe('in_progress');
    expect(v.phases[0]!.agents[0]!.state).toBe('running');
  });

  it('★ 投影总计大于阶段和：取大者，不吞掉未渲染成员', () => {
    // 能红点：直接 `agentsTotal = 阶段和` → 丢帧的卡成员总数被抹小，卡头计数漂移。
    const settled = settleWorkflowView(view({ agentsTotal: 9, agentsDone: 8 }), 'canceled');
    expect(settled.agentsTotal).toBe(9);
    // 已落地按阶段实际重算（投影的 8 是旧读数，不得沿用）。
    expect(settled.agentsDone).toBe(3);
  });

  it('0 成员：状态落定、计数归零、不抛', () => {
    const settled = settleWorkflowView(
      { name: 'w', status: 'in_progress', phases: [], agentsTotal: 0, agentsDone: 0 },
      'failed',
    );
    expect(settled).toMatchObject({ status: 'failed', agentsTotal: 0, agentsDone: 0, phases: [] });
  });

  it('★ 事故卡形态：空阶段（Wire 0/0）与在途成员并存时只落定成员、空阶段保留', () => {
    // 能红点：把 0 成员阶段整批丢掉 → 卡面阶段行消失（用户卡里就有一行 `Wire` 0/0）。
    const settled = settleWorkflowView(
      {
        name: 'w',
        status: 'in_progress',
        phases: [
          { title: 'Wire', agents: [] },
          { title: 'Audit', agents: [{ id: 'a1', label: 'audit', state: 'running' }] },
        ],
        agentsTotal: 1,
        agentsDone: 0,
      },
      'canceled',
    );
    expect(settled.phases.map((p) => [p.title, p.agents.length])).toEqual([['Wire', 0], ['Audit', 1]]);
    expect(settled.phases[1]!.agents[0]!.state).toBe('cancelled');
    expect(settled.agentsDone).toBe(1);
  });

  it('未知成员状态词：原样保留、不计入已落地（wire 漂移不臆造结局）', () => {
    // 能红点：用 `!isWorkflowAgentActive` 反推 done → 未知词被当成「已落地」，
    // 卡头分子虚增；settle 也不该把它改写成终态。
    const settled = settleWorkflowView(
      {
        name: 'w',
        status: 'in_progress',
        phases: [{ title: 'P', agents: [{ id: 'a1', label: 'x', state: 'paused' as never }] }],
        agentsTotal: 1,
        agentsDone: 0,
      },
      'completed',
    );
    expect(settled.phases[0]!.agents[0]!.state).toBe('paused');
    expect(settled.agentsDone).toBe(0);
  });

  it('畸形历史卡（phases 缺键）：不抛错，退化为只改 run 状态', () => {
    // 能红点：直接 `view.phases.some/map` → TypeError 被 MessageStore.load 的 catch
    // 吞掉，整格加载期收敛被跳过（一条坏卡拖累全部历史）。
    const broken = { name: 'w', status: 'in_progress', agentsTotal: 0, agentsDone: 0 } as unknown as WorkflowRunView;
    expect(workflowViewHasActiveMembers(broken)).toBe(false);
    expect(workflowSettleTarget('canceled', broken)).toBe('canceled');
    const settled = settleWorkflowView(broken, 'canceled');
    expect(settled.status).toBe('canceled');
    expect(settled.phases).toEqual([]);
  });
});

describe('workflowMemberCounts / workflowViewHasActiveMembers', () => {
  it('已落地口径 = done | failed | cancelled（running / queued 不算）', () => {
    expect(workflowMemberCounts(view().phases)).toEqual({ total: 3, done: 1 });
    expect(workflowViewHasActiveMembers(view())).toBe(true);
    expect(workflowViewHasActiveMembers(settleWorkflowView(view(), 'canceled'))).toBe(false);
    expect(isWorkflowAgentActive('queued')).toBe(true);
    expect(isWorkflowAgentActive('cancelled')).toBe(false);
  });
});

describe('workflowSettleTarget：该收口到哪个终态', () => {
  it('★ 视图已终态但成员仍在途（事故存量）：按视图终态收口', () => {
    // 能红点：旧判据只看 run 状态（已 canceled 即「无需收口」）→ 存量卡的
    // `audit:core-failure` 永远 running，加载期收敛也修不了。
    const v = view({ status: 'canceled' });
    expect(workflowSettleTarget('canceled', v)).toBe('canceled');
    expect(workflowSettleTarget(undefined, v)).toBe('canceled');
  });

  it('视图在途 + 消息已终态：以消息状态为准（Rail 读侧兜底同口径）', () => {
    // 能红点：只认视图状态 → 中止回合留下的旧卡（消息 canceled、视图 in_progress）
    // 继续被当成在跑。
    expect(workflowSettleTarget('canceled', view())).toBe('canceled');
    expect(workflowSettleTarget('completed', view())).toBe('completed');
  });

  it('★ 后台工作流仍在跑（消息与视图都在途）：不收口，不误伤', () => {
    // 能红点：无条件按消息状态收口 → run 期间消息状态恒为 in_progress，这倒不会红；
    // 真正的红线是「视图在途 + 消息在途」被判成终态（例如回落成 canceled）。
    expect(workflowSettleTarget('in_progress', view())).toBeNull();
    expect(workflowSettleTarget(undefined, view())).toBeNull();
    expect(workflowSettleTarget('pending', view({ status: 'pending' }))).toBeNull();
  });

  it('已干净收口：重复调用返回 null（加载期收敛的幂等判据）', () => {
    const settled = settleWorkflowView(view(), 'canceled');
    expect(workflowSettleTarget('canceled', settled)).toBeNull();
    expect(workflowSettleTarget('completed', settled), '视图终态优先，不被消息状态翻案').toBeNull();
  });
});

describe('healWorkflowCardMessage：消息级收口（加载期收敛入口）', () => {
  const card = (status: 'canceled' | 'in_progress' | 'completed', wf: WorkflowRunView) => ({
    kind: 'tool_call' as const,
    id: 'c1',
    turnId: 1,
    toolCallId: 'call-1',
    title: 'p5',
    toolKind: 'workflow',
    status,
    createdAt: 1,
    content: { workflow: wf },
  });

  it('★ 事故存量：已 canceled 的卡 + running 成员 → 返回收口后的新消息', () => {
    // 能红点：`reconcilePersistedMessages` 只收敛「进行中工具卡」的 status（旧实现）
    // → 这条已终态的消息不进任何分支，成员行永远转圈。
    const healed = healWorkflowCardMessage(card('canceled', view({ status: 'canceled' })));
    expect(healed?.content?.workflow?.phases[0]?.agents.map((a) => a.state)).toEqual([
      'cancelled', 'done', 'cancelled',
    ]);
    expect(healed?.content?.workflow?.agentsDone).toBe(3);
    expect(healed?.status).toBe('canceled');
  });

  it('★ 跨终态（消息 completed / 视图 canceled）：按视图落定成员，但不改写消息状态', () => {
    // 产品裁决（2026-10-21 复核）：跨终态只落定成员、不改任一方状态 —— 两者都由适配器
    // 写成同值，跨终态只可能来自历史分叉（本机 121 张真实卡 0 张），改写任一方都是猜测。
    const healed = healWorkflowCardMessage(card('completed', view({ status: 'canceled' })));
    expect(healed?.status, '消息终态不被改写').toBe('completed');
    expect(healed?.content?.workflow?.status, '视图终态保留').toBe('canceled');
    expect(healed?.content?.workflow?.phases[0]?.agents.map((a) => a.state)).toEqual([
      'cancelled', 'done', 'cancelled',
    ]);
  });

  it('视图与消息都在途（后台 run 仍在跑）→ undefined，不收口', () => {
    expect(healWorkflowCardMessage(card('in_progress', view()))).toBeUndefined();
  });

  it('已干净的卡 → undefined（幂等，不产生无意义落盘）', () => {
    expect(
      healWorkflowCardMessage(card('canceled', settleWorkflowView(view(), 'canceled'))),
    ).toBeUndefined();
  });

  it('无 workflow 的普通工具卡 → undefined（不碰非工作流卡）', () => {
    expect(
      healWorkflowCardMessage({
        kind: 'tool_call', id: 'c2', turnId: 1, toolCallId: 'call-2', title: 'bash', toolKind: 'execute',
        status: 'canceled', createdAt: 1,
      }),
    ).toBeUndefined();
  });
});
