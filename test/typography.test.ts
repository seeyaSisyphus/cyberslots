// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import tailwindConfig from '../tailwind.config.js';
import mobileTailwindConfig from '../mobile/tailwind.config';
import { SCROLLBAR_INK_ON_DARK_BACKGROUND, SCROLLBAR_INK_PROBE } from '../src/shared/appScrollbar';

function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const clean = hex.trim().replace(/^#/, '');
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function cieLightness(hex: string): number {
  const y = relativeLuminance(hex);
  return y <= 0.008856 ? 903.3 * y : 116 * Math.cbrt(y) - 16;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '');
}

function extractBlockVars(src: string, selectorRe: RegExp): Record<string, string> {
  const clean = stripComments(src);
  const blockMatch = clean.match(selectorRe);
  expect(blockMatch).not.toBeNull();
  const vars: Record<string, string> = {};
  for (const m of blockMatch![1]!.matchAll(/--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    vars[m[1]!] = m[2]!.toLowerCase();
  }
  return vars;
}

function extractDarkVars(css: string): Record<string, string> {
  return extractBlockVars(css, /\[data-mode='dark'\]\s*\{([^}]+)\}/);
}

function extractTsDarkProps(src: string): Record<string, string> {
  const clean = stripComments(src).replace(/(^|\s)\/\/[^\n]*/g, '$1');
  const darkMatch = clean.match(/\bdark\s*:\s*\{([^}]+)\}/);
  expect(darkMatch).not.toBeNull();
  const props: Record<string, string> = {};
  for (const m of darkMatch![1]!.matchAll(/([a-zA-Z0-9_]+)\s*:\s*'(#[0-9a-fA-F]{6})'/g)) {
    props[m[1]!] = m[2]!.toLowerCase();
  }
  return props;
}

