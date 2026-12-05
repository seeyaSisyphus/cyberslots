/**
 * screenshotProvenance —— 截图 MD5、白帧/陈旧帧识别、模式分类与结构化错误载荷生成（S-1 & S-13）。
 *
 * 边界：仅依赖 Node `node:crypto` 与纯类型，不引入 Electron / Playwright 运行时依赖。
 */

import { createHash } from "node:crypto";

import { L } from "../i18n";
import type { BuiltinCaptureDiagnostics } from "../util/captureSurfacePolicy";
import { redactUrlForTool } from "../util/urlRedact";
import type { PageEnvironment } from "./pageEnvironment";
import type { ScreenshotErrorCode } from "./screenshot";

export type ScreenshotMode = "full" | "viewport" | "clip" | "element";

export interface ScreenshotProvenanceRecord {
  readonly targetKey: string;
  readonly md5: string;
  readonly domSignature?: string;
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

/** 判定 URL 是否属于空白或错误降级页（无有效业务文档内容）。 */
export function isDegradedScreenshotUrl(url: string): boolean {
  const trimmed = (url ?? "").trim().toLowerCase();
  return !trimmed || trimmed === "about:blank" || trimmed.startsWith("chrome-error://");
}

/**
 * 抽样检测解码后 RGBA 位图是否为纯色（纯白/纯黑等空帧）。
 * 容忍 JPEG 有损编码在 ±2 RGB 步长内的量化波动；纯白等退化帧返回 true。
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
}): Record<string, unknown> {
  const { code, message, pageId, targetId, url, screenshotMode, fromSurface, env, diag, captureFailed } = params;
  const hostLocked = diag?.hostLocked === true || code === "HOST_LOCKED";
  const fullPageCompositeFailed =
    diag?.fullPageCompositeFailed === true ||
    (screenshotMode === "full" && (code === "CAPTURE_TIMEOUT" || code === "CAPTURE_EMPTY"));
  const surfaceSize = diag
    ? `${diag.bounds.width}x${diag.bounds.height}`
    : env?.innerWidth !== undefined && env?.innerHeight !== undefined
      ? `${env.innerWidth}x${env.innerHeight}`
      : undefined;
  const fromSurfaceFalse =
    code === "NO_SURFACE" &&
    (fromSurface === false || /fromSurface=false|HIDDEN_TAB_FROM_SURFACE_FALSE/i.test(message));
  const hint = buildScreenshotErrorHint(code, { fromSurfaceFalse, message });
  return {
    errorCode: code,
    ...(fromSurfaceFalse ? { reason: "HIDDEN_TAB_FROM_SURFACE_FALSE" } : {}),
    error: message,
    ...(captureFailed ? { captureFailed: true } : {}),
    screenshotMode,
    ...(pageId ? { pageId } : {}),
    ...(targetId ? { targetId } : {}),
    ...(url !== undefined ? { url: redactUrlForTool(url) } : {}),
    ...(hostLocked ? { hostLocked: true } : {}),
    ...(fullPageCompositeFailed ? { fullPageCompositeFailed: true } : {}),
    ...(surfaceSize ? { surfaceSize } : {}),
    ...(env ? { env } : {}),
    ...(diag ? { diagnostics: diag } : {}),
    ...(hint ? { hint } : {}),
  };
}
