/**
 * screenshotTool —— `take_screenshot` 参数校验、路径准入（filePath 落盘）与 uid 元素裁剪实现。
 */

import { lstatSync, type Stats } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";

import { pathBaseName } from "@shared/remote";
import type { FsGuardRule } from "@shared/types";
import type { CDPSession, Page } from "playwright-core";

import { assertFsEditAllowed, realpathResolved } from "../fs/guard";
import { freshCaptureDiag, type BuiltinCaptureDiagnostics } from "../util/captureSurfacePolicy";
import { isPathWithin } from "../util/pathFlavor";
import { sanitizeTargetUrl } from "./actionTargetEcho";
import { markSkipErrorEnvProbe, pageEnvironmentNote, probePageEnvironment } from "./pageEnvironment";
import { invokePageFn } from "./pageEval";
import type { PageRef } from "./pageRef";
import {
  applyStabilizeStyle,
  computeInlinePreviewSize,
  INLINE_PREVIEW_MAX_DIM,
  removeStabilizeStyle,
  sampleBgraBitmap,
  waitForFiniteAnimations,
  type FiniteAnimationWaitResult,
  type PixelSamplePointResult,
  type PixelSampleRequest,
} from "./pixelSample";
import {
  classifyScreenshotError,
  type CapturedImageResult,
  type ScreenshotCaptureOptions,
  type ScreenshotFormat,
} from "./screenshot";
import {
  buildScreenshotErrorPayload,
  classifyScreenshotMode,
  computeBufferMd5,
  detectStaleScreenshot,
  isDegradedScreenshotUrl,
  isUniformColorBitmap,
} from "./screenshotProvenance";
import { textResult, writeAtomicBinary, type PageToolResult } from "./toolResult";
import { L } from "../i18n";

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
      return L(
        "拒绝保存截图：当前会话未配置可用工作区或保存根目录（相对路径需工作区根目录）",
        "Screenshot save denied: no workspace or save root configured for this session (relative paths require a workspace root)",
      );
    case "outside-roots":
      return L(
        "拒绝保存截图：目标路径不在会话工作区、下载或浏览器载荷目录内",
        "Screenshot save denied: target path is outside the session workspace, downloads, or browser payloads directory",
      );
    case "symlink":
      return L("拒绝保存截图：不允许写入符号链接目标", "Screenshot save denied: refusing to overwrite a symbolic link");
    case "not-regular":
      return L("拒绝保存截图：目标路径已存在且不是普通文件", "Screenshot save denied: target exists and is not a regular file");
    case "not-directory":
      return L("拒绝保存：frames 格式要求目录路径，目标路径已存在普通文件", "Save denied: frames format requires a directory path, but target is an existing file");
    case "guard-denied":
      return L("拒绝保存截图：目标路径命中安全保护规则（fsGuard）", "Screenshot save denied: target path blocked by fsGuard policy");
    default:
      return L("拒绝保存截图：无效的文件路径参数", "Screenshot save denied: invalid file path");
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

export function validateClipArg(clip: unknown): string | undefined {
  if (typeof clip !== "object" || clip === null || Array.isArray(clip)) {
    return L("INVALID_CLIP: clip 需为纯对象", "INVALID_CLIP: clip must be a plain object");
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
    return L(
      "INVALID_CLIP: clip.x/y/width/height/scale 需为合法数字且宽高与缩放大于 0",
      "INVALID_CLIP: clip.x/y/width/height/scale must be finite numbers with width, height, and scale > 0",
    );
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
    return L("format 需为 png/jpeg/webp", "format must be png, jpeg, or webp");
  }
  const resolvedFormat = resolveScreenshotFormat(args);
  if (args.quality !== undefined) {
    if (
      typeof args.quality !== "number" ||
      !Number.isFinite(args.quality) ||
      args.quality < 0 ||
      args.quality > 100
    ) {
      return L("quality 需为 0-100 之间的数字", "quality must be a number between 0 and 100");
    }
    if (resolvedFormat === "png") {
      return L("png 格式不支持 quality 参数", "png format does not support quality");
    }
  }
  if (args.fullPage !== undefined && typeof args.fullPage !== "boolean") {
    return L("fullPage 需为布尔值", "fullPage must be a boolean");
  }
  if (args.uid !== undefined && (typeof args.uid !== "number" || !Number.isInteger(args.uid) || args.uid < 1)) {
    return L("uid 需为正整数", "uid must be a positive integer");
  }
  if (args.filePath !== undefined) {
    if (typeof args.filePath !== "string" || !args.filePath.trim() || args.filePath.includes("\0")) {
      return L("filePath 需为非空合法路径字符串", "filePath must be a valid non-empty string");
    }
  }
  if (args.uid !== undefined && args.fullPage === true) {
    return L("uid 与 fullPage 不能同时使用", "uid and fullPage cannot be used together");
  }
  if (args.uid !== undefined && args.clip !== undefined) {
    return L("uid 与 clip 不能同时使用", "uid and clip cannot be used together");
  }
  if (args.fullPage === true && args.clip !== undefined) {
    return L("fullPage 与 clip 不能同时使用", "fullPage and clip cannot be used together");
  }
  if (args.clip !== undefined) {
    const err = validateClipArg(args.clip);
    if (err) return err;
  }
  if (args.captureBeyondViewport !== undefined && typeof args.captureBeyondViewport !== "boolean") {
    return L("captureBeyondViewport 需为布尔值", "captureBeyondViewport must be a boolean");
  }
  if (args.fromSurface !== undefined && typeof args.fromSurface !== "boolean") {
    return L("fromSurface 需为布尔值", "fromSurface must be a boolean");
  }
  if (args.scale !== undefined) {
    if (typeof args.scale !== "number" || !Number.isFinite(args.scale) || args.scale <= 0 || args.scale > 1) {
      return L("scale 需为 (0, 1] 之间的数字", "scale must be a number in (0, 1]");
    }
  }
  if (args.waitForAnimations !== undefined && typeof args.waitForAnimations !== "boolean") {
    return L("waitForAnimations 需为布尔值", "waitForAnimations must be a boolean");
  }
  if (args.stabilize !== undefined && typeof args.stabilize !== "boolean") {
    return L("stabilize 需为布尔值", "stabilize must be a boolean");
  }
  if (args.samplePoints !== undefined) {
    if (!Array.isArray(args.samplePoints) || args.samplePoints.length === 0 || args.samplePoints.length > 20) {
      return L("samplePoints 需为 1-20 个 { x, y } 坐标数组", "samplePoints must be an array of 1-20 { x, y } points");
    }
    for (const pt of args.samplePoints) {
      if (
        !pt ||
        typeof pt !== "object" ||
        Array.isArray(pt) ||
        typeof (pt as { x?: unknown }).x !== "number" ||
        !Number.isFinite((pt as { x: number }).x) ||
        (pt as { x: number }).x < 0 ||
        typeof (pt as { y?: unknown }).y !== "number" ||
        !Number.isFinite((pt as { y: number }).y) ||
        (pt as { y: number }).y < 0
      ) {
        return L("samplePoints 每个元素需为非负有限数字 { x, y }", "Each samplePoints entry must have non-negative finite { x, y } numbers");
      }
    }
  }
  return undefined;
}

