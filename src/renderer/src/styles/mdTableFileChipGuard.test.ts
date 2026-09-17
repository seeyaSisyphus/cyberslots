// @vitest-environment node
/**
 * Markdown 表格内「文件胶囊」宽度守卫（桌面 + 手机）
 *
 * 背景：`.file-chip`（AI 正文行内文件引用胶囊）内层是 nowrap 的 truncate 单行，
 * 整段路径会被 auto-layout 表格算进该列的 min-content。70+ 字符的文档路径 ⇒
 * 单列 ~590px：窄屏（手机内容宽 ~358px）邻列被压到 1~2 字/行、行高数千 px，
 * 观感就是「一颗孤零零的胶囊 + 大段空白」（2026-09-17 手机端截图实证：正文表格
 * 只剩第一列可见，正文列整列落在屏外，滚动位置两侧全是纯空白）。
 *
 * 桌面用 18rem 封顶（按 768px 消息列定标），手机改用 20ch 封顶（窄屏口径：
 * 胶囊自身省略收起，正文列才拿得到可用宽度）。任一端丢掉这条规则，该端表格
 * 立刻重新爆表（列宽被胶囊绑架），故在此静态守卫两端都必须有封顶声明。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const DESKTOP_CSS = readFileSync(resolve(__dirname, 'index.css'), 'utf8');
const MOBILE_CSS = readFileSync(resolve(__dirname, '../../../../mobile/src/styles/index.css'), 'utf8');

/** 取所有形如 `选择器 { ... }` 的块（先剥注释，避免选择器串吃到块注释）。 */
function blocks(cssRaw: string): Array<{ selectors: string[]; body: string }> {
  const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: Array<{ selectors: string[]; body: string }> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css)) !== null) {
    const selectors = (m[1] ?? '')
      .replace(/@[^{};]*;/g, ' ')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    out.push({ selectors, body: m[2] ?? '' });
  }
  return out;
}

/** 表格内文件胶囊封顶值（选择器语法级精确匹配，防误命中 `.file-chip` 基样式）。 */
function tableChipMaxWidth(css: string): string | null {
  for (const b of blocks(css)) {
    if (!b.selectors.includes('.md-body table .file-chip')) continue;
    const hit = /max-width\s*:\s*([^;]+);/.exec(b.body);
    if (hit) return hit[1]!.trim();
  }
  return null;
}

describe('Markdown 表格内文件胶囊宽度守卫', () => {
  it('桌面：`.md-body table .file-chip` 有 px/rem 封顶（防长路径绑架列宽）', () => {
    expect(tableChipMaxWidth(DESKTOP_CSS)).toBe('18rem');
  });

  it('手机：`.md-body table .file-chip` 有字符级封顶（窄屏口径，胶囊可省略收起）', () => {
    const cap = tableChipMaxWidth(MOBILE_CSS);
    expect(cap).toBeTruthy();
    // 字符级封顶：窄屏上胶囊不会重新占掉大半屏宽（18rem 在 358px 内容宽下仍占八成）。
    expect(cap!.endsWith('ch')).toBe(true);
  });
});
