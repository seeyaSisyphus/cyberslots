/**
 * raceChainError 单测（契约 448 叶子抽取 + 契约 203 可失败性自检）。
 *
 * 本文件锁四件事：
 *  T1 三个哨兵字符串逐字不变（宿主与渲染层都按 `includes` 认它们，改一个空格
 *     就会让「额度耗尽」退化成普通失败并被盲目重试）。
 *  T2 `shouldRetryTurnError` 每条判据：cancelled / interrupted / superseded、
 *     自动化安全门、额度耗尽 → 不重试；其余 → 重试。
 *  T3 判据**顺序**：一条消息同时命中多个判据时按「最贴近用户意图」归类
 *     （cancelled + quota → user-abort），顺序调换即红 —— 布尔返回值看不出顺序，
 *     故顺序由 `classifyChainFailure` 在运行时观测 + 源码锚点静态守卫双重锁定。
 *  T4 `classifyChainFailure` 六类各自命中，且宿主 `safe` 依赖的两种「待人工介入」
 *     哨兵不被前面的通用判据吞掉。
 *
 * 叶子纪律：本模块不 import electron / SessionManager / 引擎适配器，故测试无需
 * 任何宿主 mock；T4 顺带用源码断言守住这条纪律。
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { AUTOMATED_PROMPT_BLOCKED } from '@shared/types';

import {
  AUDIT_STALL_FLAG,
  QUOTA_FLAG,
  REJECT_ALL_FLAG,
  USER_STOP_FLAG,
  RaceNotDeliveredError,
  classifyChainFailure,
  shouldRetryTurnError,
} from './raceChainError';

/** 构造「引擎/阶段链抛出的错误」（哨兵嵌在 message 里，与宿主产出口径一致）。 */
function err(message: string): Error {
  return new Error(message);
}

describe('哨兵常量逐字不变', () => {
  it('三个哨兵保持抽取前的字符串（含前导空格）', () => {
    expect(QUOTA_FLAG).toBe(' [quotaExhausted]');
    expect(REJECT_ALL_FLAG).toBe(' [builderRejectedAll]');
    expect(AUDIT_STALL_FLAG).toBe(' [auditStalled]');
    // 用户手动停止：文案是「已手动停止…」，哨兵只用于归类，上屏前必须剥掉。
    expect(USER_STOP_FLAG).toBe(' [userStopped]');
  });

  it('宿主产出的哨兵消息能被识别（拼接形态即真实形态）', () => {
    const quota = err(`角色回合异常结束（error），可重试当前阶段${QUOTA_FLAG}`);
    expect(shouldRetryTurnError(quota)).toBe(false);
    expect(classifyChainFailure(quota)).toBe('quota');
    // 无哨兵的同类文案是普通失败 → 可重试。
    expect(shouldRetryTurnError(err('角色回合异常结束（error），可重试当前阶段'))).toBe(true);
  });
});

