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

describe('MessageBubble 文档附件胶囊', () => {
  it('documentNames 渲染只读文档胶囊（去 uuid 前缀、无删除按钮）', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-doc-1',
      turnId: 1,
      text: '看这份文档',
      createdAt: Date.now(),
      documentNames: ['12345678-1234-1234-1234-123456789abc-需求.pdf', 'a.xlsx'],
    });

    const chips = Array.from(host.querySelectorAll('span[title]')).filter((el) =>
      ['需求.pdf', 'a.xlsx'].includes(el.getAttribute('title') ?? ''),
    );
    expect(chips.length).toBe(2);
    expect(chips[0]?.textContent).toContain('需求.pdf');
    expect(chips[0]?.textContent).not.toContain('12345678-');
    // 手机端没有可读的落盘路径：不提供删除/打开入口
    expect(host.querySelector('button[aria-label^="移除附件"]')).toBeNull();
    expect(host.querySelector('button[title="需求.pdf"]')).toBeNull();
    expect(host.textContent).toContain('看这份文档');
    // 文档 + 正文：按实体块 p-2.5，文档行挂 mb-2（@shared/userBubbleLayout 单一真源）
    expect(chips[0]?.parentElement?.className).toContain('mb-2');
    expect(host.querySelector('.rounded-\\[22px\\]')?.className).toContain('p-2.5');

    await cleanup();
  });

  // 破坏性自检：不把 documentNames 传给 resolveUserBubbleLayout，纯文档气泡会退回
  // px-3 py-2.5（本用例 p-2.5 断言即红）。
  it('纯文档（无正文）：按实体块 p-2.5，文档行末位不带 mb-2', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-doc-pure',
      turnId: 1,
      text: '',
      createdAt: Date.now(),
      documentNames: ['需求.pdf'],
    });

    const chip = host.querySelector('span[title="需求.pdf"]');
    expect(chip).not.toBeNull();
    expect(chip?.parentElement?.className).not.toContain('mb-2');
    expect(host.querySelector('.rounded-\\[22px\\]')?.className).toContain('p-2.5');

    await cleanup();
  });

  it('documentNames 与 fileAttachments 魔法贴并行：文件胶囊切分不受影响', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-doc-2',
      turnId: 1,
      text: 'main.ts(D:/proj/main.ts)\n\n看看这份文档',
      createdAt: Date.now(),
      documentNames: ['需求.pdf'],
      fileAttachments: ['D:/proj/main.ts'],
    });

    expect(host.querySelectorAll('.file-chip').length).toBe(1);
    expect(host.querySelector('span[title="需求.pdf"]')).toBeTruthy();
    // 文档名不是工作区路径，绝不能被当成魔法贴标记吃掉
    expect(host.textContent).toContain('看看这份文档');

    await cleanup();
  });

  it('无 documentNames 时不渲染文档胶囊（旧桌面投影兼容）', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-doc-3',
      turnId: 1,
      text: '普通提问',
      createdAt: Date.now(),
    });
    expect(host.querySelectorAll('span[title]').length).toBe(0);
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

  it('赛马产物魔法贴：用 RaceHorse 图标 + 标题 + 角色副标签渲染胶囊，隐藏 (race:id:kind) 机器出处', async () => {
    const onOpenSelection = vi.fn();
    const raceRef: RemoteSelectionRef = {
      id: 'rs-1',
      kind: 'race_artifact',
      marker: '最终方案 v1 (裁判)(race:race-1:finalPlan)',
      name: '最终方案 v1',
      rangeLabel: ' (裁判)',
      path: 'race:race-1:finalPlan',
    };
    const { host, cleanup } = await renderBubble(
      {
        kind: 'user',
        id: 'msg-race-sel-1',
        turnId: 1,
        text: '最终方案 v1 (裁判)(race:race-1:finalPlan) 你看看方案处理好',
        createdAt: Date.now(),
        selections: [raceRef],
      },
      { onOpenSelection },
    );

    const chip = host.querySelector('button.file-chip') as HTMLButtonElement | null;
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain('最终方案 v1');
    expect(chip?.textContent).toContain('(裁判)');
    expect(host.textContent).not.toContain('(race:race-1:finalPlan)');
    // 使用 RaceHorse SVG（非文件类 icon），点击打开详情
    expect(chip?.querySelector('svg')).not.toBeNull();
    await act(async () => {
      chip?.click();
    });
    expect(onOpenSelection).toHaveBeenCalledWith('msg-race-sel-1', raceRef);

    await cleanup();
  });
});

describe('MessageBubble 文档附件胶囊（documentNames / documentCount）', () => {
  it('历史投影有 documentNames：逐个渲染只读胶囊（去 uuid 前缀）', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-doc-1',
      turnId: 1,
      text: '看下这份需求',
      createdAt: Date.now(),
      documentCount: 1,
      documentNames: ['需求规格.pdf'],
    });

    const chips = Array.from(host.querySelectorAll('span[title]'));
    expect(chips.map((c) => c.getAttribute('title'))).toEqual(['需求规格.pdf']);
    expect(host.textContent).toContain('需求规格.pdf');

    await cleanup();
  });

  it('桥接气泡只有 documentCount（消息未落账）：按张数补通用占位，不留空白气泡', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'disp-q1',
      turnId: -1,
      text: '',
      createdAt: Date.now(),
      documentCount: 2,
    });

    const titles = Array.from(host.querySelectorAll('span[title]')).map((c) => c.getAttribute('title'));
    expect(titles).toEqual(['附件', '附件']);

    await cleanup();
  });

  it('names 与 count 混合（部分历史缺失）：真名在前，差额补占位', async () => {
    const { host, cleanup } = await renderBubble({
      kind: 'user',
      id: 'msg-doc-2',
      turnId: 1,
      text: '',
      createdAt: Date.now(),
      documentCount: 3,
      documentNames: ['a.pdf'],
    });

    const titles = Array.from(host.querySelectorAll('span[title]')).map((c) => c.getAttribute('title'));
    expect(titles).toEqual(['a.pdf', '附件', '附件']);

    await cleanup();
  });
});
