/**
 * @vitest-environment jsdom
 *
 * 弹层进场终态「合成层保活」回归（2026-10-21 用户报障：弹出动画结束、弹窗上浮到顶时闪一下）。
 *
 * 根因：进场动画（transform/opacity）结束的一瞬间 Chromium 会销毁元素合成层
 * （Layer De-promotion），把整块弹层交回 raster worker / GPU 重新光栅化。退阶由
 * 「动画结束」触发；Sheet 的进场类还会在 animationend 后被 React 摘掉（为拖拽
 * 让位），只是同一时刻的伴随动作。82vh/100dvh 的卡片（dpr3 约 240–300 万像素、
 * 约 10–12MB）与弹出菜单会在这一拍掉帧甚至闪一帧空白。
 *
 * 修复（只加合成提示，不改任何动画/手势逻辑）：
 * - `Sheet` 卡片根节点常驻 `sheet-layer`，整个打开期不摘（FolderBrowser 同源手动抽屉同挂）；
 * - 弹出菜单 `.pop-in` 自带保活；
 * - 二者在 `@media (pointer: coarse)` 下声明 `will-change: opacity`（触屏生效；
 *   不叠 dpr 门槛，避免漏修低 dpr 弱机；桌面鼠标（fine）仍保持 ui.md「will-change
 *   只给离场类」的文字清晰度口径）。
 * 为什么是 opacity 而不是 transform：`will-change: transform` 会让元素成为 fixed
 * 后代的包含块（弹层里内嵌的 fixed 对话框会从视口坐标错位到卡片内），opacity 只建
 * 合成层/层叠上下文、不改包含块；二者都不改 transform 计算值，拖拽内联
 * `translateY(dragY)` 与 `active:scale` 反馈均不受影响。
 *
 * 说明：jsdom 不执行合成，本文件守的是「类名生命周期 + CSS 声明面」；图层是否真的
 * 不退阶由 Chrome CDP `LayerTree` 探针/真机验证（见交付说明），不能只凭本文件自证。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Sheet } from './Sheet';

// 同 Sheet.drag.test.tsx：jsdom 没有 AnimationEvent 构造器，React 会把 animationend
// 注册成 webkit 前缀名；补上构造器让事件按标准名派发（hoisted：早于 react-dom 求值）。
vi.hoisted(() => {
  if (typeof window !== 'undefined' && !('AnimationEvent' in window)) {
    Object.defineProperty(window, 'AnimationEvent', { configurable: true, value: Event });
  }
});

const CSS = readFileSync(resolve(__dirname, '../styles/index.css'), 'utf8');

/** 剥注释（避免注释里的 `{` / `;` 干扰规则解析）。 */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

interface CssRule {
  selectors: string[];
  body: string;
  /** 外层 at-rule 头（如 `@media (pointer: coarse)`），由外到内。 */
  atRules: string[];
}

/**
 * 解析 `选择器 { 声明 }` 块，并记录外层 at-rule 上下文。
 * 不用正则直接扫：正则会把 `@media` 内的规则当无条件规则，导致「把保活规则塞进
 * `@media print` / `(pointer: fine)` 也照样绿」的假绿（2026-10-21 对抗审核实测）。
 */
function parseRules(cssRaw: string): CssRule[] {
  const css = stripComments(cssRaw);
  const out: CssRule[] = [];
  const stack: string[] = [];
  let i = 0;
  let segStart = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '{') {
      const header = css.slice(segStart, i).trim();
      if (header.startsWith('@')) {
        stack.push(header);
        i += 1;
        segStart = i;
        continue;
      }
      const close = css.indexOf('}', i);
      if (close < 0) break;
      out.push({
        selectors: header
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        body: css.slice(i + 1, close),
        atRules: [...stack],
      });
      i = close + 1;
      segStart = i;
      continue;
    }
    if (ch === '}') {
      stack.pop();
      i += 1;
      segStart = i;
      continue;
    }
    if (ch === ';' && stack.length === 0) {
      i += 1;
      segStart = i;
      continue;
    }
    i += 1;
  }
  return out;
}

/** 解析规则体内的声明（同属性后写覆盖前写）。 */
function declarationsOf(body: string): Map<string, string> {
  const decls = new Map<string, string>();
  for (const raw of body.split(';')) {
    const idx = raw.indexOf(':');
    if (idx < 0) continue;
    const prop = raw.slice(0, idx).trim().toLowerCase();
    const value = raw
      .slice(idx + 1)
      .replace(/!important\s*$/i, '')
      .trim();
    if (prop) decls.set(prop, value);
  }
  return decls;
}

