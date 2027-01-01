// @vitest-environment node
/**
 * Screenshot provenance, 3-stage fallback ladder, uniform/stale retry, and visualCompare error tests (S-1 / S-13).
 */

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CDPSession, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

const nativeImageState = vi.hoisted(() => ({
  width: 1280,
  height: 720,
  cropRects: [] as Array<{ x: number; y: number; width: number; height: number }>,
}));

vi.mock("electron", () => ({
  nativeImage: {
    createFromBuffer: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: nativeImageState.width, height: nativeImageState.height }),
      crop: (rect: { x: number; y: number; width: number; height: number }) => {
        nativeImageState.cropRects.push(rect);
        return { toPNG: () => Buffer.from("cropped-png"), toJPEG: () => Buffer.from("cropped-jpeg") };
      },
      toPNG: () => Buffer.from("reencoded-png"),
    }),
  },
}));

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { BuiltinCaptureDiagnostics } from "../util/captureSurfacePolicy";
import { captureAgentTabImpl, type AgentCaptureHost } from "../webbrowser/webAgentCapture";
import type { WebGroup, WebTab } from "../webbrowser/webBrowserTypes";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { createTestPageSession } from "./pageSessionTestHelpers";
import { BrowserScreenshot, detectImageFormatFromBuffer } from "./screenshot";
import { runTakeScreenshotTool, type TakeScreenshotHost } from "./screenshotTool";
import {
  buildScreenshotErrorPayload,
  classifyScreenshotMode,
  computeBufferMd5,
  detectStaleScreenshot,
  isDegradedScreenshotUrl,
  isUniformColorBitmap,
} from "./screenshotProvenance";
import { runVisualCompareTool, type VisualCompareHost } from "./visualCompareTool";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cs-shot-prov-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  nativeImageState.width = 1280;
  nativeImageState.height = 720;
  nativeImageState.cropRects.length = 0;
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makePageRef(): PageRuntimeSession {
  return createTestPageSession(undefined, { origin: "builtin" }).session;
}

function makeFakeDebugger(
  handler: (method: string, params: Record<string, unknown>, dbg: EventEmitter & { sendCommand: ReturnType<typeof vi.fn> }) => Promise<unknown>,
): EventEmitter & { sendCommand: ReturnType<typeof vi.fn> } {
  const ee = new EventEmitter() as EventEmitter & { sendCommand: ReturnType<typeof vi.fn> };
  ee.sendCommand = vi.fn((method: string, params: Record<string, unknown> = {}) => handler(method, params, ee));
  return ee;
}

function makeCaptureHarness(
  dbg: EventEmitter & { sendCommand: ReturnType<typeof vi.fn> },
  opts?: { isHostLocked?: () => boolean; reencodeJpegToPng?: (b64: string) => string | undefined },
): { host: AgentCaptureHost; diags: BuiltinCaptureDiagnostics[] } {
  const diags: BuiltinCaptureDiagnostics[] = [];
  const view = {
    getBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }),
    webContents: {
      id: 77,
      isDestroyed: () => false,
      getURL: () => "https://a.example/",
      invalidate: vi.fn(),
      disableDeviceEmulation: vi.fn(),
    },
  };
  const tab = {
    id: "tab-agent-1",
    owner: "agent",
    sessionId: "s1",
    view,
    frozen: false,
    zeroMounted: true,
    dead: false,
    agentViewport: { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false },
  } as unknown as WebTab;
  const g = { sessionId: "s1", popped: false, popup: null } as unknown as WebGroup;
  const host: AgentCaptureHost = {
    findTabByWc: () => ({ g, tab }),
    getWin: () => ({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false } as never),
    isTabVisible: () => false,
    ensureTabMountedForOffscreen: vi.fn(),
    applyTabAgentViewport: vi.fn(),
    reapplyTabAgentViewport: vi.fn(),
    ensureDebugger: async () => dbg as unknown as Electron.Debugger,
    recordDiagnostics: (_sid, diag) => diags.push(diag),
    isHostLocked: opts?.isHostLocked,
    reencodeJpegToPng: opts?.reencodeJpegToPng,
  };
  return { host, diags };
}

