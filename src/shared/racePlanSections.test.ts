import { describe, expect, it } from 'vitest';
import { isJudgeProducedPlan, stripJudgePlanProvenance } from './racePlanSections';

describe('isJudgeProducedPlan', () => {
  it('allows full, plan_only, and build_audit continuation plans only', () => {
    expect(isJudgeProducedPlan({ mode: 'full', finalPlan: 'plan' })).toBe(true);
    expect(isJudgeProducedPlan({ mode: 'plan_only', finalPlan: 'plan' })).toBe(true);
    expect(
      isJudgeProducedPlan({
        mode: 'build_audit',
        continuation: { fromRaceId: 'r-1' },
        judgeProducedPlan: true,
        finalPlan: 'plan',
      }),
    ).toBe(true);
    expect(
      isJudgeProducedPlan({
        mode: 'build_audit',
        continuation: { fromRaceId: 'r-1' },
        finalPlan: 'edited user plan',
      }),
    ).toBe(false);
    expect(isJudgeProducedPlan({ mode: 'build_audit', finalPlan: 'user plan' })).toBe(false);
    expect(isJudgeProducedPlan({ mode: 'audit_repair', finalPlan: 'task' })).toBe(false);
    expect(isJudgeProducedPlan({ mode: 'unknown_future' as 'full', finalPlan: 'plan' })).toBe(false);
    expect(isJudgeProducedPlan({ mode: 'full', finalPlan: '   ' })).toBe(false);
  });
});

