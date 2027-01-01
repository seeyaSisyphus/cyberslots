import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { CDPSession, Page } from "playwright-core";
import type { FsGuardRule } from "@shared/types";

import { setMainLang } from "../i18n";

import type { PageRuntimeSession } from "./pageRuntimeSession";
import { createTestPageSession } from "./pageSessionTestHelpers";
import { computeBufferMd5 } from "./screenshotProvenance";
import {
  admitSavePath,
  resolveScreenshotFormat,
  runTakeScreenshotTool,
  summarizeTakeScreenshotArgs,
  validateTakeScreenshotArgs,
  type TakeScreenshotHost,
} from "./screenshotTool";
function makeRef(): PageRuntimeSession {
  return createTestPageSession().session;
}

const dirs: string[] = [];
function makeTmp(): string {
  // realpath：Windows 的 tmpdir() 可能给 8.3 短名（RUNNER~1），准入侧实解析后返回长名，
  // 不先归一化会让「产品输出 vs 测试期望」在同一目录上判成两个字符串。
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-shot-tool-")));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function resultText(res: Awaited<ReturnType<typeof runTakeScreenshotTool>>): string {
  return res.content.find((item) => item.type === "text")?.text ?? "";
}

function structuredEvidence(res: Awaited<ReturnType<typeof runTakeScreenshotTool>>): Record<string, any> {
  const line = resultText(res)
    .split("\n")
    .find((part) => part.startsWith("[screenshotEvidence] "));
  expect(line, "应输出自描述 screenshotEvidence").toBeDefined();
  return JSON.parse(line!.slice("[screenshotEvidence] ".length)) as Record<string, any>;
}

