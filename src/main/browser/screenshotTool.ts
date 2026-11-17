/**
 * screenshotTool —— `take_screenshot` 参数校验、路径准入（filePath 落盘）与 uid 元素裁剪实现。
 */

import { lstatSync, type Stats } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { pathBaseName } from "@shared/remote";
import type { FsGuardRule } from "@shared/types";
import type { CDPSession, Page } from "playwright-core";

import { assertFsEditAllowed, realpathResolved } from "../fs/guard";
import { withTimeout } from "../util/async";
import { isPathWithin } from "../util/pathFlavor";
import { redactUrlForTool } from "../util/urlRedact";
import { pageEnvironmentNote, probePageEnvironment } from "./pageEnvironment";
import type { PageRef } from "./pageRef";
import type { CapturedImageResult, ScreenshotCaptureOptions, ScreenshotFormat } from "./screenshot";
import { classifyScreenshotError } from "./screenshot";
import { textResult, writeAtomicBinary, type PageToolResult } from "./toolResult";

export type SaveDenyReason =
  | "invalid"
  | "no-roots"
  | "outside-roots"
  | "symlink"
  | "not-regular"
  | "not-directory"
  | "guard-denied";

export type SaveVerdict =
  | { ok: true; realPath: string }
  | { ok: false; reason: SaveDenyReason };

export interface SavePathDeps {
  /** 允许保存的根目录集合：roots[0] 为会话工作区根（相对路径基准，可为空）。 */
  roots: readonly string[];
  guardRules?: FsGuardRule[];
  allowDirectory?: boolean;
  /** frames 目录导出等场景：要求目标要么不存在、要么是真实目录（拒绝已存在的普通文件）。 */
  requireDirectory?: boolean;
}

function validRoots(roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const r of roots) {
    if (typeof r !== "string" || !r.trim()) continue;
    try {
      out.push(realpathResolved(r));
    } catch {
      /* 忽略异常根 */
    }
  }
  return out;
}

/** `take_screenshot({ filePath })` 安全准入：限制在工作区/下载/载荷目录内，防 symlink 逃逸与 fsGuard 规则拦截。 */
export function admitSavePath(rawPath: string, deps: SavePathDeps): SaveVerdict {
  if (!rawPath || typeof rawPath !== "string") return { ok: false, reason: "invalid" };
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || /^(?:file|https?):/i.test(trimmed)) {
    return { ok: false, reason: "invalid" };
  }

  let candidate: string;
  if (isAbsolute(trimmed)) {
    candidate = resolve(trimmed);
  } else {
    const wsRoot = deps.roots[0]?.trim();
    if (!wsRoot) return { ok: false, reason: "no-roots" };
    candidate = resolve(wsRoot, trimmed);
  }

  const roots = validRoots(deps.roots);
  if (roots.length === 0) return { ok: false, reason: "no-roots" };

  const checkTargetType = (lst: Stats): SaveDenyReason | undefined => {
    if (deps.requireDirectory) return lst.isDirectory() ? undefined : "not-directory";
    if (lst.isFile() || (deps.allowDirectory === true && lst.isDirectory())) return undefined;
    return "not-regular";
  };

  try {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink()) return { ok: false, reason: "symlink" };
    const typeErr = checkTargetType(lst);
    if (typeErr) return { ok: false, reason: typeErr };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { ok: false, reason: "invalid" };
    }
  }

  let realTarget: string;
  try {
    realTarget = realpathResolved(candidate);
  } catch {
    return { ok: false, reason: "invalid" };
  }

  if (!roots.some((r) => isPathWithin(realTarget, r))) {
    return { ok: false, reason: "outside-roots" };
  }

  try {
    const realLst = lstatSync(realTarget);
    if (realLst.isSymbolicLink()) return { ok: false, reason: "symlink" };
    const typeErr = checkTargetType(realLst);
    if (typeErr) return { ok: false, reason: typeErr };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { ok: false, reason: "invalid" };
    }
  }

  if (deps.guardRules?.length) {
    try {
      assertFsEditAllowed(deps.guardRules, realTarget);
    } catch {
      return { ok: false, reason: "guard-denied" };
    }
  }

  return { ok: true, realPath: realTarget };
}

