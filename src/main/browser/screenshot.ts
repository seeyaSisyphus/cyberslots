/**
 * 页面 JPEG 截图与离屏降级（契约 448 叶子）：不 import Electron/BrowserService；
 * 图像尺寸读取与 CDP 会话由宿主注入。离屏优先状态只归本类持有。
 */

import type { CDPSession, Page } from "playwright-core";

import { log } from "../log/logger";
import { withTimeout } from "../util/async";
import {
  describeCaptureSurface,
  freshCaptureDiag,
  planBrowserCdpCapture,
  type BuiltinCaptureDiagnostics,
  type CaptureProvenance,
  type CaptureSurfaceLabel,
} from "../util/captureSurfacePolicy";
import type { PageRef } from "./pageRef";
import { BUDGET } from "./budget";
import { L } from "../i18n";

interface ImageSize {
  width: number;
  height: number;
}

export type ScreenshotFormat = "png" | "jpeg" | "webp";

export interface ScreenshotCaptureOptions {
  format?: ScreenshotFormat;
  quality?: number;
  fullPage?: boolean;
  clip?: { x: number; y: number; width: number; height: number; scale?: number };
  captureBeyondViewport?: boolean;
  fromSurface?: boolean;
}

export type ScreenshotSurface = CaptureSurfaceLabel;

/** 默认 JPEG 截图超出 inline 预算时的渐进压缩质量阶梯（先降质量，仍超预算才丢弃）。 */
export const JPEG_BUDGET_FALLBACK_QUALITIES = [35, 25] as const;

export interface CapturedImageResult {
  buffer: Buffer;
  base64: string;
  format: ScreenshotFormat;
  mimeType: string;
  surface?: ScreenshotSurface;
  requestedFromSurface?: boolean;
  provenance?: CaptureProvenance;
  pageUrl?: string;
  capturedAt?: number;
}

export function mimeTypeForFormat(format: ScreenshotFormat): string {
  if (format === "png") return "image/png";
  if (format === "webp") return "image/webp";
  return "image/jpeg";
}

/** 依文件头魔数识别实际编码格式，不命中知名签名时回退声明格式。 */
export function detectImageFormatFromBuffer(
  buf: Buffer,
  fallback: ScreenshotFormat,
): ScreenshotFormat {
  if (
    buf.byteLength >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "png";
  }
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "jpeg";
  }
  if (
    buf.byteLength >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "webp";
  }
  return fallback;
}

export type ScreenshotErrorCode =
  | "HOST_LOCKED"
  | "TARGET_MISMATCH"
  | "NO_SURFACE"
  | "ZERO_VIEWPORT"
  | "CAPTURE_TIMEOUT"
  | "CAPTURE_EMPTY"
  | "SCREENSHOT_DOCUMENT_CHANGED"
  | "INVALID_CLIP"
  | "SCREENSHOT_TOO_LARGE"
  | "SCREENSHOT_FAILED";

const KNOWN_SHOT_CODES: readonly ScreenshotErrorCode[] = [
  "HOST_LOCKED",
  "TARGET_MISMATCH",
  "INVALID_CLIP",
  "NO_SURFACE",
  "ZERO_VIEWPORT",
  "CAPTURE_TIMEOUT",
  "CAPTURE_EMPTY",
  "SCREENSHOT_DOCUMENT_CHANGED",
];

export function classifyScreenshotError(err: unknown): { code: ScreenshotErrorCode; message: string } {
  const message = err instanceof Error ? err.message : String(err ?? "unknown error");
  for (const code of KNOWN_SHOT_CODES) {
    if (message.includes(code)) return { code, message };
  }
  if (/timeout|timed out/i.test(message)) return { code: "CAPTURE_TIMEOUT", message };
  if (/zero.?viewport|0x0|renderer surface|no surface/i.test(message)) return { code: "NO_SURFACE", message };
  return { code: "SCREENSHOT_FAILED", message };
}

function preferShotError(a: unknown, b: unknown): unknown {
  if (!a) return b;
  if (!b) return a;
  return classifyScreenshotError(b).code !== "SCREENSHOT_FAILED" && classifyScreenshotError(a).code === "SCREENSHOT_FAILED"
    ? b
    : a;
}

/** BrowserService 的截图宿主面。 */
export interface ScreenshotHost {
  getPageCdp(ref: PageRef, page: Page): Promise<CDPSession>;
  readImageSize(buffer: Buffer): ImageSize;
  /** 截图/视口等待后，页面是否仍是该桶当前页。 */
  isCurrent(ref: PageRef, page: Page): boolean;
  captureDiagnostics?: (ref: PageRef, page: Page) => BuiltinCaptureDiagnostics | undefined;
}

