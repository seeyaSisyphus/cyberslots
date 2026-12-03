/**
 * screencastTool —— `screencast_start` / `screencast_stop` 交互录像导出（Deliverable 8）。
 *
 * 复用 `BrowserScreencast` 的 CDP 推流与离屏轮询兜底链路，独立维护在 `ref.recording`，
 * 与手机端远程观测流 `this.screencasts` 互不抢占。
 *
 * 导出格式：
 *  - `html`（默认）：零外部依赖的自包含交互式视频回放器（含时间轴拖动/倍速/逐帧步进）
 *  - `mjpeg`：标准 multipart Motion-JPEG 流
 *  - `frames`：目录形式（`frame-0001.jpg ...` + `manifest.json`）
 *  - `mp4` / `webm`：探测系统 `ffmpeg` 编码；若本机未安装 `ffmpeg`，自动降级生成同源 `.html`
 *    回放器并明确标注 `fallbackReason`。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, join } from "node:path";

import type { Page } from "playwright-core";

import { pathBaseName } from "@shared/remote";
import { BrowserScreencast, jpegSize, redactUrlForMeta, type ScreencastProfile } from "./browserScreencast";
import type { BrowserToolDef } from "./policy";
import type { CapturedImageResult, ScreenshotCaptureOptions } from "./screenshot";
import { textResult, writeAtomicBinary, type PageToolResult } from "./toolResult";
import type { PageRef } from "./pageRef";
import { L } from "../i18n";
import { killProcessTree } from "../platform/processTree";

export type RecordingFormat = "html" | "mjpeg" | "mp4" | "webm" | "frames" | "png";

const MAX_RECORDING_FRAMES = 600;
const MAX_RECORDING_BYTES = 64 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 25_000;

export interface AgentRecordingFrame {
  data: Buffer;
  ts: number;
  width: number;
  height: number;
  url?: string;
  source?: "cast" | "poll" | "fallback";
}

export interface ScreencastVisualCodec {
  decodeImage: (buffer: Buffer) => { width: number; height: number; bitmap?: Uint8Array; data?: Uint8Array };
  encodePng: (image: { width: number; height: number; bitmap: Buffer }) => Buffer;
}

export interface AgentRecordingSession {
  cast: BrowserScreencast;
  page: Page;
  startedAt: number;
  profile: ScreencastProfile;
  frames: AgentRecordingFrame[];
  totalBytes: number;
  droppedFrames: number;
  defaultFilePath?: string;
  defaultFormat: RecordingFormat;
  explicitStartFormat?: boolean;
  captureImage?: ScreencastToolHost["captureImage"];
  visualCodec?: ScreencastVisualCodec;
  activeChild?: ChildProcess;
  disposed?: boolean;
  stopping?: boolean;
  abortEncode?: () => void;
  stop: () => Promise<void>;
}

export type SavePathAdmitter = (
  candidatePath: string,
  allowDirectory?: boolean,
  requireDirectory?: boolean,
) => { ok: true; realPath: string } | { ok: false; reason: string };

export interface ScreencastToolHost {
  rectByUid: (
    ref: PageRef,
    page: Page,
    uid: number,
  ) => Promise<{ x: number; y: number; width: number; height: number } | undefined>;
  pointerCoords: (ref: PageRef, args: Record<string, unknown>) => { x: number; y: number };
  captureImage?: (
    ref: PageRef,
    page: Page,
    opts?: ScreenshotCaptureOptions,
  ) => Promise<CapturedImageResult>;
  visualCodec?: ScreencastVisualCodec;
}

export const SCREENCAST_START_TOOL_DEF: BrowserToolDef = {
  name: "screencast_start",
  tier: "write",
  description: "Start recording buffered page frames until screencast_stop.",
  inputSchema: {
    type: "object",
    properties: {
      format: {
        type: "string",
        enum: ["html", "mjpeg", "mp4", "webm", "frames", "png"],
        description: "'frames' (JPEGs+manifest), 'png', 'html' (default), 'mjpeg', 'mp4', 'webm'.",
      },
      filePath: {
        type: "string",
        description: "Output path inside workspace, downloads, or browser payloads dir.",
      },
      maxWidth: { type: "integer", minimum: 160, maximum: 3840, description: "Max width (default 1280)." },
      maxHeight: { type: "integer", minimum: 120, maximum: 2160, description: "Max height (default 800)." },
      quality: { type: "integer", minimum: 10, maximum: 100, description: "JPEG quality 10-100 (default 70)." },
      intervalMs: { type: "integer", minimum: 50, maximum: 5000, description: "Min ms/frame (default 200)." },
      showOverlay: { type: "boolean", description: "Highlight actions (default true)." },
    },
  },
};

export const SCREENCAST_STOP_TOOL_DEF: BrowserToolDef = {
  name: "screencast_stop",
  tier: "write",
  description:
    "Stop recording and export frames/video/replay (returns firstFramePath, lastFramePath, sampleFramePath).",
  inputSchema: {
    type: "object",
    properties: {
      filePath: {
        type: "string",
        description: "Output file/dir inside workspace, downloads, or browser payloads dir.",
      },
      format: {
        type: "string",
        enum: ["html", "mjpeg", "mp4", "webm", "frames", "png"],
        description: "Override export format.",
      },
    },
  },
};

function isPngBuffer(buf: Buffer): boolean {
  return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
}

function pngOrJpegSize(buf: Buffer): { width: number; height: number } | undefined {
  if (isPngBuffer(buf) && buf.length >= 24) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return jpegSize(buf);
}

function isRecordingFormat(raw: unknown): raw is RecordingFormat {
  return (
    raw === "html" ||
    raw === "mjpeg" ||
    raw === "mp4" ||
    raw === "webm" ||
    raw === "frames" ||
    raw === "png"
  );
}

export function inferRecordingFormat(filePath: string | undefined, explicitFormat: unknown): RecordingFormat {
  if (isRecordingFormat(explicitFormat)) return explicitFormat;
  if (filePath) {
    const ext = extname(filePath).toLowerCase();
    if (ext === ".mp4") return "mp4";
    if (ext === ".webm") return "webm";
    if (ext === ".png") return "png";
    if (ext === ".mjpeg" || ext === ".mjpg") return "mjpeg";
    if (ext === ".html" || ext === ".htm") return "html";
    if (!ext) return "frames";
  }
  return "html";
}

export function validateScreencastStartArgs(args: Record<string, unknown>): string | undefined {
  if (args.format !== undefined && !isRecordingFormat(args.format)) {
    return L("screencast_start 的 format 需为 html/mjpeg/mp4/webm/frames/png", "screencast_start format must be html/mjpeg/mp4/webm/frames/png");
  }
  if (
    args.filePath !== undefined &&
    (typeof args.filePath !== "string" || !args.filePath.trim() || args.filePath.includes("\0"))
  ) {
    return L("screencast_start 的 filePath 需为非空合法路径", "screencast_start filePath must be a valid non-empty path");
  }
  const intRange = (val: unknown, name: string, min: number, max: number): string | undefined => {
    if (val === undefined) return undefined;
    if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
      return L(`screencast_start 的 ${name} 需为 ${min}-${max} 的整数`, `screencast_start ${name} must be an integer between ${min} and ${max}`);
    }
    return undefined;
  };
  return (
    intRange(args.maxWidth, "maxWidth", 160, 3840) ??
    intRange(args.maxHeight, "maxHeight", 120, 2160) ??
    intRange(args.quality, "quality", 10, 100) ??
    intRange(args.intervalMs, "intervalMs", 50, 5000) ??
    (args.showOverlay !== undefined && typeof args.showOverlay !== "boolean"
      ? L("screencast_start 的 showOverlay 需要布尔值", "screencast_start showOverlay must be a boolean")
      : undefined)
  );
}

export function validateScreencastStopArgs(args: Record<string, unknown>): string | undefined {
  if (args.format !== undefined && !isRecordingFormat(args.format)) {
    return L("screencast_stop 的 format 需为 html/mjpeg/mp4/webm/frames/png", "screencast_stop format must be html/mjpeg/mp4/webm/frames/png");
  }
  if (
    args.filePath !== undefined &&
    (typeof args.filePath !== "string" || !args.filePath.trim() || args.filePath.includes("\0"))
  ) {
    return L("screencast_stop 的 filePath 需为非空合法路径", "screencast_stop filePath must be a valid non-empty path");
  }
  return undefined;
}

export function summarizeScreencastArgs(toolName: string, args: Record<string, unknown>): string {
  const fmt = typeof args.format === "string" ? args.format : undefined;
  const path = typeof args.filePath === "string" && args.filePath.trim() ? args.filePath.trim() : undefined;
  const extra = [
    fmt,
    path ? `file=${pathBaseName(path)}` : undefined,
    fmt === "frames" ? undefined : L("+首末帧", "+first/last frames"),
  ].filter(Boolean).join(" ");
  if (toolName === "screencast_start") {
    return extra
      ? L(`开始录制页面视频（${extra}）`, `Start page screencast (${extra})`)
      : L("开始录制页面视频", "Start page screencast");
  }
  return extra
    ? L(`停止录制并导出视频（${extra}）`, `Stop screencast & export (${extra})`)
    : L("停止录制并导出视频", "Stop screencast & export");
}

function uniqueSampleFramePath(candidate: string): string {
  if (!existsSync(candidate)) return candidate;
  const extension = extname(candidate);
  const stem = candidate.slice(0, -extension.length);
  for (let index = 1; index < 100; index++) {
    const next = `${stem}-${index}${extension}`;
    if (!existsSync(next)) return next;
  }
  throw new Error(L(`样本帧路径均已占用：${basename(candidate)}`, `Sample frame paths all occupied: ${basename(candidate)}`));
}

function decimateFrames(frames: AgentRecordingFrame[]): { kept: AgentRecordingFrame[]; bytes: number; dropped: number } {
  // 隔帧抽样保留首帧与最新帧，避免超长录制丢光开头上下文
  const kept: AgentRecordingFrame[] = [];
  let bytes = 0;
  let dropped = 0;
  for (let i = 0; i < frames.length; i++) {
    if (i === 0 || i === frames.length - 1 || i % 2 === 0) {
      const f = frames[i]!;
      kept.push(f);
      bytes += f.data.byteLength;
    } else {
      dropped++;
    }
  }
  return { kept, bytes, dropped };
}

function appendFrameBounded(rec: AgentRecordingSession, frame: AgentRecordingFrame): void {
  rec.frames.push(frame);
  rec.totalBytes += frame.data.byteLength;
  while (rec.frames.length > MAX_RECORDING_FRAMES || rec.totalBytes > MAX_RECORDING_BYTES) {
    if (rec.frames.length <= 2) {
      while (rec.frames.length > 1 && rec.totalBytes > MAX_RECORDING_BYTES) {
        const removed = rec.frames.shift();
        if (removed) {
          rec.totalBytes -= removed.data.byteLength;
          rec.droppedFrames++;
        }
      }
      break;
    }
    const { kept, bytes, dropped } = decimateFrames(rec.frames);
    rec.frames = kept;
    rec.totalBytes = bytes;
    rec.droppedFrames += dropped;
  }
}

export function renderHtmlReplay(frames: readonly AgentRecordingFrame[], startedAt: number): string {
  const metaFrames = frames.map((f) => ({
    t: Math.max(0, f.ts - startedAt),
    w: f.width,
    h: f.height,
    u: f.url ?? "",
    d: f.data.toString("base64"),
  }));
  const payload = JSON.stringify(metaFrames)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>CyberSlots Screencast Replay (${frames.length} frames)</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #111318; color: #e5e7eb; display: flex; flex-direction: column; align-items: center; min-height: 100vh; padding: 16px; box-sizing: border-box; }
  .bar { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; width: min(1280px, 100%); flex-wrap: wrap; }
  button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 6px 12px; cursor: pointer; font-weight: 600; }
  input[type=range] { flex: 1; min-width: 180px; }
  .stage { width: min(1280px, 100%); background: #000; border-radius: 8px; overflow: hidden; box-shadow: 0 12px 32px rgba(0,0,0,.5); display: flex; justify-content: center; }
  img { max-width: 100%; height: auto; display: block; }
  .meta { font-size: 12px; color: #9ca3af; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
<div class="bar">
  <button id="toggle">Pause</button>
  <button id="prev">-1</button>
  <button id="next">+1</button>
  <input id="scrub" type="range" min="0" max="${Math.max(0, frames.length - 1)}" value="0" />
  <span class="meta" id="info"></span>
</div>
<div class="stage"><img id="view" alt="screencast frame" /></div>
<script>
const FRAMES = ${payload};
let idx = 0, playing = true, timer = null;
const view = document.getElementById('view');
const scrub = document.getElementById('scrub');
const info = document.getElementById('info');
const toggle = document.getElementById('toggle');
function show(i) {
  if (!FRAMES.length) return;
  idx = ((i % FRAMES.length) + FRAMES.length) % FRAMES.length;
  const f = FRAMES[idx];
  view.src = 'data:image/jpeg;base64,' + f.d;
  scrub.value = String(idx);
  info.textContent = (idx + 1) + '/' + FRAMES.length + ' · ' + (f.t / 1000).toFixed(2) + 's · ' + f.w + 'x' + f.h + (f.u ? ' · ' + f.u : '');
}
function tick() {
  if (!playing || FRAMES.length <= 1) return;
  const cur = FRAMES[idx], nxt = FRAMES[(idx + 1) % FRAMES.length];
  const delay = idx + 1 < FRAMES.length ? Math.max(40, Math.min(1000, nxt.t - cur.t)) : 800;
  timer = setTimeout(() => { show(idx + 1); tick(); }, delay);
}
toggle.onclick = () => { playing = !playing; toggle.textContent = playing ? 'Pause' : 'Play'; if (timer) clearTimeout(timer); if (playing) tick(); };
document.getElementById('prev').onclick = () => { playing = false; toggle.textContent = 'Play'; if (timer) clearTimeout(timer); show(idx - 1); };
document.getElementById('next').onclick = () => { playing = false; toggle.textContent = 'Play'; if (timer) clearTimeout(timer); show(idx + 1); };
scrub.oninput = () => { playing = false; toggle.textContent = 'Play'; if (timer) clearTimeout(timer); show(Number(scrub.value)); };
show(0);
if (playing) tick();
</script>
</body>
</html>`;
}

export function buildMjpegBuffer(frames: readonly AgentRecordingFrame[]): Buffer {
  const parts: Buffer[] = [];
  for (const f of frames) {
    const header = Buffer.from(
      `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${f.data.byteLength}\r\n\r\n`,
      "ascii",
    );
    parts.push(header, f.data, Buffer.from("\r\n", "ascii"));
  }
  return Buffer.concat(parts);
}

async function writeFfmpegFrames(
  stdin: NodeJS.WritableStream | null,
  frames: readonly AgentRecordingFrame[],
  isSettled: () => boolean,
): Promise<void> {
  if (!stdin) return;
  for (const f of frames) {
    if (isSettled()) return;
    if (!stdin.write(f.data)) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          stdin.off("drain", done);
          stdin.off("error", done);
          stdin.off("close", done);
          resolve();
        };
        stdin.once("drain", done);
        stdin.once("error", done);
        stdin.once("close", done);
      });
    }
  }
  if (!isSettled()) stdin.end();
}

function resolveFfmpegSpawn(): { command: string; shell: boolean } {
  if (process.platform === "win32") {
    const pathVar = process.env.PATH ?? process.env.Path ?? "";
    for (const dir of pathVar.split(delimiter).filter(Boolean)) {
      for (const ext of [".exe", ".com"]) {
        const exe = join(dir, `ffmpeg${ext}`);
        if (existsSync(exe)) return { command: exe, shell: false };
      }
      for (const ext of [".cmd", ".bat"]) {
        const cmd = join(dir, `ffmpeg${ext}`);
        if (existsSync(cmd)) return { command: `"${cmd}"`, shell: true };
      }
    }
  }
  return { command: "ffmpeg", shell: false };
}

function encodeWithFfmpeg(
  session: AgentRecordingSession,
  frames: readonly AgentRecordingFrame[],
  format: "mp4" | "webm",
  targetPath: string,
  fps: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tmpOut = join(
      dirname(targetPath),
      `.cs-rec-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.${format}`,
    );
    const cleanupTmp = (): void => {
      try {
        rmSync(tmpOut, { force: true });
      } catch {
        /* ignore */
      }
    };
    const codecArgs =
      format === "mp4"
        ? ["-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]
        : ["-c:v", "libvpx-vp9", "-b:v", "1M"];
    const args = [
      "-y",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-framerate",
      String(fps),
      "-i",
      "-",
      ...codecArgs,
      tmpOut,
    ];
    const spawnSpec = resolveFfmpegSpawn();
    const spawnArgs = spawnSpec.shell
      ? args.map((a) => (/[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
      : args;
    let settled = false;
    const child = spawn(spawnSpec.command, spawnArgs, {
      shell: spawnSpec.shell,
      windowsHide: true,
      stdio: ["pipe", "ignore", "pipe"],
    });
    session.activeChild = child;
    child.stdin?.on("error", () => undefined);
    let stderr = "";
    const finishAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.activeChild = undefined;
      session.abortEncode = undefined;
      try {
        killProcessTree(child);
      } catch {
        /* ignore */
      }
      cleanupTmp();
      reject(new Error(L("录制已中止", "Recording aborted")));
    };
    session.abortEncode = finishAbort;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      session.activeChild = undefined;
      session.abortEncode = undefined;
      killProcessTree(child);
      cleanupTmp();
      reject(new Error("ffmpeg encoding timed out"));
    }, FFMPEG_TIMEOUT_MS);

    if (session.disposed) {
      finishAbort();
      return;
    }

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.activeChild = undefined;
      session.abortEncode = undefined;
      cleanupTmp();
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.activeChild = undefined;
      session.abortEncode = undefined;
      if (session.disposed) {
        cleanupTmp();
        reject(new Error(L("录制已中止", "Recording aborted")));
        return;
      }
      if (code === 0) {
        try {
          const lst = lstatSync(targetPath);
          if (lst.isSymbolicLink() || !lst.isFile()) {
            cleanupTmp();
            reject(new Error(L("目标路径不是普通文件", "Target path is not a regular file")));
            return;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            cleanupTmp();
            reject(err);
            return;
          }
        }
        try {
          renameSync(tmpOut, targetPath);
          resolve();
        } catch (err) {
          cleanupTmp();
          reject(err);
        }
      } else {
        cleanupTmp();
        reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
      }
    });
    void writeFfmpegFrames(child.stdin, frames, () => settled);
  });
}

