/**
 * mobileAttachmentPolicy — 手机端非图片附件（文档 / 文本 / 代码）的类型与配额判据
 * （跨端单一真源，零平台依赖）。
 *
 * 为什么单独成文件而不塞进 `mobileImagePolicy`：图片与文档的**额度语义不同** ——
 * 图片额度是「引擎感知」的（omp 整请求 5 张、其余 10 张），文档额度是产品侧统一
 * 10 张 / 10 MiB；且图片走压缩降档、文档一律原样读取。两者共用「base64 字符数」
 * 这一体积口径，但判据与预算不同，混在一处会让「改图片额度顺手改坏文档额度」。
 *
 * 口径边界（与服务端 `rpcHandler.ingestAttachments` 完全同源，勿在任一端再抄一份）：
 * - 张数 / 体积一律按**产品额度**，不是「模型一定能读这么多」的承诺；
 * - 体积按 **base64 字符数**计量（与 ingestAttachments 的逐项累加同口径）；
 * - 图片 + 文档的合计上限 16 MiB，低于 relay ⇄ host 的 32 MiB 解压后整帧硬闸
 *   （`relayLeg.maxPayload` ⇄ `relay.js` MAX_PAYLOAD），留足文本与 JSON 信封余量；
 * - 非图片附件**不走图片压缩**：原字节读成 base64 直传，GIF/WebP 仍归图片通道。
 */

import { FILE_CHIP_IMAGE_RE } from './fileChips';
import { MOBILE_IMAGE_COUNT_DEFAULT, RACE_IMAGE_BASE64_MAX, RACE_IMAGE_LIMIT } from './mobileImagePolicy';

export type MobileAttachmentKind = 'image' | 'document';

/** 单条消息的文档张数默认额度（会话 / 赛马 / 定时任务共用）。 */
export const MOBILE_DOCUMENT_COUNT_DEFAULT = 10;
/** 单个文档的**原始字节**上限（8 MiB）：选择时先拦，避免把 30 MB 的 PDF 读进内存再拒。 */
export const MOBILE_DOCUMENT_SINGLE_MAX_BYTES = 8 * 1024 * 1024;
/** 文档 base64 合计上限（10 MiB 字符数，与服务端 documentBase64 同口径）。 */
export const MOBILE_DOCUMENT_BASE64_MAX = 10 * 1024 * 1024;
/** 单条消息「图片 + 文档」base64 合计上限（16 MiB）；低于 relay 32 MiB 整帧硬闸。 */
export const MOBILE_ATTACHMENT_BASE64_TOTAL_MAX = 16 * 1024 * 1024;

/**
 * 扩展名 → 规范 MIME（**单一真源**：文档白名单、MIME 归一、落盘扩展名反向表都从这里派生）。
 *
 * 顺序有语义：`attachmentStore` 反向建 MIME → 扩展名时取**首个**出现的扩展名，
 * 故每个 MIME 组的规范扩展名必须排在该组最前（如 `jpg` 在 `jpeg` 前、`md` 在
 * `markdown` 前、`yaml` 在 `yml` 前）。图片扩展名排最前，保证既有图片落盘行为不变。
 *
 * 只收录**可读的文档 / 文本 / 代码**；可执行文件与任意二进制不在白名单内
 * （另见 `DENIED_EXTENSIONS`：即使浏览器把 `.exe` 报成 text/plain 也拒绝）。
 */
export const MOBILE_ATTACHMENT_MIME_BY_EXT: Readonly<Record<string, string>> = {
  // 图片（既有通道；GIF/WebP 仍走图片压缩旁路）
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  // PDF / Office
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  // 文本 / 标记 / 数据
  txt: 'text/plain',
  log: 'text/plain',
  ini: 'text/plain',
  cfg: 'text/plain',
  conf: 'text/plain',
  env: 'text/plain',
  ps1: 'text/plain',
  bat: 'text/plain',
  cmd: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  jsonc: 'application/json',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  html: 'text/html',
  htm: 'text/html',
  // 代码
  ts: 'text/typescript',
  tsx: 'text/typescript',
  js: 'text/javascript',
  jsx: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  py: 'text/x-python',
  go: 'text/x-go',
  rs: 'text/x-rust',
  java: 'text/x-java',
  kt: 'text/x-kotlin',
  kts: 'text/x-kotlin',
  c: 'text/x-c',
  h: 'text/x-c',
  cc: 'text/x-c++',
  cpp: 'text/x-c++',
  hpp: 'text/x-c++',
  cs: 'text/x-csharp',
  rb: 'text/x-ruby',
  php: 'text/x-php',
  sh: 'text/x-shellscript',
  bash: 'text/x-shellscript',
  zsh: 'text/x-shellscript',
  sql: 'application/sql',
  toml: 'application/toml',
};

