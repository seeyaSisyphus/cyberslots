import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { antigravityDiagnostic, isRecord, str } from '../../engine/antigravity/antigravityProtocol';

/** 邮箱兜底只读日志尾部：agy 日志会随会话增长，整读会在每次快照同步打满 I/O。 */
const EMAIL_LOG_TAIL_BYTES = 256 * 1024;
const AUTH_NETWORK_LOG_TAIL_BYTES = 64 * 1024;

export interface EmailLogCacheEntry {
  file: string;
  mtimeMs: number;
  size: number;
  email?: string;
}

/** 读已打开文件尾部（最多 maxBytes），丢弃可能被截断的首行。 */
export function readFdTail(fd: number, size: number, maxBytes = EMAIL_LOG_TAIL_BYTES): string {
  const start = Math.max(0, size - maxBytes);
  const length = size - start;
  const buffer = Buffer.alloc(length);
  if (length > 0) readSync(fd, buffer, 0, length, start);
  let text = buffer.toString('utf8');
  if (start > 0) {
    const newline = text.indexOf('\n');
    if (newline >= 0) text = text.slice(newline + 1);
  }
  return text;
}

function findLatestLog(logDir: string, prefix: string): { file: string; mtimeMs: number } | undefined {
  let latest: { file: string; mtimeMs: number } | undefined;
  try {
    for (const name of readdirSync(logDir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.log')) continue;
      const file = join(logDir, name);
      const mtimeMs = statSync(file).mtimeMs;
      if (!latest || mtimeMs > latest.mtimeMs) latest = { file, mtimeMs };
    }
  } catch {
    return undefined;
  }
  return latest;
}

/** agy 启动日志兜底：`OAuth: authenticated successfully as <email>`。
 *  只读最新日志尾部，并按 (文件, mtime, 大小) 缓存结果 —— 快照轮询不应整读大日志。 */
export function readProfileEmailFromLog(
  logDir: string,
  cached?: EmailLogCacheEntry,
): { email?: string; cache?: EmailLogCacheEntry } {
  const latest = findLatestLog(logDir, 'cli-');
  if (!latest) return {};
  try {
    const fd = openSync(latest.file, 'r');
    try {
      const stat = fstatSync(fd);
      if (cached && cached.file === latest.file && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return { ...(cached.email ? { email: cached.email } : {}), cache: cached };
      }
      const text = readFdTail(fd, stat.size, EMAIL_LOG_TAIL_BYTES);
      const match = /authenticated successfully as ([^\s,]+)/i.exec(text) ?? /email=([^\s,]+)/i.exec(text);
      const email = match?.[1]?.trim() || undefined;
      const nextCache: EmailLogCacheEntry = {
        file: latest.file,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        ...(email ? { email } : {}),
      };
      return { ...(email ? { email } : {}), cache: nextCache };
    } finally {
      closeSync(fd);
    }
  } catch {
    return {};
  }
}

/** 读取槽位邮箱：优先 token JSON 的 `id_token_email`（不读取/不回传 token 本身），缺失时回退读 CLI 日志。 */
export function readSlotEmail(
  geminiHome: string,
  cached?: EmailLogCacheEntry,
): { email?: string; cache?: EmailLogCacheEntry } {
  const tokenFile = join(geminiHome, 'antigravity-cli', 'antigravity-oauth-token');
  try {
    if (existsSync(tokenFile)) {
      const raw: unknown = JSON.parse(readFileSync(tokenFile, 'utf8'));
      const email = isRecord(raw) ? str(raw.id_token_email)?.trim() : undefined;
      if (email) return { email, ...(cached ? { cache: cached } : {}) };
    }
  } catch {
    // token 不可读时继续尝试日志回退。
  }
  return readProfileEmailFromLog(join(geminiHome, 'antigravity-cli', 'log'), cached);
}

const AUTH_REVOKED_RE = /\b(?:invalid_grant|invalid_client|unauthorized_client)\b|token has been expired or revoked/i;
const TOKEN_REFRESH_NETWORK_RE = /token (?:refresh|validation) failed due to network error[^:\r\n]*:\s*([^\r\n]+)/i;
const KEYRING_TIMEOUT_RE = /(keyringAuth:\s*timed out after \d+s[^\r\n]*)/i;
const OAUTH_TRANSPORT_RE = /Post\s+"https:\/\/oauth2\.googleapis\.com\/token":\s*([^\r\n]*(?:timeout|TLS handshake|deadline exceeded|connection refused|reset by peer|EOF|temporary failure|no such host|unreachable)[^\r\n]*)/i;

/**
 * 识别 `agy` 静默鉴权因网络/TLS 超时回退交互式 OAuth 的瞬态故障，避免误判为登录失效。
 * 只检查本次探测启动后（允许 1s 文件时间戳容差）产生的最新日志文件。
 */
export function detectTransientAuthNetworkError(
  logDir: string,
  startedAtMs: number,
  filePrefix = 'cli-',
): string | undefined {
  const latest = findLatestLog(logDir, filePrefix);
  if (!latest || latest.mtimeMs < startedAtMs - 1_000) return undefined;
  let text: string;
  try {
    const fd = openSync(latest.file, 'r');
    try {
      const stat = fstatSync(fd);
      if (stat.mtimeMs < startedAtMs - 1_000) return undefined;
      text = readFdTail(fd, stat.size, AUTH_NETWORK_LOG_TAIL_BYTES);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  if (AUTH_REVOKED_RE.test(text)) return undefined;
  const rawMatch =
    TOKEN_REFRESH_NETWORK_RE.exec(text)?.[1] ??
    OAUTH_TRANSPORT_RE.exec(text)?.[1] ??
    KEYRING_TIMEOUT_RE.exec(text)?.[1];
  if (!rawMatch) return undefined;
  const cleaned = rawMatch.replace(/Post\s+"https:\/\/[^"]+":\s*/gi, '').trim();
  return antigravityDiagnostic(cleaned || rawMatch);
}
