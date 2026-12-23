import { createServer, type Server } from 'node:http';

import { afterEach, describe, expect, it } from 'vitest';

import { settleSession } from './profile.mjs';

let server: Server | undefined;

afterEach(async () => {
  if (!server) return;
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

async function settleServer(results: Array<Record<string, unknown>>): Promise<{ instance: { harnessPort: number; token: string }; getCalls: () => number }> {
  let calls = 0;
  server = createServer((req, res) => {
    calls += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(results[Math.min(calls - 1, results.length - 1)]));
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('settle test server has no port');
  return { instance: { harnessPort: address.port, token: 'test' }, getCalls: () => calls };
}

describe('settleSession 有界等待', () => {
  it('pending 后 settled 时持续查询，直到主进程给出完成证据', async () => {
    const { instance, getCalls } = await settleServer([
      { settled: false, reason: 'turn-or-retry-pending' },
      { settled: false, reason: 'turn-or-retry-pending' },
      { settled: true, reason: 'settled' },
    ]);
    const result = await settleSession(instance, { sessionId: 's-1', timeoutMs: 2_000, intervalMs: 1 });
    expect(result.settled).toBe(true);
    expect(getCalls()).toBe(3);
  });

  it('timeoutMs=0 保持即时查询，HANG 不会被误判为 settled', async () => {
    const { instance, getCalls } = await settleServer([{ settled: false, reason: 'turn-or-retry-pending' }]);
    const result = await settleSession(instance, { sessionId: 'hang', timeoutMs: 0 });
    expect(result).toMatchObject({ settled: false, reason: 'turn-or-retry-pending' });
    expect(getCalls()).toBe(1);
  });
});
