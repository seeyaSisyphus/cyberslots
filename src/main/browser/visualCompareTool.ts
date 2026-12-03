import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import type { CDPSession, Page } from "playwright-core";

import { freshCaptureDiag, type BuiltinCaptureDiagnostics } from "../util/captureSurfacePolicy";
import { redactUrlForTool } from "../util/urlRedact";
import { markSkipErrorEnvProbe, probePageEnvironment } from "./pageEnvironment";
import type { PageRef } from "./pageRef";
import {
  classifyScreenshotError,
  type CapturedImageResult,
  type ScreenshotCaptureOptions,
} from "./screenshot";
import {
  buildScreenshotErrorPayload,
  classifyScreenshotMode,
  computeBufferMd5,
} from "./screenshotProvenance";
import {
  resolveSelectorElementClip,
  resolveUidElementClip,
  validateClipArg,
  validateTakeScreenshotArgs,
} from "./screenshotTool";
import { textResult, writeAtomicBinary, type PageToolResult } from "./toolResult";
import { L, mainLang } from "../i18n";
import {
  compareVisualImages,
  VISUAL_COMPARE_MAX_IMAGE_BYTES,
  VISUAL_COMPARE_MAX_PIXELS,
  type BitmapImage,
  type DiffRegionAttribution,
  type VisualCompareOptions,
  type VisualComparison,
  type VisualDiffRegion,
  type VisualMaskRect,
} from "./visualDiffEngine";

export {
  compareVisualImages,
  VISUAL_COMPARE_MAX_IMAGE_BYTES,
  VISUAL_COMPARE_MAX_PIXELS,
  type BitmapImage,
  type DiffRegionAttribution,
  type VisualCompareOptions,
  type VisualComparison,
  type VisualDiffRegion,
  type VisualMaskRect,
};

const MAX_MASK_ITEMS = 20;

const VISUAL_COMPARE_ARG_KEYS = new Set([
  "baselinePath",
  "filePath",
  "threshold",
  "maxDiffRatio",
  "fullPage",
  "clip",
  "uid",
  "selector",
  "ignoreAntialiasing",
  "mask",
  "stabilize",
  "captureBeyondViewport",
  "fromSurface",
]);

const MASK_ITEM_KEYS = new Set(["uid", "selector", "clip"]);

interface MaskArgItem {
  uid?: number;
  selector?: string;
  clip?: { x: number; y: number; width: number; height: number; scale?: number };
}

