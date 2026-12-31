/**
 * attachments — 手机端非图片附件（PDF / Office / 文本 / 代码）的选择与读取。
 *
 * 与 images.ts 的分工：图片走 canvas 压缩与图片通道；文档**不压缩、不改 MIME**，
 * 原字节读成 base64 直传（服务端统一校验并落盘）。两者共用同一条选择器派发纪律
 * （`triggerPickerInput`：`click()` 单一通道、派发先于触觉反馈，契约 358）。
 *
 * 判据唯一真源：`@shared/mobileAttachmentPolicy`（类型白名单 / 张数 / 单文件与
 * 合计体积）。本文件只做「选择 → 占位 → 读取 → 原位替换」，不另写任何额度常量。
 */

import {
  attachmentKindFor,
  attachmentMimeForFile,
  documentDraftIssue,
  MOBILE_ATTACHMENT_BASE64_TOTAL_MAX,
  MOBILE_ATTACHMENT_MIME_BY_EXT,
  MOBILE_DOCUMENT_BASE64_MAX,
  MOBILE_DOCUMENT_COUNT_DEFAULT,
  MOBILE_DOCUMENT_EXTENSIONS,
  MOBILE_DOCUMENT_SINGLE_MAX_BYTES,
  type AttachmentDraftIssue,
} from '@shared/mobileAttachmentPolicy';
import { translate } from '../i18n';
import type { RemoteUserAttachment } from '../rpc/protocol';
import type { DraftDocument, LocalImage } from '../store/remoteStore';
import { addImageFiles, isRoutableImageFile, triggerPickerInput, type SetImages } from './images';

/** 「添加文件」入口选中图片时的自动分流目标（复用图片压缩与引擎感知图片配额通道）。 */
export interface ImageRouteTarget {
  images: LocalImage[];
  setImages: SetImages;
  limit?: number;
  byteLimit?: number;
}

/** 发送前判据（转发共享策略，UI 只从这里取，避免端内再写一份）。 */
export { attachmentDraftIssue, documentDraftIssue } from '@shared/mobileAttachmentPolicy';

/**
 * 文件选择器 accept 串：**只由共享表的 MIME 派生，禁止出现扩展名 token**。
 *
 * 为什么不能用 `.ts,.md,...` 这种扩展名列表（真机报障「点添加文件只弹出录像 /
 * 照片和视频」）：Chromium 会把 accept 里的扩展名按内置 MIME 表映射，其中
 * **`.ts` → `video/mp2t`**；accept 一旦包含媒体类型，Android 的 Intent 解析就把
 * 整个选择器判成媒体来源，直接弹系统 Photo Picker（相机 / 相册），文件选择器根本
 * 不出现。同一张表里 `.py/.go/.rs` 等还会映射出五花八门的非标准类型。
 *
 * 改用「显式 MIME + `text/*`」：全部非 image / video，系统只会走文档选择器；
 * 类型白名单仍由 `attachmentKindFor` 在 `onChange` 之后兜底（选到不支持的类型
 * 会 toast 拒绝，不会静默收下）。代价：`.ts` 源码在 Android 上被系统标成视频，
 * 文档选择器里可能置灰 —— 这是平台映射问题，不能靠把 `video/mp2t` 写回 accept
 * 解决（那会把相册选择器重新引回来）。
 */
export const DRAFT_DOCUMENT_ACCEPT = [
  'text/*',
  ...new Set(
    MOBILE_DOCUMENT_EXTENSIONS.map((ext) => MOBILE_ATTACHMENT_MIME_BY_EXT[ext]!).filter(
      (mime) => !mime.startsWith('image/') && !mime.startsWith('video/') && !mime.startsWith('text/'),
    ),
  ),
].join(',');

export type SetDocuments = (
  update: DraftDocument[] | ((prev: DraftDocument[]) => DraftDocument[]),
) => void;

/** 草稿稳定键：优先 crypto.randomUUID（与落盘 uuid 同源），无则退化为时间戳+序号。 */
let documentKeySeq = 0;
function newDocumentKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  documentKeySeq += 1;
  return `${Date.now().toString(36)}-${documentKeySeq}`;
}

/**
 * 唤起系统文件选择器（文档通道）：与 `triggerImagePicker` 完全同纪律 ——
 * 复用 `triggerPickerInput` 的底层派发，保持 click() 单一通道与「派发先于触觉」。
 */
export function triggerDocumentPicker(input: HTMLInputElement | null, onAfterTrigger?: () => void): void {
  triggerPickerInput(input, onAfterTrigger, 'document');
}

/** 草稿 → RPC 载荷（name/mime/dataBase64；不含本地 key/size）。 */
export function draftDocumentsToPayload(docs: readonly DraftDocument[]): RemoteUserAttachment[] {
  return docs.map((doc) => ({ name: doc.name, mime: doc.mime, dataBase64: doc.dataBase64 }));
}

