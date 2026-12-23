import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';
import type { Page } from 'playwright-core';

import { withCdp } from '../../../scripts/harness/cdp.mjs';
import { beginRun, finishRun, recordAction, recordFailureArtifact } from '../../../scripts/harness/recorder.mjs';
import { Harness } from '../sdk/harness';

describe('E2E 失败证据链', () => {
  it('DOM 失败产生可解析 JSONL、错误签名与截图', async () => {
    const harness = await Harness.attach();
    const run = await beginRun(harness.paths, harness.instance, 'e2e:failure');
    const negative = await recordAction(run, 'e2e:failure', async () => {
      await harness.act('click-css', 'text=DefinitelyNotExists-E2E');
    }, { expectError: 'Timeout' });
    expect(negative.ok).toBe(true);
    expect(negative.expected).toBe(true);
    const { value: artifact } = await withCdp(harness.instance, async (page: Page) =>
      recordFailureArtifact(run, page, 'e2e-failure', { expected: true, action: 'e2e:failure' }),
    );
    expect(typeof artifact).toBe('string');
    if (typeof artifact !== 'string') throw new Error('failure artifact path missing');
    await finishRun(run, true);
    for (const name of ['actions.ndjson', 'errors.ndjson', 'perf.ndjson']) {
      const text = await readFile(`${run.dir}/${name}`, 'utf8');
      const lines = text.split(/\r?\n/).filter(Boolean);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
    }
    const actions = (await readFile(`${run.dir}/actions.ndjson`, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { action: string; ok: boolean; expected?: boolean });
    expect(actions.some((entry) => entry.action === 'e2e:failure' && entry.ok && entry.expected)).toBe(true);
    const manifest = JSON.parse(await readFile(`${run.dir}/manifest.json`, 'utf8')) as {
      ok: boolean;
      artifacts: string[];
      expectedFailures: Array<{ action: string }>;
      failureReasons: string[];
    };
    expect(manifest.ok).toBe(true);
    expect(manifest.expectedFailures.some((entry) => entry.action === 'e2e:failure')).toBe(true);
    expect(manifest.failureReasons).toEqual([]);
    expect(manifest.artifacts).toContain(artifact);
    const errors = await readFile(`${run.dir}/errors.ndjson`, 'utf8');
    expect(errors).toContain('TimeoutError');
    expect(errors).toContain('"expected":true');
    expect(errors).not.toContain('"expected":false');
    const { stat } = await import('node:fs/promises');
    const info = await stat(artifact);
    expect(info.size).toBeGreaterThan(100);
  });
});
