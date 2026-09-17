/**
 * fileNavGuard — 内置浏览器「本地文件导航闸门」纯逻辑唯一真源。
 *
 * 背景：内置浏览器（WebContentsView）只能真正渲染网页 / SVG / XML / 图片。md / txt /
 * 代码 / json 这类**纯文本**进去只会显示裸文本（md 连渲染都没有），PDF 因 WCV 未启用
 * plugins 只会触发下载，目录（无扩展名）更不是浏览器该干的事 —— 这些导航必须挡在
 * 内置浏览器之外（页面内 <a href="file://…">、window.open、把文件拖到 view 上同理）。
 *
 * 类型真源恒为 @shared/localLinks 的 isBuiltinBrowserDocumentPath（与聊天正文里
 * 「本地文件链接能否进内置浏览器」同一份判定），本文件禁止另抄一张扩展名表。
 *
 * 归属边界：输入先经 normalizeNavUrl 归一（与 WebBrowserService.loadTabUrl 同源），
 * 因此只有显式 `file://` 才可能命中；http(s) / about:blank / 其它 scheme 一律放行
 * （data: 等危险协议已由 normalizeNavUrl 拦掉，不在本闸门职责内）。
 *
 * 纯函数模块：不 import electron，可直接单测。
 */

import { isBuiltinBrowserDocumentPath } from '@shared/localLinks';
import { L } from '../i18n';
import { normalizeNavUrl } from './urlClassify';

/**
 * blocked 时写进 tab.errorCode 的哨兵值。刻意取正数：Chromium 的 net error 恒为负数
 * （-3 ERR_ABORTED / -6 ERR_FILE_NOT_FOUND …），正数不会被渲染层或日志误认成网络错误。
 */
export const FILE_NAV_BLOCKED_ERROR_CODE = 1;

/** 解析导航串为 URL；归一失败（含 about:blank、裸域名等非 file 形态）返回 null。 */
function parseFileUrl(url: string): URL | null {
  const target = normalizeNavUrl(url);
  if (!target) return null;
  try {
    const u = new URL(target);
    return u.protocol === 'file:' ? u : null;
  } catch {
    return null;
  }
}

/**
 * 是否拦截这次导航：仅当协议是 `file:` 且内置浏览器渲染不了该本地文件时为 true。
 *
 * 判定只看 pathname（query / #fragment 天然被 URL 解析剥离），因此
 * `file:///D:/a.html?q=1#top` 依旧放行，`file:///D:/a.md?q=1#L2` 依旧拦下。
 * 目录 / 无扩展名 → isBuiltinBrowserDocumentPath 为 false → blocked（内置浏览器
 * 不是文件管理器）。http(s) / about:blank / 其它 scheme 一律 false。
 */
export function isBlockedFileNavigation(url: string): boolean {
  const u = parseFileUrl(url);
  if (!u) return false;
  return !isBuiltinBrowserDocumentPath(u.pathname);
}

/**
 * 日志用扩展名（只回扩展名，**绝不回完整路径** —— 本地路径可能带用户名/工程机密）。
 * 无扩展名（目录等）给 `(none)` 占位。
 */
export function fileNavExt(url: string): string {
  const u = parseFileUrl(url);
  if (!u) return '(none)';
  const base = u.pathname.split('/').pop() ?? '';
  const m = /\.([a-z0-9]{1,16})$/i.exec(base);
  return m?.[1] ? m[1].toLowerCase() : '(none)';
}

/** blocked 时给用户看的原因（主进程双语，取语言时实时求值）。 */
export function fileNavBlockedReason(): string {
  return L(
    '内置浏览器仅支持网页 / SVG / XML / 图片，该文件请用系统浏览器或文件预览面板打开',
    'The built-in browser only supports web pages / SVG / XML / images. Open this file in your system browser or the file preview panel.',
  );
}
