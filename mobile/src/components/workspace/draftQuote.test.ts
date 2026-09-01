/**
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';

import { fileRefSnippet, MAX_SNIPPET_CHARS, selectionSnippet } from './draftQuote';

describe('fileRefSnippet', () => {
  it('正反斜杠路径都取末段文件名作 name，路径原样保留', () => {
    expect(fileRefSnippet('D:\\proj\\src\\main.ts')).toBe('main.ts(D:\\proj\\src\\main.ts)');
    expect(fileRefSnippet('/home/u/a/b.js')).toBe('b.js(/home/u/a/b.js)');
  });
});

describe('selectionSnippet', () => {
  it('带路径/行号/语言围栏，尾部空白被裁剪', () => {
    const s = selectionSnippet({ path: 'D:\\a\\b.ts', ext: 'ts', startLine: 3, endLine: 4, text: 'const a = 1;\nconst b = 2;\n\n' });
    expect(s).toBe(
      '<selection path="D:\\a\\b.ts" lines="3-4">\n```ts\nconst a = 1;\nconst b = 2;\n```\n</selection>',
    );
  });

  it('行号缺失省略 lines 属性；ext 缺省 text；\\r\\n 归一', () => {
    const s = selectionSnippet({ path: '/x/y.md', text: 'a\r\nb' });
    expect(s).toBe('<selection path="/x/y.md">\n```text\na\nb\n```\n</selection>');
  });

  it('超上限截到最后一个完整行并附 read 提示', () => {
    const line = 'a'.repeat(10);
    const text = Array.from({ length: 300 }, () => line).join('\n');
    expect(text.length).toBeGreaterThan(MAX_SNIPPET_CHARS);
    const s = selectionSnippet({ path: 'p', ext: 'ts', startLine: 1, endLine: 300, text });
    const code = /```ts\n([\s\S]*?)\n```/.exec(s)?.[1] ?? '';
    // 2000 字符截位内最后一个换行 = 181 行 × 11 字符处
    expect(code.split('\n')).toHaveLength(181);
    expect(s).toContain('已截断：仅显示前 181 / 300 行');
    expect(s).toContain('read 工具');
  });
});
