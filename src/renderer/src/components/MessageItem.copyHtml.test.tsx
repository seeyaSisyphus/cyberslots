/**
 * 「复制提问」HTML 契约单测（jsdom）：buildQuestionCopyHtml 产出的
 * data-cyberslots-copy 容器结构 —— 粘贴侧（ChipInput.onPaste）按此契约
 * 还原：img[data-copy-img] → 附件、data-chip 胶囊 → 行内胶囊、
 * data-sels → 选区快照回注册。
 */

// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';

import type { MsgKey } from '../i18n';

import { buildQuestionCopyHtml } from './MessageItem';

const t = (key: MsgKey, params?: Record<string, string | number>): string =>
  key === 'selLineCount' ? `${params?.n} 行` : '';

const IMG = 'C:\\proj\\assets\\shot.png';
const FILE = 'C:\\proj\\src\\foo.ts';
const SEL = {
  id: 'sel-1',
  path: 'C:\\proj\\src\\bar.ts',
  fileName: 'bar.ts',
  ext: 'ts',
  startLine: 10,
  endLine: 12,
  text: 'const x = 1;',
};

/** 1x1 红色 PNG（真实 base64）。 */
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function mockAttachmentDataUrl(): void {
  Object.defineProperty(window, 'cyberslots', {
    configurable: true,
    value: {
      attachmentDataUrl: async (p: string): Promise<string | null> =>
        p === IMG ? PNG_DATA_URL : null,
    },
  });
}

describe('buildQuestionCopyHtml（复制侧 HTML 契约）', () => {
  it('带图 + 文件 + 选区：容器含图片 img、data-chip 胶囊、data-sels 快照、正文完整', async () => {
    mockAttachmentDataUrl();
    const text = `看图 foo.ts(${FILE}) bar.ts#L10-12(${SEL.path}) 这段`;
    const html = await buildQuestionCopyHtml(text, [IMG, FILE], [SEL], t);

    expect(html).toContain('data-cyberslots-copy');
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const root = doc.querySelector('[data-cyberslots-copy]');
    expect(root).not.toBeNull();

    // 图片：内嵌 base64 data URL，排在文本前。
    const imgs = Array.from(root!.querySelectorAll('img[data-copy-img]'));
    expect(imgs).toHaveLength(1);
    expect(imgs[0]!.getAttribute('src')).toBe(PNG_DATA_URL);
    expect(root!.children[0]!.tagName.toLowerCase()).toBe('img');

    // 文件胶囊：与输入框复制同款 data-chip 白名单数据集。
    const fileChip = root!.querySelector('span[data-chip][data-name="foo.ts"]');
    expect(fileChip).not.toBeNull();
    expect(fileChip!.getAttribute('data-path')).toBe(FILE);

    // 选区胶囊：data-selid + oc-sel-range 子节点（restoreChip 拆回文件名/范围）。
    const selChip = root!.querySelector('span[data-chip][data-selid="sel-1"]');
    expect(selChip).not.toBeNull();
    expect(selChip!.getAttribute('data-name')).toBe('bar.ts#L10-12');
    expect(selChip!.querySelector('.oc-sel-range')?.textContent).toBe('#L10-12');

    // 选区快照：data-sels 可原样解析回 ChatSelection（跨会话回注册用）。
    const sels = JSON.parse(root!.getAttribute('data-sels') ?? '[]') as typeof SEL[];
    expect(sels).toEqual([SEL]);

    // 正文（不含 marker 的纯文本）完整保留。
    expect(root!.textContent).toContain('看图');
    expect(root!.textContent).toContain(' 这段');
    // marker 文本不会作为正文残留（被胶囊节点取代）。
    expect(root!.textContent).not.toContain('foo.ts(');
  });

  it('无附件/选区：容器只有转义正文，无 data-sels', async () => {
    mockAttachmentDataUrl();
    const html = await buildQuestionCopyHtml('你好 <世界> & 再见', [], [], t);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const root = doc.querySelector('[data-cyberslots-copy]');
    expect(root).not.toBeNull();
    expect(root!.getAttribute('data-sels')).toBeNull();
    // 转义还原后正文不变（&lt; 等被 DOMParser 解码）。
    expect(root!.textContent).toBe('你好 <世界> & 再见');
  });

  it('纯图提问（正文为空）：只含图片，仍可复制', async () => {
    mockAttachmentDataUrl();
    const html = await buildQuestionCopyHtml('', [IMG], [], t);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const root = doc.querySelector('[data-cyberslots-copy]');
    expect(root!.querySelectorAll('img[data-copy-img]')).toHaveLength(1);
    expect(root!.textContent).toBe('');
  });

  it('图片读取失败（被删/非白名单）：跳过该图不阻塞复制', async () => {
    const html = await buildQuestionCopyHtml('正文', [FILE], [], t);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const root = doc.querySelector('[data-cyberslots-copy]');
    expect(root!.querySelectorAll('img[data-copy-img]')).toHaveLength(0);
    expect(root!.textContent).toBe('正文');
  });
});
