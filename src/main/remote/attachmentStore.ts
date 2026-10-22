/**
 * attachmentStore — 手机端上传附件的落盘（session.send attachments / cron.save）。
 *
 * base64 载荷 → userData/remote-attachments/<sessionId>/<uuid>[-原名].<ext>。
 * 与桌面附件同语义：历史消息引用稳定路径、不自动删除；目录随会话删除
 * 的清理交给 shadowMaintenance/存储页（与 messages/ 同级，不额外治理）。
 *
 * 校验（类型 / 张数 / 体积）的判据真源是 `@shared/mobileAttachmentPolicy` 的
 * `planAttachments`；本文件只负责把规划结果映射成 RPC 错误（`planRemoteAttachments`）
 * 与纯落盘，唯一的手写处理是文件名安全清洗 —— 落盘名保留用户原始文件名（去 uuid
 * 前缀后即可展示，也让引擎侧按扩展名判定文本/文档类型时不被 `.bin` 兜底吞掉）。
 *
 * 白名单单一真源是 `@shared/mobileAttachmentPolicy`：本文件的 MIME → 扩展名表
 * 由它的「扩展名 → MIME」表**反向派生**，严禁在此另抄一份（两处手写必然漂移，
 * 表现为「能选不能存」或落盘成 .bin）。
 */

import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  attachmentKindFor,
  attachmentMimeForFile,
  displayAttachmentName,
  MOBILE_ATTACHMENT_BASE64_TOTAL_MAX,
  MOBILE_ATTACHMENT_MIME_BY_EXT,
  MOBILE_DOCUMENT_BASE64_MAX,
  MOBILE_DOCUMENT_COUNT_DEFAULT,
  normalizeAttachmentFileName,
  planAttachments,
  isRemoteUploadPath,
  type AttachmentIngestLimits,
  type AttachmentPlanFailureReason,
  type PlannedAttachment,
} from '@shared/mobileAttachmentPolicy';
import {
  imageLimitForEngine,
  MOBILE_IMAGE_BASE64_MAX,
  raceImageLimitForEngines,
  RACE_IMAGE_BASE64_MAX,
  RACE_IMAGE_LIMIT,
} from '@shared/mobileImagePolicy';
import type { RemoteUserAttachment } from '@shared/remote';
import { inlineImageDataUrl, inlineImageMime } from '../engine/attachments';
import { RemoteError } from './deviceRegistry';
import { log } from '../log/logger';

export type { AttachmentIngestLimits } from '@shared/mobileAttachmentPolicy';

const SCOPE = 'remote.attach';

/** session.undo 回传图片的原始字节上限（旧 5MiB base64 桶的 3/4）。 */
export const USER_IMAGE_RETURN_MAX_BYTES = Math.floor(RACE_IMAGE_BASE64_MAX * 3 / 4);

/** mime → 扩展名（反向派生；每个 MIME 取策略表里**首个**扩展名 —— 策略表的
 *  同组顺序即规范扩展名优先序，如 jpg 在 jpeg 前、md 在 markdown 前）。 */
const MIME_EXT: Record<string, string> = (() => {
  const out: Record<string, string> = {};
  for (const [ext, mime] of Object.entries(MOBILE_ATTACHMENT_MIME_BY_EXT)) {
    if (!(mime in out)) out[mime] = ext;
  }
  return out;
})();

/** 落盘原名最大字符数（含扩展名）：过长的文件名在 Windows 上会撞 260 路径上限。 */
const MAX_NAME_CHARS = 80;
/** Windows 保留设备名（带任意扩展名都不可用），命中时前置下划线。 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export interface RemoteAttachmentInput {
  name?: string;
  mime: string;
  dataBase64: string;
}

/**
 * 附件文件名安全清洗（导出供 undo 投影 / 测试共用）：
 * - 基础归一（去目录 / 控制字符 / Windows 非法字符 / 结尾点空格）**走共享单源**
 *   `normalizeAttachmentFileName` —— 分类判据与落盘名必须看到同一个 basename，
 *   否则 `setup.exe ` 会被判成「未知扩展名文档」却落成 `.exe`（deny list 被绕过）；
 * - 保留扩展名，整体截断到 80 字符；Windows 保留设备名前置 `_`。
 */
