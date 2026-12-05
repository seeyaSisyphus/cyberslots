/**
 * pixelSample —— 截图等比缩放尺寸计算、Electron BGRA 位图像素采样与有限动画等待（B-09 / B-13）。
 *
 * 边界：零 electron 运行时依赖；网页内检测走 `./pageEval` 的 `invokePageFn`（契约 766）。
 */

import type { Page } from "playwright-core";

import { invokePageFn } from "./pageEval";

/** 内联返回给模型的截图长边上限（超出后等比缩小并同步 shotScale / shotClipMap）。 */
export const INLINE_PREVIEW_MAX_DIM = 1568;

export interface InlinePreviewSize {
  width: number;
  height: number;
  resized: boolean;
  scaleFactor: number;
}

export interface PixelSampleRequest {
  x: number;
  y: number;
}

export interface PixelSamplePointResult {
  x: number;
  y: number;
  inBounds: boolean;
  r?: number;
  g?: number;
  b?: number;
  a?: number;
  hex?: string;
  luma?: number;
}

export interface FiniteAnimationWaitResult {
  waitedMs: number;
  settled: boolean;
  totalCount: number;
  remainingFinite: number;
  skippedInfinite: number;
}

/** 计算等比缩放到 maxDim（默认 1568px）的目标尺寸；未超限返回 resized=false。 */
export function computeInlinePreviewSize(
  width: number,
  height: number,
  maxDim = INLINE_PREVIEW_MAX_DIM,
): InlinePreviewSize {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || !Number.isFinite(maxDim) || maxDim <= 0) {
    return { width, height, resized: false, scaleFactor: 1 };
  }
  const w = Math.round(width);
  const h = Math.round(height);
  const maxSide = Math.max(w, h);
  if (maxSide <= maxDim) {
    return { width: w, height: h, resized: false, scaleFactor: 1 };
  }
  const ratio = maxDim / maxSide;
  const outW = w >= h ? maxDim : Math.max(1, Math.round(w * ratio));
  const outH = h > w ? maxDim : Math.max(1, Math.round(h * ratio));
  return {
    width: outW,
    height: outH,
    resized: true,
    scaleFactor: outW / w,
  };
}

function toHexByte(n: number): string {
  return Math.max(0, Math.min(255, n & 0xff))
    .toString(16)
    .padStart(2, "0");
}

/**
 * 采样 Electron `nativeImage.toBitmap()` 返回的 BGRA 缓冲指定像素点。
 * 通道顺序：[B, G, R, A]（与 `visualDiffCore.ts` 一致）。
 */
