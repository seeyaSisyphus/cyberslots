/**
 * scrollPageTool —— `scroll_page` 默认模式内层容器自动探测与 `evaluate_script` 结构化落盘辅助（契约 448 叶子）。
 */

import type { Frame, Page } from "playwright-core";

import { pathBaseName } from "@shared/remote";
import { cutText } from "@shared/text";

import { L, truncateMain } from "../i18n";
import { buildTargetIdentity, formatTargetTag, sanitizeTargetTitle } from "./actionTargetEcho";
import { BUDGET } from "./budget";
import { computeFrameViewportOffset, probeFrameForSelector } from "./frameTools";
import { invokePageFn } from "./pageEval";
import { writePayloadFile, type PayloadWriter } from "./payloadSpill";
import { textResult, type PageToolResult } from "./toolResult";

let scrollProbeSeq = 0;

export interface ScrollPageToolHost {
  scoped: <T>(action: () => Promise<T>) => Promise<T>;
  outcomeSuffix: () => string;
  maybeAppendSnapshot: (base: string, args: Record<string, unknown>) => Promise<string>;
  pageId?: string;
  pageTitle?: string;
}

interface ScrollProbeResult {
  ok: boolean;
  reason?: string;
  target?: "document" | "inner-container";
  selector?: string;
  autoDetected?: boolean;
  before?: { left: number; top: number };
  after?: { left: number; top: number };
  moved?: boolean;
  atEdge?: boolean;
  clientWidth?: number;
  clientHeight?: number;
  scrollWidth?: number;
  scrollHeight?: number;
}

function buildSelectorScrollScript(selector: string, dx: number, dy: number): string {
  return `(async () => {
    let el = null;
    try {
      el = document.querySelector(${JSON.stringify(selector)});
    } catch {
      return { ok: false, reason: "invalid-selector" };
    }
    if (!el) return { ok: false, reason: "selector-not-found" };
    const before = { left: el.scrollLeft, top: el.scrollTop };
    el.scrollTo({ left: before.left + ${dx}, top: before.top + ${dy}, behavior: "instant" });
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(undefined); } };
      setTimeout(fin, 34);
      requestAnimationFrame(fin);
    });
    const after = { left: el.scrollLeft, top: el.scrollTop };
    return {
      ok: true,
      selector: ${JSON.stringify(selector)},
      before,
      after,
      moved: before.left !== after.left || before.top !== after.top,
      atEdge: before.left === after.left && before.top === after.top,
      clientWidth: el.clientWidth,
      clientHeight: el.clientHeight,
      scrollWidth: el.scrollWidth,
      scrollHeight: el.scrollHeight,
    };
  })()`;
}

