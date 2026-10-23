/**
 * raceView 单测：赛马 pill 的「状态 / 动作」判定（双端单一真源）。
 *
 * 锁的是**优先级顺序**（契约 250 的教训）：error > 终态未交付 > 打断 >
 * judging 待决策 / 待定稿 > done > running；以及短动作的 open 缺省语义。
 */

import { describe, expect, it } from 'vitest';

import { deriveRacePill, type RacePillFacts, type RacePillKind } from './raceView';

/** 默认 = 一场正在执行的赛马（没有任何待人工事实）。 */
function facts(overrides: Partial<RacePillFacts> = {}): RacePillFacts {
  return { stage: 'building', ...overrides };
}

describe('deriveRacePill · 状态判定', () => {
  it('普通运行态 → running / open / 无短动作', () => {
    for (const stage of ['config', 'planning', 'rebuttal', 'building', 'auditing', 'repairing'] as const) {
      expect(deriveRacePill(facts({ stage }))).toEqual({
        kind: 'running',
        action: 'open',
        shortAction: undefined,
      });
    }
  });

  it('judging 等选采纳策略 → decision / decision / decision', () => {
    expect(deriveRacePill(facts({ stage: 'judging', awaitingDecision: true }))).toEqual({
      kind: 'decision',
      action: 'decision',
      shortAction: 'decision',
    });
  });

  it('judging 方案待批注 / 定稿 → finalize / finalize / finalize', () => {
    expect(
      deriveRacePill(facts({ stage: 'judging', hasFinalPlan: true, delivered: false, awaitingFinalize: true })),
    ).toEqual({ kind: 'finalize', action: 'finalize', shortAction: 'finalize' });
  });

  it('judging 但两个待办位都没置 → 仍按 running（不凭空催决策）', () => {
    expect(deriveRacePill(facts({ stage: 'judging' })).kind).toBe('running');
  });

  it('待决策优先于待定稿（两位置位时）', () => {
    expect(
      deriveRacePill(facts({ stage: 'judging', awaitingDecision: true, awaitingFinalize: true })).kind,
    ).toBe('decision');
  });

  it('interrupted → interrupted / resume，且优先于 judging 待决策 / 待定稿', () => {
    expect(deriveRacePill(facts({ interrupted: true }))).toEqual({
      kind: 'interrupted',
      action: 'resume',
      shortAction: 'resume',
    });
    expect(
      deriveRacePill(facts({ stage: 'judging', interrupted: true, awaitingDecision: true })).kind,
    ).toBe('interrupted');
    expect(
      deriveRacePill(facts({ stage: 'judging', interrupted: true, awaitingFinalize: true })).kind,
    ).toBe('interrupted');
  });

  it('终态未交付 → undelivered / release，优先于 done 与打断', () => {
    expect(deriveRacePill(facts({ stage: 'done', terminalNeedsAttention: true }))).toEqual({
      kind: 'undelivered',
      action: 'release',
      shortAction: 'release',
    });
    expect(
      deriveRacePill(facts({ stage: 'done', terminalNeedsAttention: true, interrupted: true })).kind,
    ).toBe('undelivered');
  });

  it('error（阶段失败摘要）→ error / error，优先于其余全部事实', () => {
    expect(
      deriveRacePill(facts({ error: 'boom', terminalNeedsAttention: true, interrupted: true })),
    ).toEqual({ kind: 'error', action: 'error', shortAction: 'error' });
  });

  it('roleError（手机角色会话 error）与 error 同档', () => {
    expect(deriveRacePill(facts({ roleError: true }))).toEqual({
      kind: 'error',
      action: 'error',
      shortAction: 'error',
    });
    expect(deriveRacePill(facts({ stage: 'done', roleError: true, terminalNeedsAttention: true })).kind).toBe(
      'error',
    );
  });

  it('空字符串 error 不算错误（沿用两端 `if (error)` 的真值判据）', () => {
    expect(deriveRacePill(facts({ error: '' })).kind).toBe('running');
  });

  it('done（正常交付 / 用户中止）→ done / open / 无短动作', () => {
    expect(deriveRacePill(facts({ stage: 'done', delivered: true, hasFinalPlan: true }))).toEqual({
      kind: 'done',
      action: 'open',
      shortAction: undefined,
    });
    // 中止（delivered=false 但不需要人工处理）：kind 仍为 done，绝不误报「需要处理」。
    expect(deriveRacePill(facts({ stage: 'done', delivered: false })).kind).toBe('done');
  });

  it('done + interrupted 按统一顺序归 interrupted（手机旧标题链曾把 done 判在前）', () => {
    expect(deriveRacePill(facts({ stage: 'done', interrupted: true })).kind).toBe('interrupted');
  });
});

describe('deriveRacePill · 动作映射', () => {
  it('shortAction 与 action 同值，仅 open 缺省', () => {
    const cases: Array<[RacePillFacts, RacePillKind]> = [
      [facts(), 'running'],
      [facts({ stage: 'judging', awaitingDecision: true }), 'decision'],
      [facts({ stage: 'judging', awaitingFinalize: true }), 'finalize'],
      [facts({ interrupted: true }), 'interrupted'],
      [facts({ stage: 'done', terminalNeedsAttention: true }), 'undelivered'],
      [facts({ error: 'x' }), 'error'],
      [facts({ stage: 'done' }), 'done'],
    ];
    for (const [input, kind] of cases) {
      const view = deriveRacePill(input);
      expect(view.kind).toBe(kind);
      expect(view.shortAction).toBe(view.action === 'open' ? undefined : view.action);
    }
  });
});
