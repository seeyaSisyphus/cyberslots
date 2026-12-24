/**
 * hitTestProbe —— B-08 `click_at` 点击前坐标命中元素探测与 `expectSelector` 遮挡拦截。
 *
 * 在真正触发 `page.mouse.click` 前用穿透 Shadow DOM 的 `elementFromPoint(x, y)` 检测
 * 实际命中节点（`TAG#id.cls1.cls2`）及弹窗/遮罩层特征：
 * - 若调用方传入 `expectSelector` 且命中节点不匹配 `matches(expectSelector) || closest(expectSelector)`，
 *   fail-closed 拦截点击并回传结构化 `CLICK_TARGET_MISMATCH`。
 * - 点击后在确认回执中追加 `[hit=... css=(x,y) space=...]`，遮罩命中附警告提示。
 */

import type { Frame, Page } from "playwright-core";

import { truncate } from "@shared/text";
import { L, mainLang } from "../i18n";
import { withTimeout } from "../util/async";
import { sanitizeTargetUrl } from "./actionTargetEcho";
import { isIncludeSnapshotRequested } from "./actionDeltaHeader";
import type { ActionScope } from "./actionScope";
import { resolveSelectorTargetInFrames } from "./frameTools";
import {
  clickButtonBadge,
  dispatchMouseClick,
  formatClickActionVerb,
  normalizeClickOptions,
} from "./inputClickOptions";
import { invokePageFn } from "./pageEval";
import type { PageRef } from "./pageRef";
import type { ExecutionContext } from "./sessionGate";
import { textResult, type PageToolResult } from "./toolResult";

export interface HitTestResult {
  kind: "cs-hit-test";
  found: boolean;
  hit: string;
  tag?: string;
  id?: string;
  classes?: string[];
  isOverlay: boolean;
  matchesExpected?: boolean;
  expectedSelector?: string;
  invalidSelector?: boolean;
}

const HIT_TEST_PROBE_FN = `function(px, py, expectSel){
  const chain = [];
  let doc = document;
  let cx = px;
  let cy = py;
  let el = null;
  for (let depth = 0; depth < 6 && doc && typeof doc.elementFromPoint === 'function'; depth++) {
    let cur = doc.elementFromPoint(cx, cy);
    if (!cur) break;
    chain.push(cur);
    while (cur && cur.shadowRoot && typeof cur.shadowRoot.elementFromPoint === 'function') {
      const inner = cur.shadowRoot.elementFromPoint(cx, cy);
      if (!inner || inner === cur) break;
      cur = inner;
      chain.push(cur);
    }
    el = cur;
    if (cur && cur.tagName && String(cur.tagName).toUpperCase() === 'IFRAME') {
      try {
        const subDoc = cur.contentDocument;
        if (subDoc && typeof cur.getBoundingClientRect === 'function') {
          const r = cur.getBoundingClientRect();
          const w = doc.defaultView;
          const cs = w && typeof w.getComputedStyle === 'function' ? w.getComputedStyle(cur) : null;
          const bl = cs ? parseFloat(cs.borderLeftWidth) || 0 : 0;
          const bt = cs ? parseFloat(cs.borderTopWidth) || 0 : 0;
          const pl = cs ? parseFloat(cs.paddingLeft) || 0 : 0;
          const pt = cs ? parseFloat(cs.paddingTop) || 0 : 0;
          cx = cx - r.left - bl - pl;
          cy = cy - r.top - bt - pt;
          doc = subDoc;
          continue;
        }
      } catch {
        // cross-origin iframe
      }
    }
    break;
  }
  if (!el) {
    return {
      kind: 'cs-hit-test',
      found: false,
      hit: 'NONE',
      isOverlay: false,
      ...(expectSel ? { expectedSelector: expectSel, matchesExpected: false } : {}),
    };
  }
  const tag = (el.tagName || 'UNKNOWN').toUpperCase();
  const id = el.id ? String(el.id) : undefined;
  const classes = typeof el.className === 'string' && el.className.trim()
    ? el.className.trim().split(/\\s+/).slice(0, 4)
    : [];
  const hit = tag + (id ? '#' + id : '') + (classes.length ? '.' + classes.slice(0, 2).join('.') : '');
  const overlayRe = /\\b(overlay|backdrop|modal-mask|el-overlay|ant-modal-mask|v-modal|drawer-mask)\\b/i;
  let isOverlay = overlayRe.test((el.className || '') + ' ' + (el.id || ''));
  if (!isOverlay && el.getAttribute && el.getAttribute('role') === 'dialog') {
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (rect && rect.width >= (window.innerWidth || 0) * 0.9 && rect.height >= (window.innerHeight || 0) * 0.9) {
      isOverlay = true;
    }
  }
  let matchesExpected;
  let invalidSelector;
  if (expectSel) {
    try {
      matchesExpected = chain.some((node) =>
        Boolean((node.matches && node.matches(expectSel)) || (node.closest && node.closest(expectSel))),
      );
    } catch {
      matchesExpected = false;
      invalidSelector = true;
    }
  }
  return {
    kind: 'cs-hit-test',
    found: true,
    hit,
    tag,
    ...(id ? { id } : {}),
    ...(classes.length ? { classes } : {}),
    isOverlay,
    ...(expectSel ? { expectedSelector: expectSel, matchesExpected } : {}),
    ...(invalidSelector ? { invalidSelector: true } : {}),
  };
}`;

