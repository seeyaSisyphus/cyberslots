/**
 * auditTool —— `audit_page` 自动化质量门禁审计（Deliverable 9B，对标 Lighthouse / axe-core）。
 *
 * 零外部重型依赖（无需下载 Chrome Lighthouse bundle），通过页面 DOM / ComputedStyle 采集 +
 * 主进程 WCAG 2.1 AA 对比度复合 luminance 计算 + 调试误差关联，覆盖五大类：
 *  1. `accessibility`：lang/title/alt/表单可访问名称/交互控件命名/标题层级/重复 id/缩放禁用/正向 tabindex
 *  2. `contrast`：文本前景色与多层半透明背景 RGBA 合成后的真实 WCAG 2.1 AA 对比度（4.5:1 / 大字 3.0:1）
 *  3. `best-practices`：HTTPS / 混合内容 / 过时标签 / target=_blank noopener / 过大图 / 运行时 console 与 4xx/5xx 错误
 *  4. `seo`：meta description / canonical / h1 / noindex / viewport
 *  5. `performance`：TTFB / DCL / Load / FCP / DOM 节点数（>1500）/ DOM 最大深度（>32）
 */

import type { Page } from "playwright-core";

import { cutText } from "@shared/text";
import { L } from "../i18n";
import { countCurrentDocumentErrors } from "../util/documentEvidence";
import { sanitizeTargetTitle } from "./actionTargetEcho";
import { redactUrlForTool } from "../util/urlRedact";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { firstValidationError, optionalBooleanArg, optionalIntRangeArg } from "./argValidation";
import type { PageRef } from "./pageRef";
import type { PayloadSpiller } from "./payloadSpill";
import type { BrowserToolDef } from "./policy";
import { PAGE_ID_GUARD_PROP } from "./policyCoreSchemas";
import type { PwDebugCollectorLike } from "./pwDebugCollector";
import { textResult, type PageToolResult } from "./toolResult";

export type AuditCategory = "accessibility" | "contrast" | "best-practices" | "seo" | "performance";

const ALL_CATEGORIES: readonly AuditCategory[] = [
  "accessibility",
  "contrast",
  "best-practices",
  "seo",
  "performance",
];

export const AUDIT_PAGE_TOOL_DEF: BrowserToolDef = {
  name: "audit_page",
  tier: "read",
  description:
    "Audit accessibility/WCAG contrast, best practices, SEO and DOM metrics (0-100 scores + violations). Pair with visual_compare and get_issues.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      categories: {
        type: "array",
        items: {
          type: "string",
          enum: ["accessibility", "contrast", "best-practices", "seo", "performance"],
        },
        description: "Categories (default all 5).",
      },
      maxNodes: {
        type: "integer",
        minimum: 1,
        maximum: 20,
        description: "Sample nodes/rule (default 5).",
      },
      includePasses: {
        type: "boolean",
        description: "Include passing rule IDs (default false).",
      },
    },
  },
};

export interface RawContrastSample {
  selector: string;
  text: string;
  color: string;
  backgrounds: string[];
  fontSizePx: number;
  fontWeight: number;
  hasBgImage?: boolean;
}

export type AuditFactListKey =
  | "imgsWithoutAlt"
  | "inputsWithoutLabel"
  | "emptyInteractive"
  | "headingIssues"
  | "duplicateIds"
  | "positiveTabindex"
  | "clickableDivsWithoutRole"
  | "deprecatedTags"
  | "mixedContentUrls"
  | "unsafeBlankLinks"
  | "oversizedImages";

export interface RawPageAuditFacts {
  url: string;
  protocol: string;
  hostname: string;
  title: string;
  lang: string;
  imgsWithoutAlt: string[];
  inputsWithoutLabel: string[];
  emptyInteractive: string[];
  headingIssues: string[];
  duplicateIds: string[];
  positiveTabindex: string[];
  clickableDivsWithoutRole: string[];
  viewportZoomBlocked: boolean;
  contrastSamples: RawContrastSample[];
  deprecatedTags: string[];
  mixedContentUrls: string[];
  unsafeBlankLinks: string[];
  oversizedImages: string[];
  factCounts?: Partial<Record<AuditFactListKey, number>>;
  metaDescription: string;
  hasViewportMeta: boolean;
  canonicalHref: string;
  h1Count: number;
  robotsNoindex: boolean;
  domNodes: number;
  domMaxDepth: number;
  ttfbMs?: number;
  fcpMs?: number;
  domContentLoadedMs?: number;
  loadMs?: number;
}

