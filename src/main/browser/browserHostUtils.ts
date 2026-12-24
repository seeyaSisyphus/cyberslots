/**
 * browser use 宿主共用原语 —— 纯 Node 工具（无 playwright/electron 依赖，
 * vitest 直测）：自由端口、CDP 就绪探测、DevToolsActivePort 解析。
 * 受管/日常两种宿主共用，避免各自复制一份生命周期样板。
 */

import { Socket } from 'node:net';

import { L } from '../i18n';
import { sleep } from '../util/async';
import { validateDevToolsWsPath } from './connection/devtoolsAuth';

/** CDP 就绪探测默认超时（受管/日常宿主共用）。 */
export const READY_TIMEOUT_MS = 30_000;

/** IPv4/IPv6 双栈探测（Windows 上其他进程可能占用 127.0.0.1 而浏览器只绑 [::1]）。 */
const LOOPBACK_HOSTS = ['127.0.0.1', '[::1]'] as const;

/** 解析 Chrome DevToolsActivePort 文件内容（首行为端口，次行为可选 ws 路径）。
 *  若次行存在但非法（仅允许 `/devtools/browser` 或 `/devtools/browser/<id>`），视为无效文件返回 undefined。 */
export function parseDevToolsActivePort(content: string): { port: number; wsPath?: string } | undefined {
  const lines = content
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const port = Number(lines[0]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  const rawWsPath = lines[1];
  if (rawWsPath !== undefined) {
    const wsPath = validateDevToolsWsPath(rawWsPath);
    if (!wsPath) return undefined;
    return { port, wsPath };
  }
  return { port };
}

function probeTcpOnce(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try {
      socket.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

/** 轻量 TCP 回环端口探测（不发 `/json/version`、不开探测 WS，避免 Chrome 147+ 404 或弹两次授权窗）。 */
export async function isLoopbackPortOpen(port: number, timeoutMs = 400): Promise<boolean> {
  for (const host of ['127.0.0.1', '::1'] as const) {
    if (await probeTcpOnce(host, port, timeoutMs)) return true;
  }
  return false;
}

/** 探测某端口是否已暴露 CDP 发现端点（/json/version）。 */
export async function isCdpReady(port: number, timeoutMs = 400): Promise<boolean> {
  for (const host of LOOPBACK_HOSTS) {
    try {
      const res = await fetch(`http://${host}:${port}/json/version`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return true;
    } catch {
      /* 未就绪，继续探测 */
    }
  }
  return false;
}

/** 轮询 CDP 端点直到就绪（250ms 间隔，超时抛错）。 */
export async function waitForDevtools(port: number, timeoutMs = READY_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await isCdpReady(port)) return;
    if (Date.now() > deadline)
      throw new Error(
        L(
          `Chrome devtools 端口 ${port} ${timeoutMs}ms 内未就绪`,
          `Chrome devtools port ${port} was not ready within ${timeoutMs}ms`,
        ),
      );
    await sleep(250);
  }
}

/** 自由端口探测已下沉 util/net（browser 与 computer 共用唯一实现），此处保留原导出点。 */
export { findFreePort } from '../util/net';
