/**
 * 内置浏览器下载的 Agent 只读投影与落盘校验。
 *
 * 不持有第二份下载状态：归属、进度与终态全部读 WebDownloadStore。绝对路径只在
 * 本模块内部用于 lstat/realpath/open，公开结果只含脱敏 URL、主机名与文件摘要。
 */
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { maskSensitiveInlineText } from '@shared/sensitiveText';
import { cutText } from '@shared/text';
import type { WebDownloadState } from '@shared/webBrowser';
import { redactTextUrls, redactUrlForTool } from '../util/urlRedact';
import type { DownloadRecord, WebDownloadStore } from './downloadStore';

export interface AgentDownloadSnapshotItem {
  id: string;
  name: string;
  state: WebDownloadState;
  receivedBytes: number;
  totalBytes: number;
  startedAt: number;
  endedAt?: number;
  /** completed 且当前落盘目标是根目录内的普通文件。 */
  landed: boolean;
  sizeBytes?: number;
  /** 仅 completed 且安全落盘时给出：实际大小是否等于完成记录 receivedBytes。 */
  sizeMatch?: boolean;
  redactedUrl: string;
  host: string;
  /** data: 来源安全元数据（仅白名单 MIME 与 base64 标识，绝不泄露载荷或参数）。 */
  sourceScheme?: 'data';
  sourceMime?: string;
  sourceBase64?: true;
}

export type AgentDownloadVerifyFailureReason =
  | 'not-found'
  | 'not-completed'
  | 'missing-file'
  | 'not-regular-file'
  | 'outside-download-root'
  | 'file-changed'
  | 'read-failed';

export type AgentDownloadVerifyResult =
  | {
      ok: true;
      id: string;
      sizeBytes: number;
      sha256: string;
      sizeMatch: boolean;
    }
  | {
      ok: false;
      id: string;
      reason: AgentDownloadVerifyFailureReason;
      state?: WebDownloadState;
    };

export const AGENT_DOWNLOAD_READ_MAX_BYTES = 8 * 1024;

export type AgentDownloadReadFailureReason =
  | AgentDownloadVerifyFailureReason
  | 'binary-file';

export type AgentDownloadReadResult =
  | {
      ok: true;
      id: string;
      name: string;
      sizeBytes: number;
      readBytes: number;
      truncated: boolean;
      content: string;
      redactedUrl: string;
      host: string;
      sourceScheme?: 'data';
      sourceMime?: string;
      sourceBase64?: true;
    }
  | {
      ok: false;
      id: string;
      reason: AgentDownloadReadFailureReason;
      state?: WebDownloadState;
      detectedType?: string;
    };

function hasPrefix(buf: Buffer, bytes: readonly number[]): boolean {
  if (buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (buf[i] !== bytes[i]) return false;
  }
  return true;
}