export async function probePointHit(
  target: Page | Frame,
  x: number,
  y: number,
  expectSelector?: string,
): Promise<HitTestResult | undefined> {
  try {
    const res = await withTimeout(
      invokePageFn<unknown>(target, HIT_TEST_PROBE_FN, x, y, expectSelector ?? null),
      1_500,
      "",
    ).catch(() => undefined);
    if (!res || typeof res !== "object" || (res as { kind?: unknown }).kind !== "cs-hit-test") {
      return undefined;
    }
    return res as HitTestResult;
  } catch {
    return undefined;
  }
}

export function buildHitTestUnavailableError(opts: {
  expectedSelector: string;
  cssPoint: { x: number; y: number };
  pageId?: string;
  pageUrl: string;
}): string {
  return JSON.stringify({
    ok: false,
    errorCode: "HIT_TEST_UNAVAILABLE",
    expectedSelector: opts.expectedSelector,
    cssPoint: { x: Math.round(opts.cssPoint.x), y: Math.round(opts.cssPoint.y) },
    ...(opts.pageId ? { pageId: opts.pageId } : {}),
    url: sanitizeTargetUrl(opts.pageUrl),
    error: L(
      `点击拦截：无法完成对坐标 (${Math.round(opts.cssPoint.x)},${Math.round(opts.cssPoint.y)}) 的命中校验（目标页探测超时或不可达），已按 fail-closed 拒绝点击 ${opts.expectedSelector}`,
      `Click blocked: hit-test probe failed or timed out at (${Math.round(opts.cssPoint.x)},${Math.round(opts.cssPoint.y)}); refused to click ${opts.expectedSelector} fail-closed`,
    ),
  });
}

export function buildClickTargetMismatchError(opts: {
  expectedSelector: string;
  hitResult: HitTestResult;
  cssPoint: { x: number; y: number };
  pageId?: string;
  pageUrl: string;
}): string {
  return JSON.stringify({
    ok: false,
    errorCode: "CLICK_TARGET_MISMATCH",
    expectedSelector: opts.expectedSelector,
    hit: opts.hitResult.hit,
    isOverlay: opts.hitResult.isOverlay,
    ...(opts.hitResult.invalidSelector ? { invalidSelector: true } : {}),
    cssPoint: { x: Math.round(opts.cssPoint.x), y: Math.round(opts.cssPoint.y) },
    ...(opts.pageId ? { pageId: opts.pageId } : {}),
    url: sanitizeTargetUrl(opts.pageUrl),
    error: L(
      `点击拦截：坐标 (${Math.round(opts.cssPoint.x)},${Math.round(opts.cssPoint.y)}) 实际命中 ${opts.hitResult.hit}${opts.hitResult.isOverlay ? "（遮罩层）" : ""}，不匹配期望选择器 ${opts.expectedSelector}`,
      `Click blocked: coordinates (${Math.round(opts.cssPoint.x)},${Math.round(opts.cssPoint.y)}) hit ${opts.hitResult.hit}${opts.hitResult.isOverlay ? " (overlay)" : ""}, which does not match expected selector ${opts.expectedSelector}`,
    ),
  });
}

