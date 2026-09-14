/**
 * chipMarkers 纯函数单测：splitChipMarkers 魔法贴标记切分
 * （用户气泡渲染 / 「复制提问」打包共用）+ escape / dataUrlToBlob。
 *
 * marker 格式与 ChipInput 序列化对偶：文件 `名(路径)`、代码选区
 * `名#L起-止(路径)`、终端选区 `名 N 行(路径)`。
 */

import { describe, expect, it } from 'vitest';

import type { ChatSelection, CodeSelection, TerminalSelection } from '@shared/types';
import type { MsgKey } from './i18n';

import { escapeHtml } from '@shared/text';
import { ATTACHMENT_IMAGE_RE, dataUrlToBlob, escapeAttr, splitChipMarkers } from './chipMarkers';

/** 与 i18n selLineCount（'{n} 行'）同格式的假 t。 */
const t = (key: MsgKey, params?: Record<string, string | number>): string =>
  key === 'selLineCount' ? `${params?.n} 行` : '';

const FILE_PATH = 'C:\\proj\\src\\foo.ts';
const IMG_PATH = 'C:\\proj\\assets\\shot.png';

function codeSel(over: Partial<CodeSelection> = {}): CodeSelection {
  return {
    id: 'sel-1',
    path: 'C:\\proj\\src\\bar.ts',
    fileName: 'bar.ts',
    ext: 'ts',
    startLine: 10,
    endLine: 12,
    text: 'const x = 1;',
    ...over,
  };
}

function termSel(over: Partial<TerminalSelection> = {}): TerminalSelection {
  return {
    id: 'term-1',
    termId: 't1',
    cwd: 'C:\\proj',
    fileName: 'bash',
    text: 'a\nb\nc',
    ...over,
  };
}

