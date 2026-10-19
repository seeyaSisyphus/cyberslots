/**
 * workflowStatus 单测 —— 共享真源 `src/shared/workflowStatus.ts`（双端 Tone / 状态词 /
 * 空态句 / 在途判据的唯一出口）。
 *
 * 每条用例都标注「能红点」：把实现还原成修复前形态（端内各写状态三元、
 * `WorkflowRail.getRailTone` 缺 failed 分支落 default → running）时，哪条断言会失败。
 */

import { describe, expect, it } from 'vitest';

import type { ToolCallStatus } from './types';
import {
  isWorkflowStatusActive,
  workflowEmptyStateKey,
  workflowStatusLabelKey,
  workflowStatusTone,
} from './workflowStatus';

const ALL_STATUSES: readonly ToolCallStatus[] = [
  'in_progress',
  'pending',
  'proposed',
  'completed',
  'failed',
  'canceled',
];

/** C.1 真值表（实现与断言共用同一张表：口径漂移时先在这里红）。 */
const TRUTH = {
  in_progress: {
    active: true,
    tone: 'running',
    label: 'workflowAgentRunning',
    empty: 'workflowNoAgents',
  },
  pending: {
    active: true,
    tone: 'attention',
    label: 'workflowAgentQueued',
    empty: 'workflowNoAgents',
  },
  proposed: {
    active: false,
    tone: 'neutral',
    label: 'workflowAgentQueued',
    empty: 'workflowNoAgents',
  },
  completed: {
    active: false,
    tone: 'done',
    label: 'workflowDone',
    empty: 'workflowNoAgentsEnded',
  },
  failed: {
    active: false,
    tone: 'failed',
    label: 'workflowFailed',
    empty: 'workflowNoAgentsFailed',
  },
  canceled: {
    active: false,
    tone: 'attention',
    label: 'workflowCanceled',
    empty: 'workflowNoAgentsEnded',
  },
} as const;

describe('workflowStatus：六值展示语义真值表', () => {
  it('★ 六种 ToolCallStatus 的 tone / 状态词键 / 空态键 / 在途判据全部覆盖', () => {
    // 能红点：任一映射漂移（例如有人把 proposed 的 tone 改成 'done'）→ 对应断言红；
    // 从 ToolCallStatus 里删/加一个值 → 内部 `satisfies Record<ToolCallStatus, …>` 编译期红。
    for (const status of ALL_STATUSES) {
      const row = TRUTH[status];
      expect(workflowStatusTone(status), `${status} 的 tone`).toBe(row.tone);
      expect(workflowStatusLabelKey(status), `${status} 的状态词键`).toBe(row.label);
      expect(workflowEmptyStateKey(status), `${status} 的空态键`).toBe(row.empty);
      expect(isWorkflowStatusActive(status), `${status} 的在途判据`).toBe(row.active);
    }
  });

  it('★ failed：红色基调 + 「失败」+ 失败专用空态句，且不是在途', () => {
    // 能红点：旧 `getRailTone` 没有 failed 分支 → 落 default 'running'（转圈 + 金色计数），
    // 旧空态恒为 `workflowNoAgents`（终态零成员仍显示「等待子代理…」）。
    expect(workflowStatusTone('failed')).toBe('failed');
    expect(workflowStatusLabelKey('failed')).toBe('workflowFailed');
    expect(workflowEmptyStateKey('failed')).toBe('workflowNoAgentsFailed');
    expect(isWorkflowStatusActive('failed')).toBe(false);
  });

  it('★ proposed：中性基调 + 复用「排队中」，不得落成「已完成」或运行态', () => {
    // 能红点：旧卡片三元把 proposed 落进最后一支 `workflowDone`（显示「已完成」）；
    // 旧 rail default → running（转圈）。两条都是现网事故形态。
    expect(workflowStatusTone('proposed')).toBe('neutral');
    expect(workflowStatusLabelKey('proposed')).toBe('workflowAgentQueued');
    expect(workflowEmptyStateKey('proposed')).toBe('workflowNoAgents');
    expect(isWorkflowStatusActive('proposed')).toBe(false);
  });

  it('★ canceled / completed：终态零成员共用中性句，基调分别为 attention / done', () => {
    // 能红点：空态恒 `workflowNoAgents` → 取消/完成的零成员卡继续显示「等待子代理…」；
    // 把 canceled 基调改成 done/neutral → 破坏既有「中断 = 琥珀」视觉口径。
    expect(workflowEmptyStateKey('canceled')).toBe('workflowNoAgentsEnded');
    expect(workflowEmptyStateKey('completed')).toBe('workflowNoAgentsEnded');
    expect(workflowStatusTone('canceled')).toBe('attention');
    expect(workflowStatusTone('completed')).toBe('done');
  });

  it('in_progress / pending：running / attention，状态词「运行中」/「排队中」，空态都是等待子代理', () => {
    // 能红点：把 pending 的 label 改成 workflowAgentRunning（运行中）→ 红；
    // 把 pending 空态改成终态句 → 红。
    expect(workflowStatusTone('in_progress')).toBe('running');
    expect(workflowStatusTone('pending')).toBe('attention');
    expect(workflowStatusLabelKey('in_progress')).toBe('workflowAgentRunning');
    expect(workflowStatusLabelKey('pending')).toBe('workflowAgentQueued');
    expect(workflowEmptyStateKey('in_progress')).toBe('workflowNoAgents');
    expect(workflowEmptyStateKey('pending')).toBe('workflowNoAgents');
  });

  it('在途判据只认 in_progress / pending（回归守卫）', () => {
    // 回归守卫：旧 Rail 实现本来就含 pending，这条只锁住「有人改回只判 in_progress」。
    expect(ALL_STATUSES.filter((status) => isWorkflowStatusActive(status))).toEqual([
      'in_progress',
      'pending',
    ]);
  });

  it('★ 未知状态词：走保守兜底且不抛错（含原型链键）', () => {
    // 能红点：不给兜底 → 返回 undefined → 断言红；查表用普通对象 + `??` 时，
    // `'constructor'` / `'__proto__'` 会命中原型链返回函数/对象，这里同样会红。
    const unknowns = ['bizarre', '', 'constructor', '__proto__', 'FAILED'];
    expect(() => {
      for (const status of unknowns) {
        workflowStatusTone(status);
        workflowStatusLabelKey(status);
        workflowEmptyStateKey(status);
        isWorkflowStatusActive(status);
      }
    }).not.toThrow();

    for (const status of unknowns) {
      expect(workflowStatusTone(status), `${status} → 中性`).toBe('neutral');
      // 未知词宁可显示「未开始执行」，也不误报运行/成功/失败。
      expect(workflowStatusLabelKey(status), `${status} → 排队中`).toBe('workflowAgentQueued');
      expect(workflowEmptyStateKey(status), `${status} → 等待子代理`).toBe('workflowNoAgents');
      expect(isWorkflowStatusActive(status), `${status} → 非在途`).toBe(false);
    }
  });
});