export function summarizeTakeScreenshotArgs(args: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof args.uid === "number") parts.push(`uid=${args.uid}`);
  if (args.fullPage === true) parts.push("fullPage");
  if (typeof args.format === "string") parts.push(args.format);
  if (typeof args.scale === "number") parts.push(`scale=${args.scale}`);
  if (Array.isArray(args.samplePoints) && args.samplePoints.length > 0) {
    parts.push(`sample=${args.samplePoints.length}`);
  }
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
  captureDiagnostics?: (ref: PageRef, page: Page) => BuiltinCaptureDiagnostics | undefined;
  decodeImage?: (buf: Buffer) => { width: number; height: number; data?: Uint8Array; bitmap?: Uint8Array };
  encodePng?: (image: { width: number; height: number; bitmap: Buffer }) => Buffer;
  resizeImage?: (
    buf: Buffer,
    opts: { width: number; height: number; format: "png" | "jpeg"; quality?: number },
  ) => { buffer: Buffer; width: number; height: number; origWidth: number; origHeight: number };
  pageIdOf?: (page: Page) => string | undefined;
}

export interface ElementClipProbe {
  ok: boolean;
  reason?: string;
  clip?: { x: number; y: number; width: number; height: number };
  beyondViewport?: boolean;
}

export async function resolveUidElementClip(
  cdp: CDPSession,
  ref: PageRef,
  uid: number,
  opts?: { scrollIntoView?: boolean },
): Promise<ElementClipProbe> {
  const shouldScroll = opts?.scrollIntoView !== false;
  const key = ref.uidRegistry.resolve(uid);
  if (!key) {
    return {
      ok: false,
      reason: L(
        `uid=${uid} 已失效或不在最近一次 snapshot 中，请先 snapshot`,
        `uid=${uid} is stale or not in the latest snapshot; call snapshot first`,
      ),
    };
  }
  const backendNodeId = Number(key.slice(key.lastIndexOf("_") + 1));
  if (!Number.isInteger(backendNodeId) || backendNodeId <= 0) {
    return {
      ok: false,
      reason: L(`uid=${uid} 对应的节点编号无效`, `uid=${uid} has an invalid backend node id`),
    };
  }
  const { object } = (await cdp
    .send("DOM.resolveNode", { backendNodeId })
    .catch(() => ({}))) as { object?: { objectId?: string } };
  const objectId = object?.objectId;
  if (!objectId) {
    return {
      ok: false,
      reason: L(`uid=${uid} 对应元素已从文档卸载`, `Element for uid=${uid} is detached from the document`),
    };
  }

  const uidMsgs = {
    detached: L("元素已脱离文档（element detached）", "Element detached from document"),
    notDom: L("节点不是可测量 DOM 元素（nodeType={nt}）", "Node is not a measurable DOM element (nodeType={nt})"),
    zeroVp: L(
      "当前页面视口为 0（innerWidth={vw}, innerHeight={vh}），请先调用 set_viewport 或 show_page",
      "Page viewport is 0 (innerWidth={vw}, innerHeight={vh}); call set_viewport or show_page first",
    ),
    hidden: L("元素不可见（{disp}）", "Element is not visible ({disp})"),
    zeroSize: L(
      "元素几何尺寸为 0×0（<{tag}> display={disp}，视口 {vw}×{vh}）",
      "Element bounding box is 0x0 (<{tag}> display={disp}, viewport {vw}x{vh})",
    ),
    measureErr: L("测量异常：", "Measurement error: "),
  };

  try {
    const res = (await cdp.send("Runtime.callFunctionOn", {
      objectId,
      arguments: [{ value: shouldScroll }, { value: uidMsgs }],
      functionDeclaration: `function (shouldScroll, msgs) {
        msgs = msgs || {};
        try {
          var node = this;
          if (!node || node.isConnected === false) return { ok: false, reason: msgs.detached || "Element detached" };
          var isText = node.nodeType === 3;
          var el = isText ? node.parentElement : (node.nodeType === 1 ? node : null);
          if (!el) return { ok: false, reason: (msgs.notDom || "nodeType={nt}").replace("{nt}", String(node.nodeType)) };
          var doc = el.ownerDocument || document;
          var win = doc.defaultView || window;
          var vw = win.innerWidth || 0;
          var vh = win.innerHeight || 0;
          if (vw <= 0 || vh <= 0) {
            return {
              ok: false,
              reason: (msgs.zeroVp || "innerWidth={vw}, innerHeight={vh}")
                .replace("{vw}", String(vw))
                .replace("{vh}", String(vh)),
            };
          }
          var st = typeof win.getComputedStyle === "function" ? win.getComputedStyle(el) : null;
          if (st && (st.display === "none" || st.visibility === "hidden")) {
            return {
              ok: false,
              reason: (msgs.hidden || "{disp}").replace(
                "{disp}",
                st.display === "none" ? "display:none" : "visibility:hidden",
              ),
            };
          }
          var ox = 0, oy = 0;
          try {
            var ancestors = [];
            var curWin = win;
            while (curWin && curWin !== curWin.parent) {
              var fe = curWin.frameElement;
              if (!fe) break;
              ancestors.push({ fe: fe, pwin: curWin.parent });
              curWin = curWin.parent;
            }
            if (shouldScroll !== false) {
              for (var ai = ancestors.length - 1; ai >= 0; ai--) {
                try { ancestors[ai].fe.scrollIntoView({ behavior: "instant", block: "center", inline: "center" }); } catch (e0) {}
              }
              try { el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" }); } catch (e1) {
                if (typeof el.scrollIntoView === "function") el.scrollIntoView();
              }
            }
            for (var bi = 0; bi < ancestors.length; bi++) {
              var fr = ancestors[bi].fe.getBoundingClientRect();
              var fs = ancestors[bi].pwin.getComputedStyle ? ancestors[bi].pwin.getComputedStyle(ancestors[bi].fe) : null;
              ox += fr.left + (fs ? (parseFloat(fs.borderLeftWidth) || 0) + (parseFloat(fs.paddingLeft) || 0) : 0);
              oy += fr.top + (fs ? (parseFloat(fs.borderTopWidth) || 0) + (parseFloat(fs.paddingTop) || 0) : 0);
            }
          } catch (e2) {}
          var r = null;
          if (isText && typeof doc.createRange === "function") {
            var range = doc.createRange();
            range.selectNodeContents(node);
            r = range.getBoundingClientRect();
          } else if (typeof el.getBoundingClientRect === "function") {
            r = el.getBoundingClientRect();
          }
          if (!r || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
            // display:contents 或 micro-app/WebComponent 宿主自身矩形为 0 时，合并子元素与 shadowRoot 可见矩形。
            var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            var stack = [];
            if (el.shadowRoot && el.shadowRoot.children) {
              for (var si = 0; si < el.shadowRoot.children.length; si++) stack.push(el.shadowRoot.children[si]);
            }
            if (el.children) {
              for (var ci = 0; ci < el.children.length; ci++) stack.push(el.children[ci]);
            }
            var visited = 0;
            while (stack.length > 0 && visited < 120) {
              var child = stack.shift();
              visited++;
              if (!child || typeof child.getBoundingClientRect !== "function") continue;
              var cr = child.getBoundingClientRect();
              if (cr && cr.width > 0 && cr.height > 0) {
                if (cr.left < minX) minX = cr.left;
                if (cr.top < minY) minY = cr.top;
                if (cr.right > maxX) maxX = cr.right;
                if (cr.bottom > maxY) maxY = cr.bottom;
              } else {
                if (child.shadowRoot && child.shadowRoot.children) {
                  for (var s2 = 0; s2 < child.shadowRoot.children.length; s2++) stack.push(child.shadowRoot.children[s2]);
                }
                if (child.children) {
                  for (var c2 = 0; c2 < child.children.length; c2++) stack.push(child.children[c2]);
                }
              }
            }
            if (minX < maxX && minY < maxY) {
              r = { left: minX, top: minY, right: maxX, bottom: maxY, width: maxX - minX, height: maxY - minY };
            }
          }
          if (!r || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
            var tag = el.tagName ? el.tagName.toLowerCase() : "node";
            var disp = st ? st.display : "unknown";
            return {
              ok: false,
              reason: (msgs.zeroSize || "0x0 <{tag}> display={disp} viewport {vw}x{vh}")
                .replace("{tag}", tag)
                .replace("{disp}", disp)
                .replace("{vw}", String(vw))
                .replace("{vh}", String(vh)),
            };
          }
          var topWin = window;
          var topVw = topWin.innerWidth || vw;
          var topVh = topWin.innerHeight || vh;
          var left = r.left + ox;
          var top = r.top + oy;
          var right = left + r.width;
          var bottom = top + r.height;
          var inViewport = left >= 0 && top >= 0 && right <= topVw && bottom <= topVh;
          if (inViewport) {
            return {
              ok: true,
              beyondViewport: false,
              clip: { x: Math.floor(left), y: Math.floor(top), width: Math.ceil(r.width), height: Math.ceil(r.height) },
            };
          }
          return {
            ok: true,
            beyondViewport: true,
            clip: {
              x: Math.max(0, Math.floor(left + (topWin.scrollX || 0))),
              y: Math.max(0, Math.floor(top + (topWin.scrollY || 0))),
              width: Math.ceil(r.width),
              height: Math.ceil(r.height),
            },
          };
        } catch (err) {
          return { ok: false, reason: (msgs.measureErr || "") + String(err && err.message ? err.message : err) };
        }
      }`,
      returnByValue: true,
    })) as { result?: { value?: ElementClipProbe }; exceptionDetails?: { text?: string } };
    if (res.result?.value) return res.result.value;
    const exc = res.exceptionDetails?.text
      ? L(`（${res.exceptionDetails.text}）`, ` (${res.exceptionDetails.text})`)
      : "";
    return { ok: false, reason: L(`无法读取元素矩形${exc}`, `Failed to read element bounding box${exc}`) };
  } finally {
    await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
  }
}

