/**
 * netHar — 按需附带的网络明细（HAR-lite）与错误面（L1）导出。
 *
 * 两条边界，是本模块存在的全部理由：
 *  1. **脱敏在导出时做，且只导出「定位问题需要的那部分」**：`headers` 一律不导出
 *     （`cookie` / `authorization` / `set-cookie` 是最容易漏的泄漏面，对定位业务问题几乎无用），
 *     URL 走 `redactUrlForTool`（敏感 query 打码），body 走 `maskSensitiveInlineText` +
 *     文本内 URL 脱敏，并把 7 位以上连续数字（手机号/身份证/单号）整段替换 ——
 *     这些形态键名规则认不出来。
 *  2. **导出是有限的**：条目 ≤60、单条正文 ≤8KB、被截断的 body 不导出（残片会误导）。
 *
 * 明细文件只对本机引擎可读（远端投影/手机拿不到路径语义），所以 L1 错误面始终内联在消息里。
 */

import { maskSensitiveInlineText } from '@shared/sensitiveText';

import type { WebNetworkEntry } from '../../shared/webBrowser';
import { redactTextUrls, redactUrlForTool } from '../util/urlRedact';

/** 导出条目上限（超出取最近的）。 */
const MAX_ENTRIES = 60;
/** 单条正文导出上限。 */
const MAX_BODY = 8 * 1024;
/** 错误面单条上限（内联进消息，必须短）。 */
const MAX_ERROR_TEXT = 200;

/** 导出用的正文脱敏：掩码 → 文本内 URL 打码 → 长数字串替换 → 截断。 */
export function redactExportText(text: string | undefined, max = MAX_BODY): string | undefined {
  if (!text) return undefined;
  let s = maskSensitiveInlineText(text);
  s = redactTextUrls(s, 'full');
  s = s.replace(/\d{7,}/g, '<num>');
  return s.length > max ? s.slice(0, max) + '…(truncated)' : s;
}

/** 请求是否失败（网络错误或 4xx/5xx）。 */
export function isFailedEntry(e: WebNetworkEntry): boolean {
  if (e.error) return true;
  return typeof e.status === 'number' && e.status >= 400;
}

/** 路径（剥 query/hash 后的 pathname；非 http(s) 返回空）。 */
function pathOf(e: WebNetworkEntry): string {
  try {
    const u = new URL(e.url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.pathname.length > 60 ? `${u.pathname.slice(0, 59)}…` : u.pathname;
  } catch {
    return '';
  }
}

/** 失败请求 → 一行错误面摘要（状态 + 脱敏响应体片段）。成功请求返回 undefined。 */
export function errorLine(e: WebNetworkEntry): string | undefined {
  if (!isFailedEntry(e)) return undefined;
  const path = pathOf(e);
  if (!path) return undefined;
  const head = `${(e.method || 'GET').toUpperCase()} ${path} → ${e.error ? 'failed' : String(e.status)}`;
  const body = e.bodyTruncated ? undefined : redactExportText(e.body, MAX_ERROR_TEXT);
  return body ? `${head} · ${body}` : head;
}

/** HAR-lite 单条：**不含 headers**，只保留定位问题需要的字段。 */
interface HarEntry {
  t: number;
  method: string;
  url: string;
  status?: number;
  type: string;
  err?: string;
  req?: string;
  res?: string;
  resTruncated?: true;
}

/** 录制窗口内的网络条目 → HAR-lite JSON 文本。 */
export function buildNetHar(
  entries: WebNetworkEntry[],
  from: number,
  to: number,
): { json: string; count: number; bytes: number } {
  const picked = entries.filter((e) => e.ts >= from && e.ts <= to).slice(-MAX_ENTRIES);
  const rows: HarEntry[] = picked.map((e) => ({
    t: Math.max(0, e.ts - from),
    method: (e.method || 'GET').toUpperCase(),
    url: redactUrlForTool(e.url),
    status: e.status,
    type: e.type,
    err: e.error ? redactExportText(e.error, MAX_ERROR_TEXT) : undefined,
    req: redactExportText(e.postData),
    // 被截断的正文不导出：残片会让模型把「不完整」当成「接口就返回这些」
    res: e.bodyTruncated ? undefined : redactExportText(e.body),
    resTruncated: e.bodyTruncated || undefined,
  }));
  const json = JSON.stringify({
    note: 'local temp attachment; redacted (no headers, masked secrets, digits>=7 replaced)',
    windowMs: Math.max(0, to - from),
    count: rows.length,
    entries: rows,
  });
  return { json, count: rows.length, bytes: Buffer.byteLength(json, 'utf8') };
}