/** 固定视口 JPEG + 最小化/遮挡时的 fromSurface:false 离屏兜底。 */
export class BrowserScreenshot {
  /** 兜底成功一次后离屏优先；正常路径成功即切回。 */
  private preferOffscreen = false;

  constructor(
    private readonly host: ScreenshotHost,
    private readonly viewportProbeTimeoutMs = 1_000,
  ) {}

  async captureJpeg(
    ref: PageRef,
    page: Page,
    opts?: ScreenshotCaptureOptions,
  ): Promise<string | undefined> {
    const initialUrl = page.url();
    const wasCurrent = this.host.isCurrent(ref, page);
    let res = await this.captureImage(ref, page, opts);
    if ((res.pageUrl ?? page.url()) !== initialUrl || page.url() !== initialUrl) {
      throw new Error(
        L(
          "SCREENSHOT_DOCUMENT_CHANGED: 截图期间页面 URL 已变化，已丢弃无法与目标文档对齐的图像",
          "SCREENSHOT_DOCUMENT_CHANGED: Page URL changed during capture; discarded unaligned image",
        ),
      );
    }
    if (res.base64.length <= BUDGET.screenshotDataUrlMaxChars) {
      return res.base64;
    }
    const initialChars = res.base64.length;
    const canCompress = (opts?.format ?? "jpeg") === "jpeg" && opts?.quality === undefined;
    if (canCompress) {
      for (const quality of JPEG_BUDGET_FALLBACK_QUALITIES) {
        if (page.isClosed()) return undefined;
        if (wasCurrent && !this.host.isCurrent(ref, page)) return undefined;
        if (!wasCurrent && ref.page !== undefined && !ref.appPages.has(page)) return undefined;
        if (page.url() !== initialUrl) {
          throw new Error(
            L(
              "SCREENSHOT_DOCUMENT_CHANGED: 截图期间页面 URL 已变化，已丢弃无法与目标文档对齐的图像",
              "SCREENSHOT_DOCUMENT_CHANGED: Page URL changed during capture; discarded unaligned image",
            ),
          );
        }
        res = await this.captureImage(ref, page, { ...opts, format: "jpeg", quality });
        if ((res.pageUrl ?? page.url()) !== initialUrl || page.url() !== initialUrl) {
          throw new Error(
            L(
              "SCREENSHOT_DOCUMENT_CHANGED: 截图期间页面 URL 已变化，已丢弃无法与目标文档对齐的图像",
              "SCREENSHOT_DOCUMENT_CHANGED: Page URL changed during capture; discarded unaligned image",
            ),
          );
        }
        if (res.base64.length <= BUDGET.screenshotDataUrlMaxChars) {
          log.info("browser", "screenshot compressed with lower jpeg quality to fit budget", {
            quality,
            initialChars,
            chars: res.base64.length,
          });
          return res.base64;
        }
      }
    }
    log.warn("browser", "screenshot exceeds budget, dropped", {
      chars: res.base64.length,
    });
    return undefined;
  }