/** 识别常见二进制魔数及 NUL/高比例控制字符（非文本一律拒绝读取）。 */
export function detectBinaryDownloadBuffer(buf: Buffer): string | undefined {
  if (buf.length === 0) return undefined;
  if (hasPrefix(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (hasPrefix(buf, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (hasPrefix(buf, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || hasPrefix(buf, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return 'gif';
  if (hasPrefix(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf';
  if (hasPrefix(buf, [0x50, 0x4b, 0x03, 0x04]) || hasPrefix(buf, [0x50, 0x4b, 0x05, 0x06]) || hasPrefix(buf, [0x50, 0x4b, 0x07, 0x08])) return 'zip';
  if (hasPrefix(buf, [0x1f, 0x8b])) return 'gzip';
  if (hasPrefix(buf, [0x42, 0x5a, 0x68])) return 'bzip2';
  if (hasPrefix(buf, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) return 'xz';
  if (hasPrefix(buf, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return '7z';
  if (hasPrefix(buf, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) return 'rar';
  if (hasPrefix(buf, [0x7f, 0x45, 0x4c, 0x46])) return 'elf';
  if (
    hasPrefix(buf, [0xfe, 0xed, 0xfa, 0xce]) ||
    hasPrefix(buf, [0xfe, 0xed, 0xfa, 0xcf]) ||
    hasPrefix(buf, [0xce, 0xfa, 0xed, 0xfe]) ||
    hasPrefix(buf, [0xcf, 0xfa, 0xed, 0xfe]) ||
    hasPrefix(buf, [0xca, 0xfe, 0xba, 0xbe])
  ) return 'mach-o';
  if (hasPrefix(buf, [0x00, 0x61, 0x73, 0x6d])) return 'wasm';
  if (buf.length >= 12 && hasPrefix(buf, [0x52, 0x49, 0x46, 0x46]) && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (hasPrefix(buf, [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00])) return 'sqlite';

  let controlCount = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!;
    if (b === 0x00) return 'binary-nul';
    if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c && b !== 0x08) || b === 0x7f) {
      controlCount++;
    }
  }
  if (controlCount / buf.length > 0.1) return 'binary-control';
  return undefined;
}

/** 仅在硬截断到上限字节边界时，裁掉尾部被腰斩的不完整 UTF-8 多字节序列（最多 3 字节）。 */
function trimTrailingIncompleteUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let cut = buf.length;
  // 回溯连续 continuation byte (10xxxxxx)
  let cont = 0;
  while (cut > 0 && cont < 3 && (buf[cut - 1]! & 0xc0) === 0x80) {
    cut--;
    cont++;
  }
  if (cut === 0) return buf;
  const lead = buf[cut - 1]!;
  let expected = 1;
  if ((lead & 0x80) === 0x00) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buf;
  const actual = 1 + cont;
  if (actual < expected) {
    return buf.subarray(0, cut - 1);
  }
  return buf;
}

const MAX_DOWNLOAD_URL_CHARS = 2_048;

const SAFE_DATA_MIME_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;

/** 仅解析 data: URL 逗号前的受控 MIME 与 base64 标识，绝不触碰载荷或自由参数。 */
function parseSafeDataUrlMeta(raw: string): {
  sourceScheme: 'data';
  sourceMime?: string;
  sourceBase64?: true;
} | undefined {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith('data:')) return undefined;
  const commaIdx = trimmed.indexOf(',');
  const header = commaIdx >= 0 ? trimmed.slice(5, commaIdx) : trimmed.slice(5);
  const parts = header.split(';').map((s) => s.trim()).filter(Boolean);
  const first = parts[0] ?? '';
  const sourceMime =
    first.length > 0 && first.length <= 80 && SAFE_DATA_MIME_RE.test(first)
      ? first.toLowerCase()
      : undefined;
  const sourceBase64 = parts.slice(1).some((p) => p.toLowerCase() === 'base64')
    ? true
    : undefined;
  return {
    sourceScheme: 'data',
    ...(sourceMime ? { sourceMime } : {}),
    ...(sourceBase64 ? { sourceBase64: true } : {}),
  };
}

/** 仅允许 http(s) URL 经常规脱敏返回；data:/blob: 等内联/不透明协议一律替换为固定占位，绝不回传载荷或秘密。 */
function safeDownloadRedactedUrl(raw: string): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('data:')) return '<data-url-omitted>';
  if (lower.startsWith('blob:')) return '<blob-url-omitted>';
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    return '<opaque-url-omitted>';
  }
  const redacted = redactUrlForTool(trimmed);
  return redacted.length > MAX_DOWNLOAD_URL_CHARS
    ? `${cutText(redacted, MAX_DOWNLOAD_URL_CHARS)}…`
    : redacted;
}

/** 按 UTF-8 字节硬上限安全截断字符串（不切碎多字节字符）。 */
function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; bytes: number; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return { text, bytes: buf.length, truncated: false };
  }
  const safeSlice = trimTrailingIncompleteUtf8(buf.subarray(0, maxBytes));
  return {
    text: safeSlice.toString('utf8'),
    bytes: safeSlice.length,
    truncated: true,
  };
}

interface AgentDownloadReaderEnv {
  store: WebDownloadStore;
  resolveGroupSessionId: (sessionId: string) => string;
  downloadDir: () => string;
  isContextTainted?: (secretContextId: string) => boolean;
  taintedGeneration?: () => number;
}

type FileInspection =
  | { ok: true; realPath: string; stat: Stats }
  | { ok: false; reason: 'missing-file' | 'not-regular-file' | 'outside-download-root' };

const READ_ONLY_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function inspectRegularFile(savePath: string, downloadRoot: string): Promise<FileInspection> {
  let rootReal: string;
  let targetReal: string;
  try {
    rootReal = await realpath(downloadRoot);
    targetReal = await realpath(savePath);
  } catch {
    return { ok: false, reason: 'missing-file' };
  }
  // 先解析再 lstat：指向根外的 symlink 明确归路径逃逸，根内 symlink 仍因非普通文件拒绝。
  if (!isInsideRoot(rootReal, targetReal)) return { ok: false, reason: 'outside-download-root' };
  try {
    const stat = await lstat(savePath);
    if (!stat.isFile()) return { ok: false, reason: 'not-regular-file' };
    return { ok: true, realPath: targetReal, stat };
  } catch {
    return { ok: false, reason: 'missing-file' };
  }
}

function sameIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export class WebAgentDownloadReader {
  constructor(private readonly env: AgentDownloadReaderEnv) {}

  private isRecordTainted(rec: DownloadRecord): boolean {
    return Boolean(rec.secretContextId && this.env.isContextTainted?.(rec.secretContextId));
  }

  private ownedRecord(
    ownerSessionId: string,
    id: string,
    originTabKey?: string,
  ): DownloadRecord | undefined {
    const rec = this.env.store.get(id);
    if (!rec || rec.agentOwnerSessionId !== ownerSessionId) return undefined;
    if (rec.sessionId !== this.env.resolveGroupSessionId(ownerSessionId)) return undefined;
    if (originTabKey !== undefined && rec.originTabKey !== originTabKey) return undefined;
    if (this.isRecordTainted(rec)) return undefined;
    return rec;
  }

  private ownedRecords(ownerSessionId: string, originTabKey?: string): DownloadRecord[] {
    const groupSessionId = this.env.resolveGroupSessionId(ownerSessionId);
    return this.env.store
      .list(groupSessionId)
      .filter(
        (rec) =>
          rec.agentOwnerSessionId === ownerSessionId &&
          !this.isRecordTainted(rec) &&
          (originTabKey === undefined || rec.originTabKey === originTabKey),
      );
  }

  async snapshot(
    ownerSessionId: string,
    originTabKey?: string,
  ): Promise<AgentDownloadSnapshotItem[]> {
    const genBefore = this.env.taintedGeneration?.() ?? 0;
    const rows = await Promise.all(this.ownedRecords(ownerSessionId, originTabKey).map(async (rec): Promise<AgentDownloadSnapshotItem | null> => {
      const base = {
        id: rec.id,
        name: rec.filename,
        state: rec.state,
        receivedBytes: rec.receivedBytes,
        totalBytes: rec.totalBytes,
        startedAt: rec.startedAt,
        ...(rec.endedAt !== undefined ? { endedAt: rec.endedAt } : {}),
        redactedUrl: safeDownloadRedactedUrl(rec.url),
        host: rec.host,
        ...(parseSafeDataUrlMeta(rec.url) ?? {}),
      };
      // 在途、取消与中断都不可视为已落盘；即使留有部分文件也不采大小、不暗示可校验。
      if (rec.state !== 'completed') return this.isRecordTainted(rec) ? null : { ...base, landed: false };
      const inspected = await inspectRegularFile(rec.savePath, this.env.downloadDir());
      if (this.isRecordTainted(rec) || (this.env.taintedGeneration && this.env.taintedGeneration() !== genBefore)) {
        return null;
      }
      if (!inspected.ok) return { ...base, landed: false };
      return {
        ...base,
        landed: true,
        sizeBytes: inspected.stat.size,
        sizeMatch: inspected.stat.size === rec.receivedBytes,
      };
    }));
    return rows.filter((row): row is AgentDownloadSnapshotItem => row !== null);
  }

  async verify(
    ownerSessionId: string,
    id: string,
    originTabKey?: string,
  ): Promise<AgentDownloadVerifyResult> {
    const genBefore = this.env.taintedGeneration?.() ?? 0;
    const rec = this.ownedRecord(ownerSessionId, id, originTabKey);
    // 未知 id 与其他会话/用户页签的 id 同形拒绝，避免把下载记录存在性变成跨会话探针。
    if (!rec) return { ok: false, id, reason: 'not-found' };
    if (rec.state !== 'completed') {
      return { ok: false, id, reason: 'not-completed', state: rec.state };
    }
    const inspected = await inspectRegularFile(rec.savePath, this.env.downloadDir());
    if (this.isRecordTainted(rec) || (this.env.taintedGeneration && this.env.taintedGeneration() !== genBefore)) {
      return { ok: false, id, reason: 'not-found' };
    }
    if (!inspected.ok) return { ok: false, id, reason: inspected.reason };

    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      // realpath/lstat 到 open 之间可能换文件：O_NOFOLLOW + fstat 身份复核后再从同一 fd 流式读。
      handle = await open(inspected.realPath, READ_ONLY_NOFOLLOW);
      const before = await handle.stat();
      if (!before.isFile()) return { ok: false, id, reason: 'not-regular-file' };
      if (!sameIdentity(before, inspected.stat)) return { ok: false, id, reason: 'file-changed' };

      const hash = createHash('sha256');
      let sizeBytes = 0;
      const stream = handle.createReadStream({ autoClose: false });
      for await (const chunk of stream) {
        const bytes = chunk as Buffer;
        sizeBytes += bytes.length;
        hash.update(bytes);
      }
      const after = await handle.stat();
      if (this.isRecordTainted(rec) || (this.env.taintedGeneration && this.env.taintedGeneration() !== genBefore)) {
        return { ok: false, id, reason: 'not-found' };
      }
      if (
        sizeBytes !== before.size
        || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs
        || after.ctimeMs !== before.ctimeMs
      ) {
        return { ok: false, id, reason: 'file-changed' };
      }
      return {
        ok: true,
        id,
        sizeBytes,
        sha256: hash.digest('hex'),
        sizeMatch: sizeBytes === rec.receivedBytes,
      };
    } catch {
      return { ok: false, id, reason: 'read-failed' };
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async read(
    ownerSessionId: string,
    id: string,
    originTabKey?: string,
  ): Promise<AgentDownloadReadResult> {
    const genBefore = this.env.taintedGeneration?.() ?? 0;
    const rec = this.ownedRecord(ownerSessionId, id, originTabKey);
    if (!rec) return { ok: false, id, reason: 'not-found' };
    if (rec.state !== 'completed') {
      return { ok: false, id, reason: 'not-completed', state: rec.state };
    }
    const inspected = await inspectRegularFile(rec.savePath, this.env.downloadDir());
    if (this.isRecordTainted(rec) || (this.env.taintedGeneration && this.env.taintedGeneration() !== genBefore)) {
      return { ok: false, id, reason: 'not-found' };
    }
    if (!inspected.ok) return { ok: false, id, reason: inspected.reason };

    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(inspected.realPath, READ_ONLY_NOFOLLOW);
      const before = await handle.stat();
      if (!before.isFile()) return { ok: false, id, reason: 'not-regular-file' };
      if (!sameIdentity(before, inspected.stat)) return { ok: false, id, reason: 'file-changed' };

      const probeCap = AGENT_DOWNLOAD_READ_MAX_BYTES + 1;
      const buf = Buffer.alloc(probeCap);
      let totalRead = 0;
      while (totalRead < probeCap) {
        const { bytesRead } = await handle.read(buf, totalRead, probeCap - totalRead, totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      const after = await handle.stat();
      if (this.isRecordTainted(rec) || (this.env.taintedGeneration && this.env.taintedGeneration() !== genBefore)) {
        return { ok: false, id, reason: 'not-found' };
      }
      if (
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs ||
        !sameIdentity(after, before)
      ) {
        return { ok: false, id, reason: 'file-changed' };
      }

      const truncated = totalRead > AGENT_DOWNLOAD_READ_MAX_BYTES || before.size > AGENT_DOWNLOAD_READ_MAX_BYTES;
      let slice: Buffer = buf.subarray(0, Math.min(totalRead, AGENT_DOWNLOAD_READ_MAX_BYTES));
      if (truncated) {
        slice = trimTrailingIncompleteUtf8(slice);
      }
      const binaryType = detectBinaryDownloadBuffer(slice);
      if (binaryType) {
        return { ok: false, id, reason: 'binary-file', detectedType: binaryType };
      }
      let decoded: string;
      try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(slice);
      } catch {
        return { ok: false, id, reason: 'binary-file', detectedType: 'invalid-utf8' };
      }
      const redacted = redactTextUrls(maskSensitiveInlineText(decoded), 'full');
      const bounded = truncateUtf8Bytes(redacted, AGENT_DOWNLOAD_READ_MAX_BYTES);
      return {
        ok: true,
        id,
        name: rec.filename,
        sizeBytes: before.size,
        readBytes: bounded.bytes,
        truncated: truncated || bounded.truncated,
        content: bounded.text,
        redactedUrl: safeDownloadRedactedUrl(rec.url),
        host: rec.host,
        ...(parseSafeDataUrlMeta(rec.url) ?? {}),
      };
    } catch {
      return { ok: false, id, reason: 'read-failed' };
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}
