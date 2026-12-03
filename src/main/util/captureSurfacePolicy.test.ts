// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  BUILTIN_WCV_CAPTURE_RETRY_TIMEOUT_MS,
  BUILTIN_WCV_CAPTURE_TIMEOUT_MS,
  BUILTIN_WCV_OFFSCREEN_TIMEOUT_MS,
  describeCaptureSurface,
  isCaptureTimeoutError,
  isStructuredCaptureError,
  planBrowserCdpCapture,
  planBuiltinWcvCapture,
  planBuiltinWcvTimeoutRetry,
  pollScreenshotParams,
} from "./captureSurfacePolicy";

describe("captureSurfacePolicy", () => {
  it("planBuiltinWcvCapture: 隐藏/0x0 WCV 默认只允许 fromSurface:true，显式 false 硬拒 NO_SURFACE；可见态支持显式 false", () => {
    expect(planBuiltinWcvCapture({ tabVisible: false })).toEqual({
      ok: true,
      attempts: [{ fromSurface: true, timeoutMs: BUILTIN_WCV_CAPTURE_TIMEOUT_MS }],
    });
    expect(planBuiltinWcvCapture({ tabVisible: false, requestedFromSurface: true })).toEqual({
      ok: true,
      attempts: [{ fromSurface: true, timeoutMs: BUILTIN_WCV_CAPTURE_TIMEOUT_MS }],
    });
    const denied = planBuiltinWcvCapture({ tabVisible: false, requestedFromSurface: false });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.code).toBe("NO_SURFACE");
      expect(denied.message).toContain("NO_SURFACE");
    }

    expect(planBuiltinWcvCapture({ tabVisible: true })).toEqual({
      ok: true,
      attempts: [{ fromSurface: true, timeoutMs: BUILTIN_WCV_CAPTURE_TIMEOUT_MS }],
    });
    expect(planBuiltinWcvCapture({ tabVisible: true, requestedFromSurface: false })).toEqual({
      ok: true,
      attempts: [{ fromSurface: false, timeoutMs: BUILTIN_WCV_OFFSCREEN_TIMEOUT_MS }],
    });
  });

  it("planBrowserCdpCapture: builtin 恒优先 true 且绝不读写 preferOffscreen；非 builtin 保留回落序列", () => {
    expect(
      planBrowserCdpCapture({ origin: "builtin", preferOffscreen: true }),
    ).toEqual({ attempts: [true], updatePreferOffscreen: false });
    expect(
      planBrowserCdpCapture({ origin: "builtin", requestedFromSurface: false, preferOffscreen: true }),
    ).toEqual({ attempts: [false], updatePreferOffscreen: false });
    expect(
      planBrowserCdpCapture({ origin: "builtin", requestedFromSurface: true, preferOffscreen: false }),
    ).toEqual({ attempts: [true], updatePreferOffscreen: false });

    expect(
      planBrowserCdpCapture({ origin: "browser", preferOffscreen: false }),
    ).toEqual({ attempts: [true, false], updatePreferOffscreen: true });
    expect(
      planBrowserCdpCapture({ origin: "app", preferOffscreen: true }),
    ).toEqual({ attempts: [false, true], updatePreferOffscreen: true });
    expect(
      planBrowserCdpCapture({ origin: undefined, requestedFromSurface: true, preferOffscreen: true }),
    ).toEqual({ attempts: [true], updatePreferOffscreen: true });
  });

  it("pollScreenshotParams: builtin 走 fromSurface:true，非 builtin 维持 fromSurface:false", () => {
    expect(pollScreenshotParams("builtin", 75)).toEqual({
      format: "jpeg",
      quality: 75,
      fromSurface: true,
    });
    expect(pollScreenshotParams("browser", 60)).toEqual({
      format: "jpeg",
      quality: 60,
      fromSurface: false,
    });
    expect(pollScreenshotParams(undefined, 50)).toEqual({
      format: "jpeg",
      quality: 50,
      fromSurface: false,
    });
  });

  it("describeCaptureSurface: 准确区分 cdp-surface / cdp-offscreen / playwright-page", () => {
    expect(describeCaptureSurface("cdp", true)).toEqual({
      surface: "page",
      requestedFromSurface: true,
      provenance: "cdp-surface",
    });
    expect(describeCaptureSurface("cdp", false)).toEqual({
      surface: "offscreen",
      requestedFromSurface: false,
      provenance: "cdp-offscreen",
    });
    expect(describeCaptureSurface("cdp", undefined)).toEqual({
      surface: "unknown",
      provenance: "cdp-surface",
    });
    expect(describeCaptureSurface("playwright", false)).toEqual({
      surface: "unknown",
      provenance: "playwright-page",
    });
  });

  it("isStructuredCaptureError: 仅识别结构化错误码，放过泛型协议错", () => {
    for (const msg of [
      "HOST_LOCKED: screen locked",
      "CAPTURE_TIMEOUT: timed out",
      "INVALID_CLIP: bad rect",
      "ZERO_VIEWPORT: 0x0",
      "NO_SURFACE: missing",
      "CAPTURE_EMPTY: blank",
      "SCREENSHOT_DOCUMENT_CHANGED: nav",
    ]) {
      expect(isStructuredCaptureError(new Error(msg))).toBe(true);
    }
    expect(isStructuredCaptureError(new Error("Protocol error: Command failed"))).toBe(false);
    expect(isStructuredCaptureError("CAPTURE_TIMEOUT")).toBe(true);
    expect(isStructuredCaptureError("other error")).toBe(false);
  });

  it("planBuiltinWcvTimeoutRetry 与 isCaptureTimeoutError：仅在 fromSurface:true 超时时规划二次重试，隐藏裸整页启用 viewport clip 回退", () => {
    expect(isCaptureTimeoutError(new Error("CAPTURE_TIMEOUT"))).toBe(true);
    expect(isCaptureTimeoutError(new Error("offscreen screenshot timed out"))).toBe(true);
    expect(isCaptureTimeoutError(new Error("INVALID_CLIP: bad rect"))).toBe(false);

    expect(
      planBuiltinWcvTimeoutRetry({
        tabVisible: false,
        fromSurface: true,
        hasExplicitClip: false,
        captureBeyondViewport: false,
        hasVirtualViewport: true,
      }),
    ).toEqual({
      retry: true,
      timeoutMs: BUILTIN_WCV_CAPTURE_RETRY_TIMEOUT_MS,
      useViewportClip: true,
      tryScreencastFallback: true,
    });

    expect(
      planBuiltinWcvTimeoutRetry({
        tabVisible: false,
        fromSurface: true,
        hasExplicitClip: true,
        captureBeyondViewport: false,
        hasVirtualViewport: true,
      }),
    ).toEqual({
      retry: true,
      timeoutMs: BUILTIN_WCV_CAPTURE_RETRY_TIMEOUT_MS,
      useViewportClip: false,
      tryScreencastFallback: true,
    });

    expect(
      planBuiltinWcvTimeoutRetry({
        tabVisible: false,
        fromSurface: true,
        hasExplicitClip: false,
        captureBeyondViewport: true,
        hasVirtualViewport: true,
        format: "png",
      }),
    ).toEqual({
      retry: true,
      timeoutMs: BUILTIN_WCV_CAPTURE_RETRY_TIMEOUT_MS,
      useViewportClip: true,
      fallbackFormat: "jpeg",
      fallbackToViewportClip: true,
      tryScreencastFallback: true,
    });

    expect(
      planBuiltinWcvTimeoutRetry({
        tabVisible: true,
        fromSurface: false,
        hasExplicitClip: false,
        captureBeyondViewport: false,
        hasVirtualViewport: false,
      }),
    ).toEqual({
      retry: false,
      timeoutMs: 0,
      useViewportClip: false,
    });
  });
});
