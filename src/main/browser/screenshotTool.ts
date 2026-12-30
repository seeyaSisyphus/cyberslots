/**
 * screenshotTool —— `take_screenshot` 参数校验、路径准入（filePath 落盘）与 uid 元素裁剪实现。
 */

import { lstatSync } from "node:fs";

import type { CDPSession, Page } from "playwright-core";

import type { SaveTargetLike } from "../infra/approvalGate";
import { withTimeout } from "../util/async";
import { freshCaptureDiag, type BuiltinCaptureDiagnostics } from "../util/captureSurfacePolicy";
import { sanitizeTargetTitle, sanitizeTargetUrl } from "./actionTargetEcho";
import {
  checkSaveGuardRules,
  checkSaveTargetStats,
  prepareSavePathCandidate,
  resolveAdmitTargetWithinRoots,
  saveDeniedText,
  type SaveDenyReason,
  type SavePathDeps,
  type SaveVerdict,
} from "./artifactBroker";
export { saveDeniedText, type SaveDenyReason, type SavePathDeps, type SaveVerdict };
import { resolveUidObjectId, SnapshotTargetStaleError } from "./browserDomTools";
import { settleDomQuiet } from "./domQuiet";
import { markSkipErrorEnvProbe, pageEnvironmentNote, probePageEnvironment } from "./pageEnvironment";
import { invokePageFn } from "./pageEval";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { createPayloadSpiller, type BinaryPayloadWriter } from "./payloadSpill";
import {
  applyDismissOverlays,
  checkDismissOverlaysAllowed,
  restoreDismissedOverlays,
  type OverlayDismissHandle,
} from "./screenshotOverlayDismiss";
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
  detectImageFormatFromBuffer,
  mimeTypeForFormat,
  type CapturedImageResult,
  type ScreenshotCaptureOptions,
} from "./screenshot";
import {
  assessStaleScreenshot,
  buildScreenshotErrorPayload,
  classifyScreenshotMode,
  computeBufferMd5,
  isDegradedDocument,
  isUniformColorBitmap,
  markScreenshotCheckRetried,
  screenshotEvidenceScale,
  screenshotTooLargeResult,
  type ScreenshotArtifactFacts,
  type ScreenshotFrameCheck,
} from "./screenshotProvenance";
import {
  inferFormatFromFilePath,
  resolveScreenshotFormat,
  summarizeTakeScreenshotArgs,
  validateClipArg,
  validateTakeScreenshotArgs,
} from "./screenshotArgs";
export {
  inferFormatFromFilePath,
  resolveScreenshotFormat,
  summarizeTakeScreenshotArgs,
  validateClipArg,
  validateTakeScreenshotArgs,
};
import { saveScreenshotToFile } from "./screenshotSave";
import { textResult, type PageToolResult } from "./toolResult";
import { L } from "../i18n";

/** 同步路径准入薄壳（规则逻辑全部复用 `artifactBroker.ts` 唯一真源；保留同步出口兼容直调单测与同步读路径）。 */
export function admitSavePath(rawPath: string, deps: SavePathDeps): SaveVerdict {
  const prep = prepareSavePathCandidate(rawPath, deps);
  if (!prep.ok) return prep;
  const { candidate, roots } = prep;

  try {
    const lst = lstatSync(candidate);
    const typeErr = checkSaveTargetStats(lst, deps);
    if (typeErr) return { ok: false, reason: typeErr };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { ok: false, reason: "invalid" };
    }
  }

  const resolved = resolveAdmitTargetWithinRoots(candidate, roots);
  if (!resolved.ok) return resolved;
  const { realTarget } = resolved;

  try {
    const realLst = lstatSync(realTarget);
    const typeErr = checkSaveTargetStats(realLst, deps);
    if (typeErr) return { ok: false, reason: typeErr };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { ok: false, reason: "invalid" };
    }
  }

  const guardErr = checkSaveGuardRules(realTarget, deps);
  if (guardErr) return { ok: false, reason: guardErr };

  return { ok: true, realPath: realTarget };
}

