/**
 * responseBodyText —— 跨后端（builtin / playwright）统一的响应 MIME 归一与二进制/文本判定纯叶子（D8 共享）。
 *
 * 严格约束：
 * - 零 electron / playwright-core / browser / webbrowser 依赖；
 * - 已知非文本 MIME 直接按二进制拒绝；
 * - **完全缺失 MIME** 时拒绝已知二进制魔数（PDF/PNG/JPEG/GIF/ZIP/GZIP/WASM/PEM）、NUL 字节、
 *   非法 UTF-8 及异常控制字符比例，避免把无 NUL 二进制误解码为正文。
 */

export const TEXT_MIME_RE =
  /(json|text|html|xml|javascript|ecmascript|css|csv|graphql|yaml|x-www-form-urlencoded)/i;

export function isTextMime(mime: string): boolean {
  return TEXT_MIME_RE.test(mime);
}

/** 剥离 `; charset=...` 等参数，统一归一化直报 MIME 与 `content-type` 响应头。 */
export function normalizeBareMime(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  const bare = raw.split(';')[0]?.trim() ?? '';
  return bare;
}

/**
 * 综合 CDP `response.mimeType` 与响应头 `content-type` 推断有效裸 MIME。
 */
export function effectiveResponseMime(
  mime: string | undefined,
  resHeaders?: Record<string, string>,
): string {
  const direct = normalizeBareMime(mime);
  if (direct) return direct;
  if (!resHeaders) return '';
  for (const [k, v] of Object.entries(resHeaders)) {
    if (k.toLowerCase() === 'content-type') {
      const bare = normalizeBareMime(v);
      if (bare) return bare;
    }
  }
  return '';
}

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

/** 拒绝无 NUL 字节的常见 ASCII/二进制头（PDF / PEM / 压缩包 / 图片 / WASM）。 */
export function hasKnownBinarySignature(buf: Uint8Array): boolean {
  if (buf.length === 0) return false;
  if (buf.includes(0)) return true;
  // GZIP / ZIP / PNG / JPEG / GIF / WASM
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return true;
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) return true;
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) return true;
  const head = Buffer.from(buf.subarray(0, Math.min(buf.length, 64))).toString('latin1');
  if (head.startsWith('%PDF-')) return true;
  if (head.startsWith('-----BEGIN ')) return true;
  return false;
}

function hasExcessiveControlChars(text: string): boolean {
  if (!text) return false;
  let bad = 0;
  const sampleLen = Math.min(text.length, 2048);
  for (let i = 0; i < sampleLen; i++) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      bad++;
    }
  }
  return bad > Math.max(2, Math.floor(sampleLen * 0.02));
}

/**
 * 严格解码字节缓冲为文本（已知二进制头 / NUL / 非法 UTF-8 / 控制字符过密一律返回 null）。
 * 当 `truncated=true` 时允许回退最多 3 字节以容忍预截断切断多字节 UTF-8 尾字符。
 */
export function decodeStrictUtf8Text(buf: Uint8Array, truncated: boolean): string | null {
  if (buf.length === 0) return '';
  if (hasKnownBinarySignature(buf)) return null;
  const maxTrim = truncated ? Math.min(3, buf.length - 1) : 0;
  for (let trim = 0; trim <= maxTrim; trim++) {
    try {
      const text = STRICT_UTF8_DECODER.decode(trim > 0 ? buf.subarray(0, buf.length - trim) : buf);
      if (hasExcessiveControlChars(text)) return null;
      return text;
    } catch {
      /* 预截断可能切断多字节 UTF-8 尾字符，最多回退 3 字节重试 */
    }
  }
  return null;
}

/** 剥离空白后按 base64 解码，再走 `decodeStrictUtf8Text`（缺失 MIME 时的 fail-closed 解码）。 */
export function decodeUnknownBase64Text(encoded: string, truncated: boolean): string | null {
  const compact = encoded.replace(/\s+/g, '');
  const safeEncoded = truncated ? compact.slice(0, compact.length - (compact.length % 4)) : compact;
  const buf = Buffer.from(safeEncoded, 'base64');
  return decodeStrictUtf8Text(buf, truncated);
}
