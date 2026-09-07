/**
 * 图片附件公共逻辑 —— SessionPage（主会话）与 SideChatOverlay（分支对话）共用：
 * 选图闸口（张数/体积上限与服务端 rpcHandler 同口径）、canvas 重采样压缩、
 * 发送超时随附件体积缩放、历史用户消息图片的内存级缓存。
 */

import type { LocalImage } from '../store/remoteStore';
import { haptics } from './haptics';

/** 附件上限（与服务端 rpcHandler 同口径）：6 张 / base64 合计 ≤ 5MB。 */
export const MAX_IMAGES = 6;
export const MAX_IMAGES_BASE64_TOTAL = 5 * 1024 * 1024;
/** 选图压缩：jpeg/png/heic 等静态图统一 canvas 重采样为最长边 2048 的 JPEG
 *  （手机原图 2–6MB → 通常 ≤1MB base64）；gif/webp 可能含动画帧，原样保留。 */
export const IMAGE_MAX_SIDE = 2048;
export const IMAGE_JPEG_QUALITY = 0.9;
/** gif/webp 可能含动画帧（canvas 只留首帧），原样保留；其余一律 canvas 压缩。 */
export const PASSTHROUGH_MIME = /^image\/(gif|webp)$/;

export type SetImages = (update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])) => void;

/** 发送类 RPC（session.send / session.enqueue）超时随附件体积缩放：保守按有效上行
 *  1Mbps（1MB base64 ≈ 8s）估算传输，基线覆盖桌面处理与回程，上限对齐服务端
 *  nonce 去重 TTL（120s）——固定 15s 会让多图消息在慢上行下确定性超时。 */
export function sendTimeoutMs(attachments: { dataBase64: string }[] | undefined, baseMs = 15_000): number {
  const bytes = attachments?.reduce((n, a) => n + a.dataBase64.length, 0) ?? 0;
  return Math.min(120_000, baseMs + Math.ceil(bytes / 1_000_000) * 8_000);
}

/**
 * 手机端安全可靠唤起系统相册/文件选择器（权威统一入口）：
 *
 * 核心机制与手势保护：
 * 1. 【用户手势凭据保护（Transient User Activation）】：
 *    在 W3C / Blink / WebKit 规范中，唤起文件选择器（input.showPicker() / input.click()）
 *    必须持有处于激活态的用户手势。而 navigator.vibrate 属于 Consuming API，一旦在唤起前执行
 *    会直接消耗手势凭据，导致紧随其后的 input.click() 被浏览器安全策略静默拦截（表现为点了震动但不弹相册）。
 *    因此必须将选择器唤起置于首行，在最纯净的手势上下文中立即执行！
 * 2. 【触觉反馈后置】：选择器指令已成功下达浏览器后，再派发 haptics.impact('light')，绝不抢占/消耗手势凭据。
 * 3. 【优先现代 showPicker】：优先调用标准 HTMLInputElement.prototype.showPicker()（现代 Chrome/Safari
 *    专为程序化唤起设计的权威通道），不支持或抛错时无缝降级至 input.click()。
 * 4. 【状态变更与浮层微延迟】：关闭菜单等后续状态变更通过 setTimeout(..., 30) 延迟执行，
 *    防止同帧触发组件重渲染为浮层挂上 pointer-events: none 或卸载容器，避免与内核 Intent 产生竞争。
 */
export function triggerImagePicker(
  input: HTMLInputElement | null,
  onAfterTrigger?: () => void,
): void {
  if (!input) return;

  // 1. 首要执行：在最纯净的用户手势上下文中直接唤起选择器
  let triggered = false;
  if (typeof input.showPicker === 'function') {
    try {
      input.showPicker();
      triggered = true;
    } catch {
      // 部分限制环境或旧 WebView 下 showPicker 可能抛出 NotAllowedError，优雅降级
    }
  }
  if (!triggered) {
    try {
      input.click();
    } catch {
      /* ignore */
    }
  }

  // 2. 选择器指令已成功派发给浏览器内核后，再提供触觉反馈（绝不抢占首发手势）
  try {
    haptics.impact('light');
  } catch {
    /* ignore */
  }

  // 3. 浮层收起/状态变更微延迟执行，防止同帧重渲染修改 pointer-events 干扰内核分发
  if (onAfterTrigger) {
    setTimeout(onAfterTrigger, 30);
  }
}

/** 所有静态图（含白名单 jpeg/png、iPhone 相册 heic、安卓空 MIME）统一经 canvas
 *  重采样为最长边 2048 的 JPEG q0.9 再入列——手机原图 2–6MB 直接内联 base64
 *  会在慢上行下撑爆发送超时；canvas 也解不动的（真非图片/损坏文件）才拒绝。
 *  体积复核在产出后按实际 base64 做（选图时的估算是压缩前的，靠不住）。 */