function buildPreAutoScrollScript(key: string, horizontal: boolean): string {
  return `(() => {
    const docEl = document.scrollingElement || document.documentElement || document.body;
    const vw = window.innerWidth || (docEl ? docEl.clientWidth : 0) || 0;
    const vh = window.innerHeight || (docEl ? docEl.clientHeight : 0) || 0;
    const docBefore = docEl
      ? {
          left: docEl.scrollLeft || 0,
          top: docEl.scrollTop || 0,
          clientWidth: docEl.clientWidth || vw,
          clientHeight: docEl.clientHeight || vh,
          scrollWidth: docEl.scrollWidth || vw,
          scrollHeight: docEl.scrollHeight || vh,
        }
      : { left: 0, top: 0, clientWidth: vw, clientHeight: vh, scrollWidth: vw, scrollHeight: vh };

    const isScrollable = (el) => {
      if (!el || el === document.documentElement || el === document.body || el === docEl) return false;
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden") return false;
      const ov = ${horizontal ? "st.overflowX" : "st.overflowY"};
      if (ov !== "auto" && ov !== "scroll" && ov !== "overlay") return false;
      const canScroll = ${horizontal ? "el.scrollWidth > el.clientWidth + 1" : "el.scrollHeight > el.clientHeight + 1"};
      if (!canScroll) return false;
      const r = el.getBoundingClientRect();
      return r.width > 20 && r.height > 20;
    };

    const describeSelector = (el) => {
      if (!el) return undefined;
      if (el.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(el.id)) return "#" + el.id;
      const tag = (el.tagName || "div").toLowerCase();
      const cls = typeof el.className === "string"
        ? el.className.trim().split(/\\s+/).filter((c) => c && /^[A-Za-z0-9_-]+$/.test(c)).slice(0, 2)
        : [];
      return cls.length ? tag + "." + cls.join(".") : tag;
    };

    let candidate = null;
    if (vw > 0 && vh > 0 && typeof document.elementFromPoint === "function") {
      let hit = document.elementFromPoint(Math.round(vw / 2), Math.round(vh / 2));
      while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
        const inner = hit.shadowRoot.elementFromPoint(Math.round(vw / 2), Math.round(vh / 2));
        if (!inner || inner === hit) break;
        hit = inner;
      }
      let cur = hit;
      while (cur) {
        if (isScrollable(cur)) {
          candidate = cur;
          break;
        }
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
    }

    if (!candidate) {
      let bestArea = 0;
      const visitRoot = (root) => {
        if (!root || !root.querySelectorAll) return;
        const nodes = root.querySelectorAll("*");
        for (let i = 0; i < nodes.length && i < 1500; i++) {
          const el = nodes[i];
          if (isScrollable(el)) {
            const r = el.getBoundingClientRect();
            const ix = vw > 0 ? Math.max(0, Math.min(vw, r.right) - Math.max(0, r.left)) : r.width;
            const iy = vh > 0 ? Math.max(0, Math.min(vh, r.bottom) - Math.max(0, r.top)) : r.height;
            const area = ix * iy;
            if (area > bestArea) {
              bestArea = area;
              candidate = el;
            }
          }
          if (el.shadowRoot) visitRoot(el.shadowRoot);
        }
      };
      visitRoot(document);
    }

    globalThis[${JSON.stringify(key)}] = {
      docBefore,
      innerEl: candidate,
      innerSelector: candidate ? describeSelector(candidate) : undefined,
      innerBefore: candidate ? { left: candidate.scrollLeft || 0, top: candidate.scrollTop || 0 } : undefined,
    };
    return { kind: "cs-scroll-pre", vw, vh };
  })()`;
}

function buildPostAutoScrollScript(key: string, dx: number, dy: number): string {
  return `(async () => {
    const saved = globalThis[${JSON.stringify(key)}];
    delete globalThis[${JSON.stringify(key)}];
    if (!saved) return null;
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(undefined); } };
      setTimeout(fin, 68);
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => requestAnimationFrame(fin));
      }
    });
    const docEl = document.scrollingElement || document.documentElement || document.body;
    const docBefore = saved.docBefore;
    const docAfter = docEl
      ? { left: docEl.scrollLeft || 0, top: docEl.scrollTop || 0 }
      : { left: 0, top: 0 };
    const docMoved = docAfter.left !== docBefore.left || docAfter.top !== docBefore.top;
    if (docMoved) {
      return {
        ok: true,
        target: "document",
        selector: "document",
        before: { left: docBefore.left, top: docBefore.top },
        after: docAfter,
        moved: true,
        atEdge: false,
        clientWidth: docBefore.clientWidth,
        clientHeight: docBefore.clientHeight,
        scrollWidth: docEl ? docEl.scrollWidth : docBefore.scrollWidth,
        scrollHeight: docEl ? docEl.scrollHeight : docBefore.scrollHeight,
      };
    }

    const inner = saved.innerEl;
    if (inner && inner.isConnected) {
      const before = saved.innerBefore || { left: 0, top: 0 };
      let after = { left: inner.scrollLeft || 0, top: inner.scrollTop || 0 };
      let autoDetected = false;
      if (after.left === before.left && after.top === before.top) {
        autoDetected = true;
        inner.scrollTo({ left: before.left + ${dx}, top: before.top + ${dy}, behavior: "instant" });
        await new Promise((resolve) => {
          let done = false;
          const fin = () => { if (!done) { done = true; resolve(undefined); } };
          setTimeout(fin, 34);
          requestAnimationFrame(fin);
        });
        after = { left: inner.scrollLeft || 0, top: inner.scrollTop || 0 };
      }
      const moved = before.left !== after.left || before.top !== after.top;
      return {
        ok: true,
        target: "inner-container",
        selector: saved.innerSelector || "inner",
        ...(autoDetected ? { autoDetected: true } : {}),
        before,
        after,
        moved,
        atEdge: !moved,
        clientWidth: inner.clientWidth,
        clientHeight: inner.clientHeight,
        scrollWidth: inner.scrollWidth,
        scrollHeight: inner.scrollHeight,
      };
    }

    return {
      ok: true,
      target: "document",
      selector: "document",
      before: { left: docBefore.left, top: docBefore.top },
      after: docAfter,
      moved: false,
      atEdge: true,
      clientWidth: docBefore.clientWidth,
      clientHeight: docBefore.clientHeight,
      scrollWidth: docEl ? docEl.scrollWidth : docBefore.scrollWidth,
      scrollHeight: docEl ? docEl.scrollHeight : docBefore.scrollHeight,
    };
  })()`;
}

