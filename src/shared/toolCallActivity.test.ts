import { describe, expect, it } from 'vitest';

import { hasToolCallFallbackSettled, isToolCallActive } from './toolCallActivity';

describe('toolCallActivity', () => {
  it('pending / in_progress 且没有兜底标时才算活跃', () => {
    expect(isToolCallActive({ status: 'in_progress' })).toBe(true);
    expect(isToolCallActive({ status: 'pending' })).toBe(true);
    expect(isToolCallActive({ status: 'completed' })).toBe(false);
    expect(isToolCallActive({ status: 'failed' })).toBe(false);
    expect(isToolCallActive(undefined)).toBe(false);
  });

  it('桌面 content、移动顶层与 task 视图的兜底标都关闭活跃态', () => {
    for (const msg of [
      { status: 'in_progress', content: { bgFallbackSettled: true } },
      { status: 'in_progress', bgFallbackSettled: true },
      { status: 'pending', task: { bgFallbackSettled: true } },
    ]) {
      expect(hasToolCallFallbackSettled(msg)).toBe(true);
      expect(isToolCallActive(msg)).toBe(false);
    }
    expect(hasToolCallFallbackSettled({ status: 'in_progress' })).toBe(false);
  });
});