export function formatClickHitEcho(
  hitResult: HitTestResult | undefined,
  cssX: number,
  cssY: number,
  sourceSpace: "shot" | "css",
  action: "click" | "hover" = "click",
): string {
  const unavailableWarn = !hitResult
    ? L(` [warning: hit-test unavailable; ${action} was not hit-verified]`, ` [warning: hit-test unavailable; ${action} was not hit-verified]`)
    : "";
  const overlayWarn = hitResult?.isOverlay
    ? L(" [warning: hit overlay/backdrop]", " [warning: hit overlay/backdrop]")
    : "";
  const hit = hitResult?.hit ?? "UNAVAILABLE";
  return ` [hit=${hit} css=(${Math.round(cssX)},${Math.round(cssY)}) space=css sourceSpace=${sourceSpace}]${unavailableWarn}${overlayWarn}`;
}

export interface CssViewportSize {
  width: number;
  height: number;
}

/** 顶层 CSS 视口探针，可供 click/hover 等坐标动作复用；鼠标坐标不转换成帧 local。 */
export async function probeTopLevelCssViewport(page: Page): Promise<CssViewportSize | undefined> {
  const probed = await withTimeout(
    invokePageFn<unknown>(page, "() => ({ width: window.innerWidth, height: window.innerHeight })"),
    1_500,
    "",
  ).catch(() => undefined);
  if (probed && typeof probed === "object") {
    const rec = probed as { width?: unknown; height?: unknown };
    if (typeof rec.width === "number" && typeof rec.height === "number") {
      return { width: rec.width, height: rec.height };
    }
  }
  const fallback = typeof page.viewportSize === "function" ? page.viewportSize() : null;
  return fallback ? { width: fallback.width, height: fallback.height } : undefined;
}

function buildClickViewportError(
  reason: "invalid-coordinates" | "viewport-unavailable" | "zero-viewport" | "outside-viewport",
  point: { x: number; y: number },
  viewport?: CssViewportSize,
): string {
  return JSON.stringify({
    ok: false,
    errorCode: "INVALID_CLICK_COORDINATES",
    reason,
    cssPoint: point,
    space: "css",
    ...(viewport ? { viewport } : {}),
    error: L(
      `点击坐标校验失败（${reason}）；请提供有限坐标并在非零视口内点击，必要时先 show_page / set_viewport`,
      `Click coordinate validation failed (${reason}); use finite coordinates inside a non-zero viewport, and call show_page / set_viewport if needed`,
    ),
  });
}

export interface ClickAtToolHost {
  pageIdOf: (page: Page) => string | undefined;
  pointerCoords: (ref: PageRef, args: Record<string, unknown>) => { x: number; y: number };
  beginScope: (ref: PageRef, page: Page, includeSnapshot: boolean) => ActionScope;
  scoped: (
    ref: PageRef,
    scope: ActionScope,
    execution: ExecutionContext,
    action: () => Promise<string | undefined>,
  ) => Promise<string | undefined>;
  outcomeSuffix: (scope: ActionScope) => string;
  targetTagOf: (page: Page) => string;
  maybeAppendSnapshot: (ref: PageRef, page: Page, base: string, args: Record<string, unknown>) => Promise<string>;
}

