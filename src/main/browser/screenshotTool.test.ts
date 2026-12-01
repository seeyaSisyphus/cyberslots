import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { CDPSession, Page } from "playwright-core";
import type { FsGuardRule } from "@shared/types";

import { setMainLang } from "../i18n";

import type { PageRef } from "./pageRef";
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
});
