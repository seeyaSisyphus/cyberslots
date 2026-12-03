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
  /** URL 后缀（`#fragment` / `?query`，含分隔符）：浏览器打开时原样接回，锚点不丢。 */
  suffix?: string;
  /** 展示/复制用的原始引用（去掉协议后的 path + 行号/URL 后缀）。 */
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
/**
 * 剥离路径尾部的 URL 后缀：首个 `?` / `#` 起整段（含分隔符）。
 * 只在「原样路径认不出扩展名」时才尝试（见 parseLocalFileHref），因此真叫
 * `a#b.md` 的文件不会被误伤；Windows 文件名本就不允许 `?`。
 */
function stripUrlSuffix(path: string): { path: string; suffix: string } | null {
  const at = path.search(/[?#]/);
  if (at <= 0) return null;
  const head = path.slice(0, at);
  const suffix = path.slice(at);
  return head && suffix ? { path: head, suffix } : null;
}

/** 取末段文件名（不含目录）。 */
function pathFileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? '';
}

/**
 * 扩展名判定（浏览器入口用）：**原样基名优先**，认不出才忽略 `#fragment` / `?query`
 * 再试一次 —— 这样 `index.html#install` 放行，而真叫 `note#1.html` 的文件也不误伤。
 */
function matchesDocRe(path: string, re: RegExp): boolean {
  const file = pathFileName(path);
  if (re.test(file)) return true;
  const stripped = file.replace(/[?#].*$/, '');
  return stripped !== file && re.test(stripped);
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

  let path = decoded;
  if (/^file:/i.test(path)) {
    path = path.slice(5);
    // 空 authority 只去掉两个协议斜杠；UNC 的 //host 必须保留。
    if (path.startsWith('///') || /^\/\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(2);
    else path = path.replace(/^\/\/localhost(?=\/)/i, '');
  }
  // 其它自定义协议（vscode://file/… 之类）不是本地文件引用：尾段带扩展名会让下面的
  // 白名单误判成「文件」，这里按 scheme 直接否掉（file: 已在上面剥掉）。
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return null;
  path = normalizeWindowsLeadingSlash(path);
  const target: LocalLinkTarget = { path: '', rawReference: path };

  path = stripHashLocation(path, target);
  path = stripColonLocation(path, target);
  if (!path) return null;

  // URL 后缀回退：`index.html#install` / `manual.pdf?page=3` 这类带锚点/查询的引用原样
  // 过不了扩展名白名单；**原样基名认不出扩展名时**才剥后缀再试一次，因此真叫
  // `note#1.md` 的文件不会被误伤（`?` 在 Windows 文件名里本就非法）。
  if (!FILE_EXT_RE.test(pathFileName(path))) {
    const stripped = stripUrlSuffix(path);
    if (stripped && FILE_EXT_RE.test(pathFileName(stripped.path))) {
      path = stripped.path;
      target.suffix = stripped.suffix;
    }
  }

  const base = pathFileName(path);
  if (base.length === 0 || base.length > 260 || !FILE_EXT_RE.test(base)) return null;

  target.path = path;
  target.rawReference = path + (target.suffix ?? '') + formatLocation(target);
  return target;
}
/** path 是否落在 root 内（分隔符归一 + `.`/`..` 折叠 + Windows 大小写不敏感）。
 *  `..` 必须在这里折叠：`root\..\secret` 的词法前缀看起来仍在根内，只做分隔符
 *  归一会被绝对路径逃逸绕过（契约 362 的边界闸口）。 */
export function isPathInside(path: string, root: string): boolean {
  const norm = (s: string): string => {
    const unified = s.replace(/[\\/]+/g, '/');
    const posixAbsolute = unified.startsWith('/');
    // 盘符路径也是绝对路径（`..` 不能越过盘根），但归一化后不能加前导 `/`，
    // 否则会被 POSIX 根 `/` 的包含判定误吞。
    const absolute = posixAbsolute || /^[A-Za-z]:\//.test(unified);
    const parts: string[] = [];
    for (const part of unified.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        const last = parts[parts.length - 1];
        // 盘符不是可回退的目录段：`D:/..` 仍应落在盘根，而不是被折叠成相对路径。
        const canPop = parts.length > 0 && last !== '..' && !(parts.length === 1 && /^[A-Za-z]:$/.test(last!));
        if (canPop) parts.pop();
        else if (!absolute) parts.push('..');
        continue;
      }
      parts.push(part);
    }
    const joined = `${posixAbsolute ? '/' : ''}${parts.join('/')}`;
    const trimmed = joined.replace(/\/+$/, '');
    return (trimmed || (absolute ? '/' : '.')).toLowerCase();
  };
  const p = norm(path);
  const r = norm(root);
  return p === r || (r === '/' ? p.startsWith('/') : p.startsWith(`${r}/`));
}

/** path 是否落在**任一会话工作区根**内（多根工作区不能只看 active cwd）；
 *  allowEngineArtifacts=true 时一并放行引擎/系统受管产物目录的只读预览路径。 */
export function isPathInsideAnyRoot(
  path: string,
  roots: readonly string[],
  allowEngineArtifacts?: boolean,
): boolean {
  return roots.some((root) => isPathInside(path, root)) || (allowEngineArtifacts === true && isEngineArtifactPath(path));
}

const FORBIDDEN_PATH_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.npm', '.pypirc', '.netrc']);

const ENGINE_DOT_DIRS = new Set([
  '.gemini',
  '.claude',
  '.codex',
  '.kimi-code',
  '.kimi',
  '.omp',
  '.opencode',
  '.pi',
  '.dsh',
]);

const BLOCKED_ENGINE_FILENAMES = new Set([
  'antigravity-oauth-token',
  'oauth_creds.json',
  'google_accounts.json',
  'application_default_credentials.json',
  '.credentials.json',
  '.credentials.yaml',
  '.credentials.yml',
  'credentials.json',
  'credentials.yaml',
  'credentials.yml',
  'auth.json',
  'auth.yaml',
  'auth.yml',
  'tokens.json',
  'token.json',
  'config.toml',
  'config.json',
  'settings.json',
  'settings.local.json',
  'mcp.json',
  'models.json',
  '.claude.json',
  'accounts.json',
  'state.json',
  '.env',
  'id_rsa',
  'id_ed25519',
  'known_hosts',
  'cookies',
  'cookies.sqlite',
]);

const SAFE_EXTERNAL_DOC_EXT_RE =
  /\.(?:md|markdown|mdx|txt|html?|xhtml|svg|xml|pdf|png|jpe?g|gif|webp|bmp|avif|ico|csv|tsv|log|diff|patch)$/i;

const SENSITIVE_SEGMENT_RE =
  /(?:^|[._-])(?:oauth|tokens?|credentials?|secrets?|passwords?|passwd|api[_-]?keys?|private[_-]?keys?|auth|session[_-]?storage|local[_-]?storage|cookies?)(?:$|[._-])/i;

/**
 * 识别「引擎/系统受管产物目录」下的安全可预览文档路径，返回其所属的受管根目录；
 * 非引擎产物目录或命中凭据/配置黑名单时返回 null。
 *
 * 规则：
 *  1. 先按路径形态（POSIX / Windows）折叠 `.` 与 `..`，杜绝 `/home/u/.claude/../../etc/passwd` 伪装；
 *  2. 定位引擎目录（`.gemini` / `.claude` / `.codex` / `.kimi-code` / `.omp` / `.opencode` / `.pi` /
 *     `.dsh` 等）或本应用受管产物目录（`antigravity/accounts/slot-*` / `scratch/*` /
 *     `browser-payloads/*` / `remote-uploads` / `remote-attachments` / `pasted`）；
 *  3. 严格拦截引擎目录内的 OAuth token、凭据、密钥与配置文件（如 `antigravity-oauth-token`、
 *     `.credentials.json`、`auth.json`、`config.toml`、`settings.json`、`mcp.json`、`.env*`、`*.key`）。
 */
export function extractEngineArtifactRoot(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\0')) return null;
  const trimmed = rawPath.trim();
  if (!ABS_PATH_RE.test(trimmed)) return null;

  const winDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
  const winUnc = /^(?:\\\\|\/\/[^/])/.test(trimmed);
  const isWin = winDrive || winUnc;
  // POSIX 下反斜杠不是目录分隔符：含反斜杠的 POSIX 路径一律不作为引擎产物放行。
  if (!isWin && trimmed.includes('\\')) return null;

  let prefix = '';
  let sep = '/';
  let rawParts: string[] = [];
  if (winDrive) {
    prefix = trimmed.slice(0, 2);
    sep = trimmed.includes('\\') ? '\\' : '/';
    rawParts = trimmed.slice(2).split(/[\\/]+/);
  } else if (winUnc) {
    sep = trimmed.startsWith('\\\\') ? '\\' : '/';
    const uncParts = trimmed.replace(/^[\\/]+/, '').split(/[\\/]+/).filter(Boolean);
    if (uncParts.length < 3) return null;
    prefix = `${sep}${sep}${uncParts[0]}${sep}${uncParts[1]}`;
    rawParts = uncParts.slice(2);
  } else {
    prefix = '';
    sep = '/';
    rawParts = trimmed.split('/');
  }

  const parts: string[] = [];
  for (const part of rawParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(part);
  }
  if (parts.length < 2) return null;

  for (const part of parts) {
    if (FORBIDDEN_PATH_SEGMENTS.has(part.toLowerCase())) return null;
  }

  let rootEnd = -1;
  for (let i = 1; i < parts.length - 1; i++) {
    const low = parts[i]!.toLowerCase();
    const prev = parts[i - 1]!.toLowerCase();
    const prev2 = i >= 2 ? parts[i - 2]!.toLowerCase() : '';
    if (ENGINE_DOT_DIRS.has(low)) {
      rootEnd = i;
      break;
    }
    if (prev === '.config' && low === 'opencode') {
      rootEnd = i;
      break;
    }
    if (prev2 === '.local' && prev === 'share' && low === 'opencode') {
      rootEnd = i;
      break;
    }
    if (prev2 === 'antigravity' && prev === 'accounts' && /^slot-\d+$/.test(low)) {
      rootEnd = i;
      break;
    }
    if ((prev === 'browser-payloads' || prev === 'scratch') && i >= 2) {
      rootEnd = i;
      break;
    }
    if ((low === 'remote-uploads' || low === 'remote-attachments' || low === 'pasted') && i >= 1) {
      rootEnd = i;
      break;
    }
  }
  if (rootEnd < 0) return null;

  const tail = parts.slice(rootEnd + 1);
  const fileName = parts[parts.length - 1]!.toLowerCase();
  if (!fileName || BLOCKED_ENGINE_FILENAMES.has(fileName)) return null;
  if (fileName.startsWith('.env.') || fileName.startsWith('.credentials')) return null;
  if (/\.(?:pem|key|p12|pfx|kdbx|sqlite3?|db|bak)$/i.test(fileName)) return null;

  const isSafeDoc = SAFE_EXTERNAL_DOC_EXT_RE.test(fileName);
  if (!isSafeDoc) {
    if (tail.length === 1) return null;
    if (tail.some((seg) => SENSITIVE_SEGMENT_RE.test(seg))) return null;
  }

  return `${prefix}${sep}${parts.slice(0, rootEnd + 1).join(sep)}`;
}

/** 该路径是否为允许应用内只读预览的引擎/系统受管产物路径。 */
export function isEngineArtifactPath(rawPath: string): boolean {
  return extractEngineArtifactRoot(rawPath) !== null;
}

/**
 * 外部文档（如引擎 `brain/<id>/plan.md`）内部包含相对链接（`./walkthrough.md`）时，
 * 按当前文档所在目录拼装为同风格绝对路径；已是绝对路径时原样返回。
 */
export function resolveRelativeSiblingPath(baseFilePath: string, targetPath: string): string {
  const cleanTarget = targetPath.trim();
  const cleanBase = baseFilePath.trim();
  if (!cleanTarget || ABS_PATH_RE.test(cleanTarget) || !ABS_PATH_RE.test(cleanBase)) return targetPath;
  const parsed = parseLocalFileHref(cleanTarget);
  if (!parsed || ABS_PATH_RE.test(parsed.path)) return targetPath;
  const sep = cleanBase.includes('\\') && !cleanBase.startsWith('/') ? '\\' : '/';
  const dir = cleanBase.replace(/[\\/][^\\/]*$/, '');
  const rel = parsed.path.replace(/^\.[\\/]+/, '');
  return `${dir}${sep}${rel}${parsed.suffix ?? ''}${formatLocation(parsed)}`;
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
 * 「浏览器能当文档/资源渲染」的类型白名单 —— 本地文件链接浏览器入口的唯一闸门。
 *
 * 背景：浏览器入口（Alt+点击内置浏览器 / Ctrl+点击系统浏览器）过去对所有本地文件
 * 开放，但 md / txt / 代码 / json 这类**纯文本**在浏览器里只会显示原始文本（md 连
 * 渲染都没有），而普通点击的预览面板本来就是渲染态 —— 这段分流纯属误导。现在只有
 * 浏览器真能渲染成文档/资源的类型才给浏览器入口，其余一律回落普通点击语义。
 * 只看基名（目录里带点号不影响判定）。
 */
export const BROWSER_DOCUMENT_RE = /\.(html?|xhtml|svg|xml|pdf|png|jpe?g|gif|webp|bmp|avif|ico)$/i;

/**
 * 内置浏览器（Electron WebContentsView）能真正渲染的类型：网页 / SVG / XML / 图片。
 * PDF 刻意不在其列 —— WCV 未启用 plugins，Chromium 的 PDF 阅读器不可用，导航过去
 * 只会触发下载，交给系统默认浏览器才是对的。
 */
export const BUILTIN_BROWSER_DOCUMENT_RE = /\.(html?|xhtml|svg|xml|png|jpe?g|gif|webp|bmp|avif|ico)$/i;

/** 系统默认浏览器能打开的本地文件（网页 / XML / PDF / 图片）。 */
export function isBrowserDocumentPath(path: string): boolean {
  return matchesDocRe(path, BROWSER_DOCUMENT_RE);
}

/** 内置浏览器能真正渲染的本地文件（网页 / SVG / XML / 图片；PDF 排除）。 */
export function isBuiltinBrowserDocumentPath(path: string): boolean {
  return matchesDocRe(path, BUILTIN_BROWSER_DOCUMENT_RE);
}

/**
 * 把本地绝对路径编码成 file:// URL，交给内置浏览器（file:// 归属 classifier
 * 靠它判定「工作区本地」）。Windows 盘符、UNC、POSIX 路径均覆盖。
 */
export function fileUrlFromPath(path: string, suffix?: string): string {
  const s = path.replace(/\\/g, '/');
  let url: string;
  if (/^[A-Za-z]:/.test(s)) url = `file:///${s}`;
  else if (s.startsWith('//')) url = `file:${s}`;
  else if (s.startsWith('/')) url = `file://${s}`;
  else url = `file:///${s}`;
  // 文件名里的 `#` / `?` 必须转义（它们是路径的一部分）；URL 后缀（fragment/query）
  // 属于 URL 语法，单独原样拼回尾部，锚点才不丢。
  return encodeURI(url).replace(/#/g, '%23').replace(/\?/g, '%3F') + (suffix ?? '');
}

/**
 * 把 `file://` URL 还原为本地文件系统路径（`fileUrlFromPath` 的逆向辅助）。
 * 剥离 query / hash 并解百分比编码；非 `file:` 协议返回 null。
 */
export function filePathFromFileUrl(url: string): string | null {
  try {
    const u = new URL(url.trim());
    if (u.protocol !== 'file:') return null;
    const path = safeDecode(u.pathname);
    const full =
      u.hostname && !/^localhost$/i.test(u.hostname)
        ? `//${safeDecode(u.hostname)}${path}`
        : path;
    return normalizeWindowsLeadingSlash(full);
  } catch {
    return null;
  }
}

