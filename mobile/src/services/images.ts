/**
 * 图片附件公共逻辑 —— SessionPage（主会话）与 SideChatOverlay（分支对话）共用：
 * 选图闸口（张数/体积上限与服务端 rpcHandler 同口径）、canvas 重采样压缩、
 * 发送超时随附件体积缩放、历史用户消息图片的内存级缓存。
 */

import { translate } from '../i18n';
import type { LocalImage } from '../store/remoteStore';
import { haptics } from './haptics';
import { mlog } from '../log/logger';
import {
  attachmentKindFor,
  attachmentMimeForFile,
  normalizeAttachmentFileName,
} from '@shared/mobileAttachmentPolicy';
import { MOBILE_IMAGE_BASE64_MAX, MOBILE_IMAGE_COUNT_DEFAULT } from '@shared/mobileImagePolicy';

/** 可经浏览器 Image + canvas 重采样转码为 image/jpeg 的常见栅格/矢量图片扩展名。 */
const TRANSCODABLE_IMAGE_EXT_RE = /\.(heic|heif|bmp|avif|svg)$/i;

/**
 * 判定文件是否应走图片通道（供「添加文件」自动分流与选图判据共用）：
 * - 共享白名单判为 `'image'`（png/jpg/jpeg/gif/webp，含安卓文件管理器返回空或 octet-stream 的场景）→ true；
 * - 共享白名单判为 `'document'` → false；
 * - 其余：仅放行可由 canvas 转码为 JPEG 的已知图片扩展名，或「无扩展名但浏览器声明 `image/*`」的剪贴板/相册图；
 *   带危险/未知扩展名（如 `.exe`、`.zip`）即使 MIME 被伪报为 `image/*` 也拒绝。
 */
export function isRoutableImageFile(file: Pick<File, 'name' | 'type'>): boolean {
  const cleanName = normalizeAttachmentFileName(file.name);
  const mime = attachmentMimeForFile(cleanName, file.type);
  const kind = attachmentKindFor(mime, cleanName);
  if (kind === 'image') return true;
  if (kind === 'document') return false;
  if (TRANSCODABLE_IMAGE_EXT_RE.test(cleanName)) return true;
  const lastDot = cleanName.lastIndexOf('.');
  const hasExt = lastDot >= 0 && lastDot < cleanName.length - 1;
  return !hasExt && mime.startsWith('image/');
}

/** 选图压缩：jpeg/png/heic 等静态图统一 canvas 重采样为最长边 2048 的 JPEG
 *  （手机原图 2–6MB → 通常 ≤1MB base64）；gif/webp 可能含动画帧，原样保留。
 *  总体积超额时先静默降档（2048/q75 → 1568/q80）；仍超额则保留草稿并阻止发送，
 *  绝不为了塞进预算而撤下用户已选的图。 */
export const IMAGE_MAX_SIDE = 2048;
export const IMAGE_JPEG_QUALITY = 0.9;
/** 静默降档下限：低于此分辨率需要用户确认，本期不自动降（超限改为保留并阻止发送）。 */
export const IMAGE_SILENT_MAX_SIDE = 1568;
export const IMAGE_SILENT_QUALITY = 0.8;
/** 第一档降质（同分辨率，肉眼几乎不可辨）。 */
export const IMAGE_JPEG_QUALITY_LOW = 0.75;
/** gif/webp 可能含动画帧（canvas 只留首帧），原样保留；其余一律 canvas 压缩。 */
export const PASSTHROUGH_MIME = /^image\/(gif|webp)$/;

export type SetImages = (update: LocalImage[] | ((prev: LocalImage[]) => LocalImage[])) => void;

/** 发送类 RPC（session.send / session.goalSet / session.enqueue）超时随**载荷体积**缩放：
 *  保守按有效上行 1Mbps（1MB ≈ 8s）估算传输，基线覆盖桌面处理与回程，上限对齐服务端
 *  nonce 去重 TTL（120s）——固定 15s 会让多图消息在慢上行下确定性超时。
 *
 *  **文本必须一起算**（2026-09-28 补）：发送类文本已无产品级字数上限，一条 100 万字符
 *  的中文正文 ≈3MB UTF-8（按 3 字节/码元保守估），在 1Mbps 上需 ≈24s > 15s 基线 ——
 *  只按附件缩放会让「放开限制」在慢链路上退化成**确定性超时**：气泡被撤 → 本机队列
 *  兜底 → 对账补发时又整帧重传一遍，无限循环。文本与附件同口径计入体积即可根治。
 *  单帧硬上限由 relay ⇄ host 的 32MiB 守着（见 rpcHandler 的 MAX_SEND_TEXT_CHARS），
 *  故这里的 120s 顶只兜住极端体量，正常长文一轮即达。
 *
 *  **已知残留带（次要，未修）**：上行耗时本身 >120s 的文本（≈437 万字符中文，
 *  链路更差时阈值同比下降）撞顶后仍会确定性超时 → 进本机队列补发；而补发周期
 *  （退避 ≤120s + 重传 >105s）会越过服务端 nonce 去重 TTL（`SEND_DEDUPE_TTL_MS`
 *  = 120s），且同链路下 `getMessages` 对账（固定 30s）也超时 → 对账恒失败 →
 *  「仍按原 nonce 补发」每轮执行 → 每 3~5 分钟重复落账一条。该带在放开字数上限
 *  之前不可达。止损靠用户手动删队列项；若要收口，在 `SessionPage` 的补发分支对
 *  「文本估算撞顶且对账从未成功」的项不 sendHead、留待对账成功。 */
