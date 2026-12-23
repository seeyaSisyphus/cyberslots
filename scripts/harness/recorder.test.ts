import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockHarnessRequest, mockScreenshot } = vi.hoisted(() => ({
  mockHarnessRequest: vi.fn(),
  mockScreenshot: vi.fn(),
}));

vi.mock('./profile.mjs', () => ({ harnessRequest: mockHarnessRequest }));
vi.mock('./cdp.mjs', () => ({ screenshot: mockScreenshot }));

import { beginRun, finishRun, recordAction, recordArtifact, recordFailureArtifact } from './recorder.mjs';

let root = '';
let paths: Record<string, unknown>;
let instance: Record<string, unknown>;

beforeEach(async () => {
  root = join(tmpdir(), `cs-recorder-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  const runsDir = join(root, 'runs');
  paths = {
    profile: 'recorder-test',
    profileDir: join(root, 'profile'),
    currentRunFile: join(root, 'current-run.json'),
    runsDir,
  };
  instance = {
    bootId: 'boot-test',
    canonicalUserData: join(root, 'profile', 'userdata'),
    health: {
      hmr: false,
      headless: false,
      dpr: 1,
      zoomFactor: 1,
      visibilityState: 'visible',
      electron: 'test-electron',
      node: 'test-node',
    },
  };
  mockHarnessRequest.mockImplementation(async (_instance, _method, path) => {
    if (path === '/logs/flush') {
      return {
        ipc: [],
        renderer: { ack: { accepted: 1, written: 1 }, stats: { droppedEntries: 0, failedBatches: 0, buffered: 0 } },
        mobile: { unavailable: true },
      };
    }
    if (path === '/health') return instance.health;
    return { ok: true };
  });
  mockScreenshot.mockImplementation(async (_page, file: string) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    return file;
  });
});

afterEach(async () => {
  vi.clearAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('Harness recorder 结论与证据', () => {
  it('预期异常保留 expected JSONL 与真实环境元数据，但不判 run 失败', async () => {
    const run = await beginRun(paths, instance, 'negative');
    expect((await stat(join(run.dir, 'errors.ndjson'))).isFile()).toBe(true);
    const result = await recordAction(run, 'negative', async () => {
      throw new Error('Timeout 5000ms while locating intentional missing element');
    }, { expectError: 'Timeout' });
    expect(result).toMatchObject({ ok: true, expected: true });
    await finishRun(run, true);
    const manifest = JSON.parse(await readFile(run.manifestFile, 'utf8'));
    expect(manifest).toMatchObject({ ok: true, hmr: false, headless: false, errorCount: 0, failureReasons: [] });
    expect(manifest.expectedFailures).toHaveLength(1);
    const errors = (await readFile(join(run.dir, 'errors.ndjson'), 'utf8')).trim().split(/\r?\n/).map((line) => JSON.parse(line));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ expected: true, source: 'action' });
    expect(errors[0].signature).not.toContain('5000ms');
  });

  it('真实失败不会被后续成功 flush 覆盖，报告保留首次与最后失败', async () => {
    const run = await beginRun(paths, instance, 'broken');
    await expect(recordAction(run, 'broken', async () => {
      throw new Error('real action failure');
    })).rejects.toThrow('real action failure');
    await recordAction(run, 'logs:flush', async () => ({ ok: true }));
    await finishRun(run, true);
    const manifest = JSON.parse(await readFile(run.manifestFile, 'utf8'));
    expect(manifest.ok).toBe(false);
    expect(manifest.lastAction).toBe('logs:flush');
    expect(manifest.lastActionOk).toBe(true);
    expect(manifest.firstFailureAction).toBe('broken');
    expect(manifest.lastFailureAction).toBe('broken');
    expect(manifest.failureReasons.join('\n')).toContain('real action failure');
    const report = await readFile(join(run.dir, 'report.md'), 'utf8');
    expect(report).toContain('run status: FAIL');
    expect(report).toContain('first failure action: broken');
    expect(report).toContain('real action failure');
  });

  it('成功截图和预期失败截图进入 manifest，均不制造假失败', async () => {
    const run = await beginRun(paths, instance, 'screenshot');
    const page = { url: () => 'http://127.0.0.1:7777/' };
    const successful = await recordArtifact(run, page, 'visual', { action: 'screenshot' });
    const expected = await recordFailureArtifact(run, page, 'intentional-negative', { expected: true, action: 'negative' });
    await finishRun(run, true);
    const manifest = JSON.parse(await readFile(run.manifestFile, 'utf8'));
    expect(manifest.ok).toBe(true);
    expect(manifest.artifacts).toEqual([successful, expected]);
    expect(manifest.artifactRecords).toHaveLength(2);
    expect(manifest.artifactRecords[0]).toMatchObject({ action: 'screenshot', pageUrl: 'http://127.0.0.1:7777/', expectedFailure: false });
    expect(manifest.artifactRecords[1]).toMatchObject({ action: 'negative', expectedFailure: true });
    expect(manifest.failureReasons).toEqual([]);
  });

  it('/trace/run 租约失败也留下带上下文的失败证据', async () => {
    mockHarnessRequest.mockImplementation(async (_instance, _method, path) => {
      if (path === '/trace/run') throw new Error('POST /trace/run request failed: The operation was aborted due to timeout');
      return { ok: true };
    });
    await expect(beginRun(paths, instance, 'mobile:pair')).rejects.toThrow('/trace/run');
    const current = JSON.parse(await readFile(paths.currentRunFile as string, 'utf8'));
    const manifest = JSON.parse(await readFile(join(current.dir, 'manifest.json'), 'utf8'));
    expect(manifest.ok).toBe(false);
    expect(manifest.lastAction).toBe('mobile:pair');
    expect(manifest.failureReasons.join('\n')).toContain('/trace/run');
    const errors = await readFile(join(current.dir, 'errors.ndjson'), 'utf8');
    expect(errors).toContain('trace.run');
    expect(errors).toContain('aborted due to timeout');
  });

  it('声明预期异常但未发生或错误不匹配时必须失败', async () => {
    const run = await beginRun(paths, instance, 'expected-missing');
    const missing = await recordAction(run, 'expected-missing', async () => ({ ok: true }), { expectError: 'Timeout' });
    expect(missing.ok).toBe(false);
    expect(missing.reasons).toContain('expected-error-missing');
    await expect(recordAction(run, 'expected-mismatch', async () => {
      throw new Error('different failure');
    }, { expectError: 'Timeout' })).rejects.toThrow('different failure');
    const manifest = JSON.parse(await readFile(run.manifestFile, 'utf8'));
    expect(manifest.ok).toBe(false);
    expect(manifest.failureReasons.join('\n')).toContain('expected-error-missing');
    expect(manifest.failureReasons.join('\n')).toContain('expected-error-mismatch');
  });
});
