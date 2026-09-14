/**
 * protocolName — 外部协议（openExternal）的 scheme 解析与友好名查询。
 *
 * schemeOfExternalUrl / parseRegSchemeName 是纯函数（可单测）；lookupProtocolName
 * 经 Windows 注册表 `reg query HKCR\<scheme> /ve` 尽力取友好名（如 "Zoom Meetings"），
 * 模块级缓存 + 超时兜底，查不到返回 null（界面回退只显示 scheme，不阻塞弹窗）。
 */

import { execFile } from 'node:child_process';

const SCHEME_RE = /^[a-z][a-z0-9+.-]{0,30}$/;

/** 从 externalURL 提取合法 scheme（小写）；http(s)/非法形态返回 null。 */
export function schemeOfExternalUrl(url: string): string | null {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url.trim());
  const raw = m?.[1];
  if (!raw) return null;
  const scheme = raw.toLowerCase();
  if (scheme === 'http' || scheme === 'https') return null;
  return SCHEME_RE.test(scheme) ? scheme : null;
}

/**
 * 解析 `reg query HKCR\<scheme> /ve` 输出取默认值的显示名。
 * 兼容英文 "(Default)" 与中文 "(默认)" 行；剥掉常见的 "URL:" 前缀（如
 * "URL:Zoom Meetings" → "Zoom Meetings"）；空值/异常形态返回 null。
 */
export function parseRegSchemeName(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    if (!/\((Default|默认)\)/.test(line)) continue;
    const m = /\bREG_SZ\b\s*(.*)$/.exec(line);
    if (!m || m[1] === undefined) return null;
    let name = m[1].trim();
    if (!name || name === '(value not set)' || name === '(数值未设置)') return null;
    name = name.replace(/^URL:/i, '').trim();
    return name || null;
  }
  return null;
}

const nameCache = new Map<string, string | null>();

/** 注册表友好名查询（缓存；超时/未注册/非 Windows 一律静默回退 null）。 */
export async function lookupProtocolName(scheme: string): Promise<string | null> {
  if (!SCHEME_RE.test(scheme)) return null;
  const hit = nameCache.get(scheme);
  if (hit !== undefined) return hit;
  let name: string | null = null;
  if (process.platform === 'win32') {
    try {
      const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
        execFile('reg', ['query', `HKCR\\${scheme}`, '/ve'], { timeout: 1200 }, (err, stdout) => {
          if (err) reject(err);
          else resolve({ stdout: String(stdout) });
        });
      });
      name = parseRegSchemeName(stdout);
    } catch {
      name = null;
    }
  }
  nameCache.set(scheme, name);
  return name;
}
