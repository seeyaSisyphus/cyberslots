/**
 * screenshotProvenance —— 截图 MD5、白帧/陈旧帧识别、模式分类与结构化错误载荷生成（S-1 & S-13）。
 *
 * 边界：仅依赖 Node `node:crypto` 与纯类型，不引入 Electron / Playwright 运行时依赖。
 */

import { createHash } from "node:crypto";

import { L } from "../i18n";
import type { BuiltinCaptureDiagnostics } from "../util/captureSurfacePolicy";
export { fullPageCaptureGeometry } from "../util/captureSurfacePolicy";
export type { FullPageCaptureGeometry } from "../util/captureSurfacePolicy";
import { redactUrlForTool } from "../util/urlRedact";
import { buildErrorEnvelope } from "./errorEnvelope";
import type { PageEnvironment } from "./pageEnvironment";
import { textResult, type PageToolResult } from "./toolResult";
import type { ScreenshotErrorCode } from "./screenshot";

export type ScreenshotMode = "full" | "viewport" | "clip" | "element";

export interface ScreenshotProvenanceRecord {
  readonly targetKey: string;
  readonly md5: string;
  readonly domSignature?: string;
  readonly domSignatureComplete?: boolean;
  readonly domSignatureTruncated?: boolean;
  readonly screenshotMode?: ScreenshotMode;
  readonly format?: string;
  readonly url: string;
  readonly capturedAt: number;
}

/** 计算图像二进制字节流的 MD5 摘要，供同一目标跨次截图的一致性与陈旧帧比对。 */
export function computeBufferMd5(buf: Buffer): string {
  return createHash("md5").update(buf).digest("hex");
}

/** 按请求参数与降级诊断判定本次图像实际代表的捕获模式。 */
export function classifyScreenshotMode(
  args: Record<string, unknown>,
  diag?: BuiltinCaptureDiagnostics,
): ScreenshotMode {
  if (diag?.fallbackToViewportClip) return "clip";
  if (typeof args.uid === "number") return "element";
  if (args.clip !== undefined) return "clip";
  if (args.fullPage === true || args.captureBeyondViewport === true) return "full";
  return "viewport";
}

export interface ScreenshotSize {
  width: number;
  height: number;
}

export interface ScreenshotEvidenceScale {
  x: number;
  y: number;
  requested?: number;
}

export interface ScreenshotFrameCheck {
  status: "passed" | "failed" | "skipped" | "not-applicable";
  reason?: string;
  retried?: boolean;
}

export function markScreenshotCheckRetried(check: ScreenshotFrameCheck, retried: boolean): ScreenshotFrameCheck {
  return retried ? { ...check, retried: true } : check;
}

export function screenshotEvidenceScale(
  cssSize: ScreenshotSize | undefined,
  imageSize: ScreenshotSize | undefined,
  requested?: number,
): ScreenshotEvidenceScale | undefined {
  if (cssSize && imageSize && cssSize.width > 0 && cssSize.height > 0) {
    return {
      x: imageSize.width / cssSize.width,
      y: imageSize.height / cssSize.height,
      ...(requested !== undefined ? { requested } : {}),
    };
  }
  return requested !== undefined ? { x: requested, y: requested, requested } : undefined;
}

/** 判定 URL 是否属于空白或错误降级页（无有效业务文档内容）。 */
export function isDegradedScreenshotUrl(url: string): boolean {
  const trimmed = (url ?? "").trim().toLowerCase();
  return !trimmed || trimmed === "about:blank" || trimmed.startsWith("chrome-error://");
}

/**
 * 结合 DOM 统计判定当前文档是否真正空白/降级（消除 `blankDocument`/`env.degraded` 与 `blankFrame` 矛盾）：
 * - `chrome-error://` 恒为降级错误页（Chromium 错误页本身也含 DOM 文本）；
 * - 空 URL / `about:blank` 仅在缺乏可渲染 DOM 内容时判为降级，避免注入 HTML 的纯色/动态页被误标空白。
 */