  async captureImage(
    ref: PageRef,
    page: Page,
    opts?: ScreenshotCaptureOptions,
  ): Promise<CapturedImageResult> {
    const format: ScreenshotFormat = opts?.format ?? "jpeg";
    const quality = opts?.quality ?? (format === "webp" ? 80 : BUDGET.screenshotQuality);
    const initialUrl = page.url();
    let buf: Buffer | undefined;
    let surface: ScreenshotSurface = "unknown";
    let requestedFromSurface: boolean | undefined;
    let provenance: CaptureProvenance | undefined;
    let bestErr: unknown;
    let resolvedClip: { x: number; y: number; width: number; height: number } | undefined = opts?.clip
      ? { x: opts.clip.x, y: opts.clip.y, width: opts.clip.width, height: opts.clip.height }
      : undefined;
    const cdpPlan = planBrowserCdpCapture({
      origin: ref.origin,
      requestedFromSurface: opts?.fromSurface,
      preferOffscreen: this.preferOffscreen,
    });
    const forceCdp =
      ref.origin === "builtin" ||
      opts?.captureBeyondViewport === true ||
      opts?.clip?.scale !== undefined ||
      opts?.fromSurface !== undefined;
    const tryCdp = async (): Promise<void> => {
      for (const fromSurface of cdpPlan.attempts) {
        try {
          const off = await this.captureOffscreen(ref, page, opts, format, quality, fromSurface);
          if (off?.buf) {
            buf = off.buf;
            if (off.clip) resolvedClip = off.clip;
            const desc = describeCaptureSurface("cdp", fromSurface);
            surface = desc.surface;
            requestedFromSurface = desc.requestedFromSurface;
            provenance = desc.provenance;
            if (cdpPlan.updatePreferOffscreen) {
              this.preferOffscreen = !fromSurface;
              if (!fromSurface) {
                log.info("browser", "screenshot recovered via offscreen CDP fallback");
              }
            }
            return;
          }
        } catch (err) {
          bestErr = preferShotError(bestErr, err);
        }
      }
    };
    const attemptStartedAt = Date.now();
    if ((ref.origin !== "builtin" && this.preferOffscreen) || forceCdp) await tryCdp();
    if (!buf && ref.origin !== "builtin" && !opts?.captureBeyondViewport && opts?.fromSurface === undefined) {
      try {
        buf = await page.screenshot({
          type: format,
          ...(format !== "png" ? { quality } : {}),
          ...(opts?.fullPage ? { fullPage: true } : {}),
          timeout: 8_000,
          animations: "disabled",
          ...(opts?.clip ? { clip: opts.clip } : {}),
        });
        const desc = describeCaptureSurface("playwright");
        surface = desc.surface;
        requestedFromSurface = desc.requestedFromSurface;
        provenance = desc.provenance;
        this.preferOffscreen = false;
      } catch (err) {
        bestErr = preferShotError(bestErr, err);
      }
    }
    if (!buf && (ref.origin === "builtin" || !this.preferOffscreen) && !forceCdp) await tryCdp();
    if (!buf || buf.byteLength === 0) {
      throw bestErr ?? new Error(L("CAPTURE_EMPTY: 截图失败或返回空帧", "CAPTURE_EMPTY: Screenshot capture failed or returned an empty frame"));
    }
    if (page.url() !== initialUrl) {
      throw new Error(
        L(
          "SCREENSHOT_DOCUMENT_CHANGED: 截图期间页面 URL 已变化，已丢弃无法与目标文档对齐的图像",
          "SCREENSHOT_DOCUMENT_CHANGED: Page URL changed during capture; discarded unaligned image",
        ),
      );
    }
    const size = this.host.readImageSize(buf);
    if (size.width < 2 || size.height < 2) {
      throw new Error(
        L(
          `CAPTURE_EMPTY: 截图尺寸无效（${size.width}×${size.height}）`,
          `CAPTURE_EMPTY: Invalid screenshot dimensions (${size.width}x${size.height})`,
        ),
      );
    }
    const base64 = buf.toString("base64");
    const actualFormat = detectImageFormatFromBuffer(buf, format);
    if (this.host.isCurrent(ref, page)) {
      ref.lastScreenshotSurface = surface;
      ref.lastScreenshotProvenance = provenance;
      const diag = freshCaptureDiag(this.host.captureDiagnostics?.(ref, page), attemptStartedAt);
      const downgradedToViewport =
        Boolean(opts?.clip || opts?.captureBeyondViewport || opts?.fullPage) &&
        Boolean(diag?.fallbackToViewportClip || (opts?.fullPage && diag?.fallbackMethod === "screencast"));
      // 裁剪/超视口/整页截图不适用整页像素→CSS缩放：清掉整页 shotScale，改写独立 shotClipMap 供 click_at 反算。
      // 若整页截图已降级为视口裁剪（viewport-clip / screencast），回退刷新整页 shotScale，防止用整页 clip 错标视口坐标。
      if ((opts?.clip || opts?.captureBeyondViewport || opts?.fullPage) && !downgradedToViewport) {
        ref.shotScale = undefined;
        await this.refreshShotClipMap(
          ref,
          page,
          size,
          resolvedClip,
          opts?.captureBeyondViewport === true || opts?.fullPage === true,
        );
      } else {
        ref.shotClipMap = undefined;
        await this.refreshShotScale(ref, page, buf);
      }
    }
    return {
      buffer: buf,
      base64,
      format: actualFormat,
      mimeType: mimeTypeForFormat(actualFormat),
      surface,
      ...(requestedFromSurface !== undefined ? { requestedFromSurface } : {}),
      ...(provenance ? { provenance } : {}),
      pageUrl: initialUrl,
      capturedAt: Date.now(),
    };
  }

  private async refreshShotScale(ref: PageRef, page: Page, buf: Buffer): Promise<void> {
    let nextScale: PageRef["shotScale"];
    try {
      const shot = this.host.readImageSize(buf);
      if (shot.width > 0 && shot.height > 0) {
        let vp = page.viewportSize();
        if (!vp || !vp.width || !vp.height) {
          const inner = (await withTimeout(
            page.evaluate('window.innerWidth + "," + window.innerHeight'),
            this.viewportProbeTimeoutMs,
            "viewport query timed out",
          ).catch(() => "")) as string;
          const parts = inner.split(",").map(Number);
          if (parts.length === 2 && parts[0]! > 0 && parts[1]! > 0)
            vp = { width: parts[0]!, height: parts[1]! };
        }
        if (vp?.width && vp.height) {
          nextScale = {
            shotW: shot.width,
            shotH: shot.height,
            cssW: vp.width,
            cssH: vp.height,
          };
        }
      }
    } catch {
      /* 映射失败只影响坐标反算，不阻塞截图 */
    }
    ref.shotScale = nextScale;
  }

