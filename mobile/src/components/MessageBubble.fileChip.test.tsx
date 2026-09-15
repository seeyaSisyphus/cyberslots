/**
 * @vitest-environment jsdom
 *
 * 手机端文件魔法贴气泡渲染与点击预览测试：
 *  - fileAttachments 命中时正文 `name(path)` 标记原位渲染为 FileChip
 *    （FileIcon + 全路径 mono 胶囊，与桌面 FileChip 同构），其余文本段保持原样；
 *  - 传 onOpenFileRef 时胶囊可点（按钮语义、回调携带路径）；缺省退化为纯展示；
 *  - AI 正文行内代码像文件路径 → FileChip（共享 looksLikeFilePath 判定）；
 *    围栏块内路径不换乘 chip（MdInPreContext 排除）。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { MessageBubble } from './MessageBubble';
import { useI18nStore } from '../i18n';
import type { RemoteMessage, RemoteSelectionRef } from '../rpc/protocol';

async function renderBubble(
  msg: RemoteMessage,
  props: { onOpenFileRef?: (path: string) => void; onOpenSelection?: (messageId: string, ref: RemoteSelectionRef) => void } = {},
): Promise<{ host: HTMLDivElement; cleanup: () => Promise<void> }> {
  useI18nStore.setState({ locale: 'zh' });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<MessageBubble msg={msg} {...props} />);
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
  it('fileAttachments 命中的标记渲染为全路径胶囊，其余文本保留', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-chip-1',
      turnId: 1,
      text: '帮我看看这两个文件\n\nmain.ts(D:/proj/main.ts)\nREADME.md(D:/proj/README.md)',
      createdAt: Date.now(),
      fileAttachments: ['D:/proj/main.ts', 'D:/proj/README.md'],
    });

    // 胶囊：file-chip 类 inline-flex 行内胶囊，展示完整路径（桌面 FileChip 同构）
    const chips = Array.from(host.querySelectorAll('.file-chip'));
    expect(chips.length).toBe(2);
    expect(chips[0]?.textContent).toBe('D:/proj/main.ts');
    expect(chips[1]?.textContent).toBe('D:/proj/README.md');
    expect(chips[0]?.className).toContain('font-mono');
    // 胶囊内有 FileIcon 渲染的 svg；无 onOpenFileRef 时为纯展示 span（非按钮）
    expect(chips[0]?.querySelector('svg')).toBeTruthy();
    expect(chips[0]?.tagName).toBe('SPAN');
    // 其余文本段保留，标记字面量不再裸显
    expect(host.textContent).toContain('帮我看看这两个文件');
    expect(host.textContent).not.toContain('(D:/proj/main.ts)');

    await cleanup();
  });

  it('传 onOpenFileRef 时胶囊为按钮，点击回调携带路径', async () => {
    const onOpenFileRef = vi.fn();
    const { host, cleanup } = await renderBubble(
      {
        kind: 'user',
        id: 'msg-chip-2',
        turnId: 1,
        text: 'main.ts(D:/proj/main.ts)',
        createdAt: Date.now(),
        fileAttachments: ['D:/proj/main.ts'],
      },
      { onOpenFileRef },
    );

    const chip = host.querySelector('button.file-chip') as HTMLButtonElement | null;
    expect(chip).not.toBeNull();
    await act(async () => {
      chip?.click();
    });
    expect(onOpenFileRef).toHaveBeenCalledWith('D:/proj/main.ts');

    await cleanup();
  });

  it('无 fileAttachments 时维持纯文本渲染', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-chip-3',
      turnId: 1,
      text: '普通文本 main.ts(D:/proj/main.ts)',
      createdAt: Date.now(),
    });
    expect(host.textContent).toContain('main.ts(D:/proj/main.ts)');
    expect(host.querySelector('.file-chip')).toBeNull();
    await cleanup();
  });

  it('fileAttachments 未命中正文标记时不切分（防误判普通括号文本）', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-chip-4',
      turnId: 1,
      text: '随便写的 main.ts(不是路径)',
      createdAt: Date.now(),
      fileAttachments: ['D:/proj/main.ts'],
    });
    expect(host.textContent).toContain('随便写的 main.ts(不是路径)');
    expect(host.querySelector('.file-chip')).toBeNull();
    await cleanup();
  });
});

describe('MessageBubble AI 正文行内 FileChip', () => {
  it('行内代码像文件路径时渲染 FileChip（有预览通道）', async () => {
    const onOpenFileRef = vi.fn();
    const { host, cleanup } = await renderBubble(
      {
        kind: 'text',
        id: 'msg-ai-1',
        turnId: 1,
        text: '修改了 `src/main.ts` 与 `D:/proj/util.go`，请查看。',
        streaming: false,
        createdAt: Date.now(),
      },
      { onOpenFileRef },
    );

    const chips = Array.from(host.querySelectorAll('button.file-chip'));
    expect(chips.length).toBe(2);
    expect(chips[0]?.textContent).toBe('src/main.ts');
    expect(chips[1]?.textContent).toBe('D:/proj/util.go');

    await act(async () => {
      (chips[0] as HTMLButtonElement).click();
    });
    expect(onOpenFileRef).toHaveBeenCalledWith('src/main.ts');

    await cleanup();
  });

  it('无预览通道时行内路径代码保持普通 code 渲染', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'text',
      id: 'msg-ai-2',
      turnId: 1,
      text: '修改了 `src/main.ts`。',
      streaming: false,
      createdAt: Date.now(),
    });
    expect(host.querySelector('.file-chip')).toBeNull();
    expect(host.querySelector('code')?.textContent).toBe('src/main.ts');
    await cleanup();
  });

  it('围栏块内的路径不换乘 chip；配置键不误判', async () => {
    const onOpenFileRef = vi.fn();
    const { host, cleanup } = await renderBubble(
      {
        kind: 'text',
        id: 'msg-ai-3',
        turnId: 1,
        text: '```\nsrc/main.ts\n```\n配置 `chain_valid` 不用动。',
        streaming: false,
        createdAt: Date.now(),
      },
      { onOpenFileRef },
    );

    // 围栏块路径 → 无 chip；`chain_valid` 无扩展名 → 无 chip
    expect(host.querySelector('.file-chip')).toBeNull();
    expect(host.textContent).toContain('src/main.ts');

    await cleanup();
  });
});

describe('MessageBubble 选区/批注魔法贴', () => {
  it('代码选区标记渲染为带行号副标签的胶囊，点击回调携带 messageId 与 ref', async () => {
    const onOpenSelection = vi.fn();
    const ref: RemoteSelectionRef = {
      id: 's1',
      kind: 'code',
      marker: 'main.ts#L10-20(D:/p/main.ts)',
      name: 'main.ts',
      rangeLabel: '#L10-20',
      path: 'D:/p/main.ts',
    };
    const { host, cleanup } = await renderBubble(
      {
        kind: 'user',
        id: 'msg-sel-1',
        turnId: 1,
        text: '看看这段\nmain.ts#L10-20(D:/p/main.ts)',
        createdAt: Date.now(),
        selections: [ref],
      },
      { onOpenSelection },
    );

    const chip = host.querySelector('button.file-chip') as HTMLButtonElement | null;
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain('main.ts');
    expect(chip?.textContent).toContain('#L10-20');
    // 标记字面量不再裸显
    expect(host.textContent).not.toContain('(D:/p/main.ts)');

    await act(async () => {
      chip?.click();
    });
    expect(onOpenSelection).toHaveBeenCalledWith('msg-sel-1', ref);

    await cleanup();
  });

  it('终端选区与批注胶囊渲染；无 onOpenSelection 时纯展示（span 非按钮）', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-sel-2',
      turnId: 1,
      text: 'p 3 行(D:/p)\n页面批注：改这个(https://a.b/c)',
      createdAt: Date.now(),
      selections: [
        { id: 's2', kind: 'terminal', marker: 'p 3 行(D:/p)', name: 'p', rangeLabel: ' 3 行', path: 'D:/p' },
        { id: 's3', kind: 'annotation', marker: '页面批注：改这个(https://a.b/c)', name: '页面批注：改这个', path: 'https://a.b/c' },
      ],
    });

    const chips = Array.from(host.querySelectorAll('span.file-chip'));
    expect(chips.length).toBe(2);
    expect(chips[0]?.textContent).toContain('3 行');
    expect(chips[1]?.textContent).toContain('页面批注：改这个');
    expect(host.querySelector('button.file-chip')).toBeNull();

    await cleanup();
  });
});
