/**
 * captureSurfacePolicy —— 内置浏览器（WebContentsView）与受管浏览器/桌面应用接管截图的
 * `fromSurface` 策略、结构化错误识别与表面溯源元数据单一真源。
 *
 * 边界：纯零依赖叶子，严禁引入 Electron / Playwright 运行时依赖（守卫见 scripts/check-deps.mjs D8）。
 */

import { L } from "../i18n";

export type CaptureOrigin = "builtin" | "browser" | "app" | undefined;
export type CaptureSurfaceLabel = "page" | "offscreen" | "unknown";
export type CaptureProvenance = "cdp-surface" | "cdp-offscreen" | "cdp-screencast" | "playwright-page";

export interface BuiltinWcvCaptureAttempt {
  readonly fromSurface: boolean;
  readonly timeoutMs: number;
}

export interface BuiltinWcvTimeoutRetryPlan {
  readonly retry: boolean;
  readonly timeoutMs: number;
  readonly useViewportClip: boolean;
  readonly fallbackFormat?: "jpeg";
  readonly fallbackToViewportClip?: boolean;
  readonly tryScreencastFallback?: boolean;
}

/** 内置浏览器截图诊断快照（纯结构摘要，绝不含 URL / DOM / 页面正文 / token）。 */
export interface BuiltinCaptureDiagnostics {
  readonly tabId: string;
  readonly tabOwner: "user" | "agent";
  readonly tabVisible: boolean;
  readonly zeroMounted: boolean;
  readonly bounds: { readonly width: number; readonly height: number };
  readonly virtualViewport?: {
    readonly width: number;
    readonly height: number;
    readonly deviceScaleFactor: number;
    readonly mobile: boolean;
  };
  readonly hostWindow: {
    readonly exists: boolean;
    readonly visible: boolean;
    readonly minimized: boolean;
    readonly popped: boolean;
  };
  readonly requestedFromSurface?: boolean;
  readonly usedClip: boolean;
  readonly captureBeyondViewport: boolean;
  readonly attempts: number;
  readonly nudges: number;
  readonly fallbackClipTried: boolean;
  readonly fallbackClipUsed: boolean;
  readonly hostLocked?: boolean;
  readonly fallbackFormatFrom?: "png" | "jpeg" | "webp";
  readonly fallbackFormatUsed?: "jpeg";
  readonly fallbackToViewportClip?: boolean;
  readonly fullPageCompositeFailed?: boolean;
  readonly fallbackMethod?: "viewport-clip" | "format-jpeg" | "screencast";
  readonly elapsedMs: number;
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly recordedAt: number;
}

export type BuiltinWcvCapturePlan =
  | { readonly ok: true; readonly attempts: readonly BuiltinWcvCaptureAttempt[] }
  | { readonly ok: false; readonly code: "NO_SURFACE"; readonly message: string };

export const BUILTIN_WCV_CAPTURE_TIMEOUT_MS = 6_000;
export const BUILTIN_WCV_CAPTURE_RETRY_TIMEOUT_MS = 7_000;
export const BUILTIN_WCV_OFFSCREEN_TIMEOUT_MS = 3_000;
export const BUILTIN_WCV_NUDGE_INITIAL_MS = 20;
export const BUILTIN_WCV_NUDGE_INTERVAL_MS = 350;
export const BUILTIN_WCV_RETRY_SETTLE_MS = 60;

export const SAFE_CAPTURE_ERROR_CODES: ReadonlySet<string> = new Set([
  "HOST_LOCKED",
  "NO_SURFACE",
  "ZERO_VIEWPORT",
  "CAPTURE_TIMEOUT",
  "CAPTURE_EMPTY",
  "INVALID_CLIP",
  "SCREENSHOT_DOCUMENT_CHANGED",
]);

export const STRUCTURED_CAPTURE_ERROR_RE =
  /HOST_LOCKED|CAPTURE_TIMEOUT|INVALID_CLIP|ZERO_VIEWPORT|NO_SURFACE|CAPTURE_EMPTY|SCREENSHOT_DOCUMENT_CHANGED/;

export function freshCaptureDiag(
  diag: BuiltinCaptureDiagnostics | undefined,
  minRecordedAt: number,
): BuiltinCaptureDiagnostics | undefined {
  if (
    !diag ||
    typeof diag.recordedAt !== "number" ||
    !Number.isFinite(diag.recordedAt) ||
    diag.recordedAt < minRecordedAt
  ) {
    return undefined;
  }
  return diag;
}

export function isCaptureTimeoutError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /CAPTURE_TIMEOUT|timed out|timeout/i.test(msg);
}