  private async refreshShotClipMap(
    ref: PageRef,
    page: Page,
    shot: ImageSize,
    clip: { x: number; y: number; width: number; height: number } | undefined,
    beyondViewport: boolean,
  ): Promise<void> {
    if (shot.width <= 0 || shot.height <= 0) {
      ref.shotClipMap = undefined;
      return;
    }
    let cssW = clip?.width ?? 0;
    let cssH = clip?.height ?? 0;
    let scrollX = 0;
    let scrollY = 0;
    if (beyondViewport || !cssW || !cssH) {
      try {
        const raw = (await withTimeout(
          page.evaluate(
            "[window.scrollX||0,window.scrollY||0,Math.max(document.documentElement?.scrollWidth||0,window.innerWidth||0),Math.max(document.documentElement?.scrollHeight||0,window.innerHeight||0)].join(',')",
          ),
          this.viewportProbeTimeoutMs,
          "scroll query timed out",
        ).catch(() => "")) as string;
        const nums = String(raw).split(",").map(Number);
        if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
          scrollX = nums[0]!;
          scrollY = nums[1]!;
          if (!cssW || !cssH) {
            cssW = nums[2]!;
            cssH = nums[3]!;
          }
        }
      } catch {
        /* ignore */
      }
    }
    if (cssW > 0 && cssH > 0) {
      ref.shotClipMap = {
        originX: clip?.x ?? 0,
        originY: clip?.y ?? 0,
        shotW: shot.width,
        shotH: shot.height,
        cssW,
        cssH,
        ...(beyondViewport ? { beyondViewport: true, scrollX, scrollY } : {}),
      };
    } else {
      ref.shotClipMap = undefined;
    }
  }

  /** CDP send 本身无超时参数：离屏截图 6s 自超时。 */
  private async captureOffscreen(
    ref: PageRef,
    page: Page,
    opts: ScreenshotCaptureOptions | undefined,
    format: ScreenshotFormat,
    quality: number,
    fromSurface = false,
  ): Promise<{ buf: Buffer; clip?: { x: number; y: number; width: number; height: number } } | undefined> {
    const useEphemeralCdp =
      ref.page !== undefined &&
      ref.page !== page &&
      typeof (page as { context?: () => { newCDPSession?: (p: Page) => Promise<CDPSession> } }).context === "function" &&
      typeof page.context().newCDPSession === "function";
    const session = useEphemeralCdp
      ? await page.context().newCDPSession(page)
      : await this.host.getPageCdp(ref, page);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      let clip = opts?.clip ? { ...opts.clip, scale: opts.clip.scale ?? 1 } : undefined;
      let beyond = opts?.captureBeyondViewport === true;
      if (opts?.fullPage && !clip) {
        const metrics = (await withTimeout(
          session.send("Page.getLayoutMetrics"),
          2_000,
          "getLayoutMetrics timed out",
        ).catch(() => undefined)) as
          | { cssContentSize?: { width: number; height: number }; contentSize?: { width: number; height: number } }
          | undefined;
        const content = metrics?.cssContentSize ?? metrics?.contentSize;
        if (content && content.width > 0 && content.height > 0) {
          clip = {
            x: 0,
            y: 0,
            width: Math.ceil(content.width),
            height: Math.ceil(content.height),
            scale: 1,
          };
        }
        beyond = true;
      }
      const timeoutMs = ref.origin === "builtin" ? 18_000 : 6_000;
      const res = await Promise.race([
        session.send("Page.captureScreenshot", {
          format,
          ...(format !== "png" ? { quality } : {}),
          fromSurface,
          ...(clip ? { clip } : {}),
          ...(beyond ? { captureBeyondViewport: true } : {}),
          ...(opts?.fullPage && ref.origin === "builtin" ? { __csFullPage: true } : {}),
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("CAPTURE_TIMEOUT: offscreen screenshot timed out")),
            timeoutMs,
          );
        }),
      ]);
      if (!res?.data) return undefined;
      return {
        buf: Buffer.from(res.data, "base64"),
        ...(clip ? { clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height } } : {}),
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (useEphemeralCdp) {
        await session.detach?.().catch(() => undefined);
      }
    }
  }
}
