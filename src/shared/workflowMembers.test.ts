/**
 * workflowMembers 单测 —— 共享真源 `src/shared/workflowMembers.ts`（成员总数与
 * 「实际会渲染的阶段数」的唯一归一）。
 *
 * 每条用例都标注「能红点」：把归一逻辑还原成端内旧写法（各自 `?? phases 求和` +
 * `Math.max`，阶段数直接用 `phases.length`）时，哪条断言会失败。
 */

import { describe, expect, it } from 'vitest';

import { workflowMemberTally } from './workflowMembers';

describe('workflowMemberTally：成员总数与阶段数归一', () => {
  it('★ 0 成员 + Claude 预建空阶段：阶段数必须为 0（空阶段整批不渲染）', () => {
    // 能红点：阶段数直接取 `phases.length`（旧双端写法）→ phaseCount 为 1，
    // 卡头会显示「0 个子代理 · 1 个阶段」而内容区一个阶段行都没有。
    const tally = workflowMemberTally({
      agentsTotal: 0,
      phases: [{ title: 'Phase 1', agents: [] }],
    });
    expect(tally.memberCount).toBe(0);
    expect(tally.phaseCount, '0 成员时预建空阶段不得计入阶段数').toBe(0);
  });

  it('★ 无阶段、无投影总计：全零且不抛', () => {
    // 能红点：缺 `phases` 时直接 `phases.reduce` → TypeError。
    expect(workflowMemberTally({})).toEqual({ agentsTotal: 0, memberCount: 0, phaseCount: 0 });
    expect(workflowMemberTally({ phases: null })).toEqual({
      agentsTotal: 0,
      memberCount: 0,
      phaseCount: 0,
    });
  });

  it('有成员：投影总计与阶段和一致时按该值计数', () => {
    const tally = workflowMemberTally({
      agentsTotal: 2,
      phases: [
        {
          title: 'Scope',
          agents: [
            { id: 'a1', state: 'done' },
            { id: 'a2', state: 'failed' },
          ],
        },
      ],
    });
    expect(tally).toEqual({ agentsTotal: 2, memberCount: 2, phaseCount: 1 });
  });

  it('★ 投影总计大于阶段和：成员数以总计为准（不得漏掉未渲染成员）', () => {
    // 能红点：只用阶段求和（丢掉 `Math.max`）→ memberCount 变 2，空态/意图判据漂移。
    const tally = workflowMemberTally({
      agentsTotal: 5,
      phases: [{ title: 'Scope', agents: [{ id: 'a1' }, { id: 'a2' }] }],
    });
    expect(tally.agentsTotal).toBe(5);
    expect(tally.memberCount).toBe(5);
    expect(tally.phaseCount).toBe(1);
  });

  it('★ 投影总计落后于阶段和：成员数取阶段和，视图总计保持原值', () => {
    // 能红点：直接 `memberCount = agentsTotal`（不取大）→ memberCount 变 0，
    // 有成员的卡被当成 0 成员卡：不渲染阶段行、空态与卡头意图全错。
    const tally = workflowMemberTally({
      agentsTotal: 0,
      phases: [{ title: 'Scope', agents: [{ id: 'a1' }, { id: 'a2' }] }],
    });
    expect(tally.agentsTotal, '视图总计保持投影原值（进度分母口径不变）').toBe(0);
    expect(tally.memberCount).toBe(2);
    expect(tally.phaseCount).toBe(1);
  });

  it('★ 投影总计缺失：按阶段求和兜底（端内不再各写一份 ?? 兜底）', () => {
    // 能红点：去掉 `?? phaseSum` → agentsTotal 为 undefined，进度分母渲染成 undefined。
    const tally = workflowMemberTally({
      phases: [
        { title: 'A', agents: [{ id: 'a1' }, { id: 'a2' }] },
        { title: 'B', agents: [{ id: 'b1' }] },
      ],
    });
    expect(tally.agentsTotal).toBe(3);
    expect(tally.memberCount).toBe(3);
    expect(tally.phaseCount).toBe(2);
  });

  it('有成员时混合空阶段：阶段行仍全部渲染，阶段数不得只数非空阶段', () => {
    // 能红点：改用 `phases.filter((p) => p.agents.length > 0).length` → phaseCount 变 1，
    // 与内容区实际渲染的 2 个阶段行（含空阶段）不一致。
    const tally = workflowMemberTally({
      agentsTotal: 2,
      phases: [
        { title: 'Scope', agents: [{ id: 'a1' }, { id: 'a2' }] },
        { title: 'Empty', agents: [] },
      ],
    });
    expect(tally.memberCount).toBe(2);
    expect(tally.phaseCount, '渲染门禁只看成员总数，有成员时空阶段行也照常渲染').toBe(2);
  });
});