describe("screenshotProvenance 纯函数契约", () => {
  it("computeBufferMd5 / isUniformColorBitmap / detectStaleScreenshot / classifyScreenshotMode / isDegradedScreenshotUrl", async () => {
    const a = Buffer.from("frame-a");
    expect(computeBufferMd5(a)).toHaveLength(32);
    expect(computeBufferMd5(a)).toBe(computeBufferMd5(Buffer.from("frame-a")));

    // 4x2 纯白 RGBA（带 JPEG ±1 抖动）→ 仍判定为纯色空帧
    const white = new Uint8Array(4 * 2 * 4);
    white.fill(255);
    white[16] = 254;
    white[17] = 254;
    white[18] = 254;
    expect(isUniformColorBitmap({ width: 4, height: 2, data: white })).toBe(true);

    // 包含真实像素变化 → 非空帧
    const mixed = new Uint8Array(white);
    mixed[4 * 4] = 10;
    mixed[4 * 4 + 1] = 20;
    mixed[4 * 4 + 2] = 30;
    expect(isUniformColorBitmap({ width: 4, height: 2, data: mixed })).toBe(false);

    // 同 target 下 md5 一致但 domSignature 变更 → 陈旧帧
    const md5 = computeBufferMd5(a);
    expect(
      detectStaleScreenshot(
        { targetKey: "t1", md5, domSignature: "10:20:Old", url: "https://a.test/", capturedAt: 1 },
        { targetKey: "t1", md5, domSignature: "15:90:New" },
      ),
    ).toBe(true);
    // DOM 未变 → 非陈旧帧
    expect(
      detectStaleScreenshot(
        { targetKey: "t1", md5, domSignature: "10:20:Old", url: "https://a.test/", capturedAt: 1 },
        { targetKey: "t1", md5, domSignature: "10:20:Old" },
      ),
    ).toBe(false);

    expect(classifyScreenshotMode({ fullPage: true })).toBe("full");
    expect(classifyScreenshotMode({ uid: 3 })).toBe("element");
    expect(classifyScreenshotMode({ clip: { x: 0, y: 0, width: 10, height: 10 } })).toBe("clip");
    expect(
      classifyScreenshotMode(
        { fullPage: true },
        {
          tabId: "t",
          tabOwner: "agent",
          tabVisible: false,
          zeroMounted: true,
          bounds: { width: 0, height: 0 },
          hostWindow: { exists: true, visible: true, minimized: false, popped: false },
          usedClip: false,
          captureBeyondViewport: true,
          attempts: 2,
          nudges: 1,
          fallbackClipTried: true,
          fallbackClipUsed: true,
          fallbackToViewportClip: true,
          fullPageCompositeFailed: true,
          elapsedMs: 10,
          ok: true,
          recordedAt: 1,
        },
      ),
    ).toBe("clip");

    expect(isDegradedScreenshotUrl("about:blank")).toBe(true);
    expect(isDegradedScreenshotUrl("chrome-error://chromewebdata/")).toBe(true);
    expect(isDegradedScreenshotUrl("https://app.example/dashboard")).toBe(false);

    const { isDegradedDocument } = await import("./screenshotProvenance");
    expect(isDegradedDocument("about:blank")).toBe(true);
    expect(isDegradedDocument("about:blank", { domNodeCount: 0, bodyTextLength: 0 })).toBe(true);
    expect(isDegradedDocument("about:blank", { domNodeCount: 5414, bodyTextLength: 133538 })).toBe(false);
    expect(isDegradedDocument("about:blank", { domNodeCount: 5, bodyTextLength: 20, hasVisibleContent: false })).toBe(true);
    expect(isDegradedDocument("about:blank", { domNodeCount: 2, bodyTextLength: 0, hasVisibleContent: true })).toBe(false);
    expect(isDegradedDocument("chrome-error://chromewebdata/", { domNodeCount: 200, bodyTextLength: 500, hasVisibleContent: true })).toBe(true);

    const zeroPhysPayload = buildScreenshotErrorPayload({
      code: "BLANK_FRAME",
      message: "blank",
      screenshotMode: "viewport",
      diag: {
        tabId: "tab-2",
        tabOwner: "agent",
        tabVisible: false,
        zeroMounted: true,
        bounds: { width: 0, height: 0 },
        virtualViewport: { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
        hostWindow: { exists: true, visible: true, minimized: false, popped: false },
        usedClip: false,
        captureBeyondViewport: false,
        attempts: 1,
        nudges: 0,
        fallbackClipTried: false,
        fallbackClipUsed: false,
        hostLocked: true,
        elapsedMs: 10,
        ok: true,
        recordedAt: 1,
      },
    });
    expect(zeroPhysPayload.surfaceSize).toBe("1920x1080");
    expect(zeroPhysPayload.surfaceKind).toBe("virtual");
    expect(zeroPhysPayload.physicalSurfaceSize).toBeUndefined();
    expect(zeroPhysPayload.hostLocked).toBe(true);
    expect(String(zeroPhysPayload.hint ?? "")).toMatch(/虚拟表面|virtual surface/i);

    // O-02: 1920x1080 全白画布中仅含 1px 灰色控件边框（落在 32x32 粗采样网格之间）时必须判为非纯色。
    const sparseW = 1920;
    const sparseH = 1080;
    const sparseBuf = new Uint8Array(sparseW * sparseH * 4).fill(255);
    for (let x = 8; x <= 179; x++) {
      const topOff = (8 * sparseW + x) * 4;
      const botOff = (29 * sparseW + x) * 4;
      sparseBuf[topOff] = sparseBuf[topOff + 1] = sparseBuf[topOff + 2] = 118;
      sparseBuf[botOff] = sparseBuf[botOff + 1] = sparseBuf[botOff + 2] = 118;
    }
    expect(isUniformColorBitmap({ width: sparseW, height: sparseH, bitmap: sparseBuf })).toBe(false);
    const pureWhite = new Uint8Array(sparseW * sparseH * 4).fill(255);
    expect(isUniformColorBitmap({ width: sparseW, height: sparseH, bitmap: pureWhite })).toBe(true);

    const lockedPayload = buildScreenshotErrorPayload({
      code: "HOST_LOCKED",
      message: "HOST_LOCKED: screen locked",
      pageId: "p1",
      targetId: "tgt1",
      url: "https://app.example/?token=secret",
      screenshotMode: "full",
    });
    expect(lockedPayload.hostLocked).toBe(true);
    expect(lockedPayload.fullPageCompositeFailed).toBeUndefined();
    expect(lockedPayload.url).not.toContain("secret");

    const compositeTimeoutPayload = buildScreenshotErrorPayload({
      code: "CAPTURE_TIMEOUT",
      message: "CAPTURE_TIMEOUT",
      screenshotMode: "full",
    });
    expect(compositeTimeoutPayload.fullPageCompositeFailed).toBe(true);
  });
});

describe("webAgentCapture 三级 fromSurface=true 降级阶梯", () => {
  it("PNG 首帧 CAPTURE_TIMEOUT → 自动降级 JPEG 捕获并转码 PNG 回传，记录 fallbackFormatFrom/Used", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const dbg = makeFakeDebugger(async (method, params) => {
      calls.push({ method, params });
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      if (method === "Page.captureScreenshot") {
        expect(params.fromSurface).toBe(true);
        if (calls.filter((c) => c.method === "Page.captureScreenshot").length === 1) {
          throw new Error("CAPTURE_TIMEOUT");
        }
        expect(params.format).toBe("jpeg");
        return { data: Buffer.from("jpeg-payload").toString("base64") };
      }
      return {};
    });
    const reencode = vi.fn(() => Buffer.from("png-reencoded").toString("base64"));
    const { host, diags } = makeCaptureHarness(dbg, { reencodeJpegToPng: reencode });

    const out = await captureAgentTabImpl(host, 77, { format: "png" });
    expect(out).toBe(Buffer.from("png-reencoded").toString("base64"));
    expect(reencode).toHaveBeenCalledTimes(1);
    expect(diags[0]).toMatchObject({
      ok: true,
      fallbackFormatFrom: "png",
      fallbackFormatUsed: "jpeg",
      fallbackMethod: "format-jpeg",
    });
  });

  it("整页大图超视口 clip 超时 → 自动撤掉 captureBeyondViewport 降级视口 clip，不抛 INVALID_CLIP", async () => {
    const dbg = makeFakeDebugger(async (method, params) => {
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 320 } };
      if (method === "Page.captureScreenshot") {
        if (params.captureBeyondViewport) {
          throw new Error("CAPTURE_TIMEOUT");
        }
        expect(params.captureBeyondViewport).toBeUndefined();
        expect(params.clip).toEqual({ x: 0, y: 320, width: 1280, height: 720, scale: 1 });
        return { data: Buffer.from("viewport-clip-bytes").toString("base64") };
      }
      return {};
    });
    const { host, diags } = makeCaptureHarness(dbg);

    const out = await captureAgentTabImpl(host, 77, {
      format: "jpeg",
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 1280, height: 6342, scale: 1 },
    });
    expect(out).toBe(Buffer.from("viewport-clip-bytes").toString("base64"));
    expect(diags[0]).toMatchObject({
      ok: true,
      fallbackToViewportClip: true,
      fullPageCompositeFailed: true,
      fallbackMethod: "viewport-clip",
    });
  });

  it("二阶仍 CAPTURE_TIMEOUT → 自动走单帧 Page.startScreencast 兜底且保证 Page.stopScreencast 收口", async () => {
    const methods: string[] = [];
    const dbg = makeFakeDebugger(async (method, _params, ee) => {
      methods.push(method);
      if (method === "Page.captureScreenshot") throw new Error("CAPTURE_TIMEOUT");
      if (method === "Page.startScreencast") {
        setTimeout(() => {
          ee.emit("message", {}, "Page.screencastFrame", {
            data: Buffer.from("screencast-jpeg").toString("base64"),
            sessionId: 9,
          });
        }, 5);
        return {};
      }
      return {};
    });
    const reencode = vi.fn(() => Buffer.from("screencast-as-png").toString("base64"));
    const { host, diags } = makeCaptureHarness(dbg, { reencodeJpegToPng: reencode });

    const out = await captureAgentTabImpl(host, 77, { format: "png", captureBeyondViewport: true });
    expect(out).toBe(Buffer.from("screencast-as-png").toString("base64"));
    expect(methods).toContain("Page.startScreencast");
    expect(methods).toContain("Page.screencastFrameAck");
    expect(methods).toContain("Page.stopScreencast");
    expect(diags[0]).toMatchObject({
      ok: true,
      fallbackMethod: "screencast",
      fullPageCompositeFailed: true,
    });
  });

  it("SHOT-04：fullPage 小数 cssContentSize 统一 ceil，返回帧多 1px 时必须实际 crop 而非原样放行", async () => {
    // 变异点：encodeCaptureWithClip 恢复 Math.abs(widthDiff)<=1 直接 return → cropRects 为空且输出未裁剪 → 预期红。
    const dbg = makeFakeDebugger(async (method, params) => {
      if (method === "Page.getLayoutMetrics") {
        return { cssContentSize: { width: 1280.2, height: 720.2 } };
      }
      if (method === "Page.captureScreenshot") {
        expect(params.clip).toEqual({ x: 0, y: 0, width: 1281, height: 721, scale: 1 });
        expect(params.captureBeyondViewport).toBe(true);
        return { data: Buffer.from("uncropped-full-page").toString("base64") };
      }
      return {};
    });
    nativeImageState.width = 1282;
    nativeImageState.height = 721;
    const { host, diags } = makeCaptureHarness(dbg);

    const out = await captureAgentTabImpl(host, 77, { format: "jpeg", fullPage: true });

    expect(out).toBe(Buffer.from("cropped-jpeg").toString("base64"));
    expect(nativeImageState.cropRects).toEqual([{ x: 0, y: 0, width: 1281, height: 721 }]);
    expect(diags[0]).toMatchObject({ ok: true, usedClip: true, captureBeyondViewport: true });
  });

  it("SHOT-04：0×0 解码帧保留 NO_SURFACE，不被裁剪兜底覆盖成 INVALID_CLIP", async () => {
    // 变异点：finalizeEncoded catch 固定 recordDiag(false,'INVALID_CLIP') → diagnostics.errorCode 断言红。
    const dbg = makeFakeDebugger(async (method) => {
      if (method === "Page.getLayoutMetrics") return { cssContentSize: { width: 100, height: 100 } };
      if (method === "Page.captureScreenshot") return { data: Buffer.from("zero-frame").toString("base64") };
      return {};
    });
    nativeImageState.width = 0;
    nativeImageState.height = 0;
    const { host, diags } = makeCaptureHarness(dbg);
    await expect(captureAgentTabImpl(host, 77, { format: "png", fullPage: true })).rejects.toThrow("NO_SURFACE");
    expect(diags[0]).toMatchObject({ ok: false, errorCode: "NO_SURFACE" });
  });

  it("宿主处于锁屏态且截图超时 → 跳过 screencast 并抛结构化 HOST_LOCKED", async () => {
    const methods: string[] = [];
    const dbg = makeFakeDebugger(async (method) => {
      methods.push(method);
      if (method === "Page.captureScreenshot") throw new Error("CAPTURE_TIMEOUT");
      return {};
    });
    const { host, diags } = makeCaptureHarness(dbg, { isHostLocked: () => true });

    await expect(captureAgentTabImpl(host, 77, { format: "jpeg" })).rejects.toThrow("HOST_LOCKED");
    expect(methods).not.toContain("Page.startScreencast");
    expect(diags[0]).toMatchObject({ ok: false, hostLocked: true, errorCode: "HOST_LOCKED" });
  });
});