export interface TakeScreenshotHost {
  cdpSession: (ref: PageRuntimeSession, page: Page) => Promise<CDPSession>;
  captureJpeg: (
    ref: PageRuntimeSession,
    page: Page,
    opts?: ScreenshotCaptureOptions,
  ) => Promise<string | undefined>;
  captureImage: (
    ref: PageRuntimeSession,
    page: Page,
    opts?: ScreenshotCaptureOptions,
  ) => Promise<CapturedImageResult>;
  isCurrent: (ref: PageRuntimeSession, page: Page) => boolean;
  maxInlineChars: number;
  captureDiagnostics?: (ref: PageRuntimeSession, page: Page) => BuiltinCaptureDiagnostics | undefined;
  decodeImage?: (buf: Buffer) => { width: number; height: number; data?: Uint8Array; bitmap?: Uint8Array };
  encodePng?: (image: { width: number; height: number; bitmap: Buffer }) => Buffer;
  resizeImage?: (
    buf: Buffer,
    opts: { width: number; height: number; format: "png" | "jpeg"; quality?: number },
  ) => { buffer: Buffer; width: number; height: number; origWidth: number; origHeight: number };
  pageIdOf?: (page: Page) => string | undefined;
  /** 测试/宿主可注入二进制 writer；缺省走既有安全 payload 目录。 */
  writeBinaryPayload?: BinaryPayloadWriter;
  /** 非侵入合成器刷新（内置宿主接 webContents.invalidate）；不可用时仍保留既有捕获内 nudge。 */
  refreshCompositor?: (ref: PageRuntimeSession, page: Page) => void | Promise<void>;
  /** 当前调用是否经过用户显式审批（供 `dismissOverlays` 在非隔离用户页签放行）。 */
  explicitlyApproved?: boolean;
}

export interface ElementClipProbe {
  ok: boolean;
  reason?: string;
  clip?: { x: number; y: number; width: number; height: number };
  beyondViewport?: boolean;
}

