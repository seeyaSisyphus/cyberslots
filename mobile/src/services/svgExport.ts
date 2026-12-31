/**
 * svgExport — 手机端矢量 SVG 测宽、高清 PNG 光栅化、文件下载与系统原生分享（Web Share API）。
 *
 * 与桌面 `src/renderer/src/lib/svgExport.ts` 保持同口径（触碰 DOM，按 R2 / 契约 24 分端持有），
 * 并补充移动端专属的 `canShareBlobFile` / `shareBlobFile`（可直接调起微信 / 相册 / X 系统分享面板）。
 */

import { two } from '@shared/dates';
import { SVG_FONT_MONO, SVG_FONT_SANS, type SvgTextMeasureFn } from '@shared/svgTextLayout';
import { cutText } from '@shared/text';

/** 创建浏览器真实字体测宽回调；无 Canvas 2D 能力或 jsdom 环境下返回 `undefined` 回落纯估算。 */
export function createCanvasTextMeasurer(): SvgTextMeasureFn | undefined {
  if (typeof document === 'undefined') return undefined;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return undefined;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    const canvas = document.createElement('canvas');
    ctx = canvas.getContext('2d');
  } catch {
    ctx = null;
  }
  if (!ctx || typeof ctx.measureText !== 'function') return undefined;
  const activeCtx = ctx;
  return (text: string, fontSize: number, fontWeight = 400, mono = false): number => {
    activeCtx.font = `${fontWeight} ${fontSize}px ${mono ? SVG_FONT_MONO : SVG_FONT_SANS}`;
    return activeCtx.measureText(text).width;
  };
}

/** 将自包含 SVG 字符串以指定倍率（默认 2×）光栅化为 PNG Blob。 */
export async function svgToPngBlob(
  svgMarkup: string,
  width: number,
  height: number,
  scale = 2,
): Promise<Blob> {
  if (
    !svgMarkup.trim() ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(scale) ||
    width <= 0 ||
    height <= 0 ||
    scale <= 0
  ) {
    throw new Error('Invalid SVG dimensions, scale, or empty markup');
  }
  const svgBlob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode SVG image'));
      el.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);
    const pngBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((blob) => resolve(blob), 'image/png');
    });
    canvas.width = 0;
    canvas.height = 0;
    if (!pngBlob) throw new Error('Failed to encode PNG blob');
    return pngBlob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 触发浏览器 Blob 下载并延迟回收对象 URL（5s 兜底）。 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** 当前手机浏览器是否支持原生文件分享（Web Share API Level 2）。 */
export function canShareBlobFile(mime = 'image/png', filename = 'share.png'): boolean {
  if (typeof navigator === 'undefined' || typeof File === 'undefined') return false;
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return false;
  try {
    const probe = new File([new Uint8Array([0])], filename, { type: mime });
    return navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

export type ShareBlobResult = 'shared' | 'cancelled' | 'unsupported' | 'failed';

/** 通过系统原生分享面板分享文件 Blob（永不抛，区分用户取消与不支持/失败）。 */
export async function shareBlobFile(
  blob: Blob,
  filename: string,
  title?: string,
): Promise<ShareBlobResult> {
  if (typeof navigator === 'undefined' || typeof File === 'undefined' || typeof navigator.share !== 'function') {
    return 'unsupported';
  }
  const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
  if (typeof navigator.canShare === 'function') {
    try {
      if (!navigator.canShare({ files: [file] })) return 'unsupported';
    } catch {
      return 'unsupported';
    }
  }
  try {
    await navigator.share(title ? { files: [file], title } : { files: [file] });
    return 'shared';
  } catch (err) {
    if (err && typeof err === 'object' && 'name' in err && (err as { name?: unknown }).name === 'AbortError') {
      return 'cancelled';
    }
    return 'failed';
  }
}

/** 生成带本地时间戳的安全导出文件名。 */
export function buildExportFilename(
  title: string,
  ext: 'png' | 'md' | 'svg',
  prefix = 'cyberslots-race',
  now = new Date(),
): string {
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`;
  const cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '');
  const slug = cutText(cleaned, 48).replace(/^-+|-+$/g, '');
  return slug ? `${prefix}-${slug}-${stamp}.${ext}` : `${prefix}-${stamp}.${ext}`;
}
