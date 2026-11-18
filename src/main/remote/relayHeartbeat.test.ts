/**
 * relay.js 心跳容忍窗口（多拍失联判死 + 入站业务帧保活）真实子进程测试。
 *
 * 为什么起真子进程：`resources/relay-server/relay.js` 是独立 CJS 脚本，import 即
 * listen。这里注入 `RELAY_HEARTBEAT_MS=100` 毫秒级驱动真进程，用收到 `ping` 的拍数
 * （而非脆弱墙钟断言）验证：
 *   1. 手机 client 连续 4 拍未响应才被 terminate（前 2～3 拍不断，覆盖短切后台挂起）；
 *   2. 桌面 host 连续 2 拍未响应即被 terminate；
 *   3. client 不回 pong 但持续发送合法业务帧时，`ws.on('message')` 复位计数保持存活。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';

import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const RELAY_JS = join(ROOT, 'resources', 'relay-server', 'relay.js');
const SECRET = 'test-secret-for-relay-heartbeat-guard';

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

function waitClose(ws: WebSocket): Promise<number> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve(1006);
  return new Promise((resolve) => {
    ws.once('close', (code) => resolve(code));
  });
}

let child: ChildProcess | undefined;
let wsBase = '';

beforeAll(async () => {
  const port = await freePort();
  wsBase = `ws://127.0.0.1:${port}`;
  child = spawn(process.execPath, [RELAY_JS], {
    env: {
      ...process.env,
      RELAY_PORT: String(port),
      RELAY_HOST_SECRET: SECRET,
      RELAY_HEARTBEAT_MS: '100',
      RELAY_PARENT_PID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = Promise.withResolvers<void>();
  child.stdout?.on('data', (buf: Buffer) => {
    if (buf.toString().includes('relay listening')) ready.resolve();
  });
  child.stderr?.on('data', (buf: Buffer) => {
    if (/Error|error:/.test(buf.toString())) ready.reject(new Error(`relay 启动失败: ${buf.toString()}`));
  });
  child.on('exit', (code) => ready.reject(new Error(`relay 提前退出 code=${code}`)));
  await ready.promise;
}, 20_000);

afterAll(() => {
  child?.kill();
});

describe('relay.js 心跳多拍宽限与入站保活', () => {
  it('client 不回 pong 时容忍至第 4 拍后才断开（前 3 拍存活）', async () => {
    const hostId = randomUUID();
    const host = new WebSocket(`${wsBase}?role=host&id=${hostId}`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    await waitOpen(host);

    const client = new WebSocket(`${wsBase}?role=client&id=${hostId}`, { autoPong: false });
    client.pong = () => {};
    let pings = 0;
    let closedAtPing = -1;
    client.on('ping', () => {
      pings += 1;
    });
    const closed = waitClose(client).then((code) => {
      closedAtPing = pings;
      return code;
    });
    await waitOpen(client);

    const code = await closed;
    expect(code).toBe(1006);
    expect(closedAtPing).toBe(4);

    host.close();
    await waitClose(host);
  }, 60_000);

  it('host 不回 pong 时连续 2 拍后即被断开', async () => {
    const hostId = randomUUID();
    const host = new WebSocket(`${wsBase}?role=host&id=${hostId}`, {
      headers: { Authorization: `Bearer ${SECRET}` },
      autoPong: false,
    });
    host.pong = () => {};
    let pings = 0;
    let closedAtPing = -1;
    host.on('ping', () => {
      pings += 1;
    });
    const closed = waitClose(host).then((code) => {
      closedAtPing = pings;
      return code;
    });
    await waitOpen(host);

    const code = await closed;
    expect(code).toBe(1006);
    expect(closedAtPing).toBe(2);
  }, 60_000);

  it('client 不回 pong 但持续发业务帧时，message 复位计数保持连接存活', async () => {
    const hostId = randomUUID();
    const host = new WebSocket(`${wsBase}?role=host&id=${hostId}`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    await waitOpen(host);

    const client = new WebSocket(`${wsBase}?role=client&id=${hostId}`, { autoPong: false });
    client.pong = () => {};
    let pings = 0;
    let closed = false;
    client.on('close', () => {
      closed = true;
    });
    const sixPings = Promise.withResolvers<void>();
    client.on('ping', () => {
      pings += 1;
      // 用合法业务帧替代 pong，验证 ws.on('message') 复位 missedPings
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ v: 1, rpc: { jsonrpc: '2.0', id: pings, method: 'device.ping' } }));
      }
      if (pings >= 6) sixPings.resolve();
    });
    await waitOpen(client);

    await sixPings.promise;
    expect(closed).toBe(false);
    expect(client.readyState).toBe(WebSocket.OPEN);

    client.close();
    host.close();
    await Promise.all([waitClose(client), waitClose(host)]);
  }, 60_000);
});
