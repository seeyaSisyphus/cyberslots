/**
 * raceChainError — 赛马阶段链的结构化异常、失败分类与重试判据（纯叶子模块，契约 448）。
 *
 * 为什么单独成模块：同一套判据被两条通道共用 —— `runTurnWithRetry` 决定
 * 「这个回合错误要不要自动重试」，`safe` 决定「这条阶段链错误落哪种收尾」。
 *
 * 使用类型化 {@link RaceControlError} 取代历史字符串后缀哨兵拼接，从结构上杜绝哨兵残留
 * 泄漏到用户可见错误文案（如历史额度后缀漏剥问题）。
 *
 * **判据顺序是契约**（从用户意图到基础设施，命中即停）：
 *   1. user-abort / superseded / cancelled / interrupted —— 用户主动中止 / 打断 / 被唤醒，不重试；
 *   2. automated-blocked（AUTOMATED_PROMPT_BLOCKED）—— 自动化输入安全门拦截，不重试；
 *   3. quota-exhausted（kind 或 meta.quotaExhausted）—— 额度耗尽，交用户切号后重试；
 *   4. builder-rejected-all / audit-stalled —— 业务待人工介入；
 *   5. 其余（含 turn-failed）—— 可自动重试或归入 generic。
 *
 * 顺序不可调换：复合错误同时命中多个条件时（例如用户停止且携带 `meta.quotaExhausted: true`），
 * 必须归「最贴近用户意图」的 `'user-abort'`。
 *
 * 叶子纪律：只依赖 `@shared/types` 的 `AUTOMATED_PROMPT_BLOCKED`，不 import
 * electron / SessionManager / 具体引擎适配器。
 */

import { AUTOMATED_PROMPT_BLOCKED } from '@shared/types';

export type RaceControlErrorKind =
  | 'superseded'
  | 'user-abort'
  | 'builder-rejected-all'
  | 'audit-stalled'
  | 'staged-bundle-missing'
  | 'automated-blocked'
  | 'quota-exhausted'
  | 'turn-failed';

export interface RaceControlErrorMeta {
  quotaExhausted?: boolean;
  stopReason?: string;
  notDelivered?: boolean;
  cause?: unknown;
}

/** 赛马编排器内部控制流与回合失败的结构化异常（文案保持纯净无魔法后缀）。 */
export class RaceControlError extends Error {
  constructor(
    readonly kind: RaceControlErrorKind,
    message: string,
    readonly meta?: RaceControlErrorMeta,
  ) {
    super(message);
    this.name = 'RaceControlError';
  }
}

/** 首条指令确定未送达引擎：自动重试必须重发原任务，不能只发「继续」。 */
export class RaceNotDeliveredError extends Error {
  constructor(message: string, readonly reason?: 'aborted' | 'superseded') {
    super(message);
  }
}
export function isNotDeliveredError(err: unknown): err is RaceNotDeliveredError {
  return err instanceof RaceNotDeliveredError;
}

/** 阶段链失败类别（只服务宿主分支，不直接上屏；文案仍由宿主决定）。 */
export type RaceChainFailure =
  | 'user-abort'
  | 'automated-blocked'
  | 'quota'
  | 'builder-rejected-all'
  | 'audit-stalled'
  | 'generic';

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isUserAbortError(err: unknown, msg: string): boolean {
  if (err instanceof RaceControlError && (err.kind === 'user-abort' || err.kind === 'superseded')) return true;
  if (isNotDeliveredError(err) && (err.reason === 'aborted' || err.reason === 'superseded')) return true;
  return msg.includes('cancelled') || msg.includes('interrupted') || msg.includes('superseded');
}

function isAutomatedBlockedError(err: unknown, msg: string): boolean {
  return (err instanceof RaceControlError && err.kind === 'automated-blocked') || msg.includes(AUTOMATED_PROMPT_BLOCKED);
}

function isQuotaExhaustedError(err: unknown): boolean {
  return err instanceof RaceControlError && (err.kind === 'quota-exhausted' || err.meta?.quotaExhausted === true);
}

export function isSupersededError(err: unknown): boolean {
  if (err instanceof RaceControlError && err.kind === 'superseded') return true;
  return messageOf(err).includes('superseded');
}

/** 该回合错误是否值得自动重试（判据与顺序见文件头）。 */
export function shouldRetryTurnError(err: unknown): boolean {
  const msg = messageOf(err);
  if (isUserAbortError(err, msg)) return false;
  if (isAutomatedBlockedError(err, msg)) return false;
  if (isQuotaExhaustedError(err)) return false;
  return true;
}

/** 阶段链失败分类（判据顺序与 {@link shouldRetryTurnError} 同源，命中即停）。 */
export function classifyChainFailure(err: unknown): RaceChainFailure {
  const msg = messageOf(err);
  if (isUserAbortError(err, msg)) return 'user-abort';
  if (isAutomatedBlockedError(err, msg)) return 'automated-blocked';
  if (isQuotaExhaustedError(err)) return 'quota';
  if (err instanceof RaceControlError && err.kind === 'builder-rejected-all') return 'builder-rejected-all';
  if (err instanceof RaceControlError && err.kind === 'audit-stalled') return 'audit-stalled';
  return 'generic';
}
