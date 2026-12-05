/**
 * dragHtml5 —— B-06 HTML5 原生拖拽（CDP `Input.setInterceptDrags` / `dispatchDragEvent`）与起止点 DOM 差异校验。
 *
 * 解决 Playwright `mouse.move -> down -> move -> up` 对 `draggable="true"` HTML5 DnD（不发 `dragstart`/`dragover`/`drop`）
 * 静默失效并伪报成功的问题。在 `FakePage`（evaluate 默认回 `undefined`）上 `probeDragEndpoints` 回 `undefined`，
 * 保持既有点对点鼠标拖拽路径完全兼容。
 */

import type { CDPSession, Page } from "playwright-core";

import { sleep, withTimeout } from "../util/async";
import { invokePageFn } from "./pageEval";

export interface DragRectSummary {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DragEndpointSnapshot {
  kind: "cs-drag-probe";
  srcFound: boolean;
  dstFound: boolean;
  isDraggable: boolean;
  srcTag?: string;
  dstTag?: string;
  srcParentChildCount?: number;
  dstChildCount?: number;
  srcRect?: DragRectSummary;
  dstRect?: DragRectSummary;
}

export interface DragDiffSummary {
  changed: boolean;
  srcParentChildCountBefore?: number;
  srcParentChildCountAfter?: number;
  dstChildCountBefore?: number;
  dstChildCountAfter?: number;
  srcMovedPx?: number;
}

const DRAG_PROBE_FN = `function(srcX, srcY, dstX, dstY){
  const deepHit = (px, py) => {
    let hit = document.elementFromPoint(px, py);
    while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
      const inner = hit.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const tagDesc = (el) => {
    if (!el || !el.tagName) return undefined;
    const tag = el.tagName.toLowerCase();
    const id = el.id ? '#' + el.id : '';
    return tag + id;
  };
  const rectOf = (el) => {
    if (!el || !el.getBoundingClientRect) return undefined;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  };
  const srcEl = deepHit(srcX, srcY);
  const dstEl = deepHit(dstX, dstY);
  let isDraggable = false;
  let cur = srcEl;
  for (let i = 0; i < 6 && cur; i++) {
    if (cur.draggable === true || (cur.getAttribute && cur.getAttribute('draggable') === 'true')) {
      isDraggable = true;
      break;
    }
    cur = cur.parentElement;
  }
  return {
    kind: 'cs-drag-probe',
    srcFound: Boolean(srcEl),
    dstFound: Boolean(dstEl),
    isDraggable,
    ...(srcEl ? { srcTag: tagDesc(srcEl), srcRect: rectOf(srcEl) } : {}),
    ...(dstEl ? { dstTag: tagDesc(dstEl), dstRect: rectOf(dstEl) } : {}),
    ...(srcEl && srcEl.parentElement && srcEl.parentElement.children ? { srcParentChildCount: srcEl.parentElement.children.length } : {}),
    ...(dstEl && dstEl.children ? { dstChildCount: dstEl.children.length } : {}),
  };
}`;

export async function probeDragEndpoints(
  page: Page,
  srcPt: { x: number; y: number },
  dstPt: { x: number; y: number },
): Promise<DragEndpointSnapshot | undefined> {
  try {
    const res = await withTimeout(
      invokePageFn<unknown>(page, DRAG_PROBE_FN, srcPt.x, srcPt.y, dstPt.x, dstPt.y),
      1_500,
      "",
    ).catch(() => undefined);
    if (!res || typeof res !== "object" || (res as { kind?: unknown }).kind !== "cs-drag-probe") {
      return undefined;
    }
    return res as DragEndpointSnapshot;
  } catch {
    return undefined;
  }
}

export function diffDragSnapshots(
  before: DragEndpointSnapshot | undefined,
  after: DragEndpointSnapshot | undefined,
): DragDiffSummary {
  if (!before || !after) return { changed: false };
  const srcCountChanged =
    before.srcParentChildCount !== undefined &&
    after.srcParentChildCount !== undefined &&
    before.srcParentChildCount !== after.srcParentChildCount;
  const dstCountChanged =
    before.dstChildCount !== undefined &&
    after.dstChildCount !== undefined &&
    before.dstChildCount !== after.dstChildCount;
  let srcMovedPx: number | undefined;
  if (before.srcRect && after.srcRect) {
    srcMovedPx = Math.round(
      Math.hypot(after.srcRect.x - before.srcRect.x, after.srcRect.y - before.srcRect.y),
    );
  }
  const rectMoved = srcMovedPx !== undefined && srcMovedPx > 2;
  const presenceChanged = before.srcFound !== after.srcFound;
  return {
    changed: srcCountChanged || dstCountChanged || rectMoved || presenceChanged,
    ...(before.srcParentChildCount !== undefined
      ? { srcParentChildCountBefore: before.srcParentChildCount }
      : {}),
    ...(after.srcParentChildCount !== undefined
      ? { srcParentChildCountAfter: after.srcParentChildCount }
      : {}),
    ...(before.dstChildCount !== undefined
      ? { dstChildCountBefore: before.dstChildCount }
      : {}),
    ...(after.dstChildCount !== undefined
      ? { dstChildCountAfter: after.dstChildCount }
      : {}),
    ...(srcMovedPx !== undefined ? { srcMovedPx } : {}),
  };
}

export async function runHtml5CdpDrag(
  page: Page,
  cdp: CDPSession,
  src: { x: number; y: number },
  dst: { x: number; y: number },
  steps: number,
): Promise<{ mode: "html5-cdp" | "pointer-fallback"; dragIntercepted: boolean }> {
  let interceptEnabled = false;
  let dragData: unknown;
  const onIntercept = (evt: unknown): void => {
    if (evt && typeof evt === "object" && "data" in evt) {
      dragData = (evt as { data?: unknown }).data;
    }
  };
  try {
    await cdp.send("Input.setInterceptDrags", { enabled: true });
    interceptEnabled = true;
    cdp.on?.("Input.dragIntercepted", onIntercept);
  } catch {
    // 不支持 Input.setInterceptDrags 时安全回落到指针拖拽。
    await page.mouse.move(src.x, src.y);
    await page.mouse.down();
    try {
      await page.mouse.move(dst.x, dst.y, { steps });
    } finally {
      await page.mouse.up().catch(() => undefined);
    }
    return { mode: "pointer-fallback", dragIntercepted: false };
  }

  try {
    await page.mouse.move(src.x, src.y);
    await page.mouse.down();
    const probeFractions = [0.08, 0.2, 0.4, 0.7, 1];
    for (const f of probeFractions) {
      if (dragData !== undefined) break;
      const mx = src.x + (dst.x - src.x) * f;
      const my = src.y + (dst.y - src.y) * f;
      await page.mouse.move(mx, my);
    }
    if (dragData === undefined) {
      await sleep(25);
    }
    if (dragData !== undefined) {
      await cdp.send("Input.dispatchDragEvent", {
        type: "dragEnter",
        x: dst.x,
        y: dst.y,
        data: dragData as never,
      });
      const overSteps = Math.max(1, Math.min(steps, 10));
      for (let i = 1; i < overSteps; i++) {
        const t = i / overSteps;
        await cdp.send("Input.dispatchDragEvent", {
          type: "dragOver",
          x: src.x + (dst.x - src.x) * t,
          y: src.y + (dst.y - src.y) * t,
          data: dragData as never,
        });
      }
      await cdp.send("Input.dispatchDragEvent", {
        type: "dragOver",
        x: dst.x,
        y: dst.y,
        data: dragData as never,
      });
      await cdp.send("Input.dispatchDragEvent", {
        type: "drop",
        x: dst.x,
        y: dst.y,
        data: dragData as never,
      });
      await page.mouse.up().catch(() => undefined);
      return { mode: "html5-cdp", dragIntercepted: true };
    }
    await page.mouse.move(dst.x, dst.y, { steps: Math.max(1, steps) });
    await page.mouse.up().catch(() => undefined);
    return { mode: "pointer-fallback", dragIntercepted: false };
  } finally {
    await page.mouse.up().catch(() => undefined);
    cdp.off?.("Input.dragIntercepted", onIntercept);
    if (interceptEnabled) {
      await cdp.send("Input.setInterceptDrags", { enabled: false }).catch(() => undefined);
    }
  }
}
