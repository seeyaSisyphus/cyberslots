import { describe, expect, it } from 'vitest';

import { Harness } from '../sdk/harness';

describe('E2E 高速 API 基准', () => {
  it('100 次 sessionList 返回有效值、零错误并产生 raw 分位', async () => {
    const harness = await Harness.attach();
    const before = await harness.flush() as { ipc: Array<{ channel: string; totalCount: number }> };
    const beforeCount = before.ipc.find((entry) => entry.channel === 'session:list')?.totalCount ?? 0;
    for (let index = 0; index < 100; index += 1) {
      expect(Array.isArray(await harness.api('sessionList'))).toBe(true);
    }
    const perf = await harness.flush() as { ipc: Array<{ channel: string; count: number; totalCount: number; p50: number; p95: number; p99: number }> };
    const sessionList = perf.ipc.find((entry) => entry.channel === 'session:list');
    expect(sessionList).toBeDefined();
    expect(sessionList!.totalCount - beforeCount).toBeGreaterThanOrEqual(100);
    expect(sessionList!.count).toBeGreaterThanOrEqual(100);
    expect(sessionList!.p50).toBeGreaterThanOrEqual(0);
    expect(sessionList!.p95).toBeGreaterThanOrEqual(sessionList!.p50);
    expect(sessionList!.p99).toBeGreaterThanOrEqual(sessionList!.p95);
  });
});