describe('shouldRetryTurnError — 每条判据', () => {
  it('用户主动中止/打断/被唤醒：cancelled / interrupted / superseded 一律不重试', () => {
    for (const word of ['cancelled', 'interrupted', 'superseded']) {
      expect(shouldRetryTurnError(err(`Role turn ended abnormally (${word})`)), word).toBe(false);
    }
  });

  it('用户手动停止（userStopped 哨兵）不重试 —— 对被叫停的回合重发是灾难', () => {
    expect(shouldRetryTurnError(err(`已手动停止该角色回合，可重试当前阶段${USER_STOP_FLAG}`))).toBe(false);
    // 与额度同时命中时仍归用户中止（顺序在 raceChainError 头注锁定）。
    expect(classifyChainFailure(err(`已手动停止该角色回合${USER_STOP_FLAG}${QUOTA_FLAG}`))).toBe('user-abort');
  });

  it('自动化输入安全门拦截不重试（重试只会再次被拦）', () => {
    expect(shouldRetryTurnError(err(`${AUTOMATED_PROMPT_BLOCKED}:running: 会话正在运行，自动发送已拦截`))).toBe(false);
  });

  it('额度耗尽不重试（重发必撞同一没额度账号）', () => {
    expect(shouldRetryTurnError(err(`Role turn ended abnormally (error)${QUOTA_FLAG}`))).toBe(false);
  });

  it('投递被用户中止/取代不重试；未知未送达才可重发原任务', () => {
    expect(shouldRetryTurnError(new RaceNotDeliveredError('aborted', 'aborted'))).toBe(false);
    expect(shouldRetryTurnError(new RaceNotDeliveredError('superseded', 'superseded'))).toBe(false);
    expect(shouldRetryTurnError(new RaceNotDeliveredError('transient'))).toBe(true);
  });

  it('其余错误可重试（瞬时故障自动重试仍生效）', () => {
    expect(shouldRetryTurnError(err('Internal error'))).toBe(true);
    expect(shouldRetryTurnError(err('Agent execution terminated'))).toBe(true);
    expect(shouldRetryTurnError('plain string failure')).toBe(true);
    // 非 Error 的抛出物按 String() 参与中止判据（与抽取前内联口径一致）。
    expect(shouldRetryTurnError('turn cancelled')).toBe(false);
  });

  it('额度哨兵只认 Error.message（非 Error 的字符串化对象不参与，同抽取前 quotaErr）', () => {
    expect(shouldRetryTurnError(`oops${QUOTA_FLAG}`)).toBe(true);
  });

  it('同时命中多个判据：只要任一「不重试」判据成立就不重试', () => {
    expect(shouldRetryTurnError(err(`turn cancelled${QUOTA_FLAG}`))).toBe(false);
    expect(shouldRetryTurnError(err(`${AUTOMATED_PROMPT_BLOCKED} ${QUOTA_FLAG}`))).toBe(false);
  });
});

describe('classifyChainFailure — 六类失败', () => {
  it('user-abort：cancelled / interrupted / superseded', () => {
    for (const word of ['cancelled', 'interrupted', 'superseded']) {
      expect(classifyChainFailure(err(`Role turn ended abnormally (${word})`)), word).toBe('user-abort');
    }
    // 手动停止的显式哨兵（文案已友好化，不再含 cancelled 字样）。
    expect(classifyChainFailure(err(`已手动停止该角色回合，可重试当前阶段${USER_STOP_FLAG}`))).toBe('user-abort');
  });

  it('automated-blocked：自动化输入安全门', () => {
    expect(classifyChainFailure(err(`${AUTOMATED_PROMPT_BLOCKED}:awaiting: 会话停在审批`))).toBe('automated-blocked');
  });

  it('quota：额度耗尽', () => {
    expect(classifyChainFailure(err(`Role turn ended abnormally (error)${QUOTA_FLAG}`))).toBe('quota');
  });

  it('builder-rejected-all：执行者拒绝全部审计意见（宿主据此按待人工介入收尾）', () => {
    expect(classifyChainFailure(err(`执行者拒绝全部审计意见，回合已停止，请人工介入${REJECT_ALL_FLAG}`))).toBe('builder-rejected-all');
  });

  it('audit-stalled：审计员连续未产出可执行裁决（宿主据此按待人工介入收尾）', () => {
    expect(classifyChainFailure(err(`审计员未输出裁决行，已停下等你处理${AUDIT_STALL_FLAG}`))).toBe('audit-stalled');
  });

  it('generic：普通失败（含非 Error 抛出物）', () => {
    expect(classifyChainFailure(err('Internal error'))).toBe('generic');
    expect(classifyChainFailure('Internal error')).toBe('generic');
    // 非 Error 不参与额度判定 → 落到 generic（与 shouldRetryTurnError 同口径）。
    expect(classifyChainFailure(`oops${QUOTA_FLAG}`)).toBe('generic');
  });
});

