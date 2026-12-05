import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { CDPSession, Page } from "playwright-core";
import type { FsGuardRule } from "@shared/types";

import { setMainLang } from "../i18n";

import type { PageRef } from "./pageRef";
import { computeBufferMd5 } from "./screenshotProvenance";
import {
  admitSavePath,
  resolveScreenshotFormat,
  runTakeScreenshotTool,
  summarizeTakeScreenshotArgs,
  validateTakeScreenshotArgs,
  type TakeScreenshotHost,
} from "./screenshotTool";
import { UidRegistry } from "./snapshot";

function makeRef(): PageRef {
  return {
    page: undefined,
    creating: undefined,
    pageUrl: undefined,
    pageTitle: undefined,
    screenshot: undefined,
    screenshotAt: 0,
    origin: "browser",
    ownsPage: true,
    appLabel: undefined,
    appConnId: undefined,
    appPages: new Set(),
    builtinPageMeta: new Map(),
    uidRegistry: new UidRegistry(),
    snapPage: undefined,
    lastSnapshotText: undefined,
    sensitiveUids: new Set(),
  };
}

const dirs: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cs-shot-tool-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("screenshotTool — 参数校验与 filePath 安全准入", () => {
  it("拒绝 png+quality、uid+fullPage、uid+clip、fullPage+clip 与非法 format", () => {
    expect(validateTakeScreenshotArgs({ format: "bmp" })).toContain("format");
    expect(validateTakeScreenshotArgs({ format: "png", quality: 80 })).toContain("png");
    expect(validateTakeScreenshotArgs({ filePath: "out.png", quality: 80 })).toContain("png");
    expect(validateTakeScreenshotArgs({ uid: 1, fullPage: true })).toContain("同时使用");
    expect(validateTakeScreenshotArgs({ uid: 1, clip: { x: 0, y: 0, width: 10, height: 10 } })).toContain("同时使用");
    expect(validateTakeScreenshotArgs({ fullPage: true, clip: { x: 0, y: 0, width: 10, height: 10 } })).toContain("同时使用");

    expect(validateTakeScreenshotArgs({ format: "webp", quality: 85, fullPage: true })).toBeUndefined();
    expect(resolveScreenshotFormat({ filePath: "/tmp/a.WEBP" })).toBe("webp");
    expect(resolveScreenshotFormat({ filePath: "/tmp/a.png" })).toBe("png");
    expect(summarizeTakeScreenshotArgs({ uid: 5, format: "webp", filePath: "/a/b/shot.webp" })).toBe("uid=5 webp file=shot.webp");
  });

  it("admitSavePath：限定根目录、解析相对路径到工作区、拦 symlink 与 fsGuard", () => {
    const ws = makeTmp();
    const outside = makeTmp();
    const dl = makeTmp();
    mkdirSync(join(ws, "shots"), { recursive: true });
    const linkDir = join(ws, "escape");
    symlinkSync(outside, linkDir);
    const rules: FsGuardRule[] = [
      { id: "r1", ops: ["edit"], pattern: join(ws, ".env.local"), effect: "deny" },
    ];

    expect(admitSavePath("shots/a.png", { roots: [ws, dl], guardRules: rules })).toEqual({
      ok: true,
      realPath: join(ws, "shots", "a.png"),
    });
    expect(admitSavePath("a.png", { roots: ["", dl] })).toEqual({ ok: false, reason: "no-roots" });
    expect(admitSavePath(join(outside, "evil.png"), { roots: [ws, dl] })).toEqual({
      ok: false,
      reason: "outside-roots",
    });
    expect(admitSavePath(join(ws, "escape", "x.png"), { roots: [ws, dl] })).toEqual({
      ok: false,
      reason: "outside-roots",
    });
    const leafLink = join(ws, "leaf.png");
    writeFileSync(join(outside, "t.png"), "x");
    symlinkSync(join(outside, "t.png"), leafLink);
    expect(admitSavePath(leafLink, { roots: [ws] })).toEqual({ ok: false, reason: "symlink" });
    expect(admitSavePath(join(ws, ".env.local"), { roots: [ws], guardRules: rules })).toEqual({
      ok: false,
      reason: "guard-denied",
    });
  });
});

