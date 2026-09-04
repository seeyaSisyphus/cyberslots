import type { MouseEvent, ReactNode } from 'react';
import { Tip } from './Tip';

import { useChatStore } from '../store/chatStore';

/** 文件路径判定 — 必须命中已知扩展名白名单（对齐 FILE_ICONS + 常见文本类），
 *  宁可漏判也不把 `reasoning: true` / `chain_valid` 这类配置键误判成文件。 */
const FILE_EXT_RE =
  /\.(tsx?|jsx?|mjs|cjs|mts|cts|json|jsonc|md|markdown|css|scss|less|styl|vue|svelte|html?|xml|py|rs|go|java|kts?|c|h|cc|cpp|hpp|sh|bash|ps1|bat|cmd|ya?ml|toml|ini|env|conf|cfg|svg|png|jpe?g|gif|webp|ico|txt|lock|sql)$/i;

/** 网页 URL 只认 http(s) —— 分流的第一道判据。 */
const WEB_URL_RE = /^https?:\/\//i;

/** 绝对路径：Windows 盘符 / UNC / POSIX 根。 */
const ABS_PATH_RE = /^([a-zA-Z]:[\\/]|\\\\|\/)/;

/** 行内代码 chip 的严格文件路径判定（MdCode 使用；允许空格、剥行号）。 */
export function looksLikeFilePath(s: string): boolean {
  const v = s.trim();
  if (!v || v.length > 260 || /\s/.test(v)) return false;
  if (/^https?:\/\//i.test(v)) return false;
  const base = v.split(/[\\/]/).pop() ?? '';
  return FILE_EXT_RE.test(base);
}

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

function formatLocation(target: LocalLinkTarget): string {
  if (target.line === undefined) return '';
  if (target.column !== undefined) return `:${target.line}:${target.column}`;
  if (target.endLine !== undefined) return `#L${target.line}-L${target.endLine}`;
  return `:${target.line}`;
}

/** path 是否落在 root 内（分隔符归一 + Windows 大小写不敏感）。 */
function isUnder(path: string, root: string): boolean {
  const norm = (s: string): string => s.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
  const p = norm(path);
  const r = norm(root);
  return p === r || p.startsWith(`${r}/`);
}

/**
 * MdLink — react-markdown 的统一 a 渲染器。
 * - http(s)：保持 target=_blank，主进程 setWindowOpenHandler 转系统浏览器。
 * - 其余 href 都视为本地文件候选，一律 preventDefault：解析 file:// /
 *   Windows/POSIX 路径与 path:line / path#L 区间，命中工作区则右侧面板
 *   打开并滚到行号；工作区外绝对路径转资源管理器定位。
 */
export default function MdLink({ href, children, sessionId }: { href?: string; children?: ReactNode; sessionId?: string }): JSX.Element {
  const trimmed = (href ?? '').trim();
  const decoded = safeDecode(trimmed);

  // 网页链接：
  // - Alt+点击：在右侧内置浏览器面板打开（对齐终端 TerminalLinkProvider 行为）
  // - Ctrl+Shift+点击：在右侧内置浏览器打开并进入放大模式
  // - 默认点击（含普通点击、Ctrl+点击）：保持 target=_blank 默认导航，由主进程 setWindowOpenHandler 拦截交系统默认浏览器
  if (WEB_URL_RE.test(decoded)) {
    const onWebClick = (e: MouseEvent<HTMLAnchorElement>): void => {
      const store = useChatStore.getState();
      const targetSessionId = sessionId || store.activeSessionId;
      if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
        if (targetSessionId) {
          e.preventDefault();
          store.webOpenInPanel(targetSessionId, href, true);
          return;
        }
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        if (targetSessionId) {
          e.preventDefault();
          store.webOpenInPanel(targetSessionId, href);
          return;
        }
      }
    };

    return (
      <Tip content={href}>
        <a href={href} target="_blank" rel="noreferrer" onClick={onWebClick}>
          {children}
        </a>
      </Tip>
    );
  }

  const parsed = parseLocalFileHref(trimmed);
  if (parsed === null) {
    // 无法识别为文件的非 http 链接：原地拦下，绝不让相对 href 默认导航。
    return (
      <Tip content={href}>
        <a href={href} onClick={(e: MouseEvent<HTMLAnchorElement>) => e.preventDefault()}>
          {children}
        </a>
      </Tip>
    );
  }
  const filePath = parsed.path;
  const title = `${parsed.rawReference} · ${parsed.line ? `L${parsed.line}${parsed.endLine ? `-L${parsed.endLine}` : ''}` : ''}`;

  const onClick = (e: MouseEvent<HTMLAnchorElement>): void => {
    e.preventDefault();
    const store = useChatStore.getState();
    const meta = sessionId ? store.sessions.find((m) => m.id === sessionId) : undefined;
    const workCwd = meta && meta.chatMode === 'work' ? meta.cwd : null;
    if (ABS_PATH_RE.test(filePath)) {
      if (workCwd && isUnder(filePath, workCwd)) {
        store.requestFilePreview(sessionId!, filePath, parsed.line);
      } else {
        void window.cyberslots.openIn('explorer', filePath);
      }
      return;
    }
    if (workCwd && sessionId) store.requestFilePreview(sessionId, filePath, parsed.line);
  };

  return (
    <Tip content={title}>
    <a href={href} target="_blank" rel="noreferrer" onClick={onClick}>
      {children}
    </a>
    </Tip>
  );
}
