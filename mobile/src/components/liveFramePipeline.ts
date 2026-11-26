/**
 * liveFramePipeline — 移动端实时画面零闪烁解码与原子上屏管线。
 *
 * 设计目标：
 * 1. 彻底消除双 `<img>` 交叉 `opacity` 淡变造成的 25% 透明漏底闪屏与 <120ms 过渡期覆写闪断。
 * 2. 主路径（现代 iOS Safari / Android Chrome）：
 *    `createImageBitmap(blob)` 离主线程异步解码 → `requestAnimationFrame` 内单同步 turn
 *    调整 `<canvas>` 尺寸并 `ctx.drawImage(bmp, 0, 0)` 原子覆写 → 立即 `bmp.close()` 归还显存。
 * 3. 三级降级兜底：
 *    - L1：`canvas 2d` + `createImageBitmap`；
 *    - L2：`canvas 2d` + 离屏 `Image` + `img.decode()`（瞬态 blob URL 在 `finally` 立即回收）；
 *    - L3：无 2D 上下文（如 jsdom 单测/极端 WebView）回退单 `<img>` 无过渡直切（零 `opacity` 过渡）。
 * 4. 单槽 latest-wins：解码在途仅保留最新一帧待解码，绝不积压；`reset()` / `dispose()`
 *    递增代次 `gen`、取消在途 rAF、释放全部位图与 blob URL，并清空 canvas 尺寸归还 WebKit 显存配额。
 */

import type { RemoteScreencastFrame } from '../rpc/protocol';

export interface RenderedFrameInfo {
  frame: RemoteScreencastFrame;
  width: number;
  height: number;
  isSnapshot: boolean;
  behindMs?: number;
}

interface QueuedFrame {
  frame: RemoteScreencastFrame;
  isSnapshot: boolean;
  behindMs?: number;
}

export interface LiveFramePipelineCallbacks {
  onRendered: (info: RenderedFrameInfo) => void;
  onDecodeError?: (err: unknown) => void;
}

function base64ToBlob(b64: string): Blob {
  const raw = b64.startsWith('data:') ? b64.slice(b64.indexOf(',') + 1) : b64;
  const bin = atob(raw);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: 'image/jpeg' });
}

function frameToBlob(frame: RemoteScreencastFrame): Blob | null {
  if (frame.jpeg && frame.jpeg.byteLength > 0) {
    return new Blob([frame.jpeg], { type: 'image/jpeg' });
  }
  if (frame.data && !frame.blob) {
    return base64ToBlob(frame.data);
  }
  return null;
}

function frameToImgSrc(frame: RemoteScreencastFrame): { src: string; createdBlobUrl: string | null } | null {
  if (frame.jpeg && frame.jpeg.byteLength > 0) {
    const url = URL.createObjectURL(new Blob([frame.jpeg], { type: 'image/jpeg' }));
    return { src: url, createdBlobUrl: url };
  }
  if (!frame.data) return null;
  if (frame.blob || frame.data.startsWith('data:') || frame.data.startsWith('blob:')) {
    return { src: frame.data, createdBlobUrl: null };
  }
  return { src: `data:image/jpeg;base64,${frame.data}`, createdBlobUrl: null };
}

function waitImageReady(img: HTMLImageElement): Promise<void> {
  if (typeof img.decode === 'function') {
    return img.decode().catch(() => {
      // 部分移动端 WebView 在刚设 src 时 decode() 偶发误报；回退等待 load/error 事件。
      if (img.complete && img.naturalWidth > 0) return;
      return new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('image_load_failed'));
      });
    });
  }
  if (img.complete && img.naturalWidth > 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('image_load_failed'));
  });
}

export class LiveFramePipeline {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private fallbackImg: HTMLImageElement | null = null;
  private fallbackBlobUrl: string | null = null;
  private inFlight = false;
  private pending: QueuedFrame | null = null;
  private gen = 0;
  private disposed = false;
  private rafId: number | null = null;
  private rafBitmap: ImageBitmap | null = null;

  constructor(private readonly cbs: LiveFramePipelineCallbacks) {}

  attach(canvas: HTMLCanvasElement | null, fallbackImg: HTMLImageElement | null): void {
    this.canvas = canvas;
    this.fallbackImg = fallbackImg;
    this.ctx = null;
    if (canvas) {
      try {
        this.ctx = canvas.getContext('2d', { alpha: false });
      } catch {
        this.ctx = null;
      }
    }
    if (fallbackImg) {
      fallbackImg.style.display = this.ctx ? 'none' : '';
    }
    if (canvas) {
      canvas.style.display = this.ctx ? '' : 'none';
    }
  }

  get usesCanvas(): boolean {
    return this.ctx !== null;
  }

  push(frame: RemoteScreencastFrame, opts: { isSnapshot?: boolean; behindMs?: number } = {}): void {
    if (this.disposed) return;
    const item: QueuedFrame = { frame, isSnapshot: opts.isSnapshot === true, behindMs: opts.behindMs };
    if (this.inFlight) {
      // 最新帧覆写待解码槽（latest-wins），不让非快照帧被旧快照压掉。
      if (item.isSnapshot && this.pending && !this.pending.isSnapshot) return;
      this.pending = item;
      return;
    }
    void this.process(item);
  }

