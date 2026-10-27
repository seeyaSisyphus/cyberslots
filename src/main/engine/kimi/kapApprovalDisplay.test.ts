import { describe, expect, it } from 'vitest';

import { displayBody, planReviewChoices, recommendedPlanLabel } from './kapApprovalDisplay';

describe('kapApprovalDisplay planReviewChoices', () => {
  it('保留原始 label 与 description，并建立稳定的本地 id 映射', () => {
    const result = planReviewChoices({
      kind: 'plan_review',
      options: [
        { label: ' 方案 A  ', description: '保留空白以支持全等匹配' },
        { label: '方案 B', description: '第二方案' },
        { label: ' ', description: '空标签丢弃' },
      ],
    });
    expect(result?.options).toEqual([
      { optionId: 'plan:0', name: ' 方案 A  ', kind: 'allow_once', description: '保留空白以支持全等匹配' },
      { optionId: 'plan:1', name: '方案 B', kind: 'allow_once', description: '第二方案' },
    ]);
    expect(result?.labels.get('plan:1')).toBe('方案 B');
  });

  it('非 plan_review、非数组或全部无效时回退无选项', () => {
    expect(planReviewChoices({ kind: 'command', options: [] })).toBeUndefined();
    expect(planReviewChoices({ kind: 'plan_review', options: {} })).toBeUndefined();
    expect(planReviewChoices({ kind: 'plan_review', options: [{ label: ' ' }] })).toBeUndefined();
  });
});

describe('kapApprovalDisplay recommendedPlanLabel', () => {
  it('优先 Recommended，缺标记取首项，空映射返回 undefined', () => {
    const recommended = new Map([
      ['plan:0', '方案 A'],
      ['plan:1', '方案 B (recommended)'],
    ]);
    expect(recommendedPlanLabel(recommended)).toBe('方案 B (recommended)');
    expect(recommendedPlanLabel(new Map([['plan:0', '方案 A']]))).toBe('方案 A');
    expect(recommendedPlanLabel(new Map())).toBeUndefined();
    expect(recommendedPlanLabel()).toBeUndefined();
  });
});

describe('kapApprovalDisplay displayBody', () => {
  it('计划、Goal、长命令与短命令维持原展示语义', () => {
    expect(displayBody({ kind: 'plan_review', plan: '# 方案' })).toBe('# 方案');
    expect(displayBody({ kind: 'goal_start', objective: '完成适配', completionCriterion: '测试通过' })).toContain('完成适配');
    expect(displayBody({ kind: 'goal_start', objective: '完成适配', completionCriterion: '测试通过' })).toContain('测试通过');
    expect(displayBody({ kind: 'goal_start', objective: '仅目标' })).toBe('仅目标');
    expect(displayBody({ kind: 'command', command: 'git status' })).toBeUndefined();
    expect(displayBody({ kind: 'command', command: 'git status\ngit diff' })).toBe('git status\ngit diff');
  });

  it('空计划、diff、file_io 与无效输入逐出口返回', () => {
    expect(displayBody({ kind: 'plan_review', plan: '' })).toBeUndefined();
    expect(displayBody({ kind: 'goal_start', objective: '' })).toBeUndefined();
    expect(displayBody({ kind: 'diff', path: '/tmp/a.ts' })).toContain('/tmp/a.ts');
    expect(displayBody({ kind: 'file_io', path: '/tmp/b.ts', before: 'a' })).toContain('/tmp/b.ts');
    expect(displayBody({ kind: 'file_io', path: '/tmp/b.ts' })).toBeUndefined();
    expect(displayBody({ kind: 'unknown' })).toBeUndefined();
    expect(displayBody(null)).toBeUndefined();
    expect(displayBody('plan_review')).toBeUndefined();
  });

  it('缺 description 归一空串，null 与空原始输入不产选项', () => {
    expect(planReviewChoices(null)).toBeUndefined();
    expect(planReviewChoices({ kind: 'plan_review', options: [{ label: '方案 A' }] })?.options[0]?.description).toBe('');
  });
});
