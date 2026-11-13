/**
 * Qoder 错误载荷的两条规则（见 `qoderTurnError.ts` 文件头）：
 *  · 上游排队 / 额度耗尽**不套引擎前缀**（套了会被读成「引擎坏了」）；
 *  · `undefined` 字段不落地（`error` 事件不收空键）。
 *
 * 反例自检：
 *  · 把 `qoder-upstream-queue` 从 `QODER_SELF_CONTAINED_CODES` 删掉 → 「排队不套前缀」必红；
 *  · 把 `noPrefix` 写死成 true → 「普通故障仍套前缀」必红。
 */
import { describe, expect, it } from 'vitest';

import { buildQoderErrorEvent } from './qoderTurnError';

const L = (zh: string, _en: string): string => zh;

describe('buildQoderErrorEvent · 文案归属', () => {
  it('★ 上游排队：原样输出，不套「Qoder 引擎错误：」前缀', () => {
    const payload = buildQoderErrorEvent(
      7,
      { message: '上游排队中，请稍候（预计 10s）', code: 'qoder-upstream-queue' },
      L,
    );
    expect(payload.message).toBe('上游排队中，请稍候（预计 10s）');
    expect(payload.code).toBe('qoder-upstream-queue');
    expect(payload.source).toBe('provider');
  });

  it('★ 额度耗尽：同样原样输出（前缀会把「没额度」读成「引擎故障」）', () => {
    const payload = buildQoderErrorEvent(7, { message: '本日额度已用完', code: 'qoder-quota-exhausted' }, L);
    expect(payload.message).toBe('本日额度已用完');
    expect(payload.quotaExhausted).toBeUndefined();
  });

  it('★ 普通故障：套引擎前缀（提供归属），且 code 透传', () => {
    const payload = buildQoderErrorEvent(7, { message: 'subprocess crashed', code: 'qoder-cli-exit' }, L);
    expect(payload.message).toBe('Qoder 引擎错误：subprocess crashed');
    expect(payload.code).toBe('qoder-cli-exit');
  });

  it('★ 只有那两个码免前缀：新分类（如流中断）仍套前缀', () => {
    const payload = buildQoderErrorEvent(7, { message: 'stream broke', code: 'qoder-stream-aborted' }, L);
    expect(payload.message).toBe('Qoder 引擎错误：stream broke');
  });
});

describe('buildQoderErrorEvent · 字段透传与空键', () => {
  it('★ 只落地本帧真有的字段（undefined 不进事件）', () => {
    const payload = buildQoderErrorEvent(7, { message: 'boom', code: 'qoder-cli-exit' }, L);
    expect(Object.keys(payload).sort()).toEqual(['code', 'message', 'source', 'turnId']);
  });

  it('retry 语义字段逐个透传（含 false / 0 这类假值也不许丢）', () => {
    const payload = buildQoderErrorEvent(
      7,
      {
        message: 'busy',
        code: 'qoder-upstream-queue',
        transient: false,
        retryMaxAttempts: 0,
        retryDelayMs: 1500,
        retryText: 'retrying',
        retryDisplayText: '重试中',
      },
      L,
    );
    expect(payload.transient).toBe(false);
    expect(payload.retryMaxAttempts).toBe(0);
    expect(payload.retryDelayMs).toBe(1500);
    expect(payload.retryText).toBe('retrying');
    expect(payload.retryDisplayText).toBe('重试中');
  });

  it('没有 code 时用 message 兜底（自动重试分类不能拿到空 code）', () => {
    const payload = buildQoderErrorEvent(7, { message: 'unknown failure' }, L);
    expect(payload.code).toBe('unknown failure');
    expect(payload.message).toBe('Qoder 引擎错误：unknown failure');
  });

  it('raw 原样透传（脱敏+截断已在适配层做完，这里不再动它）', () => {
    const raw = { text: 'boom', chars: 4, truncated: false };
    expect(buildQoderErrorEvent(7, { message: 'x', raw }, L).raw).toBe(raw);
  });
});
