import { beforeEach, describe, expect, it, vi } from 'vitest';

const probeMocks = vi.hoisted(() => ({
  spawnProbe: vi.fn(),
  resolveSystemNode: vi.fn(),
  resolveSystemNodeAsync: vi.fn(),
}));

vi.mock('./spawnProbe', () => ({ spawnProbe: probeMocks.spawnProbe }));
vi.mock('./systemNode', () => ({
  resolveSystemNode: probeMocks.resolveSystemNode,
  resolveSystemNodeAsync: probeMocks.resolveSystemNodeAsync,
}));
vi.mock('../platform/npmExecutable', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../platform/npmExecutable')>();
  return {
    ...actual,
    resolveNpmCliJs: () => ({ npmCliJs: '/mock/npm/bin/npm-cli.js', source: 'path' }),
  };
});

import {
  latestFor,
  npmGlobalPrefixAsync,
  npmRegistryAsync,
  resetLatestCache,
  resetNpmGlobalPrefixCache,
  resetNpmRegistryCache,
} from './cliUpdateDiscovery';

describe('cliUpdateDiscovery async npm helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    probeMocks.resolveSystemNode.mockImplementation(() => {
      throw new Error('UI npm probe must not resolve Node synchronously');
    });
    probeMocks.resolveSystemNodeAsync.mockResolvedValue('/fnm/node.exe');
    resetLatestCache();
    resetNpmGlobalPrefixCache();
    resetNpmRegistryCache();
  });

  it('npmRegistryAsync 单飞复用且 Node 解析不回落 spawnSync（issue #47）', async () => {
    probeMocks.spawnProbe.mockResolvedValue({
      status: 0,
      stdout: 'https://registry.example.com/\n',
      stderr: '',
      timedOut: false,
      aborted: false,
    });
    const [a, b] = await Promise.all([npmRegistryAsync(), npmRegistryAsync()]);
    expect(a).toBe('https://registry.example.com');
    expect(b).toBe(a);
    expect(probeMocks.spawnProbe).toHaveBeenCalledTimes(1);
    expect(probeMocks.resolveSystemNodeAsync).toHaveBeenCalledTimes(1);
    expect(probeMocks.resolveSystemNode).not.toHaveBeenCalled();
  });

  it('npmGlobalPrefixAsync 单飞复用且 Node 解析不回落 spawnSync（issue #47）', async () => {
    probeMocks.spawnProbe.mockResolvedValue({
      status: 0,
      stdout: '/fnm/global\n',
      stderr: '',
      timedOut: false,
      aborted: false,
    });
    const [a, b] = await Promise.all([npmGlobalPrefixAsync(), npmGlobalPrefixAsync()]);
    expect(a).toBe('/fnm/global');
    expect(b).toBe(a);
    expect(probeMocks.spawnProbe).toHaveBeenCalledTimes(1);
    expect(probeMocks.resolveSystemNodeAsync).toHaveBeenCalledTimes(1);
    expect(probeMocks.resolveSystemNode).not.toHaveBeenCalled();
  });

  it('latestFor 的 npm view 同样只走异步 Node 解析（issue #47）', async () => {
    probeMocks.spawnProbe.mockResolvedValue({
      status: 0,
      stdout: '"1.11.0"\n',
      stderr: '',
      timedOut: false,
      aborted: false,
    });
    await expect(latestFor('@earendil-works/pi-coding-agent', true)).resolves.toEqual({ value: '1.11.0' });
    expect(probeMocks.resolveSystemNodeAsync).toHaveBeenCalledTimes(1);
    expect(probeMocks.resolveSystemNode).not.toHaveBeenCalled();
  });
});
