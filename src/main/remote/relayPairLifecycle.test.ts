import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';

import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const RELAY_JS = join(import.meta.dirname, '..', '..', '..', 'resources', 'relay-server', 'relay.js');
const SECRET = 'test-secret-for-relay-pair-lifecycle';
let child: ChildProcess | undefined;
let wsBase = '';

async function freePort(): Promise<number> {
  const srv = createServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const address = srv.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  const { port } = address;
  srv.close();
  await once(srv, 'close');
  return port;
}

async function waitOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return;
  await Promise.race([
    once(ws, 'open'),
    once(ws, 'error').then(([err]) => Promise.reject(err)),
    new Promise((_, reject) => setTimeout(() => reject(new Error('ws open timeout')), 3000)),
  ]);
}

function connectStable(url: string): Promise<{ ws: WebSocket; code?: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => resolve({ ws }), 150);
    ws.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ws, code });
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

beforeAll(async () => {
  const port = await freePort();
  wsBase = `ws://127.0.0.1:${port}`;
  child = spawn(process.execPath, [RELAY_JS], {
    env: {
      ...process.env,
      RELAY_HOST: '127.0.0.1',
      RELAY_PORT: String(port),
      RELAY_HOST_SECRET: SECRET,
      RELAY_HEARTBEAT_MS: '50',
      RELAY_HOST_GONE_GRACE_MS: '100',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  const deadline = Date.now() + 5000;
  while (!output.includes('listening')) {
    if (Date.now() > deadline) throw new Error('relay start timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

afterAll(async () => {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await once(child, 'exit');
});

describe('relay.js pair 换代生命周期', () => {
  it('旧 pair 的迟到 close 不删除已重连的新 pair', async () => {
    const hostId = randomUUID();
    const hostA = new WebSocket(`${wsBase}/?role=host&id=${hostId}`, { headers: { Authorization: `Bearer ${SECRET}` } });
    await waitOpen(hostA);
    const oldClient = new WebSocket(`${wsBase}/?role=client&id=${hostId}`);
    await waitOpen(oldClient);

    hostA.close();
    await new Promise((resolve) => setTimeout(resolve, 250));
    const hostB = new WebSocket(`${wsBase}/?role=host&id=${hostId}`, { headers: { Authorization: `Bearer ${SECRET}` } });
    await waitOpen(hostB);

    oldClient.terminate();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const next = await connectStable(`${wsBase}/?role=client&id=${hostId}`);
    expect(next.code).toBeUndefined();

    next.ws.close();
    hostB.close();
  });
});