interface InnerWheelBoxProbe {
  ok: boolean;
  inViewport?: boolean;
  cx?: number;
  cy?: number;
  before?: { left: number; top: number };
  clientWidth?: number;
  clientHeight?: number;
  scrollWidth?: number;
  scrollHeight?: number;
}

async function resolveScrollContainerTarget(
  page: Page,
  selector: string,
): Promise<{ target: Page | Frame; leafSelector: string; frameOffset: { x: number; y: number } }> {
  const hasFrames = selector.includes(">>") || (typeof page.frames === "function" && page.frames().length > 1);
  if (!hasFrames) return { target: page, leafSelector: selector, frameOffset: { x: 0, y: 0 } };
  const { frame, leafSelector } = await probeFrameForSelector(page, selector);
  if (!frame) return { target: page, leafSelector, frameOffset: { x: 0, y: 0 } };
  const fOff = (await computeFrameViewportOffset(page, frame)) ?? { x: 0, y: 0 };
  return { target: frame, leafSelector, frameOffset: fOff };
}

async function runSelectorScrollScoped(
  h: ScrollPageToolHost,
  page: Page,
  selector: string,
  dx: number,
  dy: number,
  trusted: boolean,
): Promise<(ScrollProbeResult & { method: "wheel" | "scrollTo"; wheelFallbackReason?: string; probeLost?: boolean }) | null> {
  return h.scoped(async () => {
    const { target, leafSelector, frameOffset } = await resolveScrollContainerTarget(page, selector);
    if (!trusted) {
      const probe = (await target.evaluate(buildSelectorScrollScript(leafSelector, dx, dy))) as ScrollProbeResult | null;
      return probe?.ok
        ? { target: "inner-container", method: "scrollTo", ...probe }
        : probe?.reason
          ? { ok: false, reason: probe.reason, target: "inner-container", method: "scrollTo", selector }
          : null;
    }
    const isChildFrame = target !== page;
    const mainVp =
      isChildFrame
        ? await invokePageFn<{ vw?: number; vh?: number }>(
            page,
            "() => ({ vw: window.innerWidth || 0, vh: window.innerHeight || 0 })",
          ).catch(() => ({ vw: 0, vh: 0 }))
        : { vw: 0, vh: 0 };
    const pre = (await invokePageFn<InnerWheelBoxProbe & { reason?: string }>(
      target,
      `(sel, ox, oy, mainVw, mainVh, disableLocalVp) => {
        let el = null;
        try { el = document.querySelector(sel); } catch { return { ok: false, reason: "invalid-selector" }; }
        if (!el) return { ok: false, reason: "selector-not-found" };
        const r = el.getBoundingClientRect();
        const vw = mainVw > 0 ? mainVw : disableLocalVp ? 0 : (window.innerWidth || 0);
        const vh = mainVh > 0 ? mainVh : disableLocalVp ? 0 : (window.innerHeight || 0);
        const left = r.left + ox;
        const top = r.top + oy;
        const right = r.right + ox;
        const bottom = r.bottom + oy;
        const ix0 = Math.max(0, left);
        const iy0 = Math.max(0, top);
        const ix1 = vw > 0 ? Math.min(vw, right) : right;
        const iy1 = vh > 0 ? Math.min(vh, bottom) : bottom;
        const inViewport = r.width > 0 && r.height > 0 && ix1 > ix0 && iy1 > iy0;
        return {
          ok: true,
          inViewport,
          cx: Math.round((ix0 + ix1) / 2),
          cy: Math.round((iy0 + iy1) / 2),
          before: { left: el.scrollLeft, top: el.scrollTop },
          clientWidth: el.clientWidth,
          clientHeight: el.clientHeight,
          scrollWidth: el.scrollWidth,
          scrollHeight: el.scrollHeight,
        };
      }`,
      leafSelector,
      frameOffset.x,
      frameOffset.y,
      typeof mainVp?.vw === "number" ? mainVp.vw : 0,
      typeof mainVp?.vh === "number" ? mainVp.vh : 0,
      isChildFrame,
    ).catch(() => null)) as (InnerWheelBoxProbe & { reason?: string }) | null;
    if (!pre?.ok) {
      return pre?.reason
        ? { ok: false, reason: pre.reason, target: "inner-container", method: "wheel", selector }
        : null;
    }
    if (!pre.inViewport || typeof pre.cx !== "number" || typeof pre.cy !== "number") {
      const fb = (await target.evaluate(buildSelectorScrollScript(leafSelector, dx, dy))) as ScrollProbeResult | null;
      return fb?.ok
        ? { target: "inner-container", method: "scrollTo", wheelFallbackReason: "offscreen", ...fb }
        : null;
    }
    const before = pre.before ?? { left: 0, top: 0 };
    await page.mouse.move(pre.cx, pre.cy);
    await page.mouse.wheel(dx, dy);
    const afterProbe = await invokePageFn<{
      after: { left: number; top: number };
      clientWidth: number;
      clientHeight: number;
      scrollWidth: number;
      scrollHeight: number;
    } | null>(
      target,
      `(sel) => new Promise((resolve) => {
        let done = false;
        const read = () => {
          if (done) return;
          done = true;
          const el = document.querySelector(sel);
          if (!el) return resolve(null);
          resolve({
            after: { left: el.scrollLeft, top: el.scrollTop },
            clientWidth: el.clientWidth,
            clientHeight: el.clientHeight,
            scrollWidth: el.scrollWidth,
            scrollHeight: el.scrollHeight,
          });
        };
        setTimeout(read, 68);
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => requestAnimationFrame(read));
        }
      })`,
      leafSelector,
    ).catch(() => null);
    if (!afterProbe) {
      return {
        ok: false,
        reason: "probe-lost",
        probeLost: true,
        target: "inner-container",
        method: "wheel",
        selector,
        before,
        moved: false,
        atEdge: false,
        clientWidth: pre.clientWidth,
        clientHeight: pre.clientHeight,
        scrollWidth: pre.scrollWidth,
        scrollHeight: pre.scrollHeight,
      };
    }
    const moved = before.left !== afterProbe.after.left || before.top !== afterProbe.after.top;
    return {
      ok: true,
      target: "inner-container",
      method: "wheel",
      selector,
      before,
      after: afterProbe.after,
      moved,
      atEdge: !moved,
      clientWidth: afterProbe.clientWidth,
      clientHeight: afterProbe.clientHeight,
      scrollWidth: afterProbe.scrollWidth,
      scrollHeight: afterProbe.scrollHeight,
    };
  });
}