export function saveDeniedText(reason: SaveDenyReason): string {
  switch (reason) {
    case "no-roots":
      return "拒绝保存截图：当前会话未配置可用工作区或保存根目录（相对路径需工作区根目录）";
    case "outside-roots":
      return "拒绝保存截图：目标路径不在会话工作区、下载或浏览器载荷目录内";
    case "symlink":
      return "拒绝保存截图：不允许写入符号链接目标";
    case "not-regular":
      return "拒绝保存截图：目标路径已存在且不是普通文件";
    case "not-directory":
      return "拒绝保存：frames 格式要求目录路径，目标路径已存在普通文件";
    case "guard-denied":
      return "拒绝保存截图：目标路径命中安全保护规则（fsGuard）";
    default:
      return "拒绝保存截图：无效的文件路径参数";
  }
}

export function inferFormatFromFilePath(filePath: string | undefined): ScreenshotFormat | undefined {
  if (!filePath) return undefined;
  const lower = filePath.trim().toLowerCase();
  if (lower.endsWith(".png")) return "png";
  if (lower.endsWith(".webp")) return "webp";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "jpeg";
  return undefined;
}

export function resolveScreenshotFormat(args: Record<string, unknown>): ScreenshotFormat {
  if (args.format === "png" || args.format === "jpeg" || args.format === "webp") {
    return args.format;
  }
  const fromPath =
    typeof args.filePath === "string" ? inferFormatFromFilePath(args.filePath) : undefined;
  return fromPath ?? "jpeg";
}

function validateClipArg(clip: unknown): string | undefined {
  if (typeof clip !== "object" || clip === null || Array.isArray(clip)) {
    return "INVALID_CLIP: clip 需为纯对象";
  }
  const c = clip as Record<string, unknown>;
  if (
    typeof c.x !== "number" ||
    !Number.isFinite(c.x) ||
    typeof c.y !== "number" ||
    !Number.isFinite(c.y) ||
    typeof c.width !== "number" ||
    !Number.isFinite(c.width) ||
    c.width <= 0 ||
    typeof c.height !== "number" ||
    !Number.isFinite(c.height) ||
    c.height <= 0 ||
    (c.scale !== undefined &&
      (typeof c.scale !== "number" || !Number.isFinite(c.scale) || c.scale <= 0))
  ) {
    return "INVALID_CLIP: clip.x/y/width/height/scale 需为合法数字且宽高与缩放大于 0";
  }
  return undefined;
}

export function validateTakeScreenshotArgs(args: Record<string, unknown>): string | undefined {
  if (
    args.format !== undefined &&
    args.format !== "png" &&
    args.format !== "jpeg" &&
    args.format !== "webp"
  ) {
    return "format 需为 png/jpeg/webp";
  }
  const resolvedFormat = resolveScreenshotFormat(args);
  if (args.quality !== undefined) {
    if (
      typeof args.quality !== "number" ||
      !Number.isFinite(args.quality) ||
      args.quality < 0 ||
      args.quality > 100
    ) {
      return "quality 需为 0-100 之间的数字";
    }
    if (resolvedFormat === "png") {
      return "png 格式不支持 quality 参数";
    }
  }
  if (args.fullPage !== undefined && typeof args.fullPage !== "boolean") {
    return "fullPage 需为布尔值";
  }
  if (args.uid !== undefined && (typeof args.uid !== "number" || !Number.isInteger(args.uid) || args.uid < 1)) {
    return "uid 需为正整数";
  }
  if (args.filePath !== undefined) {
    if (typeof args.filePath !== "string" || !args.filePath.trim() || args.filePath.includes("\0")) {
      return "filePath 需为非空合法路径字符串";
    }
  }
  if (args.uid !== undefined && args.fullPage === true) {
    return "uid 与 fullPage 不能同时使用";
  }
  if (args.uid !== undefined && args.clip !== undefined) {
    return "uid 与 clip 不能同时使用";
  }
  if (args.fullPage === true && args.clip !== undefined) {
    return "fullPage 与 clip 不能同时使用";
  }
  if (args.clip !== undefined) {
    const err = validateClipArg(args.clip);
    if (err) return err;
  }
  if (args.captureBeyondViewport !== undefined && typeof args.captureBeyondViewport !== "boolean") {
    return "captureBeyondViewport 需为布尔值";
  }
  if (args.fromSurface !== undefined && typeof args.fromSurface !== "boolean") {
    return "fromSurface 需为布尔值";
  }
  return undefined;
}

