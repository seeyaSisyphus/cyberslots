/**
 * 修复回环台账与逐轮回看切分的回归测试（2026-09-26）。
 *
 * 背景：修复回环此前只留「最后一轮」的 `race.audit` + 一个 `repairRound` 计数，
 * 于是 UI 既说不清「回环属于哪个节点」，也无法回答「第 1 轮修了什么、为什么
 * 被退回」。本文件锁住新引入的两条契约：
 *
 *  ① 执行者表态解析出**原档**（accept_all / accept_partial / reject_all /
 *     未表态），控制流仍只看 rejectedAll 但 UI 要如实区分「全同意」与
 *     「压根没表态」；
 *  ② 泳道按锚点切分单轮修复区间 —— 右界是**下一条用户消息**（build 回合与
 *     各轮修复在 builder 会话里各占一条用户气泡），锚点缺失时退化整条泳道。
 */

import { describe, expect, it } from 'vitest';

import type { RaceGroup, RaceRepairRound } from './race';
import { parseRepairDecision } from '../main/race/racePrompts';
import { repairReviewRound, sliceRepairRound } from './raceTranscript';
import type { UnifiedMessage } from './types';

/** 造一条最小用户消息（锚点/边界用）。 */
function user(id: string, text = id): UnifiedMessage {
  return { kind: 'user', id, turnId: 1, text, createdAt: 1 } as UnifiedMessage;
}

/** 造一条最小助手正文。 */
function text(id: string): UnifiedMessage {
  return { kind: 'text', id, turnId: 1, text: id, createdAt: 2 } as UnifiedMessage;
}

describe('parseRepairDecision · 表态原档', () => {
  it('三种裁决行分别映射到对应档位', () => {
    expect(parseRepairDecision('说明…\nREPAIR_DECISION: ACCEPT_ALL')).toEqual({
      rejectedAll: false,
      decision: 'accept_all',
    });
    expect(parseRepairDecision('说明…\nREPAIR_DECISION: ACCEPT_PARTIAL')).toEqual({
      rejectedAll: false,
      decision: 'accept_partial',
    });
    expect(parseRepairDecision('说明…\nREPAIR_DECISION: REJECT_ALL')).toEqual({
      rejectedAll: true,
      decision: 'reject_all',
    });
  });

  it('全角冒号与大小写不敏感（中文标点习惯的执行者不被误判）', () => {
    expect(parseRepairDecision('REPAIR_DECISION：accept_all').decision).toBe('accept_all');
    expect(parseRepairDecision('repair_decision: Reject_All').decision).toBe('reject_all');
  });

  it('无裁决行 → decision 留空（如实标注「未表态」而不是假装同意）', () => {
    const out = parseRepairDecision('我已经看过了，没什么要改的。');
    expect(out.rejectedAll).toBe(false);
    expect(out.decision).toBeUndefined();
  });

  it('无裁决行但正文明确全部拒绝 → 仍按拒绝处理（旧实现口径不回退）', () => {
    expect(parseRepairDecision('我不同意全部问题，理由如下。')).toEqual({
      rejectedAll: true,
      decision: 'reject_all',
    });
    expect(parseRepairDecision('I must reject all of these.')).toEqual({
      rejectedAll: true,
      decision: 'reject_all',
    });
  });
});

describe('sliceRepairRound · 单轮修复区间切分', () => {
  const messages = [
    user('u-build', '执行方案'),
    text('a1'),
    text('a2'),
    user('u-r1', '修复第 1 轮'),
    text('b1'),
    user('u-r2', '修复第 2 轮'),
    text('c1'),
    text('c2'),
  ];

  it('从锚点起切到下一轮起点前（含锚点自身，不含下一轮）', () => {
    expect(sliceRepairRound(messages, 'u-r1').map((m) => m.id)).toEqual(['u-r1', 'b1']);
  });

  it('末轮切到末尾（无后续用户消息）', () => {
    expect(sliceRepairRound(messages, 'u-r2').map((m) => m.id)).toEqual(['u-r2', 'c1', 'c2']);
  });

  it('build 回合锚点同样适用（区间右界就是第 1 轮修复的起点）', () => {
    expect(sliceRepairRound(messages, 'u-build').map((m) => m.id)).toEqual(['u-build', 'a1', 'a2']);
  });

  it('锚点缺失 → 退化整条泳道（旧数据/被 undo 截掉时不摆空泳道）', () => {
    expect(sliceRepairRound(messages, 'gone')).toHaveLength(messages.length);
    expect(sliceRepairRound(messages, undefined)).toHaveLength(messages.length);
  });
});