export function sendTimeoutMs(
  attachments: { dataBase64: string }[] | undefined,
  baseMs = 15_000,
  text?: string,
): number {
  // 附件沿用既有步进口径（1MB ≈ 8s，整档上取），**不改动既有语义**。
  const attBytes = attachments?.reduce((n, a) => n + a.dataBase64.length, 0) ?? 0;
  const attTerm = Math.ceil(attBytes / 1_000_000) * 8_000;
  // 文本按 1Mbps 线性计入（≈125KB/s）：短消息取整为 0，**不额外加时**（保住
  // 「响应丢失时快速降级本机队列」的既有意图）；长文则按真实体量线性增长。
  // UTF-8 最坏按 3 字节/码元估（BMP 中文；代理对/转义只会更多，宁可多等不误判超时）。
  const textBytes = text ? text.length * 3 : 0;
  const textTerm = Math.floor(textBytes / 125_000) * 1_000;
  return Math.min(120_000, baseMs + attTerm + textTerm);
}

/**
 * 手机端安全可靠唤起系统选择器（图片 / 文档共用底层派发，权威统一入口）：
 *
 * 核心机制与手势保护：
 * 1. 【用户手势凭据保护（Transient User Activation）】：
 *    在 W3C / Blink / WebKit 规范中，唤起文件选择器（input.click()）必须持有
 *    处于激活态的用户手势。而 navigator.vibrate 属于 Consuming API，一旦在唤起前执行
 *    会直接消耗手势凭据，导致紧随其后的 input.click() 被浏览器安全策略静默拦截
 *    （表现为点了震动但不弹相册）。因此必须将选择器唤起置于首行，在最纯净的
 *    手势上下文中立即执行！
 * 2. 【触觉反馈后置】：选择器指令已成功下达浏览器后，再派发 haptics.impact('light')，
 *    绝不抢占/消耗手势凭据。
 * 3. 【单一派发通道：click()，不再走 showPicker()】（2026-10-06 收口，原为隐患）：
 *    `HTMLInputElement.showPicker()` 在 WebKit 上要求并**消耗**瞬时激活
 *    （`HTMLInputElement.cpp` 的 `window->consumeTransientActivation()`，失败即抛
 *    NotAllowedError）；而 `click()` 走 `FileInputType::handleDOMActivateEvent`，
 *    只**检查**手势（`UserGestureIndicator::processingUserGesture()`）而不消耗。
 *    两条通道对同一枚手势凭据的语义不同，混用会让「谁消耗了凭据」变得不可推理 ——
 *    这正是此前那版「先 showPicker、抛错才降级 click」的隐患所在：showPicker 一旦
 *    成功即不再走 click，而它的成功返回**并不构成**「选择器已弹出」的证据
 *    （WebKit 对无 picker 的控件按规范静默 no-op；跨源 iframe 等场景同样可能在
 *    校验手势之后什么也不做），于是失败被静默吞掉、调用方无从回退。
 *    收敛为单一通道后，手势不足这类失败至少是**可观测**的（Blink 会打
 *    console 警告并 return，不会静默假成功）。
 *    **不要**改回双通道：那会把可观测的失败重新变回静默失败。
 * 4. 【状态变更与浮层微延迟】：关闭菜单等后续状态变更通过 setTimeout(..., 30) 延迟执行，
 *    防止同帧触发组件重渲染为浮层挂上 pointer-events: none 或卸载容器，避免与内核
 *    Intent 产生竞争。
 * 5. 【失手留痕】：`input` 为 null（ref 从未挂上）时无法派发，如实记一条 warn。
 *    注意**不要**因 `!input.isConnected` 就跳过派发：脱离文档的 input 仍可能正常
 *    唤起选择器（WebKit 在元素不可见时回退用 `lastInteractionLocation` 作锚点），
 *    提前 return 会凭空造出一个新的静默失败面；此处只记录现场供诊断，照常派发。
 */
