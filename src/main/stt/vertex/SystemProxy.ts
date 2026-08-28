/**
 * SystemProxy.ts  为 Vertex Live WebSocket 解析并启用 Windows 系统代理。
 *
 * 背景：Node 的 ws 默认直连，不走 Windows「Internet 设置」里的系统代理；
 * 但 Clash/TUN 等透明代理会按进程接管 CyberSlots.exe 的 TCP 流量。部分代理节点
 * 对 Google WebSocket Upgrade 处理异常，会返回 HTTP 400。此时显式通过系统
 * HTTP 代理（CONNECT）连接，可得到与 Chrome/手机一致的代理行为。
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { log } from '../../log/logger';

const execFileAsync = promisify(execFile);
const SCOPE = 'stt.vertex.proxy';
const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

/** 规范化代理地址：Windows 注册表通常只给 host:port。 */
export function normalizeProxyUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value) || /^socks5?:\/\//i.test(value)) return value;
  return `http://${value}`;
}

/** 解析 ProxyServer 的协议分段形式：http=127.0.0.1:7890;https=127.0.0.1:7890 */
export function parseWindowsProxyServer(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.includes(';')) {
    const parts = trimmed.split(';').map((part) => part.trim());
    for (const prefix of ['https=', 'http=']) {
      const found = parts.find((part) => part.toLowerCase().startsWith(prefix));
      if (found) return normalizeProxyUrl(found.slice(found.indexOf('=') + 1));
    }
    const first = parts[0];
    if (first && !first.includes('=')) return normalizeProxyUrl(first);
    return null;
  }

  return normalizeProxyUrl(trimmed);
}

/** 判断 host 是否命中 no_proxy / ProxyOverride。 */
export function shouldBypassProxy(host: string, noProxy: string | undefined): boolean {
  if (!noProxy || !host) return false;
  const patterns = noProxy.split(/[,;\s]+/).map((p) => p.trim()).filter(Boolean);
  const lowerHost = host.toLowerCase();
  for (const rawPattern of patterns) {
    const pattern = rawPattern.toLowerCase();
    if (pattern === '*') return true;
    if (pattern === '<local>' && !lowerHost.includes('.')) return true;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1);
      if (lowerHost.endsWith(suffix)) return true;
    } else if (pattern.startsWith('.')) {
      if (lowerHost.endsWith(pattern)) return true;
    } else if (lowerHost === pattern || lowerHost.endsWith(`.${pattern}`)) {
      return true;
    }
  }
  return false;
}

async function readRegistryString(valueName: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'reg.exe',
      ['query', REG_KEY, '/v', valueName],
      { windowsHide: true, timeout: 3000 },
    );
    const lines = stdout.split(/\r?\n/);
    for (const line of lines) {
      const strMatch = line.match(/\s(REG_SZ|REG_EXPAND_SZ)\s+(.+?)\s*$/i);
      if (strMatch?.[2]) return strMatch[2].trim();

      // ProxyEnable 是 REG_DWORD，和字符串值分开解析。
      const dwordMatch = line.match(/\sREG_DWORD\s+(0x[0-9a-f]+)\s*$/i);
      if (dwordMatch?.[1]) return dwordMatch[1];
    }
    return null;
  } catch {
    return null;
  }
}

/** 解析当前进程/系统配置中适用于指定 host 的 HTTP(S) 代理。 */
export async function resolveSystemHttpProxy(host: string): Promise<string | null> {
  const envNoProxy = process.env.NO_PROXY || process.env.no_proxy;
  if (shouldBypassProxy(host, envNoProxy)) return null;

  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy;
  if (envProxy) return normalizeProxyUrl(envProxy);

  if (process.platform !== 'win32') return null;

  const enabled = await readRegistryString('ProxyEnable');
  if (enabled?.toLowerCase() !== '0x1' && enabled !== '1') return null;

  const proxyOverride = await readRegistryString('ProxyOverride');
  if (shouldBypassProxy(host, proxyOverride ?? undefined)) return null;

  const server = await readRegistryString('ProxyServer');
  return parseWindowsProxyServer(server ?? '');
}

/** 返回适用于 Vertex Live WebSocket 的代理 agent；直连时返回 false。 */
export async function resolveVertexProxyAgent(host: string): Promise<HttpsProxyAgent<string> | false> {
  try {
    const proxyUrl = await resolveSystemHttpProxy(host);
    if (!proxyUrl) return false;
    log.info(SCOPE, 'Vertex WebSocket 使用系统代理', { host, proxyUrl: proxyUrl.replace(/\/\/.*@/, '//***@') });
    return new HttpsProxyAgent(proxyUrl);
  } catch (err) {
    log.warn(SCOPE, '系统代理解析失败，回退直连', {}, err);
    return false;
  }
}