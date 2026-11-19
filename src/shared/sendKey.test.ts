import { describe, expect, it } from 'vitest';

import { shouldTriggerSendKey } from './sendKey';

describe('shouldTriggerSendKey', () => {
  it('默认 enter 模式：裸 Enter 触发，Shift/Ctrl/Meta+Enter 不触发', () => {
    expect(shouldTriggerSendKey({ key: 'Enter' })).toBe(true);
    expect(shouldTriggerSendKey({ key: 'Enter' }, 'enter')).toBe(true);
    expect(shouldTriggerSendKey({ key: 'Enter', shiftKey: true }, 'enter')).toBe(false);
    expect(shouldTriggerSendKey({ key: 'Enter', ctrlKey: true }, 'enter')).toBe(false);
    expect(shouldTriggerSendKey({ key: 'Enter', metaKey: true }, 'enter')).toBe(false);
    expect(shouldTriggerSendKey({ key: 'a' }, 'enter')).toBe(false);
  });

  it('ctrl-enter 模式：Ctrl+Enter / Meta+Enter 触发，裸 Enter 与 Shift+Enter 不触发', () => {
    expect(shouldTriggerSendKey({ key: 'Enter', ctrlKey: true }, 'ctrl-enter')).toBe(true);
    expect(shouldTriggerSendKey({ key: 'Enter', metaKey: true }, 'ctrl-enter')).toBe(true);
    expect(shouldTriggerSendKey({ key: 'Enter' }, 'ctrl-enter')).toBe(false);
    expect(shouldTriggerSendKey({ key: 'Enter', shiftKey: true }, 'ctrl-enter')).toBe(false);
  });

  it('IME 组词中（isComposing / nativeEvent.isComposing）在两种模式下均拦截', () => {
    expect(shouldTriggerSendKey({ key: 'Enter', isComposing: true }, 'enter')).toBe(false);
    expect(shouldTriggerSendKey({ key: 'Enter', nativeEvent: { isComposing: true } }, 'enter')).toBe(false);
    expect(shouldTriggerSendKey({ key: 'Enter', ctrlKey: true, isComposing: true }, 'ctrl-enter')).toBe(false);
    expect(shouldTriggerSendKey({ key: 'Enter', metaKey: true, nativeEvent: { isComposing: true } }, 'ctrl-enter')).toBe(false);
  });
});