describe("screenshotTool — 参数校验与 filePath 安全准入", () => {
  it("拒绝 png+quality、uid+fullPage、uid+clip、fullPage+clip 与非法 format", () => {
    expect(validateTakeScreenshotArgs({ format: "bmp" })).toContain("format");
    expect(validateTakeScreenshotArgs({ format: "png", quality: 80 })).toContain("png");
    expect(validateTakeScreenshotArgs({ filePath: "out.png", quality: 80 })).toContain("png");
    expect(validateTakeScreenshotArgs({ uid: 1, fullPage: true })).toContain("同时使用");
    expect(validateTakeScreenshotArgs({ uid: 1, clip: { x: 0, y: 0, width: 10, height: 10 } })).toContain("同时使用");
    expect(validateTakeScreenshotArgs({ fullPage: true, clip: { x: 0, y: 0, width: 10, height: 10 } })).toContain("同时使用");

    expect(validateTakeScreenshotArgs({ format: "webp", quality: 85, fullPage: true })).toBeUndefined();
    expect(validateTakeScreenshotArgs({ selector: ".hero", scaleMode: "device", dismissOverlays: true })).toBeUndefined();
    expect(validateTakeScreenshotArgs({ uid: 1, selector: ".hero" })).toContain("不能同时使用");
    expect(validateTakeScreenshotArgs({ selector: ".hero", fullPage: true })).toContain("不能同时使用");
    expect(validateTakeScreenshotArgs({ selector: ".hero", clip: { x: 0, y: 0, width: 10, height: 10 } })).toContain("不能同时使用");
    expect(validateTakeScreenshotArgs({ scaleMode: "retina" })).toContain("scaleMode");
    expect(validateTakeScreenshotArgs({ dismissOverlays: "yes" })).toContain("dismissOverlays");
    expect(resolveScreenshotFormat({ filePath: "/tmp/a.WEBP" })).toBe("webp");
    expect(resolveScreenshotFormat({ filePath: "/tmp/a.png" })).toBe("png");
    expect(summarizeTakeScreenshotArgs({ uid: 5, format: "webp", filePath: "/a/b/shot.webp" })).toBe("uid=5 webp file=shot.webp");
    expect(summarizeTakeScreenshotArgs({ selector: "#hero", scaleMode: "device", dismissOverlays: true })).toBe("selector=#hero scaleMode=device dismissOverlays");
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
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1", loaderId: "f1" } } };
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
    ref.bucket.builtinPageMeta.set(page, {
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
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1", loaderId: "f1" } } };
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

  it("SHOT-01：默认 JPEG 超预算被 legacy 丢弃后重采原生字节并 spill，回执绝不伪称 inline 成功", async () => {
    // 变异点：删掉 recoverDroppedLegacy 或 spill 分支 → 返回 SCREENSHOT_TOO_LARGE、writer 0 次 → 预期红。
    const raw = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(256, 7)]);
    const filePath = "/safe/payload/take_screenshot-p1-artifact.jpeg";
    const writeBinaryPayload = vi.fn(() => filePath);
    const page = {
      url: () => "https://big.example/",
      evaluate: async () => ({ pageVisible: true, innerWidth: 800, innerHeight: 600, bodyTextLength: 50, domSignature: "big-v1" }),
    } as unknown as Page;
    const mixed = new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]);
    const host: TakeScreenshotHost = {
      cdpSession: async () => ({} as CDPSession),
      captureJpeg: vi.fn(async () => undefined),
      captureImage: vi.fn(async () => ({
        buffer: raw,
        base64: raw.toString("base64"),
        format: "jpeg" as const,
        mimeType: "image/jpeg",
        imageSize: { width: 2, height: 2 },
      })),
      decodeImage: () => ({ width: 2, height: 2, bitmap: mixed }),
      isCurrent: () => true,
      maxInlineChars: 16,
      pageIdOf: () => "p1",
      writeBinaryPayload,
    };

    const res = await runTakeScreenshotTool(host, makeRef(), page, {}, undefined, "s1");

    expect(res.isError).toBeUndefined();
    expect(host.captureJpeg).toHaveBeenCalledTimes(1);
    expect(host.captureImage).toHaveBeenCalledTimes(1);
    expect(writeBinaryPayload).toHaveBeenCalledWith("s1", "take_screenshot", raw, { ext: "jpeg", pageId: "p1" });
    expect(res.content.some((item) => item.type === "image")).toBe(false);
    const receipt = JSON.parse(resultText(res)) as Record<string, any>;
    expect(receipt).toMatchObject({
      delivery: "spill",
      dropped: false,
      spilled: true,
      filePath,
      artifactId: "take_screenshot-p1-artifact.jpeg",
      size: raw.byteLength,
      format: "jpeg",
      dimensions: { width: 2, height: 2 },
      imageSize: { width: 2, height: 2 },
      md5: computeBufferMd5(raw),
    });
  });

  it("SHOT-01：spill 写盘失败时 fail-closed，明确 dropped/spilled/filePath/artifactId 与图像指纹", async () => {
    // 变异点：writer undefined 仍返回成功或省略 artifact 空值字段 → isError/结构化断言红。
    const raw = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(128, 3)]);
    const page = {
      url: () => "https://big.example/fail",
      evaluate: async () => ({ pageVisible: true, innerWidth: 800, innerHeight: 600, bodyTextLength: 20, domSignature: "big-fail" }),
    } as unknown as Page;
    const host: TakeScreenshotHost = {
      cdpSession: async () => ({} as CDPSession),
      captureJpeg: vi.fn(),
      captureImage: vi.fn(async () => ({ buffer: raw, base64: raw.toString("base64"), format: "png" as const, mimeType: "image/png" })),
      decodeImage: () => ({ width: 2, height: 2, bitmap: new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]) }),
      isCurrent: () => true,
      maxInlineChars: 8,
      writeBinaryPayload: () => undefined,
    };
    const res = await runTakeScreenshotTool(host, makeRef(), page, { format: "png" }, undefined, "s1");
    expect(res.isError).toBe(true);
    expect(JSON.parse(resultText(res))).toMatchObject({
      errorCode: "SCREENSHOT_TOO_LARGE",
      dropped: true,
      spilled: false,
      filePath: null,
      artifactId: null,
      size: raw.byteLength,
      format: "png",
      md5: computeBufferMd5(raw),
      spillError: "payload-write-failed",
    });
  });

  it("SHOT-02：一次合成器刷新与重拍后仍 blankFrame，返回结构化 BLANK_FRAME 且不交付图片", async () => {
    // 变异点：删掉重拍后的 fail-closed guard → 第二张白帧作为正常 image 返回 → 预期红。
    const white = Buffer.from("white-frame");
    const captureJpeg = vi.fn(async () => white.toString("base64"));
    const refreshCompositor = vi.fn();
    const page = {
      url: () => "https://blank.example/",
      evaluate: async () => ({ pageVisible: false, innerWidth: 800, innerHeight: 600, bodyTextLength: 80, domNodeCount: 20, domSignature: "blank-v1" }),
    } as unknown as Page;
    const host: TakeScreenshotHost = {
      cdpSession: async () => ({} as CDPSession),
      captureJpeg,
      captureImage: vi.fn(),
      decodeImage: () => ({ width: 2, height: 2, bitmap: new Uint8Array(16).fill(255) }),
      isCurrent: () => true,
      maxInlineChars: 10_000,
      pageIdOf: () => "p-blank",
      refreshCompositor,
    };
    const res = await runTakeScreenshotTool(host, makeRef(), page, {});
    expect(captureJpeg).toHaveBeenCalledTimes(2);
    expect(refreshCompositor).toHaveBeenCalledTimes(1);
    expect(res.isError).toBe(true);
    expect(res.content.some((item) => item.type === "image")).toBe(false);
    expect(JSON.parse(resultText(res))).toMatchObject({
      errorCode: "BLANK_FRAME",
      captureFailed: true,
      blankFrame: true,
      retryAttempted: true,
      md5: computeBufferMd5(white),
      checks: { blankFrame: { status: "failed", retried: true } },
    });
    expect(resultText(res)).toContain("show_page");
  });

  it("SHOT-03：同 md5 且 DOM signature 已变，重拍仍 stale 时返回 STALE_FRAME", async () => {
    // 变异点：重拍后把 isStale 强制 false → 可疑图正常返回、errorCode 断言红。
    const raw = Buffer.from("stale-frame");
    const ref = makeRef();
    ref.lastScreenshotProvenanceRecord = {
      targetKey: "p-stale",
      md5: computeBufferMd5(raw),
      domSignature: "old-dom",
      screenshotMode: "viewport",
      format: "jpeg",
      url: "https://stale.example/",
      capturedAt: 1,
    };
    const captureJpeg = vi.fn(async () => raw.toString("base64"));
    const page = {
      url: () => "https://stale.example/",
      evaluate: async () => ({ pageVisible: false, innerWidth: 800, innerHeight: 600, bodyTextLength: 50, domNodeCount: 30, domSignature: "new-dom" }),
    } as unknown as Page;
    const host: TakeScreenshotHost = {
      cdpSession: async () => ({} as CDPSession),
      captureJpeg,
      captureImage: vi.fn(),
      decodeImage: () => ({ width: 2, height: 2, bitmap: new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]) }),
      isCurrent: () => true,
      maxInlineChars: 10_000,
      pageIdOf: () => "p-stale",
    };
    const res = await runTakeScreenshotTool(host, ref, page, {});
    expect(captureJpeg).toHaveBeenCalledTimes(2);
    expect(res.isError).toBe(true);
    expect(JSON.parse(resultText(res))).toMatchObject({
      errorCode: "STALE_FRAME",
      captureFailed: true,
      stale: true,
      retryAttempted: true,
      checks: { staleFrame: { status: "failed", retried: true, reason: "same-md5-with-changed-dom-signature" } },
    });
  });

  it("SHOT-03 生产入口：首拍 stale、重拍发现签名截断时输出 skipped 而非 passed/STALE_FRAME", async () => {
    // 变异点：首拍或重拍漏传 domSignatureComplete/domSignatureTruncated → 第二次误判 failed（未截断也会 passed），断言红。
    const raw = Buffer.from("truncated-frame");
    const ref = makeRef();
    ref.lastScreenshotProvenanceRecord = {
      targetKey: "p-truncated",
      md5: computeBufferMd5(raw),
      domSignature: "old-dom",
      screenshotMode: "viewport",
      format: "jpeg",
      url: "https://stale.example/",
      capturedAt: 1,
    };
    let probes = 0;
    const captureJpeg = vi.fn(async () => raw.toString("base64"));
    const page = {
      url: () => "https://stale.example/",
      evaluate: async () => {
        probes++;
        return {
          pageVisible: false,
          innerWidth: 800,
          innerHeight: 600,
          bodyTextLength: 50,
          domNodeCount: 4001,
          domSignature: "new-dom",
          domSignatureComplete: probes === 1,
          ...(probes > 1 ? { domSignatureTruncated: true } : {}),
        };
      },
    } as unknown as Page;
    const host: TakeScreenshotHost = {
      cdpSession: async () => ({} as CDPSession),
      captureJpeg,
      captureImage: vi.fn(),
      decodeImage: () => ({ width: 2, height: 2, bitmap: new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]) }),
      isCurrent: () => true,
      maxInlineChars: 10_000,
      pageIdOf: () => "p-truncated",
    };

    const res = await runTakeScreenshotTool(host, ref, page, {});

    expect(structuredEvidence(res).checks.staleFrame).toMatchObject({
      status: "skipped",
      reason: "dom-signature-truncated",
      retried: true,
    });
    expect(captureJpeg).toHaveBeenCalledTimes(2);
    expect(res.isError).toBeUndefined();
  });

  it("SHOT-02：canvas 页 bodyTextLength=0 仍按 DOM 内容节点检测白帧；真正无内容空白页不误杀", async () => {
    // 变异点：内容判据退回只读 bodyTextLength → canvas 用例返回成功；若无内容页被一刀切则会意外重拍/报错。
    const runWithContentNodes = async (contentNodeCount: number) => {
      const raw = Buffer.from(`white-${contentNodeCount}`);
      const captureJpeg = vi.fn(async () => raw.toString("base64"));
      const page = {
        url: () => "https://canvas.example/",
        evaluate: async (expression: unknown) => {
          const source = String(expression);
          if (source.includes("contentNodeCount")) return { bodyTextLength: 0, contentNodeCount };
          return { pageVisible: false, innerWidth: 800, innerHeight: 600, bodyTextLength: 0, domNodeCount: contentNodeCount ? 4 : 3, domSignature: `dom-${contentNodeCount}` };
        },
      } as unknown as Page;
      const host: TakeScreenshotHost = {
        cdpSession: async () => ({} as CDPSession),
        captureJpeg,
        captureImage: vi.fn(),
        decodeImage: () => ({ width: 2, height: 2, bitmap: new Uint8Array(16).fill(255) }),
        isCurrent: () => true,
        maxInlineChars: 10_000,
      };
      const res = await runTakeScreenshotTool(host, makeRef(), page, {});
      return { res, captureJpeg };
    };

    const canvas = await runWithContentNodes(1);
    expect(canvas.captureJpeg).toHaveBeenCalledTimes(2);
    expect(canvas.res.isError).toBe(true);
    expect(JSON.parse(resultText(canvas.res)).errorCode).toBe("BLANK_FRAME");

    const trueBlank = await runWithContentNodes(0);
    expect(trueBlank.captureJpeg).toHaveBeenCalledTimes(1);
    expect(trueBlank.res.isError).toBeUndefined();
    expect(structuredEvidence(trueBlank.res).checks.blankFrame).toMatchObject({
      status: "not-applicable",
      reason: "no-renderable-dom-content",
    });

    // PR-02：宿主锁屏态重拍仍为纯色帧时归因 HOST_LOCKED（不误报 BLANK_FRAME），并保留 virtualViewport 尺寸
    const lockedPage = {
      url: () => "https://locked.example/",
      evaluate: async () => ({ pageVisible: false, innerWidth: 1920, innerHeight: 1080, bodyTextLength: 50, domNodeCount: 10, domSignature: "locked-1" }),
    } as unknown as Page;
    const lockedHost: TakeScreenshotHost = {
      cdpSession: async () => ({} as CDPSession),
      captureJpeg: vi.fn(async () => "aGVsbG8="),
      captureImage: vi.fn(),
      decodeImage: () => ({ width: 2, height: 2, bitmap: new Uint8Array(16).fill(255) }),
      isCurrent: () => true,
      maxInlineChars: 10_000,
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
        attempts: 1,
        nudges: 0,
        fallbackClipTried: false,
        fallbackClipUsed: false,
        hostLocked: true,
        elapsedMs: 10,
        ok: true,
        recordedAt: Date.now(),
      }),
    };
    const lockedRes = await runTakeScreenshotTool(lockedHost, makeRef(), lockedPage, {});
    expect(lockedRes.isError).toBe(true);
    const lockedPayload = JSON.parse(resultText(lockedRes)) as Record<string, unknown>;
    expect(lockedPayload).toMatchObject({
      errorCode: "BLANK_FRAME",
      hostLocked: true,
      recoverable: true,
      surfaceSize: "1920x1080",
      surfaceKind: "virtual",
    });
    expect(lockedPayload.physicalSurfaceSize).toBeUndefined();
  });

  it("SHOT-04/05：fullPage 回执回显原始 cssContentSize、取整 clip、实际 imageSize 与像素 scale", async () => {
    // 变异点：structured evidence 丢掉 cssSize/clipCssSize 或用原始小数 100.2 当 scale 分母 → x!==1，断言红。
    const raw = Buffer.from("full-page-evidence");
    const bitmap = new Uint8Array(101 * 51 * 4).fill(255);
    bitmap[0] = 0;
    const page = {
      url: () => "https://full.example/evidence",
      evaluate: async () => ({ pageVisible: true, innerWidth: 100, innerHeight: 50, bodyTextLength: 30, domSignature: "full-evidence" }),
    } as unknown as Page;
    const host: TakeScreenshotHost = {
      cdpSession: async () => ({} as CDPSession),
      captureJpeg: vi.fn(),
      captureImage: vi.fn(async () => ({
        buffer: raw,
        base64: raw.toString("base64"),
        format: "png" as const,
        mimeType: "image/png",
        cssSize: { width: 100.2, height: 50.2 },
        clipCssSize: { width: 101, height: 51 },
        imageSize: { width: 101, height: 51 },
        scale: 1,
      })),
      decodeImage: () => ({ width: 101, height: 51, bitmap }),
      isCurrent: () => true,
      maxInlineChars: 10_000,
    };
    const res = await runTakeScreenshotTool(host, makeRef(), page, { format: "png", fullPage: true });
    expect(res.isError).toBeUndefined();
    expect(structuredEvidence(res)).toMatchObject({
      cssSize: { width: 100.2, height: 50.2 },
      clipCssSize: { width: 101, height: 51 },
      imageSize: { width: 101, height: 51 },
      dimensions: { width: 101, height: 51 },
      scale: { x: 1, y: 1, requested: 1 },
    });
  });

  it("SHOT-02/05：clip 无可靠区域判据时显式 checkSkipped，不伪造 blank/stale 通过", async () => {
    // 变异点：把 clip 的 skipped 改成 passed 或删掉 checkSkipped → 结构化证据断言红。
    const raw = Buffer.from("clip-frame");
    const page = {
      url: () => "https://clip.example/",
      evaluate: async () => ({ pageVisible: true, innerWidth: 800, innerHeight: 600, bodyTextLength: 100, domSignature: "clip-dom" }),
    } as unknown as Page;
    const host: TakeScreenshotHost = {
      cdpSession: async () => ({} as CDPSession),
      captureJpeg: vi.fn(async () => raw.toString("base64")),
      captureImage: vi.fn(),
      decodeImage: () => ({ width: 2, height: 2, bitmap: new Uint8Array(16).fill(255) }),
      isCurrent: () => true,
      maxInlineChars: 10_000,
    };
    const res = await runTakeScreenshotTool(host, makeRef(), page, {
      clip: { x: 0, y: 0, width: 2, height: 2 },
    });
    expect(res.isError).toBeUndefined();
    const evidence = structuredEvidence(res);
    expect(evidence.checks.blankFrame).toMatchObject({ status: "skipped", reason: "region-scoped-blank-criterion-unavailable" });
    expect(evidence.checks.staleFrame).toMatchObject({ status: "skipped", reason: "region-scoped-dom-signature-unavailable" });
    expect(evidence.checkSkipped).toEqual(expect.arrayContaining([expect.stringContaining("blankFrame:"), expect.stringContaining("staleFrame:")]));
    expect(evidence.cssSize).toEqual({ width: 2, height: 2 });
    expect(evidence.imageSize).toEqual({ width: 2, height: 2 });
    expect(evidence.scale).toMatchObject({ x: 1, y: 1 });
  });


  it("Review 回归：JPEG 转存 .png 时保留原始采集帧 provenance，同帧+DOM变化二次保存仍命中 STALE_FRAME", async () => {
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
    expect(second.isError).toBe(true);
    expect(JSON.parse(resultText(second))).toMatchObject({ errorCode: "STALE_FRAME", stale: true, retryAttempted: true });
    expect(shotCount).toBe(3); // 首轮 1 次 + 次轮命中 stale 重拍 1 次，仍 stale 后拒绝写盘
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
      decodeImage: () => {
        const bitmap = new Uint8Array(2400 * 1400 * 4).fill(120);
        bitmap[0] = 0;
        return { width: 2400, height: 1400, bitmap };
      },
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
    const inlineEv = structuredEvidence(inlineRes) as Record<string, unknown>;
    expect(inlineEv).toHaveProperty("title");
    expect(inlineEv.inlineScale).toBeCloseTo(1568 / 2400, 3);
    expect(inlineEv).toHaveProperty("dpr");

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

  it("Step 3.1：支持 selector 元素截图、scaleMode='device' 透传与 dismissOverlays 守卫及 finally 还原", async () => {
    const rawPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const evalScripts: string[] = [];
    const page = {
      url: () => "https://example.com/card",
      isClosed: () => false,
      evaluate: vi.fn(async (expr: string) => {
        evalScripts.push(expr);
        if (expr.includes("findDeep")) {
          return { ok: true, beyondViewport: false, clip: { x: 10, y: 20, width: 120, height: 60 } };
        }
        if (expr.includes("__csOverlayDismissStash") && expr.includes("tryHide")) {
          return { dismissedCount: 1 };
        }
        if (expr.includes("__csOverlayDismissStash")) {
          return 1;
        }
        return {
          pageVisible: true,
          innerWidth: 1280,
          innerHeight: 800,
          devicePixelRatio: 2,
          readyState: "complete",
          url: "https://example.com/card",
          domNodeCount: 5,
          bodyTextLength: 20,
          domSignature: "sig-card",
        };
      }),
    } as unknown as Page;

    const ref = makeRef();
    // 1. 非隔离 user tab 未显式审批时 dismissOverlays 直接拒绝，零 DOM 修改
    ref.bucket.builtinPageMeta.set(page, {
      tabId: "t-user",
      targetId: "tgt-user",
      epoch: 1,
      owner: "user",
      active: true,
      visible: true,
      url: "https://example.com/card",
      title: "Card",
    });
    const captureImage = vi.fn(async () => ({
      buffer: rawPng,
      base64: rawPng.toString("base64"),
      format: "png" as const,
      mimeType: "image/png",
      surface: "page" as const,
      provenance: "cdp-surface" as const,
    }));
    const host: TakeScreenshotHost = {
      cdpSession: async () => ({ send: vi.fn(async () => ({})) } as unknown as CDPSession),
      captureJpeg: vi.fn(async () => rawPng.toString("base64")),
      captureImage,
      isCurrent: () => true,
      maxInlineChars: 100_000,
    };

    const denied = await runTakeScreenshotTool(host, ref, page, { dismissOverlays: true });
    expect(denied.isError).toBe(true);
    expect(JSON.parse(resultText(denied)).errorCode).toBe("FORBIDDEN_USER_TAB_DISMISS_OVERLAYS");
    expect(captureImage).not.toHaveBeenCalled();

    // 2. agent tab + selector + scaleMode="device" + dismissOverlays=true 成功并在 finally 还原浮层
    ref.bucket.builtinPageMeta.set(page, {
      tabId: "t-agent",
      targetId: "tgt-agent",
      epoch: 1,
      owner: "agent",
      active: false,
      visible: false,
      url: "https://example.com/card",
      title: "Card",
    });
    const okRes = await runTakeScreenshotTool(host, ref, page, {
      selector: ".card",
      scaleMode: "device",
      dismissOverlays: true,
      format: "png",
    });
    expect(okRes.isError).toBeUndefined();
    expect(captureImage).toHaveBeenCalledWith(
      ref,
      page,
      expect.objectContaining({
        format: "png",
        scaleMode: "device",
        clip: { x: 10, y: 20, width: 120, height: 60 },
      }),
    );
    const ev = structuredEvidence(okRes);
    expect(ev.scaleMode).toBe("device");
    expect(ev.dismissedOverlays).toBe(1);
    const dismissCalls = evalScripts.filter((s) => s.includes("__csOverlayDismissStash"));
    expect(dismissCalls).toHaveLength(2); // 1 apply + 1 finally restore
    expect(dismissCalls[0]).toContain("tryHide");
    expect(dismissCalls[1]).toContain("delete stash[token]");
    expect(dismissCalls[1]).not.toContain("tryHide");

    // 3. captureImage 抛错时 finally 仍必须恢复浮层；scaleMode='device' 与显式 scale 冲突被校验器拒绝
    const { validateTakeScreenshotArgs } = await import("./screenshotArgs");
    expect(validateTakeScreenshotArgs({ scaleMode: "device", scale: 0.5 })).toContain("SCALE_MODE_CONFLICT");
    expect(
      validateTakeScreenshotArgs({ scaleMode: "device", clip: { x: 0, y: 0, width: 10, height: 10, scale: 0.5 } }),
    ).toContain("SCALE_MODE_CONFLICT");

    const beforeLen = evalScripts.length;
    const throwingHost: TakeScreenshotHost = {
      ...host,
      captureImage: vi.fn(async () => {
        throw new Error("CAPTURE_TIMEOUT: simulated failure");
      }),
    };
    const failRes = await runTakeScreenshotTool(throwingHost, ref, page, {
      dismissOverlays: true,
      format: "png",
    });
    expect(failRes.isError).toBe(true);
    const afterDismissCalls = evalScripts.slice(beforeLen).filter((s) => s.includes("__csOverlayDismissStash"));
    expect(afterDismissCalls).toHaveLength(2); // 1 apply + 1 finally restore even on throw
    expect(afterDismissCalls[0]).toContain("tryHide");
    expect(afterDismissCalls[1]).toContain("delete stash[token]");
    expect(afterDismissCalls[1]).not.toContain("tryHide");
  });
});
