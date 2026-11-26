/**
 * @vitest-environment jsdom
 *
 * 桌面「复制提问」整链路回归（UserBubble 的复制按钮 → 富剪贴板写入）：
 *  ① 富路径可用时写入 text/plain + text/html（单图再附原生位图）；
 *  ② 取位图失败（附件已被删 / IPC 抖动）**不应**拖垮整条复制 ——
 *     文本与 HTML 表示照常进剪贴板（此前的 IIFE 缺 catch，会静默什么都不写）；
 *  ③ 剪贴板不可用（非安全上下文）时不抛；
 *  ④ 富写入被拒（权限 / 焦点不在文档）时退回纯文本；
 *  ⑤ 前置步骤（buildQuestionCopyHtml）**同步抛**时由最外层 catch 兜住、仍写入纯文本
 *     —— 此前那条 `.catch` 无用例，删掉它整份测试照样绿。
 *
 * 背景：hook 里的 `copyRich` 曾因局部 const 遮蔽同名 import 而在体内自调用无限
 * 递归（桌面「复制提问」完全失效）。本文件从组件侧把它钉住 —— hook 单测只覆盖到
 * hook 的出口，覆盖不到「按钮点了到底写没写进去」。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import MessageItem from './MessageItem';
import { useChatStore } from '../store/chatStore';
import type { UnifiedMessage } from '../../../shared/types';

const IMG = 'C:\\ws\\shot.png';

const userMsg = (text: string, attachments?: string[]): UnifiedMessage =>
  ({
    kind: 'user',
    id: 'u-1',
    turnId: 1,
    text,
    ...(attachments ? { attachments } : {}),
    createdAt: 1,
  }) as UnifiedMessage;

/** jsdom 不提供 ClipboardItem：用能记录 blobs 的替身，避免静默走降级分支。 */
class FakeClipboardItem {
  static last: Record<string, Blob> | null = null;
  constructor(public items: Record<string, Blob>) {
    FakeClipboardItem.last = items;
  }
}

let host: HTMLDivElement;
let root: Root;
let write: Mock;
let writeText: Mock;
let attachmentDataUrl: Mock;

/** UserBubble 里复制提问是操作行的第一个按钮（其后可能还有「回退到此处」）。 */
function copyButton(): HTMLButtonElement {
  const row = host.querySelector('[class*="group-hover/user"]');
  expect(row, '操作行未渲染').toBeTruthy();
  const btn = row!.querySelector('button');
  expect(btn, '复制按钮未渲染').toBeTruthy();
  return btn as HTMLButtonElement;
}

async function renderAndClick(msg: UnifiedMessage): Promise<void> {
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="s-test" />);
  });
  await act(async () => {
    copyButton().click();
  });
}

beforeEach(() => {
  FakeClipboardItem.last = null;
  (globalThis as { ClipboardItem?: unknown }).ClipboardItem = FakeClipboardItem;
  write = vi.fn().mockResolvedValue(undefined);
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { write, writeText },
    configurable: true,
    writable: true,
  });
  attachmentDataUrl = vi.fn().mockResolvedValue('data:image/png;base64,aGk=');
  (window as unknown as { cyberslots: unknown }).cyberslots = { attachmentDataUrl };

  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useChatStore.setState({ settings: { language: 'zh' } } as never);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(globalThis as object, 'ClipboardItem');
  Reflect.deleteProperty(navigator, 'clipboard');
  vi.restoreAllMocks();
});

describe('桌面「复制提问」', () => {
  it('富路径写入 text/plain + text/html，单图再附原生位图', async () => {
    await renderAndClick(userMsg('看看这张图', [IMG]));
    expect(write).toHaveBeenCalledTimes(1);
    expect(Object.keys(FakeClipboardItem.last ?? {}).sort()).toEqual([
      'image/png',
      'text/html',
      'text/plain',
    ]);
    expect(await FakeClipboardItem.last!['text/plain']!.text()).toBe('看看这张图');
  });

  it('取位图失败时仍写入文本与 HTML（不静默丢整条复制）', async () => {
    attachmentDataUrl.mockRejectedValue(new Error('附件已被删除'));
    await renderAndClick(userMsg('看看这张图', [IMG]));
    expect(write).toHaveBeenCalledTimes(1);
    expect(Object.keys(FakeClipboardItem.last ?? {}).sort()).toEqual(['text/html', 'text/plain']);
    expect(await FakeClipboardItem.last!['text/plain']!.text()).toBe('看看这张图');
  });

  it('剪贴板不可用（非安全上下文）时不抛', async () => {
    Reflect.deleteProperty(navigator, 'clipboard');
    await expect(renderAndClick(userMsg('纯文本提问'))).resolves.toBeUndefined();
  });

  it('富写入整体失败时退回纯文本', async () => {
    write.mockRejectedValue(new Error('NotAllowedError'));
    await renderAndClick(userMsg('纯文本提问'));
    expect(writeText).toHaveBeenCalledWith('纯文本提问');
  });

  it('前置步骤同步抛时最外层 catch 兜住，仍写入纯文本', async () => {
    // 半残 preload / 桥未注入：attachmentDataUrl **同步**抛（不是 reject），
    // buildQuestionCopyHtml 里那句 `await fn().catch(…)` 的 .catch 根本挂不上，
    // 异常直穿到外层。这是真会发生的形状，不是构造出来的。
    attachmentDataUrl.mockImplementation(() => {
      throw new Error('bridge gone');
    });
    await renderAndClick(userMsg('看看这张图', [IMG]));
    // 判别点：删掉 copyQuestion 末尾那条 .catch，这里 write 为 0 次，
    // 且会留下未捕获的 rejection。
    expect(write).toHaveBeenCalledTimes(1);
    expect(Object.keys(FakeClipboardItem.last ?? {})).toEqual(['text/plain']);
    expect(await FakeClipboardItem.last!['text/plain']!.text()).toBe('看看这张图');
  });

  it('纯批注空正文气泡复制：HTML 输出 [data-annid] 胶囊且不重复内嵌批注自带截图，额外用户图照常保留', async () => {
    const extraImg = '/tmp/user-extra.png';
    const annMsg = {
      ...userMsg('', [IMG, extraImg]),
      selections: [
        {
          id: 'ann-copy-1',
          kind: 'annotation' as const,
          instruction: '把导航栏背景改透明',
          selector: 'header.nav',
          url: 'http://localhost:5173',
          attachmentPath: IMG,
        },
      ],
    };
    await renderAndClick(annMsg);
    expect(write).toHaveBeenCalledTimes(1);
    const html = await FakeClipboardItem.last!['text/html']!.text();
    const plain = await FakeClipboardItem.last!['text/plain']!.text();
    expect(html).toContain('data-annid="ann-copy-1"');
    expect(html).toContain('data-sels=');
    // 批注自带 IMG 走 data-sels，不再生成重复 data-copy-img；额外用户图保留 1 份
    expect((html.match(/data-copy-img="1"/g) ?? []).length).toBe(1);
    expect(attachmentDataUrl).toHaveBeenCalledWith(extraImg);
    expect(attachmentDataUrl).not.toHaveBeenCalledWith(IMG);
    expect(plain).toContain('<browser-annotation>');
    expect(plain).toContain('Request: 把导航栏背景改透明');
  });
});
