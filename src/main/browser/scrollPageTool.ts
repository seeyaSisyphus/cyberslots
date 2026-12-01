/**
 * scrollPageTool —— `scroll_page` 默认模式内层容器自动探测与 `evaluate_script` 结构化落盘辅助（契约 448 叶子）。
 */

import type { Frame, Page } from "playwright-core";

import { pathBaseName } from "@shared/remote";
import { cutText } from "@shared/text";

import { L, truncateMain } from "../i18n";
import { BUDGET } from "./budget";
import { writePayloadFile, type PayloadWriter } from "./payloadSpill";
import { textResult, type PageToolResult } from "./toolResult";

let scrollProbeSeq = 0;

export interface ScrollPageToolHost {
  scoped: <T>(action: () => Promise<T>) => Promise<T>;
  outcomeSuffix: () => string;
  maybeAppendSnapshot: (base: string, args: Record<string, unknown>) => Promise<string>;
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
    const el = document.querySelector(${JSON.stringify(selector)});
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
            const area = r.width * r.height;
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

export async function runScrollPageTool(
  h: ScrollPageToolHost,
  page: Page,
  args: Record<string, unknown>,
): Promise<PageToolResult> {
  const amount = typeof args.amount === "number" ? args.amount : 600;
  const dx = args.direction === "left" ? -amount : args.direction === "right" ? amount : 0;
  const dy = args.direction === "up" ? -amount : args.direction === "down" || !args.direction ? amount : 0;
  const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;

  if (selector) {
    const probe = (await h.scoped(() =>
      page.evaluate(buildSelectorScrollScript(selector, dx, dy)),
    )) as ScrollProbeResult | null;
    if (!probe?.ok) {
      return textResult(
        L(
          `未找到内层滚动容器：${selector}${h.outcomeSuffix()}`,
          `Inner scroll container not found: ${selector}${h.outcomeSuffix()}`,
        ),
        true,
      );
    }
    const base = JSON.stringify({ target: "inner-container", ...probe }) + h.outcomeSuffix();
    return textResult(await h.maybeAppendSnapshot(base, args));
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
      ) + h.outcomeSuffix();
    return textResult(await h.maybeAppendSnapshot(base, args));
  }
  const base = JSON.stringify(result) + h.outcomeSuffix();
  return textResult(await h.maybeAppendSnapshot(base, args));
}

/** 等待脚本销毁上下文后的迟到主帧导航（覆盖 >100ms 路由跳转，不改变无导航子帧报错语义）。 */
export async function waitForLateEvalNavigation(
  page: Page,
  beforeUrl: string,
  graceMs = 200,
): Promise<boolean> {
  if (page.isClosed()) return false;
  if (page.url() !== beforeUrl) return true;
  const mainFrame = page.mainFrame();
  return new Promise<boolean>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onNav = (frame: Frame): void => {
      if (frame !== mainFrame) return;
      cleanup();
      resolve(true);
    };
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      page.off("framenavigated", onNav);
    };
    page.on("framenavigated", onNav);
    timer = setTimeout(() => {
      cleanup();
      resolve(!page.isClosed() && page.url() !== beforeUrl);
    }, graceMs);
  });
}

/** `evaluate_script` 大返回值结构化落盘：超出预算时完整写文件并返回合法 JSON `{ truncated: true, filePath, artifactId, preview }`。 */
export function formatEvalResultText(
  sessionId: string,
  text: string,
  isDomProbe: boolean,
  outcomeSuffix = "",
  writer: PayloadWriter = writePayloadFile,
): string {
  if (isDomProbe || text.length <= BUDGET.evalResultMaxChars) {
    return truncateMain(text, BUDGET.evalResultMaxChars) + outcomeSuffix;
  }
  const filePath = writer(sessionId, "evaluate_script", text);
  if (!filePath) {
    return truncateMain(text, BUDGET.evalResultMaxChars) + outcomeSuffix;
  }
  const preview = cutText(text, Math.min(2_000, BUDGET.evalResultMaxChars - 600));
  const cleanNote = outcomeSuffix.replace(/^[；;\s]+/, "");
  return JSON.stringify({
    truncated: true,
    totalChars: text.length,
    previewChars: preview.length,
    filePath,
    artifactId: pathBaseName(filePath),
    preview,
    ...(cleanNote ? { outcomeNote: cleanNote } : {}),
    hint: L(
      "evaluate_script 返回值超出内联预算，完整内容已写入 filePath，请用文件读取工具按偏移读取",
      "evaluate_script return value exceeded inline budget; full content was written to filePath — inspect it with file reading tools",
    ),
  });
}