  /** 切源/重订阅清空画布与在途解码：防止残留上一源定格画面。 */
  reset(): void {
    this.gen += 1;
    this.pending = null;
    this.inFlight = false;
    this.cancelScheduledRaf();
    if (this.canvas) {
      this.canvas.width = 0;
      this.canvas.height = 0;
    }
    if (this.fallbackImg) {
      this.fallbackImg.removeAttribute('src');
      this.fallbackImg.style.opacity = '0';
    }
    if (this.fallbackBlobUrl) {
      URL.revokeObjectURL(this.fallbackBlobUrl);
      this.fallbackBlobUrl = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
    this.canvas = null;
    this.ctx = null;
    this.fallbackImg = null;
  }

  private cancelScheduledRaf(): void {
    if (this.rafId !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.rafBitmap) {
      try {
        this.rafBitmap.close();
      } catch {
        /* ignore */
      }
      this.rafBitmap = null;
    }
  }

  private async process(item: QueuedFrame): Promise<void> {
    this.inFlight = true;
    const myGen = this.gen;
    try {
      if (this.ctx && this.canvas) {
        await this.renderToCanvas(item, myGen);
      } else if (this.fallbackImg) {
        await this.renderToFallbackImg(item, myGen);
      }
    } catch (err) {
      this.cbs.onDecodeError?.(err);
    } finally {
      if (myGen === this.gen) {
        this.inFlight = false;
        const next = this.pending;
        this.pending = null;
        if (next && !this.disposed) {
          void this.process(next);
        }
      }
    }
  }

  private async renderToCanvas(item: QueuedFrame, myGen: number): Promise<void> {
    const canvas = this.canvas;
    const ctx = this.ctx;
    if (!canvas || !ctx) return;

    // L1: 离主线程 createImageBitmap + rAF 原子覆写 + bmp.close()
    if (typeof createImageBitmap === 'function') {
      const blob = frameToBlob(item.frame);
      if (blob) {
        const bmp = await createImageBitmap(blob);
        if (this.disposed || myGen !== this.gen) {
          bmp.close();
          return;
        }
        await this.commitBitmapOnRaf(canvas, ctx, bmp, item, myGen);
        return;
      }
    }

    // L2: 离屏 Image + decode() → Canvas 原子覆写（瞬态 blob URL 立即回收）
    const srcInfo = frameToImgSrc(item.frame);
    if (!srcInfo) return;
    const img = new Image();
    img.decoding = 'async';
    try {
      img.src = srcInfo.src;
      await waitImageReady(img);
      if (this.disposed || myGen !== this.gen) return;
      const w = img.naturalWidth || item.frame.width;
      const h = img.naturalHeight || item.frame.height;
      if (w <= 0 || h <= 0) return;
      await this.scheduleRaf(myGen, () => {
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        ctx.drawImage(img, 0, 0);
        this.cbs.onRendered({
          frame: item.frame,
          width: w,
          height: h,
          isSnapshot: item.isSnapshot,
          behindMs: item.behindMs,
        });
      });
    } finally {
      if (srcInfo.createdBlobUrl) URL.revokeObjectURL(srcInfo.createdBlobUrl);
    }
  }

  private commitBitmapOnRaf(
    canvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
    bmp: ImageBitmap,
    item: QueuedFrame,
    myGen: number,
  ): Promise<void> {
    this.rafBitmap = bmp;
    return this.scheduleRaf(myGen, () => {
      this.rafBitmap = null;
      try {
        const w = bmp.width;
        const h = bmp.height;
        // 严禁在异步解码前改尺寸：resize 与 drawImage 必须在同一同步 turn 内完成，保证零空白帧。
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        ctx.drawImage(bmp, 0, 0);
        this.cbs.onRendered({
          frame: item.frame,
          width: w,
          height: h,
          isSnapshot: item.isSnapshot,
          behindMs: item.behindMs,
        });
      } finally {
        bmp.close();
      }
    });
  }

  private scheduleRaf(myGen: number, draw: () => void): Promise<void> {
    if (typeof requestAnimationFrame !== 'function') {
      if (!this.disposed && myGen === this.gen) draw();
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        if (!this.disposed && myGen === this.gen) draw();
        resolve();
      });
    });
  }

  /** L3: 无 2D Canvas 环境兜底（如 jsdom / 极端旧内核），单 <img> 零 opacity 过渡。 */
  private async renderToFallbackImg(item: QueuedFrame, myGen: number): Promise<void> {
    const img = this.fallbackImg;
    if (!img) return;
    const srcInfo = frameToImgSrc(item.frame);
    if (!srcInfo) return;
    const prevUrl = this.fallbackBlobUrl;
    this.fallbackBlobUrl = srcInfo.createdBlobUrl;
    img.src = srcInfo.src;
    try {
      await waitImageReady(img);
      if (this.disposed || myGen !== this.gen) return;
      img.style.opacity = '1';
      this.cbs.onRendered({
        frame: item.frame,
        width: img.naturalWidth || item.frame.width,
        height: img.naturalHeight || item.frame.height,
        isSnapshot: item.isSnapshot,
        behindMs: item.behindMs,
      });
    } finally {
      if (prevUrl && prevUrl !== this.fallbackBlobUrl) {
        URL.revokeObjectURL(prevUrl);
      }
    }
  }
}