/** 单个文件读取：成功后原位替换占位项；失败/空内容移除该占位并提示。 */
function readDocument(
  file: File,
  key: string,
  setDocs: SetDocuments,
  toast: (msg: string) => void,
  done: () => void,
): void {
  const fail = (): void => {
    setDocs((prev) => prev.filter((doc) => doc.key !== key));
    toast(translate('attachmentReadFailed'));
    done();
  };
  const reader = new FileReader();
  reader.onload = (): void => {
    const dataUrl = String(reader.result ?? '');
    const comma = dataUrl.indexOf(',');
    const dataBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : '';
    if (!dataBase64) {
      fail();
      return;
    }
    setDocs((prev) => prev.map((doc) => (doc.key === key ? { ...doc, dataBase64 } : doc)));
    done();
  };
  reader.onerror = fail;
  reader.readAsDataURL(file);
}

/**
 * 文件选择结果入草稿（与 `addImageFiles` 同构）：
 * 1. 类型白名单（共享策略 `attachmentKindFor`）→ 不支持的类型逐个提示并跳过；
 * 2. 张数（默认 10）/ 单文件 8MiB / 合计 base64 10MiB 判据，超限提示后跳过；
 * 3. 先同步插入 `dataBase64: ''` 占位（UI 立即显示「处理中」），再**顺序**读取，
 *    完成后原位替换；读取失败移除该占位并提示（绝不留下永远处理中的幽灵项）。
 *
 * 为什么不并发读：大文档同时驻留多份 base64 会瞬时顶高内存（移动端易被系统杀后台）。
 */
export function addDocumentFiles(
  files: FileList | File[] | null,
  docs: DraftDocument[],
  setDocs: SetDocuments,
  toast: (msg: string) => void,
  options: {
    limit?: number;
    byteLimit?: number;
    singleMaxBytes?: number;
    imageTarget?: ImageRouteTarget;
  } = {},
): void {
  if (!files?.length) return;
  const allPicked = [...files];
  let picked = allPicked;
  if (options.imageTarget) {
    const imageFiles: File[] = [];
    const nonImageFiles: File[] = [];
    for (const file of allPicked) {
      if (isRoutableImageFile(file)) imageFiles.push(file);
      else nonImageFiles.push(file);
    }
    if (imageFiles.length > 0) {
      const { images, setImages, limit: imageLimit, byteLimit: imageByteLimit } = options.imageTarget;
      addImageFiles(imageFiles, images, setImages, toast, {
        ...(imageLimit !== undefined ? { limit: imageLimit } : {}),
        ...(imageByteLimit !== undefined ? { byteLimit: imageByteLimit } : {}),
      });
    }
    if (nonImageFiles.length === 0) return;
    picked = nonImageFiles;
  }
  const limit = options.limit ?? MOBILE_DOCUMENT_COUNT_DEFAULT;
  const byteLimit = options.byteLimit ?? MOBILE_DOCUMENT_BASE64_MAX;
  const singleMax = options.singleMaxBytes ?? MOBILE_DOCUMENT_SINGLE_MAX_BYTES;
  const room = Math.max(0, limit - docs.length);
  if (room === 0) {
    toast(translate('attachmentCountLimit', { n: limit }));
    return;
  }
  if (picked.length > room) toast(translate('attachmentCountLimit', { n: limit }));

  // base64 ≈ 4/3 原始字节，按 1.4 倍预判总量（与 images.ts 的估算口径一致）。
  let used = docs.reduce((sum, doc) => sum + doc.dataBase64.length, 0);
  const accepted: Array<{ doc: DraftDocument; file: File }> = [];
  for (const file of picked.slice(0, room)) {
    const name = file.name || 'file';
    const mime = attachmentMimeForFile(name, file.type);
    if (attachmentKindFor(mime, name) !== 'document') {
      toast(translate('attachmentTypeUnsupported'));
      continue;
    }
    if (file.size > singleMax) {
      toast(translate('attachmentTooLarge'));
      continue;
    }
    const projected = Math.ceil(file.size * 1.4);
    if (used + projected > byteLimit) {
      toast(translate('attachmentTooLarge'));
      continue;
    }
    used += projected;
    accepted.push({ doc: { key: newDocumentKey(), name, mime, size: file.size, dataBase64: '' }, file });
  }
  if (accepted.length === 0) return;

  // 先全部占位（顺序稳定），再逐个读取替换。
  setDocs((prev) => [...prev, ...accepted.map((entry) => entry.doc)]);
  let index = 0;
  const next = (): void => {
    const entry = accepted[index];
    index += 1;
    if (!entry) return;
    readDocument(entry.file, entry.doc.key, setDocs, toast, next);
  };
  next();
}

/**
 * 文档草稿发送前判据 → 用户文案（四个出口逐一分流，不把类型错误说成体积错误）。
 * `documentDraftIssue` 的返回值是共享策略的稳定联合类型，文案只在这里映射一次。
 */
