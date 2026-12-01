/**
 * captureSurfacePolicy —— 内置浏览器（WebContentsView）与受管浏览器/桌面应用接管截图的
 * `fromSurface` 策略、结构化错误识别与表面溯源元数据单一真源。
 *
 * 边界：纯零依赖叶子，严禁引入 Electron / Playwright 运行时依赖（守卫见 scripts/check-deps.mjs D8）。
 */

import { L } from "../i18n";

export type CaptureOrigin = "builtin" | "browser" | "app" | undefined;
export type CaptureSurfaceLabel = "page" | "offscreen" | "unknown";
export type CaptureProvenance = "cdp-surface" | "cdp-offscreen" | "playwright-page";

export interface BuiltinWcvCaptureAttempt {
  readonly fromSurface: boolean;
  readonly timeoutMs: number;
}

export type BuiltinWcvCapturePlan =
  | { readonly ok: true; readonly attempts: readonly BuiltinWcvCaptureAttempt[] }
  | { readonly ok: false; readonly code: "NO_SURFACE"; readonly message: string };

export const BUILTIN_WCV_CAPTURE_TIMEOUT_MS = 5_000;
export const BUILTIN_WCV_OFFSCREEN_TIMEOUT_MS = 3_000;

export const STRUCTURED_CAPTURE_ERROR_RE =
  /CAPTURE_TIMEOUT|INVALID_CLIP|ZERO_VIEWPORT|NO_SURFACE|CAPTURE_EMPTY|SCREENSHOT_DOCUMENT_CHANGED/;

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