/** `click_at` 统一执行：坐标/锚点解析 → 点击前 Shadow-DOM `elementFromPoint` 命中验证 → 点击 → `[hit=...]` 回显。 */
export async function runClickAtTool(
  h: ClickAtToolHost,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  execution: ExecutionContext,
): Promise<PageToolResult> {
  const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
  const clickOpts = normalizeClickOptions(args);
  const expectSelector =
    typeof args.expectSelector === "string" && args.expectSelector.trim()
      ? args.expectSelector.trim()
      : undefined;
  const sourceSpace = args.space === "css" ? "css" : "shot";
  const pageId = h.pageIdOf(page);
  const scope = h.beginScope(ref, page, isIncludeSnapshotRequested(args.includeSnapshot));
  const clickPoint = (x: number, y: number): Promise<void> =>
    dispatchMouseClick(page.mouse, x, y, clickOpts);
  let hitResult: HitTestResult | undefined;
  let targetX = 0;
  let targetY = 0;
  const err = await h.scoped(ref, scope, execution, async (): Promise<string | undefined> => {
    let targetFrame: Frame | undefined;
    let frameLocalX: number | undefined;
    let frameLocalY: number | undefined;
    if (selector) {
      const offsetX = typeof args.offsetX === "number" ? args.offsetX : undefined;
      const offsetY = typeof args.offsetY === "number" ? args.offsetY : undefined;
      const pt = await resolveSelectorTargetInFrames(page, selector, offsetX, offsetY);
      if (!pt)
        return L(
          `未找到选择器元素或元素无坐标：${selector}`,
          `Element not found or has no bounding box: ${selector}`,
        );
      if ("error" in pt) return `${selector}: ${pt.error}`;
      targetX = pt.x;
      targetY = pt.y;
      targetFrame = pt.targetFrame;
      frameLocalX = pt.frameLocalX;
      frameLocalY = pt.frameLocalY;
    } else {
      if (typeof args.x !== "number" || !Number.isFinite(args.x) || typeof args.y !== "number" || !Number.isFinite(args.y)) {
        return buildClickViewportError("invalid-coordinates", { x: Number(args.x), y: Number(args.y) });
      }
      const point = h.pointerCoords(ref, args);
      targetX = point.x;
      targetY = point.y;
      if (!Number.isFinite(targetX) || !Number.isFinite(targetY)) {
        return buildClickViewportError("invalid-coordinates", { x: targetX, y: targetY });
      }
    }
    const frameSelectorLeaf =
      selector && selector.includes(">>") ? selector.split(">>").pop()?.trim() || expectSelector : expectSelector;
    hitResult = await probePointHit(page, targetX, targetY, expectSelector);
    if (
      targetFrame &&
      typeof frameLocalX === "number" &&
      typeof frameLocalY === "number" &&
      hitResult?.tag === "IFRAME" &&
      !hitResult.isOverlay &&
      hitResult.matchesExpected !== true
    ) {
      const innerHit = await probePointHit(targetFrame, frameLocalX, frameLocalY, frameSelectorLeaf);
      if (innerHit) hitResult = innerHit;
    }
    if (expectSelector) {
      if (!hitResult) {
        return buildHitTestUnavailableError({
          expectedSelector: expectSelector,
          cssPoint: { x: targetX, y: targetY },
          pageId,
          pageUrl: typeof page.url === "function" ? page.url() : "",
        });
      }
      if (hitResult.matchesExpected !== true) {
        return buildClickTargetMismatchError({
          expectedSelector: expectSelector,
          hitResult,
          cssPoint: { x: targetX, y: targetY },
          pageId,
          pageUrl: typeof page.url === "function" ? page.url() : "",
        });
      }
    }
    if (!selector) {
      const viewport = await probeTopLevelCssViewport(page);
      if (!viewport || !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height)) {
        return buildClickViewportError("viewport-unavailable", { x: targetX, y: targetY }, viewport);
      }
      if (viewport.width <= 0 || viewport.height <= 0) {
        return buildClickViewportError("zero-viewport", { x: targetX, y: targetY }, viewport);
      }
      if (targetX < 0 || targetY < 0 || targetX > viewport.width || targetY > viewport.height) {
        return buildClickViewportError("outside-viewport", { x: targetX, y: targetY }, viewport);
      }
    }
    await clickPoint(targetX, targetY);
    return undefined;
  });
  if (err && !scope.outcome.dialogOpen) {
    return textResult(err.startsWith("{") ? err : err + h.outcomeSuffix(scope), true);
  }
  const hitEcho = formatClickHitEcho(hitResult, targetX, targetY, sourceSpace);
  const verb = formatClickActionVerb(clickOpts);
  const badge = clickButtonBadge(clickOpts);
  const prefix = selector
    ? L(
        `${verb}元素 ${truncate(selector, 80, mainLang())} 锚点${badge}`,
        `${verb} element ${truncate(selector, 80, mainLang())} anchor${badge}`,
      )
    : L(
        `${verb}坐标 (${args.x},${args.y})${badge}`,
        `${verb} coordinates (${args.x},${args.y})${badge}`,
      );
  const base = prefix + hitEcho + h.outcomeSuffix(scope) + h.targetTagOf(scope.activePage);
  return textResult(await h.maybeAppendSnapshot(ref, scope.activePage, base, args));
}
