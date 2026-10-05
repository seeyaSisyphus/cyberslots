/**
 * contextOverflowError 单测 —— 文案解析必须**只认超窗**、数字取「消息体」那份。
 *
 * 锚点来自真实事故（2026-09-30）：claude 别名 fable 走协议直连，同一段对话被上游
 * 判 1,121,198 tokens（环上因另一条路由的读数只有 602.4k）→ 400。回灌 `used` 必须
 * 取「in the messages」而不是 `you requested`（后者含 completion 预留 32k），
 * 否则占用环会虚高 32k，压缩后仍显示超窗。
 */

import { describe, expect, it } from 'vitest';

import { CONTEXT_OVERFLOW_CODE, parseContextOverflowError } from './contextOverflowError';

describe('parseContextOverflowError', () => {
  it('★ 真实事故文案（vLLM/DeepSeek 形）：used 取 in the messages，requested 与 max 分列', () => {
    const msg =
      "API Error: 400 This model's maximum context length is 1048576 tokens. However, you requested 1153198 tokens (1121198 in the messages, 32000 in the completion). Please reduce the length of the messages or completion. (request_id: e0def8b7)";
    expect(parseContextOverflowError(msg)).toEqual({
      used: 1121198,
      max: 1048576,
      requested: 1153198,
    });
  });

  it('同形文案缺 in the messages 时退回 requested（不猜别的数）', () => {
    const msg = "This model's maximum context length is 131072 tokens. However, you requested 140000 tokens.";
    expect(parseContextOverflowError(msg)).toEqual({ used: 140000, max: 131072, requested: 140000 });
  });

  it('Anthropic 官方形：prompt is too long: N tokens > M maximum', () => {
    expect(parseContextOverflowError('prompt is too long: 213000 tokens > 200000 maximum')).toEqual({
      used: 213000,
      max: 200000,
      requested: 213000,
    });
  });

  it('只有结论没有数字：认得出来但不给数（调用方不动占用读数）', () => {
    expect(parseContextOverflowError('context_length_exceeded')).toEqual({});
    expect(parseContextOverflowError('上游拒绝：上下文超限')).toEqual({});
  });

  it('非超窗错误一律 null（不得误改占用读数）', () => {
    expect(parseContextOverflowError('API Error: 429 rate limit exceeded')).toBeNull();
    expect(parseContextOverflowError('API Error: 503 status code (no body)')).toBeNull();
    expect(parseContextOverflowError('401 Unauthorized')).toBeNull();
    expect(parseContextOverflowError('')).toBeNull();
  });

  it('判定码是语言无关的英文码（重试分类只看它，本地化文案会判反）', () => {
    expect(CONTEXT_OVERFLOW_CODE).toBe('context length exceeded');
  });
});