function validateMaskItem(raw: unknown, index: number): string | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return L(`visual_compare 的 mask[${index}] 需为对象`, `visual_compare mask[${index}] must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  const unknown = Object.keys(obj).find((key) => !MASK_ITEM_KEYS.has(key));
  if (unknown) {
    return L(`visual_compare 的 mask[${index}] 不支持字段：${unknown}`, `visual_compare mask[${index}] unsupported field: ${unknown}`);
  }

  let kinds = 0;
  if (obj.uid !== undefined) {
    kinds++;
    if (typeof obj.uid !== "number" || !Number.isInteger(obj.uid) || obj.uid < 1) {
      return L(`visual_compare 的 mask[${index}].uid 需为正整数`, `visual_compare mask[${index}].uid must be a positive integer`);
    }
  }
  if (obj.selector !== undefined) {
    kinds++;
    if (typeof obj.selector !== "string" || !obj.selector.trim()) {
      return L(`visual_compare 的 mask[${index}].selector 需为非空字符串`, `visual_compare mask[${index}].selector must be a non-empty string`);
    }
  }
  if (obj.clip !== undefined) {
    kinds++;
    const clipErr = validateClipArg(obj.clip);
    if (clipErr) return `mask[${index}]: ${clipErr}`;
  }
  if (kinds !== 1) {
    return L(
      `visual_compare 的 mask[${index}] 需且仅需指定 uid / selector / clip 之一`,
      `visual_compare mask[${index}] must specify exactly one of uid, selector, or clip`,
    );
  }
  return undefined;
}

export function validateVisualCompareArgs(args: Record<string, unknown>): string | undefined {
  const unknown = Object.keys(args).find((key) => !VISUAL_COMPARE_ARG_KEYS.has(key));
  if (unknown) return L(`visual_compare 不支持参数：${unknown}`, `visual_compare unsupported parameter: ${unknown}`);
  if (typeof args.baselinePath !== "string" || !args.baselinePath.trim()) {
    return L("visual_compare 需要非空 baselinePath", "visual_compare requires non-empty baselinePath");
  }
  if (typeof args.filePath === "string" && args.filePath.trim() && !args.filePath.toLowerCase().endsWith(".png")) {
    return L("visual_compare 的 diff filePath 必须使用 .png 后缀", "visual_compare diff filePath must end with .png");
  }
  for (const key of ["threshold", "maxDiffRatio"] as const) {
    const value = args[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)) {
      return L(`visual_compare 的 ${key} 需为 0-1 之间的数字`, `visual_compare ${key} must be a number between 0 and 1`);
    }
  }
  if (args.selector !== undefined && (typeof args.selector !== "string" || !args.selector.trim())) {
    return L("visual_compare 的 selector 需为非空字符串", "visual_compare selector must be a non-empty string");
  }
  if (args.selector !== undefined && args.uid !== undefined) {
    return L("selector 与 uid 不能同时使用", "selector and uid cannot be used together");
  }
  if (args.selector !== undefined && args.fullPage === true) {
    return L("selector 与 fullPage 不能同时使用", "selector and fullPage cannot be used together");
  }
  if (args.selector !== undefined && args.clip !== undefined) {
    return L("selector 与 clip 不能同时使用", "selector and clip cannot be used together");
  }
  if (args.ignoreAntialiasing !== undefined && typeof args.ignoreAntialiasing !== "boolean") {
    return L("ignoreAntialiasing 需为布尔值", "ignoreAntialiasing must be a boolean");
  }
  if (args.stabilize !== undefined && typeof args.stabilize !== "boolean") {
    return L("stabilize 需为布尔值", "stabilize must be a boolean");
  }
  if (args.mask !== undefined) {
    if (!Array.isArray(args.mask)) return L("visual_compare 的 mask 需为数组", "visual_compare mask must be an array");
    if (args.mask.length > MAX_MASK_ITEMS) {
      return L(`visual_compare 的 mask 最多支持 ${MAX_MASK_ITEMS} 项`, `visual_compare mask supports at most ${MAX_MASK_ITEMS} items`);
    }
    for (let i = 0; i < args.mask.length; i++) {
      const err = validateMaskItem(args.mask[i], i);
      if (err) return err;
    }
  }

  const basicError = validateTakeScreenshotArgs({ ...args, format: "png" });
  if (basicError) return basicError;
  if (args.clip && typeof args.clip === "object" && !Array.isArray(args.clip)) {
    const clip = args.clip as Record<string, unknown>;
    const scale = typeof clip.scale === "number" ? clip.scale : 1;
    const pixels = Number(clip.width) * Number(clip.height) * scale * scale;
    if (Number.isFinite(pixels) && pixels > VISUAL_COMPARE_MAX_PIXELS) {
      return L(
        `visual_compare 的 clip 像素 ${pixels} 超出 ${VISUAL_COMPARE_MAX_PIXELS} 上限`,
        `visual_compare clip pixels (${pixels}) exceed limit ${VISUAL_COMPARE_MAX_PIXELS}`,
      );
    }
  }
  return undefined;
}

export interface VisualCompareHost {
  captureImage(ref: PageRef, page: Page, opts?: ScreenshotCaptureOptions): Promise<CapturedImageResult>;
  decodeImage(buffer: Buffer): BitmapImage;
  encodePng(image: BitmapImage): Buffer;
  admitReadPath(sessionId: string, candidate: string): { ok: true; realPath: string } | { ok: false; reason: string };
  cdpSession?: (ref: PageRef, page: Page) => Promise<CDPSession>;
  maxInlineChars: number;
  pageIdOf?: (page: Page) => string | undefined;
  captureDiagnostics?: (ref: PageRef, page: Page) => BuiltinCaptureDiagnostics | undefined;
}

function validateBitmapBuffer(buffer: Buffer, label: string): void {
  if (buffer.byteLength === 0) throw new Error(L(`${label}_EMPTY: 图片为空`, `${label}_EMPTY: Image is empty`));
  if (buffer.byteLength > VISUAL_COMPARE_MAX_IMAGE_BYTES) {
    throw new Error(
      L(
        `${label}_TOO_LARGE: 图片超过 ${VISUAL_COMPARE_MAX_IMAGE_BYTES} 字节上限`,
        `${label}_TOO_LARGE: Image exceeds ${VISUAL_COMPARE_MAX_IMAGE_BYTES} byte limit`,
      ),
    );
  }
}

async function applyStabilizeStyle(page: Page): Promise<boolean> {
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

async function removeStabilizeStyle(page: Page): Promise<void> {
  try {
    await page.evaluate(
      `(() => { document.querySelectorAll('style[data-cs-visual-stabilize="1"]').forEach((el) => el.remove()); })()`,
    );
  } catch {
    // 页面已关闭或切换时不阻断。
  }
}

async function readScrollOffset(page: Page): Promise<{ scrollX: number; scrollY: number }> {
  try {
    const res = (await page.evaluate(
      `(() => ({ scrollX: window.scrollX || 0, scrollY: window.scrollY || 0 }))()`,
    )) as { scrollX?: number; scrollY?: number } | null;
    return {
      scrollX: typeof res?.scrollX === "number" && Number.isFinite(res.scrollX) ? res.scrollX : 0,
      scrollY: typeof res?.scrollY === "number" && Number.isFinite(res.scrollY) ? res.scrollY : 0,
    };
  } catch {
    return { scrollX: 0, scrollY: 0 };
  }
}

interface ResolvedClipInfo {
  clip: { x: number; y: number; width: number; height: number; scale?: number };
  beyondViewport: boolean;
}

async function resolveCssMaskRects(
  h: VisualCompareHost,
  ref: PageRef,
  page: Page,
  masks: readonly MaskArgItem[],
  fullPage: boolean,
  targetClip: ResolvedClipInfo | undefined,
): Promise<{ ok: true; rects: VisualMaskRect[] } | { ok: false; error: string }> {
  if (masks.length === 0) return { ok: true, rects: [] };

  let cdp: CDPSession | undefined;
  const needDocCoords = fullPage || Boolean(targetClip?.beyondViewport);
  const { scrollX, scrollY } = await readScrollOffset(page);

  const originX = targetClip ? targetClip.clip.x : 0;
  const originY = targetClip ? targetClip.clip.y : 0;

  const rects: VisualMaskRect[] = [];
  for (let i = 0; i < masks.length; i++) {
    const item = masks[i]!;
    if (typeof item.uid === "number") {
      if (!cdp) {
        if (!h.cdpSession) {
          return {
            ok: false,
            error: L(
              `visual_compare mask[${i}] 需要 cdpSession 以解析 uid`,
              `visual_compare mask[${i}] requires cdpSession to resolve uid`,
            ),
          };
        }
        cdp = await h.cdpSession(ref, page);
      }
      const probe = await resolveUidElementClip(cdp, ref, item.uid, { scrollIntoView: false });
      if (!probe.ok || !probe.clip) {
        return {
          ok: false,
          error: L(
            `mask[${i}] (uid=${item.uid}) 解析失败：${probe.reason ?? "元素不可见"}`,
            `mask[${i}] (uid=${item.uid}) resolution failed: ${probe.reason ?? "element not visible"}`,
          ),
        };
      }
      const mx = needDocCoords
        ? (probe.beyondViewport ? probe.clip.x : probe.clip.x + scrollX)
        : (probe.beyondViewport ? probe.clip.x - scrollX : probe.clip.x);
      const my = needDocCoords
        ? (probe.beyondViewport ? probe.clip.y : probe.clip.y + scrollY)
        : (probe.beyondViewport ? probe.clip.y - scrollY : probe.clip.y);
      rects.push({ x: mx - originX, y: my - originY, width: probe.clip.width, height: probe.clip.height });
      continue;
    }

    if (typeof item.selector === "string") {
      const probe = await resolveSelectorElementClip(page, item.selector, { scrollIntoView: false });
      if (!probe.ok || !probe.clip) {
        return {
          ok: false,
          error: L(
            `mask[${i}] (selector=${item.selector}) 解析失败：${probe.reason ?? "元素不可见"}`,
            `mask[${i}] (selector=${item.selector}) resolution failed: ${probe.reason ?? "element not visible"}`,
          ),
        };
      }
      const mx = needDocCoords
        ? (probe.beyondViewport ? probe.clip.x : probe.clip.x + scrollX)
        : (probe.beyondViewport ? probe.clip.x - scrollX : probe.clip.x);
      const my = needDocCoords
        ? (probe.beyondViewport ? probe.clip.y : probe.clip.y + scrollY)
        : (probe.beyondViewport ? probe.clip.y - scrollY : probe.clip.y);
      rects.push({ x: mx - originX, y: my - originY, width: probe.clip.width, height: probe.clip.height });
      continue;
    }

    if (item.clip) {
      // 用户传入的 clip mask 默认处于与待捕获坐标系一致的空间（若未裁剪则相对于视口/整页）。
      rects.push({
        x: item.clip.x - originX,
        y: item.clip.y - originY,
        width: item.clip.width,
        height: item.clip.height,
      });
    }
  }
  return { ok: true, rects };
}

export async function runVisualCompareTool(
  h: VisualCompareHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  approvedDiffPath?: string,
): Promise<PageToolResult> {
  const baselinePath = String(args.baselinePath ?? "").trim();
  const verdict = h.admitReadPath(sessionId, baselinePath);
  if (!verdict.ok) {
    return textResult(
      L(`读取基线图片被拒绝（${verdict.reason}）`, `Baseline image read denied (${verdict.reason})`),
      true,
    );
  }
  if (approvedDiffPath && resolve(verdict.realPath) === resolve(approvedDiffPath)) {
    return textResult(
      L(
        "visual_compare 的 filePath 不得与 baselinePath 相同，避免差异图覆盖基线",
        "visual_compare filePath must differ from baselinePath to avoid overwriting the baseline",
      ),
      true,
    );
  }
  let baselineBuffer: Buffer;
  try {
    const stats = statSync(verdict.realPath);
    if (!stats.isFile()) {
      throw new Error(
        L("BASELINE_IMAGE_DECODE_FAILED: 基线不是普通文件", "BASELINE_IMAGE_DECODE_FAILED: Baseline is not a regular file"),
      );
    }
    if (stats.size > VISUAL_COMPARE_MAX_IMAGE_BYTES) {
      throw new Error(
        L(
          `BASELINE_IMAGE_TOO_LARGE: 图片超过 ${VISUAL_COMPARE_MAX_IMAGE_BYTES} 字节上限`,
          `BASELINE_IMAGE_TOO_LARGE: Image exceeds ${VISUAL_COMPARE_MAX_IMAGE_BYTES} byte limit`,
        ),
      );
    }
    baselineBuffer = readFileSync(verdict.realPath);
    validateBitmapBuffer(baselineBuffer, "BASELINE_IMAGE");
  } catch (err) {
    return textResult(err instanceof Error ? err.message : String(err), true);
  }

  const fullPage = args.fullPage === true;
  let targetClip: ResolvedClipInfo | undefined = args.clip
    ? {
        clip: args.clip as { x: number; y: number; width: number; height: number; scale?: number },
        beyondViewport: args.captureBeyondViewport === true,
      }
    : undefined;
  let captureBeyondViewport =
    typeof args.captureBeyondViewport === "boolean" ? args.captureBeyondViewport : undefined;

  if (typeof args.uid === "number") {
    if (!h.cdpSession) {
      return textResult(
        L(
          "visual_compare 使用 uid 参数需要宿主提供 cdpSession",
          "visual_compare with uid requires host to provide cdpSession",
        ),
        true,
      );
    }
    const cdp = await h.cdpSession(ref, page);
    const probe = await resolveUidElementClip(cdp, ref, args.uid);
    if (!probe.ok || !probe.clip) {
      return textResult(
        JSON.stringify({
          errorCode: "INVALID_CLIP",
          error: L(
            `元素比对失败（uid=${args.uid}）：${probe.reason ?? "元素不可见或已卸载"}`,
            `Element compare failed (uid=${args.uid}): ${probe.reason ?? "element not visible or detached"}`,
          ),
        }),
        true,
      );
    }
    targetClip = { clip: probe.clip, beyondViewport: Boolean(probe.beyondViewport) };
    if (probe.beyondViewport && captureBeyondViewport === undefined) {
      captureBeyondViewport = true;
    }
  } else if (typeof args.selector === "string" && args.selector.trim()) {
    const probe = await resolveSelectorElementClip(page, args.selector.trim());
    if (!probe.ok || !probe.clip) {
      return textResult(
        JSON.stringify({
          errorCode: "INVALID_CLIP",
          error: L(
            `元素比对失败（selector=${args.selector.trim()}）：${probe.reason ?? "元素不可见或不存在"}`,
            `Element compare failed (selector=${args.selector.trim()}): ${probe.reason ?? "element not visible or not found"}`,
          ),
        }),
        true,
      );
    }
    targetClip = { clip: probe.clip, beyondViewport: Boolean(probe.beyondViewport) };
    if (probe.beyondViewport && captureBeyondViewport === undefined) {
      captureBeyondViewport = true;
    }
  }

  const masksInput = Array.isArray(args.mask) ? (args.mask as MaskArgItem[]) : [];
  let cssMaskRects: VisualMaskRect[] = [];
  if (masksInput.length > 0) {
    const maskRes = await resolveCssMaskRects(h, ref, page, masksInput, fullPage, targetClip);
    if (!maskRes.ok) {
      return textResult(JSON.stringify({ errorCode: "INVALID_MASK", error: maskRes.error }), true);
    }
    cssMaskRects = maskRes.rects;
  }

  const stabilize = args.stabilize === true;
  // 安全准则：稳定化绝不在 user tab 暂停 VirtualTime，仅使用可即时撤销的临时样式表。
  let stabilizedApplied = false;
  const captureOpts: ScreenshotCaptureOptions = {
    format: "png",
    ...(fullPage ? { fullPage: true } : {}),
    ...(targetClip ? { clip: targetClip.clip } : {}),
    ...(captureBeyondViewport !== undefined ? { captureBeyondViewport } : {}),
    ...(typeof args.fromSurface === "boolean" ? { fromSurface: args.fromSurface } : {}),
  };

  const pageId = h.pageIdOf?.(page);
  const builtinTargetId = ref.builtinPageMeta?.get(page)?.targetId;
  let baseline: BitmapImage;
  try {
    baseline = h.decodeImage(baselineBuffer);
  } catch (err) {
    return textResult(
      L(
        `基准图解码失败：${err instanceof Error ? err.message : String(err)}`,
        `Baseline image decode failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
      true,
    );
  }
  let current!: CapturedImageResult;
  let currentImage!: BitmapImage;
  let diag: BuiltinCaptureDiagnostics | undefined;
  let downgradeDetected = false;
  let captureErr: unknown;
  let hasCaptureErr = false;
  const attemptStartedAt = Date.now();
  try {
    if (stabilize) {
      stabilizedApplied = await applyStabilizeStyle(page);
    }
    current = await h.captureImage(ref, page, captureOpts);
    diag = freshCaptureDiag(h.captureDiagnostics?.(ref, page), attemptStartedAt);
    downgradeDetected =
      Boolean(fullPage || targetClip || captureBeyondViewport) &&
      Boolean(
        diag?.fallbackToViewportClip ||
          diag?.fullPageCompositeFailed ||
          (fullPage && diag?.fallbackMethod === "screencast"),
      );
    if (!downgradeDetected) {
      validateBitmapBuffer(current.buffer, "CURRENT_IMAGE");
      currentImage = h.decodeImage(current.buffer);
    }
  } catch (err) {
    captureErr = err;
    hasCaptureErr = true;
  } finally {
    if (stabilizedApplied) {
      await removeStabilizeStyle(page);
    }
  }
  if (hasCaptureErr) {
    const { code, message } = classifyScreenshotError(captureErr);
    const errDiag = freshCaptureDiag(h.captureDiagnostics?.(ref, page), attemptStartedAt);
    const env = await probePageEnvironment(page, { pageId, tabVisible: errDiag?.tabVisible });
    return markSkipErrorEnvProbe(
      textResult(
        JSON.stringify(
          buildScreenshotErrorPayload({
            code,
            message,
            pageId,
            targetId: builtinTargetId,
            url: typeof page.url === "function" ? page.url() : "",
            screenshotMode: classifyScreenshotMode(args, errDiag),
            env,
            diag: errDiag,
            captureFailed: true,
          }),
          null,
          2,
        ),
        true,
      ),
    );
  }
  if (downgradeDetected) {
    const envEarly = await probePageEnvironment(page, { pageId, tabVisible: diag?.tabVisible });
    return markSkipErrorEnvProbe(
      textResult(
        JSON.stringify(
          buildScreenshotErrorPayload({
            code: "CAPTURE_TIMEOUT",
            message: L(
              "CAPTURE_TIMEOUT: 整页或区域截图降级为视口裁剪，无法可靠作为 visual_compare 对照图",
              "CAPTURE_TIMEOUT: Full-page or clipped capture degraded to viewport clip; cannot reliably compare visually",
            ),
            pageId,
            targetId: builtinTargetId,
            url: current.pageUrl ?? (typeof page.url === "function" ? page.url() : ""),
            screenshotMode: classifyScreenshotMode(args, diag),
            env: envEarly,
            diag,
            captureFailed: true,
          }),
          null,
          2,
        ),
        true,
      ),
    );
  }

  const md5 = computeBufferMd5(current.buffer);
  const screenshotMode = classifyScreenshotMode(args, diag);
  const env = await probePageEnvironment(page, { pageId, tabVisible: diag?.tabVisible });
  const scaleX = targetClip
    ? currentImage.width / targetClip.clip.width
    : !fullPage && env?.innerWidth && env.innerWidth > 0
      ? currentImage.width / env.innerWidth
      : env?.devicePixelRatio && env.devicePixelRatio > 0
        ? env.devicePixelRatio
        : 1;
  const scaleY = targetClip
    ? currentImage.height / targetClip.clip.height
    : !fullPage && env?.innerHeight && env.innerHeight > 0
      ? currentImage.height / env.innerHeight
      : env?.devicePixelRatio && env.devicePixelRatio > 0
        ? env.devicePixelRatio
        : 1;

  const pixelMasks: VisualMaskRect[] | undefined =
    cssMaskRects.length > 0
      ? cssMaskRects.map((rect) => ({
          x: rect.x * scaleX,
          y: rect.y * scaleY,
          width: rect.width * scaleX,
          height: rect.height * scaleY,
        }))
      : undefined;

  const threshold = typeof args.threshold === "number" ? args.threshold : 0.1;
  const maxDiffRatio = typeof args.maxDiffRatio === "number" ? args.maxDiffRatio : 0;
  const ignoreAntialiasing = args.ignoreAntialiasing !== false;

  let comparison: VisualComparison;
  try {
    comparison = compareVisualImages(baseline, currentImage, {
      threshold,
      maxDiffRatio,
      ignoreAntialiasing,
      ...(pixelMasks ? { mask: pixelMasks } : {}),
      ...(ref.lastSnapshotBoxes ? { snapshotBoxes: ref.lastSnapshotBoxes } : {}),
      ...(targetClip ? { clipOffset: { x: targetClip.clip.x, y: targetClip.clip.y } } : {}),
      scaleX,
      scaleY,
      lang: mainLang(),
    });
  } catch (err) {
    return textResult(err instanceof Error ? err.message : String(err), true);
  }

  let diffPath: string | undefined;
  let diffBase64: string | undefined;
  if (comparison.diff && (approvedDiffPath || !comparison.matched)) {
    const encoded = h.encodePng(comparison.diff);
    if (approvedDiffPath) {
      writeAtomicBinary(approvedDiffPath, encoded);
      diffPath = approvedDiffPath;
    } else {
      const base64 = encoded.toString("base64");
      if (base64.length <= h.maxInlineChars) diffBase64 = base64;
    }
  }

  const provenance =
    diag?.fallbackMethod === "screencast"
      ? "cdp-screencast"
      : (current.provenance ?? ref.lastScreenshotProvenance);
  const payload = {
    ...comparison,
    diff: undefined,
    baseline: { width: baseline.width, height: baseline.height },
    current: { width: currentImage.width, height: currentImage.height },
    threshold,
    maxDiffRatio,
    ignoreAntialiasing,
    ...(stabilize ? { stabilized: stabilizedApplied } : {}),
    ...(targetClip && (typeof args.uid === "number" || typeof args.selector === "string")
      ? { elementClip: targetClip.clip }
      : {}),
    ...(pageId ? { pageId } : {}),
    ...(builtinTargetId ? { targetId: builtinTargetId } : {}),
    md5,
    screenshotMode,
    ...(diag?.fallbackFormatUsed
      ? { fallbackFrom: diag.fallbackFormatFrom ?? "png", fallbackFormat: diag.fallbackFormatUsed }
      : {}),
    ...(diag?.fallbackToViewportClip
      ? { fallbackToViewportClip: true, fullPageCompositeFailed: true }
      : {}),
    ...(diag?.fallbackMethod ? { fallbackMethod: diag.fallbackMethod } : {}),
    ...(diag?.hostLocked ? { hostLocked: true } : {}),
    url: redactUrlForTool(current.pageUrl ?? page.url()),
    ...(current.capturedAt !== undefined ? { capturedAt: current.capturedAt } : {}),
    surface: current.surface ?? ref.lastScreenshotSurface ?? "unknown",
    ...(provenance ? { provenance } : {}),
    envProbeTiming: "after",
    ...(env ? { env } : {}),
    ...(env?.zeroViewport || (env?.readyState && env.readyState !== "complete")
      ? {
          evidenceWarnings: [
            L(
              "页面视口为 0 或尚未完成加载，当前视觉差异不能直接归因为产品缺陷",
              "Page viewport is 0 or document load is incomplete; visual differences cannot be attributed to a UI defect yet",
            ),
          ],
        }
      : {}),
    ...(diffPath ? { diffPath } : {}),
    ...(approvedDiffPath && comparison.matched
      ? {
          diffPathSkipped: L(
            "matched：本次未生成差异图，既有文件未改动",
            "matched: no diff image generated; existing file unchanged",
          ),
        }
      : {}),
    ...(comparison.diff && !diffPath && !diffBase64 && !comparison.matched
      ? {
          diffOmitted: L(
            "diff 图片超过内联预算，请传 filePath 保存差异图",
            "Diff image exceeded inline budget; pass filePath to save it to disk",
          ),
        }
      : {}),
    interpretation: comparison.matched
      ? L("当前页面与基线在阈值内一致", "Current page matches baseline within threshold")
      : comparison.status === "dimension-mismatch"
        ? L(
            "基线与当前图尺寸不同，未做拉伸或伪造像素对齐",
            "Baseline and current images have different dimensions; no stretching or synthetic alignment performed",
          )
        : L(
            "存在视觉差异；红色像素为差异位置，可结合 diffRegions 定位到对应 UI 元素",
            "Visual differences detected; red pixels highlight diffs—use diffRegions to locate matching UI elements",
          ),
  };
  const text = JSON.stringify(payload, null, 2);
  if (diffBase64) {
    return {
      content: [
        { type: "image", data: diffBase64, mimeType: "image/png" },
        { type: "text", text },
      ],
    };
  }
  return textResult(text);
}