export async function resolveSelectorElementClip(
  page: Page,
  selector: string,
  opts?: { scrollIntoView?: boolean },
): Promise<ElementClipProbe> {
  const shouldScroll = opts?.scrollIntoView !== false;
  const selMsgs = {
    notFound: L("未找到匹配选择器「{sel}」的元素", 'No element matched selector "{sel}"'),
    zeroVp: L("当前页面视口为 0（innerWidth={vw}, innerHeight={vh}）", "Page viewport is 0 (innerWidth={vw}, innerHeight={vh})"),
    hidden: L("元素不可见（{disp}）", "Element is not visible ({disp})"),
    zeroSize: L("选择器「{sel}」元素尺寸为 0×0", 'Element matched by "{sel}" has size 0x0'),
  };
  try {
    return (await invokePageFn<ElementClipProbe>(
      page,
      `({ sel, shouldScroll: scroll, msgs }) => {
        msgs = msgs || {};
        const findDeep = (root, query) => {
          try {
            const direct = root.querySelector(query);
            if (direct) return direct;
          } catch {
            return null;
          }
          const queue = Array.from(root.children || []);
          let visited = 0;
          while (queue.length > 0 && visited < 400) {
            const node = queue.shift();
            visited++;
            if (node && node.shadowRoot) {
              const hit = findDeep(node.shadowRoot, query);
              if (hit) return hit;
            }
            if (node && node.children) {
              for (let i = 0; i < node.children.length; i++) queue.push(node.children[i]);
            }
          }
          return null;
        };
        const el = findDeep(document, sel);
        if (!el) return { ok: false, reason: (msgs.notFound || "Not found: {sel}").replace("{sel}", sel) };
        const vw = window.innerWidth || 0;
        const vh = window.innerHeight || 0;
        if (vw <= 0 || vh <= 0) {
          return {
            ok: false,
            reason: (msgs.zeroVp || "innerWidth={vw}, innerHeight={vh}")
              .replace("{vw}", String(vw))
              .replace("{vh}", String(vh)),
          };
        }
        const st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
        if (st && (st.display === "none" || st.visibility === "hidden")) {
          return {
            ok: false,
            reason: (msgs.hidden || "{disp}").replace(
              "{disp}",
              st.display === "none" ? "display:none" : "visibility:hidden",
            ),
          };
        }
        if (scroll) {
          try {
            el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
          } catch {
            if (typeof el.scrollIntoView === "function") el.scrollIntoView();
          }
        }
        const r = el.getBoundingClientRect();
        if (!r || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
          return { ok: false, reason: (msgs.zeroSize || "0x0: {sel}").replace("{sel}", sel) };
        }
        const inViewport = r.left >= 0 && r.top >= 0 && r.right <= vw && r.bottom <= vh;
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
      { sel: selector, shouldScroll, msgs: selMsgs },
    )) as ElementClipProbe;
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function screenshotTooLargeResult(detail?: string, allowQualityHint = false): PageToolResult {
  return textResult(
    JSON.stringify({
      errorCode: "SCREENSHOT_TOO_LARGE",
      error: detail
        ? L(`截图超出预算上限（${detail}），已丢弃`, `Screenshot exceeded budget limit (${detail}) and was discarded`)
        : L("截图超出预算上限，已丢弃", "Screenshot exceeded budget limit and was discarded"),
      hint: allowQualityHint
        ? L(
            "可传入 filePath 保存到工作区/下载目录，或传入 clip/降低 quality/改用 jpeg。",
            "Pass filePath to save to workspace/downloads, or pass clip, lower quality, or switch to jpeg.",
          )
        : L(
            "可传入 clip 指定局部区域截图，以降低图片大小，或传 filePath 保存到工作区/下载目录。",
            "Pass clip to capture a smaller region, or pass filePath to save to workspace/downloads.",
          ),
    }),
    true,
  );
}

function isBlankRenderedFrame(
  decodeImage: TakeScreenshotHost["decodeImage"],
  buf: Buffer,
  bodyTextLength: number | undefined,
): boolean {
  if (!decodeImage || buf.byteLength <= 0 || (bodyTextLength ?? 0) <= 0) return false;
  try {
    return isUniformColorBitmap(decodeImage(buf));
  } catch {
    return false;
  }
}

async function captureOnceForTool(
  h: TakeScreenshotHost,
  ref: PageRef,
  page: Page,
  opts: {
    useLegacyJpegPath: boolean;
    captureOpts: ScreenshotCaptureOptions;
    clip?: { x: number; y: number; width: number; height: number; scale?: number };
    captureBeyondViewport?: boolean;
    fromSurface?: boolean;
  },
): Promise<CapturedImageResult | undefined> {
  const beforePageId = h.pageIdOf?.(page);
  const beforeRefPage = ref.page;
  let result: CapturedImageResult | undefined;
  if (opts.useLegacyJpegPath) {
    const legacyOpts: ScreenshotCaptureOptions | undefined =
      opts.clip || opts.captureBeyondViewport !== undefined || opts.fromSurface !== undefined
        ? {
            ...(opts.clip ? { clip: opts.clip } : {}),
            ...(opts.captureBeyondViewport !== undefined ? { captureBeyondViewport: opts.captureBeyondViewport } : {}),
            ...(opts.fromSurface !== undefined ? { fromSurface: opts.fromSurface } : {}),
          }
        : undefined;
    const b64 = await h.captureJpeg(ref, page, legacyOpts);
    if (b64 !== undefined) {
      result = {
        buffer: Buffer.from(b64, "base64"),
        base64: b64,
        format: "jpeg",
        mimeType: "image/jpeg",
      };
    }
  } else {
    result = await h.captureImage(ref, page, opts.captureOpts);
  }
  const afterPageId = h.pageIdOf?.(page);
  if (
    (beforePageId !== undefined && afterPageId !== beforePageId) ||
    (beforeRefPage === page && ref.page !== page)
  ) {
    throw new Error(
      L(
        `TARGET_MISMATCH: 截图期间活动页面已从 ${beforePageId ?? "unknown"} 切换为 ${afterPageId ?? "other"}`,
        `TARGET_MISMATCH: Active target switched during capture (${beforePageId ?? "unknown"} -> ${afterPageId ?? "other"})`,
      ),
    );
  }
  return result;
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
  const requestedScale =
    typeof args.scale === "number" && Number.isFinite(args.scale) && args.scale > 0 && args.scale <= 1
      ? args.scale
      : undefined;
  const waitAnimations = args.waitForAnimations === true;
  const stabilize = args.stabilize === true;
  const samplePoints = Array.isArray(args.samplePoints)
    ? (args.samplePoints as PixelSampleRequest[])
    : undefined;
  const beforePageId = h.pageIdOf?.(page);
  const beforeUrl = typeof page.url === "function" ? page.url() : "";
  const builtinTargetId = ref.builtinPageMeta?.get(page)?.targetId;

  if (typeof args.uid === "number") {
    const cdp = await h.cdpSession(ref, page);
    const probe = await resolveUidElementClip(cdp, ref, args.uid);
    if (!probe.ok || !probe.clip) {
      return textResult(
        JSON.stringify({
          errorCode: "INVALID_CLIP",
          ...(beforePageId ? { pageId: beforePageId } : {}),
          error: L(
            `元素截图失败（uid=${args.uid}）：${probe.reason ?? "元素不可见或已卸载"}`,
            `Element screenshot failed (uid=${args.uid}): ${probe.reason ?? "element not visible or detached"}`,
          ),
        }),
        true,
      );
    }
    clip = probe.clip;
    if (probe.beyondViewport && captureBeyondViewport === undefined) {
      captureBeyondViewport = true;
    }
  }

  let appliedScaleInCapture = false;
  if (requestedScale !== undefined && requestedScale < 1 && clip && clip.scale === undefined) {
    clip = { ...clip, scale: requestedScale };
    appliedScaleInCapture = true;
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
  const onceOpts = { useLegacyJpegPath, captureOpts, clip, captureBeyondViewport, fromSurface };
  let attemptStartedAt = Date.now();
  const buildCaptureFailureResult = async (
    err: unknown,
    startedAt: number,
  ): Promise<PageToolResult> => {
    let { code, message } = classifyScreenshotError(err);
    const diagnostics = freshCaptureDiag(h.captureDiagnostics?.(ref, page), startedAt);
    const envProbe = await probePageEnvironment(page, {
      pageId: beforePageId,
      tabVisible: diagnostics?.tabVisible,
    });
    if (code === "SCREENSHOT_FAILED" && envProbe?.zeroViewport) {
      code = "ZERO_VIEWPORT";
    }
    return markSkipErrorEnvProbe(
      textResult(
        JSON.stringify(
          buildScreenshotErrorPayload({
            code,
            message,
            pageId: beforePageId,
            targetId: builtinTargetId,
            url: beforeUrl,
            screenshotMode: classifyScreenshotMode(args, diagnostics),
            fromSurface,
            env: envProbe,
            diag: diagnostics,
          }),
        ),
        true,
      ),
    );
  };

  let animWaitResult: FiniteAnimationWaitResult | undefined;
  if (waitAnimations) {
    animWaitResult = await waitForFiniteAnimations(page).catch(() => undefined);
  }
  let stabilizedApplied = false;
  let diag: BuiltinCaptureDiagnostics | undefined;
  let screenshotMode!: ReturnType<typeof classifyScreenshotMode>;
  let env: Awaited<ReturnType<typeof probePageEnvironment>>;
  let md5 = "";
  let capturedUrl = "";
  let isBlankFrame = false;
  let isStale = false;
  const shouldCheckBlank = !clip && typeof args.uid !== "number";
  const targetKey = builtinTargetId ?? beforePageId ?? "page";

  try {
    if (stabilize) {
      stabilizedApplied = await applyStabilizeStyle(page);
    }
    try {
      captured = await captureOnceForTool(h, ref, page, onceOpts);
    } catch (err) {
      return buildCaptureFailureResult(err, attemptStartedAt);
    }
    if (!captured) return screenshotTooLargeResult();

    diag = freshCaptureDiag(h.captureDiagnostics?.(ref, page), attemptStartedAt);
    screenshotMode = classifyScreenshotMode(args, diag);
    env = await probePageEnvironment(page, { pageId: beforePageId, tabVisible: diag?.tabVisible });
    md5 = computeBufferMd5(captured.buffer);
    capturedUrl = captured.pageUrl ?? (typeof page.url === "function" ? page.url() : beforeUrl);
    isBlankFrame = shouldCheckBlank && isBlankRenderedFrame(h.decodeImage, captured.buffer, env?.bodyTextLength);
    isStale = detectStaleScreenshot(ref.lastScreenshotProvenanceRecord, {
      targetKey,
      md5,
      domSignature: env?.domSignature,
      screenshotMode,
      format: captured.format,
    });

    if (isBlankFrame || isStale) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      attemptStartedAt = Date.now();
      let retried: CapturedImageResult | undefined;
      try {
        retried = await captureOnceForTool(h, ref, page, onceOpts);
      } catch (retryErr) {
        const classified = classifyScreenshotError(retryErr);
        if (
          classified.code === "SCREENSHOT_DOCUMENT_CHANGED" ||
          classified.code === "TARGET_MISMATCH" ||
          classified.code === "HOST_LOCKED"
        ) {
          return buildCaptureFailureResult(retryErr, attemptStartedAt);
        }
      }
      if (retried) {
        captured = retried;
        diag = freshCaptureDiag(h.captureDiagnostics?.(ref, page), attemptStartedAt);
        screenshotMode = classifyScreenshotMode(args, diag);
        env = await probePageEnvironment(page, { pageId: beforePageId, tabVisible: diag?.tabVisible });
        md5 = computeBufferMd5(captured.buffer);
        capturedUrl = captured.pageUrl ?? (typeof page.url === "function" ? page.url() : beforeUrl);
        isBlankFrame = shouldCheckBlank && isBlankRenderedFrame(h.decodeImage, captured.buffer, env?.bodyTextLength);
        isStale = detectStaleScreenshot(ref.lastScreenshotProvenanceRecord, {
          targetKey,
          md5,
          domSignature: env?.domSignature,
          screenshotMode,
          format: captured.format,
        });
      }
    }
  } finally {
    if (stabilizedApplied) {
      await removeStabilizeStyle(page);
    }
  }

  let nativeWidth: number | undefined;
  let nativeHeight: number | undefined;
  let pixelSamples: PixelSamplePointResult[] | undefined;
  if (h.decodeImage && captured.buffer.byteLength > 0) {
    try {
      const decodedNative = h.decodeImage(captured.buffer);
      if (decodedNative.width > 0 && decodedNative.height > 0) {
        nativeWidth = decodedNative.width;
        nativeHeight = decodedNative.height;
      }
      if (samplePoints?.length) {
        pixelSamples = sampleBgraBitmap(decodedNative, samplePoints);
      }
    } catch (err) {
      if (samplePoints?.length) {
        return textResult(
          JSON.stringify(
            buildScreenshotErrorPayload({
              code: "IMAGE_DECODE_FAILED" as never,
              message: err instanceof Error ? err.message : String(err),
              pageId: beforePageId,
              targetId: builtinTargetId,
              url: capturedUrl,
              screenshotMode,
              fromSurface,
              env,
              diag,
            }),
          ),
          true,
        );
      }
    }
  } else if (samplePoints?.length) {
    return textResult(
      JSON.stringify({
        errorCode: "IMAGE_DECODE_FAILED",
        ...(beforePageId ? { pageId: beforePageId } : {}),
        error: L("当前环境缺少图像解码器，无法执行 samplePoints 采样", "Image decoder unavailable; cannot evaluate samplePoints"),
      }),
      true,
    );
  }

  const captureMd5 = md5;
  const captureFormat = captured.format;
  const fallbackW = nativeWidth ?? ref.shotClipMap?.shotW ?? ref.shotScale?.shotW;
  const fallbackH = nativeHeight ?? ref.shotClipMap?.shotH ?? ref.shotScale?.shotH;
  let finalWidth = fallbackW;
  let finalHeight = fallbackH;
  let inlineResized = false;

  if (fallbackW && fallbackH && h.resizeImage) {
    let targetW = fallbackW;
    let targetH = fallbackH;
    if (requestedScale !== undefined && requestedScale < 1 && !appliedScaleInCapture) {
      targetW = Math.max(1, Math.round(targetW * requestedScale));
      targetH = Math.max(1, Math.round(targetH * requestedScale));
    }
    if (!approvedSavePath) {
      const capped = computeInlinePreviewSize(targetW, targetH, INLINE_PREVIEW_MAX_DIM);
      if (capped.resized) {
        targetW = capped.width;
        targetH = capped.height;
      }
    }
    if (targetW !== fallbackW || targetH !== fallbackH) {
      try {
        const outFormat: "png" | "jpeg" = captured.format === "png" ? "png" : "jpeg";
        const resized = h.resizeImage(captured.buffer, {
          width: targetW,
          height: targetH,
          format: outFormat,
          quality,
        });
        if (resized.buffer.byteLength > 0 && resized.width > 0 && resized.height > 0) {
          captured = {
            ...captured,
            buffer: resized.buffer,
            base64: resized.buffer.toString("base64"),
            format: outFormat,
            mimeType: outFormat === "png" ? "image/png" : "image/jpeg",
          };
          md5 = computeBufferMd5(resized.buffer);
          nativeWidth = resized.origWidth || fallbackW;
          nativeHeight = resized.origHeight || fallbackH;
          finalWidth = resized.width;
          finalHeight = resized.height;
          inlineResized = true;
          if (ref.shotScale) {
            ref.shotScale = { ...ref.shotScale, shotW: finalWidth, shotH: finalHeight };
          }
          if (ref.shotClipMap) {
            ref.shotClipMap = { ...ref.shotClipMap, shotW: finalWidth, shotH: finalHeight };
          }
        }
      } catch {
        /* 缩放异常不破坏原截图返回 */
      }
    }
  }

  const capturedAt = captured.capturedAt ?? Date.now();
  const surface = captured.surface ?? ref.lastScreenshotSurface ?? "unknown";
  const provenance =
    diag?.fallbackMethod === "screencast"
      ? "cdp-screencast"
      : (captured.provenance ?? ref.lastScreenshotProvenance);
  const blankDocument = isDegradedScreenshotUrl(capturedUrl);
  const buildEvidence = (actualMd5: string): string => {
    const evidenceParts = [
      `surface=${surface}`,
      ...(provenance ? [`provenance=${provenance}`] : []),
      ...(beforePageId ? [`pageId=${beforePageId}`] : []),
      ...(builtinTargetId ? [`targetId=${builtinTargetId}`] : []),
      `screenshotMode=${screenshotMode}`,
      `md5=${actualMd5}`,
      ...(diag?.fallbackFormatUsed
        ? [`fallbackFrom=${diag.fallbackFormatFrom ?? "png"}`, `fallbackFormat=${diag.fallbackFormatUsed}`]
        : []),
      ...(diag?.fallbackToViewportClip
        ? ["fallbackToViewportClip=true", "fullPageCompositeFailed=true"]
        : []),
      ...(diag?.fallbackMethod ? [`fallbackMethod=${diag.fallbackMethod}`] : []),
      ...(diag?.hostLocked ? ["hostLocked=true"] : []),
      ...(isBlankFrame ? ["blankFrame=true"] : []),
      ...(blankDocument ? ["blankDocument=true"] : []),
      ...(isStale ? ["stale=true"] : []),
      ...(finalWidth && finalHeight ? [`dimensions=${finalWidth}x${finalHeight}`] : []),
      ...(inlineResized && nativeWidth && nativeHeight
        ? [`nativeDimensions=${nativeWidth}x${nativeHeight}`, `inlineScale=${(finalWidth! / nativeWidth).toFixed(4)}`]
        : []),
      `url=${sanitizeTargetUrl(capturedUrl)}`,
      `capturedAt=${capturedAt}`,
      "envProbeTiming=after",
      ...(env ? [pageEnvironmentNote(env)] : []),
    ];
    return evidenceParts.join(" ");
  };
  const extraMetadataLines = [
    ...(finalWidth && finalHeight
      ? [
          inlineResized && nativeWidth && nativeHeight
            ? `[dimensions] ${finalWidth}x${finalHeight} (native ${nativeWidth}x${nativeHeight})`
            : `[dimensions] ${finalWidth}x${finalHeight}`,
        ]
      : []),
    ...(animWaitResult
      ? [
          `[animations] waitedMs=${animWaitResult.waitedMs} settled=${animWaitResult.settled} remainingFinite=${animWaitResult.remainingFinite} skippedInfinite=${animWaitResult.skippedInfinite}`,
        ]
      : []),
    ...(pixelSamples ? [`[pixelSamples] ${JSON.stringify(pixelSamples)}`] : []),
  ];
  const extraBlock = extraMetadataLines.length > 0 ? `\n${extraMetadataLines.join("\n")}` : "";
  const fallbackWarnPrefix = diag?.fallbackToViewportClip
    ? L(
        "[警告：整页合成失败，已返回视口内截图] ",
        "[Warning: full-page compositing failed; returned viewport clip instead] ",
      )
    : "";
  const downgradedToViewport = Boolean(
    (fullPage || clip || captureBeyondViewport) &&
      (diag?.fallbackToViewportClip || (fullPage && diag?.fallbackMethod === "screencast")),
  );

  const clipCoordHint = ref.shotClipMap
    ? L(
        `click_at/hover 默认按本裁剪图坐标自动换算回页面视口坐标；若使用页面 CSS 坐标请传 space:"css"`,
        `click_at/hover default to coordinates in this clipped image (auto-mapped to viewport CSS); pass space:"css" for page CSS coordinates`,
      )
    : downgradedToViewport && ref.shotScale
      ? L(
          `click_at/hover 的 x/y 默认按本降级视口截图坐标（自动换算为 CSS 坐标）；若使用 CSS 坐标请传 space:"css"`,
          `click_at/hover x/y default to coordinates in this viewport fallback image (auto-scaled to CSS); pass space:"css" for CSS viewport coordinates`,
        )
      : L(
          `已清除默认截图点击坐标系，点击请用 uid、click_at({ selector, offsetX, offsetY }) 或 space:"css"`,
          `Default screenshot click coordinate space cleared; use uid, click_at({ selector, offsetX, offsetY }), or space:"css"`,
        );

  if (approvedSavePath) {
    let writeBuf = captured.buffer;
    let writeFormat = captured.format;
    let writeBase64 = captured.base64;
    const ext = extname(approvedSavePath).toLowerCase();
    const expectedExtFormat: ScreenshotFormat | undefined =
      ext === ".png" ? "png" : ext === ".jpg" || ext === ".jpeg" ? "jpeg" : ext === ".webp" ? "webp" : undefined;
    if (expectedExtFormat && expectedExtFormat !== writeFormat) {
      let converted = false;
      if (expectedExtFormat === "png" && h.decodeImage && h.encodePng) {
        try {
          const decoded = h.decodeImage(writeBuf);
          const rawPixels = decoded.bitmap ?? decoded.data;
          if (decoded.width > 0 && decoded.height > 0 && rawPixels) {
            const bitmapBuf = Buffer.isBuffer(rawPixels)
              ? rawPixels
              : Buffer.from(rawPixels.buffer, rawPixels.byteOffset, rawPixels.byteLength);
            const pngBuf = h.encodePng({ width: decoded.width, height: decoded.height, bitmap: bitmapBuf });
            if (pngBuf.byteLength > 0) {
              writeBuf = pngBuf;
              writeFormat = "png";
              writeBase64 = pngBuf.toString("base64");
              converted = true;
            }
          }
        } catch {
          converted = false;
        }
      }
      if (!converted) {
        return markSkipErrorEnvProbe(
          textResult(
            JSON.stringify(
              buildScreenshotErrorPayload({
                code: "SCREENSHOT_FAILED",
                message: L(
                  `保存路径扩展名 (${ext}) 与实际截图编码格式 (${writeFormat}) 不匹配且无法无损转换，已拒绝写入错位文件`,
                  `Save path extension (${ext}) does not match actual screenshot format (${writeFormat}) and conversion failed; refused to write mismatched file`,
                ),
                pageId: beforePageId,
                targetId: builtinTargetId,
                url: capturedUrl,
                screenshotMode,
                env,
                diag,
              }),
            ),
            true,
          ),
        );
      }
    }
    const finalMd5 = writeFormat !== captured.format ? computeBufferMd5(writeBuf) : md5;
    writeAtomicBinary(approvedSavePath, writeBuf);
    ref.lastScreenshotProvenanceRecord = {
      targetKey,
      // 保留原始采集帧的 md5 与 format，避免缩放或转存 .png/.webp 后下次采得原始帧无法命中 stale 判定
      md5: captureMd5,
      domSignature: env?.domSignature,
      screenshotMode,
      format: captureFormat,
      url: capturedUrl,
      capturedAt,
    };
    if (
      h.isCurrent(ref, page) &&
      writeFormat === "jpeg" &&
      !clip &&
      !fullPage &&
      !captureBeyondViewport
    ) {
      ref.screenshot = `data:image/jpeg;base64,${writeBase64}`;
      ref.screenshotUrl = page.url();
      ref.screenshotAt = Date.now();
    }
    const sc = ref.shotScale;
    const regionZh = downgradedToViewport
      ? "视口降级"
      : typeof args.uid === "number"
        ? `元素 uid=${args.uid}`
        : fullPage
          ? "整页"
          : "区域";
    const regionEn = downgradedToViewport
      ? "viewport fallback"
      : typeof args.uid === "number"
        ? `element uid=${args.uid}`
        : fullPage
          ? "full-page"
          : "region";
    const note =
      typeof args.uid === "number" || fullPage || clip || captureBeyondViewport
        ? L(
            `[screenshot] 已保存${regionZh}截图 [${writeFormat}, ${writeBuf.byteLength} bytes] 至 ${approvedSavePath}（${clipCoordHint}）。`,
            `[screenshot] Saved ${regionEn} screenshot [${writeFormat}, ${writeBuf.byteLength} bytes] to ${approvedSavePath} (${clipCoordHint}).`,
          )
        : sc
          ? L(
              `[screenshot] 已保存截图 [${writeFormat}, ${writeBuf.byteLength} bytes] 至 ${approvedSavePath}（像素 ${sc.shotW}x${sc.shotH}，CSS 视口 ${sc.cssW}x${sc.cssH}）。`,
              `[screenshot] Saved screenshot [${writeFormat}, ${writeBuf.byteLength} bytes] to ${approvedSavePath} (${sc.shotW}x${sc.shotH} px, CSS viewport ${sc.cssW}x${sc.cssH}).`,
            )
          : L(
              `[screenshot] 已保存截图 [${writeFormat}, ${writeBuf.byteLength} bytes] 至 ${approvedSavePath}`,
              `[screenshot] Saved screenshot [${writeFormat}, ${writeBuf.byteLength} bytes] to ${approvedSavePath}`,
            );
    return textResult(`${fallbackWarnPrefix}${note}\n${buildEvidence(finalMd5)}${extraBlock}`);
  }

  if (captured.base64.length > h.maxInlineChars) {
    return screenshotTooLargeResult(`${captured.base64.length} chars > ${h.maxInlineChars}`, true);
  }

  ref.lastScreenshotProvenanceRecord = {
    targetKey,
    md5: captureMd5,
    domSignature: env?.domSignature,
    screenshotMode,
    format: captureFormat,
    url: capturedUrl,
    capturedAt,
  };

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
  const capZh = downgradedToViewport
    ? "当前视口降级画面"
    : typeof args.uid === "number"
      ? `元素 uid=${args.uid}`
      : fullPage
        ? "整页"
        : clip
          ? `裁剪区域 (${clip.x},${clip.y} ${clip.width}x${clip.height})`
          : "超视口页面";
  const capEn = downgradedToViewport
    ? "viewport fallback"
    : typeof args.uid === "number"
      ? `element uid=${args.uid}`
      : fullPage
        ? "full page"
        : clip
          ? `clipped region (${clip.x},${clip.y} ${clip.width}x${clip.height})`
          : "beyond-viewport page";
  const note =
    typeof args.uid === "number" || fullPage || clip || captureBeyondViewport
      ? L(
          `[screenshot] 已捕获${capZh}（${captured.format}；${clipCoordHint}）。`,
          `[screenshot] Captured ${capEn} (${captured.format}; ${clipCoordHint}).`,
        )
      : sc
        ? L(
            `[screenshot] 截图像素 ${sc.shotW}x${sc.shotH}，页面 CSS 视口 ${sc.cssW}x${sc.cssH}（${captured.format}）。click_at/hover 的 x/y 默认按本图坐标（自动换算为 CSS 坐标）；若使用 CSS 视口坐标请传 space:"css"。`,
            `[screenshot] Image ${sc.shotW}x${sc.shotH} px, CSS viewport ${sc.cssW}x${sc.cssH} (${captured.format}). click_at/hover x/y default to screenshot coordinates (auto-scaled to CSS); pass space:"css" for CSS viewport coordinates.`,
          )
        : L(
            `[screenshot] 已捕获当前页面视口（${captured.format}）`,
            `[screenshot] Captured current page viewport (${captured.format})`,
          );

  return {
    content: [
      { type: "image", data: captured.base64, mimeType: captured.mimeType },
      { type: "text", text: `${fallbackWarnPrefix}${note}\n${buildEvidence(md5)}${extraBlock}` },
    ],
  };
}