export function isDegradedDocument(
  url: string,
  dom?: { domNodeCount?: number; bodyTextLength?: number; hasVisibleContent?: boolean },
): boolean {
  const trimmed = (url ?? "").trim().toLowerCase();
  if (trimmed.startsWith("chrome-error://")) return true;
  if (!trimmed || trimmed === "about:blank") {
    if (typeof dom?.hasVisibleContent === "boolean") {
      return !dom.hasVisibleContent;
    }
    const hasContent =
      typeof dom?.domNodeCount === "number" &&
      dom.domNodeCount > 0 &&
      typeof dom?.bodyTextLength === "number" &&
      dom.bodyTextLength > 0;
    return !hasContent;
  }
  return false;
}

/**
 * 检测解码后 RGBA 位图是否为纯色（纯白/纯黑等空帧）。
 * 容忍 JPEG 有损编码在 ±2 RGB 步长内的量化波动；
 * 先走 32×32 快速粗采样（常规有内容页毫秒内即早退），仅在粗采样全一致时补做精确像素扫描
 * （≤4K 逐像素步长 1），避免漏掉纯控件页（如仅含 `<input>` 的 1px 细边框）误报 BLANK_FRAME。
 */
export function isUniformColorBitmap(bmp: { width: number; height: number; data?: Uint8Array; bitmap?: Uint8Array }): boolean {
  const buf = bmp.bitmap ?? bmp.data;
  if (!buf) return false;
  const totalPixels = Math.min(bmp.width * bmp.height, Math.floor(buf.byteLength / 4));
  if (bmp.width <= 0 || bmp.height <= 0 || totalPixels <= 0) return true;
  const r0 = buf[0] ?? 0;
  const g0 = buf[1] ?? 0;
  const b0 = buf[2] ?? 0;
  const a0 = buf[3] ?? 255;
  const cols = Math.min(bmp.width, 32);
  const rows = Math.min(bmp.height, 32);
  for (let r = 0; r < rows; r++) {
    const py = Math.min(bmp.height - 1, Math.floor(((r + 0.5) * bmp.height) / rows));
    for (let c = 0; c < cols; c++) {
      const px = Math.min(bmp.width - 1, Math.floor(((c + 0.5) * bmp.width) / cols));
      const idx = py * bmp.width + px;
      if (idx >= totalPixels) continue;
      const off = idx * 4;
      if (
        Math.abs((buf[off] ?? 0) - r0) > 2 ||
        Math.abs((buf[off + 1] ?? 0) - g0) > 2 ||
        Math.abs((buf[off + 2] ?? 0) - b0) > 2 ||
        Math.abs((buf[off + 3] ?? 255) - a0) > 2
      ) {
        return false;
      }
    }
  }
  // 粗采样全一致（罕见怀疑白帧路径）：逐像素精确复核，捕获 1px 边框/极稀疏图标等小面积内容。
  const MAX_EXACT_PIXELS = 8_294_400; // 4K (3840x2160)
  const step = totalPixels <= MAX_EXACT_PIXELS ? 1 : Math.ceil(totalPixels / MAX_EXACT_PIXELS);
  for (let idx = 0; idx < totalPixels; idx += step) {
    const off = idx * 4;
    if (
      Math.abs((buf[off] ?? 0) - r0) > 2 ||
      Math.abs((buf[off + 1] ?? 0) - g0) > 2 ||
      Math.abs((buf[off + 2] ?? 0) - b0) > 2 ||
      Math.abs((buf[off + 3] ?? 255) - a0) > 2
    ) {
      return false;
    }
  }
  return true;
}

/** 同一 target 下若图像 MD5 逐字节不变而 DOM 签名已变，判定为合成器陈旧帧（stale）。 */
export function detectStaleScreenshot(
  prev: ScreenshotProvenanceRecord | undefined,
  next: Pick<ScreenshotProvenanceRecord, "targetKey" | "md5" | "domSignature" | "screenshotMode" | "format">,
): boolean {
  if (!prev) return false;
  // 局部 clip / element 截图仅覆盖局部区域，整页 domSignature 变动不代表局部画面陈旧
  if (next.screenshotMode === "clip" || next.screenshotMode === "element") return false;
  if (prev.targetKey !== next.targetKey) return false;
  if (prev.screenshotMode && next.screenshotMode && prev.screenshotMode !== next.screenshotMode) return false;
  if (prev.format && next.format && prev.format !== next.format) return false;
  if (prev.md5 !== next.md5) return false;
  if (!prev.domSignature || !next.domSignature) return false;
  return prev.domSignature !== next.domSignature;
}

