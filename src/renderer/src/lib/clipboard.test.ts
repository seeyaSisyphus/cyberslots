/**
 * clipboard 单测（jsdom）：重点钉住两类历史缺陷 ——
 * 1. 非安全上下文（`navigator.clipboard` undefined）下**同步抛**的旧写法不再复现；
 * 2. 写入失败时必须返回 false（调用方据此不给「已复制」反馈），而不是吞掉真假。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { copyRich, copyText, readClipboardText } from './clipboard';

/** 把 navigator.clipboard 换成给定对象（undefined = 非安全上下文）。 */
function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true, writable: true });
}

const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

afterEach(() => {
  if (original) Object.defineProperty(navigator, 'clipboard', original);
  else Reflect.deleteProperty(navigator, 'clipboard' as never);
  vi.restoreAllMocks();
});

describe('copyText', () => {
  it('成功写入返回 true 并原样传文本', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    await expect(copyText('hello')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');
  });

  it('剪贴板不可用（非安全上下文）时**不抛**，返回 false', async () => {
    setClipboard(undefined);
    await expect(copyText('hello')).resolves.toBe(false);
  });

  it('权限被拒（reject）时返回 false 而非抛', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) });
    await expect(copyText('hello')).resolves.toBe(false);
  });

  it('空文本不触碰剪贴板', async () => {
    const writeText = vi.fn();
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

describe('copyRich', () => {
  /** jsdom 不提供 ClipboardItem；用能记录 blobs 的替身，避免测试静默走降级分支。 */
  class FakeClipboardItem {
    static last: Record<string, Blob> | null = null;
    constructor(public items: Record<string, Blob>) {
      FakeClipboardItem.last = items;
    }
  }

  function installClipboardItem(): void {
    FakeClipboardItem.last = null;
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = FakeClipboardItem;
  }

  const originalItem = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
  afterEach(() => {
    if (originalItem) (globalThis as { ClipboardItem?: unknown }).ClipboardItem = originalItem;
    else Reflect.deleteProperty(globalThis as object, 'ClipboardItem');
  });

  it('富路径可用时写 text/plain + text/html，不退回纯文本', async () => {
    installClipboardItem();
    const write = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ write, writeText });
    await expect(copyRich({ text: 'T', html: '<b>T</b>' })).resolves.toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
    expect(Object.keys(FakeClipboardItem.last ?? {}).sort()).toEqual(['text/html', 'text/plain']);
    expect(await FakeClipboardItem.last!['text/plain']!.text()).toBe('T');
    expect(await FakeClipboardItem.last!['text/html']!.text()).toBe('<b>T</b>');
  });

  it('带位图时按 data URL 的 MIME 追加原生位图表示', async () => {
    installClipboardItem();
    setClipboard({ write: vi.fn().mockResolvedValue(undefined), writeText: vi.fn() });
    await expect(
      copyRich({ text: 'T', imageDataUrl: 'data:image/png;base64,aGk=' }),
    ).resolves.toBe(true);
    expect(Object.keys(FakeClipboardItem.last ?? {}).sort()).toEqual([
      'image/png',
      'text/plain',
    ]);
  });

  it('ClipboardItem 缺失时降级纯文本（不抛）', async () => {
    Reflect.deleteProperty(globalThis as object, 'ClipboardItem');
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ write: vi.fn(), writeText });
    await expect(copyRich({ text: 'T', html: '<b>T</b>' })).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('T');
  });

  it('富写入 reject 时退回纯文本，整体仍算成功', async () => {
    installClipboardItem();
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ write: vi.fn().mockRejectedValue(new Error('nope')), writeText });
    await expect(copyRich({ text: 'T', html: '<b>T</b>' })).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('T');
  });

  it('剪贴板不可用时返回 false 且不抛', async () => {
    installClipboardItem();
    setClipboard(undefined);
    await expect(copyRich({ text: 'T' })).resolves.toBe(false);
  });

  it('位图 data URL 损坏时仍完成文本复制', async () => {
    installClipboardItem();
    const write = vi.fn().mockResolvedValue(undefined);
    setClipboard({ write, writeText: vi.fn().mockResolvedValue(undefined) });
    await expect(copyRich({ text: 'T', imageDataUrl: 'not-a-data-url' })).resolves.toBe(true);
    expect(Object.keys(FakeClipboardItem.last ?? {})).toEqual(['text/plain']);
  });
});