/** 允许的文档扩展名（大小写不敏感；从 MIME 表派生，单一真源）。 */
export const MOBILE_DOCUMENT_EXTENSIONS: readonly string[] = Object.keys(MOBILE_ATTACHMENT_MIME_BY_EXT).filter(
  (ext) => !MOBILE_ATTACHMENT_MIME_BY_EXT[ext]!.startsWith('image/'),
);

/** 图片 MIME 白名单（与 `@shared/fileChips` 的 FILE_CHIP_IMAGE_RE 同集合）。 */
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** 允许的文档 MIME 集合（从扩展名表派生，杜绝两处手写漂移）。 */
const DOCUMENT_MIMES = new Set(
  Object.values(MOBILE_ATTACHMENT_MIME_BY_EXT).filter((mime) => !IMAGE_MIMES.has(mime)),
);

/**
 * 可执行 / 任意二进制的扩展名黑名单。
 *
 * 为什么白名单之外还要黑名单：部分安卓文件选择器对未知文件只给 `text/plain`，
 * 光看 MIME 会把 `setup.exe` 当文本收下。文件本身不会被本程序执行，但它会作为
 * 附件路径进引擎上下文 —— 这类载荷没有正当的「文档」用途，宁可显式拒绝。
 */
const DENIED_EXTENSIONS = new Set([
  'exe', 'dll', 'so', 'dylib', 'msi', 'com', 'scr', 'cpl', 'sys', 'drv',
  'apk', 'ipa', 'deb', 'rpm', 'jar', 'class', 'wasm', 'bin', 'iso', 'dmg', 'pkg',
  'vbs', 'lnk', 'hta', 'jse', 'wsf', 'wsh', 'msc',
]);

/** 去掉 MIME 参数并小写；空串 / `application/octet-stream` 归一为「无信息」。 */
function normalizeMime(raw: string | undefined): string {
  if (!raw) return '';
  const value = raw.split(';')[0]!.trim().toLowerCase();
  return value === 'application/octet-stream' ? '' : value;
}

/**
 * 附件文件名的**基础**安全归一（分类与落盘共用，杜绝「判类看原名、落盘看清洗名」）：
 * - 只取最后一段（正反斜杠都当分隔符），杜绝 `../` 逃逸；
 * - 去掉控制字符与 Windows 非法字符 `<>:"|?*`；
 * - trim 并去掉结尾的点与空格（Windows 会静默截断，`setup.exe ` 实际落成 `setup.exe`）；
 * - 全点文件名归一为空。
 *
 * 落盘侧的 80 字符截断与 Windows 保留设备名仍在 `attachmentStore.sanitizeAttachmentFileName`
 * （在归一结果之上追加，扩展名不会因此漂移）。
 *
 * 为什么必须共享：分类若按原始名算扩展名，`setup.exe ` / `setup.ex<e` 会判成
 * 未知扩展名并按浏览器 MIME 收下，而落盘清洗后却是 `.exe` —— deny list 被绕过，
 * 可执行文件以附件路径进引擎上下文。反向亦然：`report.pdf ` 会被误判未知类型而拒收。
 */
export function normalizeAttachmentFileName(raw: string | undefined): string {
  if (!raw) return '';
  let name = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  name = name
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '')
    .trim()
    .replace(/[. ]+$/g, '');
  return !name || /^\.+$/.test(name) ? '' : name;
}

/** 文件名的扩展名（小写、无点）；支持 `.env` 这类点开头文件名，其余未知返回 ''。
 *  基于 `normalizeAttachmentFileName` 归一后的 basename —— 与落盘名看到同一个名字。 */