/** 自描述 stale 检查：凡无可靠判据必须 skipped，不能把 detect=false 伪装成 passed。 */
export function assessStaleScreenshot(
  prev: ScreenshotProvenanceRecord | undefined,
  next: Pick<ScreenshotProvenanceRecord, "targetKey" | "md5" | "domSignature" | "screenshotMode" | "format"> & {
    domSignatureComplete?: boolean;
    domSignatureTruncated?: boolean;
  },
): ScreenshotFrameCheck {
  if (next.screenshotMode === "clip" || next.screenshotMode === "element") {
    return { status: "skipped", reason: "region-scoped-dom-signature-unavailable" };
  }
  if (!prev) return { status: "skipped", reason: "no-previous-provenance" };
  if (prev.targetKey !== next.targetKey) return { status: "skipped", reason: "target-changed" };
  if (prev.screenshotMode && next.screenshotMode && prev.screenshotMode !== next.screenshotMode) {
    return { status: "skipped", reason: "screenshot-mode-changed" };
  }
  if (prev.format && next.format && prev.format !== next.format) {
    return { status: "skipped", reason: "image-format-changed" };
  }
  if (!prev.domSignature || !next.domSignature) {
    return { status: "skipped", reason: "dom-signature-unavailable" };
  }
  if (next.domSignatureComplete === false || next.domSignatureTruncated === true) {
    return { status: "skipped", reason: "dom-signature-truncated" };
  }
  return detectStaleScreenshot(prev, next)
    ? { status: "failed", reason: "same-md5-with-changed-dom-signature" }
    : { status: "passed" };
}

export interface ScreenshotArtifactFacts {
  size?: number;
  format?: string;
  dimensions?: ScreenshotSize;
  cssSize?: ScreenshotSize;
  clipCssSize?: ScreenshotSize;
  imageSize?: ScreenshotSize;
  scale?: ScreenshotEvidenceScale;
  md5?: string;
}

export function screenshotTooLargeResult(
  detail?: string,
  allowQualityHint = false,
  facts: ScreenshotArtifactFacts = {},
  spillError?: "session-id-unavailable" | "payload-write-failed",
): PageToolResult {
  return textResult(
    JSON.stringify({
      errorCode: "SCREENSHOT_TOO_LARGE",
      error: detail
        ? L(`截图超出预算上限（${detail}），已丢弃`, `Screenshot exceeded budget limit (${detail}) and was discarded`)
        : L("截图超出预算上限，已丢弃", "Screenshot exceeded budget limit and was discarded"),
      dropped: true,
      spilled: false,
      filePath: null,
      artifactId: null,
      size: facts.size ?? null,
      format: facts.format ?? null,
      dimensions: facts.dimensions ?? null,
      cssSize: facts.cssSize ?? null,
      clipCssSize: facts.clipCssSize ?? null,
      imageSize: facts.imageSize ?? null,
      scale: facts.scale ?? null,
      md5: facts.md5 ?? null,
      spillError: spillError ?? "not-attempted",
      hint: allowQualityHint
        ? L(
            "可传入 filePath 保存到工作区/下载目录，或传入 clip/降低 quality/改用 jpeg。",
            "Pass filePath to save to workspace/downloads, or pass clip, lower quality, or switch to jpeg.",
          )
        : L(
            "可传入 clip 指定局部区域截图，以降低图片大小，或传 filePath 保存到工作区/下载目录。",
            "Pass clip to capture a smaller region, or pass filePath to save to workspace/downloads.",
          ),
    }),
    true,
  );
}

