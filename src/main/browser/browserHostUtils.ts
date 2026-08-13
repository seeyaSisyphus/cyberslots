/**
 * browser use 宿主共用原语 —— 纯 Node 工具（无 playwright/electron 依赖，
 * vitest 直测）：自由端口、CDP 就绪探测、DevToolsActivePort 解析。
 * 受管/日常两种宿主共用，避免各自复制一份生命周期样板。
 */

import { createServer } from 'node:net';

/** CDP 就绪探测默认超时（受管/日常宿主共用）。 */
export const READY_TIMEOUT_MS = 30_000;

/** IPv4/IPv6 双栈探测（Windows 上其他进程可能占用 127.0.0.1 而浏览器只绑 [::1]）。 */
const LOOPBACK_HOSTS = ['127.0.0.1', '[::1]'] as const;

/** 解析 Chrome DevToolsActivePort 文件内容（首行为端口，次行为 ws 路径；
 *  本服务只取端口，路径由 connectOverCDP 自行发现）。非法内容返回 undefined。 */
export function parseDevToolsActivePort(content: string): { port: number } | undefined {
  const port = Number(
    content
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean),
  );
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  return { port };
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
    if (Date.now() > deadline) throw new Error(`Chrome devtools 端口 ${port} ${timeoutMs}ms 内未就绪`);
    await sleep(250);
  }
}

/** 自由端口探测（绑定即释放；与既有实现语义一致）。 */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