describe('repairReviewRound · 回环回看目标选择', () => {
  const round = (n: number): RaceRepairRound => ({
    round: n,
    trigger: { passed: false, issues: [`问题 ${n}`] },
    startedAt: n,
    endedAt: n,
  });
  const g = (stage: RaceGroup['stage'], repairRound: number, repairHistory?: RaceRepairRound[]) =>
    ({ stage, repairRound, repairHistory });

  it('live 回环期间排除「正在跑的那一轮」（它是现场，且与自动归位撞车）', () => {
    // 第 2 轮正在跑 → 可回看的是第 1 轮。
    expect(repairReviewRound(g('repairing', 2, [round(1), { round: 2, trigger: { passed: false, issues: ['x'] }, startedAt: 2 }]))).toBe(1);
  });

  it('第 1 轮正在跑且无历史轮 → 无可回看（弧线只展示不可点）', () => {
    expect(repairReviewRound(g('repairing', 1, [{ round: 1, trigger: { passed: false, issues: ['x'] }, startedAt: 1 }]))).toBeUndefined();
  });

  it('回环收场后（done）→ 看最后一轮', () => {
    expect(repairReviewRound(g('done', 2, [round(1), round(2)]))).toBe(2);
  });

  it('修复后的重审中（auditing）→ 看最后一轮已收笔的修复', () => {
    expect(repairReviewRound(g('auditing', 2, [round(1), round(2)]))).toBe(2);
  });

  it('台账缺失的存量赛马（非 repairing）→ 退化为看最后一轮（回看视图有兜底）', () => {
    expect(repairReviewRound(g('done', 1))).toBe(1);
    expect(repairReviewRound(g('auditing', 1))).toBe(1);
  });

  it('台账缺失且停在 repairing → 无可回看（那一轮就是现场）', () => {
    expect(repairReviewRound(g('repairing', 1))).toBeUndefined();
  });

  it('从未发生过回环 → undefined（弧线本就不渲染）', () => {
    expect(repairReviewRound(g('building', 0))).toBeUndefined();
    expect(repairReviewRound(g('done', 0))).toBeUndefined();
  });

  it('单轮已收场：live 排除规则不误伤（round !== live 因 live=-1）', () => {
    expect(repairReviewRound(g('done', 1, [round(1)]))).toBe(1);
  });
});

describe('RaceRepairRound 台账形状', () => {
  it('触发报告与重审结论都挂在同一轮上，round 与 repairRound 同口径（1 基）', () => {
    const round: RaceRepairRound = {
      round: 2,
      trigger: { passed: false, issues: ['缺少定位事务'], body: '报告' },
      decision: 'accept_partial',
      builderMessageId: 'u-r2',
      outcome: { passed: true, issues: [] },
      startedAt: 1,
      endedAt: 2,
    };
    // 触发是 FAIL、重审是 PASS —— 同一轮的两个端点，缺任一都无法回答
    // 「这轮为什么被退回 / 修完到底过没过」。
    expect(round.trigger.passed).toBe(false);
    expect(round.outcome?.passed).toBe(true);
    expect(round.round).toBe(2);
  });

  it('RaceGroup.repairHistory 是可缺省字段（旧持久化数据零迁移）', () => {
    const legacy: Pick<RaceGroup, 'repairRound' | 'maxRepairRounds' | 'repairHistory'> = {
      repairRound: 1,
      maxRepairRounds: 3,
    };
    expect(legacy.repairHistory).toBeUndefined();
  });
});
