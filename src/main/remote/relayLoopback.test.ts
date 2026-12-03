/**
 * relay.js 回环代理模式（RELAY_HOST=127.0.0.1 + RELAY_TRUST_PROXY_IP=1）真进程测试。
 *
 * 验证两件事：
 *  1. 绑定 127.0.0.1 时 host 与 client 可正常建连转发；
 *  2. 启用 RELAY_TRUST_PROXY_IP=1 时按 X-Forwarded-For 区分真实客户端 IP 限流桶，
 *     避免 Tailscale Serve / 本机反代把所有客户端连同桌面腿挤进同一个 127.0.0.1 限流槽。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createConnection, createServer } from 'node:net';
import { request } from 'node:http';
import { join } from 'node:path';

import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const RELAY_JS = join(ROOT, 'resources', 'relay-server', 'relay.js');
const SECRET = 'test-secret-for-relay-loopback-guard';

async function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const srv = createServer();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      reject(new Error('no port'));
      return;
    }
    const { port } = addr;
    srv.close(() => resolve(port));
  });
  return promise;
}

function waitOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });
}

function connectAndAwaitCloseOrStable(url: string, headers?: Record<string, string>): Promise<{ ws: WebSocket; closedCode?: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    let closedCode: number | undefined;
    const timer = setTimeout(() => {
      if (closedCode === undefined) resolve({ ws });
    }, 120);
    ws.on('close', (code) => {
      closedCode = code;
      clearTimeout(timer);
      resolve({ ws, closedCode });
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

let child: ChildProcess | undefined;
let wsBase = '';
let staticDir = '';

beforeAll(async () => {
  staticDir = mkdtempSync(join(tmpdir(), 'cs-relay-loopback-'));
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html></html>', 'utf8');
  const port = await freePort();
  wsBase = `ws://127.0.0.1:${port}`;
  child = spawn(process.execPath, [RELAY_JS], {
    env: {
      ...process.env,
      RELAY_HOST: '127.0.0.1',
      RELAY_PORT: String(port),
      RELAY_TRUST_PROXY_IP: '1',
      RELAY_HOST_SECRET: SECRET,
      RELAY_STATIC_DIR: staticDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolve, reject) => {
    let out = '';
    const t = setTimeout(() => reject(new Error(`relay start timeout: ${out}`)), 8000);
    child!.stdout!.on('data', (d: Buffer) => {
      out += d.toString();
      if (out.includes('listening')) {
        clearTimeout(t);
        resolve();
      }
    });
    child!.stderr!.on('data', (d: Buffer) => {
      out += d.toString();
    });
    child!.once('exit', (code) => {
      clearTimeout(t);
      reject(new Error(`relay exited early (${code}): ${out}`));
    });
  });
});

afterAll(() => {
  if (child && !child.killed) child.kill();
  if (staticDir) rmSync(staticDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('relay.js 回环绑定与 X-Forwarded-For 分桶', () => {
  it('畸形静态路径与 WebSocket URL 只拒绝当前请求，不打崩 relay 进程', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${wsBase.replace('ws://', 'http://')}/%`, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(400);

    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: Number(wsBase.split(':').at(-1)) }, () => {
        socket.write(
          'GET http://[ HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      socket.on('error', reject);
      socket.on('data', () => undefined);
      setTimeout(() => {
        socket.destroy();
        resolve();
      }, 100);
    });
    expect(child?.exitCode).toBeNull();

    const host = new WebSocket(`${wsBase}/?role=host&id=${randomUUID()}`, { headers: { Authorization: `Bearer ${SECRET}` } });
    await waitOpen(host);
    host.close();
  });

  it('RELAY_TRUST_PROXY_IP=1 时不同 X-Forwarded-For 客户端不受 127.0.0.1 共享上限 16 误杀，同 IP 仍受限', async () => {
    const hosts: WebSocket[] = [];
    const clients: WebSocket[] = [];
    try {
      const hostIds = [randomUUID(), randomUUID(), randomUUID()];
      for (const hid of hostIds) {
        const host = new WebSocket(`${wsBase}/?role=host&id=${hid}`, {
          headers: { Authorization: `Bearer ${SECRET}` },
        });
        await waitOpen(host);
        hosts.push(host);
      }

      // 3 个 host × 6 个 client = 18 条连接（> MAX_CONNS_PER_IP=16），各自带不同 X-Forwarded-For 应全部存活
      for (let i = 0; i < 18; i++) {
        const hid = hostIds[i % hostIds.length]!;
        const res = await connectAndAwaitCloseOrStable(`${wsBase}/?role=client&id=${hid}`, {
          'X-Forwarded-For': `100.64.0.${10 + i}`,
        });
        expect(res.closedCode).toBeUndefined();
        clients.push(res.ws);
      }

      // 释放上一批客户端，避免先撞上 MAX_CLIENTS_PER_HOST=8；再测同一 IP 上限 16（含 3 条无 XFF 的同机 host 不冲突）
      while (clients.length > 0) clients.pop()!.close();
      await new Promise((r) => setTimeout(r, 80));

      // 同一 X-Forwarded-For IP 连续占满 16 条，第 17 条必须被 4029 拒绝（规则本身仍在生效）
      const sameIpClients: WebSocket[] = [];
      try {
        for (let i = 0; i < 16; i++) {
          const hid = hostIds[i % hostIds.length]!;
          const res = await connectAndAwaitCloseOrStable(`${wsBase}/?role=client&id=${hid}`, {
            'X-Forwarded-For': '100.64.99.99',
          });
          expect(res.closedCode).toBeUndefined();
          sameIpClients.push(res.ws);
        }
        const blocked = await connectAndAwaitCloseOrStable(`${wsBase}/?role=client&id=${hostIds[0]!}`, {
          'X-Forwarded-For': '100.64.99.99',
        });
        expect(blocked.closedCode).toBe(4029);
      } finally {
        for (const w of sameIpClients) w.close();
      }
      await new Promise((r) => setTimeout(r, 80));

      // 非法 XFF 不得生成任意限流桶：与无 XFF 的本机 host 共用 127.0.0.1 上限。
      const invalidXffClients: WebSocket[] = [];
      try {
        for (let i = 0; i < 13; i++) {
          const hid = hostIds[i % hostIds.length]!;
          const res = await connectAndAwaitCloseOrStable(`${wsBase}/?role=client&id=${hid}`, {
            'X-Forwarded-For': `not-an-ip-${i}`,
          });
          expect(res.closedCode).toBeUndefined();
          invalidXffClients.push(res.ws);
        }
        const blocked = await connectAndAwaitCloseOrStable(`${wsBase}/?role=client&id=${hostIds[0]!}`, {
          'X-Forwarded-For': 'still-not-an-ip',
        });
        expect(blocked.closedCode).toBe(4029);
      } finally {
        for (const w of invalidXffClients) w.close();
      }
    } finally {
      for (const w of [...clients, ...hosts]) w.close();
    }
  });
});