/**
 * 仅在首次 `Page.captureScreenshot` 因 `CAPTURE_TIMEOUT` 失败时规划二次重试（契约 605）：
 * - 严禁切 `fromSurface: false`（始终沿用 `fromSurface: true`）；
 * - 后台 0×0 虚拟视口下无显式 clip / captureBeyondViewport 时启用 `useViewportClip`
 *   （由调用方按 `Page.getLayoutMetrics().cssVisualViewport` 锚定当前滚动视口，绕过裸整页抓取挂起）。
 */
export function planBuiltinWcvTimeoutRetry({
  tabVisible,
  fromSurface,
  hasExplicitClip,
  captureBeyondViewport,
  hasVirtualViewport,
  format,
}: {
  tabVisible: boolean;
  fromSurface: boolean;
  hasExplicitClip: boolean;
  captureBeyondViewport: boolean;
  hasVirtualViewport: boolean;
  format?: "png" | "jpeg" | "webp";
}): BuiltinWcvTimeoutRetryPlan {
  if (!fromSurface) {
    return { retry: false, timeoutMs: 0, useViewportClip: false };
  }
  const fallbackFormat = format === "png" ? ("jpeg" as const) : undefined;
  const clipForFullPage = captureBeyondViewport && !hasExplicitClip && hasVirtualViewport;
  const useViewportClip =
    (!tabVisible && !hasExplicitClip && !captureBeyondViewport && hasVirtualViewport) ||
    clipForFullPage;
  return {
    retry: true,
    timeoutMs: BUILTIN_WCV_CAPTURE_RETRY_TIMEOUT_MS,
    useViewportClip,
    ...(fallbackFormat ? { fallbackFormat } : {}),
    ...(clipForFullPage ? { fallbackToViewportClip: true } : {}),
    tryScreencastFallback: true,
  };
}

export function planBuiltinWcvCapture({
  tabVisible,
  requestedFromSurface,
}: {
  tabVisible: boolean;
  requestedFromSurface?: boolean;
}): BuiltinWcvCapturePlan {
  if (!tabVisible && requestedFromSurface === false) {
    return {
      ok: false,
      code: "NO_SURFACE",
      message: L(
        "NO_SURFACE: 隐藏/0×0 内置浏览器页签禁止 fromSurface=false（Windows Electron 下会误抓宿主窗口而非目标网页）；请省略 fromSurface 或传 fromSurface=true",
        "NO_SURFACE: fromSurface=false is forbidden on hidden/0x0 built-in browser tabs (on Windows Electron it captures the host window instead of the target page); omit fromSurface or pass fromSurface=true",
      ),
    };
  }
  if (tabVisible && requestedFromSurface === false) {
    return {
      ok: true,
      attempts: [{ fromSurface: false, timeoutMs: BUILTIN_WCV_OFFSCREEN_TIMEOUT_MS }],
    };
  }
  return {
    ok: true,
    attempts: [{ fromSurface: true, timeoutMs: BUILTIN_WCV_CAPTURE_TIMEOUT_MS }],
  };
}

export function planBrowserCdpCapture({
  origin,
  requestedFromSurface,
  preferOffscreen,
}: {
  origin: CaptureOrigin;
  requestedFromSurface?: boolean;
  preferOffscreen: boolean;
}): { readonly attempts: readonly boolean[]; readonly updatePreferOffscreen: boolean } {
  if (origin === "builtin") {
    return {
      attempts: [typeof requestedFromSurface === "boolean" ? requestedFromSurface : true],
      updatePreferOffscreen: false,
    };
  }
  if (typeof requestedFromSurface === "boolean") {
    return {
      attempts: [requestedFromSurface],
      updatePreferOffscreen: true,
    };
  }
  return {
    attempts: preferOffscreen ? [false, true] : [true, false],
    updatePreferOffscreen: true,
  };
}

export function pollScreenshotParams(
  origin: CaptureOrigin,
  quality: number,
): { format: "jpeg"; quality: number; fromSurface: boolean } {
  return {
    format: "jpeg",
    quality,
    fromSurface: origin === "builtin",
  };
}

export function describeCaptureSurface(
  source: "cdp" | "playwright",
  fromSurface?: boolean,
): {
  surface: CaptureSurfaceLabel;
  requestedFromSurface?: boolean;
  provenance: CaptureProvenance;
} {
  if (source === "playwright") {
    return {
      surface: "unknown",
      provenance: "playwright-page",
    };
  }
  if (fromSurface === true) {
    return {
      surface: "page",
      requestedFromSurface: true,
      provenance: "cdp-surface",
    };
  }
  if (fromSurface === false) {
    return {
      surface: "offscreen",
      requestedFromSurface: false,
      provenance: "cdp-offscreen",
    };
  }
  return {
    surface: "unknown",
    provenance: "cdp-surface",
  };
}

export function isStructuredCaptureError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return STRUCTURED_CAPTURE_ERROR_RE.test(msg);
}
