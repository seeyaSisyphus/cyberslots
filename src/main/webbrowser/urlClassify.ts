/**
 * urlClassify — 内置浏览器 URL 归属判定（§6）：工程本地 / 工程环境 / 外部站点。
 * 主进程本地完成的纯函数，不靠 AI 猜。归属的本质 = 这个 URL 由哪个工作区的代码服务；
 * agent 永远只改本会话工作区的代码，URL 只是"问题发生的位置"。
 */

import { fileUrlFromPath } from '@shared/localLinks';
import type { WebOwnershipRule, WebUrlOwnership } from '@shared/webBrowser';

/** 常见隧道服务后缀（指向本地代码 → 工程本地）。 */
const TUNNEL_SUFFIXES = ['.ngrok.io', '.ngrok-free.app', '.trycloudflare.com', '.loca.lt', '.cpolar.cn', '.cpolar.top'];

/** 局域网 IPv4（vite --host 手机预览场景）：192.168/10.x/172.16-31。 */
function isLanIp(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a > 255 || b > 255 || Number(m[3]) > 255 || Number(m[4]) > 255) return false;
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** pattern 匹配主机名：`*.example.com` 后缀匹配，否则精确（大小写不敏感）。 */
function hostMatches(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase();
  const h = host.toLowerCase();
  if (p.startsWith('*.')) return h === p.slice(2) || h.endsWith(p.slice(1));
  return h === p;
}

/** file:// 路径转本地绝对路径（Windows file:///D:/... → D:/...）。 */
export function fileUrlToPath(url: string): string {
  try {
    const u = new URL(url);
    let p = decodeURIComponent(u.pathname);
    if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1);
    return p.replace(/\//g, '\\').toLowerCase();
  } catch {
    return '';
  }
}

/** 路径 a 是否等于或位于路径 b 之下（大小写/分隔符不敏感）。 */
function pathWithin(a: string, b: string): boolean {
  const na = a.replace(/[\\/]+/g, '\\').replace(/\\$/, '').toLowerCase();
  const nb = b.replace(/[\\/]+/g, '\\').replace(/\\$/, '').toLowerCase();
  return na === nb || na.startsWith(nb + '\\');
}

/**
 * 判定 URL 归属。
 * @param rules 用户声明的归属规则表（pattern → local/env；含 hosts 本地域名声明）
 * @param cwd   会话工作区根（file:// 本地预览判定用；'' = chat 模式无工作区）
 */
export function classifyWebUrl(rawUrl: string, cwd: string, rules: WebOwnershipRule[]): WebUrlOwnership {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return 'external';
  }
  const host = u.hostname.toLowerCase();

  // 用户声明的规则表优先（hosts 本地域名 / 工程环境域名都在这里登记）。
  for (const r of rules) {
    if (hostMatches(r.pattern, host)) return r.kind;
  }

  if (u.protocol === 'file:') {
    const p = fileUrlToPath(rawUrl);
    return cwd && p && pathWithin(p, cwd) ? 'local' : 'external';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'external';

  // loopback：localhost / 127.x / [::1] / 0.0.0.0 / *.localhost 子域。
  if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::1' || host === '[::1]') return 'local';
  if (/^127\./.test(host)) return 'local';
  // 局域网 IP（手机预览）。
  if (isLanIp(host)) return 'local';
  // 隧道（指向本地代码）。
  if (TUNNEL_SUFFIXES.some((s) => host.endsWith(s))) return 'local';

  return 'external';
}

/** 输入串归一化为可导航 URL；无法归一化返回 null（data: 等危险协议直接拦截）。 */
export function normalizeNavUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  if (/^data:/i.test(raw)) return null;
  if (/^(https?|file):\/\//i.test(raw)) return raw;
  // 无协议裸输入：localhost/IP/带端口 → http；其余当域名 → https。
  if (/^(localhost|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(raw)) return `http://${raw}`;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#]|$)/.test(raw)) return `https://${raw}`;
  return null;
}

/**
 * 地址栏「手动输入」归一化：在标准 URL 归一化前，额外接受三类裸本地绝对路径
 * （POSIX 根 / Windows 盘符 / UNC），转成 file:// 后交给同一道类型闸门。
 *
 * 边界（刻意收窄，仅地址栏手动输入可用）：
 * - 唯一调用方是地址栏导航（`WebBrowserService.navigate`）。页面导航 / window.open /
 *   程序化打开仍走严格的 `normalizeNavUrl`，不会因此获得裸路径解析能力。
 * - 不做相对路径（`./x.html` / `x.html`）解析：没有工作区基准，猜错比不动更糟。
 * - 不展开 `~`：本模块是纯函数，拿不到用户主目录。
 * - 以 `//` 开头的串不按 UNC 处理（协议相对写法保持原有归一化结果）。
 * - `#` / `?` 按 URL 后缀处理（与聊天本地链接一致）；文件名里的字面 `#`/`?`
 *   需写成 `%23` / `%3F`。
 */
export function normalizeAddressBarInput(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  // Windows 扩展长度路径前缀（`\\?\C:\…` / `\\?\UNC\server\share\…`）里的 `?` 不是
  // query 分隔符：先剥前缀，否则整条路径会被切成一截垃圾后缀。
  const pathInput = stripWindowsExtendedPrefix(raw);
  if (isBareLocalPath(pathInput)) {
    const cut = pathInput.search(/[?#]/);
    const pathPart = cut >= 0 ? pathInput.slice(0, cut) : pathInput;
    const suffix = cut >= 0 ? pathInput.slice(cut) : undefined;
    // 地址栏粘贴常带 URL 编码（%20 等）：先解码，避免 fileUrlFromPath 里的
    // encodeURI 把 `%` 二次转义成 `%25`。
    const decoded = safeDecodePath(pathPart);
    // 编码分隔符（%2F / %5C）解码后若把首段变成 `//` / `\\`，POSIX 本地路径会升级成
    // UNC host（`/%2Fevil/share` → `file://evil/share`）。这种结构变化一律不采用解码
    // 结果，按字面编码路径打开；路径中段的 %2F 仍按 Chromium 语义解成目录分隔符。
    const decodeUncEscalation = !startsWithUnc(pathPart) && startsWithUnc(decoded);
    return fileUrlFromPath(decodeUncEscalation ? pathPart : decoded, suffix);
  }
  return normalizeNavUrl(raw);
}

/** 是否以 UNC 形态开头（`//host` 或 `\\host`）。 */
function startsWithUnc(path: string): boolean {
  return path.startsWith('//') || path.startsWith('\\\\');
}

/** 剥掉 Windows 扩展长度路径前缀；非该形态原样返回。 */
function stripWindowsExtendedPrefix(raw: string): string {
  if (/^\\\\\?\\UNC\\/i.test(raw)) return `\\\\${raw.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(raw)) return raw.slice(4);
  return raw;
}

/** 裸本地绝对路径：POSIX 根（单斜杠）/ Windows 盘符 / Windows UNC（反斜杠）。 */
function isBareLocalPath(raw: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(raw)) return true;
  if (raw.startsWith('\\\\')) return true;
  return raw.startsWith('/') && !raw.startsWith('//');
}

function safeDecodePath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
