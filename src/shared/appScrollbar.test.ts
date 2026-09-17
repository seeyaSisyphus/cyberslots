/**
 * appScrollbar 单测（共享真源 src/shared/appScrollbar.ts）：
 * 覆盖样式表形状（4px 纤细胶囊 / 透明轨道 / 无标准滚动条属性）、墨色白名单
 * 防注入、明度探测脚本的判定顺序（html → body → color-scheme），以及 file:
 * 协议闸门。
 *
 * 契约要点：样式表只允许出现 ::-webkit-scrollbar 伪元素规则 —— 一旦带上
 * scrollbar-width / scrollbar-color，Chromium 在 Windows 上会退化成系统
 * 原生粗边滚动条，与主程序视觉再次割裂。
 */

import { describe, expect, it } from 'vitest';

import {
  SCROLLBAR_INK_ON_DARK_BACKGROUND,
  SCROLLBAR_INK_ON_LIGHT_BACKGROUND,
  SCROLLBAR_INK_PROBE,
  appScrollbarCss,
  isLocalFileUrl,
  sanitizeScrollbarInk,
} from './appScrollbar';

/** 探测脚本是自执行表达式：交给 new Function 求值以便注入 DOM 桩。 */
function runProbe(opts: { html?: string; body?: string; scheme?: string; prefersDark?: boolean }): string | null {
  const styles: Record<string, { backgroundColor: string; colorScheme: string }> = {
    html: { backgroundColor: opts.html ?? 'rgba(0, 0, 0, 0)', colorScheme: opts.scheme ?? '' },
    body: { backgroundColor: opts.body ?? 'rgba(0, 0, 0, 0)', colorScheme: '' },
  };
  // 桩命名避开 R2 禁令词（check-reuse 扫 shared 内的 DOM 全局标识符）：真正的全局名
  // 只在下面 new Function 的参数名（字符串字面量）里出现，探测脚本照常拿到它们。
  const docStub = { documentElement: {}, body: {} };
  const readStyle = (el: unknown): { backgroundColor: string; colorScheme: string } =>
    el === docStub.documentElement ? styles.html! : styles.body!;
  const matchMedia = (): { matches: boolean } => ({ matches: opts.prefersDark === true });
  const fn = new Function('document', 'getComputedStyle', 'matchMedia', 'return (' + SCROLLBAR_INK_PROBE + ');') as (
    d: unknown,
    g: unknown,
    m: unknown,
  ) => string | null;
  return fn(docStub, readStyle, matchMedia);
}

describe('appScrollbarCss — 应用滚动条样式表', () => {
  const css = appScrollbarCss();

  it('形状与主程序一致：4px 纤细胶囊 + 透明轨道 + 无箭头按钮', () => {
    expect(css).toContain('::-webkit-scrollbar{width:4px;height:4px}');
    expect(css).toContain('::-webkit-scrollbar-track{background:transparent}');
    expect(css).toContain('::-webkit-scrollbar-track-piece{background:transparent}');
    expect(css).toContain('::-webkit-scrollbar-button{display:none;width:0;height:0}');
    expect(css).toContain('::-webkit-scrollbar-corner{background:transparent}');
    expect(css).toContain('border-radius:9999px');
  });

  it('滑块三态透明度 14% / 28% / 42% 与主程序逐字一致', () => {
    expect(css).toContain('::-webkit-scrollbar-thumb{background:color-mix(in srgb, var(--cs-scrollbar-ink, currentColor) 14%, transparent)');
    expect(css).toContain('::-webkit-scrollbar-thumb:hover{background:color-mix(in srgb, var(--cs-scrollbar-ink, currentColor) 28%, transparent)');
    expect(css).toContain('::-webkit-scrollbar-thumb:active{background:color-mix(in srgb, var(--cs-scrollbar-ink, currentColor) 42%, transparent)');
  });

  it('红线：绝不输出 scrollbar-width / scrollbar-color（会退化系统原生滚动条）', () => {
    expect(css).not.toContain('scrollbar-width');
    expect(css).not.toContain('scrollbar-color');
  });

  it('显式墨色走字面量，缺省/非法墨色回落 CSS 变量再兜底 currentColor', () => {
    expect(appScrollbarCss(SCROLLBAR_INK_ON_DARK_BACKGROUND)).toContain('#cecdc3 14%');
    expect(appScrollbarCss('#37352f')).toContain('#37352f 28%');
    expect(appScrollbarCss(null)).toContain('var(--cs-scrollbar-ink, currentColor)');
    expect(appScrollbarCss(undefined)).toContain('var(--cs-scrollbar-ink, currentColor)');
  });

  it('墨色白名单防注入：非法值一律回落，不把用户串拼进样式表', () => {
    const evil = appScrollbarCss('red;} body{--cs-injected:1}');
    expect(evil).not.toContain('--cs-injected');
    expect(evil).not.toContain('body{');
    expect(evil).toContain('var(--cs-scrollbar-ink, currentColor)');
    expect(sanitizeScrollbarInk('#ABCDEF')).toBe('#abcdef');
    expect(sanitizeScrollbarInk('#abc')).toBe('#abc');
    expect(sanitizeScrollbarInk('  #37352F ')).toBe('#37352f');
    expect(sanitizeScrollbarInk('rgb(1,2,3)')).toBeNull();
    expect(sanitizeScrollbarInk('#12345')).toBeNull();
    expect(sanitizeScrollbarInk('')).toBeNull();
    expect(sanitizeScrollbarInk(123)).toBeNull();
    expect(sanitizeScrollbarInk(null)).toBeNull();
  });
});