export function documentIssueText(issue: AttachmentDraftIssue): string {
  if (issue === 'processing') return translate('attachmentProcessing');
  if (issue === 'count') return translate('attachmentCountLimit', { n: MOBILE_DOCUMENT_COUNT_DEFAULT });
  if (issue === 'bytes') return translate('attachmentTooLarge');
  return translate('attachmentTypeUnsupported');
}

/** 按 identity 去重追加草稿项：保留现有项在前，重复项不重复入草稿。 */
export function appendUniqueDraftItems<T>(
  current: readonly T[],
  incoming: readonly T[],
  identity: (item: T) => string,
): T[] {
  const seen = new Set(current.map(identity));
  const appended = incoming.filter((item) => {
    const key = identity(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return [...current, ...appended];
}

/**
 * 队列补发 / 撤销回填：`RemoteUserAttachment` → 输入框草稿。
 *
 * `size` 由 base64 字符数**精确反算**（4 字符 = 3 字节，减去 `=` 填充），
 * 不猜、也不留 0 —— 否则 chip 会显示错误的体积或干脆不显示体积。
 */
export function draftDocumentsFromPayload(
  attachments: readonly RemoteUserAttachment[],
): DraftDocument[] {
  return attachments.map((att, i) => {
    const base64 = att.dataBase64;
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    return {
      key: newDocumentKey(),
      name: att.name ?? `attachment-${i + 1}`,
      mime: att.mime,
      size: Math.max(0, Math.floor((base64.length * 3) / 4) - padding),
      dataBase64: base64,
    };
  });
}

/**
 * 图片 + 文档合并上送载荷（图片在前、文档在后）。
 *
 * 服务端按类型分桶校验（图片额度按引擎、文档按产品额度），客户端**只合并**
 * 不重排额度判定：`imageDraftIssue` 只喂图片，`documentDraftIssue` 只喂文档，
 * 合并数组只用于 `attachments` 载荷与 `sendTimeoutMs` 的传输体量估算。
 */
export function mergeAttachmentPayload(
  images: readonly { mime: string; dataBase64: string }[] | undefined,
  docs: readonly RemoteUserAttachment[] | undefined,
): RemoteUserAttachment[] | undefined {
  const merged: RemoteUserAttachment[] = [
    ...(images ?? []).map((im, i) => ({ name: `photo-${i + 1}`, mime: im.mime, dataBase64: im.dataBase64 })),
    ...(docs ?? []),
  ];
  return merged.length > 0 ? merged : undefined;
}

/**
 * 发送类 RPC 的附件拒绝语义 → 用户文案。
 *
 * 服务端三类拒绝必须可区分（契约 348）：张数超限、体积超限、类型不支持。
 * 此前一律落到「图片过大或格式不支持」，带文档发送时会把「文档类型不支持」
 * 说成图片问题 —— 用户会去删图片，而真正该删的是那份文档。
 */
export function attachmentSendErrorMessage(message: string): string {
  if (message.includes('too many attachments')) return translate('attachmentCountExceeded');
  if (message.includes('attachment_too_large')) return translate('attachmentTooLarge');
  return translate('attachmentTypeUnsupported');
}

/**
 * 发送前文档闸口：有问题时按 `silent` 决定是否 toast，并返回「必须中止发送」。
 * 返回 true 时调用方**绝不清空草稿、绝不创建乐观气泡**（与图片判据同语义）。
 */
export function blockOnDocumentIssue(
  docs: readonly RemoteUserAttachment[] | undefined,
  toast: (msg: string) => void,
  silent = false,
): boolean {
  const issue = documentDraftIssue(docs ?? []);
  if (!issue) return false;
  if (!silent) toast(documentIssueText(issue));
  return true;
}

/**
 * 图片 + 文档的**合计** base64 判据（服务端 `totalBase64` 的客户端同源闸）。
 *
 * 图片与文档各自有独立额度（7MiB / 10MiB），但整帧还有 16MiB 合计上限；
 * 只在分桶判据里放行会让「6.5MiB 图 + 10MiB 文档」这类草稿通过客户端、在完整
 * 上传后被服务端 `attachment_too_large` 拒绝。所有发送入口在清空草稿前调用。
 */
export function attachmentTotalIssue(
  images: readonly { dataBase64: string }[] | undefined,
  docs: readonly { dataBase64: string }[] | undefined,
): 'bytes' | undefined {
  const total = [...(images ?? []), ...(docs ?? [])].reduce((sum, item) => sum + item.dataBase64.length, 0);
  return total > MOBILE_ATTACHMENT_BASE64_TOTAL_MAX ? 'bytes' : undefined;
}

/** 合计超限的统一发送前闸口：命中时 toast 并返回 true（调用方必须中止发送、保留草稿）。 */
export function blockOnAttachmentTotal(
  images: readonly { dataBase64: string }[] | undefined,
  docs: readonly { dataBase64: string }[] | undefined,
  toast: (msg: string) => void,
): boolean {
  if (!attachmentTotalIssue(images, docs)) return false;
  toast(translate('attachmentTooLarge'));
  return true;
}
