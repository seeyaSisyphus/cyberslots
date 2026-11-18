/**
 * raceChainError 单测（结构化 RaceControlError + 判据优先级静态守卫）。
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { AUTOMATED_PROMPT_BLOCKED } from '@shared/types';

import {
  RaceControlError,
  RaceNotDeliveredError,
  classifyChainFailure,
  isSupersededError,
  shouldRetryTurnError,
} from './raceChainError';

function err(message: string): Error {
  return new Error(message);
}

describe('结构化 RaceControlError 与消息纯净性', () => {
  it('错误消息不拼接字符串哨兵，且可通过 kind/meta 精确识别', () => {
    const quota = new RaceControlError('quota-exhausted', '角色回合异常结束（error），可重试当前阶段', {
      stopReason: 'error',
      quotaExhausted: true,
    });
    expect(quota.message).toBe('角色回合异常结束（error），可重试当前阶段');
    expect(shouldRetryTurnError(quota)).toBe(false);
    expect(classifyChainFailure(quota)).toBe('quota');
    // 普通同类文案 → 归入 generic 且可重试。
    expect(shouldRetryTurnError(err('角色回合异常结束（error），可重试当前阶段'))).toBe(true);
    expect(classifyChainFailure(err('角色回合异常结束（error），可重试当前阶段'))).toBe('generic');
  });
});

describe('shouldRetryTurnError — 每条判据', () => {
  it('用户主动中止/打断/被唤醒：user-abort / superseded / cancelled / interrupted / superseded 一律不重试', () => {
    for (const word of ['cancelled', 'interrupted', 'superseded']) {
      expect(shouldRetryTurnError(err(`Role turn ended abnormally (${word})`)), word).toBe(false);
    }
    expect(shouldRetryTurnError(new RaceControlError('user-abort', '已手动停止该角色回合'))).toBe(false);
    expect(shouldRetryTurnError(new RaceControlError('superseded', 'superseded'))).toBe(false);
    expect(isSupersededError(new RaceControlError('superseded', '角色回合等待被打断'))).toBe(true);
  });

  it('自动化输入安全门拦截不重试（重试只会再次被拦）', () => {
    expect(shouldRetryTurnError(new RaceControlError('automated-blocked', 'blocked'))).toBe(false);
    expect(shouldRetryTurnError(err(`${AUTOMATED_PROMPT_BLOCKED}:running: 会话正在运行，自动发送已拦截`))).toBe(false);
  });

  it('额度耗尽不重试（重发必撞同一没额度账号）', () => {
    expect(
      shouldRetryTurnError(new RaceControlError('quota-exhausted', 'Role turn ended abnormally (error)', { quotaExhausted: true })),
    ).toBe(false);
    expect(
      shouldRetryTurnError(new RaceControlError('turn-failed', 'Role turn ended abnormally (error)', { quotaExhausted: true })),
    ).toBe(false);
  });

  it('投递被用户中止/取代不重试；未知未送达才可重发原任务', () => {
    expect(shouldRetryTurnError(new RaceNotDeliveredError('aborted', 'aborted'))).toBe(false);
    expect(shouldRetryTurnError(new RaceNotDeliveredError('superseded', 'superseded'))).toBe(false);
    expect(shouldRetryTurnError(new RaceNotDeliveredError('transient'))).toBe(true);
  });

  it('其余错误可重试（瞬时故障自动重试仍生效）', () => {
    expect(shouldRetryTurnError(new RaceControlError('turn-failed', 'Internal error'))).toBe(true);
    expect(shouldRetryTurnError(err('Internal error'))).toBe(true);
    expect(shouldRetryTurnError('plain string failure')).toBe(true);
    expect(shouldRetryTurnError('turn cancelled')).toBe(false);
  });

  it('同时命中多个判据：只要任一「不重试」判据成立就不重试', () => {
    expect(
      shouldRetryTurnError(new RaceControlError('user-abort', '已手动停止', { quotaExhausted: true })),
    ).toBe(false);
    expect(
      shouldRetryTurnError(new RaceControlError('automated-blocked', 'blocked', { quotaExhausted: true })),
    ).toBe(false);
  });
});

describe('classifyChainFailure — 六类失败', () => {
  it('user-abort：cancelled / interrupted / superseded / RaceControlError(user-abort)', () => {
    for (const word of ['cancelled', 'interrupted', 'superseded']) {
      expect(classifyChainFailure(err(`Role turn ended abnormally (${word})`)), word).toBe('user-abort');
    }
    expect(classifyChainFailure(new RaceControlError('user-abort', '已手动停止该角色回合，可重试当前阶段'))).toBe('user-abort');
  });

  it('automated-blocked：自动化输入安全门', () => {
    expect(classifyChainFailure(new RaceControlError('automated-blocked', 'blocked'))).toBe('automated-blocked');
    expect(classifyChainFailure(err(`${AUTOMATED_PROMPT_BLOCKED}:awaiting: 会话停在审批`))).toBe('automated-blocked');
  });

  it('quota：额度耗尽', () => {
    expect(
      classifyChainFailure(new RaceControlError('quota-exhausted', 'Role turn ended abnormally (error)', { quotaExhausted: true })),
    ).toBe('quota');
  });

  it('builder-rejected-all：执行者拒绝全部审计意见', () => {
    expect(
      classifyChainFailure(new RaceControlError('builder-rejected-all', '执行者拒绝全部审计意见，回合已停止，请人工介入')),
    ).toBe('builder-rejected-all');
  });

  it('audit-stalled：审计员连续未产出可执行裁决', () => {
    expect(
      classifyChainFailure(new RaceControlError('audit-stalled', '审计员未输出裁决行，已停下等你处理')),
    ).toBe('audit-stalled');
  });

  it('generic：普通失败（含非 Error 抛出物）', () => {
    expect(classifyChainFailure(new RaceControlError('turn-failed', 'Internal error'))).toBe('generic');
    expect(classifyChainFailure(err('Internal error'))).toBe('generic');
    expect(classifyChainFailure('Internal error')).toBe('generic');
  });
});

describe('classifyChainFailure — 判据顺序（复合错误命中即停，优先最贴近用户意图）', () => {
  it('user-abort + quotaExhausted → user-abort（用户叫停优先于额度，不得交给切号复活）', () => {
    expect(
      classifyChainFailure(new RaceControlError('user-abort', '已手动停止该角色回合', { quotaExhausted: true })),
    ).toBe('user-abort');
    expect(classifyChainFailure(new RaceControlError('quota-exhausted', 'turn cancelled', { quotaExhausted: true }))).toBe(
      'user-abort',
    );
  });

  it('interrupted / superseded + builderRejectedAll/auditStalled → user-abort', () => {
    expect(classifyChainFailure(new RaceControlError('builder-rejected-all', 'interrupted'))).toBe('user-abort');
    expect(classifyChainFailure(new RaceControlError('audit-stalled', 'superseded'))).toBe('user-abort');
  });

  it('AUTOMATED_PROMPT_BLOCKED + quotaExhausted → automated-blocked（安全门优先于额度）', () => {
    expect(
      classifyChainFailure(new RaceControlError('automated-blocked', AUTOMATED_PROMPT_BLOCKED, { quotaExhausted: true })),
    ).toBe('automated-blocked');
  });

  it('quotaExhausted + builderRejectedAll → quota（额度判定在赛马业务停摆之前）', () => {
    expect(
      classifyChainFailure(new RaceControlError('builder-rejected-all', 'rejected', { quotaExhausted: true })),
    ).toBe('quota');
  });
});

// ---------------------------------------------------------------- 静态守卫

const SRC = readFileSync(new URL('./raceChainError.ts', import.meta.url), 'utf8');

const CRITERIA = [
  'isUserAbortError(err, msg)',
  'isAutomatedBlockedError(err, msg)',
  'isQuotaExhaustedError(err)',
];

function criteriaOrderOk(src: string): boolean {
  const at = CRITERIA.map((needle) => src.indexOf(needle));
  if (at.some((i) => i < 0)) return false;
  return at.every((v, i) => i === 0 || at[i - 1]! < v);
}

function functionBody(src: string, name: string): string {
  const start = src.indexOf(`export function ${name}(`);
  if (start < 0) return '';
  const end = src.indexOf('\n}', start);
  return end < 0 ? '' : src.slice(start, end);
}

describe('判据顺序的源码锚点与无字符串哨兵守卫', () => {
  it('shouldRetryTurnError 与 classifyChainFailure 的核心判据齐全且顺序一致', () => {
    expect(criteriaOrderOk(functionBody(SRC, 'shouldRetryTurnError'))).toBe(true);
    expect(criteriaOrderOk(functionBody(SRC, 'classifyChainFailure'))).toBe(true);
  });

  it('可失败性自检：删掉任一判据、或把额度判据提到中止判据之前，必须红', () => {
    const retryBody = functionBody(SRC, 'shouldRetryTurnError');
    expect(criteriaOrderOk(retryBody.replace('if (isUserAbortError(err, msg)) return false;', ''))).toBe(false);
    expect(criteriaOrderOk(retryBody.replace('if (isQuotaExhaustedError(err)) return false;', ''))).toBe(false);
    expect(criteriaOrderOk('isQuotaExhaustedError(err) isUserAbortError(err, msg)')).toBe(false);
    expect(criteriaOrderOk(functionBody(SRC, 'noSuchFunction'))).toBe(false);
    expect(criteriaOrderOk(CRITERIA.join(' '))).toBe(true);
  });

  it('叶子纪律：只依赖 @shared/types，且不含历史魔法后缀哨兵', () => {
    const imports = [...SRC.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports).toEqual(['@shared/types']);
    expect(SRC).not.toMatch(/\[userStopped\]|\[quotaExhausted\]|\[builderRejectedAll\]|\[auditStalled\]/);
  });
});