export async function resolveUidElementClip(
  cdp: CDPSession,
  ref: PageRuntimeSession,
  uid: number,
  opts?: { scrollIntoView?: boolean },
): Promise<ElementClipProbe> {
  const shouldScroll = opts?.scrollIntoView !== false;
  let objectId: string;
  try {
    objectId = await resolveUidObjectId(ref, cdp, uid);
  } catch (err) {
    if (err instanceof SnapshotTargetStaleError) return { ok: false, reason: err.message };
    throw err;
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

interface ScreenshotContentProbe {
  bodyTextLength: number;
  contentNodeCount: number;
}

/** bodyText=0 不代表无内容：canvas/图片/SVG/媒体等 DOM 节点同样是实际页面内容。 */
async function probeScreenshotContent(page: Page): Promise<ScreenshotContentProbe | undefined> {
  try {
    const raw = (await withTimeout(
      invokePageFn(
        page,
        `() => ({
          bodyTextLength: (document.body?.innerText || "").trim().length,
          contentNodeCount: document.querySelectorAll(
            "canvas,img,picture,svg,video,audio,iframe,object,embed,input,textarea,select,button,meter,progress,details,dialog,table,[role='img'],[contenteditable='true']"
          ).length
        })`,
      ),
      350,
      "screenshot content probe timed out",
    )) as Partial<ScreenshotContentProbe> | undefined;
    if (
      !raw ||
      typeof raw.bodyTextLength !== "number" ||
      !Number.isFinite(raw.bodyTextLength) ||
      typeof raw.contentNodeCount !== "number" ||
      !Number.isFinite(raw.contentNodeCount)
    ) {
      return undefined;
    }
    return {
      bodyTextLength: Math.max(0, raw.bodyTextLength),
      contentNodeCount: Math.max(0, raw.contentNodeCount),
    };
  } catch {
    return undefined;
  }
}

async function assessBlankFrame(
  h: TakeScreenshotHost,
  page: Page,
  env: Awaited<ReturnType<typeof probePageEnvironment>>,
  buf: Buffer,
  shouldCheck: boolean,
): Promise<ScreenshotFrameCheck> {
  if (!shouldCheck) return { status: "skipped", reason: "region-scoped-blank-criterion-unavailable" };
  if (!h.decodeImage || buf.byteLength <= 0) return { status: "skipped", reason: "image-decoder-unavailable" };
  let bodyTextLength = env?.bodyTextLength ?? 0;
  let contentNodeCount = 0;
  if (bodyTextLength <= 0) {
    const content = await probeScreenshotContent(page);
    if (!content) return { status: "skipped", reason: "dom-content-probe-unavailable" };
    bodyTextLength = Math.max(bodyTextLength, content.bodyTextLength);
    contentNodeCount = content.contentNodeCount;
  }
  if (bodyTextLength <= 0 && contentNodeCount <= 0) {
    return { status: "not-applicable", reason: "no-renderable-dom-content" };
  }
  try {
    return isUniformColorBitmap(h.decodeImage(buf))
      ? { status: "failed", reason: "uniform-color-with-renderable-dom-content" }
      : { status: "passed" };
  } catch {
    return { status: "skipped", reason: "image-decode-failed" };
  }
}

async function captureOnceForTool(
  h: TakeScreenshotHost,
  ref: PageRuntimeSession,
  page: Page,
  opts: {
    useLegacyJpegPath: boolean;
    captureOpts: ScreenshotCaptureOptions;
    clip?: { x: number; y: number; width: number; height: number; scale?: number };
    captureBeyondViewport?: boolean;
    fromSurface?: boolean;
    /** legacy JPEG 已因超预算丢 buffer 时，为安全 spill 重采一次原生字节。 */
    recoverDroppedLegacy?: boolean;
  },
): Promise<CapturedImageResult | undefined> {
  const beforePageId = h.pageIdOf?.(page);
  const beforeRefPage = ref.bucket.activePage();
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
      const buffer = Buffer.from(b64, "base64");
      const actualFormat = detectImageFormatFromBuffer(buffer, "jpeg");
      result = {
        buffer,
        base64: b64,
        format: actualFormat,
        mimeType: mimeTypeForFormat(actualFormat),
      };
    } else if (opts.recoverDroppedLegacy) {
      result = await h.captureImage(ref, page, opts.captureOpts);
    }
  } else {
    result = await h.captureImage(ref, page, opts.captureOpts);
  }
  const afterPageId = h.pageIdOf?.(page);
  if (
    (beforePageId !== undefined && afterPageId !== beforePageId) ||
    (beforeRefPage === page && ref.bucket.activePage() !== page)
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
  ref: PageRuntimeSession,
  page: Page,
  args: Record<string, unknown>,
  approvedSavePath?: string,
  /** 由 browserToolRunner 显式接线；缺失时超预算只能明确失败，绝不写入 anon 跨会话目录。 */
  sessionId?: string,
  saveTarget?: SaveTargetLike,
  saveAdmitDeps?: SavePathDeps,
  saveIsolatedRoot?: string,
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
  const scaleMode =
    args.scaleMode === "device" ? "device" : args.scaleMode === "css" ? "css" : undefined;
  const selector =
    typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
  const dismissOverlays = args.dismissOverlays === true;
  const waitAnimations = args.waitForAnimations === true;
  const stabilize = args.stabilize === true;
  const samplePoints = Array.isArray(args.samplePoints)
    ? (args.samplePoints as PixelSampleRequest[])
    : undefined;
  const beforePageId = h.pageIdOf?.(page);
  const beforeUrl = typeof page.url === "function" ? page.url() : "";
  const builtinTargetId = ref.bucket.builtinPageMeta?.get(page)?.targetId;

  if (dismissOverlays) {
    const dismissDeny = checkDismissOverlaysAllowed(ref, page, {
      explicitlyApproved: h.explicitlyApproved,
    });
    if (dismissDeny) {
      return textResult(
        JSON.stringify({
          errorCode: "FORBIDDEN_USER_TAB_DISMISS_OVERLAYS",
          ...(beforePageId ? { pageId: beforePageId } : {}),
          error: dismissDeny,
        }),
        true,
      );
    }
  }

  let animWaitResult: FiniteAnimationWaitResult | undefined;
  let stabilizedApplied = false;
  let overlayHandle: OverlayDismissHandle | undefined;
  let overlaysRestoreFailed = false;
  let captured: CapturedImageResult | undefined;
  let diag: BuiltinCaptureDiagnostics | undefined;
  let screenshotMode!: ReturnType<typeof classifyScreenshotMode>;
  let env: Awaited<ReturnType<typeof probePageEnvironment>>;
  let md5 = "";
  let capturedUrl = "";
  let isBlankFrame = false;
  let isStale = false;
  let blankFrameCheck: ScreenshotFrameCheck = { status: "skipped", reason: "not-evaluated" };
  let staleFrameCheck: ScreenshotFrameCheck = { status: "skipped", reason: "not-evaluated" };
  let retryAttempted = false;
  let appliedScaleInCapture = false;
  const targetKey = builtinTargetId ?? beforePageId ?? "page";

  try {
    if (dismissOverlays) {
      overlayHandle = await applyDismissOverlays(page);
    }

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
    } else if (selector) {
      const probe = await resolveSelectorElementClip(page, selector);
      if (!probe.ok || !probe.clip) {
        return textResult(
          JSON.stringify({
            errorCode: "INVALID_CLIP",
            ...(beforePageId ? { pageId: beforePageId } : {}),
            error: L(
              `元素截图失败（selector=${selector}）：${probe.reason ?? "元素不可见或已卸载"}`,
              `Element screenshot failed (selector=${selector}): ${probe.reason ?? "element not visible or detached"}`,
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

    if (requestedScale !== undefined && requestedScale < 1 && clip && clip.scale === undefined) {
      clip = { ...clip, scale: requestedScale };
      appliedScaleInCapture = true;
    }

    const captureOpts: ScreenshotCaptureOptions = {
      format,
      ...(quality !== undefined ? { quality } : {}),
      ...(fullPage ? { fullPage: true } : {}),
      ...(clip ? { clip } : {}),
      ...(captureBeyondViewport !== undefined ? { captureBeyondViewport } : {}),
      ...(fromSurface !== undefined ? { fromSurface } : {}),
      ...(scaleMode ? { scaleMode } : {}),
    };
    const useLegacyJpegPath =
      format === "jpeg" &&
      !approvedSavePath &&
      !fullPage &&
      quality === undefined &&
      scaleMode !== "device" &&
      !selector;
    const onceOpts = {
      useLegacyJpegPath,
      captureOpts,
      clip,
      captureBeyondViewport,
      fromSurface,
      recoverDroppedLegacy: Boolean(sessionId),
    };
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

    if (waitAnimations) {
      animWaitResult = await waitForFiniteAnimations(page).catch(() => undefined);
    }
    const shouldCheckBlank = !clip && typeof args.uid !== "number" && !selector;

    if (stabilize) {
      stabilizedApplied = await applyStabilizeStyle(page);
      await settleDomQuiet(page, 400);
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
    blankFrameCheck = await assessBlankFrame(h, page, env, captured.buffer, shouldCheckBlank);
    isBlankFrame = blankFrameCheck.status === "failed";
    staleFrameCheck = assessStaleScreenshot(ref.lastScreenshotProvenanceRecord, {
      targetKey,
      md5,
      domSignature: env?.domSignature,
      domSignatureComplete: env?.domSignatureComplete,
      domSignatureTruncated: env?.domSignatureTruncated,
      screenshotMode,
      format: captured.format,
    });
    isStale = staleFrameCheck.status === "failed";

    if (isBlankFrame || isStale) {
      retryAttempted = true;
      try {
        await h.refreshCompositor?.(ref, page);
      } catch {
        /* 刷新失败不伪装成功；后续重拍与最终 fail-closed 判据仍会执行 */
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      attemptStartedAt = Date.now();
      let retried: CapturedImageResult | undefined;
      try {
        retried = await captureOnceForTool(h, ref, page, onceOpts);
      } catch (retryErr) {
        // INVALID_CLIP / NO_SURFACE / CAPTURE_TIMEOUT 等结构错不得被 BLANK/STALE 覆盖。
        return buildCaptureFailureResult(retryErr, attemptStartedAt);
      }
      if (retried) {
        captured = retried;
        diag = freshCaptureDiag(h.captureDiagnostics?.(ref, page), attemptStartedAt);
        screenshotMode = classifyScreenshotMode(args, diag);
        env = await probePageEnvironment(page, { pageId: beforePageId, tabVisible: diag?.tabVisible });
        md5 = computeBufferMd5(captured.buffer);
        capturedUrl = captured.pageUrl ?? (typeof page.url === "function" ? page.url() : beforeUrl);
        blankFrameCheck = await assessBlankFrame(h, page, env, captured.buffer, shouldCheckBlank);
        isBlankFrame = blankFrameCheck.status === "failed";
        staleFrameCheck = assessStaleScreenshot(ref.lastScreenshotProvenanceRecord, {
          targetKey,
          md5,
          domSignature: env?.domSignature,
          domSignatureComplete: env?.domSignatureComplete,
          domSignatureTruncated: env?.domSignatureTruncated,
          screenshotMode,
          format: captured.format,
        });
        isStale = staleFrameCheck.status === "failed";
      }
    }
  } finally {
    if (stabilizedApplied) {
      await removeStabilizeStyle(page);
    }
    if (overlayHandle) {
      const restoreRes = await restoreDismissedOverlays(page, overlayHandle);
      if (!restoreRes.ok) overlaysRestoreFailed = true;
    }
  }

  const trustChecks = {
    blankFrame: markScreenshotCheckRetried(blankFrameCheck, retryAttempted),
    staleFrame: markScreenshotCheckRetried(staleFrameCheck, retryAttempted),
  };
  if (isBlankFrame || isStale) {
    const dimensions =
      captured.imageSize ??
      (ref.shotClipMap
        ? { width: ref.shotClipMap.shotW, height: ref.shotClipMap.shotH }
        : ref.shotScale
          ? { width: ref.shotScale.shotW, height: ref.shotScale.shotH }
          : undefined);
    const clipCssSize =
      captured.clipCssSize ??
      (ref.shotClipMap ? { width: ref.shotClipMap.cssW, height: ref.shotClipMap.cssH } : undefined);
    const cssSize =
      captured.cssSize ??
      clipCssSize ??
      (ref.shotScale ? { width: ref.shotScale.cssW, height: ref.shotScale.cssH } : undefined);
    const code = isBlankFrame ? "BLANK_FRAME" : "STALE_FRAME";
    return markSkipErrorEnvProbe(
      textResult(
        JSON.stringify(
          buildScreenshotErrorPayload({
            code,
            message:
              code === "BLANK_FRAME"
                ? diag?.hostLocked
                  ? L(
                      "BLANK_FRAME: 页面有实际 DOM 内容，但一次重拍后仍为纯色帧（当前宿主处于锁屏态，解锁后重试）",
                      "BLANK_FRAME: Renderable DOM content exists, but the frame remained uniform after one retry (host desktop is locked; unlock and retry)",
                    )
                  : L(
                      "BLANK_FRAME: 页面有实际 DOM 内容，但一次重拍后仍为纯色帧，已拒绝返回可疑像素证据",
                      "BLANK_FRAME: Renderable DOM content exists, but the frame remained uniform after one retry; suspicious pixel evidence was rejected",
                    )
                : L(
                    "STALE_FRAME: DOM 已变化而一次重拍后的图像 MD5 仍未变化，已拒绝返回陈旧像素证据",
                    "STALE_FRAME: DOM changed while the retried image MD5 remained unchanged; stale pixel evidence was rejected",
                  ),
            pageId: beforePageId,
            targetId: builtinTargetId,
            url: capturedUrl,
            screenshotMode,
            fromSurface,
            env,
            diag,
            captureFailed: true,
            md5,
            format: captured.format,
            size: captured.buffer.byteLength,
            ...(dimensions ? { dimensions, imageSize: dimensions } : {}),
            ...(cssSize ? { cssSize } : {}),
            scale: screenshotEvidenceScale(clipCssSize ?? cssSize, dimensions, captured.scale ?? requestedScale),
            checks: trustChecks,
            retryAttempted,
          }),
        ),
        true,
      ),
    );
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
            imageSize: { width: resized.width, height: resized.height },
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
  const blankDocument = isDegradedDocument(capturedUrl, env);
  const downgradedToViewport = Boolean(
    (fullPage || clip || captureBeyondViewport) &&
      (diag?.fallbackToViewportClip || (fullPage && diag?.fallbackMethod === "screencast")),
  );
  const deliveredDimensions =
    finalWidth && finalHeight ? { width: finalWidth, height: finalHeight } : undefined;
  const deliveredClipCssSize = downgradedToViewport
    ? undefined
    : captured.clipCssSize ??
      (ref.shotClipMap
        ? { width: ref.shotClipMap.cssW, height: ref.shotClipMap.cssH }
        : clip
          ? { width: clip.width, height: clip.height }
          : undefined);
  const deliveredCssSize = downgradedToViewport
    ? ref.shotScale
      ? { width: ref.shotScale.cssW, height: ref.shotScale.cssH }
      : undefined
    : captured.cssSize ??
      deliveredClipCssSize ??
      (ref.shotScale ? { width: ref.shotScale.cssW, height: ref.shotScale.cssH } : undefined);
  const deliveredScale = screenshotEvidenceScale(
    deliveredClipCssSize ?? deliveredCssSize,
    deliveredDimensions,
    captured.scale ?? requestedScale,
  );
  const checkSkipped = Object.entries(trustChecks)
    .filter(([, check]) => check.status === "skipped")
    .map(([name, check]) => `${name}:${check.reason ?? "unspecified"}`);
  const evidenceTitle = sanitizeTargetTitle(env?.title ?? ref.pageTitle) ?? null;
  const evidenceInlineScale =
    inlineResized && nativeWidth && finalWidth ? Number((finalWidth / nativeWidth).toFixed(4)) : 1;
  const evidenceDpr = env?.devicePixelRatio ?? null;
  const buildStructuredEvidence = (params: {
    md5: string;
    delivery: "inline" | "file" | "spill";
    size: number;
    format: string;
    filePath?: string;
    artifactId?: string;
  }): Record<string, unknown> => ({
    schema: "cyberslots.screenshot-evidence/v1",
    delivery: params.delivery,
    dropped: false,
    spilled: params.delivery === "spill",
    filePath: params.filePath ?? null,
    artifactId: params.artifactId ?? null,
    size: params.size,
    format: params.format,
    dimensions: deliveredDimensions ?? null,
    cssSize: deliveredCssSize ?? null,
    clipCssSize: deliveredClipCssSize ?? null,
    imageSize: deliveredDimensions ?? null,
    scale: deliveredScale ?? null,
    scaleMode: scaleMode ?? "css",
    ...(dismissOverlays
      ? {
          dismissedOverlays: overlayHandle?.dismissedCount ?? 0,
          ...(overlaysRestoreFailed ? { overlaysRestoreFailed: true } : {}),
        }
      : {}),
    inlineScale: evidenceInlineScale,
    dpr: evidenceDpr,
    md5: params.md5,
    ...(nativeWidth && nativeHeight ? { nativeDimensions: { width: nativeWidth, height: nativeHeight } } : {}),
    pageId: beforePageId ?? null,
    targetId: builtinTargetId ?? null,
    url: sanitizeTargetUrl(capturedUrl),
    title: evidenceTitle,
    capturedAt,
    screenshotMode,
    surface,
    provenance: provenance ?? null,
    checks: trustChecks,
    checkSkipped,
    retryAttempted,
    blankFrame: isBlankFrame,
    stale: isStale,
    blankDocument,
    inlineResized,
    diagnostics: diag ?? null,
  });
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
      ...(deliveredCssSize ? [`cssSize=${deliveredCssSize.width}x${deliveredCssSize.height}`] : []),
      ...(deliveredDimensions ? [`imageSize=${deliveredDimensions.width}x${deliveredDimensions.height}`] : []),
      ...(deliveredScale ? [`scale=${deliveredScale.x},${deliveredScale.y}`] : []),
      ...(scaleMode ? [`scaleMode=${scaleMode}`] : []),
      ...(dismissOverlays ? [`dismissedOverlays=${overlayHandle?.dismissedCount ?? 0}`] : []),
      ...(overlaysRestoreFailed ? ["overlaysRestoreFailed=true"] : []),
      ...(checkSkipped.length ? [`checkSkipped=${checkSkipped.join("|")}`] : []),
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
    return saveScreenshotToFile({
      h,
      ref,
      page,
      args,
      approvedSavePath,
      saveTarget,
      admitDeps: saveAdmitDeps,
      isolatedRoot: saveIsolatedRoot,
      captured,
      md5,
      captureMd5,
      captureFormat,
      targetKey,
      beforePageId,
      builtinTargetId,
      capturedUrl,
      capturedAt,
      screenshotMode,
      env,
      diag,
      fullPage,
      clip,
      captureBeyondViewport,
      downgradedToViewport,
      clipCoordHint,
      fallbackWarnPrefix,
      extraBlock,
      buildEvidence,
      buildStructuredEvidence,
    });
  }

  if (captured.base64.length > h.maxInlineChars) {
    const facts: ScreenshotArtifactFacts = {
      size: captured.buffer.byteLength,
      format: captured.format,
      ...(deliveredDimensions ? { dimensions: deliveredDimensions, imageSize: deliveredDimensions } : {}),
      ...(deliveredCssSize ? { cssSize: deliveredCssSize } : {}),
      ...(deliveredClipCssSize ? { clipCssSize: deliveredClipCssSize } : {}),
      ...(deliveredScale ? { scale: deliveredScale } : {}),
      md5,
    };
    const spillError = sessionId?.trim() ? "payload-write-failed" : "session-id-unavailable";
    if (sessionId?.trim()) {
      const spiller = createPayloadSpiller({
        ...(h.writeBinaryPayload ? { writeBinary: h.writeBinaryPayload } : {}),
      });
      const artifact = await spiller.spillBinaryPayload(sessionId, "take_screenshot", captured.buffer, {
        ext: captured.format,
        ...(beforePageId ? { pageId: beforePageId } : {}),
      });
      if (artifact) {
        ref.lastScreenshotProvenanceRecord = {
          targetKey,
          md5: captureMd5,
          domSignature: env?.domSignature,
          screenshotMode,
          format: captureFormat,
          url: capturedUrl,
          capturedAt,
        };
        return textResult(
          JSON.stringify({
            ...buildStructuredEvidence({
              md5,
              delivery: "spill",
              size: artifact.size,
              format: artifact.format,
              filePath: artifact.filePath,
              artifactId: artifact.artifactId,
            }),
            inlineBudget: { base64Chars: captured.base64.length, maxChars: h.maxInlineChars },
            hint: L(
              "图像超过 inline 预算，已按原生二进制安全落盘；请使用 filePath/artifactId 引用该产物，不要重复截图取全量。",
              "The image exceeded the inline budget and was safely stored as native binary; reference it by filePath/artifactId instead of repeatedly capturing the full image.",
            ),
          }),
        );
      }
    }
    return screenshotTooLargeResult(
      `${captured.base64.length} chars > ${h.maxInlineChars}`,
      true,
      facts,
      spillError,
    );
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
      : selector
        ? `元素 selector=${selector}`
        : fullPage
          ? "整页"
          : clip
            ? `裁剪区域 (${clip.x},${clip.y} ${clip.width}x${clip.height})`
            : "超视口页面";
  const capEn = downgradedToViewport
    ? "viewport fallback"
    : typeof args.uid === "number"
      ? `element uid=${args.uid}`
      : selector
        ? `element selector=${selector}`
        : fullPage
          ? "full page"
          : clip
            ? `clipped region (${clip.x},${clip.y} ${clip.width}x${clip.height})`
            : "beyond-viewport page";
  const note =
    typeof args.uid === "number" || selector || fullPage || clip || captureBeyondViewport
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

  const inlineEvidence = buildStructuredEvidence({
    md5,
    delivery: "inline",
    size: captured.buffer.byteLength,
    format: captured.format,
  });
  return {
    content: [
      { type: "image", data: captured.base64, mimeType: captured.mimeType },
      {
        type: "text",
        text: `${fallbackWarnPrefix}${note}\n${buildEvidence(md5)}${extraBlock}\n[screenshotEvidence] ${JSON.stringify(inlineEvidence)}`,
      },
    ],
  };
}