describe("screenshotTool — execution", () => {
  it("默认 inline JPEG 走 legacy captureJpeg 保持兼容；filePath / webp / fullPage 走 captureImage 且原子写盘", async () => {
    const ref = makeRef();
    const ws = makeTmp();
    const captureJpeg = vi.fn(async () => "jpeg-b64");
    const captureImage = vi.fn(async () => ({
      buffer: Buffer.from("webp-binary"),
      base64: Buffer.from("webp-binary").toString("base64"),
      format: "webp" as const,
      mimeType: "image/webp",
    }));
    const host: TakeScreenshotHost = {
      cdpSession: async () => ({ send: vi.fn() }) as unknown as CDPSession,
      captureJpeg,
      captureImage,
      isCurrent: () => true,
      maxInlineChars: 100,
    };

    const r1 = await runTakeScreenshotTool(host, ref, {} as Page, {});
    expect(captureJpeg).toHaveBeenCalledTimes(1);
    expect(captureImage).not.toHaveBeenCalled();
    expect(r1.content[0]).toEqual({ type: "image", data: "jpeg-b64", mimeType: "image/jpeg" });
    expect(ref.screenshot).toBe("data:image/jpeg;base64,jpeg-b64");

    const outPath = join(ws, "sub", "full.webp");
    const r2 = await runTakeScreenshotTool(
      host,
      ref,
      {} as Page,
      { fullPage: true, format: "webp", filePath: "sub/full.webp" },
      outPath,
    );
    expect(r2.isError).toBeUndefined();
    expect(captureImage).toHaveBeenCalledWith(ref, expect.anything(), {
      format: "webp",
      fullPage: true,
    });
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath).toString("utf8")).toBe("webp-binary");
  });

  it("uid 元素截图：超视口元素自动切 beyondViewport 文档裁剪坐标，元素卸载报 INVALID_CLIP", async () => {
    const ref = makeRef();
    const uid = ref.uidRegistry.getOrAssign("f1_77");
    const cdp = {
      send: vi.fn(async (method: string) => {
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-77" } };
        if (method === "Runtime.callFunctionOn") {
          return {
            result: {
              value: {
                ok: true,
                beyondViewport: true,
                clip: { x: 10, y: 1200, width: 300, height: 150 },
              },
            },
          };
        }
        return {};
      }),
    } as unknown as CDPSession;
    const captureImage = vi.fn(async () => ({
      buffer: Buffer.from("png"),
      base64: "cG5n",
      format: "png" as const,
      mimeType: "image/png",
    }));
    const host: TakeScreenshotHost = {
      cdpSession: async () => cdp,
      captureJpeg: vi.fn(async () => "jpeg"),
      captureImage,
      isCurrent: () => true,
      maxInlineChars: 1000,
    };

    const r = await runTakeScreenshotTool(host, ref, {} as Page, { uid, format: "png" });
    expect(r.isError).toBeUndefined();
    expect(captureImage).toHaveBeenCalledWith(ref, expect.anything(), {
      format: "png",
      clip: { x: 10, y: 1200, width: 300, height: 150 },
      captureBeyondViewport: true,
    });
    expect(r.content[0]).toEqual({ type: "image", data: "cG5n", mimeType: "image/png" });

    const missing = await runTakeScreenshotTool(host, ref, {} as Page, { uid: 999, format: "png" });
    expect(missing.isError).toBe(true);
    expect(JSON.parse(missing.content[0]?.type === "text" ? missing.content[0].text : "{}").errorCode).toBe(
      "INVALID_CLIP",
    );
  });

  it("B-m5/A-m6 requireDirectory=true 拒绝已有普通文件，视口截图写入 ref.screenshotUrl", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-ss-m5-"));
    try {
      const existingFile = join(dir, "occupied.txt");
      writeFileSync(existingFile, "data", "utf8");
      const { admitSavePath } = await import("./screenshotTool");
      expect(
        admitSavePath(existingFile, { roots: [dir], allowDirectory: true, requireDirectory: true }),
      ).toEqual({ ok: false, reason: "not-directory" });

      const ref = makeRef();
      const page = { url: () => "https://ss.example/view" } as unknown as Page;
      const host: TakeScreenshotHost = {
        cdpSession: async () => ({} as CDPSession),
        captureJpeg: vi.fn(async () => "b64"),
        captureImage: vi.fn(async () => ({ buffer: Buffer.from("j"), base64: "b64", format: "jpeg" as const, mimeType: "image/jpeg" })),
        isCurrent: () => true,
        maxInlineChars: 1000,
      };
      const r = await runTakeScreenshotTool(host, ref, page, {});
      expect(r.isError).toBeUndefined();
      expect(ref.screenshotUrl).toBe("https://ss.example/view");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BVT #1/#2：take_screenshot 附带 targetId 证据标记；uid 0×0 矩形返回含节点与视口原因的诊断信息", async () => {
    const ref = makeRef();
    const uid = ref.uidRegistry.getOrAssign("f1_88");
    const page = {
      url: () => "https://spa.example/ui/",
      evaluate: async () => ({ pageVisible: false, readyState: "complete", innerWidth: 0, innerHeight: 0, devicePixelRatio: 1 }),
    } as unknown as Page;
    ref.builtinPageMeta.set(page, {
      tabId: "tab-agent",
      targetId: "target-vue-spa",
      epoch: 1,
      url: "https://spa.example/ui/",
      title: "Vue SPA",
      owner: "agent",
      active: false,
      visible: false,
    });
    const cdp = {
      send: vi.fn(async (method: string) => {
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-88" } };
        if (method === "Runtime.callFunctionOn") {
          return {
            result: {
              value: {
                ok: false,
                reason: "元素几何尺寸为 0×0（<micro-app> display=contents，视口 0×0）",
              },
            },
          };
        }
        return {};
      }),
    } as unknown as CDPSession;
    const host: TakeScreenshotHost = {
      cdpSession: async () => cdp,
      captureJpeg: vi.fn(async () => {
        ref.lastScreenshotSurface = "page";
        ref.lastScreenshotProvenance = "cdp-surface";
        return "jpeg-b64";
      }),
      captureImage: vi.fn(async () => ({
        buffer: Buffer.from("png"),
        base64: "cG5n",
        format: "png" as const,
        mimeType: "image/png",
        surface: "page" as const,
        provenance: "cdp-surface" as const,
      })),
      isCurrent: () => true,
      maxInlineChars: 1000,
    };

    const okShot = await runTakeScreenshotTool(host, ref, page, {});
    expect(okShot.isError).toBeUndefined();
    const noteText = okShot.content[1]?.type === "text" ? okShot.content[1].text : "";
    expect(noteText).toContain("surface=page");
    expect(noteText).toContain("provenance=cdp-surface");
    expect(noteText).toContain("targetId=target-vue-spa");

    // NO_SURFACE hint 不再误导传 captureBeyondViewport=true，并提示勿强传 fromSurface=false
    const noSurfaceHost: TakeScreenshotHost = {
      ...host,
      captureJpeg: vi.fn(async () => {
        throw new Error("NO_SURFACE: renderer unavailable");
      }),
    };
    const noSurfRes = await runTakeScreenshotTool(noSurfaceHost, ref, page, {});
    expect(noSurfRes.isError).toBe(true);
    const noSurfJson = JSON.parse(noSurfRes.content[0]?.type === "text" ? noSurfRes.content[0].text : "{}") as {
      errorCode: string;
      hint?: string;
    };
    expect(noSurfJson.errorCode).toBe("NO_SURFACE");
    expect(noSurfJson.hint).toContain("fromSurface=false");
    expect(noSurfJson.hint).not.toContain("captureBeyondViewport=true");

    const zeroRect = await runTakeScreenshotTool(host, ref, page, { uid, format: "png" });
    expect(zeroRect.isError).toBe(true);
    const parsed = JSON.parse(zeroRect.content[0]?.type === "text" ? zeroRect.content[0].text : "{}") as {
      errorCode: string;
      error: string;
    };
    expect(parsed.errorCode).toBe("INVALID_CLIP");
    expect(parsed.error).toContain("视口 0×0");
    expect(parsed.error).toContain("micro-app");

    const oversizeHost: TakeScreenshotHost = {
      ...host,
      captureJpeg: vi.fn(async () => undefined),
    };
    const oversize = await runTakeScreenshotTool(oversizeHost, ref, page, {});
    expect(oversize.isError).toBe(true);
    expect(oversize.content[0]?.type === "text" ? oversize.content[0].text : "").toContain("SCREENSHOT_TOO_LARGE");

    // Windows 反馈 #2/#5：CAPTURE_TIMEOUT 附带结构化 diagnostics 与可操作 hint（不只有裸 CAPTURE_TIMEOUT）
    const timeoutHost: TakeScreenshotHost = {
      ...host,
      captureJpeg: vi.fn(async () => {
        throw new Error("cdpSession.send: Protocol error (Page.captureScreenshot): CAPTURE_TIMEOUT");
      }),
      captureDiagnostics: () => ({
        tabId: "tab-2",
        tabOwner: "agent",
        tabVisible: false,
        zeroMounted: true,
        bounds: { width: 0, height: 0 },
        virtualViewport: { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
        hostWindow: { exists: true, visible: true, minimized: false, popped: false },
        usedClip: false,
        captureBeyondViewport: false,
        attempts: 2,
        nudges: 5,
        fallbackClipTried: true,
        fallbackClipUsed: false,
        elapsedMs: 13100,
        ok: false,
        errorCode: "CAPTURE_TIMEOUT",
        recordedAt: Date.now(),
      }),
    };
    const timedOut = await runTakeScreenshotTool(timeoutHost, ref, page, {});
    expect(timedOut.isError).toBe(true);
    const timeoutJson = JSON.parse(timedOut.content[0]?.type === "text" ? timedOut.content[0].text : "{}") as {
      errorCode: string;
      hint?: string;
      diagnostics?: { attempts: number; fallbackClipTried: boolean; tabVisible: boolean };
    };
    expect(timeoutJson.errorCode).toBe("CAPTURE_TIMEOUT");
    expect(timeoutJson.hint).toContain("show_page");
    expect(timeoutJson.hint).toContain("clip");
    expect(timeoutJson.diagnostics).toMatchObject({
      attempts: 2,
      fallbackClipTried: true,
      tabVisible: false,
    });
  });

  it("mainLang=en 时 NO_SURFACE 与 SCREENSHOT_TOO_LARGE 返回英文提示（含超预算与空白 capture 两分支）", async () => {
    setMainLang("en");
    try {
      const ref = makeRef();
      const page = {
        url: () => "https://example.com/",
        evaluate: async () => ({ pageVisible: true, readyState: "complete", innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1 }),
      } as unknown as Page;
      const baseHost: TakeScreenshotHost = {
        cdpSession: async () => ({ send: vi.fn(async () => ({})) } as unknown as CDPSession),
        captureJpeg: vi.fn(async () => "a".repeat(50)),
        captureImage: vi.fn(async () => ({
          buffer: Buffer.from("jpeg"),
          base64: "a".repeat(50),
          format: "jpeg" as const,
          mimeType: "image/jpeg",
        })),
        isCurrent: () => true,
        maxInlineChars: 10,
      };

      const noSurf = await runTakeScreenshotTool(
        { ...baseHost, captureJpeg: vi.fn(async () => { throw new Error("NO_SURFACE: empty"); }) },
        ref,
        page,
        {},
      );
      expect(noSurf.isError).toBe(true);
      const noSurfJson = JSON.parse(noSurf.content[0]?.type === "text" ? noSurf.content[0].text : "{}") as { errorCode: string; hint: string };
      expect(noSurfJson.errorCode).toBe("NO_SURFACE");
      expect(noSurfJson.hint).toContain("Background page rendering surface is unavailable");

      const emptyCap = await runTakeScreenshotTool(
        { ...baseHost, captureJpeg: vi.fn(async () => undefined) },
        ref,
        page,
        {},
      );
      expect(emptyCap.isError).toBe(true);
      const emptyJson = JSON.parse(emptyCap.content[0]?.type === "text" ? emptyCap.content[0].text : "{}") as { errorCode: string; error: string; hint: string };
      expect(emptyJson.errorCode).toBe("SCREENSHOT_TOO_LARGE");
      expect(emptyJson.error).toBe("Screenshot exceeded budget limit and was discarded");
      expect(emptyJson.hint).toContain("Pass clip to capture a smaller region");

      const overBudget = await runTakeScreenshotTool(baseHost, ref, page, {});
      expect(overBudget.isError).toBe(true);
      const overJson = JSON.parse(overBudget.content[0]?.type === "text" ? overBudget.content[0].text : "{}") as { errorCode: string; error: string; hint: string };
      expect(overJson.error).toBe("Screenshot exceeded budget limit (50 chars > 10) and was discarded");
      expect(overJson.hint).toContain("Pass filePath to save to workspace/downloads");
    } finally {
      setMainLang("zh");
    }
  });

  it("Review 回归：JPEG 转存 .png 时保留原始采集帧 provenance，同帧+DOM变化二次保存仍命中 stale=true", async () => {
    const dir = makeTmp();
    const outPng = join(dir, "cap.png");
    const ref = makeRef();
    const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    let domVer = 1;
    const page = {
      url: () => "https://example.com/app",
      evaluate: async () => ({
        pageVisible: true,
        innerWidth: 1280,
        innerHeight: 800,
        devicePixelRatio: 1,
        readyState: "complete",
        url: "https://example.com/app",
        domNodeCount: 10 + domVer,
        bodyTextLength: 50,
        domSignature: `sig-${domVer}`,
      }),
    } as unknown as Page;
    let shotCount = 0;
    const host: TakeScreenshotHost = {
      cdpSession: async () => ({ send: vi.fn(async () => ({})) } as unknown as CDPSession),
      captureJpeg: vi.fn(async () => jpegBuf.toString("base64")),
      captureImage: vi.fn(async () => {
        shotCount++;
        return {
          buffer: jpegBuf,
          base64: jpegBuf.toString("base64"),
          format: "jpeg" as const,
          mimeType: "image/jpeg",
          surface: "page" as const,
          provenance: "cdp-surface" as const,
        };
      }),
      decodeImage: () => ({ width: 2, height: 2, bitmap: new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]) }),
      encodePng: () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 99]),
      isCurrent: () => true,
      maxInlineChars: 10_000,
    };

    const first = await runTakeScreenshotTool(host, ref, page, { format: "png", filePath: outPng }, outPng);
    expect(first.isError).toBeUndefined();
    expect(ref.lastScreenshotProvenanceRecord?.format).toBe("jpeg");

    domVer = 2;
    const second = await runTakeScreenshotTool(host, ref, page, { format: "png", filePath: outPng }, outPng);
    expect(second.isError).toBeUndefined();
    expect(second.content[0]?.type === "text" ? second.content[0].text : "").toContain("stale=true");
    expect(shotCount).toBe(3); // 首轮 1 次 + 次轮命中 stale 重拍 1 次
  });

  it("Major #8：内联缩放或按 scale 落盘时证据 md5 匹配交付字节，而 provenance 保留原始帧 md5", async () => {
    const dir = makeTmp();
    const outJpg = join(dir, "scaled.jpg");
    const rawJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 10, 20, 30, 40]);
    const resizedInlineJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 99, 88]);
    const resizedScaleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 77, 66]);
    const rawMd5 = computeBufferMd5(rawJpeg);
    const resizedInlineMd5 = computeBufferMd5(resizedInlineJpeg);
    const resizedScaleMd5 = computeBufferMd5(resizedScaleJpeg);

    const ref = makeRef();
    const page = {
      url: () => "https://example.com/shot",
      evaluate: async () => ({
        pageVisible: true,
        innerWidth: 2000,
        innerHeight: 1200,
        devicePixelRatio: 1,
        readyState: "complete",
        url: "https://example.com/shot",
        domNodeCount: 5,
        bodyTextLength: 50,
        domSignature: "sig-scale",
      }),
    } as unknown as Page;

    const host: TakeScreenshotHost = {
      cdpSession: async () => ({ send: vi.fn(async () => ({})) } as unknown as CDPSession),
      captureJpeg: vi.fn(async () => rawJpeg.toString("base64")),
      captureImage: vi.fn(async () => ({
        buffer: rawJpeg,
        base64: rawJpeg.toString("base64"),
        format: "jpeg" as const,
        mimeType: "image/jpeg",
        surface: "page" as const,
        provenance: "cdp-surface" as const,
      })),
      decodeImage: () => ({
        width: 2400,
        height: 1400,
        bitmap: new Uint8Array(2400 * 1400 * 4).fill(120),
      }),
      resizeImage: (_buf, opts) => ({
        buffer: opts.width === 1200 ? resizedScaleJpeg : resizedInlineJpeg,
        width: opts.width,
        height: opts.height,
        origWidth: 2400,
        origHeight: 1400,
      }),
      isCurrent: () => true,
      maxInlineChars: 100_000,
    };

    const inlineRes = await runTakeScreenshotTool(host, ref, page, {});
    const inlineText = inlineRes.content.find((c) => c.type === "text")?.text ?? "";
    expect(inlineText).toContain(`md5=${resizedInlineMd5}`);
    expect(inlineText).not.toContain(`md5=${rawMd5}`);
    expect(ref.lastScreenshotProvenanceRecord?.md5).toBe(rawMd5);
    expect(ref.lastScreenshotProvenanceRecord?.format).toBe("jpeg");

    const ref2 = makeRef();
    const saveRes = await runTakeScreenshotTool(
      host,
      ref2,
      page,
      { filePath: outJpg, scale: 0.5 },
      outJpg,
    );
    const saveText = saveRes.content.find((c) => c.type === "text")?.text ?? "";
    const diskMd5 = computeBufferMd5(readFileSync(outJpg));
    expect(diskMd5).toBe(resizedScaleMd5);
    expect(saveText).toContain(`md5=${diskMd5}`);
    expect(saveText).not.toContain(`md5=${rawMd5}`);
  });
});