function attachmentExtOf(name: string | undefined): string {
  const base = normalizeAttachmentFileName(name);
  if (!base) return '';
  const dot = base.lastIndexOf('.');
  if (dot < 0 || dot === base.length - 1) return '';
  // `.env`：点开头且没有第二个点 → 整个后缀就是扩展名（点文件是常见配置载体）。
  if (dot === 0 && base.indexOf('.', 1) < 0) return base.slice(1).toLowerCase();
  return dot === 0 ? '' : base.slice(dot + 1).toLowerCase();
}

/**
 * 归一出文件的实际 MIME：
 * - 扩展名在白名单内 → 一律取**扩展名对应的规范 MIME**（安卓常把 PDF 报成
 *   `application/octet-stream` 甚至空串，按扩展名归一才能稳定判类与落盘）；
 * - 扩展名未知 → 保留浏览器声明的 MIME（去掉参数），空 / octet-stream 归一为 ''。
 *
 * 注意：MIME 归一**不构成接收许可** —— 有扩展名但不在白名单时，`attachmentKindFor`
 * 一律拒绝（见下），MIME 只用于「无扩展名」文件的判类回退。
 */
/** 白名单表的 own-property 查表：扩展名来自用户可控文件名，普通 `obj[ext]` 会让
 *  `constructor` / `__proto__` 命中原型链上的键（返回函数/对象而非 MIME 字符串），
 *  从而绕过白名单。所有从文件名派生 key 的查表都必须走这里。 */
function lookupMimeByExt(ext: string): string | undefined {
  return Object.hasOwn(MOBILE_ATTACHMENT_MIME_BY_EXT, ext)
    ? MOBILE_ATTACHMENT_MIME_BY_EXT[ext]
    : undefined;
}

export function attachmentMimeForFile(name: string, browserMime?: string): string {
  const byExt = lookupMimeByExt(attachmentExtOf(name));
  if (byExt) return byExt;
  return normalizeMime(browserMime);
}

/**
 * 附件类别判定（图片 / 文档 / 拒绝）：
 * - 扩展名可识别时**扩展名优先**（用户看到的文件名与落盘名一致，避免「名字是 .pdf
 *   却被当图片」这类错位）；可执行扩展名即使 MIME 被声明成文本也拒绝；
 * - **有扩展名但不在白名单 / deny list → null**（规格 §1.1：未知扩展名一律拒绝）。
 *   安卓选择器常把 `.zip` / `.mp4` 报成 `text/plain`，若继续按 MIME 回落，任意二进制
 *   都会被当文档收下，白名单边界失效；
 * - **无扩展名**（旧客户端图片名 `photo-1`、无后缀文本）才按浏览器 MIME 回落；
 * - 两者都无法识别 → null。
 */
export function attachmentKindFor(mime: string, name?: string): MobileAttachmentKind | null {
  const ext = attachmentExtOf(name);
  if (ext) {
    if (DENIED_EXTENSIONS.has(ext)) return null;
    const byExt = lookupMimeByExt(ext);
    if (!byExt) return null;
    return IMAGE_MIMES.has(byExt) ? 'image' : 'document';
  }
  const normalized = normalizeMime(mime);
  if (!normalized) return null;
  if (IMAGE_MIMES.has(normalized)) return 'image';
  if (DOCUMENT_MIMES.has(normalized)) return 'document';
  return null;
}

/** 是否允许作为文档接收（`attachmentKindFor === 'document'` 的语义别名）。 */
export function isAllowedDocumentMime(mime: string, name?: string): boolean {
  return attachmentKindFor(mime, name) === 'document';
}

/**
 * 主进程附件接收额度（图片 / 文档**分桶**计量，另有一道合计上限）。
 *
 * 调用方按路径给额度（会话按引擎图片配额、赛马按收图选手、cron 按旧口径），
 * 判据本身只在 `planAttachments` 里实现一次 —— 手机端草稿判据与服务端接收
 * 共用同一张白名单与同一套体积口径。
 */
export interface AttachmentIngestLimits {
  imageCount?: number;
  imageBase64?: number;
  documentCount?: number;
  documentBase64?: number;
  /** 图片 + 文档 base64 合计（低于 relay ⇄ host 的 32MiB 整帧硬闸）。 */
  totalBase64?: number;
}

/** 校验通过后的接收项（mime 已按扩展名归一）。 */
export interface PlannedAttachment {
  name?: string;
  mime: string;
  dataBase64: string;
}