describe('classifyChainFailure — 判据顺序（命中即停）', () => {
  it('cancelled + quota → user-abort（用户叫停优先于额度，不得交给切号复活）', () => {
    expect(classifyChainFailure(err(`turn cancelled${QUOTA_FLAG}`))).toBe('user-abort');
  });

  it('interrupted + builderRejectedAll → user-abort', () => {
    expect(classifyChainFailure(err(`interrupted${REJECT_ALL_FLAG}`))).toBe('user-abort');
  });

  it('superseded + auditStalled → user-abort（宿主按 superseded 静默退场）', () => {
    expect(classifyChainFailure(err(`superseded${AUDIT_STALL_FLAG}`))).toBe('user-abort');
  });

  it('AUTOMATED_PROMPT_BLOCKED + quota → automated-blocked（安全门优先于额度）', () => {
    expect(classifyChainFailure(err(`${AUTOMATED_PROMPT_BLOCKED}${QUOTA_FLAG}`))).toBe('automated-blocked');
  });

  it('quota + builderRejectedAll → quota（额度判定在赛马自有哨兵之前）', () => {
    expect(classifyChainFailure(err(`${QUOTA_FLAG}${REJECT_ALL_FLAG}`))).toBe('quota');
  });

  it('builderRejectedAll + auditStalled → builder-rejected-all（先命中先归类）', () => {
    expect(classifyChainFailure(err(`${REJECT_ALL_FLAG}${AUDIT_STALL_FLAG}`))).toBe('builder-rejected-all');
  });
});

// ---------------------------------------------------------------- 静态守卫

const SRC = readFileSync(new URL('./raceChainError.ts', import.meta.url), 'utf8');

/** 判据锚点：源码里必须存在，且按此顺序出现（首处即 shouldRetryTurnError）。 */
const CRITERIA = [
  "msg.includes('cancelled')",
  "msg.includes('interrupted')",
  "msg.includes('superseded')",
  'msg.includes(AUTOMATED_PROMPT_BLOCKED)',
  'isQuotaExhausted(err, msg)',
];

/** 判据齐全且顺序正确（任一缺失 = -1 → 红）。 */
function criteriaOrderOk(src: string): boolean {
  const at = CRITERIA.map((needle) => src.indexOf(needle));
  if (at.some((i) => i < 0)) return false;
  return at.every((v, i) => i === 0 || at[i - 1]! < v);
}

/** 截出某个导出函数的函数体（含签名到闭合花括号）：判据顺序只在函数体内有语义，
 *  整文件 indexOf 会被后一个函数里的同名锚点「兜住」而漏掉删改。 */
function functionBody(src: string, name: string): string {
  const start = src.indexOf(`export function ${name}(`);
  if (start < 0) return '';
  const end = src.indexOf('\n}', start);
  return end < 0 ? '' : src.slice(start, end);
}

describe('判据顺序的源码锚点（顺序被调换 / 判据被删必须红）', () => {
  it('shouldRetryTurnError 与 classifyChainFailure 的五个判据齐全且顺序一致', () => {
    expect(criteriaOrderOk(functionBody(SRC, 'shouldRetryTurnError'))).toBe(true);
    expect(criteriaOrderOk(functionBody(SRC, 'classifyChainFailure'))).toBe(true);
  });

  it('可失败性自检：删掉任一判据、或把额度判据提到中止判据之前，必须红', () => {
    const retryBody = functionBody(SRC, 'shouldRetryTurnError');
    // 删掉「interrupted」判据 → 锚点缺失。
    expect(criteriaOrderOk(retryBody.replace(" || msg.includes('interrupted')", ''))).toBe(false);
    // 删掉额度判据 → 锚点缺失。
    expect(criteriaOrderOk(retryBody.replace('if (isQuotaExhausted(err, msg)) return false;', ''))).toBe(false);
    // 调换顺序（额度提前、中止后置）→ 顺序守卫必须红。
    expect(criteriaOrderOk("isQuotaExhausted(err, msg) msg.includes('cancelled')")).toBe(false);
    // 函数被改名/删除 → 空函数体，不得恒绿。
    expect(criteriaOrderOk(functionBody(SRC, 'noSuchFunction'))).toBe(false);
    // 正常顺序的最小样例 → 绿（证明守卫不是恒假）。
    expect(criteriaOrderOk(CRITERIA.join(' '))).toBe(true);
  });

  it('叶子纪律：只依赖 @shared/types，不 import electron / SessionManager / 适配器', () => {
    const imports = [...SRC.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports).toEqual(['@shared/types']);
  });
});