function defaultOutputPath(sessionId: string, format: RecordingFormat, defaultSaveDir?: string): string {
  const safeSid = sessionId.replace(/[^A-Za-z0-9_-]/g, "_") || "anon";
  const dir = defaultSaveDir ?? join(tmpdir(), "cyberslots-browser-recordings", safeSid);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = randomBytes(2).toString("hex");
  const ext = format === "frames" ? "frames" : format;
  return join(dir, `screencast-${stamp}-${rand}.${ext}`);
}

export async function runScreencastStart(
  host: ScreencastToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  approvedSavePath?: string,
): Promise<PageToolResult> {
  if (ref.recording) {
    return textResult(
      L(
        "当前会话已有录制进行中，请先调用 screencast_stop 导出或结束当前录制",
        "A recording is already in progress in this session; call screencast_stop first",
      ),
      true,
    );
  }
  const profile: ScreencastProfile = {
    maxWidth: typeof args.maxWidth === "number" ? args.maxWidth : 1280,
    maxHeight: typeof args.maxHeight === "number" ? args.maxHeight : 800,
    quality: typeof args.quality === "number" ? args.quality : 70,
    intervalMs: typeof args.intervalMs === "number" ? args.intervalMs : 200,
  };
  const explicitStartFormat = isRecordingFormat(args.format);
  const format = inferRecordingFormat(approvedSavePath, args.format);
  const startedAt = Date.now();
  const session: AgentRecordingSession = {
    cast: undefined as unknown as BrowserScreencast,
    page,
    startedAt,
    profile,
    frames: [],
    totalBytes: 0,
    droppedFrames: 0,
    defaultFilePath: approvedSavePath,
    defaultFormat: format,
    explicitStartFormat,
    captureImage: host.captureImage,
    visualCodec: host.visualCodec,
    stop: async () => undefined,
  };

  const cast = new BrowserScreencast(
    {
      resolvePage: async () => page,
      getMeta: () => ({ title: ref.pageTitle, url: redactUrlForMeta(page.url()) }),
      origin: ref.origin,
      ...(args.showOverlay === false
        ? {}
        : {
            overlay: {
              origin: ref.origin,
              uidBox: (p, uid) => host.rectByUid(ref, p, uid),
              point: (a) => host.pointerCoords(ref, a),
            },
          }),
    },
    profile,
    (frame) => {
      if (ref.recording !== session || session.stopping || session.disposed) return;
      appendFrameBounded(session, {
        data: frame.jpeg ?? Buffer.from(frame.data, "base64"),
        ts: Date.now(),
        width: frame.width,
        height: frame.height,
        url: frame.url,
        source: frame.captureSource ?? "cast",
      });
    },
    () => undefined,
  );
  session.cast = cast;
  session.stop = () => cast.stop();
  ref.recording = session;
  try {
    await cast.start();
  } catch (err) {
    if (ref.recording === session) ref.recording = undefined;
    await cast.stop().catch(() => undefined);
    return textResult(
      L(
        `启动录制失败：${err instanceof Error ? err.message : String(err)}`,
        `Failed to start screencast: ${err instanceof Error ? err.message : String(err)}`,
      ),
      true,
    );
  }
  if (session.disposed || ref.recording !== session) {
    if (ref.recording === session) ref.recording = undefined;
    await cast.stop().catch(() => undefined);
    return textResult(
      L(
        "录制启动期间会话已关闭或切换，动作已中止",
        "Session closed or switched while starting screencast; action aborted",
      ),
      true,
    );
  }

  return textResult(
    JSON.stringify({
      recording: true,
      startedAt,
      format,
      profile,
    }),
  );
}

