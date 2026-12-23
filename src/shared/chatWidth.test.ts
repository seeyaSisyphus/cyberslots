import { describe, expect, it } from 'vitest';

import {
  CHAT_CONTENT_WIDTH_DEFAULT,
  CHAT_CONTENT_WIDTH_MAX,
  CHAT_CONTENT_WIDTH_MIN,
  clampChatContentWidth,
  estimateChatCharsPerLine,
  resolveEffectiveChatWidth,
  sanitizeChatContentWidth,
} from './chatWidth';

describe('chatWidth', () => {
  it('按 16px 步进对齐并钳制在 [768, 1152]', () => {
    expect(clampChatContentWidth(undefined)).toBe(CHAT_CONTENT_WIDTH_DEFAULT);
    expect(clampChatContentWidth(Number.NaN)).toBe(CHAT_CONTENT_WIDTH_DEFAULT);
    expect(clampChatContentWidth(500)).toBe(CHAT_CONTENT_WIDTH_MIN);
    expect(clampChatContentWidth(2000)).toBe(CHAT_CONTENT_WIDTH_MAX);
    expect(clampChatContentWidth(896)).toBe(896);
    expect(clampChatContentWidth(887)).toBe(880);
    expect(clampChatContentWidth(888)).toBe(896);
  });

  it('sanitizeChatContentWidth 在默认或非法值时返回 undefined', () => {
    expect(sanitizeChatContentWidth(undefined)).toBeUndefined();
    expect(sanitizeChatContentWidth('1024')).toBeUndefined();
    expect(sanitizeChatContentWidth(768)).toBeUndefined();
    expect(sanitizeChatContentWidth(700)).toBeUndefined();
    expect(sanitizeChatContentWidth(1024)).toBe(1024);
    expect(sanitizeChatContentWidth(1300)).toBe(1152);
  });

  it('resolveEffectiveChatWidth 遵循先减留白、触底 24px/侧 再缩外框的两段模型', () => {
    expect(resolveEffectiveChatWidth(1400, 1024)).toBe(1024);
    expect(resolveEffectiveChatWidth(1072, 1024)).toBe(1024);
    expect(resolveEffectiveChatWidth(1000, 1024)).toBe(952);
    expect(resolveEffectiveChatWidth(816, 768)).toBe(768);
    expect(resolveEffectiveChatWidth(768, 768)).toBe(720);
    expect(resolveEffectiveChatWidth(0, 1024)).toBe(1024);
  });

  it('estimateChatCharsPerLine 按净宽（减两侧 16px 切点）和 15px 字号估算', () => {
    expect(estimateChatCharsPerLine(768)).toBe(49);
    expect(estimateChatCharsPerLine(896)).toBe(58);
    expect(estimateChatCharsPerLine(1024)).toBe(66);
    expect(estimateChatCharsPerLine(1152)).toBe(75);
  });
});