export interface AuditRuleViolation {
  ruleId: string;
  category: AuditCategory;
  impact: "critical" | "serious" | "moderate" | "minor";
  title: string;
  count: number;
  nodes: string[];
}

export interface AuditCategoryReport {
  score: number | null;
  failedCount: number;
  passedCount: number;
  inconclusive?: boolean;
  indeterminateCount?: number;
  violations: AuditRuleViolation[];
  passes?: string[];
}

export interface AuditPageReport {
  url: string;
  overallScore: number | null;
  categories: Partial<Record<AuditCategory, AuditCategoryReport>>;
  runtimeErrors: {
    consoleErrors: number;
    networkErrors: number;
  };
  metrics: {
    domNodes: number;
    domMaxDepth: number;
    ttfbMs?: number;
    fcpMs?: number;
    domContentLoadedMs?: number;
    loadMs?: number;
  };
}

export interface AuditToolHost {
  readonly payloadSpill: PayloadSpiller;
  readonly pwDebug?: PwDebugCollectorLike;
  readonly headMaxChars?: number;
  builtinWebBrowser(): WebBrowserService | undefined;
  builtinTabIdForPage(sessionId: string, ref: PageRef, page: Page): Promise<string | undefined>;
}

export function validateAuditArgs(args: Record<string, unknown>): string | undefined {
  if (args.categories !== undefined) {
    if (
      !Array.isArray(args.categories) ||
      args.categories.length === 0 ||
      args.categories.some((c) => !ALL_CATEGORIES.includes(String(c) as AuditCategory))
    ) {
      return L(
        `audit_page 的 categories 需为非空子集：${ALL_CATEGORIES.join("/")}`,
        `audit_page categories must be a non-empty subset of: ${ALL_CATEGORIES.join("/")}`,
      );
    }
  }
  return firstValidationError(
    optionalIntRangeArg("audit_page", "maxNodes", args.maxNodes, 1, 20),
    optionalBooleanArg("audit_page", "includePasses", args.includePasses),
  );
}

export function summarizeAuditArgs(args: Record<string, unknown>): string {
  const cats = Array.isArray(args.categories) ? args.categories.join(",") : "all";
  return L(`审计页面质量（${cats}）`, `Audit page quality (${cats})`);
}

export interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

const CSS_NUM_RE = "-?(?:\\d+(?:\\.\\d+)?|\\.?\\d+)(?:e[+-]?\\d+)?%?";
const RGB_CALL_RE = new RegExp(
  `^rgba?\\(\\s*(${CSS_NUM_RE})\\s*[,\\s]\\s*(${CSS_NUM_RE})\\s*[,\\s]\\s*(${CSS_NUM_RE})(?:\\s*[,/]\\s*(${CSS_NUM_RE}))?\\s*\\)$`,
);

function parseRgbChannel(token: string): number | null {
  const pct = token.endsWith("%");
  const n = Number(pct ? token.slice(0, -1) : token);
  if (!Number.isFinite(n)) return null;
  const scaled = pct ? (n / 100) * 255 : n;
  return Math.max(0, Math.min(255, scaled));
}

function parseAlphaChannel(token: string | undefined): number | null {
  if (token === undefined) return 1;
  const pct = token.endsWith("%");
  const n = Number(pct ? token.slice(0, -1) : token);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, pct ? n / 100 : n));
}

export function parseCssColor(raw: string): RgbaColor | null {
  const s = raw.trim().toLowerCase();
  if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (/^[0-9a-f]{3,4}$/.test(hex)) {
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      return { r, g, b, a };
    }
    if (/^[0-9a-f]{6}([0-9a-f]{2})?$/.test(hex)) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return { r, g, b, a };
    }
    return null;
  }
  const m = RGB_CALL_RE.exec(s);
  if (!m) return null;
  const r = parseRgbChannel(m[1]!);
  const g = parseRgbChannel(m[2]!);
  const b = parseRgbChannel(m[3]!);
  const a = parseAlphaChannel(m[4]);
  if (r === null || g === null || b === null || a === null) return null;
  return { r, g, b, a };
}

/** Alpha 合成：fg 叠在 bg 上（均使用直觉非预乘 sRGB [0-255]）。 */
export function compositeRgba(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
    a,
  };
}

