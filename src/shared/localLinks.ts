/**
 * localLinks — 聊天正文内「本地文件引用」的纯逻辑唯一真源。
 *
 * 两端 Markdown 与行内路径 chip 共用同一份判定：file:// / Windows 盘符 / UNC /
 * POSIX 绝对路径、path:line / path:line:col、#L 行号区间。以及 react-markdown v9
 * 必须显式放行这些 href 的 urlTransform（默认只放行 http/https/irc/mailto/xmpp，
 * D:/a.html、file:///、vscode: 都会被清成空串）。
 *
 * 零平台依赖：不 import React / DOM / node 内置，只依赖同为 shared 的 fileChips。
 */

import { FILE_EXT_RE } from './fileChips';

/** 网页 URL 只认 http(s)。 */
export const WEB_URL_RE = /^https?:\/\//i;

/** 绝对路径：Windows 盘符 / UNC / POSIX 根。 */
export const ABS_PATH_RE = /^([a-zA-Z]:[\\/]|\\\\|\/)/;

export interface LocalLinkTarget {
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
  /** 展示/复制用的原始引用（去掉协议后的 path + 行号后缀）。 */
  rawReference: string;
}


function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
function stripHashLocation(pathWithHash: string, target: LocalLinkTarget): string {
  const m = /^(.*?)#L(\d+)(?:-L(\d+))?$/i.exec(pathWithHash);
  if (!m || m[1] === undefined) return pathWithHash;
  target.line = Number(m[2]);
  if (m[3] !== undefined) target.endLine = Number(m[3]);
  return m[1];
}
function stripColonLocation(pathWithSuffix: string, target: LocalLinkTarget): string {
  // Windows 盘符（C:）不能当行号；先试 path:line:col，再试 path:line。
  let m = /^(.*):(\d+):(\d+)$/.exec(pathWithSuffix);
  if (m && m[1] !== undefined && !/^[A-Za-z]$/.test(m[1])) {
    target.line = Number(m[2]);
    target.column = Number(m[3]);
    return m[1];
  }
  m = /^(.*):(\d+)$/.exec(pathWithSuffix);
  if (!m || m[1] === undefined || /^[A-Za-z]$/.test(m[1])) return pathWithSuffix;
  target.line = Number(m[2]);
  return m[1];
}
function normalizeWindowsLeadingSlash(path: string): string {
  return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path;
}

function formatLocation(target: LocalLinkTarget): string {
  if (target.line === undefined) return '';
  if (target.column !== undefined) return `:${target.line}:${target.column}`;
  if (target.endLine !== undefined) return `#L${target.line}-L${target.endLine}`;
  return `:${target.line}`;
}
/** 解析 AI 输出的本地文件链接：file://、Windows 盘符、UNC、POSIX 根、
 *  path:line、path:line:col、path#L1-L10。非 http(s) 才进入本函数。 */
export function parseLocalFileHref(href: string): LocalLinkTarget | null {
  const decoded = safeDecode(href.trim());
  if (!decoded || WEB_URL_RE.test(decoded)) return null;

  let path = decoded.replace(/^file:\/+/i, '');
  path = path.replace(/^file:/i, '');
  path = normalizeWindowsLeadingSlash(path);
  const target: LocalLinkTarget = { path: '', rawReference: decoded.replace(/^file:\/+/i, '') };

  path = stripHashLocation(path, target);
  path = stripColonLocation(path, target);
  if (!path) return null;

  const base = path.split(/[\\/]/).pop() ?? '';
  if (base.length === 0 || base.length > 260 || !FILE_EXT_RE.test(base)) return null;

  target.path = path;
  target.rawReference = path + formatLocation(target);
  return target;
}
/** path 是否落在 root 内（分隔符归一 + Windows 大小写不敏感）。 */
export function isPathInside(path: string, root: string): boolean {
  const norm = (s: string): string => s.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
  const p = norm(path);
  const r = norm(root);
  return p === r || p.startsWith(`${r}/`);
}

/**
 * react-markdown v9 默认 urlTransform 只放行 http/https/irc/mailto/xmpp，会把
 * `D:/a.html`（盘符冒号）与 `file:` / `vscode:` 这类自定义协议清成空串，导致
 * MdLink 只能看到 `href=""` 而永远进不了本地路径解析分支。
 */
export function markdownUrlTransform(value: string): string {
  if (typeof value !== 'string' || value.length === 0) return value;
  // 压掉控制字符/空白，防止 java\nscript: 之类的混淆绕过。
  const compact = value.replace(/[\u0000-\u0020\u200B-\u200D\uFEFF]+/g, '');
  if (/^(?:javascript|vbscript|data):/i.test(compact)) return '';
  return value;
}
/**
 * 把本地绝对路径编码成 file:// URL，交给内置浏览器（file:// 归属 classifier
 * 靠它判定「工作区本地」）。Windows 盘符、UNC、POSIX 路径均覆盖。
 */
export function fileUrlFromPath(path: string): string {
  const s = path.replace(/\\/g, '/');
  let url: string;
  if (/^[A-Za-z]:/.test(s)) url = `file:///${s}`;
  else if (s.startsWith('//')) url = `file:${s}`;
  else if (s.startsWith('/')) url = `file://${s}`;
  else url = `file:///${s}`;
  return encodeURI(url).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