function abortedScreencastResult(): PageToolResult {
  return textResult(
    L("录制导出已因会话回收或页签关闭而中止", "Screencast export aborted due to session cleanup or tab closure"),
    true,
  );
}

export async function runScreencastStop(
  sessionId: string,
  ref: PageRef,
  args: Record<string, unknown>,
  approvedSavePath?: string,
  defaultSaveDir?: string,
  admitFinalSave?: SavePathAdmitter,
): Promise<PageToolResult> {
  const session = ref.recording;
  if (!session) {
    return textResult(
      L("当前没有进行中的录制，请先调用 screencast_start", "No active recording; call screencast_start first"),
      true,
    );
  }
  if (session.stopping) {
    return textResult(
      L("当前录制正在停止与导出，请稍后再试", "Screencast is currently stopping and exporting; retry shortly"),
      true,
    );
  }
  session.stopping = true;
  try {
    await session.cast.stop().catch(() => undefined);
    if (session.disposed) return abortedScreencastResult();

    const chosenPath = approvedSavePath ?? session.defaultFilePath;
    let format: RecordingFormat = isRecordingFormat(args.format)
      ? args.format
      : approvedSavePath
        ? inferRecordingFormat(approvedSavePath, undefined)
        : session.explicitStartFormat
          ? session.defaultFormat
          : chosenPath
            ? inferRecordingFormat(chosenPath, undefined)
            : session.defaultFormat;

    if (session.frames.length === 0 && !session.page.isClosed()) {
      try {
        const wantPng = format === "png";
        let buf: Buffer | undefined;
        if (session.captureImage) {
          try {
            const captured = await session.captureImage(ref, session.page, {
              format: wantPng ? "png" : "jpeg",
              ...(wantPng ? {} : { quality: session.profile.quality }),
            });
            buf = captured.buffer;
          } catch {
            /* 非 builtin 环境允许回落 page.screenshot 兜底 */
          }
        }
        if (!buf && ref.origin !== "builtin") {
          buf = await (
            session.page as unknown as {
              screenshot?: (opts: { type: "jpeg" | "png"; quality?: number }) => Promise<Buffer>;
            }
          ).screenshot?.(wantPng ? { type: "png" } : { type: "jpeg", quality: session.profile.quality });
        }
        if (session.disposed) return abortedScreencastResult();
        if (buf && buf.byteLength > 0) {
          const size = pngOrJpegSize(buf);
          session.frames.push({
            data: buf,
            ts: Date.now(),
            width: size?.width ?? session.profile.maxWidth,
            height: size?.height ?? session.profile.maxHeight,
            url: redactUrlForMeta(session.page.url()),
            source: "fallback",
          });
        }
      } catch {
        /* 兜底单帧失败则继续判空 */
      }
    }
    if (session.disposed) return abortedScreencastResult();
    if (session.frames.length === 0) {
      return textResult(
        L("录制结束，但未捕获到任何画面帧", "Recording finished, but no frames were captured"),
        true,
      );
    }

    const admitOrFallback = (
      candidate: string,
      allowDir: boolean,
      hasUserPath: boolean,
      requireDir = false,
    ): { ok: true; path: string } | { ok: false; reason: string } => {
      if (!hasUserPath || !admitFinalSave) return { ok: true, path: candidate };
      const v = admitFinalSave(candidate, allowDir, requireDir);
      return v.ok ? { ok: true, path: v.realPath } : { ok: false, reason: v.reason };
    };

    let outPath = chosenPath ?? defaultOutputPath(sessionId, format, defaultSaveDir);
    if (chosenPath) {
      const check = admitOrFallback(outPath, format === "frames", true, format === "frames");
      if (!check.ok) {
        return textResult(
          L(`保存录制文件被拒绝（${check.reason}）`, `Saving screencast rejected (${check.reason})`),
          true,
        );
      }
      outPath = check.path;
    }
    let fallbackReason: string | undefined;

    const durationMs = Math.max(0, (session.frames[session.frames.length - 1]?.ts ?? Date.now()) - session.startedAt);
    const fps = Math.max(1, Math.min(30, Math.round(1000 / Math.max(33, session.profile.intervalMs))));

    if (format === "mp4" || format === "webm") {
      mkdirSync(dirname(outPath), { recursive: true });
      try {
        await encodeWithFfmpeg(session, session.frames, format, outPath, fps);
      } catch (err) {
        if (session.disposed) return abortedScreencastResult();
        fallbackReason = L(
          `ffmpeg 编码不可用（${err instanceof Error ? err.message : String(err)}），已自动降级为独立 HTML 回放器`,
          `ffmpeg encoding unavailable (${err instanceof Error ? err.message : String(err)}); fell back to standalone HTML replay`,
        );
        format = "html";
        const htmlCandidate = /\.(mp4|webm)$/i.test(outPath) ? outPath.replace(/\.(mp4|webm)$/i, ".html") : `${outPath}.html`;
        if (chosenPath) {
          const htmlCheck = admitOrFallback(htmlCandidate, false, true);
          if (!htmlCheck.ok) {
            return textResult(
              L(
                `ffmpeg 编码失败且降级 HTML 保存被拒绝（${htmlCheck.reason}）`,
                `ffmpeg encoding failed and fallback HTML save was denied (${htmlCheck.reason})`,
              ),
              true,
            );
          }
          outPath = htmlCheck.path;
        } else {
          outPath = htmlCandidate;
        }
      }
    }

    if (session.disposed) return abortedScreencastResult();

    let writtenFramePaths: string[] | undefined;
    let exportedManifestPath: string | undefined;
    let pngSizeOverride: { width: number; height: number } | undefined;

    const captureModes = { cast: 0, poll: 0, fallback: 0 };
    for (const f of session.frames) {
      captureModes[f.source ?? "cast"] += 1;
    }

    if (format === "html") {
      writeAtomicBinary(outPath, Buffer.from(renderHtmlReplay(session.frames, session.startedAt), "utf8"));
    } else if (format === "mjpeg") {
      writeAtomicBinary(outPath, buildMjpegBuffer(session.frames));
    } else if (format === "png") {
      const lastCandidate = session.frames[session.frames.length - 1]!;
      let pngBuf: Buffer = lastCandidate.data;
      if (!isPngBuffer(pngBuf) && !session.page.isClosed()) {
        try {
          if (session.captureImage) {
            const cap = await session.captureImage(ref, session.page, { format: "png" });
            if (cap?.buffer && cap.buffer.byteLength > 0) pngBuf = cap.buffer;
          } else if (ref.origin !== "builtin") {
            const shot = await (
              session.page as unknown as { screenshot?: (opts: { type: "png" }) => Promise<Buffer> }
            ).screenshot?.({ type: "png" });
            if (shot && shot.byteLength > 0) pngBuf = shot;
          }
        } catch {
          /* 若实时 PNG 补抓失败，尝试本地解码转码 */
        }
      }
      if (session.disposed) return abortedScreencastResult();
      if (!isPngBuffer(pngBuf) && session.visualCodec) {
        try {
          const decoded = session.visualCodec.decodeImage(pngBuf);
          const rawPixels = decoded.bitmap ?? decoded.data;
          if (decoded.width > 0 && decoded.height > 0 && rawPixels) {
            const bitmapBuf = Buffer.isBuffer(rawPixels)
              ? rawPixels
              : Buffer.from(rawPixels.buffer, rawPixels.byteOffset, rawPixels.byteLength);
            const encodedPng = session.visualCodec.encodePng({
              width: decoded.width,
              height: decoded.height,
              bitmap: bitmapBuf,
            });
            if (isPngBuffer(encodedPng)) pngBuf = encodedPng;
          }
        } catch {
          /* 转码失败时由下方严格格式守卫拒绝写入错位文件 */
        }
      }
      if (!isPngBuffer(pngBuf)) {
        return textResult(
          JSON.stringify({
            errorCode: "SCREENSHOT_FAILED",
            error: L(
              "screencast_stop format='png' 无法生成有效 PNG 帧（末帧非 PNG 且补抓/转码失败），已拒绝写入错位文件",
              "screencast_stop format='png' could not produce a valid PNG frame (live capture and transcode failed); refused to write mismatched file",
            ),
          }),
          true,
        );
      }
      pngSizeOverride = pngOrJpegSize(pngBuf);
      writeAtomicBinary(outPath, pngBuf);
    } else if (format === "frames") {
      mkdirSync(outPath, { recursive: true });
      writtenFramePaths = [];
      const manifest: Array<{
        file: string;
        ts: number;
        width: number;
        height: number;
        url?: string;
        source?: "cast" | "poll" | "fallback";
      }> = [];
      for (let i = 0; i < session.frames.length; i++) {
        const f = session.frames[i]!;
        const name = `frame-${String(i + 1).padStart(4, "0")}.jpg`;
        let framePath = join(outPath, name);
        if (chosenPath) {
          const v = admitOrFallback(framePath, false, true);
          if (!v.ok) {
            return textResult(
              L(`保存帧文件被拒绝（${v.reason}）`, `Saving frame file rejected (${v.reason})`),
              true,
            );
          }
          framePath = v.path;
        }
        writeAtomicBinary(framePath, f.data);
        writtenFramePaths.push(framePath);
        manifest.push({
          file: name,
          ts: f.ts,
          width: f.width,
          height: f.height,
          ...(f.url ? { url: f.url } : {}),
          ...(f.source ? { source: f.source } : {}),
        });
      }
      let manifestPath = join(outPath, "manifest.json");
      if (chosenPath) {
        const mv = admitOrFallback(manifestPath, false, true);
        if (!mv.ok) {
          return textResult(
            L(`保存录制清单被拒绝（${mv.reason}）`, `Saving screencast manifest rejected (${mv.reason})`),
            true,
          );
        }
        manifestPath = mv.path;
      }
      exportedManifestPath = manifestPath;
      writeAtomicBinary(
        manifestPath,
        Buffer.from(
          JSON.stringify(
            {
              startedAt: session.startedAt,
              durationMs,
              frameCount: session.frames.length,
              captureModes,
              frames: manifest,
            },
            null,
            2,
          ),
          "utf8",
        ),
      );
    }

    const first = session.frames[0]!;
    const last = session.frames[session.frames.length - 1]!;
    let firstFramePath: string;
    let lastFramePath: string;
    if (format === "frames") {
      firstFramePath = writtenFramePaths?.[0] ?? join(outPath, "frame-0001.jpg");
      lastFramePath =
        writtenFramePaths?.[writtenFramePaths.length - 1] ??
        join(outPath, `frame-${String(session.frames.length).padStart(4, "0")}.jpg`);
    } else if (format === "png") {
      firstFramePath = outPath;
      lastFramePath = outPath;
    } else {
      const base = join(dirname(outPath), basename(outPath).replace(/\.[^.]+$/, ""));
      firstFramePath = `${base}.first.jpg`;
      lastFramePath = `${base}.last.jpg`;
      const sidecarFailure = (message: string): PageToolResult =>
        textResult(JSON.stringify({ error: message, filePath: outPath, partialSuccess: true }), true);
      for (const [index, candidate, frame] of [[0, firstFramePath, first], [1, lastFramePath, last]] as const) {
        try {
          let target = uniqueSampleFramePath(candidate);
          if (chosenPath) {
            const checked = admitOrFallback(target, false, true);
            if (!checked.ok) {
              return sidecarFailure(
                L(`保存样本帧被拒绝（${checked.reason}）`, `Saving sample frame rejected (${checked.reason})`),
              );
            }
            target = checked.path;
          }
          writeAtomicBinary(target, frame.data);
          if (index === 0) firstFramePath = target;
          else lastFramePath = target;
        } catch (err) {
          return sidecarFailure(
            L(
              `保存样本帧失败：${err instanceof Error ? err.message : String(err)}`,
              `Failed to save sample frame: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      }
    }
    const maxListedFrames = 100;
    return textResult(
      JSON.stringify({
        ok: true,
        filePath: outPath,
        format,
        frameCount: format === "png" ? 1 : session.frames.length,
        droppedFrames: session.droppedFrames,
        captureModes,
        durationMs,
        width: pngSizeOverride?.width ?? last.width,
        height: pngSizeOverride?.height ?? last.height,
        firstFramePath,
        lastFramePath,
        sampleFramePath: lastFramePath,
        ...(writtenFramePaths
          ? {
              framePaths: writtenFramePaths.slice(0, maxListedFrames),
              ...(writtenFramePaths.length > maxListedFrames ? { framePathsTruncated: true } : {}),
            }
          : {}),
        ...(exportedManifestPath ? { manifestPath: exportedManifestPath } : {}),
        ...(fallbackReason ? { fallbackReason } : {}),
      }),
    );
  } finally {
    if (ref.recording === session) ref.recording = undefined;
  }
}

export async function disposeAgentRecording(ref: PageRef): Promise<void> {
  const rec = ref.recording;
  if (!rec) return;
  rec.disposed = true;
  ref.recording = undefined;
  rec.abortEncode?.();
  try {
    rec.activeChild?.kill("SIGKILL");
  } catch {
    /* ignore */
  }
  await rec.stop().catch(() => undefined);
}
