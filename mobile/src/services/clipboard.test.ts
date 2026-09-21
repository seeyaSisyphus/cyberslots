/**
 * @vitest-environment jsdom
 *
 * clipboard 单测：钉住「非安全上下文下不抛、且不谎报成功」这条底线 ——
 * 这正是此前 6 处同步抛 / 3 处静默 no-op 的分界。
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { copyText, readClipboardText } from './clipboard';

/** 把 navigator.clipboard 换成给定对象（undefined = 非安全上下文）。 */
function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true, writable: true });
}

const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

beforeEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard');
});

afterEach(() => {
  if (original) Object.defineProperty(navigator, 'clipboard', original);
  else Reflect.deleteProperty(navigator, 'clipboard');
  vi.restoreAllMocks();
});

describe('copyText', () => {
  it('成功写入返回 true 并原样传文本', async () => {
    const writeText: Mock = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    await expect(copyText('hello')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');
  });

  it('剪贴板不可用（证书未信任的非安全上下文）时**不抛**，返回 false', async () => {
    setClipboard(undefined);
    await expect(copyText('hello')).resolves.toBe(false);
  });

  it('权限被拒时返回 false 而非抛', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) });
    await expect(copyText('hello')).resolves.toBe(false);
  });

  it('空文本不触碰剪贴板', async () => {
    const writeText: Mock = vi.fn();
    setClipboard({ writeText });
    await expect(copyText('')).resolves.toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });
});

describe('readClipboardText', () => {
  it('读到内容返回文本', async () => {
    setClipboard({ readText: vi.fn().mockResolvedValue('pasted') });
    await expect(readClipboardText()).resolves.toBe('pasted');
  });

  it('不可用 / 空串 / reject 一律返回 null', async () => {
    setClipboard(undefined);
    await expect(readClipboardText()).resolves.toBeNull();
    setClipboard({ readText: vi.fn().mockResolvedValue('') });
    await expect(readClipboardText()).resolves.toBeNull();
    setClipboard({ readText: vi.fn().mockRejectedValue(new Error('denied')) });
    await expect(readClipboardText()).resolves.toBeNull();
  });
});