export function summarizeTakeScreenshotArgs(args: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof args.uid === "number") parts.push(`uid=${args.uid}`);
  if (args.fullPage === true) parts.push("fullPage");
  if (typeof args.format === "string") parts.push(args.format);
  if (typeof args.filePath === "string" && args.filePath.trim()) {
    parts.push(`file=${pathBaseName(args.filePath.trim())}`);
  }
  return parts.join(" ");
}

export interface TakeScreenshotHost {
  cdpSession: (ref: PageRef, page: Page) => Promise<CDPSession>;
  captureJpeg: (
    ref: PageRef,
    page: Page,
    opts?: ScreenshotCaptureOptions,
  ) => Promise<string | undefined>;
  captureImage: (
    ref: PageRef,
    page: Page,
    opts?: ScreenshotCaptureOptions,
  ) => Promise<CapturedImageResult>;
  isCurrent: (ref: PageRef, page: Page) => boolean;
  maxInlineChars: number;
}

interface ElementClipProbe {
  ok: boolean;
  reason?: string;
  clip?: { x: number; y: number; width: number; height: number };
  beyondViewport?: boolean;
}

async function resolveUidElementClip(
  cdp: CDPSession,
  ref: PageRef,
  uid: number,
): Promise<ElementClipProbe> {
  const key = ref.uidRegistry.resolve(uid);
  if (!key) return { ok: false, reason: `uid=${uid} 已失效或不在最近一次 snapshot 中，请先 snapshot` };
  const backendNodeId = Number(key.slice(key.lastIndexOf("_") + 1));
  if (!Number.isInteger(backendNodeId) || backendNodeId <= 0) {
    return { ok: false, reason: `uid=${uid} 对应的节点编号无效` };
  }
  const { object } = (await cdp
    .send("DOM.resolveNode", { backendNodeId })
    .catch(() => ({}))) as { object?: { objectId?: string } };
  const objectId = object?.objectId;
  if (!objectId) return { ok: false, reason: `uid=${uid} 对应元素已从文档卸载` };

  try {
    const res = (await cdp.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function () {
        if (!this || !this.isConnected) return { ok: false, reason: "element detached" };
        var st = typeof getComputedStyle === "function" ? getComputedStyle(this) : null;
        if (st && (st.display === "none" || st.visibility === "hidden")) {
          return { ok: false, reason: "element hidden" };
        }
        try {
          this.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
        } catch (e) {
          if (typeof this.scrollIntoView === "function") this.scrollIntoView();
        }
        var r = this.getBoundingClientRect();
        if (!r || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
          return { ok: false, reason: "zero-size element" };
        }
        var vw = window.innerWidth || 0;
        var vh = window.innerHeight || 0;
        var inViewport = r.left >= 0 && r.top >= 0 && r.right <= vw && r.bottom <= vh;
        if (inViewport) {
          return {
            ok: true,
            beyondViewport: false,
            clip: { x: Math.floor(r.left), y: Math.floor(r.top), width: Math.ceil(r.width), height: Math.ceil(r.height) },
          };
        }
        return {
          ok: true,
          beyondViewport: true,
          clip: {
            x: Math.max(0, Math.floor(r.left + (window.scrollX || 0))),
            y: Math.max(0, Math.floor(r.top + (window.scrollY || 0))),
            width: Math.ceil(r.width),
            height: Math.ceil(r.height),
          },
        };
      }`,
      returnByValue: true,
    })) as { result?: { value?: ElementClipProbe } };
    return res.result?.value ?? { ok: false, reason: "无法读取元素矩形" };
  } finally {
    await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
  }
}

export async function runTakeScreenshotTool(
  h: TakeScreenshotHost,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  approvedSavePath?: string,
): Promise<PageToolResult> {
  const format = resolveScreenshotFormat(args);
  const quality = typeof args.quality === "number" ? args.quality : undefined;
  const fullPage = args.fullPage === true;
  let clip = args.clip
    ? (args.clip as { x: number; y: number; width: number; height: number; scale?: number })
    : undefined;
  let captureBeyondViewport =
    typeof args.captureBeyondViewport === "boolean" ? args.captureBeyondViewport : undefined;
  const fromSurface = typeof args.fromSurface === "boolean" ? args.fromSurface : undefined;

  if (typeof args.uid === "number") {
    const cdp = await h.cdpSession(ref, page);
    const probe = await resolveUidElementClip(cdp, ref, args.uid);
    if (!probe.ok || !probe.clip) {
      return textResult(
        JSON.stringify({
          errorCode: "INVALID_CLIP",
          error: `元素截图失败（uid=${args.uid}）：${probe.reason ?? "元素不可见或已卸载"}`,
        }),
        true,
      );
    }
    clip = probe.clip;
    if (probe.beyondViewport && captureBeyondViewport === undefined) {
      captureBeyondViewport = true;
    }
  }

  let captured: CapturedImageResult | undefined;
  const captureOpts: ScreenshotCaptureOptions = {
    format,
    ...(quality !== undefined ? { quality } : {}),
    ...(fullPage ? { fullPage: true } : {}),
    ...(clip ? { clip } : {}),
    ...(captureBeyondViewport !== undefined ? { captureBeyondViewport } : {}),
    ...(fromSurface !== undefined ? { fromSurface } : {}),
  };
  const useLegacyJpegPath =
    format === "jpeg" && !approvedSavePath && !fullPage && quality === undefined;
  try {
    if (useLegacyJpegPath) {
      const legacyOpts: ScreenshotCaptureOptions | undefined =
        clip || captureBeyondViewport !== undefined || fromSurface !== undefined
          ? {
              ...(clip ? { clip } : {}),
              ...(captureBeyondViewport !== undefined ? { captureBeyondViewport } : {}),
              ...(fromSurface !== undefined ? { fromSurface } : {}),
            }
          : undefined;
      const b64 = await h.captureJpeg(ref, page, legacyOpts);
      if (b64 !== undefined) {
        captured = {
          buffer: Buffer.from(b64, "base64"),
          base64: b64,
          format: "jpeg",
          mimeType: "image/jpeg",
        };
      }
    } else {
      captured = await h.captureImage(ref, page, captureOpts);
    }
  } catch (err) {
    let { code, message } = classifyScreenshotError(err);
    if (code === "SCREENSHOT_FAILED") {
      const zeroViewport = (await withTimeout(
        page.evaluate("window.innerWidth === 0 || window.innerHeight === 0"),
        300,
        "",
      ).catch(() => false)) === true;
      if (zeroViewport) code = "ZERO_VIEWPORT";
    }
    return textResult(
      JSON.stringify({
        errorCode: code,
        error: message,
        hint:
          code === "NO_SURFACE" || code === "ZERO_VIEWPORT"
            ? "当前后台页面可能未分配渲染 surface 或视口为 0；可尝试传入 captureBeyondViewport=true、先调用 set_viewport，或用 show_page 置前台后重截。"
            : undefined,
      }),
      true,
    );
  }
  if (!captured) {
    return textResult(
      JSON.stringify({
        errorCode: "SCREENSHOT_TOO_LARGE",
        error: "截图超出预算上限，已丢弃",
        hint: "可传入 clip 指定局部区域截图，以降低图片大小，或传 filePath 保存到工作区/下载目录。",
      }),
      true,
    );
  }

  const surface = captured.surface ?? ref.lastScreenshotSurface ?? "unknown";
  const env = await probePageEnvironment(page);
  const capturedUrl = captured.pageUrl ?? (typeof page.url === "function" ? page.url() : "");
  const evidence = `surface=${surface} url=${redactUrlForTool(capturedUrl)} capturedAt=${captured.capturedAt ?? Date.now()} envProbeTiming=after${env ? ` ${pageEnvironmentNote(env)}` : ""}`;

  if (approvedSavePath) {
    writeAtomicBinary(approvedSavePath, captured.buffer);
    if (
      h.isCurrent(ref, page) &&
      captured.format === "jpeg" &&
      !clip &&
      !fullPage &&
      !captureBeyondViewport
    ) {
      ref.screenshot = `data:image/jpeg;base64,${captured.base64}`;
      ref.screenshotUrl = page.url();
      ref.screenshotAt = Date.now();
    }
    const sc = ref.shotScale;
    const note =
      typeof args.uid === "number" || fullPage || clip || captureBeyondViewport
        ? `[screenshot] 已保存${typeof args.uid === "number" ? `元素 uid=${args.uid}` : fullPage ? "整页" : "区域"}截图 [${captured.format}, ${captured.buffer.byteLength} bytes] 至 ${approvedSavePath}（已清除默认截图点击坐标系，点击请用 uid、click_at({ selector, offsetX, offsetY }) 或 space:"css"）。`
        : sc
          ? `[screenshot] 已保存截图 [${captured.format}, ${captured.buffer.byteLength} bytes] 至 ${approvedSavePath}（像素 ${sc.shotW}x${sc.shotH}，CSS 视口 ${sc.cssW}x${sc.cssH}）。`
          : `[screenshot] 已保存截图 [${captured.format}, ${captured.buffer.byteLength} bytes] 至 ${approvedSavePath}`;
    return textResult(`${note}\n${evidence}`);
  }

  if (captured.base64.length > h.maxInlineChars) {
    return textResult(
      JSON.stringify({
        errorCode: "SCREENSHOT_TOO_LARGE",
        error: `截图超出预算上限（${captured.base64.length} chars > ${h.maxInlineChars}），已丢弃`,
        hint: "可传入 filePath 保存到工作区/下载目录，或传入 clip/降低 quality/改用 jpeg。",
      }),
      true,
    );
  }

  if (
    h.isCurrent(ref, page) &&
    captured.format === "jpeg" &&
    !clip &&
    !fullPage &&
    !captureBeyondViewport
  ) {
    ref.screenshot = `data:image/jpeg;base64,${captured.base64}`;
    ref.screenshotUrl = typeof page.url === "function" ? page.url() : undefined;
    ref.screenshotAt = Date.now();
  }

  const sc = ref.shotScale;
  const note =
    typeof args.uid === "number" || fullPage || clip || captureBeyondViewport
      ? `[screenshot] 已捕获${typeof args.uid === "number" ? `元素 uid=${args.uid}` : fullPage ? "整页" : clip ? `裁剪区域 (${clip.x},${clip.y} ${clip.width}x${clip.height})` : "超视口页面"}（${captured.format}；已清除默认截图点击坐标系，点击请用 uid、click_at({ selector, offsetX, offsetY }) 或 space:"css"）。`
      : sc
        ? `[screenshot] 截图像素 ${sc.shotW}x${sc.shotH}，页面 CSS 视口 ${sc.cssW}x${sc.cssH}（${captured.format}）。click_at/hover 的 x/y 默认按本图坐标（自动换算为 CSS 坐标）；若使用 CSS 视口坐标请传 space:"css"。`
        : `[screenshot] 已捕获当前页面视口（${captured.format}）`;

  return {
    content: [
      { type: "image", data: captured.base64, mimeType: captured.mimeType },
      { type: "text", text: `${note}\n${evidence}` },
    ],
  };
}
