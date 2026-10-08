/**
 * workflowOutcome 单测（共享真源 src/shared/workflowOutcome.ts，双端卡头共用）。
 *
 * 钉的是**口径**而非文案：文案由各端字典承载，这里只断键名与参数 —— 键名错位会让
 * 卡头渲染出错误结局或 `{n}` 字面量（同 shadowGitNotice 的测试纪律）。
 *
 * 「能红」自检：把 `workflowSummaryRender` 的终态分支改回恒返回 progress（即修复前的
 * 行为），下面「终态出结局分解」一组必红。
 */

import { describe, expect, it } from 'vitest';

import {
  WORKFLOW_OUTCOME_KEYS,
  workflowOutcomeCounts,
  workflowOutcomeSegments,
  workflowSummaryRender,
} from './workflowOutcome';
import type { WorkflowAgentState } from './types';

/** 变参：每个实参是一个阶段的成员状态序列。 */
function phases(...groups: WorkflowAgentState[][]): Array<{ agents: Array<{ state: WorkflowAgentState }> }> {
  return groups.map((group) => ({ agents: group.map((state) => ({ state })) }));
}

/** 全部成员的扁平状态序列（分桶断言的紧凑写法）。 */
function flat(...states: WorkflowAgentState[]): WorkflowAgentState[] {
  return states.flat();
}

describe('workflowOutcomeCounts', () => {
  it('四态各自入桶，跨阶段累加', () => {
    const counts = workflowOutcomeCounts(
      phases(['done', 'failed'], ['cancelled', 'done', 'running', 'queued']),
    );
    expect(counts).toEqual({ done: 2, failed: 1, cancelled: 1, pending: 2 });
  });

  it('未知状态归 pending（词表漂移不漏计：分解之和必须等于总数）', () => {
    const members = flat('done', 'bizarre-future-value' as WorkflowAgentState, 'queued');
    const counts = workflowOutcomeCounts(phases(members));
    expect(counts.pending).toBe(2);
    expect(counts.done + counts.failed + counts.cancelled + counts.pending).toBe(members.length);
  });

  it('空视图全零（不抛）', () => {
    expect(workflowOutcomeCounts([])).toEqual({ done: 0, failed: 0, cancelled: 0, pending: 0 });
  });
});

describe('workflowOutcomeSegments', () => {
  it('只出非零段，顺序恒为 成功 → 失败 → 已取消 → 未完成', () => {
    expect(workflowOutcomeSegments({ done: 39, failed: 2, cancelled: 0, pending: 0 }))
      .toEqual([{ outcome: 'done', count: 39 }, { outcome: 'failed', count: 2 }]);
    expect(workflowOutcomeSegments({ done: 0, failed: 0, cancelled: 1, pending: 3 }))
      .toEqual([{ outcome: 'cancelled', count: 1 }, { outcome: 'pending', count: 3 }]);
  });

  it('全零 → 空段（调用方据此走零成员兜底，不得渲染空胶囊）', () => {
    expect(workflowOutcomeSegments({ done: 0, failed: 0, cancelled: 0, pending: 0 })).toEqual([]);
  });
});

describe('workflowSummaryRender', () => {
  it('运行态 → 进度（分子是已落地数，进度语义成立）', () => {
    const render = workflowSummaryRender({
      active: true,
      agentsDone: 3,
      agentsTotal: 5,
      phases: phases(['done', 'done', 'done', 'running', 'queued']),
    });
    expect(render).toEqual({ kind: 'progress', done: 3, total: 5 });
  });

  it('★ 终态出结局分解（修复前恒为 41/41 —— 失败成员照样进分子）', () => {
    const members = flat(...Array.from({ length: 39 }, () => 'done' as const), 'failed', 'failed');
    const render = workflowSummaryRender({
      active: false,
      agentsDone: members.length,
      agentsTotal: members.length,
      phases: phases(members),
    });
    expect(render).toEqual({
      kind: 'outcome',
      segments: [{ outcome: 'done', count: 39 }, { outcome: 'failed', count: 2 }],
    });
  });

  it('★ 终态全成功只出一段（不显示恒等的分数）', () => {
    const render = workflowSummaryRender({
      active: false,
      agentsDone: 2,
      agentsTotal: 2,
      phases: phases(['done', 'done']),
    });
    expect(render).toEqual({ kind: 'outcome', segments: [{ outcome: 'done', count: 2 }] });
  });

  it('★ 卡终态但成员卡在 running → pending 段可见（卡与成员是两条独立通道）', () => {
    const render = workflowSummaryRender({
      active: false,
      agentsDone: 0,
      agentsTotal: 2,
      phases: phases(['running', 'running']),
    });
    expect(render).toEqual({ kind: 'outcome', segments: [{ outcome: 'pending', count: 2 }] });
  });

  it('终态零成员 → 中性计数兜底（胶囊不得空）', () => {
    expect(workflowSummaryRender({ active: false, agentsDone: 0, agentsTotal: 0, phases: [] }))
      .toEqual({ kind: 'members', total: 0 });
  });

  it('运行态零成员仍走进度（0/0 是运行初期常态，不是零成员兜底）', () => {
    expect(workflowSummaryRender({ active: true, agentsDone: 0, agentsTotal: 0, phases: [] }))
      .toEqual({ kind: 'progress', done: 0, total: 0 });
  });

  it('★ 判据取「卡是否 active」而非成员是否跑完（成员丢帧时不得翻成结局）', () => {
    // 运行中但成员恰好都已落地：仍必须是进度，否则卡片会在 run 未完时就宣称结局。
    expect(workflowSummaryRender({
      active: true,
      agentsDone: 2,
      agentsTotal: 2,
      phases: phases(['done', 'done']),
    })).toEqual({ kind: 'progress', done: 2, total: 2 });
  });
});

describe('WORKFLOW_OUTCOME_KEYS', () => {
  it('四桶齐备且键名互不相同（各端字典按它取文案）', () => {
    const keys = Object.values(WORKFLOW_OUTCOME_KEYS);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(4);
  });
});
