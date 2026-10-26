/**
 * 契约 270 · `.truncate` 轴向解耦机制回归锚点（单行截断降部截断的物理根修复）。
 *
 * 背景：单行 `truncate` 的降部（g/j/p/q/y）截断不是「行高没调对」，而是
 * `overflow: hidden` 建立了贴底裁剪矩形。历史上一再靠「把 leading 调大」修症状，
 * 于是每新增一处紧凑行高就复发一次（ShellCard / FolderBrowserModal / RaceArtifactSheet …）。
 * 根治口径：双端样式入口在 `@tailwind utilities` 之后把 `.truncate` 覆写为
 * `overflow-x: clip; overflow-y: visible`（CSS Overflow 3 轴向解耦），
 * 横向照常出省略号、纵向不再裁剪 —— 一次覆盖全仓 600+ 处单行截断点。
 *
 * 可失败性（契约 203）：本文件用合成 CSS 反证提取器不是空转 ——
 * 覆写块缺失 / 位于 utilities 之前 / 仍为 `overflow-y: hidden` 三种形态都必须被拒。
 * 真实文件删掉该块时，第一组断言即红。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');

/** 双端样式入口：覆写块必须同时存在于桌面端与手机端。 */
const STYLE_ENTRIES = ['src/renderer/src/styles/index.css', 'mobile/src/styles/index.css'];

/**
 * 取「`@tailwind utilities` 之后的最后一个 `.truncate` 块」正文。
 * 为什么限定在 utilities 之后：同特异性下后者胜出；写在前面会被 Tailwind
 * 核心工具类反向覆盖，机制静默失效（这正是最危险的形态）。
 */
function decoupleBlockOf(css: string): { error?: string; block: string | null } {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const dirRe = /@tailwind\s+utilities\s*;/g;
  let utilitiesEnd = -1;
  for (let m = dirRe.exec(clean); m !== null; m = dirRe.exec(clean)) {
    utilitiesEnd = m.index + m[0].length;
  }
  if (utilitiesEnd < 0) return { error: '缺少 @tailwind utilities; 指令', block: null };
  const afterUtilities = clean.slice(utilitiesEnd);
  if (/@layer\s+[^{]+\{[\s\S]*?(?:^|[\r\n{\s])\.truncate\s*\{/.test(afterUtilities)) {
    return { error: '不得将 .truncate 覆写块放入 @layer 内', block: null };
  }
  const noLayers = afterUtilities.replace(/@layer\s+[^{]+\{[^}]*\}/g, '');
  const re = /(?:^|[\r\n}])\s*\.truncate\s*\{([^}]*)\}/g;
  let block: string | null = null;
  for (let m = re.exec(noLayers); m !== null; m = re.exec(noLayers)) {
    block = m[1] ?? '';
  }
  return { block };
}

/** 覆写块是否满足四条硬要求（缺一即视为机制失效）。 */
function decoupledProblems(extracted: { error?: string; block: string | null }): string[] {
  if (extracted.error) return [extracted.error];
  const { block } = extracted;
  if (block === null) return ['@tailwind utilities 之后缺少顶层 .truncate 覆写块'];
  const problems: string[] = [];
  if (!/overflow-x\s*:\s*clip\b/.test(block)) problems.push('缺 overflow-x: clip（横向省略号通路）');
  if (!/overflow-y\s*:\s*visible\b/.test(block)) problems.push('缺 overflow-y: visible（纵向放行降部）');
  if (!/min-width\s*:\s*0\b/.test(block)) problems.push('缺 min-width: 0（flex 子项可收缩）');
  if (/white-space\s*:\s*nowrap\b/.test(block)) {
    problems.push('不得重声明 white-space: nowrap（会因源序反压 whitespace-pre）');
  }
  return problems;
}

describe('契约 270：.truncate 轴向解耦（双端样式入口）', () => {
  for (const rel of STYLE_ENTRIES) {
    it(`${rel} 在 @tailwind utilities 之后声明 overflow-x: clip / overflow-y: visible / min-width: 0 且不反压 whitespace-pre`, () => {
      const css = readFileSync(resolve(ROOT, rel), 'utf8');
      expect(decoupledProblems(decoupleBlockOf(css)), `${rel} 的 .truncate 覆写块不满足轴向解耦要求`).toEqual([]);
    });
  }

  it('提取器可失败性自检：逐出口覆盖 8 种失效形态（契约 203/205）', () => {
    const good = '@tailwind utilities;\n/* 注释提及 @tailwind utilities 与 .truncate { overflow: hidden } */\n.truncate { min-width: 0; overflow-x: clip; overflow-y: visible; }\n';
    expect(decoupledProblems(decoupleBlockOf(good))).toEqual([]);

    // ① 完全缺失
    expect(decoupledProblems(decoupleBlockOf('@tailwind utilities;\n'))).not.toEqual([]);
    // ② 写在 utilities 之前 → 会被核心工具类反向覆盖
    expect(decoupledProblems(decoupleBlockOf('.truncate { min-width: 0; overflow-x: clip; overflow-y: visible; }\n@tailwind utilities;\n'))).not.toEqual([]);
    // ③ 注释伪造覆写块
    expect(decoupledProblems(decoupleBlockOf('@tailwind utilities;\n/* .truncate { min-width: 0; overflow-x: clip; overflow-y: visible; } */\n'))).not.toEqual([]);
    // ④ 放进 @layer utilities 内
    expect(decoupledProblems(decoupleBlockOf('@tailwind utilities;\n@layer utilities { .truncate { min-width: 0; overflow-x: clip; overflow-y: visible; } }\n'))).not.toEqual([]);
    // ⑤ 仅缺 overflow-x: clip
    expect(decoupledProblems(decoupleBlockOf('@tailwind utilities;\n.truncate { min-width: 0; overflow-y: visible; }\n'))).not.toEqual([]);
    // ⑥ 仅缺 overflow-y: visible
    expect(decoupledProblems(decoupleBlockOf('@tailwind utilities;\n.truncate { min-width: 0; overflow-x: clip; overflow-y: hidden; }\n'))).not.toEqual([]);
    // ⑦ 仅缺 min-width: 0
    expect(decoupledProblems(decoupleBlockOf('@tailwind utilities;\n.truncate { overflow-x: clip; overflow-y: visible; }\n'))).not.toEqual([]);
    // ⑧ 重声明 white-space: nowrap（反压 whitespace-pre）
    expect(decoupledProblems(decoupleBlockOf('@tailwind utilities;\n.truncate { min-width: 0; overflow-x: clip; overflow-y: visible; white-space: nowrap; }\n'))).not.toEqual([]);
  });
});