export function buildScreenshotErrorHint(
  code: ScreenshotErrorCode,
  opts?: { fromSurfaceFalse?: boolean; message?: string },
): string | undefined {
  if (code === "HOST_LOCKED") {
    return L(
      "检测到宿主操作系统当前处于锁屏状态，合成器已暂停渲染；请解锁桌面或切换至非锁屏会话后重试截图。",
      "Host OS screen is currently locked and the compositor paused frame output; unlock the desktop or use an unlocked session before retrying.",
    );
  }
  if (code === "CAPTURE_TIMEOUT") {
    return L(
      "截图在预算内超时（内置后台页已自动执行刷新、格式降级与视口裁剪/screencast 重试）；可重试一次、改用 clip 区域截图（如 clip+scale），或展开内置浏览器面板/弹出窗口并调用 show_page 将该标签页切至前台后截图。",
      "Screenshot timed out within budget (built-in background tab already retried with invalidation, format fallback, and viewport clip/screencast); retry once, capture a region with clip (or clip+scale), or open/pop out the built-in browser panel and call show_page to bring this tab to the foreground before taking a screenshot.",
    );
  }
  if (code === "NO_SURFACE" || code === "ZERO_VIEWPORT") {
    if (
      code === "NO_SURFACE" &&
      (opts?.fromSurfaceFalse || /fromSurface=false|HIDDEN_TAB_FROM_SURFACE_FALSE/i.test(opts?.message ?? ""))
    ) {
      return L(
        "HIDDEN_TAB_FROM_SURFACE_FALSE：隐藏后台标签页禁止传 fromSurface=false（请省略 fromSurface 或改传 fromSurface=true 后重试），必要时可先调用 show_page 将标签页切至前台。",
        "HIDDEN_TAB_FROM_SURFACE_FALSE: fromSurface=false is forbidden on hidden background tabs; omit fromSurface or pass fromSurface=true before retrying, or call show_page to bring the tab to the foreground.",
      );
    }
    return L(
      "当前后台页面渲染 surface 不可用或视口为 0（可能由宿主窗口最小化/锁屏或 0×0 视口引起）；可先调用 set_viewport、展开内置浏览器面板或调用 show_page 后重试，请勿在后台页强制传 fromSurface=false。",
      "Background page rendering surface is unavailable or viewport is 0 (possibly minimized window/locked screen or 0x0 viewport); call set_viewport, open the built-in browser panel, or call show_page before retrying. Do not force fromSurface=false on a background tab.",
    );
  }
  if (code === "BLANK_FRAME") {
    return L(
      "页面存在可渲染 DOM 内容，但首次截图与一次合成器重拍均为纯色帧；该图已拒绝作为像素证据。请先 wait_for 等内容就绪，或展开面板并 show_page 后再截图；虚拟表面下极简/纯控件页可能始终无法绘制成非纯色帧，请勿盲目反复重试（可改用 snapshot 或 evaluate_script 核对页面状态，或先 show_page 后再拍）。",
      "Renderable DOM content exists, but both the initial capture and one compositor retry returned a uniform-color frame; the image was rejected as pixel evidence. Use wait_for until content is ready, or open the panel and call show_page before retrying; under a virtual surface, minimal or control-only pages may remain unpainted—avoid repeated retries (use snapshot/evaluate_script or show_page first).",
    );
  }
  if (code === "STALE_FRAME") {
    return L(
      "DOM 签名已变化，但一次合成器重拍后的图像 MD5 仍与上一帧完全相同；该图已拒绝作为最新证据。请 show_page 激活目标页、wait_for 等待渲染，或 reload 后重拍。",
      "The DOM signature changed, but the image MD5 remained identical after one compositor retry; the image was rejected as current evidence. Call show_page to activate the target, wait_for rendering, or reload before capturing again.",
    );
  }
  if (code === "TARGET_MISMATCH") {
    return L(
      "截图前后页面目标或文档已切换；请先调用 list_pages 确认目标 pageId 与页面 URL 后重拍。",
      "Target page or document switched during capture; call list_pages to verify target pageId and URL before retrying.",
    );
  }
  return undefined;
}