const fillSlotBase64 = (slot: LocalImage, f: File, setImages: SetImages, toast: (msg: string) => void): void => {
  const applyB64 = (b64: string, mime: string, fullDataUrl?: string): void => {
    setImages((list) => {
      const others = list.filter((im) => im.previewUrl !== slot.previewUrl);
      const total = others.reduce((n, im) => n + im.dataBase64.length, 0) + b64.length;
      if (total > MAX_IMAGES_BASE64_TOTAL) {
        // 实际产出超服务端硬上限：撤下该图（toast 延迟出 updater，防 StrictMode 双弹）。
        setTimeout(() => toast('图片总体积过大'), 0);
        return others;
      }
      const finalPreviewUrl = fullDataUrl || (b64 ? `data:${mime};base64,${b64}` : slot.previewUrl);
      // 成功生成自包含 dataUrl 后，安全释放临时 blob: URL，确保存入 store 的草稿在切会话/重挂载后永不失效
      if (finalPreviewUrl !== slot.previewUrl && slot.previewUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(slot.previewUrl);
        } catch {
          /* ignore */
        }
      }
      return list.map((im) =>
        im.previewUrl === slot.previewUrl
          ? { ...im, mime, dataBase64: b64, previewUrl: finalPreviewUrl }
          : im,
      );
    });
  };
  if (PASSTHROUGH_MIME.test(f.type)) {
    const reader = new FileReader();
    reader.onload = (): void => {
      const dataUrl = String(reader.result ?? '');
      applyB64(dataUrl.slice(dataUrl.indexOf(',') + 1), f.type, dataUrl);
    };
    reader.onerror = (): void => {
      setImages((list) => list.filter((im) => im.previewUrl !== slot.previewUrl));
      toast('该图片格式不支持');
    };
    reader.readAsDataURL(f);
    return;
  }
  const img = new Image();
  img.onload = (): void => {
    try {
      const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no 2d ctx');
      // PNG 透明区域先压白底，转 JPEG 后不会变黑。
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', IMAGE_JPEG_QUALITY);
      applyB64(dataUrl.slice(dataUrl.indexOf(',') + 1), 'image/jpeg', dataUrl);
    } catch {
      setImages((list) => list.filter((im) => im.previewUrl !== slot.previewUrl));
      toast('该图片格式不支持');
    }
  };
  img.onerror = (): void => {
    // 降级尝试 FileReader 转 dataUrl（部分移动浏览器直接解码 heic 或特殊格式时 Image.onerror 但 FileReader 可读）
    const reader = new FileReader();
    reader.onload = (): void => {
      const dataUrl = String(reader.result ?? '');
      const mime = f.type || 'image/jpeg';
      const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      if (b64) {
        applyB64(b64, mime, dataUrl);
        return;
      }
      setImages((list) => list.filter((im) => im.previewUrl !== slot.previewUrl));
      toast('该图片格式不支持');
    };
    reader.onerror = (): void => {
      setImages((list) => list.filter((im) => im.previewUrl !== slot.previewUrl));
      toast('该图片格式不支持');
    };
    reader.readAsDataURL(f);
  };
  img.src = slot.previewUrl;
};

/** 相册/文件选择器选图入口：张数闸口 → 占位（预览 URL 同步生成保证顺序）→
 *  异步填充 base64（fillSlotBase64）。 */
export const addImageFiles = (
  files: FileList | File[] | null,
  images: LocalImage[],
  setImages: SetImages,
  toast: (msg: string) => void,
): void => {
  if (!files?.length) return;
  const picked = [...files];
  const room = MAX_IMAGES - images.length;
  if (picked.length > room) toast(`最多 ${MAX_IMAGES} 张`);
  const accepted = [...images];
  // 只有原样保留的 gif/webp 按原始字节估算体积闸口；走 canvas 压缩的图
  // 实际产物通常缩到 1/5 以下，是否超限由压缩产出后的 applyB64 复核兜底。
  let passthroughB64 = images.reduce((n, im) => n + (PASSTHROUGH_MIME.test(im.mime) ? im.dataBase64.length : 0), 0);
  let oversized = false;
  for (const f of picked.slice(0, Math.max(0, room))) {
    // 空 type（安卓部分相册/文件选择器返回）放行 —— 走 canvas 解码探测，
    // 真非图片会在 img.onerror 被撤下；明确的非图片类型直接拒绝。
    if (f.type && !f.type.startsWith('image/')) {
      toast('仅支持图片文件');
      continue;
    }
    if (PASSTHROUGH_MIME.test(f.type)) {
      // base64 ≈ 4/3 × 字节；预留余量按 1.4 估算，超限拒绝（服务端硬上限 5MB）。
      if (passthroughB64 + f.size * 1.4 > MAX_IMAGES_BASE64_TOTAL) {
        oversized = true;
        continue;
      }
      passthroughB64 += Math.round(f.size * 1.4);
    }
    // 先占位（预览 URL 同步生成保证顺序），异步填充 base64。
    const slot: LocalImage = { mime: f.type, dataBase64: '', previewUrl: URL.createObjectURL(f) };
    accepted.push(slot);
    fillSlotBase64(slot, f, setImages, toast);
  }
  if (oversized) toast('图片总体积过大');
  setImages(accepted);
};

// ── 历史用户消息图片缓存（内存级）─────────────────────────
// 桌面投影只回传 imageCount，手机端按 messageId 调 session.getUserImages
// 取 data URL 缩略图；缓存按会话隔离，切对话再切回不重复拉取。
const USER_IMAGE_CACHE_MAX = 20;
const userImageCache = new Map<string, Record<string, string[]>>();

export function getCachedUserImages(sessionId: string): Record<string, string[]> | undefined {
  return userImageCache.get(sessionId);
}

export function cacheUserImages(sessionId: string, images: Record<string, string[]>): void {
  const cur = userImageCache.get(sessionId) ?? {};
  const next = { ...cur, ...images };
  userImageCache.set(sessionId, next);
  if (userImageCache.size > USER_IMAGE_CACHE_MAX) {
    const oldest = userImageCache.keys().next().value!;
    userImageCache.delete(oldest);
  }
}