export async function runScrollPageTool(
  h: ScrollPageToolHost,
  page: Page,
  args: Record<string, unknown>,
): Promise<PageToolResult> {
  const amount = typeof args.amount === "number" ? args.amount : 600;
  const dx = args.direction === "left" ? -amount : args.direction === "right" ? amount : 0;
  const dy = args.direction === "up" ? -amount : args.direction === "down" || !args.direction ? amount : 0;
  const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
  const target = buildTargetIdentity(page, h.pageId, h.pageTitle);
  const targetTag = formatTargetTag(target);
  const targetFields = {
    ...(target.pageId ? { pageId: target.pageId } : {}),
    ...(target.url ? { url: target.url } : {}),
    ...(target.title ? { title: target.title } : {}),
  };

  if (selector) {
    const res = await runSelectorScrollScoped(h, page, selector, dx, dy, args.trusted === true);
    if (!res) {
      return textResult(
        L(
          `未找到内层滚动容器：${selector}${h.outcomeSuffix()}`,
          `Inner scroll container not found: ${selector}${h.outcomeSuffix()}`,
        ) + targetTag,
        true,
      );
    }
    if (!res.ok && !res.probeLost) {
      const msg =
        res.reason === "invalid-selector"
          ? L(
              `无效的滚动容器选择器：${selector}${h.outcomeSuffix()}`,
              `Invalid scroll container selector: ${selector}${h.outcomeSuffix()}`,
            )
          : L(
              `未找到内层滚动容器：${selector}${h.outcomeSuffix()}`,
              `Inner scroll container not found: ${selector}${h.outcomeSuffix()}`,
            );
      return textResult(msg + targetTag, true);
    }
    const base = JSON.stringify({ ...res, ...targetFields }) + h.outcomeSuffix();
    return textResult(await h.maybeAppendSnapshot(base, args), !res.ok);
  }

  const key = `__csScrollProbe${++scrollProbeSeq}`;
  const horizontal = dx !== 0 && dy === 0;
  const result = await h.scoped(async (): Promise<ScrollProbeResult | undefined> => {
    const pre = (await page
      .evaluate(buildPreAutoScrollScript(key, horizontal))
      .catch(() => undefined)) as { kind?: string; vw?: number; vh?: number } | undefined;
    if (!pre || pre.kind !== "cs-scroll-pre") {
      await page.mouse.wheel(dx, dy);
      return undefined;
    }
    try {
      if (typeof pre.vw === "number" && pre.vw > 0 && typeof pre.vh === "number" && pre.vh > 0) {
        await page.mouse.move(Math.round(pre.vw / 2), Math.round(pre.vh / 2));
      }
      await page.mouse.wheel(dx, dy);
      const post = (await page
        .evaluate(buildPostAutoScrollScript(key, dx, dy))
        .catch(() => undefined)) as ScrollProbeResult | undefined;
      return post ?? undefined;
    } finally {
      void page.evaluate(`delete globalThis[${JSON.stringify(key)}]`).catch(() => undefined);
    }
  });

  if (!result) {
    const base =
      L(
        `已滚动 ${String(args.direction ?? "down")} ${amount}px`,
        `Scrolled ${String(args.direction ?? "down")} ${amount}px`,
      ) + h.outcomeSuffix() + targetTag;
    return textResult(await h.maybeAppendSnapshot(base, args));
  }
  const method = result.autoDetected ? "scrollTo" : "wheel";
  const safeTitle = sanitizeTargetTitle(h.pageTitle);
  const base =
    JSON.stringify({
      method,
      ...targetFields,
      ...(safeTitle && !targetFields.title ? { title: safeTitle } : {}),
      ...result,
    }) + h.outcomeSuffix();
  return textResult(await h.maybeAppendSnapshot(base, args));
}