/** 构造包含诊断定位字段的统一截图失败 JSON，区分锁屏、整页合成失败与 surface 丢失。 */
export function buildScreenshotErrorPayload(params: {
  code: ScreenshotErrorCode;
  message: string;
  pageId?: string;
  targetId?: string;
  url?: string;
  screenshotMode: ScreenshotMode;
  fromSurface?: boolean;
  env?: PageEnvironment;
  diag?: BuiltinCaptureDiagnostics;
  captureFailed?: boolean;
  md5?: string;
  format?: string;
  size?: number;
  dimensions?: ScreenshotSize;
  cssSize?: ScreenshotSize;
  imageSize?: ScreenshotSize;
  scale?: ScreenshotEvidenceScale;
  checks?: { blankFrame: ScreenshotFrameCheck; staleFrame: ScreenshotFrameCheck };
  retryAttempted?: boolean;
}): Record<string, unknown> {
  const {
    code,
    message,
    pageId,
    targetId,
    url,
    screenshotMode,
    fromSurface,
    env,
    diag,
    captureFailed,
    md5,
    format,
    size,
    dimensions,
    cssSize,
    imageSize,
    scale,
    checks,
    retryAttempted,
  } = params;
  const hostLocked = diag?.hostLocked === true || code === "HOST_LOCKED";
  const fullPageCompositeFailed =
    diag?.fullPageCompositeFailed === true ||
    (screenshotMode === "full" && (code === "CAPTURE_TIMEOUT" || code === "CAPTURE_EMPTY"));
  const zeroPhysical = diag ? diag.bounds.width === 0 || diag.bounds.height === 0 : false;
  const useVirtual = Boolean(
    diag &&
      (zeroPhysical || !diag.tabVisible) &&
      diag.virtualViewport?.width &&
      diag.virtualViewport?.height,
  );
  const surfaceSize = diag
    ? useVirtual
      ? `${diag.virtualViewport!.width}x${diag.virtualViewport!.height}`
      : `${diag.bounds.width}x${diag.bounds.height}`
    : env?.innerWidth !== undefined && env?.innerHeight !== undefined
      ? `${env.innerWidth}x${env.innerHeight}`
      : undefined;
  const fromSurfaceFalse =
    code === "NO_SURFACE" &&
    (fromSurface === false || /fromSurface=false|HIDDEN_TAB_FROM_SURFACE_FALSE/i.test(message));
  const hint = buildScreenshotErrorHint(code, { fromSurfaceFalse, message });
  return buildErrorEnvelope({
    errorCode: code,
    category: "capture",
    recoverable: true,
    error: message,
    pageId,
    ...(url !== undefined ? { url: redactUrlForTool(url) } : {}),
    hint,
    extra: {
      ...(fromSurfaceFalse ? { reason: "HIDDEN_TAB_FROM_SURFACE_FALSE" } : {}),
      ...(captureFailed ? { captureFailed: true } : {}),
      ...(md5 ? { md5 } : {}),
      ...(format ? { format } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(dimensions ? { dimensions } : {}),
      ...(cssSize ? { cssSize } : {}),
      ...(imageSize ? { imageSize } : {}),
      ...(scale ? { scale } : {}),
      ...(checks ? { checks } : {}),
      ...(retryAttempted !== undefined ? { retryAttempted } : {}),
      ...(code === "BLANK_FRAME" ? { blankFrame: true } : {}),
      ...(code === "STALE_FRAME" ? { stale: true } : {}),
      screenshotMode,
      ...(targetId ? { targetId } : {}),
      ...(hostLocked ? { hostLocked: true } : {}),
      ...(fullPageCompositeFailed ? { fullPageCompositeFailed: true } : {}),
      ...(surfaceSize
        ? {
            surfaceSize,
            surfaceKind: useVirtual ? "virtual" : "physical",
          }
        : {}),
      ...(env ? { env } : {}),
      ...(diag ? { diagnostics: diag } : {}),
    },
  });
}