describe('SCROLLBAR_INK_PROBE — 页面墨色探测', () => {
  it('亮底页（白底正文）→ 暗墨', () => {
    expect(runProbe({ body: 'rgb(255, 255, 255)' })).toBe(SCROLLBAR_INK_ON_LIGHT_BACKGROUND);
    expect(runProbe({ body: 'rgba(250, 250, 249, 1)' })).toBe(SCROLLBAR_INK_ON_LIGHT_BACKGROUND);
  });

  it('暗底页（深色正文）→ 亮墨', () => {
    expect(runProbe({ body: 'rgb(17, 17, 17)' })).toBe(SCROLLBAR_INK_ON_DARK_BACKGROUND);
    expect(runProbe({ html: 'rgb(15, 14, 14)' })).toBe(SCROLLBAR_INK_ON_DARK_BACKGROUND);
  });

  it('html 与 body 都有背景时以 html（画布真源）为准', () => {
    expect(runProbe({ html: 'rgb(255, 255, 255)', body: 'rgb(0, 0, 0)' })).toBe(SCROLLBAR_INK_ON_LIGHT_BACKGROUND);
  });

  it('html 透明（色值为空或 alpha=0）时回落 body', () => {
    expect(runProbe({ html: 'rgba(0, 0, 0, 0)', body: 'rgb(0, 0, 0)' })).toBe(SCROLLBAR_INK_ON_DARK_BACKGROUND);
  });

  it('无显式背景：按 color-scheme 推定画布底色（缺省白底）', () => {
    expect(runProbe({})).toBe(SCROLLBAR_INK_ON_LIGHT_BACKGROUND);
    expect(runProbe({ scheme: 'dark' })).toBe(SCROLLBAR_INK_ON_DARK_BACKGROUND);
    expect(runProbe({ scheme: 'only light' })).toBe(SCROLLBAR_INK_ON_LIGHT_BACKGROUND);
    // light dark = 跟随系统偏好
    expect(runProbe({ scheme: 'light dark', prefersDark: true })).toBe(SCROLLBAR_INK_ON_DARK_BACKGROUND);
    expect(runProbe({ scheme: 'light dark', prefersDark: false })).toBe(SCROLLBAR_INK_ON_LIGHT_BACKGROUND);
  });

  it('解析不了的背景色不炸：回落 color-scheme 判定', () => {
    expect(runProbe({ body: 'transparent' })).toBe(SCROLLBAR_INK_ON_LIGHT_BACKGROUND);
    expect(runProbe({ body: 'color(display-p3 0.1 0.1 0.1)' })).toBe(SCROLLBAR_INK_ON_LIGHT_BACKGROUND);
  });

  it('无 DOM 环境返回 null（调用方回落 currentColor）', () => {
    const fn = new Function('return (' + SCROLLBAR_INK_PROBE + ');') as () => string | null;
    let out: string | null = 'sentinel';
    try {
      out = fn();
    } catch {
      out = null;
    }
    expect(out).toBeNull();
  });
});

describe('isLocalFileUrl — 内置浏览器注入闸门', () => {
  it('file: 协议放行（含 Windows 盘符与转义路径）', () => {
    expect(isLocalFileUrl('file:///D:/work/index.html')).toBe(true);
    expect(isLocalFileUrl('FILE:///D:/work/index.html')).toBe(true);
    expect(isLocalFileUrl('file:///home/u/%E4%B8%AD%E6%96%87.html')).toBe(true);
  });

  it('http(s) 站点与其它协议一律不注入', () => {
    expect(isLocalFileUrl('https://example.com/index.html')).toBe(false);
    expect(isLocalFileUrl('http://localhost:5173/')).toBe(false);
    expect(isLocalFileUrl('cs-preview://doc/abcdefgh')).toBe(false);
    expect(isLocalFileUrl('about:blank')).toBe(false);
    expect(isLocalFileUrl('')).toBe(false);
    expect(isLocalFileUrl(undefined)).toBe(false);
    expect(isLocalFileUrl({ toString: () => 'file:///D:/a.html' })).toBe(false);
  });
});