function channelLum(c255: number): number {
  const s = c255 / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(c: RgbaColor): number {
  return 0.2126 * channelLum(c.r) + 0.7152 * channelLum(c.g) + 0.0722 * channelLum(c.b);
}

export function wcagContrastRatio(fg: RgbaColor, bg: RgbaColor): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function resolveEffectiveBackground(backgrounds: readonly string[]): { color: RgbaColor; indeterminate: boolean } {
  let acc: RgbaColor = { r: 255, g: 255, b: 255, a: 1 };
  let indeterminate = false;
  // backgrounds 按「从最外层祖先 → 自身」顺序传入，逐层执行 compositeRgba(layer, acc)。
  // 若任意非空颜色串无法解析（如 CSS Color 4 未先转译的 oklch），标 indeterminate 而非回落纯白误报。
  for (const bgStr of backgrounds) {
    if (!bgStr || !bgStr.trim()) continue;
    const c = parseCssColor(bgStr);
    if (!c) {
      indeterminate = true;
      continue;
    }
    if (c.a <= 0) continue;
    acc = compositeRgba(c, acc);
    // 只有完全不透明的上层背景才会彻底遮住下层未知背景颜色；半透明层仍受未知祖先影响
    if (c.a >= 1) indeterminate = false;
  }
  return { color: acc, indeterminate };
}

const COLLECT_AUDIT_SCRIPT = `(() => {
  let colorCtx = null;
  try {
    const cv = document.createElement('canvas');
    cv.width = 1;
    cv.height = 1;
    colorCtx = cv.getContext('2d', { willReadFrequently: true });
  } catch {}
  function normColor(c) {
    if (!c || c === 'transparent' || /^rgba?\\(/i.test(c)) return c;
    if (!colorCtx) return c;
    try {
      colorCtx.clearRect(0, 0, 1, 1);
      colorCtx.fillStyle = 'rgba(0,0,0,0)';
      colorCtx.fillStyle = c;
      colorCtx.fillRect(0, 0, 1, 1);
      const d = colorCtx.getImageData(0, 0, 1, 1).data;
      return 'rgba(' + d[0] + ', ' + d[1] + ', ' + d[2] + ', ' + (Math.round((d[3] / 255) * 10000) / 10000) + ')';
    } catch {
      return c;
    }
  }
  function selOf(el) {
    if (!el || !el.tagName) return 'unknown';
    const tag = el.tagName.toLowerCase();
    if (el.id) return tag + '#' + el.id;
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).map((c) => '.' + c).join('')
      : '';
    return tag + cls;
  }
  function isVisible(el) {
    for (let cur = el; cur; cur = cur.parentElement) {
      const ccs = getComputedStyle(cur);
      if (!ccs || ccs.display === 'none' || ccs.visibility === 'hidden' || Number(ccs.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    return r && r.width > 0 && r.height > 0;
  }
  function accName(el) {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim();
    const lby = el.getAttribute('aria-labelledby');
    if (lby) {
      const t = lby.split(/\\s+/).map((id) => document.getElementById(id)?.textContent?.trim() || '').filter(Boolean).join(' ');
      if (t) return t;
    }
    if (el.tagName === 'INPUT') {
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (t === 'submit' || t === 'reset' || t === 'button') {
        const val = el.getAttribute('value');
        if (val && val.trim()) return val.trim();
        if (val === null && (t === 'submit' || t === 'reset')) return t;
      }
      if (t === 'image') {
        const alt = el.getAttribute('alt');
        if (alt && alt.trim()) return alt.trim();
      }
    }
    if (el.id) {
      const lb = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lb && lb.textContent && lb.textContent.trim()) return lb.textContent.trim();
    }
    const pLabel = el.closest ? el.closest('label') : null;
    if (pLabel && pLabel.textContent && pLabel.textContent.trim()) return pLabel.textContent.trim();
    const title = el.getAttribute('title') || el.getAttribute('placeholder');
    if (title && title.trim()) return title.trim();
    return '';
  }

  const MAX_FACT_SAMPLES = 50;
  const MAX_ID_TRACK = 50000;
  const factCounts = {};
  function pushSample(arr, key, val) {
    factCounts[key] = (factCounts[key] || 0) + 1;
    if (arr.length < MAX_FACT_SAMPLES) arr.push(val);
  }

  const imgsWithoutAlt = [];
  for (const img of document.querySelectorAll('img')) {
    const role = (img.getAttribute('role') || '').toLowerCase();
    if (img.getAttribute('aria-hidden') === 'true' || role === 'presentation' || role === 'none') continue;
    if (!img.hasAttribute('alt')) pushSample(imgsWithoutAlt, 'imgsWithoutAlt', selOf(img));
  }

  const inputsWithoutLabel = [];
  for (const inp of document.querySelectorAll('input,select,textarea')) {
    const t = (inp.getAttribute('type') || '').toLowerCase();
    if (t === 'hidden' || inp.disabled || !isVisible(inp)) continue;
    if (!accName(inp)) pushSample(inputsWithoutLabel, 'inputsWithoutLabel', selOf(inp));
  }

  const emptyInteractive = [];
  for (const el of document.querySelectorAll('button,a[href],[role="button"],[role="link"]')) {
    if (!isVisible(el)) continue;
    const txt = (el.textContent || '').trim();
    const imgAlt = el.querySelector('img[alt]:not([alt=""])');
    if (!txt && !imgAlt && !accName(el)) pushSample(emptyInteractive, 'emptyInteractive', selOf(el));
  }

  const headingIssues = [];
  const headings = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6')).filter(isVisible);
  let prevLvl = 0;
  for (const h of headings) {
    const lvl = Number(h.tagName.slice(1));
    if (prevLvl > 0 && lvl - prevLvl > 1) {
      pushSample(headingIssues, 'headingIssues', selOf(h) + ' (h' + prevLvl + ' -> h' + lvl + ')');
    }
    prevLvl = lvl;
  }

  const idCounts = new Map();
  for (const el of document.querySelectorAll('[id]')) {
    const id = el.id;
    if (!id) continue;
    if (idCounts.size < MAX_ID_TRACK || idCounts.has(id)) {
      idCounts.set(id, (idCounts.get(id) || 0) + 1);
    }
  }
  const duplicateIds = [];
  for (const [id, c] of idCounts) {
    if (c > 1) pushSample(duplicateIds, 'duplicateIds', '#' + id + ' (x' + c + ')');
  }

  const positiveTabindex = [];
  for (const el of document.querySelectorAll('[tabindex]')) {
    const n = Number(el.getAttribute('tabindex'));
    if (Number.isFinite(n) && n > 0) {
      pushSample(positiveTabindex, 'positiveTabindex', selOf(el) + '[tabindex=' + n + ']');
    }
  }

  const clickableDivsWithoutRole = [];
  for (const el of document.querySelectorAll('div[onclick],span[onclick]')) {
    if (!el.hasAttribute('role')) pushSample(clickableDivsWithoutRole, 'clickableDivsWithoutRole', selOf(el));
  }

  const vpMeta = document.querySelector('meta[name="viewport"]');
  const vpContent = (vpMeta?.getAttribute('content') || '').toLowerCase();
  const maxScaleMatch = /maximum-scale\\s*=\\s*([+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+))/.exec(vpContent);
  const maxScaleVal = maxScaleMatch ? parseFloat(maxScaleMatch[1]) : NaN;
  const viewportZoomBlocked =
    /user-scalable\\s*=\\s*(no|0)/.test(vpContent) ||
    (Number.isFinite(maxScaleVal) && maxScaleVal <= 1);

  const contrastSamples = [];
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode()) && contrastSamples.length < 250) {
    const rawText = (node.nodeValue || '').trim();
    if (!rawText) continue;
    const el = node.parentElement;
    if (!el || el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || !isVisible(el)) continue;
    const cs = getComputedStyle(el);
    const backgrounds = [];
    let hasBgImage = false;
    let cur = el;
    const chain = [];
    while (cur) {
      chain.push(cur);
      cur = cur.parentElement;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const ccs = getComputedStyle(chain[i]);
      if (ccs.backgroundImage && ccs.backgroundImage !== 'none') hasBgImage = true;
      backgrounds.push(normColor(ccs.backgroundColor));
    }
    contrastSamples.push({
      selector: selOf(el),
      text: rawText.slice(0, 40),
      color: normColor(cs.color),
      backgrounds,
      fontSizePx: parseFloat(cs.fontSize) || 16,
      fontWeight: parseInt(cs.fontWeight, 10) || 400,
      ...(hasBgImage ? { hasBgImage: true } : {}),
    });
  }

  const deprecatedTags = [];
  for (const el of document.querySelectorAll('marquee,blink,font,center')) {
    pushSample(deprecatedTags, 'deprecatedTags', selOf(el));
  }
  const mixedContentUrls = [];
  if (location.protocol === 'https:') {
    for (const el of document.querySelectorAll('img[src],script[src],iframe[src],link[href],video[src],audio[src],source[src],object[data]')) {
      const u = (el.getAttribute('src') || el.getAttribute('href') || el.getAttribute('data') || '').trim();
      if (/^http:\\/\\//i.test(u)) pushSample(mixedContentUrls, 'mixedContentUrls', u);
    }
  }
  const unsafeBlankLinks = [];
  for (const a of document.querySelectorAll('a[target="_blank"]')) {
    const rel = (a.getAttribute('rel') || '').toLowerCase();
    if (!rel.includes('noopener') && !rel.includes('noreferrer')) pushSample(unsafeBlankLinks, 'unsafeBlankLinks', selOf(a));
  }
  const oversizedImages = [];
  for (const img of document.querySelectorAll('img')) {
    const r = img.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && img.naturalWidth > r.width * 2 && img.naturalHeight > r.height * 2 && img.naturalWidth > 400) {
      pushSample(oversizedImages, 'oversizedImages', selOf(img) + ' (' + img.naturalWidth + 'x' + img.naturalHeight + ' -> ' + Math.round(r.width) + 'x' + Math.round(r.height) + ')');
    }
  }

  let domNodes = 0, domMaxDepth = 0;
  function measure(n, d) {
    domNodes++;
    if (d > domMaxDepth) domMaxDepth = d;
    if (domNodes >= 10000) return;
    for (let c = n.firstElementChild; c; c = c.nextElementSibling) measure(c, d + 1);
  }
  if (document.documentElement) measure(document.documentElement, 1);

  const nav = performance.getEntriesByType('navigation')[0];
  const fcp = performance.getEntriesByType('paint').find((p) => p.name === 'first-contentful-paint');
  const robots = (document.querySelector('meta[name="robots"]')?.getAttribute('content') || '').toLowerCase();

  return {
    url: location.href,
    protocol: location.protocol,
    hostname: location.hostname,
    title: document.title || '',
    lang: document.documentElement?.getAttribute('lang') || '',
    imgsWithoutAlt,
    inputsWithoutLabel,
    emptyInteractive,
    headingIssues,
    duplicateIds,
    positiveTabindex,
    clickableDivsWithoutRole,
    viewportZoomBlocked,
    contrastSamples,
    deprecatedTags,
    mixedContentUrls,
    unsafeBlankLinks,
    oversizedImages,
    factCounts,
    metaDescription: document.querySelector('meta[name="description"]')?.getAttribute('content')?.trim() || '',
    hasViewportMeta: Boolean(vpMeta),
    canonicalHref: document.querySelector('link[rel="canonical"]')?.getAttribute('href')?.trim() || '',
    h1Count: document.querySelectorAll('h1').length,
    robotsNoindex: robots.includes('noindex'),
    domNodes,
    domMaxDepth,
    ...(nav && Number.isFinite(nav.responseStart) ? { ttfbMs: Math.round(nav.responseStart * 10) / 10 } : {}),
    ...(fcp ? { fcpMs: Math.round(fcp.startTime * 10) / 10 } : {}),
    ...(nav && nav.domContentLoadedEventEnd > 0 ? { domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd * 10) / 10 } : {}),
    ...(nav && nav.loadEventEnd > 0 ? { loadMs: Math.round(nav.loadEventEnd * 10) / 10 } : {}),
  };
})()`;

const IMPACT_PENALTY: Record<AuditRuleViolation["impact"], number> = {
  critical: 25,
  serious: 15,
  moderate: 8,
  minor: 4,
};

function makeCategoryReport(
  violations: AuditRuleViolation[],
  passes: string[],
  includePasses: boolean,
  extras?: { indeterminateCount?: number },
): AuditCategoryReport {
  const inconclusive = violations.length === 0 && passes.length === 0;
  let score = 100;
  for (const v of violations) score -= IMPACT_PENALTY[v.impact];
  return {
    score: inconclusive ? null : Math.max(0, Math.min(100, score)),
    failedCount: violations.length,
    passedCount: passes.length,
    ...(inconclusive ? { inconclusive: true } : {}),
    ...(extras?.indeterminateCount ? { indeterminateCount: extras.indeterminateCount } : {}),
    violations,
    ...(includePasses ? { passes } : {}),
  };
}

/** 纯函数评分与 WCAG 对比度分析（零 DOM/Chrome 依赖，可独立单测）。 */
export function evaluateAuditFacts(
  facts: RawPageAuditFacts,
  opts: {
    categories?: readonly AuditCategory[];
    maxNodes?: number;
    includePasses?: boolean;
    consoleErrors?: number;
    networkErrors?: number;
  } = {},
): AuditPageReport {
  const cats = new Set<AuditCategory>(opts.categories?.length ? opts.categories : ALL_CATEGORIES);
  const maxNodes = opts.maxNodes ?? 5;
  const includePasses = opts.includePasses === true;
  const runtimeErrors = {
    consoleErrors: opts.consoleErrors ?? 0,
    networkErrors: opts.networkErrors ?? 0,
  };

  const categoriesOut: Partial<Record<AuditCategory, AuditCategoryReport>> = {};

  const evalRule = (
    cat: AuditCategory,
    ruleId: string,
    impact: AuditRuleViolation["impact"],
    title: string,
    items: readonly string[],
    violations: AuditRuleViolation[],
    passes: string[],
    factKey?: AuditFactListKey,
  ): void => {
    const totalCount = Math.max(items.length, factKey ? (facts.factCounts?.[factKey] ?? 0) : 0);
    if (totalCount > 0) {
      violations.push({
        ruleId,
        category: cat,
        impact,
        title,
        count: totalCount,
        nodes: items.slice(0, maxNodes),
      });
    } else {
      passes.push(ruleId);
    }
  };

  if (cats.has("accessibility")) {
    const violations: AuditRuleViolation[] = [];
    const passes: string[] = [];
    evalRule("accessibility", "html-has-lang", "serious", L("<html> 缺少有效 lang 属性", "<html> is missing a valid lang attribute"), facts.lang.trim() ? [] : ["html"], violations, passes);
    evalRule("accessibility", "document-title", "serious", L("文档缺少非空 <title>", "Document is missing a non-empty <title>"), facts.title.trim() ? [] : ["head > title"], violations, passes);
    evalRule("accessibility", "image-alt", "critical", L("图片缺少 alt 属性", "Images are missing alt attributes"), facts.imgsWithoutAlt, violations, passes, "imgsWithoutAlt");
    evalRule("accessibility", "label", "critical", L("可见表单控件缺少可访问名称（label/aria-label）", "Visible form controls lack accessible labels (label/aria-label)"), facts.inputsWithoutLabel, violations, passes, "inputsWithoutLabel");
    evalRule("accessibility", "interactive-name", "serious", L("按钮或链接缺少可访问文本/标签", "Buttons or links lack accessible text/labels"), facts.emptyInteractive, violations, passes, "emptyInteractive");
    evalRule("accessibility", "heading-order", "moderate", L("标题层级存在跳跃（如 h1 直跳 h3）", "Heading levels are skipped (e.g., h1 directly to h3)"), facts.headingIssues, violations, passes, "headingIssues");
    evalRule("accessibility", "duplicate-id", "serious", L("页面存在重复 id 属性", "Page has duplicate id attributes"), facts.duplicateIds, violations, passes, "duplicateIds");
    evalRule("accessibility", "tabindex", "minor", L("使用了正整数 tabindex（破坏自然焦点顺序）", "Positive integer tabindex used (disrupts natural focus order)"), facts.positiveTabindex, violations, passes, "positiveTabindex");
    evalRule("accessibility", "clickable-div", "moderate", L("div/span 绑定 onclick 但缺少 ARIA role", "div/span with onclick lacks an ARIA role"), facts.clickableDivsWithoutRole, violations, passes, "clickableDivsWithoutRole");
    evalRule("accessibility", "meta-viewport", "critical", L("viewport meta 禁用或限制了用户缩放", "viewport meta disables or restricts user zooming"), facts.viewportZoomBlocked ? ["meta[name='viewport']"] : [], violations, passes);
    categoriesOut.accessibility = makeCategoryReport(violations, passes, includePasses);
  }

  if (cats.has("contrast")) {
    const violations: AuditRuleViolation[] = [];
    const passes: string[] = [];
    const lowNodes: string[] = [];
    let indeterminate = 0;
    let tested = 0;

    for (const sample of facts.contrastSamples) {
      if (sample.hasBgImage) {
        indeterminate++;
        continue;
      }
      const rawFg = parseCssColor(sample.color);
      if (!rawFg) {
        indeterminate++;
        continue;
      }
      const effBg = resolveEffectiveBackground(sample.backgrounds);
      if (effBg.indeterminate) {
        indeterminate++;
        continue;
      }
      tested++;
      const bg = effBg.color;
      const fg = rawFg.a < 1 ? compositeRgba(rawFg, bg) : rawFg;
      const ratio = wcagContrastRatio(fg, bg);
      const isLarge = sample.fontSizePx >= 24 || (sample.fontWeight >= 700 && sample.fontSizePx >= 18.66);
      const required = isLarge ? 3.0 : 4.5;
      if (ratio < required) {
        lowNodes.push(
          `${sample.selector} ratio=${ratio.toFixed(2)}<${required.toFixed(1)} "${cutText(sample.text, 24)}"`,
        );
      }
    }

    if (lowNodes.length > 0) {
      violations.push({
        ruleId: "color-contrast",
        category: "contrast",
        impact: "serious",
        title: L(
          "文本与背景色 WCAG 2.1 AA 对比度不足（普通文本需 >=4.5:1，大字 >=3.0:1）",
          "Insufficient WCAG 2.1 AA color contrast (>=4.5:1 for normal text, >=3.0:1 for large text)",
        ),
        count: lowNodes.length,
        nodes: lowNodes.slice(0, maxNodes),
      });
    } else if (tested > 0) {
      passes.push("color-contrast");
    }
    categoriesOut.contrast = makeCategoryReport(violations, passes, includePasses, {
      indeterminateCount: indeterminate,
    });
  }

  if (cats.has("best-practices")) {
    const violations: AuditRuleViolation[] = [];
    const passes: string[] = [];
    const isLocal = facts.hostname === "localhost" || facts.hostname === "127.0.0.1" || facts.hostname === "[::1]";
    const nonHttps = facts.protocol === "http:" && !isLocal ? [redactUrlForTool(facts.url)] : [];
    evalRule("best-practices", "is-on-https", "serious", L("非本地站点未使用 HTTPS", "Non-local site is not served over HTTPS"), nonHttps, violations, passes);
    evalRule(
      "best-practices",
      "mixed-content",
      "serious",
      L("HTTPS 页面加载了不安全的 HTTP 子资源", "HTTPS page loads insecure HTTP subresources"),
      facts.mixedContentUrls.map((u) => redactUrlForTool(u)),
      violations,
      passes,
      "mixedContentUrls",
    );
    evalRule("best-practices", "deprecated-tags", "minor", L("使用了已废弃的 HTML 标签（marquee/blink/font/center）", "Deprecated HTML elements used (marquee/blink/font/center)"), facts.deprecatedTags, violations, passes, "deprecatedTags");
    evalRule("best-practices", "unsafe-blank-links", "minor", L("target=_blank 外链缺少 rel=noopener/noreferrer", "External target=_blank links lack rel=noopener/noreferrer"), facts.unsafeBlankLinks, violations, passes, "unsafeBlankLinks");
    evalRule("best-practices", "oversized-images", "moderate", L("图片原始分辨率显著大于实际渲染尺寸（>2x）", "Image natural resolution significantly exceeds rendered size (>2x)"), facts.oversizedImages, violations, passes, "oversizedImages");
    evalRule(
      "best-practices",
      "errors-in-console",
      "serious",
      L("运行时存在未解决的 console 或 4xx/5xx 网络错误", "Unresolved console or 4xx/5xx network errors present at runtime"),
      runtimeErrors.consoleErrors + runtimeErrors.networkErrors > 0
        ? [`consoleErrors=${runtimeErrors.consoleErrors}`, `networkErrors=${runtimeErrors.networkErrors}`]
        : [],
      violations,
      passes,
    );
    categoriesOut["best-practices"] = makeCategoryReport(violations, passes, includePasses);
  }

  if (cats.has("seo")) {
    const violations: AuditRuleViolation[] = [];
    const passes: string[] = [];
    evalRule("seo", "meta-description", "moderate", L("缺少 <meta name='description'> 描述", "Missing <meta name='description'>"), facts.metaDescription ? [] : ["head"], violations, passes);
    evalRule("seo", "viewport", "moderate", L("缺少 <meta name='viewport'> 移动适配声明", "Missing <meta name='viewport'>"), facts.hasViewportMeta ? [] : ["head"], violations, passes);
    evalRule("seo", "h1-heading", "minor", L("页面缺少或存在多个 <h1> 主标题", "Page is missing <h1> or has multiple <h1> headings"), facts.h1Count === 1 ? [] : [`h1Count=${facts.h1Count}`], violations, passes);
    evalRule("seo", "is-crawlable", "serious", L("页面通过 robots meta 禁止搜索引擎索引 (noindex)", "Page blocks search indexing via robots meta (noindex)"), facts.robotsNoindex ? ["meta[name='robots']"] : [], violations, passes);
    evalRule("seo", "canonical", "minor", L("缺少 <link rel='canonical'> 规范地址", "Missing <link rel='canonical'>"), facts.canonicalHref ? [] : ["head"], violations, passes);
    categoriesOut.seo = makeCategoryReport(violations, passes, includePasses);
  }

  if (cats.has("performance")) {
    const violations: AuditRuleViolation[] = [];
    const passes: string[] = [];
    evalRule("performance", "dom-size", "moderate", L("DOM 节点过多（>1500）", "Excessive DOM nodes (>1500)"), facts.domNodes > 1500 ? [`domNodes=${facts.domNodes}`] : [], violations, passes);
    evalRule("performance", "dom-depth", "minor", L("DOM 嵌套过深（>32 层）", "Excessive DOM depth (>32 levels)"), facts.domMaxDepth > 32 ? [`domMaxDepth=${facts.domMaxDepth}`] : [], violations, passes);
    evalRule("performance", "ttfb", "moderate", L("TTFB 首字节耗时偏高（>800ms）", "High TTFB latency (>800ms)"), facts.ttfbMs !== undefined && facts.ttfbMs > 800 ? [`ttfbMs=${facts.ttfbMs}`] : [], violations, passes);
    evalRule("performance", "fcp", "serious", L("FCP 首次内容绘制偏慢（>1800ms）", "Slow First Contentful Paint (>1800ms)"), facts.fcpMs !== undefined && facts.fcpMs > 1800 ? [`fcpMs=${facts.fcpMs}`] : [], violations, passes);
    categoriesOut.performance = makeCategoryReport(violations, passes, includePasses);
  }

  const scored = Object.values(categoriesOut).filter(
    (c): c is AuditCategoryReport & { score: number } => Boolean(c && typeof c.score === "number"),
  );
  const overallScore =
    scored.length > 0 ? Math.round(scored.reduce((acc, c) => acc + c.score, 0) / scored.length) : null;

  return {
    url: redactUrlForTool(facts.url),
    overallScore,
    categories: categoriesOut,
    runtimeErrors,
    metrics: {
      domNodes: facts.domNodes,
      domMaxDepth: facts.domMaxDepth,
      ...(facts.ttfbMs !== undefined ? { ttfbMs: facts.ttfbMs } : {}),
      ...(facts.fcpMs !== undefined ? { fcpMs: facts.fcpMs } : {}),
      ...(facts.domContentLoadedMs !== undefined ? { domContentLoadedMs: facts.domContentLoadedMs } : {}),
      ...(facts.loadMs !== undefined ? { loadMs: facts.loadMs } : {}),
    },
  };
}

export async function runAuditPageTool(
  host: AuditToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  opts?: { pageId?: string },
): Promise<PageToolResult> {
  const categories = Array.isArray(args.categories)
    ? (args.categories as AuditCategory[])
    : undefined;
  const maxNodes = typeof args.maxNodes === "number" ? args.maxNodes : 5;
  const includePasses = args.includePasses === true;

  let facts: RawPageAuditFacts | null = null;
  try {
    facts = (await page.evaluate(COLLECT_AUDIT_SCRIPT)) as RawPageAuditFacts | null;
  } catch (err) {
    return textResult(
      L(
        `audit_page 执行失败：${err instanceof Error ? err.message : String(err)}`,
        `audit_page failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
      true,
    );
  }
  if (!facts || typeof facts !== "object") {
    return textResult(L("audit_page 未采集到页面 DOM 数据", "audit_page did not collect any page DOM data"), true);
  }

  let consoleErrors = 0;
  let networkErrors = 0;
  try {
    const wb = host.builtinWebBrowser();
    const tabId = wb ? await host.builtinTabIdForPage(sessionId, ref, page) : undefined;
    if (wb && tabId) {
      const snap = await wb.agentDebugSnapshot(sessionId, tabId).catch(() => null);
      if (snap) {
        consoleErrors = countCurrentDocumentErrors(snap.consoleErrorEntries, snap.consoleErrors, snap.navigationId);
        networkErrors = countCurrentDocumentErrors(snap.netErrorEntries, snap.netErrors, snap.navigationId);
      }
    } else if (!wb && host.pwDebug) {
      const conSnap = await host.pwDebug.consoleSnapshot(page).catch(() => null);
      const netSnap = await host.pwDebug.networkSnapshot(page).catch(() => null);
      consoleErrors = conSnap ? countCurrentDocumentErrors(conSnap.consoleErrorEntries, conSnap.consoleErrors, conSnap.navigationId) : 0;
      networkErrors = netSnap ? countCurrentDocumentErrors(netSnap.netErrorEntries, netSnap.netErrors, netSnap.navigationId) : 0;
    }
  } catch {
    /* 错误数统计失败不阻塞审计主流程 */
  }

  const report = evaluateAuditFacts(facts, {
    categories,
    maxNodes,
    includePasses,
    consoleErrors,
    networkErrors,
  });
  const title = sanitizeTargetTitle(facts.title || ref.pageTitle);
  const outReport = {
    ...(opts?.pageId ? { pageId: opts.pageId } : {}),
    ...(title ? { title } : {}),
    ...report,
  };

  const text = JSON.stringify(outReport, null, 2);
  return textResult(
    host.payloadSpill.spillPayloadResult(sessionId, "audit_page", text, host.headMaxChars ?? 16_000, {
      pageId: opts?.pageId,
    }) ?? text,
  );
}