describe("screenshotTool 与 visualCompareTool 溯源与白帧自动重拍", () => {
  it("首拍为纯白位图且页面有文本时自动重拍 1 次，并输出 pageId/md5/screenshotMode", async () => {
    const ref = makePageRef();
    const page = {
      url: () => "https://vue3.example/orders?token=abc",
      evaluate: async () => ({
        pageVisible: false,
        documentVisible: false,
        innerWidth: 1920,
        innerHeight: 1080,
        devicePixelRatio: 1,
        readyState: "complete",
        url: "https://vue3.example/orders?token=abc",
        domNodeCount: 42,
        bodyTextLength: 120,
        domSignature: "42:120:Orders:https://vue3.example/orders",
      }),
    } as unknown as Page;

    const blankBuf = Buffer.from("white-frame");
    const realBuf = Buffer.from("real-rendered-frame");
    let shotCount = 0;
    const whitePixels = new Uint8Array(2 * 2 * 4).fill(255);
    const mixedPixels = new Uint8Array([255, 255, 255, 255, 10, 40, 80, 255, 255, 255, 255, 255, 255, 255, 255, 255]);

    const host: TakeScreenshotHost = {
      cdpSession: async () => ({ send: vi.fn() } as unknown as CDPSession),
      captureJpeg: vi.fn(async () => {
        shotCount++;
        return (shotCount === 1 ? blankBuf : realBuf).toString("base64");
      }),
      captureImage: vi.fn(),
      isCurrent: () => true,
      maxInlineChars: 10000,
      pageIdOf: () => "p9",
      decodeImage: (buf) => ({
        width: 2,
        height: 2,
        data: buf.equals(blankBuf) ? whitePixels : mixedPixels,
      }),
      captureDiagnostics: () => ({
        tabId: "tab-1",
        tabOwner: "agent",
        tabVisible: false,
        zeroMounted: true,
        bounds: { width: 0, height: 0 },
        hostWindow: { exists: true, visible: true, minimized: false, popped: false },
        usedClip: false,
        captureBeyondViewport: false,
        attempts: 1,
        nudges: 0,
        fallbackClipTried: false,
        fallbackClipUsed: false,
        fallbackMethod: "screencast",
        elapsedMs: 40,
        ok: true,
        recordedAt: Date.now(),
      }),
    };

    const res = await runTakeScreenshotTool(host, ref, page, {});
    expect(res.isError).toBeUndefined();
    expect(shotCount).toBe(2);
    expect(res.content[0]).toMatchObject({ type: "image", data: realBuf.toString("base64") });
    const text = res.content[1]?.type === "text" ? res.content[1].text : "";
    expect(text).toContain("pageId=p9");
    expect(text).toContain("screenshotMode=viewport");
    expect(text).toContain(`md5=${computeBufferMd5(realBuf)}`);
    expect(text).toContain("provenance=cdp-screencast");
    expect(text).toContain("fallbackMethod=screencast");
    expect(text).not.toContain("token=abc");
  });

  it("visual_compare 截图捕获失败返回结构化 captureFailed:true 错误以区分视觉差异", async () => {
    const dir = makeTmpDir();
    const baselinePath = join(dir, "base.png");
    writeFileSync(baselinePath, Buffer.from("fake-png"));
    const ref = makePageRef();
    const page = {
      url: () => "https://vue3.example/detail",
      evaluate: async () => ({ pageVisible: false, innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 1, readyState: "complete" }),
    } as unknown as Page;

    const host: VisualCompareHost = {
      captureImage: vi.fn(async () => {
        throw new Error("CAPTURE_TIMEOUT");
      }),
      decodeImage: () => ({ width: 1, height: 1, bitmap: Buffer.from([0, 0, 0, 255]) }),
      encodePng: (bmp) => Buffer.from(bmp.bitmap),
      admitReadPath: () => ({ ok: true, realPath: baselinePath }),
      maxInlineChars: 10_000,
      pageIdOf: () => "p4",
      captureDiagnostics: () => ({
        tabId: "tab-4",
        tabOwner: "agent",
        tabVisible: false,
        zeroMounted: true,
        bounds: { width: 0, height: 0 },
        hostWindow: { exists: true, visible: true, minimized: false, popped: false },
        usedClip: false,
        captureBeyondViewport: true,
        attempts: 2,
        nudges: 3,
        fallbackClipTried: true,
        fallbackClipUsed: false,
        fullPageCompositeFailed: true,
        elapsedMs: 12000,
        ok: false,
        errorCode: "CAPTURE_TIMEOUT",
        recordedAt: Date.now(),
      }),
    };

    const res = await runVisualCompareTool(host, "s1", ref, page, { baselinePath, fullPage: true });
    expect(res.isError).toBe(true);
    const json = JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "{}") as {
      errorCode: string;
      captureFailed: boolean;
      pageId: string;
      fullPageCompositeFailed: boolean;
    };
    expect(json.errorCode).toBe("CAPTURE_TIMEOUT");
    expect(json.captureFailed).toBe(true);
    expect(json.pageId).toBe("p4");
    expect(json.fullPageCompositeFailed).toBe(true);
  });

  it("H%256===0 2D 网格采样、screenshotMode/format 防误判、魔数降级识别与 baseline 先解码", async () => {
    // 1) H=256 的 W×H 位图中只在非第 0 列（竖条纹 x=124）有内容：旧线性步长全落 x=0 漏检，2D 网格必检出 false
    const w = 256;
    const h = 256;
    const rgba = new Uint8Array(w * h * 4);
    rgba.fill(255);
    for (let y = 0; y < h; y++) {
      const idx = (y * w + 124) * 4;
      rgba[idx] = 20;
      rgba[idx + 1] = 40;
      rgba[idx + 2] = 60;
    }
    expect(isUniformColorBitmap({ width: w, height: h, data: rgba })).toBe(false);

    // 2) 模式或格式变化时不误判为陈旧帧
    const sameMd5 = computeBufferMd5(Buffer.from("same-bytes"));
    expect(
      detectStaleScreenshot(
        { targetKey: "t1", md5: sameMd5, domSignature: "old", screenshotMode: "viewport", format: "jpeg", url: "https://a.test/", capturedAt: 1 },
        { targetKey: "t1", md5: sameMd5, domSignature: "new", screenshotMode: "full", format: "jpeg" },
      ),
    ).toBe(false);
    expect(
      detectStaleScreenshot(
        { targetKey: "t1", md5: sameMd5, domSignature: "old", screenshotMode: "viewport", format: "png", url: "https://a.test/", capturedAt: 1 },
        { targetKey: "t1", md5: sameMd5, domSignature: "new", screenshotMode: "viewport", format: "jpeg" },
      ),
    ).toBe(false);

    // 3) 魔数识别 JPEG 并修正 fullPage 降级时的 shotClipMap → shotScale 回落
    const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    expect(detectImageFormatFromBuffer(jpegHeader, "png")).toBe("jpeg");
    const ref = makePageRef();
    ref.bucket.origin = "builtin";
    const shotPage = {
      url: () => "https://a.example/",
      isClosed: () => false,
      viewportSize: () => ({ width: 1280, height: 720 }),
      evaluate: async () => "0,0,1280,3000",
    } as unknown as Page;
    ref.page = shotPage;
    ref.shotClipMap = { originX: 0, originY: 0, shotW: 1280, shotH: 3000, cssW: 1280, cssH: 3000, beyondViewport: true };
    const ss = new BrowserScreenshot({
      getPageCdp: async () => ({
        send: async (m: string) =>
          m === "Page.getLayoutMetrics"
            ? { cssContentSize: { width: 1280, height: 3000 } }
            : { data: jpegHeader.toString("base64") },
      }) as unknown as CDPSession,
      readImageSize: () => ({ width: 1280, height: 720 }),
      isCurrent: (_r, p) => p === shotPage,
      captureDiagnostics: () => ({
        tabId: "t1",
        tabOwner: "agent",
        tabVisible: false,
        zeroMounted: true,
        bounds: { width: 0, height: 0 },
        hostWindow: { exists: true, visible: true, minimized: false, popped: false },
        usedClip: false,
        captureBeyondViewport: true,
        attempts: 2,
        nudges: 0,
        fallbackClipTried: true,
        fallbackClipUsed: true,
        fallbackToViewportClip: true,
        fullPageCompositeFailed: true,
        fallbackMethod: "viewport-clip",
        elapsedMs: 100,
        ok: true,
        recordedAt: Date.now() + 100,
      }),
    });
    const capRes = await ss.captureImage(ref, shotPage, { format: "png", fullPage: true });
    expect(capRes.format).toBe("jpeg");
    expect(capRes.mimeType).toBe("image/jpeg");
    expect(ref.shotClipMap).toBeUndefined();
    expect(ref.shotScale).toEqual({ shotW: 1280, shotH: 720, cssW: 1280, cssH: 720 });

    // 4) screencastFallbackInFlight 并发保护：进行中时直接跳过且完成后自动复位
    const dbg = makeFakeDebugger(async () => ({}));
    const { host: capHost } = makeCaptureHarness(dbg);
    const hitTab = capHost.findTabByWc(77)!.tab;
    hitTab.screencastFallbackInFlight = true;
    dbg.sendCommand.mockImplementation(async (method: string) => {
      if (method === "Page.captureScreenshot") throw new Error("CAPTURE_TIMEOUT");
      return {};
    });
    await expect(captureAgentTabImpl(capHost, 77, { format: "jpeg" })).rejects.toThrow(/CAPTURE_TIMEOUT/);
    expect(dbg.sendCommand).not.toHaveBeenCalledWith("Page.startScreencast", expect.anything());
    hitTab.screencastFallbackInFlight = false;

    // 5) runVisualCompareTool：baseline 解码失败不标 captureFailed；fullPage 降级时拒绝继续比较
    const tmp = makeTmpDir();
    const badBase = join(tmp, "bad.png");
    writeFileSync(badBase, "bad");
    const captureMock = vi.fn(async () => ({
      buffer: jpegHeader,
      base64: jpegHeader.toString("base64"),
      format: "png" as const,
      mimeType: "image/png",
    }));
    const decodeErrRes = await runVisualCompareTool(
      {
        captureImage: captureMock,
        decodeImage: () => {
          throw new Error("corrupt baseline");
        },
        encodePng: (bmp) => Buffer.from(bmp.bitmap),
        admitReadPath: () => ({ ok: true, realPath: badBase }),
        maxInlineChars: 10_000,
      },
      "s1",
      ref,
      shotPage,
      { baselinePath: badBase },
    );
    expect(decodeErrRes.isError).toBe(true);
    expect(captureMock).not.toHaveBeenCalled();

    const downgradeCompareRes = await runVisualCompareTool(
      {
        captureImage: captureMock,
        decodeImage: () => ({ width: 4, height: 4, bitmap: Buffer.alloc(64, 255) }),
        encodePng: (bmp) => Buffer.from(bmp.bitmap),
        admitReadPath: () => ({ ok: true, realPath: badBase }),
        maxInlineChars: 10_000,
        captureDiagnostics: () => ({
          tabId: "t1",
          tabOwner: "agent",
          tabVisible: false,
          zeroMounted: true,
          bounds: { width: 0, height: 0 },
          hostWindow: { exists: true, visible: true, minimized: false, popped: false },
          usedClip: false,
          captureBeyondViewport: true,
          attempts: 2,
          nudges: 0,
          fallbackClipTried: true,
          fallbackClipUsed: true,
          fallbackToViewportClip: true,
          fullPageCompositeFailed: true,
          elapsedMs: 10,
          ok: true,
          recordedAt: Date.now() + 100,
        }),
      },
      "s1",
      ref,
      shotPage,
      { baselinePath: badBase, fullPage: true },
    );
    expect(downgradeCompareRes.isError).toBe(true);
    expect(JSON.parse(downgradeCompareRes.content[0]?.type === "text" ? downgradeCompareRes.content[0].text : "{}")).toMatchObject({
      captureFailed: true,
      fullPageCompositeFailed: true,
    });
  });

  it("Review 回归：短 fullPage 不误禁 fallback；空 CDP / ensureDebugger 报错不被 NO_SURFACE 吞掉；non-timeout 重试失败不走 screencast；visualCompare screencast 拒绝并清理 stabilize", async () => {
    // 1) 短 fullPage (800x400 < 1280x720) 仍进入 viewport-clip 回退；后台隐藏 agent 页保留 focus emulation，切到可见时才关闭（B-05）
    const dbgShort = makeFakeDebugger(async (method, params) => {
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      if (method === "Page.captureScreenshot") {
        if (params.captureBeyondViewport) throw new Error("CAPTURE_TIMEOUT");
        return { data: Buffer.from("short-full-fallback").toString("base64") };
      }
      return {};
    });
    const { host: shortHost, diags: shortDiags } = makeCaptureHarness(dbgShort);
    const shortOut = await captureAgentTabImpl(shortHost, 77, {
      format: "jpeg",
      fullPage: true,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 800, height: 400, scale: 1 },
    });
    expect(shortOut).toBe(Buffer.from("short-full-fallback").toString("base64"));
    expect(shortDiags[0]).toMatchObject({ ok: true, fallbackMethod: "viewport-clip" });
    expect(dbgShort.sendCommand).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", { enabled: true });
    expect(dbgShort.sendCommand).not.toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", { enabled: false });

    // 1b) 若截图期间 agent 页切为可见，finally 应关闭临时 focus emulation
    let flipVis = false;
    let duringOrAfterCapture = false;
    const dbgFlip = makeFakeDebugger(async (method) => {
      if (method === "Page.captureScreenshot") {
        flipVis = true;
        duringOrAfterCapture = true;
        return { data: Buffer.from("vis-after-cap").toString("base64") };
      }
      return {};
    });
    const { host: flipHost } = makeCaptureHarness(dbgFlip);
    flipHost.isTabVisible = () => (duringOrAfterCapture ? flipVis : false);
    await captureAgentTabImpl(flipHost, 77, { format: "jpeg" });
    expect(dbgFlip.sendCommand).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", { enabled: true });
    expect(dbgFlip.sendCommand).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", { enabled: false });

    // 2) hidden tab 上 CDP 返回空数据抛 CAPTURE_EMPTY，而非误报 NO_SURFACE
    const dbgEmpty = makeFakeDebugger(async (method) => (method === "Page.captureScreenshot" ? { data: "" } : {}));
    const { host: emptyHost, diags: emptyDiags } = makeCaptureHarness(dbgEmpty);
    await expect(captureAgentTabImpl(emptyHost, 77, { format: "jpeg" })).rejects.toThrow("CAPTURE_EMPTY");
    expect(emptyDiags[0]?.errorCode).toBe("CAPTURE_EMPTY");

    // 3) ensureDebugger 抛错时透传原因而不覆盖为 NO_SURFACE
    const { host: dbgFailHost } = makeCaptureHarness(dbgEmpty);
    dbgFailHost.ensureDebugger = async () => {
      throw new Error("CAPTURE_TIMEOUT: debugger attach timed out");
    };
    await expect(captureAgentTabImpl(dbgFailHost, 77, { format: "jpeg" })).rejects.toThrow("CAPTURE_TIMEOUT");

    // 4) 重试期间非超时错（INVALID_CLIP）不被 screencast fallback 掩盖
    let callN = 0;
    const dbgRetryClip = makeFakeDebugger(async (method) => {
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, y: 0 } };
      if (method === "Page.captureScreenshot") {
        callN++;
        if (callN === 1) throw new Error("CAPTURE_TIMEOUT");
        throw new Error("INVALID_CLIP: negative rect");
      }
      return {};
    });
    const { host: retryClipHost } = makeCaptureHarness(dbgRetryClip);
    await expect(captureAgentTabImpl(retryClipHost, 77, { format: "jpeg" })).rejects.toThrow("INVALID_CLIP");
    expect(dbgRetryClip.sendCommand).not.toHaveBeenCalledWith("Page.startScreencast", expect.anything());

    // 5) visualCompareTool：fullPage 走 screencast 回退时亦拒比，且在 probe/return 前拆除 stabilize <style>
    const tmpDir = makeTmpDir();
    const basePng = join(tmpDir, "base.png");
    writeFileSync(basePng, "base");
    const evalOps: string[] = [];
    const compPage = {
      url: () => "https://example.com/",
      evaluate: vi.fn(async (arg: unknown) => {
        const s = typeof arg === "string" ? arg : String(arg);
        if (s.includes("data-cs-visual-stabilize") && s.includes("remove()")) {
          evalOps.push("remove-style");
          return true;
        }
        if (s.includes("data-cs-visual-stabilize")) {
          evalOps.push("apply-style");
          return true;
        }
        evalOps.push("probe-env");
        return { pageVisible: true, innerWidth: 1280, innerHeight: 720, readyState: "complete" };
      }),
    } as unknown as Page;
    const compRes = await runVisualCompareTool(
      {
        captureImage: async () => ({
          buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          base64: "iVBOR",
          format: "png",
          mimeType: "image/png",
        }),
        decodeImage: () => ({ width: 4, height: 4, bitmap: Buffer.alloc(64, 255) }),
        encodePng: (bmp) => Buffer.from(bmp.bitmap),
        admitReadPath: () => ({ ok: true, realPath: basePng }),
        maxInlineChars: 10_000,
        captureDiagnostics: () => ({
          tabId: "t1",
          tabOwner: "agent",
          tabVisible: false,
          zeroMounted: true,
          bounds: { width: 0, height: 0 },
          hostWindow: { exists: true, visible: true, minimized: false, popped: false },
          usedClip: false,
          captureBeyondViewport: true,
          attempts: 2,
          nudges: 0,
          fallbackClipTried: false,
          fallbackClipUsed: false,
          fallbackMethod: "screencast",
          elapsedMs: 10,
          ok: true,
          recordedAt: Date.now() + 100,
        }),
      },
      "s1",
      makePageRef(),
      compPage,
      { baselinePath: basePng, fullPage: true, stabilize: true },
    );
    expect(compRes.isError).toBe(true);
    expect(JSON.parse(compRes.content[0]?.type === "text" ? compRes.content[0].text : "{}")).toMatchObject({
      errorCode: "CAPTURE_TIMEOUT",
      captureFailed: true,
    });
    const removeIdx = evalOps.indexOf("remove-style");
    const probeIdx = evalOps.indexOf("probe-env");
    expect(removeIdx).toBeGreaterThan(-1);
    expect(probeIdx).toBeGreaterThan(removeIdx);
  });
});