export function triggerPickerInput(
  input: HTMLInputElement | null,
  onAfterTrigger?: () => void,
  kind: 'image' | 'document' = 'image',
): void {
  const label = kind === 'image' ? 'image picker' : 'document picker';
  if (!input) {
    mlog.warn('ui.picker', `${label} skipped: no input ref`);
    return;
  }

  // 脱离文档不阻断派发（见 doc 5），但必须留痕：真机复现「点了没反应」时，
  // 这条日志能直接区分「本端 ref 悬空」与「内核层静默忽略」。
  if (!input.isConnected) {
    mlog.warn('ui.picker', `${label} dispatched while input detached from document`);
  }

  // 1. 首要执行：在最纯净的用户手势上下文中直接唤起选择器（唯一通道，见 doc 3）
  try {
    input.click();
  } catch (err) {
    // 现代内核不会因手势不足抛错（静默忽略），故此处只兜真正的异常。
    mlog.error('ui.picker', `${label} click threw`, undefined, err);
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

/** 相册图片选择入口（与文档入口共用 `triggerPickerInput`，纪律完全一致）。 */
export function triggerImagePicker(
  input: HTMLInputElement | null,
  onAfterTrigger?: () => void,
): void {
  triggerPickerInput(input, onAfterTrigger, 'image');
}

/**
 * 体积预算台账：**按批顺序**处理（一次只编码一张），故每张图都能拿到
 * 「之前所有图实际占用多少字节」，从而真正按整批预算决定降档深度。
 * 若改成并发编码，各图只知道自己，会集体选高档位 → 整批超预算被拦。
 */
interface BatchBudget {
  used: number;
  limit: number;
}

/**
 * 单张图编码入列（静态图走 canvas 重采样；gif/webp 原样）。
 *
 * 体积纪律（2026-10 引擎感知改造）：
 * - 静默降档阶梯 2048/q90 → 2048/q75 → 1568/q80，**只在整批预算装不下时才降**
 *   （1568 是用户确认的静默下限，再低会吃掉代码截图的字形）；
 * - 仍装不下则保留最省体积的候选（草稿不丢），由发送前统一判据阻止发送并提示
 *   用户移除或分条 —— 旧实现「撤下该图」会让用户选完的图凭空消失；
 * - 不自动降到 1568 以下，也不为静默档挂角标（静默档视觉无损，挂标=噪音）。
 */
const fillSlotBase64 = (
  slot: LocalImage,
  f: File,
  setImages: SetImages,
  toast: (msg: string) => void,
  budget: BatchBudget,
  done: () => void,
): void => {
  interface Candidate {
    b64: string;
    mime: string;
    dataUrl?: string;
  }
  const commit = (candidates: Candidate[]): void => {
    // 选第一个「连同已占用字节能装进整批预算」的候选；都装不下就取最省体积的
    // 最后一个（保留草稿，交给发送前判据拦）。
    const picked =
      candidates.find((c) => budget.used + c.b64.length <= budget.limit) ?? candidates[candidates.length - 1]!;
    budget.used += picked.b64.length;
    setImages((list) => {
      const finalPreviewUrl = picked.dataUrl || (picked.b64 ? `data:${picked.mime};base64,${picked.b64}` : slot.previewUrl);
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
          ? { ...im, mime: picked.mime, dataBase64: picked.b64, previewUrl: finalPreviewUrl }
          : im,
      );
    });
    done();
  };
  const effectiveMime = slot.mime || attachmentMimeForFile(f.name, f.type);
  const fail = (): void => {
    if (slot.previewUrl.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(slot.previewUrl);
      } catch {
        /* ignore */
      }
    }
    setImages((list) => list.filter((im) => im.previewUrl !== slot.previewUrl));
    toast(translate('imageFormatUnsupported'));
    done();
  };
  if (PASSTHROUGH_MIME.test(effectiveMime)) {
    const reader = new FileReader();
    reader.onload = (): void => {
      const rawUrl = String(reader.result ?? '');
      const b64 = rawUrl.slice(rawUrl.indexOf(',') + 1);
      if (!b64) {
        fail();
        return;
      }
      commit([{ b64, mime: effectiveMime, dataUrl: `data:${effectiveMime};base64,${b64}` }]);
    };
    reader.onerror = fail;
    reader.readAsDataURL(f);
    return;
  }
  const img = new Image();
  img.onload = (): void => {
    try {
      const encode = (maxSide: number, quality: number): Candidate => {
        const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('no 2d ctx');
        // PNG 透明区域先压白底，转 JPEG 后不会变黑。
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        return { b64: dataUrl.slice(dataUrl.indexOf(',') + 1), mime: 'image/jpeg', dataUrl };
      };
      const fits = (c: Candidate): boolean => budget.used + c.b64.length <= budget.limit;
      const ladder: Candidate[] = [encode(IMAGE_MAX_SIDE, IMAGE_JPEG_QUALITY)];
      if (!fits(ladder[ladder.length - 1]!)) ladder.push(encode(IMAGE_MAX_SIDE, IMAGE_JPEG_QUALITY_LOW));
      if (!fits(ladder[ladder.length - 1]!)) ladder.push(encode(IMAGE_SILENT_MAX_SIDE, IMAGE_SILENT_QUALITY));
      commit(ladder);
    } catch {
      fail();
    }
  };
  img.onerror = (): void => {
    // 仅服务端白名单内的标准图片（png/jpeg/gif/webp）允许降级直读原字节；
    // heic/bmp 等非白名单格式若浏览器无法解码转成 JPEG，原字节会被主进程拒收或污染会话，必须直接撤下提示。
    if (attachmentKindFor(effectiveMime, f.name) !== 'image') {
      fail();
      return;
    }
    const reader = new FileReader();
    reader.onload = (): void => {
      const rawUrl = String(reader.result ?? '');
      const mime = effectiveMime || 'image/jpeg';
      const b64 = rawUrl.slice(rawUrl.indexOf(',') + 1);
      if (b64) {
        commit([{ b64, mime, dataUrl: `data:${mime};base64,${b64}` }]);
        return;
      }
      fail();
    };
    reader.onerror = fail;
    reader.readAsDataURL(f);
  };
  img.src = slot.previewUrl;
};

