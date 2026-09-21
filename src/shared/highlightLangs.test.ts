/**
 * highlightLangs 单测 —— 扩展名 → highlight.js 语言表（双端唯一真源）。
 *
 * 价值在于「两端同表」这件事本身：此前桌面与手机各持一份，一端补了扩展名而另一端
 * 没补，同一文件在两端会高亮成不同语言。这里钉住几个易踩的别名修正口径。
 */

import { describe, expect, it } from 'vitest';

import { LANG_BY_EXT } from './highlightLangs';

describe('LANG_BY_EXT — 别名修正口径', () => {
  it('JS/TS 家族归并到父语言（免费拿完整语法）', () => {
    expect(LANG_BY_EXT.ts).toBe('typescript');
    expect(LANG_BY_EXT.tsx).toBe('typescript');
    expect(LANG_BY_EXT.jsx).toBe('javascript');
    expect(LANG_BY_EXT.mjs).toBe('javascript');
    expect(LANG_BY_EXT.cjs).toBe('javascript');
  });

  it('标记语言家族归并到 xml；toml 落到 ini（highlight.js 无独立 toml）', () => {
    expect(LANG_BY_EXT.vue).toBe('xml');
    expect(LANG_BY_EXT.html).toBe('xml');
    expect(LANG_BY_EXT.svg).toBe('xml');
    expect(LANG_BY_EXT.toml).toBe('ini');
  });

  it('表内不出现裸扩展名映射（避免把 key 当成 language id）', () => {
    for (const [ext, lang] of Object.entries(LANG_BY_EXT)) {
      expect(lang).not.toBe(ext);
      expect(ext).toMatch(/^[a-z0-9]+$/);
    }
  });
});
