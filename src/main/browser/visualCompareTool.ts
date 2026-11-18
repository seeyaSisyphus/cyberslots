import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import type { Page } from "playwright-core";

import { redactUrlForTool } from "../util/urlRedact";
import { probePageEnvironment } from "./pageEnvironment";
import type { PageRef } from "./pageRef";
import type { CapturedImageResult, ScreenshotCaptureOptions } from "./screenshot";
import { validateTakeScreenshotArgs } from "./screenshotTool";
import { textResult, writeAtomicBinary, type PageToolResult } from "./toolResult";

export const VISUAL_COMPARE_MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const VISUAL_COMPARE_MAX_PIXELS = 4_194_304;

const VISUAL_COMPARE_ARG_KEYS = new Set([
  "baselinePath",
  "filePath",
  "threshold",
  "maxDiffRatio",
  "fullPage",
  "clip",
  "captureBeyondViewport",
  "fromSurface",
]);

export function validateVisualCompareArgs(args: Record<string, unknown>): string | undefined {
  const unknown = Object.keys(args).find((key) => !VISUAL_COMPARE_ARG_KEYS.has(key));
  if (unknown) return `visual_compare 不支持参数：${unknown}`;
  if (typeof args.baselinePath !== "string" || !args.baselinePath.trim()) return "visual_compare 需要非空 baselinePath";
  if (typeof args.filePath === "string" && args.filePath.trim() && !args.filePath.toLowerCase().endsWith(".png")) {
    return "visual_compare 的 diff filePath 必须使用 .png 后缀";
  }
  for (const key of ["threshold", "maxDiffRatio"] as const) {
    const value = args[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)) {
      return `visual_compare 的 ${key} 需为 0-1 之间的数字`;
    }
  }
  const basicError = validateTakeScreenshotArgs({ ...args, format: "png" });
  if (basicError) return basicError;
  if (args.clip && typeof args.clip === "object" && !Array.isArray(args.clip)) {
    const clip = args.clip as Record<string, unknown>;
    const scale = typeof clip.scale === "number" ? clip.scale : 1;
    const pixels = Number(clip.width) * Number(clip.height) * scale * scale;
    if (Number.isFinite(pixels) && pixels > VISUAL_COMPARE_MAX_PIXELS) {
      return `visual_compare 的 clip 像素 ${pixels} 超出 ${VISUAL_COMPARE_MAX_PIXELS} 上限`;
    }
  }
  return undefined;
}

export interface BitmapImage {
  width: number;
  height: number;
  bitmap: Buffer;
}

export interface VisualComparison {
  status: "match" | "different" | "dimension-mismatch";
  matched: boolean;
  width: number;
  height: number;
  totalPixels: number;
  diffPixels: number;
  diffRatio: number;
  diff?: BitmapImage;
}

export function compareVisualImages(
  baseline: BitmapImage,
  current: BitmapImage,
  threshold = 0.1,
  maxDiffRatio = 0,
): VisualComparison {
  if (baseline.width !== current.width || baseline.height !== current.height) {
    return {
      status: "dimension-mismatch",
      matched: false,
      width: current.width,
      height: current.height,
      totalPixels: 0,
      diffPixels: 0,
      diffRatio: 1,
    };
  }
  const totalPixels = baseline.width * baseline.height;
  if (!Number.isSafeInteger(totalPixels) || totalPixels <= 0 || totalPixels > VISUAL_COMPARE_MAX_PIXELS) {
    throw new Error(`IMAGE_TOO_LARGE: 图片像素 ${totalPixels} 超出 ${VISUAL_COMPARE_MAX_PIXELS} 上限`);
  }
  if (baseline.bitmap.length < totalPixels * 4 || current.bitmap.length < totalPixels * 4) {
    throw new Error("IMAGE_DECODE_FAILED: 位图长度与图片尺寸不一致");
  }
  const channelTolerance = Math.max(0, Math.min(1, threshold)) * 255;
  let diffPixels = 0;
  for (let i = 0; i < totalPixels * 4; i += 4) {
    const delta = Math.max(
      Math.abs(baseline.bitmap[i]! - current.bitmap[i]!),
      Math.abs(baseline.bitmap[i + 1]! - current.bitmap[i + 1]!),
      Math.abs(baseline.bitmap[i + 2]! - current.bitmap[i + 2]!),
      Math.abs(baseline.bitmap[i + 3]! - current.bitmap[i + 3]!),
    );
    if (delta > channelTolerance) diffPixels++;
  }
  const diffRatio = diffPixels / totalPixels;
  const matched = diffRatio <= Math.max(0, Math.min(1, maxDiffRatio));
  if (matched) {
    return {
      status: "match",
      matched: true,
      width: current.width,
      height: current.height,
      totalPixels,
      diffPixels,
      diffRatio,
    };
  }
  const diffBitmap = Buffer.allocUnsafe(totalPixels * 4);
  for (let i = 0; i < totalPixels * 4; i += 4) {
    const delta = Math.max(
      Math.abs(baseline.bitmap[i]! - current.bitmap[i]!),
      Math.abs(baseline.bitmap[i + 1]! - current.bitmap[i + 1]!),
      Math.abs(baseline.bitmap[i + 2]! - current.bitmap[i + 2]!),
      Math.abs(baseline.bitmap[i + 3]! - current.bitmap[i + 3]!),
    );
    if (delta > channelTolerance) {
      // Electron nativeImage.toBitmap() 在当前支持平台为 BGRA。
      diffBitmap[i] = 0;
      diffBitmap[i + 1] = 0;
      diffBitmap[i + 2] = 255;
      diffBitmap[i + 3] = 255;
    } else {
      const gray = Math.round(
        current.bitmap[i]! * 0.114 + current.bitmap[i + 1]! * 0.587 + current.bitmap[i + 2]! * 0.299,
      );
      diffBitmap[i] = gray;
      diffBitmap[i + 1] = gray;
      diffBitmap[i + 2] = gray;
      diffBitmap[i + 3] = current.bitmap[i + 3]!;
    }
  }
  return {
    status: "different",
    matched: false,
    width: current.width,
    height: current.height,
    totalPixels,
    diffPixels,
    diffRatio,
    diff: { width: current.width, height: current.height, bitmap: diffBitmap },
  };
}

