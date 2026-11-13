/**
 * Qoder 回合失败 → `error` 事件载荷（纯函数）。
 *
 * 核心是一条**文案归属**规则：新分类出来的错误（`qoder-upstream-queue` 上游排队、
 * `qoder-quota-exhausted` 额度耗尽）本身就是一条完整的用户可读句，**不能再套
 * 「Qoder 引擎错误：」前缀** —— 双重前缀会把「上游排队」读成「引擎坏了」，用户于是去重装/重启，
 * 而那两件事都救不了排队。其余错误保留前缀（它们是真正的引擎侧故障，前缀提供归属）。
 *
 * 顺带把「只有真的带了才落地」的字段透传集中在这里：`error` 事件不收 `undefined` 键，
 * 否则远程投影与落库会多出一堆 null 字段。
 */

import type { ErrorRawDetail } from '@shared/errorDetail';

export interface QoderTurnErrorDetail {
  message: string;
  code?: string;
  transient?: boolean;
  quotaExhausted?: boolean;
  retryMaxAttempts?: number;
  retryDelayMs?: number;
  retryText?: string;
  retryDisplayText?: string;
  raw?: ErrorRawDetail;
}

/** 文案已自足、**不得**再加引擎前缀的错误码（上游排队 / 额度耗尽）。 */
export const QODER_SELF_CONTAINED_CODES: ReadonlySet<string> = new Set([
  'qoder-upstream-queue',
  'qoder-quota-exhausted',
]);

export interface QoderErrorEventPayload {
  turnId: number;
  source: 'provider';
  message: string;
  code: string;
  transient?: boolean;
  quotaExhausted?: boolean;
  retryMaxAttempts?: number;
  retryDelayMs?: number;
  retryText?: string;
  retryDisplayText?: string;
  raw?: ErrorRawDetail;
}

/**
 * @param localize 注入的 i18n（`L(zh, en)`），让本模块不依赖全局 locale。
 */
export function buildQoderErrorEvent(
  turnId: number,
  error: QoderTurnErrorDetail,
  localize: (zh: string, en: string) => string,
): QoderErrorEventPayload {
  const noPrefix = error.code !== undefined && QODER_SELF_CONTAINED_CODES.has(error.code);
  const message = noPrefix
    ? error.message
    : localize(`Qoder 引擎错误：${error.message}`, `Qoder engine error: ${error.message}`);
  return {
    turnId,
    source: 'provider',
    message,
    // 没有 code 时用 message 兜底（自动重试分类按 code 走，空 code 会让分类失效）。
    code: error.code ?? error.message,
    ...(error.transient !== undefined ? { transient: error.transient } : {}),
    ...(error.quotaExhausted !== undefined ? { quotaExhausted: error.quotaExhausted } : {}),
    ...(error.retryMaxAttempts !== undefined ? { retryMaxAttempts: error.retryMaxAttempts } : {}),
    ...(error.retryDelayMs !== undefined ? { retryDelayMs: error.retryDelayMs } : {}),
    ...(error.retryText !== undefined ? { retryText: error.retryText } : {}),
    ...(error.retryDisplayText !== undefined ? { retryDisplayText: error.retryDisplayText } : {}),
    ...(error.raw !== undefined ? { raw: error.raw } : {}),
  };
}