/** 相册/文件选择器选图入口：张数闸口 → 占位（预览 URL 同步生成保证顺序）→
 *  按批顺序编码（fillSlotBase64，见其体积纪律）。 */
export const addImageFiles = (
  files: FileList | File[] | null,
  images: LocalImage[],
  setImages: SetImages,
  toast: (msg: string) => void,
  options: { limit?: number; byteLimit?: number } = {},
): void => {
  if (!files?.length) return;
  const limit = options.limit ?? MOBILE_IMAGE_COUNT_DEFAULT;
  const byteLimit = options.byteLimit ?? MOBILE_IMAGE_BASE64_MAX;
  const picked = [...files];
  const room = limit - images.length;
  if (picked.length > room) toast(translate('imgMaxCount', { n: limit }));
  const accepted = [...images];
  const pending: { slot: LocalImage; file: File }[] = [];
  let passthroughB64 = images.reduce((n, im) => n + (PASSTHROUGH_MIME.test(im.mime) ? im.dataBase64.length : 0), 0);
  let oversized = false;
  for (const f of picked.slice(0, Math.max(0, room))) {
    const effectiveMime = attachmentMimeForFile(f.name, f.type);
    // 空 MIME（安卓部分相册/文件选择器对 heic 等返回空串或 octet-stream）放行走 canvas 解码探测，
    // 真非图片会在 img.onerror 被撤下；明确的非图片类型直接拒绝。
    if (effectiveMime && !effectiveMime.startsWith('image/')) {
      toast(translate('imageOnlyFiles'));
      continue;
    }
    if (PASSTHROUGH_MIME.test(effectiveMime)) {
      // base64 ≈ 4/3 × 字节；预留余量按 1.4 估算。
      // 超限**不撤图**（旧实现 continue 会让用户选的图凭空消失）：仍入草稿，
      // 由发送前统一判据阻止发送并提示移除/分条。
      if (passthroughB64 + f.size * 1.4 > byteLimit) oversized = true;
      else passthroughB64 += Math.round(f.size * 1.4);
    }
    // 先占位（预览 URL 同步生成保证顺序），编码按批顺序随后进行。
    const slot: LocalImage = { mime: effectiveMime, dataBase64: '', previewUrl: URL.createObjectURL(f) };
    accepted.push(slot);
    pending.push({ slot, file: f });
  }
  if (oversized) toast(translate('imagesTooLarge'));
  setImages(accepted);
  // 已编码草稿的真实占用 = 整批预算的起点；逐张顺序编码使每张都能看到前序实际占用。
  const budget: BatchBudget = {
    used: images.reduce((n, im) => n + im.dataBase64.length, 0),
    limit: byteLimit,
  };
  let index = 0;
  const next = (): void => {
    if (index >= pending.length) return;
    const item = pending[index]!;
    index += 1;
    fillSlotBase64(item.slot, item.file, setImages, toast, budget, next);
  };
  next();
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