export function sanitizeAttachmentFileName(raw: string): string {
  const name = normalizeAttachmentFileName(raw);
  if (!name) return '';
  const dot = name.lastIndexOf('.');
  // 点开头的点文件（.env）不把整个名字当扩展名：dot === 0 时按纯文件名处理。
  const ext = dot > 0 && name.length - dot <= 13 ? name.slice(dot) : '';
  const stem = ext ? name.slice(0, dot) : name;
  const reserved = WINDOWS_RESERVED.test(stem);
  const maxStem = Math.max(1, MAX_NAME_CHARS - ext.length - (reserved ? 1 : 0));
  const cutStem = stem.length > maxStem ? stem.slice(0, maxStem) : stem;
  return `${reserved ? '_' : ''}${cutStem}${ext}`;
}

/** 是否手机上传落盘路径 —— 判据真源在共享策略（按目录段，不按子串）。 */
export function isRemoteAttachmentPath(path: string): boolean {
  return isRemoteUploadPath(path);
}

/** 校验失败原因 → RPC 错误（三类拒绝语义必须保持可区分）。 */
function attachmentIngestError(reason: AttachmentPlanFailureReason): RemoteError {
  if (reason === 'params') return new RemoteError(-32602, 'invalid_params: attachments');
  if (reason === 'count') return new RemoteError(-32602, 'invalid_params: too many attachments');
  if (reason === 'bytes') return new RemoteError(-32602, 'attachment_too_large');
  return new RemoteError(-32602, 'invalid_params: attachment');
}

/**
 * 主进程附件接收的规划入口：纯校验（`planAttachments`）→ 失败即抛 RemoteError。
 * 任何拒绝都先于落盘与消息落账；`rpcHandler` 只负责把结果交给 `saveRemoteAttachments`。
 */
export function planRemoteAttachments(
  raw: unknown,
  limits: AttachmentIngestLimits = {},
): PlannedAttachment[] {
  const plan = planAttachments(raw, limits);
  if (!plan.ok) throw attachmentIngestError(plan.reason);
  return plan.items;
}

/** 会话发送类路径（send / goalSet / enqueue / steerQueued）的附件额度：
 *  图片按引擎配额（omp 5 / 其余 10，7MiB），文档按产品额度（10 张 / 10MiB），
 *  合计受整帧硬闸约束。 */
export function sessionAttachmentLimits(engine: string | undefined): AttachmentIngestLimits {
  return {
    imageCount: imageLimitForEngine(engine),
    imageBase64: MOBILE_IMAGE_BASE64_MAX,
    documentCount: MOBILE_DOCUMENT_COUNT_DEFAULT,
    documentBase64: MOBILE_DOCUMENT_BASE64_MAX,
    totalBase64: MOBILE_ATTACHMENT_BASE64_TOTAL_MAX,
  };
}

/** 赛马发令的附件额度：图片按实际收图选手取额度（任一 omp 即 5 张 / 5MiB），
 *  文档按产品额度。 */
export function raceAttachmentLimits(engines: readonly (string | undefined)[]): AttachmentIngestLimits {
  return {
    imageCount: raceImageLimitForEngines(engines),
    imageBase64: RACE_IMAGE_BASE64_MAX,
    documentCount: MOBILE_DOCUMENT_COUNT_DEFAULT,
    documentBase64: MOBILE_DOCUMENT_BASE64_MAX,
    totalBase64: MOBILE_ATTACHMENT_BASE64_TOTAL_MAX,
  };
}

/** 定时任务附件额度：图片沿用旧口径（6 张 / 5MiB，与赛马同值），文档按产品额度。 */
export function cronAttachmentLimits(): AttachmentIngestLimits {
  return {
    imageCount: RACE_IMAGE_LIMIT,
    imageBase64: RACE_IMAGE_BASE64_MAX,
    documentCount: MOBILE_DOCUMENT_COUNT_DEFAULT,
    documentBase64: MOBILE_DOCUMENT_BASE64_MAX,
    totalBase64: MOBILE_ATTACHMENT_BASE64_TOTAL_MAX,
  };
}

/** race.create / race.steer 同时接受旧 `images` 与新 `attachments`：合并成一条载荷
 *  （旧字段在前，无需去重）。非数组（非 undefined/null）按参数错误拒绝 —— 绝不
 *  静默丢掉用户已选的附件。 */
export function mergeAttachmentParams(images: unknown, attachments: unknown): unknown {
  if (images === undefined || images === null) return attachments;
  if (attachments === undefined || attachments === null) return images;
  if (!Array.isArray(images) || !Array.isArray(attachments)) throw new RemoteError(-32602, 'invalid_params: attachments');
  return [...images, ...attachments];
}

/** cron.save 的附件入参拆分：桌面路径字符串原样保留；base64 载荷交给统一接收闸。 */
export interface CronAttachmentInputs {
  paths: string[];
  uploads: unknown[];
}