function extractFontFamilyFirst(src: string, selectorRe: RegExp): string {
  const clean = stripComments(src);
  const blockMatch = clean.match(selectorRe);
  expect(blockMatch).not.toBeNull();
  const fontMatch = blockMatch![1]!.match(/font-family\s*:\s*([^;]+);/i);
  expect(fontMatch).not.toBeNull();
  return fontMatch![1]!.split(',')[0]!.trim().replace(/^['"]|['"]$/g, '');
}

describe('字体系统与排版抗锯齿规范', () => {
  it('tailwind.config.js 优先匹配系统带 hinting 的 Noto Sans CJK SC，并紧接内置 Noto Sans SC 与系统级回退栈', () => {
    const sans = tailwindConfig.theme?.extend?.fontFamily?.sans;
    expect(sans).toBeDefined();
    expect(Array.isArray(sans)).toBe(true);
    // Linux 1x 低分屏下系统字体走 Fontconfig hintslight 纵向像素网格对齐，消除 WebFont 横画双行发虚；
    // 未安装系统 Noto Sans CJK SC 的环境无缝落入第 2 位本地打包的 Noto Sans SC WOFF2 分片。
    expect(sans[0]).toBe('"Noto Sans CJK SC"');
    expect(sans[1]).toBe('"Noto Sans SC"');

    // 跨平台系统级 UI 回退栈
    expect(sans).toContain('-apple-system');
    expect(sans).toContain('BlinkMacSystemFont');
    expect(sans).toContain('"Segoe UI"');
    expect(sans).toContain('"PingFang SC"');
    expect(sans).toContain('"Microsoft YaHei UI"');
    expect(sans).toContain('sans-serif');
  });

  it('移动端与桌面附属面字体栈统一前置 Noto Sans CJK SC', () => {
    const mobileSans = (
      mobileTailwindConfig as { theme?: { extend?: { fontFamily?: { sans?: readonly string[] } } } }
    ).theme?.extend?.fontFamily?.sans;
    expect(Array.isArray(mobileSans)).toBe(true);
    expect(mobileSans?.[0]).toBe('"Noto Sans CJK SC"');

    const mobileCss = readFileSync(resolve(__dirname, '../mobile/src/styles/index.css'), 'utf8');
    expect(extractFontFamilyFirst(mobileCss, /(?:^|\})\s*body\s*\{([^}]+)\}/)).toBe('Noto Sans CJK SC');

    const popupHtml = readFileSync(resolve(__dirname, '../src/renderer/popup.html'), 'utf8');
    expect(extractFontFamilyFirst(popupHtml, /html,\s*body\s*\{([^}]+)\}/)).toBe('Noto Sans CJK SC');

    const notifyHtml = readFileSync(resolve(__dirname, '../resources/notify-popup/notify-popup.html'), 'utf8');
    expect(extractFontFamilyFirst(notifyHtml, /html,\s*body\s*\{([^}]+)\}/)).toBe('Noto Sans CJK SC');

    const annotationSrc = readFileSync(resolve(__dirname, '../src/main/webbrowser/annotationLayer.ts'), 'utf8');
    expect(annotationSrc).toMatch(/const\s+UI_FONT\s*=\s*['"]"Noto Sans CJK SC"/);
    const cssArrayMatch = annotationSrc.match(/const\s+CSS\s*=\s*\[([\s\S]*?)\]\.join/);
    expect(cssArrayMatch).not.toBeNull();
    expect(cssArrayMatch![1]!).not.toContain('system-ui');
  });

  it('index.css 引入 @fontsource/noto-sans-sc 多字重分块样式（400 / 500 / 700）', () => {
    const cssPath = resolve(__dirname, '../src/renderer/src/styles/index.css');
    const css = readFileSync(cssPath, 'utf8');

    expect(css).toContain("@import '@fontsource/noto-sans-sc/400.css';");
    expect(css).toContain("@import '@fontsource/noto-sans-sc/500.css';");
    expect(css).toContain("@import '@fontsource/noto-sans-sc/700.css';");
  });

  it('index.css body 规则使用灰阶抗锯齿 antialiased 消除 ClearType 暗底锯齿', () => {
    const cssPath = resolve(__dirname, '../src/renderer/src/styles/index.css');
    const css = readFileSync(cssPath, 'utf8');

    // 匹配 body { ... } 规则
    const bodyMatch = css.match(/body\s*\{([^}]+)\}/);
    expect(bodyMatch).not.toBeNull();
    const bodyContent = bodyMatch![1]!;

    expect(bodyContent).toContain('antialiased');
    expect(bodyContent).not.toContain('subpixel-antialiased');
  });

  it('深色模式双端墨色采用护眼降亮 + 标题/粗体微提亮分层，具备清晰三级明度阶梯且附属深色面同源', () => {
    const desktopCss = readFileSync(resolve(__dirname, '../src/renderer/src/styles/index.css'), 'utf8');
    const mobileCss = readFileSync(resolve(__dirname, '../mobile/src/styles/index.css'), 'utf8');

    const desktopDark = extractDarkVars(desktopCss);
    const mobileDark = extractDarkVars(mobileCss);

    // 双端深色三阶文字 token 逐字一致
    expect(mobileDark['ink']).toBe(desktopDark['ink']);
    expect(mobileDark['ink-soft']).toBe(desktopDark['ink-soft']);
    expect(mobileDark['ink-faint']).toBe(desktopDark['ink-faint']);

    for (const [css, dark] of [
      [desktopCss, desktopDark],
      [mobileCss, mobileDark],
    ] as const) {
      const inkCr = contrastRatio(dark['ink']!, dark['bg']!);
      // 正文主字 --ink 收敛在 VS Code Dark Modern 同级护眼区间（10.5~12.0:1，现 #cecdc3 ≈11.0:1），杜绝 #eceae3 14.6:1 近白扎眼
      expect(inkCr).toBeGreaterThanOrEqual(10.5);
      expect(inkCr).toBeLessThanOrEqual(12.0);

      // 三级视觉阶梯在 CIELAB L* 上保持清晰等距（ΔL*≥10 且两段差 ≤2，根治旧 #cecdc3 / #bcb8af ΔL* 仅 7.4 的粘连）
      const lInk = cieLightness(dark['ink']!);
      const lSoft = cieLightness(dark['ink-soft']!);
      const lFaint = cieLightness(dark['ink-faint']!);
      const deltaInkSoft = lInk - lSoft;
      const deltaSoftFaint = lSoft - lFaint;
      expect(deltaInkSoft).toBeGreaterThanOrEqual(10);
      expect(deltaSoftFaint).toBeGreaterThanOrEqual(10);
      expect(Math.abs(deltaInkSoft - deltaSoftFaint)).toBeLessThanOrEqual(2);

      // 占位符 ink-faint 在输入框守在 5.0~6.0:1（远超 WCAG AA ≥4.5:1），且在最亮深色底 --bg-active 上 ≥4.0:1
      const faintInputCr = contrastRatio(dark['ink-faint']!, dark['bg-input']!);
      expect(faintInputCr).toBeGreaterThanOrEqual(5.0);
      expect(faintInputCr).toBeLessThanOrEqual(6.0);
      expect(contrastRatio(dark['ink-faint']!, dark['bg-active']!)).toBeGreaterThanOrEqual(4.0);

      // 方案 B：深色模式 Markdown 标题（h1~h4）与重点加粗（strong）微提亮至 #e4e2da（对比度 ≈13.5:1，较正文提亮 ΔL*≥6），链接内 strong 继承强调色
      const cleanCss = stripComments(css);
      const mdStrongMatch = cleanCss.match(
        /\[data-mode='dark'\]\s*\.md-body\s+h1[\s\S]*?\[data-mode='dark'\]\s*\.md-body\s+strong\s*\{([^}]+)\}/,
      );
      expect(mdStrongMatch).not.toBeNull();
      const strongColorMatch = mdStrongMatch![1]!.match(/color\s*:\s*(#[0-9a-fA-F]{6})\s*;/);
      expect(strongColorMatch).not.toBeNull();
      const strongHex = strongColorMatch![1]!.toLowerCase();
      expect(strongHex).toBe('#e4e2da');
      expect(contrastRatio(strongHex, dark['bg']!)).toBeGreaterThanOrEqual(13.0);
      expect(contrastRatio(strongHex, dark['bg']!)).toBeLessThanOrEqual(14.0);
      expect(cieLightness(strongHex) - lInk).toBeGreaterThanOrEqual(6);
      expect(cleanCss).toMatch(/\[data-mode='dark'\]\s*\.md-body\s+a\s+strong\s*\{\s*color\s*:\s*inherit\s*;\s*\}/);
    }

    // 附属深色面严格按各自 dark 分支块校验与桌面深色墨色同源
    const windowThemeSrc = readFileSync(resolve(__dirname, '../src/main/windowTheme.ts'), 'utf8');
    const windowThemeDark = extractTsDarkProps(windowThemeSrc);
    expect(windowThemeDark['symbol']).toBe(desktopDark['ink']);

    const annotationSrc = readFileSync(resolve(__dirname, '../src/main/webbrowser/annotationLayer.ts'), 'utf8');
    const annotationDark = extractTsDarkProps(annotationSrc);
    expect(annotationDark['ink']).toBe(desktopDark['ink']);
    expect(annotationDark['soft']).toBe(desktopDark['ink-soft']);
    expect(annotationDark['faint']).toBe(desktopDark['ink-faint']);
    // 占位符规范：批注层 textarea 占位符必须引用 --cs-faint，严禁使用 --cs-soft
    expect(annotationSrc).toContain('textarea::placeholder{color:var(--cs-faint)}');
    expect(annotationSrc).not.toContain('textarea::placeholder{color:var(--cs-soft)}');

    const notifyHtml = readFileSync(resolve(__dirname, '../resources/notify-popup/notify-popup.html'), 'utf8');
    const notifyDark = extractDarkVars(notifyHtml);
    expect(notifyDark['ink']).toBe(desktopDark['ink']);
    expect(notifyDark['ink-soft']).toBe(desktopDark['ink-soft']);
    expect(notifyDark['ink-faint']).toBe(desktopDark['ink-faint']);

    const popupHtml = readFileSync(resolve(__dirname, '../src/renderer/popup.html'), 'utf8');
    const popupDark = extractBlockVars(popupHtml, /html\[data-theme="dark"\]\s*\{([^}]+)\}/);
    expect(popupDark['bar-fg']).toBe(desktopDark['ink']);
    expect(popupDark['input-fg']).toBe(desktopDark['ink']);
    const popupPhCr = contrastRatio(popupDark['input-placeholder']!, popupDark['input-bg']!);
    expect(popupPhCr).toBeGreaterThanOrEqual(5.0);
    expect(popupPhCr).toBeLessThanOrEqual(6.0);

    // 滚动条共享真源暗底墨色同源
    expect(SCROLLBAR_INK_ON_DARK_BACKGROUND.toLowerCase()).toBe(desktopDark['ink']);
    expect(SCROLLBAR_INK_PROBE.toLowerCase()).toContain(desktopDark['ink']!);
    expect(SCROLLBAR_INK_PROBE.toLowerCase()).not.toContain('#eceae3');
  });
});
