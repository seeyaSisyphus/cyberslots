// @vitest-environment node
/**
 * 主题语义色 token 完备性守卫（桌面 + 手机）
 *
 * 背景：Tailwind 的 text-warn / bg-warn/10 / border-warn 等类编译为 var(--warn)
 * （透明档为 color-mix(in srgb, var(--warn) N%, transparent)）。CSS 变量缺失时整条
 * 声明按「保证无效值」处理并静默失效 —— 前景退化成继承墨色、背景退化成透明、
 * 色条不绘制：页面不报错、不告警，只是「警示色不见了」。2026-09 浅色肤曾漏掉
 * --warn，导致审批、敏感数据、合流冲突、上下文水位、cron 告警等警示类 UI 在
 * 浅色模式下事实上全部无色。
 *
 * 本守卫静态解析每个皮肤实际生效的变量集合，要求语义色一应俱全；新增皮肤或
 * 重整 token 时漏定义即红。
 *
 * 2026-09 同批：--warn 浅色缺失、--info 两模式缺失，均已补齐并纳入本守卫。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/** Tailwind theme.extend.colors 里的语义色（bg / ink / line 等结构色不在本守卫内）。 */
const SEMANTIC_TOKENS = ['--accent', '--accent-soft', '--ok', '--warn', '--err', '--info'] as const;

type Block = { selectors: string[]; body: string };

/** 取 CSS 里所有 `选择器 { ... }` 块（主题块无嵌套，正则足够）。
 *  先剥注释，否则选择器串会把前置块注释一并吃进来；选择器串可能被前置的 @import / @tailwind 语句污染，故先剔除 at 规则语句再按逗号拆。 */
function blocks(cssRaw: string): Block[] {
  const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: Block[] = [];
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

function declared(body: string): string[] {
  return [...body.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]!);
}

/** 某皮肤实际生效的变量集 = 依次叠加的各层（:root 兜底 + 皮肤覆盖）。 */
function effectiveVars(css: string, layers: string[]): Set<string> {
  const all = blocks(css);
  const vars = new Set<string>();
  for (const layer of layers) {
    for (const b of all) {
      if (b.selectors.includes(layer)) for (const v of declared(b.body)) vars.add(v);
    }
  }
  return vars;
}

const DESKTOP_CSS = readFileSync(resolve(__dirname, 'index.css'), 'utf8');
const MOBILE_CSS = readFileSync(resolve(__dirname, '../../../../mobile/src/styles/index.css'), 'utf8');

