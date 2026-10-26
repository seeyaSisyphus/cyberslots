/**
 * 页面 JPEG 截图与离屏降级（契约 448 叶子）：不 import Electron/BrowserService；
 * 图像尺寸读取与 CDP 会话由宿主注入。离屏优先状态只归本类持有。
 */

import type { CDPSession, Page } from "playwright-core";

import { log } from "../log/logger";
import { withTimeout } from "../util/async";
import type { PageRef } from "./pageRef";
import { BUDGET } from "./policy";

interface ImageSize {
  width: number;
  height: number;
}

/** BrowserService 的截图宿主面。 */
export interface ScreenshotHost {
  getPageCdp(ref: PageRef, page: Page): Promise<CDPSession>;
  readImageSize(buffer: Buffer): ImageSize;
  /** 截图/视口等待后，页面是否仍是该桶当前页。 */
  isCurrent(ref: PageRef, page: Page): boolean;
}

/** 固定视口 JPEG + 最小化/遮挡时的 fromSurface:false 离屏兜底。 */
export class BrowserScreenshot {
  /** 兜底成功一次后离屏优先；正常路径成功即切回。 */
  private preferOffscreen = false;

  constructor(
    private readonly host: ScreenshotHost,
    private readonly viewportProbeTimeoutMs = 1_000,
  ) {}

  async captureJpeg(ref: PageRef, page: Page): Promise<string | undefined> {
    let buf: Buffer | undefined;
    if (this.preferOffscreen)
      buf = await this.captureJpegOffscreen(ref, page).catch(() => undefined);
    if (!buf) {
      try {
        buf = await page.screenshot({
          type: "jpeg",
          quality: BUDGET.screenshotQuality,
          timeout: 8_000,
          animations: "disabled",
        });
        this.preferOffscreen = false;
      } catch (primaryErr) {
        const fallback = await this.captureJpegOffscreen(ref, page).catch(
          () => undefined,
        );
        if (!fallback) throw primaryErr;
        if (!this.preferOffscreen)
          log.info("browser", "screenshot recovered via offscreen CDP fallback");
        this.preferOffscreen = true;
        buf = fallback;
      }
    }
    const b64 = buf.toString("base64");
    if (b64.length > BUDGET.screenshotDataUrlMaxChars) {
      log.warn("browser", "screenshot exceeds budget, dropped", {
        chars: b64.length,
      });
      return undefined;
    }
    // 记录截图像素 → CSS 视口映射：高 DPI 下 click_at/hover 需要反算；旧页不得写新桶。
    if (!this.host.isCurrent(ref, page)) return b64;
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
          ref.shotScale = {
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
    return b64;
  }

  /** CDP send 本身无超时参数：离屏截图 6s 自超时。 */
  private async captureJpegOffscreen(
    ref: PageRef,
    page: Page,
  ): Promise<Buffer | undefined> {
    const session = await this.host.getPageCdp(ref, page);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        session.send("Page.captureScreenshot", {
          format: "jpeg",
          quality: BUDGET.screenshotQuality,
          fromSurface: false,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("offscreen screenshot timed out")),
            6_000,
          );
        }),
      ]);
      return Buffer.from(res.data, "base64");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
