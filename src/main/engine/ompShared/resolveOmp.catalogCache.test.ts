import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
const logWarnMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: logWarnMock, error: vi.fn() },
}));

import {
  OMP_CATALOG_FAIL_TTL_MS,
  fetchOmpCatalogCached,
  invalidateOmpCatalogFailureCache,
  resetOmpCatalogCacheForTest,
} from './resolveOmp';

function makeFakeChild(result: { stdout?: string; stderr?: string; exitCode?: number }) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { setEncoding: () => void };
    stderr: EventEmitter & { setEncoding: () => void };
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.kill = vi.fn();
  queueMicrotask(() => {
    if (result.stdout) child.stdout.emit('data', result.stdout);
    if (result.stderr) child.stderr.emit('data', result.stderr);
    child.emit('close', result.exitCode ?? 0);
  });
  return child;
}

describe('fetchOmpCatalogCached — 失败冷却与刷新绕过', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetOmpCatalogCacheForTest();
    spawnMock.mockReset();
    logWarnMock.mockReset();
  });

  afterEach(() => {
    resetOmpCatalogCacheForTest();
    vi.useRealTimers();
  });

  it('无凭据失败后在 60s 冷却期内复用失败结果且不重复 spawn/warn，到期自动重探', async () => {
    spawnMock.mockImplementation(() => makeFakeChild({ stderr: 'error: not logged in', exitCode: 1 }));

    const first = await fetchOmpCatalogCached(false);
    expect(first.models).toEqual([]);
    expect(first.error).toContain('not logged in');
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(logWarnMock).toHaveBeenCalledTimes(1);

    // 冷却期内再次非 force 调用：直接返回缓存失败结果，不再 spawn / 不再 warn
    await vi.advanceTimersByTimeAsync(OMP_CATALOG_FAIL_TTL_MS - 1_000);
    const second = await fetchOmpCatalogCached(false);
    expect(second).toEqual(first);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(logWarnMock).toHaveBeenCalledTimes(1);

    // 超过 60s 冷却窗后再次调用：重新探测
    await vi.advanceTimersByTimeAsync(1_500);
    await fetchOmpCatalogCached(false);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(logWarnMock).toHaveBeenCalledTimes(2);
  });

  it('force=true 与 invalidateOmpCatalogFailureCache() 均绕过失败冷却，成功后清除失败态', async () => {
    spawnMock.mockImplementationOnce(() => makeFakeChild({ stderr: 'error: no credentials', exitCode: 1 }));
    const failed = await fetchOmpCatalogCached(false);
    expect(failed.error).toContain('no credentials');
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // force=true 立即绕过冷却；这次返回有效目录并清掉失败缓存
    const okPayload = JSON.stringify([{ selector: 'deepseek/deepseek-chat', provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat' }]);
    spawnMock.mockImplementationOnce(() => makeFakeChild({ stdout: okPayload, exitCode: 0 }));
    const forcedOk = await fetchOmpCatalogCached(true);
    expect(forcedOk.error).toBeUndefined();
    expect(forcedOk.models).toHaveLength(1);
    expect(spawnMock).toHaveBeenCalledTimes(2);

    // 再次失败后，显式 invalidateOmpCatalogFailureCache 立即放行非 force 重探
    resetOmpCatalogCacheForTest();
    spawnMock.mockImplementationOnce(() => makeFakeChild({ stderr: 'error: temp fail', exitCode: 1 }));
    await fetchOmpCatalogCached(false);
    expect(spawnMock).toHaveBeenCalledTimes(3);

    invalidateOmpCatalogFailureCache();
    spawnMock.mockImplementationOnce(() => makeFakeChild({ stdout: okPayload, exitCode: 0 }));
    const recovered = await fetchOmpCatalogCached(false);
    expect(recovered.models).toHaveLength(1);
    expect(spawnMock).toHaveBeenCalledTimes(4);
  });
});
