import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { harnessRequest } from '../../../scripts/harness/profile.mjs';
import { Harness } from '../sdk/harness';

describe('E2E 可观测性与游标', () => {
  it('日志 ACK 有真实分类计数，跨 boot 游标显式 reset', async () => {
    const harness = await Harness.attach();
    const marker = `e2e-log-${crypto.randomUUID()}`;
    await harness.act('evaluate', `window.__CS_HARNESS__.probeLog(${JSON.stringify(marker)})`);
    const flushed = await harness.flush() as {
      renderer: {
        ack: {
          accepted: number;
          written: number;
          failedWrite: number;
          failedBuild: number;
          droppedOverLimit: number;
        };
      };
      mobile: { unavailable: boolean };
    };
    expect(flushed.renderer.ack.failedWrite).toBe(0);
    expect(flushed.renderer.ack.failedBuild).toBe(0);
    expect(flushed.renderer.ack.droppedOverLimit).toBe(0);
    expect(flushed.renderer.ack.accepted).toBeGreaterThan(0);
    expect(flushed.renderer.ack.written).toBeGreaterThan(0);
    expect(flushed.mobile.unavailable).toBe(true);
    await harness.flush();
    const day = new Date().toLocaleDateString('sv-SE');
    const rendererLog = await readFile(join(harness.paths.userdata, 'logs', `renderer-${day}.jsonl`), 'utf8');
    expect(rendererLog).toContain(marker);
    expect(rendererLog).toContain('harness.e2e');
    const ring = await harnessRequest(harness.instance, 'GET', '/events/ring?since=old-boot:1');
    expect(ring).toMatchObject({ gap: true, reset: true });
  });
});