export function sampleBgraBitmap(
  bmp: { width: number; height: number; data?: Uint8Array; bitmap?: Uint8Array },
  points: readonly PixelSampleRequest[],
): PixelSamplePointResult[] {
  const buf = bmp.bitmap ?? bmp.data;
  const w = bmp.width;
  const h = bmp.height;
  const out: PixelSamplePointResult[] = [];
  for (const pt of points) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      out.push({ x: pt.x, y: pt.y, inBounds: false });
      continue;
    }
    const px = Math.floor(pt.x);
    const py = Math.floor(pt.y);
    if (!buf || w <= 0 || h <= 0 || px < 0 || py < 0 || px >= w || py >= h) {
      out.push({ x: px, y: py, inBounds: false });
      continue;
    }
    const off = (py * w + px) * 4;
    if (off + 3 >= buf.byteLength) {
      out.push({ x: px, y: py, inBounds: false });
      continue;
    }
    const b = buf[off]!;
    const g = buf[off + 1]!;
    const r = buf[off + 2]!;
    const a = buf[off + 3]!;
    const luma = Math.round((0.299 * r + 0.587 * g + 0.114 * b) * 100) / 100;
    const hex = `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
    out.push({ x: px, y: py, inBounds: true, r, g, b, a, hex, luma });
  }
  return out;
}

const WAIT_FINITE_ANIMATIONS_FN = `async ({ budgetMs }) => {
  const start = Date.now();
  if (typeof document === "undefined" || typeof document.getAnimations !== "function") {
    return { waitedMs: 0, settled: true, totalCount: 0, remainingFinite: 0, skippedInfinite: 0 };
  }
  let anims = [];
  try {
    anims = document.getAnimations({ subtree: true }) || [];
  } catch {
    return { waitedMs: 0, settled: true, totalCount: 0, remainingFinite: 0, skippedInfinite: 0 };
  }
  let skippedInfinite = 0;
  const finitePromises = [];
  for (let i = 0; i < anims.length; i++) {
    const a = anims[i];
    if (!a) continue;
    let iterations = 1;
    let totalDuration = 0;
    try {
      const timing = a.effect && typeof a.effect.getComputedTiming === "function"
        ? a.effect.getComputedTiming()
        : null;
      if (timing) {
        if (timing.iterations === Infinity) {
          skippedInfinite++;
          continue;
        }
        if (typeof timing.duration === "string" || !Number.isFinite(timing.duration)) {
          totalDuration = 0;
        } else {
          totalDuration = Number(timing.duration) * (Number.isFinite(timing.iterations) ? timing.iterations : 1);
        }
      }
    } catch {
      /* ignore */
    }
    if (a.playState === "running" && a.finished && typeof a.finished.then === "function") {
      finitePromises.push(Promise.resolve(a.finished).catch(() => undefined));
    }
  }
  if (finitePromises.length === 0) {
    return {
      waitedMs: Date.now() - start,
      settled: true,
      totalCount: anims.length,
      remainingFinite: 0,
      skippedInfinite,
    };
  }
  let timer;
  const allDone = Promise.allSettled(finitePromises).then(() => true);
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(50, budgetMs));
  });
  const settled = await Promise.race([allDone, timedOut]);
  if (timer !== undefined) clearTimeout(timer);
  let remainingFinite = 0;
  if (!settled) {
    for (let i = 0; i < anims.length; i++) {
      const a = anims[i];
      if (!a || a.playState !== "running") continue;
      try {
        const timing = a.effect && typeof a.effect.getComputedTiming === "function"
          ? a.effect.getComputedTiming()
          : null;
        if (timing && timing.iterations === Infinity) continue;
      } catch {
        /* ignore */
      }
      remainingFinite++;
    }
  }
  return {
    waitedMs: Date.now() - start,
    settled: Boolean(settled),
    totalCount: anims.length,
    remainingFinite,
    skippedInfinite,
  };
}`;

/** 只读等待页面内正在运行的有限 Web Animations 完成（跳过无限循环动画），受 timeoutMs 上限保护。 */
export async function waitForFiniteAnimations(
  page: Page,
  timeoutMs = 1500,
): Promise<FiniteAnimationWaitResult> {
  const budgetMs = Math.max(50, Math.min(5000, Math.round(timeoutMs)));
  const res = await invokePageFn<FiniteAnimationWaitResult>(page, WAIT_FINITE_ANIMATIONS_FN, { budgetMs });
  if (res && typeof res === "object" && typeof res.settled === "boolean") {
    return res;
  }
  return { waitedMs: 0, settled: true, totalCount: 0, remainingFinite: 0, skippedInfinite: 0 };
}

/** 注入临时样式表抑制 CSS 动画、平滑滚动与光标闪烁；必须配对 `removeStabilizeStyle` 回收。 */
export async function applyStabilizeStyle(page: Page): Promise<boolean> {
  try {
    return (await page.evaluate(
      `(() => new Promise((resolveEval) => {
        const id = "data-cs-visual-stabilize";
        let style = document.querySelector('style[' + id + '="1"]');
        if (!style) {
          style = document.createElement("style");
          style.setAttribute(id, "1");
          style.textContent =
            "*, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important; transition-duration: 0s !important; transition-delay: 0s !important; scroll-behavior: auto !important; } * { caret-color: transparent !important; }";
          (document.head || document.documentElement)?.appendChild(style);
        }
        if (typeof window.requestAnimationFrame === "function") {
          window.requestAnimationFrame(() => resolveEval(true));
        } else {
          resolveEval(true);
        }
      }))()`,
    )) as boolean;
  } catch {
    await removeStabilizeStyle(page);
    return false;
  }
}

export async function removeStabilizeStyle(page: Page): Promise<void> {
  try {
    await page.evaluate(
      `(() => { document.querySelectorAll('style[data-cs-visual-stabilize="1"]').forEach((el) => el.remove()); })()`,
    );
  } catch {
    // 页面已关闭或切换时不阻断。
  }
}