export function splitCronAttachments(raw: unknown): CronAttachmentInputs {
  if (!Array.isArray(raw)) return { paths: [], uploads: [] };
  const paths: string[] = [];
  const uploads: unknown[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      if (item.trim()) paths.push(item);
      continue;
    }
    if (item && typeof item === 'object') {
      uploads.push(item);
      continue;
    }
    throw new RemoteError(-32602, 'invalid_params: attachment');
  }
  return { paths, uploads };
}

/** session.undo 回填载荷：图片转 data URL；remote-upload 内的非图片文档转 base64。
 *  工作区文件引用不回传（手机端读不了磁盘路径，且不应把工作区文件整份搬进内存）。 */
export interface UndoAttachmentPayload {
  images?: string[];
  documents?: RemoteUserAttachment[];
}

export function collectUndoAttachments(paths: readonly string[] | undefined): UndoAttachmentPayload {
  const images: string[] = [];
  const documents: RemoteUserAttachment[] = [];
  let documentBase64 = 0;
  for (const p of paths ?? []) {
    if (inlineImageMime(p)) {
      // undoToMessage 只截断消息不删附件文件，转 data URL 安全；文件被移动/删除时跳过该图。
      try {
        if (statSync(p).size > USER_IMAGE_RETURN_MAX_BYTES) continue;
        const url = inlineImageDataUrl(p);
        if (url) images.push(url);
      } catch {
        // 保留其它图。
      }
      continue;
    }
    // 非图片上传附件（PDF / Word / 文本…）：只认 remote-upload 目录内的路径 ——
    // 工作区文件引用仍由 fileAttachments 处理。
    if (!isRemoteAttachmentPath(p)) continue;
    try {
      const name = displayAttachmentName(p);
      const mime = attachmentMimeForFile(name);
      // 与接收判据同源：历史版本可能落过未知扩展名的文件（当时允许 MIME 回落），
      // 这类文件回填后会被 documentDraftIssue 判 type 并永久阻断发送 —— 宁可不回填。
      if (attachmentKindFor(mime, name) !== 'document') continue;
      // base64 ≈ 4/3 原始字节：先按体积预判，避免把超大文件整份读进内存。
      const projected = Math.ceil(statSync(p).size / 3) * 4;
      if (documentBase64 + projected > MOBILE_DOCUMENT_BASE64_MAX) continue;
      const dataBase64 = readFileSync(p).toString('base64');
      if (!dataBase64) continue;
      documents.push({ name, mime, dataBase64 });
      documentBase64 += dataBase64.length;
    } catch {
      // 文件被移动/删除时跳过该文档，保留其它。
    }
  }
  return {
    ...(images.length > 0 ? { images } : {}),
    ...(documents.length > 0 ? { documents } : {}),
  };
}

/** 保存一批手机上传附件，返回可进 prompt/announceUser 管线的本地路径。 */
export async function saveRemoteAttachments(
  rootDir: string,
  sessionId: string,
  items: RemoteAttachmentInput[],
): Promise<string[]> {
  if (items.length === 0) return [];
  const dir = join(rootDir, sessionId);
  await mkdir(dir, { recursive: true });
  const started = Date.now();
  // 并行落盘，避免串行 await 把 session.send/enqueue 的应答时间线性拉长
  //（移动端上传附件时仍要等全部写完才敢接单）。
  const paths = await Promise.all(
    items.map(async (item) => {
      const fallbackExt = Object.hasOwn(MIME_EXT, item.mime) ? MIME_EXT[item.mime]! : 'bin';
      const safeName = sanitizeAttachmentFileName(item.name ?? '');
      // 原名自带扩展名就原样保留（`.h` / `.yml` / `.jsonc` 这类细粒度扩展名对
      // 引擎的文本判定有意义，不能被 MIME 的规范扩展名覆盖）；没有才补 MIME 扩展名。
      const hasExt = /\.[a-z0-9]{1,12}$/i.test(safeName) || /^\.[a-z0-9]{1,12}$/i.test(safeName);
      const file = safeName
        ? join(dir, `${randomUUID()}-${hasExt ? safeName : `${safeName}.${fallbackExt}`}`)
        : join(dir, `${randomUUID()}.${fallbackExt}`);
      await writeFile(file, Buffer.from(item.dataBase64, 'base64'));
      return file;
    }),
  );
  log.info(SCOPE, 'attachments saved', { sessionId, count: paths.length, ms: Date.now() - started });
  return paths;
}
