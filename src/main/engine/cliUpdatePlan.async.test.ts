import { beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTestAppSettings } from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const resolver = vi.hoisted(() => ({
  sync: vi.fn(),
  async: vi.fn(),
}));

vi.mock('./plugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./plugins')>();
  return {
    ...actual,
    enginePlugin: () => ({
      cliSpec: {
        resolve: resolver.sync,
        resolveAsync: resolver.async,
      },
    }),
  };
});

import { computeEngineCliPlan } from './cliUpdatePlan';

describe('computeEngineCliPlan async resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolver.sync.mockImplementation(() => {
      throw new Error('version plan must not use the synchronous Pi resolver');
    });
    resolver.async.mockResolvedValue({
      command: process.execPath,
      args: ['source.ts'],
      installType: 'native',
    });
  });

  it('优先使用异步 CLI 解析，快照超时后也不回落同步 Node 探测（issue #47）', async () => {
    const { info } = await computeEngineCliPlan({
      engine: 'pi',
      settings: makeTestAppSettings(),
      currentVersion: '1.11.0',
      installed: true,
      force: false,
    });
    expect(info).toMatchObject({ state: 'unmanaged', channel: 'native', current: '1.11.0' });
    expect(resolver.async).toHaveBeenCalledTimes(1);
    expect(resolver.sync).not.toHaveBeenCalled();
  });
});