export type AttachmentPlanFailureReason = 'params' | 'type' | 'count' | 'bytes';
export type AttachmentPlanResult =
  | { ok: true; items: PlannedAttachment[] }
  | { ok: false; reason: AttachmentPlanFailureReason };

/**
 * 主进程附件接收的**唯一**校验/计量实现（纯函数，无 IO）：
 * - 逐项归一 MIME → 判类（图片 / 文档 / 拒绝）；
 * - 图片与文档分别累计张数与 base64，再查合计上限；
 * - 任何拒绝都在落盘与消息落账**之前**返回（调用方只做错误码映射）。
 *
 * 缺省额度沿用旧口径（图片 6 张 / 5MiB，与赛马同值）；文档缺省 10 张 / 10MiB。
 * 所有既有调用方都会显式传额度，缺省值只是防未来调用点静默放大额度。
 */
export function planAttachments(
  raw: unknown,
  limits: AttachmentIngestLimits = {},
): AttachmentPlanResult {
  if (raw === undefined || raw === null) return { ok: true, items: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: 'params' };
  const imageCountLimit = limits.imageCount ?? RACE_IMAGE_LIMIT;
  const imageBase64Limit = limits.imageBase64 ?? RACE_IMAGE_BASE64_MAX;
  const documentCountLimit = limits.documentCount ?? MOBILE_DOCUMENT_COUNT_DEFAULT;
  const documentBase64Limit = limits.documentBase64 ?? MOBILE_DOCUMENT_BASE64_MAX;
  const totalBase64Limit = limits.totalBase64 ?? MOBILE_ATTACHMENT_BASE64_TOTAL_MAX;

  let imageCount = 0;
  let documentCount = 0;
  let imageBase64 = 0;
  let documentBase64 = 0;
  const items: PlannedAttachment[] = [];
  for (const it of raw) {
    const obj = it && typeof it === 'object' ? (it as Record<string, unknown>) : {};
    const name = typeof obj.name === 'string' ? obj.name : undefined;
    const rawMime = typeof obj.mime === 'string' ? obj.mime : '';
    const data = typeof obj.dataBase64 === 'string' ? obj.dataBase64 : '';
    // 归一后的 MIME + 类别：扩展名优先、空/octet-stream 按扩展名兜底（共享策略单源）。
    const mime = attachmentMimeForFile(name ?? '', rawMime);
    const kind = attachmentKindFor(mime, name);
    if (!kind || !data) return { ok: false, reason: 'type' };
    if (kind === 'image') {
      imageCount += 1;
      imageBase64 += data.length;
      if (imageCount > imageCountLimit) return { ok: false, reason: 'count' };
      if (imageBase64 > imageBase64Limit) return { ok: false, reason: 'bytes' };
    } else {
      documentCount += 1;
      documentBase64 += data.length;
      if (documentCount > documentCountLimit) return { ok: false, reason: 'count' };
      if (documentBase64 > documentBase64Limit) return { ok: false, reason: 'bytes' };
    }
    if (imageBase64 + documentBase64 > totalBase64Limit) return { ok: false, reason: 'bytes' };
    items.push({ ...(name ? { name } : {}), mime, dataBase64: data });
  }
  return { ok: true, items };
}

export type AttachmentDraftIssue = 'count' | 'processing' | 'bytes' | 'type';

/** 草稿项的最小结构：`mime` / `name` 可选，用于识别「恢复回来的脏草稿」。 */
interface DraftLike {
  dataBase64: string;
  mime?: string;
  name?: string;
  size?: number;
}

/** 文档草稿可发送性判据（发送前必须调用，UI 与服务端同源）。 */
export function documentDraftIssue(
  docs: readonly DraftLike[],
  options: { limit?: number; byteLimit?: number } = {},
): AttachmentDraftIssue | undefined {
  const limit = options.limit ?? MOBILE_DOCUMENT_COUNT_DEFAULT;
  if (docs.length > limit) return 'count';
  if (docs.some((doc) => !doc.dataBase64)) return 'processing';
  if (docs.some((doc) => doc.mime !== undefined && attachmentKindFor(doc.mime, doc.name) !== 'document')) return 'type';
  const byteLimit = options.byteLimit ?? MOBILE_DOCUMENT_BASE64_MAX;
  if (docs.reduce((sum, doc) => sum + doc.dataBase64.length, 0) > byteLimit) return 'bytes';
  // 单文件原始字节超限（选择时已拦；这里兜住撤销回填 / 队列恢复出来的脏草稿）。
  if (docs.some((doc) => (doc.size ?? 0) > MOBILE_DOCUMENT_SINGLE_MAX_BYTES)) return 'bytes';
  return undefined;
}

