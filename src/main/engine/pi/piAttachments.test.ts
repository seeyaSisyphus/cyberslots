/**
 * Pi 附件配对：**逐项差集**而不是按数量切片（见 `piAttachments.ts` 文件头）。
 *
 * 反例自检：把 `piAttachmentLeftover` 改成 `attachments.slice(inlined.size)`
 * → 「中间一项失败时清单只列失败项」必红（会把后面成功的图片也算成未内联）。
 */
import { describe, expect, it } from 'vitest';

import { inlinePiImages, piAttachmentLeftover } from './piAttachments';

/** 只有 `.png` 能"读出来"的假读盘器（模拟白名单 + 读盘失败）。 */
const readPng = (path: string): { data: string; mediaType: string } | undefined =>
  path.endsWith('.png') ? { data: `b64:${path}`, mediaType: 'image/png' } : undefined;

describe('inlinePiImages · 逐项内联', () => {
  it('全部可读：块保序、路径全部记入 inlined', () => {
    const r = inlinePiImages(['a.png', 'b.png'], readPng);
    expect(r.blocks.map((b) => b.data)).toEqual(['b64:a.png', 'b64:b.png']);
    expect(r.blocks.every((b) => b.type === 'image' && b.mimeType === 'image/png')).toBe(true);
    expect([...r.inlined]).toEqual(['a.png', 'b.png']);
  });

  it('读不出的（非图片 / 读盘失败）既不产块也不进 inlined', () => {
    const r = inlinePiImages(['a.png', 'spec.pdf'], readPng);
    expect(r.blocks).toHaveLength(1);
    expect(r.inlined.has('spec.pdf')).toBe(false);
  });

  it('无附件 → 空结果（不产空块）', () => {
    expect(inlinePiImages(undefined, readPng)).toEqual({ blocks: [], inlined: new Set() });
    expect(inlinePiImages([], readPng)).toEqual({ blocks: [], inlined: new Set() });
  });

  it('同一路径出现两次：块不合并（两张图就是两块），inlined 是集合', () => {
    const r = inlinePiImages(['a.png', 'a.png'], readPng);
    expect(r.blocks).toHaveLength(2);
    expect(r.inlined.size).toBe(1);
  });
});

describe('piAttachmentLeftover · 逐项差集', () => {
  it('★ 混合附件（中间一项失败）：清单只列真正没内联的那一项', () => {
    const attachments = ['a.png', 'spec.pdf', 'b.png'];
    const { inlined } = inlinePiImages(attachments, readPng);
    // 按数量切片（inlined.size = 2）会切出 ['b.png'] —— 正好把**成功**的那张报成未内联。
    expect(piAttachmentLeftover(attachments, inlined)).toEqual(['spec.pdf']);
  });

  it('全部内联 → 空清单（不虚报）', () => {
    const attachments = ['a.png', 'b.png'];
    const { inlined } = inlinePiImages(attachments, readPng);
    expect(piAttachmentLeftover(attachments, inlined)).toEqual([]);
  });

  it('全都没内联 → 原序全列（保序，便于用户对照）', () => {
    const attachments = ['x.pdf', 'y.zip', 'z.docx'];
    const { inlined } = inlinePiImages(attachments, readPng);
    expect(piAttachmentLeftover(attachments, inlined)).toEqual(['x.pdf', 'y.zip', 'z.docx']);
  });

  it('无附件 → 空清单', () => {
    expect(piAttachmentLeftover(undefined, new Set())).toEqual([]);
  });
});