describe('splitChipMarkers', () => {
  it('无附件/选区且纯文本：返回 null（原样渲染）', () => {
    expect(splitChipMarkers('你好，帮我看看', [], [], t)).toBeNull();
    expect(splitChipMarkers('', undefined, undefined, t)).toBeNull();
  });

  it('正文里恰好有 name(path) 但路径不在已知清单：不误解为胶囊', () => {
    const text = '文档见 readme.md(C:\\other\\readme.md)';
    expect(splitChipMarkers(text, [], [], t)).toBeNull();
    expect(splitChipMarkers(text, ['C:\\proj\\other.txt'], [], t)).toBeNull();
  });

  it('文件附件 marker 在中间切出 文本/文件/文本', () => {
    const marker = `foo.ts(${FILE_PATH})`;
    const text = `帮我看看 ${marker} 这段`;
    const parts = splitChipMarkers(text, [FILE_PATH], [], t);
    expect(parts).toEqual([
      { type: 'text', text: '帮我看看 ' },
      { type: 'file', name: 'foo.ts', path: FILE_PATH },
      { type: 'text', text: ' 这段' },
    ]);
  });

  it('marker 在开头 / 结尾', () => {
    const marker = `foo.ts(${FILE_PATH})`;
    expect(splitChipMarkers(`${marker} 分析`, [FILE_PATH], [], t)).toEqual([
      { type: 'file', name: 'foo.ts', path: FILE_PATH },
      { type: 'text', text: ' 分析' },
    ]);
    expect(splitChipMarkers(`分析 ${marker}`, [FILE_PATH], [], t)).toEqual([
      { type: 'text', text: '分析 ' },
      { type: 'file', name: 'foo.ts', path: FILE_PATH },
    ]);
  });

  it('代码选区 marker：`名#L起-止(路径)`', () => {
    const sel = codeSel();
    const text = `看看 ${sel.fileName}#L10-12(${sel.path}) 这段逻辑`;
    const parts = splitChipMarkers(text, [], [sel], t);
    expect(parts).toEqual([
      { type: 'text', text: '看看 ' },
      { type: 'sel', id: 'sel-1', name: 'bar.ts', rangeLabel: '#L10-12', path: sel.path },
      { type: 'text', text: ' 这段逻辑' },
    ]);
  });

  it('单行代码选区：`名#L10(路径)`', () => {
    const sel = codeSel({ startLine: 10, endLine: 10 });
    const text = `${sel.fileName}#L10(${sel.path})`;
    const parts = splitChipMarkers(text, [], [sel], t);
    expect(parts).toEqual([
      { type: 'sel', id: 'sel-1', name: 'bar.ts', rangeLabel: '#L10', path: sel.path },
    ]);
  });

  it('终端选区 marker：`名 N 行(路径)`', () => {
    const sel = termSel();
    const text = `终端输出 ${sel.fileName} 3 行(${sel.cwd}) 有问题`;
    const parts = splitChipMarkers(text, [], [sel], t);
    expect(parts).toEqual([
      { type: 'text', text: '终端输出 ' },
      { type: 'sel', id: 'term-1', name: 'bash', rangeLabel: ' 3 行', path: sel.cwd },
      { type: 'text', text: ' 有问题' },
    ]);
  });

  it('图片附件不进文件 marker（复制/渲染都不当文件胶囊）', () => {
    const text = `看图 ${IMG_PATH} 说明`;
    // 图片路径在文本里以裸路径出现（附件不序列化进正文）——即使出现也不匹配。
    expect(splitChipMarkers(text, [IMG_PATH], [], t)).toBeNull();
    // 文件 + 图片混合：只切文件 marker。
    const mixed = `分析 foo.ts(${FILE_PATH}) 和 ${IMG_PATH}`;
    const parts = splitChipMarkers(mixed, [FILE_PATH, IMG_PATH], [], t);
    expect(parts).toEqual([
      { type: 'text', text: '分析 ' },
      { type: 'file', name: 'foo.ts', path: FILE_PATH },
      { type: 'text', text: ` 和 ${IMG_PATH}` },
    ]);
  });

  it('文件与选区 marker 共存时按文本位置贪心切分', () => {
    const sel = codeSel();
    const text = `a foo.ts(${FILE_PATH}) b ${sel.fileName}#L10-12(${sel.path}) c`;
    const parts = splitChipMarkers(text, [FILE_PATH], [sel], t);
    expect(parts).toEqual([
      { type: 'text', text: 'a ' },
      { type: 'file', name: 'foo.ts', path: FILE_PATH },
      { type: 'text', text: ' b ' },
      { type: 'sel', id: 'sel-1', name: 'bar.ts', rangeLabel: '#L10-12', path: sel.path },
      { type: 'text', text: ' c' },
    ]);
  });

  it('同一 marker 多处出现：逐处切分，尾部残留按文本返回', () => {
    const marker = `foo.ts(${FILE_PATH})`;
    const parts = splitChipMarkers(`x ${marker} y ${marker}z`, [FILE_PATH], [], t);
    expect(parts).toEqual([
      { type: 'text', text: 'x ' },
      { type: 'file', name: 'foo.ts', path: FILE_PATH },
      { type: 'text', text: ' y ' },
      { type: 'file', name: 'foo.ts', path: FILE_PATH },
      { type: 'text', text: 'z' },
    ]);
  });
});

describe('ATTACHMENT_IMAGE_RE', () => {
  it('只认 png/jpg/jpeg/gif/webp', () => {
    for (const ok of ['a.png', 'a.jpg', 'a.jpeg', 'a.gif', 'a.webp', 'A.PNG']) {
      expect(ATTACHMENT_IMAGE_RE.test(ok)).toBe(true);
    }
    for (const no of ['a.bmp', 'a.avif', 'a.heic', 'a.ts', 'a']) {
      expect(ATTACHMENT_IMAGE_RE.test(no)).toBe(false);
    }
  });
});

describe('escape / dataUrlToBlob', () => {
  it('escapeHtml / escapeAttr 覆盖 & < > " \'', () => {
    expect(escapeHtml(`a&b<c>d`)).toBe('a&amp;b&lt;c&gt;d');
    expect(escapeAttr(`a&b<c>"'`)).toBe('a&amp;b&lt;c&gt;&quot;&#39;');
  });

  it('dataUrlToBlob：还原 MIME 与字节（不依赖 fetch/CSP）', async () => {
    const bytes = new Uint8Array([137, 80, 78, 71, 0, 1]);
    const b64 = Buffer.from(bytes).toString('base64');
    const blob = dataUrlToBlob(`data:image/png;base64,${b64}`);
    expect(blob.type).toBe('image/png');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  });

  it('dataUrlToBlob：损坏输入抛错', () => {
    expect(() => dataUrlToBlob('not-a-data-url')).toThrow();
  });
});
