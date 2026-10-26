/**
 * @vitest-environment jsdom
 *
 * 弹层位移结束后闪烁回归：合成层保活不够，卡片自身的 transform 动画停止还会触发
 * Chromium 重建高分 tiling。修复为「全屏轨道负责位移 + 卡片只负责 opacity」。
 * 轨道静止与动画时都是 fixed 后代的视口包含块，因此可常驻 will-change: transform；
 * 卡片禁止再承担 transform 动画。jsdom 不执行合成，真机/CDP RasterTask 另行验证。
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

describe('弹层零终态重光栅结构', () => {
  it('位移由轨道承担，轨道结束后卡片与轨道保活类都保留', async () => {
    const card = await renderSheet(true, { dock: true });
    const track = card.parentElement!;
    expect(track.classList.contains('sheet-track')).toBe(true);
    expect(track.classList.contains('sheet-dock-in')).toBe(true);
    expect(card.classList.contains('sheet-dock-in')).toBe(false);

    await act(async () => {
      track.dispatchEvent(new Event('animationend', { bubbles: true }));
    });
    expect(track.classList.contains('sheet-dock-in')).toBe(false);
    expect(track.classList.contains('sheet-track')).toBe(true);
    expect(card.classList.contains('sheet-layer')).toBe(true);
  });

  it('子元素 animationend 冒泡不得误摘轨道进场类', async () => {
    const card = await renderSheet(true, { dock: true });
    const child = card.querySelector('div') as HTMLElement;
    await act(async () => {
      child.dispatchEvent(new Event('animationend', { bubbles: true }));
    });
    expect(card.parentElement!.classList.contains('sheet-dock-in')).toBe(true);
  });

  it('离场与重开都复用同一轨道，卡片从不承担位移动画', async () => {
    const card = await renderSheet(true, { dock: true });
    await act(async () => {
      root.render(
        <Sheet open={false} onClose={() => undefined} dock>
          <div>内容</div>
        </Sheet>,
      );
    });
    expect(card.parentElement!.classList.contains('sheet-dock-out')).toBe(true);
    expect(card.classList.contains('sheet-layer')).toBe(true);

    await act(async () => {
      root.render(
        <Sheet open onClose={() => undefined} dock>
          <div>内容</div>
        </Sheet>,
      );
    });
    expect(card.parentElement!.classList.contains('sheet-dock-in')).toBe(true);
  });

  const VARIANTS: Array<[string, Record<string, unknown>, string]> = [
    ['float', {}, 'sheet-card-in'],
    ['dock', { dock: true }, 'sheet-dock-in'],
    ['high', { high: true }, 'sheet-dock-in'],
    ['fullHeight', { fullHeight: true }, 'sheet-dock-in'],
  ];
  it.each(VARIANTS)('%s 变体由轨道承担进场位移', async (_name, props, enterCls) => {
    const card = await renderSheet(true, props);
    expect(card.parentElement!.classList.contains('sheet-track')).toBe(true);
    expect(card.parentElement!.classList.contains(enterCls)).toBe(true);
    expect(card.classList.contains(enterCls)).toBe(false);
  });

  it('.sheet-layer 用 will-change: opacity 保活（不得混入 transform 等包含块属性）', () => {
    expectLayerHold('.sheet-layer');
  });

  it('.pop-in 弹出菜单用 will-change: opacity 保活（同上）', () => {
    expectLayerHold('.pop-in');
  });

  it('轨道常驻 will-change: transform，dock 位移量来自卡片实测高度', () => {
    const rules = parseRules(CSS);
    const track = rules.find((r) => r.selectors.includes('.sheet-track') && declarationsOf(r.body).has('will-change'));
    expect(track).toBeTruthy();
    expect(declarationsOf(track!.body).get('will-change')).toBe('transform');
    expect(track!.atRules).toContain('@media (pointer: coarse)');
    const dock = rules.find((r) => r.selectors.includes('.sheet-track.sheet-dock-in'));
    expect(declarationsOf(dock!.body).get('animation-name')).toBe('sheet-track-dock-up');
    expect(CSS).toContain('transform: translateY(var(--sheet-travel, 100%));');
  });

  it('轨道是视口等大包含块，fixed 子层不随卡片改变定位', async () => {
    const card = await renderSheet(true, { dock: true });
    const track = card.parentElement as HTMLElement;
    expect(track.classList.contains('absolute')).toBe(true);
    expect(track.classList.contains('inset-0')).toBe(true);
    expect(track.style.getPropertyValue('--sheet-travel')).toBe(`${card.offsetHeight}px`);
    expect(track.style.padding).toBe('inherit');
  });
});