describe('主题语义色 token 完备性', () => {
  const skins: Array<[string, string, string[]]> = [
    ['桌面 · 浅色米色肤', DESKTOP_CSS, [':root']],
    ['桌面 · 纯白肤', DESKTOP_CSS, [':root', "[data-mode='white']"]],
    ['桌面 · 暗色肤', DESKTOP_CSS, [':root', "[data-mode='dark']"]],
    ['手机 · 浅色肤', MOBILE_CSS, [':root']],
    ['手机 · 暗色肤', MOBILE_CSS, [':root', "[data-mode='dark']"]],
  ];

  it.each(skins)('%s 定义了全部语义色', (_name, css, layers) => {
    const missing = SEMANTIC_TOKENS.filter((t) => !effectiveVars(css, layers).has(t));
    expect(missing).toEqual([]);
  });

  it('桌面 · 浅色米色肤确实定义了 --warn（历史漏定义回归点）', () => {
    expect(effectiveVars(DESKTOP_CSS, [':root']).has('--warn')).toBe(true);
  });

  const parseHex = (hex: string): [number, number, number] => {
    const h = hex.replace('#', '').trim();
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  };
  const relLum = ([r, g, b]: [number, number, number]): number => {
    const sRGB = [r, g, b].map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * sRGB[0]! + 0.7152 * sRGB[1]! + 0.0722 * sRGB[2]!;
  };
  const contrastRatio = (hex1: string, hex2: string): number => {
    const l1 = relLum(parseHex(hex1));
    const l2 = relLum(parseHex(hex2));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const extractVar = (layer: string, varName: string): string => {
    const all = blocks(DESKTOP_CSS);
    for (const b of all) {
      if (b.selectors.includes(layer)) {
        const m = new RegExp(`${varName}\\s*:\\s*([^;]+);`).exec(b.body);
        if (m) return m[1]!.trim();
      }
    }
    throw new Error(`missing ${varName} in ${layer}`);
  };

  it('桌面浅色（米色与白色）下 --bg-active 与 --bg-canvas 具有显著可视对比度（≥1.2:1，杜绝高亮不可辨）', () => {
    // 米色浅色
    const rootCanvas = extractVar(':root', '--bg-canvas');
    const rootActive = extractVar(':root', '--bg-active');
    expect(contrastRatio(rootCanvas, rootActive)).toBeGreaterThanOrEqual(1.2);

    // 纯白肤
    const whiteCanvas = extractVar("[data-mode='white']", '--bg-canvas');
    const whiteActive = extractVar("[data-mode='white']", '--bg-active');
    expect(contrastRatio(whiteCanvas, whiteActive)).toBeGreaterThanOrEqual(1.2);
  });

  it('桌面三肤分段胶囊（.seg-track / .seg-pill）均定义材质 token 且滑块与轨道对比度 ≥1.15:1 并带 1px 微描边环', () => {
    const layers = [':root', "[data-mode='white']", "[data-mode='dark']"] as const;
    for (const layer of layers) {
      const trackBg = extractVar(layer, '--seg-track-bg');
      const pillBg = extractVar(layer, '--seg-pill-bg');
      const pillShadow = extractVar(layer, '--seg-pill-shadow');
      expect(contrastRatio(pillBg, trackBg), `${layer} 滑块与轨道对比度不足`).toBeGreaterThanOrEqual(1.15);
      expect(pillShadow, `${layer} 滑块必须带 0 0 0 1px 微描边环`).toContain('0 0 0 1px');
    }

    // 米色浅色禁止混入纯冷白 #ffffff（保持暖米色明度阶梯）
    expect(extractVar(':root', '--seg-pill-bg').toLowerCase()).not.toBe('#ffffff');
    // 白色模式轨道必须深于 --bg-panel，确保嵌于面板卡片内时凹槽依然可辨
    expect(extractVar("[data-mode='white']", '--seg-track-bg').toLowerCase()).not.toBe(
      extractVar("[data-mode='white']", '--bg-panel').toLowerCase(),
    );

    // 校验 .seg-track / .seg-pill 必须位于 @tailwind utilities 之后且不在 @layer 内（防源序被 bg-bg-panel / shadow-sm 覆写）
    const cleanCss = DESKTOP_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
    const utilMatch = [...cleanCss.matchAll(/@tailwind\s+utilities\s*;/g)].at(-1);
    expect(utilMatch, '缺少 @tailwind utilities;').toBeTruthy();
    const afterUtilities = cleanCss.slice(utilMatch!.index! + utilMatch![0].length);
    const noLayers = afterUtilities.replace(/@layer\s+[^{]+\{[^}]*\}/g, '');
    expect(noLayers).toMatch(/(?:^|[\r\n}])\s*\.seg-track\s*\{/);
    expect(noLayers).toMatch(/(?:^|[\r\n}])\s*\.seg-pill\s*\{/);
    expect(noLayers).toContain(".seg-track button:not([data-active='true']):not([aria-disabled='true']):not(:disabled) > svg");
  });

  it('桌面暖色护眼浅肤（:root）严格遵循「暖白宣纸 × 暖云石」单调明度阶梯与三通道等差极低黄度约束（根除绿黄偏色与全屏泛黄）', () => {
    const ladder = [
      '--bg-input',
      '--bg',
      '--bg-panel',
      '--bg-canvas',
      '--bg-hover',
      '--seg-track-bg',
      '--line',
      '--bg-active',
    ] as const;
    const hexes = ladder.map((token) => extractVar(':root', token));
    const lums = hexes.map((h) => relLum(parseHex(h)));

    // 1. 明度严格单调递减：输入框浮层最亮，侧栏画布（--bg-canvas）亮于悬浮态（--bg-hover），
    //    且主阅读纸张（--bg）与侧栏画布（--bg-canvas）拉开 ≥1.09:1 明度对比，防止左右融成一片。
    for (let i = 0; i < lums.length - 1; i++) {
      expect(
        lums[i]!,
        `${ladder[i]} (${hexes[i]}) 明度应高于 ${ladder[i + 1]} (${hexes[i + 1]})`,
      ).toBeGreaterThan(lums[i + 1]!);
    }
    expect(contrastRatio(extractVar(':root', '--bg'), extractVar(':root', '--bg-canvas'))).toBeGreaterThanOrEqual(
      1.09,
    );

    // 2. 三通道严格对称等差（R > G > B 且 R - G === G - B）与极低暖度（R - B ∈ [2, 6]）：
    //    · 若 G - B > R - G，CIELAB a* 会跌入负值（偏绿）、色相 h > 90° 退化为绿黄/芥末黄；
    //    · 若 R - B ≥ 7，大面积背景会呈现「黄屏滤镜 / 一片黄」；
    //    · 守在 R - G === G - B 且 R - B ∈ [2, 6] 可锁定 CIELAB h ≈ 74.8° 纯正暖云石调且 C* ≤ 1.9。
    for (let i = 0; i < ladder.length; i++) {
      const [r, g, b] = parseHex(hexes[i]!);
      const rg = r - g;
      const gb = g - b;
      const rb = r - b;
      expect(r).toBeGreaterThan(g);
      expect(g).toBeGreaterThan(b);
      expect(rg, `${ladder[i]} (${hexes[i]}) 需保持 R-G === G-B 以防偏绿黄`).toBe(gb);
      expect(rb, `${ladder[i]} (${hexes[i]}) 暖度不足`).toBeGreaterThanOrEqual(2);
      expect(rb, `${ladder[i]} (${hexes[i]}) 黄度过高易泛黄`).toBeLessThanOrEqual(6);
    }

    // 3. 附属窗口与注入层浅色 token 与 index.css :root 严格同源
    const windowThemeSrc = readFileSync(resolve(__dirname, '../../../main/windowTheme.ts'), 'utf8');
    expect(windowThemeSrc.toLowerCase()).toContain(`bg: '${extractVar(':root', '--bg-canvas').toLowerCase()}'`);

    const notifyWinSrc = readFileSync(resolve(__dirname, '../../../main/notify/NotifyPopupWindow.ts'), 'utf8');
    expect(notifyWinSrc.toLowerCase()).toContain(`light: '${extractVar(':root', '--bg-panel').toLowerCase()}'`);

    const annotationSrc = readFileSync(resolve(__dirname, '../../../main/webbrowser/annotationLayer.ts'), 'utf8');
    expect(annotationSrc.toLowerCase()).toContain(`panel: '${extractVar(':root', '--bg-panel').toLowerCase()}'`);
    expect(annotationSrc.toLowerCase()).toContain(`input: '${extractVar(':root', '--bg-input').toLowerCase()}'`);
    expect(annotationSrc.toLowerCase()).toContain(`line: '${extractVar(':root', '--line').toLowerCase()}'`);
    expect(annotationSrc.toLowerCase()).toContain(
      `accentsoft: '${extractVar(':root', '--accent-soft').toLowerCase()}'`,
    );

    const notifyHtml = readFileSync(resolve(__dirname, '../../../../resources/notify-popup/notify-popup.html'), 'utf8');
    expect(notifyHtml.toLowerCase()).toContain(`--bg-panel: ${extractVar(':root', '--bg-panel').toLowerCase()}`);
    expect(notifyHtml.toLowerCase()).toContain(`--bg-hover: ${extractVar(':root', '--bg-hover').toLowerCase()}`);
    expect(notifyHtml.toLowerCase()).toContain(`--line: ${extractVar(':root', '--line').toLowerCase()}`);

    const popupHtml = readFileSync(resolve(__dirname, '../../popup.html'), 'utf8');
    expect(popupHtml.toLowerCase()).toContain(`--bar-bg: ${extractVar(':root', '--bg').toLowerCase()}`);
    expect(popupHtml.toLowerCase()).toContain(`--bar-border: ${extractVar(':root', '--line').toLowerCase()}`);
    expect(popupHtml.toLowerCase()).toContain(`--btn-hover: ${extractVar(':root', '--bg-hover').toLowerCase()}`);
    expect(popupHtml.toLowerCase()).toContain(`--btn-active: ${extractVar(':root', '--bg-active').toLowerCase()}`);
    expect(popupHtml.toLowerCase()).toContain(`--input-bg: ${extractVar(':root', '--bg-panel').toLowerCase()}`);

    const bubbleHtml = readFileSync(resolve(__dirname, '../../../../resources/slotbot/bubble.html'), 'utf8');
    expect(bubbleHtml.toLowerCase()).toContain(`--bg-panel: ${extractVar(':root', '--bg-panel').toLowerCase()}`);
  });

  it('白色模式（[data-mode="white"]）下设置搜索高亮改用冷色 --info，禁止在白底渲染黄框与压扁标题胶囊', () => {
    const cleanCss = DESKTOP_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(cleanCss).toMatch(/\[data-mode=['"]white['"]\]\s+\.settings-search-hit\s*\{[^}]*var\(--info\)/);
    expect(cleanCss).not.toMatch(/\[data-mode=['"]white['"]\]\s+\.settings-search-hit\s*\{[^}]*var\(--accent/);
    expect(cleanCss).toMatch(/\[data-mode=['"]white['"]\]\s+\.search-flash\s*\{[^}]*search-flash-pulse-white/);
    expect(cleanCss).toMatch(/\.settings-search-hit\[data-settings-section-title\]\s*\{[^}]*box-shadow:\s*none/);
    expect(cleanCss).toMatch(/\[data-settings-group\]\s*>\s*\.settings-search-hit\[data-settings-row\]/);
  });
});
