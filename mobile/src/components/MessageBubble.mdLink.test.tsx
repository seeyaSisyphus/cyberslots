/**
 * @vitest-environment jsdom
 *
 * MessageBubble 正文 Markdown 本地文件链接接线测试：
 * 从气泡层面守住「补了 urlTransform + a 渲染器」这条链路 —— 缺任一环，
 * file:/盘符 href 会被 react-markdown 默认 urlTransform 先清成空串，点击失效。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { MessageBubble } from './MessageBubble';
import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';

async function renderBubble(
  text: string,
  onOpenFileRef?: (path: string) => void,
): Promise<{ host: HTMLDivElement; cleanup: () => Promise<void> }> {
  useI18nStore.setState({ locale: 'zh' });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const msg: RemoteMessage = { kind: 'text', id: 'msg-link-1', turnId: 1, text, streaming: false, createdAt: Date.now() };
  await act(async () => {
    root.render(<MessageBubble msg={msg} onOpenFileRef={onOpenFileRef} />);
  });
  return {
    host,
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };
}

function anchorOf(host: HTMLElement): HTMLAnchorElement {
  const el = host.querySelector('a');
  if (!el) throw new Error('未渲染出 anchor');
  return el;
}

describe('MessageBubble 正文本地文件链接', () => {
  it('盘符与相对路径链接：点击回调携带路径、阻止默认跳转', async () => {
    const onOpenFileRef = vi.fn();
    const { host, cleanup } = await renderBubble(
      '见 [配置](D:/proj/src/config.ts) 与 [入口](src/main.ts:12)。',
      onOpenFileRef,
    );
    const anchors = Array.from(host.querySelectorAll('a'));
    expect(anchors.length).toBe(2);
    expect(anchors[0]?.getAttribute('href')).toBe('D:/proj/src/config.ts');
    expect(anchors[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))).toBe(false);
    expect(anchors[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))).toBe(false);
    // 回调第二个参数是解析后的完整引用（target：path + 行号等定位信息），预览入口只用 path。
    expect(onOpenFileRef).toHaveBeenNthCalledWith(
      1,
      'D:/proj/src/config.ts',
      expect.objectContaining({ path: 'D:/proj/src/config.ts' }),
    );
    expect(onOpenFileRef).toHaveBeenNthCalledWith(2, 'src/main.ts', expect.objectContaining({ line: 12 }));
    await cleanup();
  });

  it('http 链接保持默认锚点行为，不进文件预览通道', async () => {
    const onOpenFileRef = vi.fn();
    const { host, cleanup } = await renderBubble('见 [文档](https://example.com/doc)。', onOpenFileRef);
    const el = anchorOf(host);
    expect(el.getAttribute('href')).toBe('https://example.com/doc');
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(onOpenFileRef).not.toHaveBeenCalled();
    await cleanup();
  });
});