describe('stripJudgePlanProvenance', () => {
  it('strips trailing Chinese sections II and III from judge output while keeping constraints', () => {
    const plan = [
      '## 一、最终方案',
      '### 目标',
      '重构缓存层。',
      '### 【约束与不做的事】',
      '- 不修改外部 API',
      '',
      '## 二、设计溯源（表格）',
      '| 设计点 | 来源 | 说明 |',
      '| 缓存 | 选手 A | 更简洁 |',
      '',
      '## 三、取舍说明',
      '- 舍弃方案 B 的复杂索引。',
    ].join('\n');

    const res = stripJudgePlanProvenance(plan, { fromJudgeOutput: true });
    expect(res.stripped).toBe(true);
    expect(res.strippedSections).toEqual(['provenance', 'tradeoffs']);
    expect(res.text).toContain('重构缓存层');
    expect(res.text).toContain('【约束与不做的事】');
    expect(res.text).not.toContain('设计溯源');
    expect(res.text).not.toContain('取舍说明');
  });

  it('strips English sections II and III and supports bare inline-colon headings', () => {
    const enPlan = [
      '# I. Final Plan',
      '## Constraints & Non-Goals',
      '- Keep public types stable',
      '## Steps',
      '1. Update helper',
      '',
      '# II. Design Provenance (Table)',
      '| Point | Source | Notes |',
      '| Helper | Racer A | Cleaner |',
      '',
      '# III. Trade-offs',
      '- Dropped caching.',
    ].join('\n');
    const enRes = stripJudgePlanProvenance(enPlan, { fromJudgeOutput: true });
    expect(enRes.stripped).toBe(true);
    expect(enRes.text).toContain('Keep public types stable');
    expect(enRes.text).not.toContain('Design Provenance');

    const barePlan = [
      '一、最终方案',
      '【约束与不做的事】',
      '无',
      '二、设计溯源',
      '| 设计点 | 来源 | 说明 |',
      '| A | 选手 A | 好 |',
      '三、取舍说明：舍弃 B 的方案。',
    ].join('\n');
    const bareRes = stripJudgePlanProvenance(barePlan, { fromJudgeOutput: true });
    expect(bareRes.stripped).toBe(true);
    expect(bareRes.text).not.toContain('设计溯源');
    expect(bareRes.text).not.toContain('舍弃 B');
  });

  it('fails closed for non-judge source plans', () => {
    const userPlan = [
      '一、最终方案',
      '步骤 1',
      '二、设计溯源',
      '用户自己的章节内容',
    ].join('\n');
    const res = stripJudgePlanProvenance(userPlan, { fromJudgeOutput: false });
    expect(res.stripped).toBe(false);
    expect(res.text).toBe(userPlan);
  });

  it('ignores fake headings inside fenced code blocks', () => {
    const plan = [
      '## 一、最终方案',
      '【约束与不做的事】',
      '无',
      '```md',
      '## 二、设计溯源',
      '示例代码里的假标题',
      '```',
      '继续的正文步骤。',
    ].join('\n');
    const res = stripJudgePlanProvenance(plan, { fromJudgeOutput: true });
    expect(res.stripped).toBe(false);
    expect(res.text).toBe(plan);
  });

  it('fails closed when a trailing section appears after II or between II and III', () => {
    const trailingAfterTwo = [
      '## 一、最终方案',
      '步骤',
      '## 二、设计溯源',
      '| 设计点 | 来源 | 说明 |',
      '## 验收标准',
      '- 跑通测试',
      '## 三、取舍说明',
      '- 舍弃 X',
    ].join('\n');
    expect(stripJudgePlanProvenance(trailingAfterTwo, { fromJudgeOutput: true }).stripped).toBe(false);

    const trailingAfterThree = [
      '## 一、最终方案',
      '步骤',
      '## 二、设计溯源',
      '| 设计点 | 来源 | 说明 |',
      '## 三、取舍说明',
      '- 舍弃 X',
      '## 验收标准',
      '- 跑通测试',
    ].join('\n');
    expect(stripJudgePlanProvenance(trailingAfterThree, { fromJudgeOutput: true }).stripped).toBe(false);
  });

  it('fails closed if constraints or open questions would be dropped', () => {
    const lostConstraint = [
      '## 一、最终方案',
      '实现功能。',
      '## 二、设计溯源',
      '【约束与不做的事】不要动登录模块',
    ].join('\n');
    expect(stripJudgePlanProvenance(lostConstraint, { fromJudgeOutput: true }).stripped).toBe(false);

    const lostOpenQuestion = [
      '## 一、最终方案',
      '实现功能。',
      '## 二、设计溯源',
      '## 待确认项',
      '- [ ] 是否保留旧接口',
    ].join('\n');
    expect(stripJudgePlanProvenance(lostOpenQuestion, { fromJudgeOutput: true }).stripped).toBe(false);
  });

  it('fails closed on bold, bare, Chinese-numbered, deeper ATX trailing sections and unclosed fences', () => {
    const boldTrailing = [
      '## 一、最终方案',
      '1. 改 src/a.ts',
      '## 二、设计溯源',
      '| 设计点 | 来源 | 说明 |',
      '## 三、取舍说明',
      '- 舍弃 B',
      '**四、风险与回滚**',
      '- 可整体回滚',
    ].join('\n');
    expect(stripJudgePlanProvenance(boldTrailing, { fromJudgeOutput: true }).stripped).toBe(false);

    const bareTrailing = [
      '## 一、最终方案',
      '步骤',
      '二、设计溯源',
      '| a |',
      '验收标准',
      '- 跑通测试',
      '三、取舍说明',
      '- x',
    ].join('\n');
    expect(stripJudgePlanProvenance(bareTrailing, { fromJudgeOutput: true }).stripped).toBe(false);

    const deeperAtxTrailing = [
      '## 一、最终方案',
      '步骤',
      '## 二、设计溯源',
      '| a |',
      '### 验收标准',
      '- 跑通测试',
      '## 三、取舍说明',
      '- x',
    ].join('\n');
    expect(stripJudgePlanProvenance(deeperAtxTrailing, { fromJudgeOutput: true }).stripped).toBe(false);

    const unclosedFence = [
      '## 一、最终方案',
      '````md',
      '```',
      '## 二、设计溯源',
      '| a |',
    ].join('\n');
    expect(stripJudgePlanProvenance(unclosedFence, { fromJudgeOutput: true }).stripped).toBe(false);
  });
});