/** 等待脚本销毁上下文后的迟到主帧导航或重载（覆盖 >100ms 路由跳转与 reload，不改变无导航子帧报错语义）。 */
export async function waitForLateEvalNavigation(
  page: Page,
  beforeUrl: string,
  graceMs = 500,
): Promise<boolean> {
  if (page.isClosed()) return false;
  if (page.url() !== beforeUrl) return true;
  const mainFrame = typeof page.mainFrame === "function" ? page.mainFrame() : undefined;
  return new Promise<boolean>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onNav = (frame: Frame): void => {
      if (mainFrame && frame !== mainFrame) return;
      cleanup();
      resolve(true);
    };
    const onReloadSignal = (): void => {
      cleanup();
      resolve(true);
    };
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      if (typeof page.off === "function") {
        page.off("framenavigated", onNav);
        page.off("domcontentloaded", onReloadSignal);
        page.off("load", onReloadSignal);
      }
    };
    if (typeof page.on === "function") {
      page.on("framenavigated", onNav);
      page.on("domcontentloaded", onReloadSignal);
      page.on("load", onReloadSignal);
    }
    timer = setTimeout(() => {
      cleanup();
      resolve(!page.isClosed() && page.url() !== beforeUrl);
    }, graceMs);
  });
}

function shrinkDomProbeJsonToBudget(
  text: string,
  maxChars: number,
  outcomeNote?: string,
): string {
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      return JSON.stringify({
        kind: "dom-probe",
        truncated: true,
        preview: cutText(text, Math.max(64, maxChars - 128)),
      });
    }
    if (outcomeNote) obj.outcomeNote = outcomeNote;
    const elements = Array.isArray(obj.elements) ? (obj.elements as unknown[]) : undefined;
    const errors = Array.isArray(obj.visibleErrors) ? (obj.visibleErrors as unknown[]) : undefined;
    const overflow = Array.isArray(obj.overflow) ? (obj.overflow as unknown[]) : undefined;
    let guard = 0;
    let out = JSON.stringify(obj);
    while (out.length > maxChars && guard++ < 300) {
      obj.truncated = true;
      obj.outputTruncated = true;
      if (elements && elements.length > 0) {
        elements.pop();
        obj.omittedElements = (typeof obj.omittedElements === "number" ? obj.omittedElements : 0) + 1;
      } else if (overflow && overflow.length > 0) {
        overflow.pop();
      } else if (errors && errors.length > 0) {
        errors.pop();
        obj.omittedErrors = (typeof obj.omittedErrors === "number" ? obj.omittedErrors : 0) + 1;
      } else if (typeof obj.title === "string" && obj.title.length > 40) {
        obj.title = cutText(obj.title, 40);
      } else if (typeof obj.url === "string" && obj.url.length > 80) {
        obj.url = cutText(obj.url, 80);
      } else if (obj.page && typeof obj.page === "object") {
        const p = obj.page as Record<string, unknown>;
        if (typeof p.title === "string" && p.title.length > 40) p.title = cutText(p.title, 40);
        else if (typeof p.url === "string" && p.url.length > 80) p.url = cutText(p.url, 80);
        else break;
      } else if (typeof obj.outcomeNote === "string" && obj.outcomeNote.length > 80) {
        obj.outcomeNote = cutText(obj.outcomeNote, 80);
      } else {
        break;
      }
      out = JSON.stringify(obj);
    }
    if (out.length <= maxChars) return out;
    return JSON.stringify({
      kind: "dom-probe",
      truncated: true,
      outputTruncated: true,
      ...(outcomeNote ? { outcomeNote: cutText(outcomeNote, 200) } : {}),
    });
  } catch {
    return JSON.stringify({
      kind: "dom-probe",
      truncated: true,
      preview: cutText(text, Math.max(64, maxChars - 128)),
    });
  }
}

