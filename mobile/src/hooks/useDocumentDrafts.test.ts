// @vitest-environment jsdom
/**
 * 回退回包超时的动态放大（`makeUndoTimeoutMs`）。
 *
 * 为什么必须能红：`session.undo` 的响应体含手机上传文档的完整 base64（单条合计
 * 可达 10MiB）。固定 120s 对「3 份 PDF」这类完全合法的提问仍会超时，而超时后
 * 服务端已截断消息、手机端只走止损（正文按预览回填、文档无法恢复）。本用例锁死
 * 「张数越多预算越大 + 有硬上限」的口径，把实现改回固定值即红。
 */

import { describe, expect, it } from 'vitest';

import { makeUndoTimeoutMs, UNDO_TIMEOUT_MS } from './useDocumentDrafts';

describe('makeUndoTimeoutMs —— 回退回包超时按文档张数放大', () => {
  it('无文档 / 缺省：等于基线（旧行为不变）', () => {
    expect(makeUndoTimeoutMs()).toBe(UNDO_TIMEOUT_MS);
    expect(makeUndoTimeoutMs(0)).toBe(UNDO_TIMEOUT_MS);
  });

  it('每份文档追加固定预算（线性放大）', () => {
    const one = makeUndoTimeoutMs(1);
    const two = makeUndoTimeoutMs(2);
    expect(one).toBeGreaterThan(UNDO_TIMEOUT_MS);
    expect(two - one).toBe(one - UNDO_TIMEOUT_MS);
    // 单份 ≥ 13.4MB JSON 在 1Mbps 下的传输时间（107s）必须被覆盖。
    expect(one).toBeGreaterThanOrEqual(UNDO_TIMEOUT_MS + 107_000 - 20_000);
  });

  it('硬上限：再多的文档也不会无限挂起', () => {
    expect(makeUndoTimeoutMs(999)).toBe(600_000);
  });

  it('脏输入（负数 / 小数 / NaN）不产生非法超时', () => {
    expect(makeUndoTimeoutMs(-5)).toBe(UNDO_TIMEOUT_MS);
    expect(makeUndoTimeoutMs(1.9)).toBe(makeUndoTimeoutMs(1));
    expect(makeUndoTimeoutMs(Number.NaN)).toBe(UNDO_TIMEOUT_MS);
  });
});
