/**
 * splitOpencodeAttachments 单测 —— 附件分流（P3 第十二刀）。
 * 图片 / 文本 / PDF → files（uri + basename），其余 → pathNotes（提示文本）。
 */
import { describe, expect, it } from 'vitest';

import { splitOpencodeAttachments } from './opencodeAttachments';

describe('splitOpencodeAttachments', () => {
  it('图片 / 文本 / PDF 走 files，其余进 pathNotes', () => {
    const { files, pathNotes } = splitOpencodeAttachments([
      '/repo/img/a.png',
      '/repo/src/b.ts',
      '/repo/docs/c.pdf',
      '/repo/bin/d.exe',
    ]);
    expect(files.map((f) => f.name)).toEqual(['a.png', 'b.ts', 'c.pdf']);
    expect(files[0]!.uri).toMatch(/^file:\/\//);
    expect(pathNotes).toEqual(['/repo/bin/d.exe']);
  });

  it('空 / undefined 不产出任何项（不编造占位）', () => {
    expect(splitOpencodeAttachments(undefined)).toEqual({ files: [], pathNotes: [] });
    expect(splitOpencodeAttachments([])).toEqual({ files: [], pathNotes: [] });
  });

  it('扩展名大小写不敏感（.PNG / .PDF 仍走 files）', () => {
    const { files } = splitOpencodeAttachments(['/tmp/A.PNG', '/tmp/B.PDF']);
    expect(files).toHaveLength(2);
  });
});