/**
 * 保活类的声明面守卫：
 * - 命中该选择器的规则里，`will-change` 只允许出现一次且**恰好**是 opacity
 *   （`opacity, transform` 这种混合值要红）；
 * - 该 `will-change` 必须**恰好**位于 `@media (pointer: coarse)` 内（不接受逗号 OR、
 *   额外条件或 dpr 门槛：前者会把桌面高 dpr 纳入，后者会漏修低 dpr 触屏弱机）；
 * - 规则内不得出现任何会建立包含块/裁剪的声明（transform / translate / filter /
 *   contain 等）—— 它们会把卡片变成 fixed 后代的包含块，正是本修法要避开的坑。
 */
function expectLayerHold(selector: string): void {
  const rules = parseRules(CSS).filter((r) => r.selectors.includes(selector));
  expect(rules.length).toBeGreaterThan(0);
  const holders = rules.filter((r) => declarationsOf(r.body).has('will-change'));
  expect(holders).toHaveLength(1);
  const holder = holders[0]!;
  expect(declarationsOf(holder.body).get('will-change')).toBe('opacity');
  const media = holder.atRules.find((a) => a.startsWith('@media'));
  expect(media).toBeDefined();
  // 精确串：防 `(pointer: coarse), (min-resolution: 2dppx)` 这类逗号 OR（会命中桌面
  // 高 dpr）与 `and (orientation: landscape)` 这类额外条件混进来。
  expect(media!.replace(/\s+/g, ' ').trim().toLowerCase()).toBe('@media (pointer: coarse)');
  for (const rule of rules) {
    const decls = declarationsOf(rule.body);
    for (const forbidden of [
      'transform',
      'translate',
      'rotate',
      'scale',
      'filter',
      'backdrop-filter',
      'perspective',
      'contain',
    ]) {
      expect(decls.has(forbidden)).toBe(false);
    }
  }
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

async function renderSheet(open: boolean, props: Record<string, unknown> = { dock: true }): Promise<HTMLElement> {
  await act(async () => {
    root.render(
      <Sheet open={open} onClose={() => undefined} {...props}>
        <div>内容</div>
      </Sheet>,
    );
  });
  const card = host.querySelector('.sheet-layer') as HTMLElement | null;
  expect(card).toBeTruthy();
  return card!;
}

describe('弹层进场终态合成层保活', () => {
  it('Sheet 卡片常驻 sheet-layer，且 animationend 摘掉进场类后仍保留（图层不退阶）', async () => {
    const card = await renderSheet(true, { dock: true });
    expect(card.classList.contains('sheet-dock-in')).toBe(true);

    // 进场动画结束：进场类被摘掉（拖拽让位），但保活类必须还在。
    await act(async () => {
      card.dispatchEvent(new Event('animationend', { bubbles: true }));
    });
    expect(card.classList.contains('sheet-dock-in')).toBe(false);
    expect(card.classList.contains('sheet-layer')).toBe(true);
  });

  it('子元素 animationend 冒泡不得误摘进场类（target 守卫）', async () => {
    const card = await renderSheet(true, { dock: true });
    const child = card.querySelector('div') as HTMLElement;
    await act(async () => {
      child.dispatchEvent(new Event('animationend', { bubbles: true }));
    });
    expect(card.classList.contains('sheet-dock-in')).toBe(true);
    expect(card.classList.contains('sheet-layer')).toBe(true);
  });

  it('离场与重开后 sheet-layer 仍在（mounted 重挂载路径）', async () => {
    const card = await renderSheet(true, { dock: true });
    await act(async () => {
      root.render(
        <Sheet open={false} onClose={() => undefined} dock>
          <div>内容</div>
        </Sheet>,
      );
    });
    expect(card.classList.contains('sheet-dock-out')).toBe(true);
    expect(card.classList.contains('sheet-layer')).toBe(true);

    await act(async () => {
      root.render(
        <Sheet open onClose={() => undefined} dock>
          <div>内容</div>
        </Sheet>,
      );
    });
    expect(card.classList.contains('sheet-dock-in')).toBe(true);
    expect(card.classList.contains('sheet-layer')).toBe(true);
  });

  const VARIANTS: Array<[string, Record<string, unknown>, string]> = [
    ['float', {}, 'sheet-card-in'],
    ['dock', { dock: true }, 'sheet-dock-in'],
    ['high', { high: true }, 'sheet-dock-in'],
    ['fullHeight', { fullHeight: true }, 'sheet-dock-in'],
  ];
  it.each(VARIANTS)('%s 变体的卡片都常驻 sheet-layer', async (_name, props, enterCls) => {
    const card = await renderSheet(true, props);
    expect(card.classList.contains('sheet-layer')).toBe(true);
    expect(card.classList.contains(enterCls)).toBe(true);
  });

  it('.sheet-layer 用 will-change: opacity 保活（不得混入 transform 等包含块属性）', () => {
    expectLayerHold('.sheet-layer');
  });

  it('.pop-in 弹出菜单用 will-change: opacity 保活（同上）', () => {
    expectLayerHold('.pop-in');
  });
});