function tryPrettyJson(text: string): string | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    const parsed = JSON.parse(text);
    if (parsed !== undefined) return JSON.stringify(parsed, null, 2);
  } catch {
    /* non-JSON text falls back cleanly */
  }
  return undefined;
}

/** `evaluate_script` 大返回值结构化落盘：支持 resultOffset/resultLimit 分片；超阈值合法 JSON 格式化为 .json 文件。 */
export function formatEvalResultText(
  sessionId: string,
  text: string,
  isDomProbe: boolean,
  outcomeSuffix = "",
  writer: PayloadWriter = writePayloadFile,
  pageId?: string,
  sliceOpts?: { resultOffset?: number; resultLimit?: number },
): string {
  const cleanNote = outcomeSuffix.replace(/^[；;\s]+/, "");
  if (isDomProbe) {
    if (!cleanNote && text.length <= BUDGET.evalResultMaxChars) {
      return text;
    }
    return shrinkDomProbeJsonToBudget(text, BUDGET.evalResultMaxChars, cleanNote || undefined);
  }
  if (sliceOpts && (sliceOpts.resultOffset !== undefined || sliceOpts.resultLimit !== undefined)) {
    const source = tryPrettyJson(text) ?? text;
    const offset = Math.max(0, Math.round(sliceOpts.resultOffset ?? 0));
    const limit = Math.max(1, Math.min(BUDGET.evalResultMaxChars, Math.round(sliceOpts.resultLimit ?? BUDGET.evalResultMaxChars)));
    const slice = source.slice(offset, offset + limit);
    const hasMore = offset + slice.length < source.length;
    return JSON.stringify({
      sliced: true,
      offset,
      limit,
      totalChars: source.length,
      hasMore,
      ...(hasMore ? { nextOffset: offset + slice.length } : {}),
      ...(pageId ? { pageId } : {}),
      ...(cleanNote ? { outcomeNote: cleanNote } : {}),
      slice,
    });
  }
  if (text.length <= BUDGET.evalResultMaxChars) {
    return truncateMain(text, BUDGET.evalResultMaxChars) + outcomeSuffix;
  }
  const prettyJson = tryPrettyJson(text);
  const spilledText = prettyJson ?? text;
  const spillOpts =
    prettyJson !== undefined || pageId
      ? { ...(prettyJson !== undefined ? { ext: "json" as const } : {}), ...(pageId ? { pageId } : {}) }
      : undefined;
  const filePath = writer(sessionId, "evaluate_script", spilledText, spillOpts);
  if (!filePath) {
    return truncateMain(text, BUDGET.evalResultMaxChars) + outcomeSuffix;
  }
  const preview = cutText(spilledText, Math.min(2_000, BUDGET.evalResultMaxChars - 600));
  return JSON.stringify({
    truncated: true,
    totalChars: spilledText.length,
    previewChars: preview.length,
    filePath,
    artifactId: pathBaseName(filePath),
    ...(pageId ? { pageId } : {}),
    preview,
    ...(cleanNote ? { outcomeNote: cleanNote } : {}),
    hint: L(
      "evaluate_script 返回值超出内联预算，完整内容已写入 filePath，请用文件读取工具按偏移读取",
      "evaluate_script return value exceeded inline budget; full content was written to filePath — inspect it with file reading tools",
    ),
  });
}
