// @vitest-environment node
/**
 * 无边框窗口「标题条拖拽区 × Portal 浮层」守卫。
 *
 * 背景：主窗 titleBarStyle=hidden，标题条靠 `.drag` 声明 -webkit-app-region: drag。
 * Electron 的拖拽命中是布局矩形口径，不看叠在其上的 DOM —— 只要浮层的矩形落在
 * 拖拽条里，点击就被当成「拖窗口」吞掉（hover 高亮仍在，onClick 不触发），
 * 观感是「菜单最顶部那一项点不动」。
 *
 * 2026-09-18 实测复现：窗口下半部的侧栏组头 ⋯ 菜单向上展开、被 maxHeight 夹到
 * 窗口顶端后，最顶项「重命名工作区」点击毫无反应，第二项以下正常；最小 Electron
 * 复现同样呈现「拖拽条内浮层按钮点不动」，补 no-drag 后才可点，且标题条其余区域
 * 仍可拖（双击最大化照常）。
 *
 * 契约：body 直属浮层（所有 createPortal(…, document.body) 的菜单/对话框/浮层，
 * 即 #root 之外的兄弟节点）必须显式 no-drag，把自身范围从拖拽区矩形里挖掉。
 * 丢这条规则，任何展开到标题条位置的浮层都会重新变成「点不动」。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const CSS = readFileSync(resolve(__dirname, 'index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const INDEX_HTML = readFileSync(resolve(__dirname, '../../index.html'), 'utf8');

interface CssBlock {
  selectors: string[];
  body: string;
}

/** 取所有形如 `选择器 { ... }` 的块（注释已剥离）。 */
function blocks(css: string): CssBlock[] {
  const out: CssBlock[] = [];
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

const BLOCKS = blocks(CSS);

function declOf(selector: string, prop: string): string | null {
  for (const b of BLOCKS) {
    if (!b.selectors.includes(selector)) continue;
    const m = new RegExp(`${prop}\\s*:\\s*([^;]+)`, 'i').exec(b.body);
    if (m) return m[1]!.trim();
  }
  return null;
}

describe('无边框窗口标题条拖拽区与 Portal 浮层契约', () => {
  it('标题条 .drag 仍声明为拖拽区（不得为修浮层点击而整体移除）', () => {
    expect(declOf('.drag', '-webkit-app-region')).toBe('drag');
  });

  it('body 直属浮层（#root 之外）显式 no-drag，从拖拽区矩形里挖掉自身范围', () => {
    expect(declOf('body > :not(#root)', '-webkit-app-region')).toBe('no-drag');
  });

  it('应用根节点为 #root，保证浮层与根节点是 body 直属兄弟结构', () => {
    expect(INDEX_HTML).toMatch(/<div\s+id="root">/);
  });

  it('DotMenu 仍 portal 到 document.body（浮层豁免规则的适用前提）', () => {
    const dotMenu = readFileSync(resolve(__dirname, '../components/DotMenu.tsx'), 'utf8');
    expect(dotMenu).toContain('document.body');
  });
});
