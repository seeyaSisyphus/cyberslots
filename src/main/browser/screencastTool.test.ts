import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import type { CDPSession, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => join(tmpdir(), "cyberslots-screencast-test") },
}));
vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { admitSavePath } from "./screenshotTool";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { createTestPageSession } from "./pageSessionTestHelpers";
import {
  buildMjpegBuffer,
  disposeAgentRecording,
  inferRecordingFormat,
  renderHtmlReplay,
  runScreencastStart,
  runScreencastStop,
  summarizeScreencastArgs,
  type AgentRecordingFrame,
  type ScreencastToolHost,
} from "./screencastTool";

const ONE_BY_ONE_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

class FakeCdp extends EventEmitter {
  send = vi.fn(async (_method: string, _params?: unknown): Promise<unknown> => ({}));
  detach = vi.fn(async () => {});
}

function makeRef(): PageRuntimeSession {
  return createTestPageSession(undefined, { pageUrl: "https://app.example/demo", pageTitle: "Demo" }).session;
}

function makeHost(): ScreencastToolHost {
  return {
    rectByUid: async () => undefined,
    pointerCoords: () => ({ x: 10, y: 10 }),
  };
}

function makePage(cdp: FakeCdp, opts?: { screenshot?: () => Promise<Buffer>; closed?: boolean }) {
  const closed = opts?.closed ?? false;
  return {
    url: () => "https://app.example/demo?token=SECRET",
    isClosed: () => closed,
    once: vi.fn(),
    off: vi.fn(),
    on: vi.fn(),
    evaluate: vi.fn(async () => undefined),
    screenshot: vi.fn(opts?.screenshot ?? (async () => ONE_BY_ONE_JPEG)),
    context: () => ({
      newCDPSession: async () => cdp as unknown as CDPSession,
    }),
  } as unknown as Page;
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("screencastTool 工具纯函数与编码器", () => {
  it("inferRecordingFormat 优先显式 format，否则由 filePath 扩展名推断，默认 html", () => {
    expect(inferRecordingFormat("/tmp/out.mjpeg", undefined)).toBe("mjpeg");
    expect(inferRecordingFormat("/tmp/out.webm", undefined)).toBe("webm");
    expect(inferRecordingFormat("/tmp/out.mp4", undefined)).toBe("mp4");
    expect(inferRecordingFormat("/tmp/frames-dir", undefined)).toBe("frames");
    expect(inferRecordingFormat("/tmp/out.mp4", "html")).toBe("html");
    expect(inferRecordingFormat(undefined, undefined)).toBe("html");
  });

  it("renderHtmlReplay 生成离线自包含回放器并包含脱敏帧元数据与 JPEG 数据", () => {
    const frames: AgentRecordingFrame[] = [
      { data: ONE_BY_ONE_JPEG, ts: 1000, width: 800, height: 600, url: "https://app.example/" },
      { data: ONE_BY_ONE_JPEG, ts: 1250, width: 800, height: 600, url: "https://app.example/next" },
    ];
    const html = renderHtmlReplay(frames, 1000);
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("data:image/jpeg;base64,");
    expect(html).toContain("2 frames");
    expect(html).toContain('"t":250');
  });

  it("buildMjpegBuffer 生成标准 multipart/x-mixed-replace MJPEG 边界流", () => {
    const buf = buildMjpegBuffer([
      { data: ONE_BY_ONE_JPEG, ts: 1000, width: 10, height: 10 },
      { data: ONE_BY_ONE_JPEG, ts: 1100, width: 10, height: 10 },
    ]);
    const text = buf.toString("latin1");
    expect(text.match(/--frame\r\nContent-Type: image\/jpeg/g)?.length).toBe(2);
  });
});

describe("screencast_start / screencast_stop 生命周期与导出", () => {
  it("未启动录制调用 stop 明确报错；重复 start 报错；快速结束时兜底截单帧导出 html", async () => {
    const cdp = new FakeCdp();
    const page = makePage(cdp);
    const ref = makeRef();
    const host = makeHost();

    const noActive = await runScreencastStop("s1", ref, {});
    expect(noActive.isError).toBe(true);

    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-rec-")));
    tempDirs.push(dir);
    const htmlPath = join(dir, "clip.html");

    const started = await runScreencastStart(host, "s1", ref, page, { format: "html", intervalMs: 50 }, htmlPath);
    expect(started.isError).toBeUndefined();
    expect(JSON.parse((started.content[0] as { text: string }).text).recording).toBe(true);

    const dup = await runScreencastStart(host, "s1", ref, page, {});
    expect(dup.isError).toBe(true);

    const stopped = await runScreencastStop("s1", ref, {}, htmlPath);
    expect(stopped.isError).toBeUndefined();
    const meta = JSON.parse((stopped.content[0] as { text: string }).text);
    expect(meta.ok).toBe(true);
    expect(meta.format).toBe("html");
    expect(meta.frameCount).toBe(1);
    expect(meta.firstFramePath).toBe(join(dir, "clip.first.jpg"));
    expect(meta.lastFramePath).toBe(join(dir, "clip.last.jpg"));
    expect(meta.sampleFramePath).toBe(meta.lastFramePath);
    expect(readFileSync(meta.sampleFramePath)).toEqual(ONE_BY_ONE_JPEG);
    expect(existsSync(htmlPath)).toBe(true);
    expect(readFileSync(htmlPath, "utf8")).toContain("<!doctype html>");
    expect(ref.recording).toBeUndefined();
  });

  it("支持 frames 目录导出与 mjpeg 导出，并脱敏 url", async () => {
    const cdp = new FakeCdp();
    const page = makePage(cdp);
    const ref = makeRef();
    const host = makeHost();
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-rec-")));
    tempDirs.push(dir);

    const framesDir = join(dir, "frames-out");
    await runScreencastStart(host, "s1", ref, page, { format: "frames" });
    ref.recording!.frames.push(
      { data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 1280, height: 800, url: "https://app.example/a?token=***" },
      { data: ONE_BY_ONE_JPEG, ts: Date.now() + 100, width: 1280, height: 800, url: "https://app.example/b" },
    );
    const stoppedFrames = await runScreencastStop("s1", ref, { format: "frames" }, framesDir);
    const fMeta = JSON.parse((stoppedFrames.content[0] as { text: string }).text);
    expect(fMeta.format).toBe("frames");
    expect(fMeta.frameCount).toBe(2);
    expect(existsSync(join(framesDir, "frame-0001.jpg"))).toBe(true);
    expect(existsSync(join(framesDir, "frame-0002.jpg"))).toBe(true);
    expect(JSON.parse(readFileSync(join(framesDir, "manifest.json"), "utf8")).frames).toHaveLength(2);

    const mjpegPath = join(dir, "out.mjpeg");
    await runScreencastStart(host, "s1", ref, page, { format: "mjpeg" }, mjpegPath);
    ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 100, height: 100 });
    const stoppedMjpeg = await runScreencastStop("s1", ref, { format: "mjpeg" }, mjpegPath);
    const mMeta = JSON.parse((stoppedMjpeg.content[0] as { text: string }).text);
    expect(mMeta.format).toBe("mjpeg");
    expect(existsSync(mjpegPath)).toBe(true);
  });

  it("mp4 编码缺少 ffmpeg 时：隔离目录优雅降级为同源 .html；非隔离工作区/缺审批上下文一律改落隔离目录不写工作区", async () => {
    const prevPath = process.env.PATH;
    process.env.PATH = "";
    try {
      const cdp = new FakeCdp();
      const page = makePage(cdp);
      const ref = makeRef();
      const host = makeHost();
      const isoDir = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-rec-iso-")));
      tempDirs.push(isoDir);
      const mp4Path = join(isoDir, "demo.mp4");
      const isoSaveTarget = { canonicalRealPath: mp4Path, isolated: true, exists: false };

      // 1) 显式声明隔离目录：允许在隔离目录输出同源 .html
      await runScreencastStart(host, "s1", ref, page, { format: "mp4" }, mp4Path, isoSaveTarget);
      ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 640, height: 480 });
      const stopped = await runScreencastStop("s1", ref, { format: "mp4" }, mp4Path, isoDir, undefined, isoSaveTarget);
      expect(stopped.isError).toBeUndefined();
      const meta = JSON.parse((stopped.content[0] as { text: string }).text);
      expect(meta.format).toBe("html");
      expect(meta.filePath).toBe(join(isoDir, "demo.html"));
      expect(meta.fallbackReason).toContain("ffmpeg");
      expect(existsSync(join(isoDir, "demo.html"))).toBe(true);

      // 2) 对抗 start(ws) -> stop({})：工作区 demo.html 绝不创建或覆写，降级改落隔离目录
      const wsDir = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-rec-ws-")));
      tempDirs.push(wsDir);
      const wsMp4 = join(wsDir, "demo.mp4");
      const wsExistingHtml = join(wsDir, "demo.html");
      writeFileSync(wsExistingHtml, "USER_OWNED_HTML", "utf8");
      const wsSaveTarget = { canonicalRealPath: wsMp4, isolated: false, exists: false };
      await runScreencastStart(host, "s1", ref, page, { format: "mp4" }, wsMp4, wsSaveTarget);
      ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 640, height: 480 });
      const stoppedStartWs = await runScreencastStop("s1", ref, {}, undefined, isoDir);
      expect(stoppedStartWs.isError).toBeUndefined();
      const metaStartWs = JSON.parse((stoppedStartWs.content[0] as { text: string }).text);
      expect(metaStartWs.format).toBe("html");
      expect(metaStartWs.filePath.startsWith(isoDir)).toBe(true);
      expect(metaStartWs.fallbackReason).toContain("隔离目录");
      expect(readFileSync(wsExistingHtml, "utf8")).toBe("USER_OWNED_HTML");

      // 3) 对抗 start({}) -> stop(ws)（含缺审批上下文 fail-closed）：工作区 demo2.html 绝不创建
      const wsMp4Stop = join(wsDir, "demo2.mp4");
      const wsStopTarget = { canonicalRealPath: wsMp4Stop, isolated: false, exists: false };
      await runScreencastStart(host, "s1", ref, page, { format: "mp4" });
      ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 640, height: 480 });
      const stoppedStopWs = await runScreencastStop("s1", ref, { format: "mp4" }, wsMp4Stop, isoDir, undefined, wsStopTarget);
      expect(stoppedStopWs.isError).toBeUndefined();
      const metaStopWs = JSON.parse((stoppedStopWs.content[0] as { text: string }).text);
      expect(metaStopWs.format).toBe("html");
      expect(metaStopWs.filePath.startsWith(isoDir)).toBe(true);
      expect(existsSync(join(wsDir, "demo2.html"))).toBe(false);

      // 4) 省略 saveTarget 上下文时也 fail-closed 不落工作区
      const wsMp4Omit = join(wsDir, "demo3.mp4");
      await runScreencastStart(host, "s1", ref, page, { format: "mp4" }, wsMp4Omit);
      ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 640, height: 480 });
      const stoppedOmit = await runScreencastStop("s1", ref, { format: "mp4" }, wsMp4Omit, isoDir);
      expect(stoppedOmit.isError).toBeUndefined();
      const metaOmit = JSON.parse((stoppedOmit.content[0] as { text: string }).text);
      expect(metaOmit.filePath.startsWith(isoDir)).toBe(true);
      expect(existsSync(join(wsDir, "demo3.html"))).toBe(false);
    } finally {
      process.env.PATH = prevPath;
    }
  });

  it("disposeAgentRecording 幂等清理活动录制", async () => {
    const cdp = new FakeCdp();
    const page = makePage(cdp);
    const ref = makeRef();
    await runScreencastStart(makeHost(), "s1", ref, page, {});
    expect(ref.recording).toBeDefined();
    await disposeAgentRecording(ref);
    expect(ref.recording).toBeUndefined();
    await disposeAgentRecording(ref);
  });

  it("显式 start format 不被无扩展名路径改写；frames 目录准入、admitFinalSave 复核与 ffmpeg EPIPE/pad 守卫", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-rec-adv-")));
    tempDirs.push(dir);
    const existingFramesDir = join(dir, "frames-existing");
    mkdirSync(existingFramesDir, { recursive: true });
    expect(admitSavePath(existingFramesDir, { roots: [dir], allowDirectory: false })).toEqual({
      ok: false,
      reason: "not-regular",
    });
    expect(admitSavePath(existingFramesDir, { roots: [dir], allowDirectory: true })).toEqual({
      ok: true,
      realPath: existingFramesDir,
    });

    const cdp = new FakeCdp();
    const page = makePage(cdp);
    const ref = makeRef();
    const noExtPath = join(dir, "clip-without-ext");
    await runScreencastStart(makeHost(), "s1", ref, page, { format: "mjpeg", filePath: noExtPath }, noExtPath);
    ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 101, height: 101 });
    const mjpegStop = await runScreencastStop("s1", ref, {}, undefined, dir);
    const mjpegMeta = JSON.parse((mjpegStop.content[0] as { text: string }).text);
    expect(mjpegMeta.format).toBe("mjpeg");
    expect(mjpegMeta.filePath).toBe(noExtPath);

    // admitFinalSave 拦截降级后的 .html 路径
    const mp4Blocked = join(dir, "blocked.mp4");
    const prevPath = process.env.PATH;
    process.env.PATH = "";
    try {
      await runScreencastStart(makeHost(), "s1", ref, page, { format: "mp4" }, mp4Blocked);
      ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 101, height: 101 });
      const denied = await runScreencastStop("s1", ref, { format: "mp4" }, mp4Blocked, dir, (cand) =>
        cand.endsWith(".html") ? { ok: false, reason: "guard-denied" } : { ok: true, realPath: cand },
      );
      expect(denied.isError).toBe(true);
      expect(existsSync(join(dir, "blocked.html"))).toBe(false);
    } finally {
      process.env.PATH = prevPath;
    }

    // 真实伪造 ffmpeg：记录参数含偶数补齐滤镜，并提前关闭 stdin 触发 EPIPE（绝不崩溃）
    if (process.platform !== "win32") {
      const binDir = join(dir, "bin");
      mkdirSync(binDir, { recursive: true });
      const argsLog = join(dir, "ffmpeg-args.txt");
      const fakeFfmpeg = join(binDir, "ffmpeg");
      writeFileSync(
        fakeFfmpeg,
        `#!/bin/sh\nprintf '%s\n' "$@" > "${argsLog}"\nexit 1\n`,
        "utf8",
      );
      chmodSync(fakeFfmpeg, 0o755);
      const mp4Epipe = join(dir, "odd.mp4");
      process.env.PATH = `${binDir}${delimiter}${prevPath ?? ""}`;
      try {
        const isoEpipeTarget = { canonicalRealPath: mp4Epipe, isolated: true, exists: false };
        await runScreencastStart(makeHost(), "s1", ref, page, { format: "mp4" }, mp4Epipe, isoEpipeTarget);
        for (let i = 0; i < 6; i++) {
          ref.recording!.frames.push({ data: Buffer.alloc(16 * 1024, 0xff), ts: Date.now() + i, width: 101, height: 101 });
        }
        const res = await runScreencastStop("s1", ref, { format: "mp4" }, mp4Epipe, dir, undefined, isoEpipeTarget);
        expect(res.isError).toBeUndefined();
        const meta = JSON.parse((res.content[0] as { text: string }).text);
        expect(meta.format).toBe("html");
        expect(readFileSync(argsLog, "utf8")).toContain("pad=ceil(iw/2)*2:ceil(ih/2)*2");
      } finally {
        process.env.PATH = prevPath;
      }
    }
  });

  it("B-m5/B-M6 frames 拒绝既有普通文件；stop 编码期间或 start 未落定被 dispose 立即中止不落盘", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-rec-b6-m5-")));
    try {
      const ref = makeRef();
      const page = makePage(new FakeCdp());
      const regularFile = join(dir, "existing.txt");
      writeFileSync(regularFile, "occupied", "utf8");

      await runScreencastStart(makeHost(), "s1", ref, page, { format: "frames" }, regularFile);
      ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 100, height: 100 });
      const framesBad = await runScreencastStop(
        "s1",
        ref,
        { format: "frames" },
        regularFile,
        dir,
        (candidate, allowDir, reqDir) =>
          admitSavePath(candidate, { roots: [dir], allowDirectory: allowDir, requireDirectory: reqDir }),
      );
      expect(framesBad.isError).toBe(true);
      expect((framesBad.content[0] as { text: string }).text).toContain("not-directory");
      expect(readFileSync(regularFile, "utf8")).toBe("occupied");

      // B-M6a: start -> dispose during stop ffmpeg encoding
      const binDir = join(dir, "bin");
      mkdirSync(binDir, { recursive: true });
      const slowFfmpeg = join(binDir, process.platform === "win32" ? "ffmpeg.cmd" : "ffmpeg");
      writeFileSync(
        slowFfmpeg,
        process.platform === "win32"
          ? `@echo off\r\n"${process.execPath}" -e "setTimeout(() => process.exit(0), 30000)"\r\n`
          : "#!/bin/sh\nsleep 30\nexit 0\n",
        "utf8",
      );
      if (process.platform !== "win32") chmodSync(slowFfmpeg, 0o755);
      const mp4Out = join(dir, "aborted.mp4");
      const prevPath = process.env.PATH;
      const prevPathKey = process.env.Path;
      process.env.PATH = `${binDir}${delimiter}${prevPath ?? prevPathKey ?? ""}`;
      if (prevPathKey !== undefined) process.env.Path = process.env.PATH;
      try {
        await runScreencastStart(makeHost(), "s1", ref, page, { format: "mp4" }, mp4Out);
        ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 100, height: 100 });
        const stopPromise = runScreencastStop("s1", ref, { format: "mp4" }, mp4Out, dir);
        await vi.waitFor(() => expect(ref.recording?.activeChild).toBeDefined(), { timeout: 5000 });
        await disposeAgentRecording(ref);
        const abortedRes = await stopPromise;
        expect(abortedRes.isError).toBe(true);
        expect(ref.recording).toBeUndefined();
        expect(existsSync(mp4Out)).toBe(false);
        expect(existsSync(join(dir, "aborted.html"))).toBe(false);
      } finally {
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
        if (prevPathKey === undefined) delete process.env.Path;
        else process.env.Path = prevPathKey;
      }

      // B-M6b: start 正在 awaiting cast.start (newCDPSession) 期间被 dispose
      const slowCdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn>; detach: ReturnType<typeof vi.fn> };
      slowCdp.send = vi.fn(async () => ({}));
      slowCdp.detach = vi.fn(async () => undefined);
      const slowPage = {
        url: () => "https://a.example/",
        isClosed: () => false,
        once: vi.fn(),
        off: vi.fn(),
        context: () => ({
          newCDPSession: async () => {
            await disposeAgentRecording(ref);
            return slowCdp;
          },
        }),
      } as unknown as Page;
      const startRes = await runScreencastStart(makeHost(), "s1", ref, slowPage, {});
      expect(startRes.isError).toBe(true);
      expect(ref.recording).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("带点父目录的无扩展名输出仍把首末帧放在目标目录，且不覆盖已有样本", async () => {
    const cdp = new FakeCdp();
    const page = makePage(cdp);
    const ref = makeRef();
    const host = makeHost();
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-rec-dots-")));
    tempDirs.push(dir);
    const nested = join(dir, "visual.tests");
    mkdirSync(nested, { recursive: true });
    const output = join(nested, "run1");
    writeFileSync(join(nested, "run1.first.jpg"), "original");

    await runScreencastStart(host, "s1", ref, page, { format: "html" }, output);
    ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 100, height: 100 });
    const stopped = await runScreencastStop("s1", ref, { format: "html" }, output);
    expect(stopped.isError).toBeUndefined();
    const meta = JSON.parse((stopped.content[0] as { text: string }).text);
    expect(meta.firstFramePath).toBe(join(nested, "run1.first-1.jpg"));
    expect(meta.lastFramePath).toBe(join(nested, "run1.last.jpg"));
    expect(meta.sampleFramePath).toBe(meta.lastFramePath);
    expect(readFileSync(join(nested, "run1.first.jpg"), "utf8")).toBe("original");
    expect(existsSync(output)).toBe(true);
    expect(summarizeScreencastArgs("screencast_stop", { filePath: output, format: "html" })).toContain("+首末帧");
  });

  it("BVT #8：frames 模式回传 framePaths[]、manifestPath 与 captureModes；showOverlay=false 时 builtin poll 仍透传 origin 走 fromSurface:true；png 模式直出单帧 PNG", async () => {
    const cdp = new FakeCdp();
    cdp.send.mockImplementation(async (method: string) => {
      if (method === "Page.startScreencast") throw new Error("stalled");
      if (method === "Page.captureScreenshot") return { data: ONE_BY_ONE_JPEG.toString("base64") };
      return {};
    });
    const page = makePage(cdp);
    const ref = makeRef();
    ref.bucket.origin = "builtin";
    const fakePng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGP4z8DAwMAAAggB/5X+2AAAAABJRU5ErkJggg==",
      "base64",
    );
    const captureImage = vi.fn(async () => ({
      buffer: fakePng,
      base64: fakePng.toString("base64"),
      format: "png" as const,
      mimeType: "image/png",
      surface: "page" as const,
      provenance: "cdp-surface" as const,
    }));
    const host: ScreencastToolHost = { ...makeHost(), captureImage };
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-rec-bvt8-")));
    tempDirs.push(dir);

    const framesDir = join(dir, "frames");
    await runScreencastStart(host, "s1", ref, page, { format: "frames", showOverlay: false });
    await vi.waitFor(() => expect(ref.recording!.frames.length).toBeGreaterThanOrEqual(1));
    const pollCall = (cdp.send.mock.calls as Array<[string, unknown]>).find((c) => c[0] === "Page.captureScreenshot");
    expect(pollCall?.[1]).toMatchObject({ fromSurface: true });
    ref.recording!.frames.push({
      data: ONE_BY_ONE_JPEG,
      ts: 1200,
      width: 640,
      height: 480,
      source: "cast",
    });
    const framesRes = await runScreencastStop("s1", ref, { format: "frames" }, framesDir);
    const framesMeta = JSON.parse((framesRes.content[0] as { text: string }).text) as {
      framePaths: string[];
      manifestPath: string;
      captureModes: { cast: number; poll: number; fallback: number };
    };
    expect(framesMeta.framePaths[0]).toBe(join(framesDir, "frame-0001.jpg"));
    expect(framesMeta.manifestPath).toBe(join(framesDir, "manifest.json"));
    expect(framesMeta.captureModes.poll).toBeGreaterThanOrEqual(1);
    expect(framesMeta.captureModes.cast).toBeGreaterThanOrEqual(1);
    const manifestJson = JSON.parse(readFileSync(framesMeta.manifestPath, "utf8")) as {
      captureModes: { poll: number; cast: number; fallback: number };
      frames: Array<{ source?: string }>;
    };
    expect(manifestJson.captureModes).toEqual(framesMeta.captureModes);
    expect(manifestJson.frames[0]?.source).toBe("poll");

    // 静止页面 0 帧结束且指定 format:'png' → 走 host.captureImage 产出真实 PNG，无需手工剥离 MJPEG
    cdp.send.mockImplementation(async () => ({}));
    const pngPath = join(dir, "snap.png");
    await runScreencastStart(host, "s1", ref, page, { format: "png" }, pngPath);
    const pngRes = await runScreencastStop("s1", ref, { format: "png" }, pngPath);
    expect(pngRes.isError).toBeUndefined();
    const pngMeta = JSON.parse((pngRes.content[0] as { text: string }).text) as {
      format: string;
      filePath: string;
      sampleFramePath: string;
      width: number;
      height: number;
      captureModes: { cast: number; poll: number; fallback: number };
    };
    expect(captureImage).toHaveBeenCalledWith(ref, page, { format: "png" });
    expect(pngMeta.format).toBe("png");
    expect(pngMeta.sampleFramePath).toBe(pngPath);
    expect(pngMeta.width).toBe(2);
    expect(pngMeta.height).toBe(2);
    expect(pngMeta.captureModes).toEqual({ cast: 0, poll: 0, fallback: 1 });
    expect(readFileSync(pngPath).subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it("P1-4/P1-5: mp4 目标发生审批后漂移时返回 isError 绝不静默降级 .html；frames 模式缺审批上下文不覆写既有帧文件", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "cs-rec-drift-")));
    tempDirs.push(dir);
    const ref = makeRef();
    const page = makePage(new FakeCdp());

    // 1) 审批新建 mp4 后，该文件在 stop 前出现 → ArtifactDriftError 必须返回 isError:true 且绝不降级写出 .html
    const mp4Path = join(dir, "drift.mp4");
    const approvedSnap = {
      canonicalRealPath: mp4Path,
      isolated: true,
      exists: false,
    };
    await runScreencastStart(makeHost(), "s1", ref, page, { format: "mp4" }, mp4Path, approvedSnap);
    ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 100, height: 100 });
    writeFileSync(mp4Path, "pre-existing", "utf8");
    const driftRes = await runScreencastStop("s1", ref, { format: "mp4" }, undefined, dir);
    expect(driftRes.isError).toBe(true);
    expect(readFileSync(mp4Path, "utf8")).toBe("pre-existing");
    expect(existsSync(join(dir, "drift.html"))).toBe(false);

    // 2) frames 模式无审批上下文（fail-closed）时，目录已有 frame-0001.jpg 必须拒写，绝不静默覆写
    const framesDir = join(dir, "frames-occupied");
    mkdirSync(framesDir, { recursive: true });
    const existingFrame = join(framesDir, "frame-0001.jpg");
    writeFileSync(existingFrame, "KEEP_ORIGINAL_FRAME", "utf8");
    await runScreencastStart(makeHost(), "s1", ref, page, { format: "frames" }, framesDir);
    ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 100, height: 100 });
    await expect(runScreencastStop("s1", ref, { format: "frames" }, framesDir)).rejects.toThrow();
    expect(readFileSync(existingFrame, "utf8")).toBe("KEEP_ORIGINAL_FRAME");

    // 3) screencast_start 单文件审批不可在 screencast_stop 提权为 frames 目录导出
    const singleFile = join(dir, "clip.html");
    await runScreencastStart(
      makeHost(),
      "s1",
      ref,
      page,
      { format: "html" },
      singleFile,
      { canonicalRealPath: singleFile, isolated: false, exists: false },
      { roots: [dir], allowDirectory: false, requireDirectory: false },
    );
    ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 100, height: 100 });
    const escalatedRes = await runScreencastStop("s1", ref, { format: "frames" });
    expect(escalatedRes.isError).toBe(true);
    expect((escalatedRes.content[0] as { text: string }).text).toContain("frames");

    // 4) 隔离目录下既有文件经逐次审批（exists:true）可正常覆写；既有 frames 目录仍绝不覆写既有帧文件
    const isoExisting = join(dir, "existing-iso.html");
    writeFileSync(isoExisting, "OLD_ISO_HTML", "utf8");
    await runScreencastStart(makeHost(), "s1", ref, page, { format: "html" });
    ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 100, height: 100 });
    const isoOverwriteSnap = {
      canonicalRealPath: isoExisting,
      isolated: true,
      exists: true,
    };
    const isoOk = await runScreencastStop("s1", ref, { format: "html" }, isoExisting, dir, undefined, isoOverwriteSnap);
    expect(isoOk.isError).toBeUndefined();
    expect(readFileSync(isoExisting, "utf8")).not.toBe("OLD_ISO_HTML");

    // 5) 即使 frames 目录本身经审批（exists:true），单帧 frame-0001.jpg 仍强制 allowOverwrite:false 拒覆写
    await runScreencastStart(makeHost(), "s1", ref, page, { format: "frames" });
    ref.recording!.frames.push({ data: ONE_BY_ONE_JPEG, ts: Date.now(), width: 100, height: 100 });
    await expect(
      runScreencastStop(
        "s1",
        ref,
        { format: "frames" },
        framesDir,
        dir,
        undefined,
        { canonicalRealPath: framesDir, isolated: false, exists: true },
      ),
    ).rejects.toThrow();
    expect(readFileSync(existingFrame, "utf8")).toBe("KEEP_ORIGINAL_FRAME");
  });
});
