/**
 * @vitest-environment jsdom
 *
 * 手机端用户气泡文件魔法贴渲染测试：
 *  - fileAttachments 命中时正文 `name(path)` 标记原位渲染为胶囊（FileIcon + 文件名），
 *    其余文本段保持原样；
 *  - 无 fileAttachments 或未命中（正文不含已知路径标记）时维持纯文本渲染。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it } from 'vitest';

import { MessageBubble } from './MessageBubble';
import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';

async function renderBubble(msg: RemoteMessage): Promise<{ host: HTMLDivElement; cleanup: () => Promise<void> }> {
  useI18nStore.setState({ locale: 'zh' });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<MessageBubble msg={msg} />);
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

describe('MessageBubble 文件魔法贴渲染', () => {
  it('fileAttachments 命中的标记渲染为胶囊，其余文本保留', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-chip-1',
      turnId: 1,
      text: '帮我看看这两个文件\n\nmain.ts(D:/proj/main.ts)\nREADME.md(D:/proj/README.md)',
      createdAt: Date.now(),
      fileAttachments: ['D:/proj/main.ts', 'D:/proj/README.md'],
    });

    // 胶囊：bg-bg-panel 的 inline-flex 行内胶囊包含文件名
    const chips = Array.from(host.querySelectorAll('span.inline-flex'));
    expect(chips.length).toBe(2);
    expect(chips[0]?.textContent).toBe('main.ts');
    expect(chips[1]?.textContent).toBe('README.md');
    // 胶囊内有 FileIcon 渲染的 svg
    expect(chips[0]?.querySelector('svg')).toBeTruthy();
    // 其余文本段保留，标记字面量不再裸显
    expect(host.textContent).toContain('帮我看看这两个文件');
    expect(host.textContent).not.toContain('(D:/proj/main.ts)');

    await cleanup();
  });

  it('无 fileAttachments 时维持纯文本渲染', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-chip-2',
      turnId: 1,
      text: '普通文本 main.ts(D:/proj/main.ts)',
      createdAt: Date.now(),
    });
    expect(host.textContent).toContain('main.ts(D:/proj/main.ts)');
    expect(host.querySelector('span.inline-flex')).toBeNull();
    await cleanup();
  });

  it('fileAttachments 未命中正文标记时不切分（防误判普通括号文本）', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-chip-3',
      turnId: 1,
      text: '随便写的 main.ts(不是路径)',
      createdAt: Date.now(),
      fileAttachments: ['D:/proj/main.ts'],
    });
    expect(host.textContent).toContain('随便写的 main.ts(不是路径)');
    expect(host.querySelector('span.inline-flex')).toBeNull();
    await cleanup();
  });
});