export interface VisualCompareHost {
  captureImage(ref: PageRef, page: Page, opts?: ScreenshotCaptureOptions): Promise<CapturedImageResult>;
  decodeImage(buffer: Buffer): BitmapImage;
  encodePng(image: BitmapImage): Buffer;
  admitReadPath(sessionId: string, candidate: string): { ok: true; realPath: string } | { ok: false; reason: string };
  maxInlineChars: number;
}

function validateBitmapBuffer(buffer: Buffer, label: string): void {
  if (buffer.byteLength === 0) throw new Error(`${label}_EMPTY: 图片为空`);
  if (buffer.byteLength > VISUAL_COMPARE_MAX_IMAGE_BYTES) throw new Error(`${label}_TOO_LARGE: 图片超过 ${VISUAL_COMPARE_MAX_IMAGE_BYTES} 字节上限`);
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
  if (!verdict.ok) return textResult(`读取基线图片被拒绝（${verdict.reason}）`, true);
  if (approvedDiffPath && resolve(verdict.realPath) === resolve(approvedDiffPath)) {
    return textResult("visual_compare 的 filePath 不得与 baselinePath 相同，避免差异图覆盖基线", true);
  }
  let baselineBuffer: Buffer;
  try {
    const stats = statSync(verdict.realPath);
    if (!stats.isFile()) throw new Error("BASELINE_IMAGE_DECODE_FAILED: 基线不是普通文件");
    if (stats.size > VISUAL_COMPARE_MAX_IMAGE_BYTES) {
      throw new Error(`BASELINE_IMAGE_TOO_LARGE: 图片超过 ${VISUAL_COMPARE_MAX_IMAGE_BYTES} 字节上限`);
    }
    baselineBuffer = readFileSync(verdict.realPath);
    validateBitmapBuffer(baselineBuffer, "BASELINE_IMAGE");
  } catch (err) {
    return textResult(err instanceof Error ? err.message : String(err), true);
  }
  const captureOpts: ScreenshotCaptureOptions = {
    format: "png",
    ...(args.fullPage === true ? { fullPage: true } : {}),
    ...(args.clip ? { clip: args.clip as NonNullable<ScreenshotCaptureOptions["clip"]> } : {}),
    ...(typeof args.captureBeyondViewport === "boolean" ? { captureBeyondViewport: args.captureBeyondViewport } : {}),
    ...(typeof args.fromSurface === "boolean" ? { fromSurface: args.fromSurface } : {}),
  };
  let current: CapturedImageResult;
  let baseline: BitmapImage;
  let currentImage: BitmapImage;
  try {
    [baseline, current] = await Promise.all([
      Promise.resolve().then(() => h.decodeImage(baselineBuffer)),
      h.captureImage(ref, page, captureOpts),
    ]);
    validateBitmapBuffer(current.buffer, "CURRENT_IMAGE");
    currentImage = h.decodeImage(current.buffer);
  } catch (err) {
    return textResult(err instanceof Error ? err.message : String(err), true);
  }
  const threshold = typeof args.threshold === "number" ? args.threshold : 0.1;
  const maxDiffRatio = typeof args.maxDiffRatio === "number" ? args.maxDiffRatio : 0;
  let comparison: VisualComparison;
  try {
    comparison = compareVisualImages(baseline, currentImage, threshold, maxDiffRatio);
  } catch (err) {
    return textResult(err instanceof Error ? err.message : String(err), true);
  }
  const env = await probePageEnvironment(page);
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
  const payload = {
    ...comparison,
    diff: undefined,
    baseline: { width: baseline.width, height: baseline.height },
    current: { width: currentImage.width, height: currentImage.height },
    threshold,
    maxDiffRatio,
    url: redactUrlForTool(current.pageUrl ?? page.url()),
    ...(current.capturedAt !== undefined ? { capturedAt: current.capturedAt } : {}),
    surface: current.surface ?? ref.lastScreenshotSurface ?? "unknown",
    envProbeTiming: "after",
    ...(env ? { env } : {}),
    ...(env?.zeroViewport || (env?.readyState && env.readyState !== "complete")
      ? { evidenceWarnings: ["页面视口为 0 或尚未完成加载，当前视觉差异不能直接归因为产品缺陷"] }
      : {}),
    ...(diffPath ? { diffPath } : {}),
    ...(approvedDiffPath && comparison.matched
      ? { diffPathSkipped: "matched：本次未生成差异图，既有文件未改动" }
      : {}),
    ...(comparison.diff && !diffPath && !diffBase64 && !comparison.matched
      ? { diffOmitted: "diff 图片超过内联预算，请传 filePath 保存差异图" }
      : {}),
    interpretation: comparison.matched
      ? "当前页面与基线在阈值内一致"
      : comparison.status === "dimension-mismatch"
        ? "基线与当前图尺寸不同，未做拉伸或伪造像素对齐"
        : "存在视觉差异；红色像素为差异位置，需人工或 agent 复核是否为预期变更",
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