/**
 * 图片 + 文档合并判据（主会话 / 侧聊 / 赛马发送前的**唯一**闸口）：
 * 顺序 = 张数 → 处理中 → 类型 → 体积。首条命中的问题即返回，UI 据此分流文案。
 */
export function attachmentDraftIssue(
  images: readonly DraftLike[],
  docs: readonly DraftLike[],
  options: { imageLimit?: number; documentLimit?: number; byteLimit?: number } = {},
): AttachmentDraftIssue | undefined {
  const imageLimit = options.imageLimit ?? MOBILE_IMAGE_COUNT_DEFAULT;
  const documentLimit = options.documentLimit ?? MOBILE_DOCUMENT_COUNT_DEFAULT;
  if (images.length > imageLimit || docs.length > documentLimit) return 'count';
  if (images.some((image) => !image.dataBase64) || docs.some((doc) => !doc.dataBase64)) return 'processing';
  if (images.some((image) => image.mime !== undefined && attachmentKindFor(image.mime, image.name) !== 'image')) return 'type';
  if (docs.some((doc) => doc.mime !== undefined && attachmentKindFor(doc.mime, doc.name) !== 'document')) return 'type';
  const byteLimit = options.byteLimit ?? MOBILE_ATTACHMENT_BASE64_TOTAL_MAX;
  const total = [...images, ...docs].reduce((sum, item) => sum + item.dataBase64.length, 0);
  if (total > byteLimit) return 'bytes';
  if (docs.some((doc) => (doc.size ?? 0) > MOBILE_DOCUMENT_SINGLE_MAX_BYTES)) return 'bytes';
  return undefined;
}

/** 附件体积展示（与全仓字节口径同源：`@shared/format` 的 fmtBytes）。 */
export { fmtBytes as formatAttachmentBytes } from './format';

/** 落盘名里的 uuid 前缀（`randomUUID()` 的 36 位标准形态 + 分隔符）。 */
const UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i;

/**
 * 附件显示名：去目录（正反斜杠通吃）后剥掉落盘时加的 36 位 uuid 前缀。
 * 对没有前缀的普通文件名是恒等变换（消息气泡的 fileAttachments 也走这里）。
 */
export function displayAttachmentName(pathOrName: string): string {
  const base = pathOrName.replace(/\\/g, '/').split('/').pop() ?? pathOrName;
  const stripped = base.replace(UUID_PREFIX_RE, '');
  return stripped || base;
}

/**
 * 是否手机上传落盘路径（`<userData>/remote-attachments/...`）。
 *
 * 判据是**目录段**而非子串：`remote-attachments-report.pdf` 这类文件名不得命中
 * （否则工作区里同名文件会被误当上传件，从 fileAttachments 里被静默摘走）。
 */
export function isRemoteUploadPath(path: string): boolean {
  return path
    .replace(/\\/g, '/')
    .toLowerCase()
    .split('/')
    .some((segment) => segment === 'remote-attachments');
}

/**
 * 队列项附件分类投影（跨端唯一真源，契约 464）。
 * 图片仅统计张数；手机上传文档统计张数且不得混入 `fileAttachments`。
 */
export function projectQueuedAttachments(attachments: readonly string[] | undefined): {
  imageCount?: number;
  documentCount?: number;
  fileAttachments?: string[];
} {
  const atts = attachments ?? [];
  const imageCount = atts.filter((p) => FILE_CHIP_IMAGE_RE.test(p)).length;
  const documentCount = atts.filter((p) => !FILE_CHIP_IMAGE_RE.test(p) && isRemoteUploadPath(p)).length;
  const fileAttachments = atts.filter((p) => !FILE_CHIP_IMAGE_RE.test(p) && !isRemoteUploadPath(p));
  return {
    ...(imageCount > 0 ? { imageCount } : {}),
    ...(documentCount > 0 ? { documentCount } : {}),
    ...(fileAttachments.length > 0 ? { fileAttachments } : {}),
  };
}
