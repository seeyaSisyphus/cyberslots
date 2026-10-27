// @vitest-environment jsdom
/**
 * piCatalogLoader 定向回归 —— 目录回写的身份门与 revision。
 *
 * 事故背景（M5 R4）：主进程身份解析失败时快照不带 `cliIdentity`，旧实现只按
 * `models.length` 回写，会把 authority 上旧 CLI 的模型当成新路径目录展示；
 * 配置快照随后又可能用空 Pi 段清掉它。这里钉住 loader 侧的入口纪律。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PiConfigModelView } from '@shared/types';
import { loadPiCatalogAction, resetPiCatalogLoaderForTest } from './piCatalogLoader';
import { getPiCatalogRevision, resetPiCatalogRevision } from './piCatalogRevision';

const modelA: PiConfigModelView = {
  slug: 'anthropic/faux-a',
  provider: 'anthropic',
  modelID: 'faux-a',
  displayName: 'Faux A',
  efforts: ['off'],
  defaultEffort: 'off',
};

interface Slice {
  piModels: PiConfigModelView[];
}

function harness(): {
  get: () => Slice;
  set: (patch: Partial<Slice>) => void;
  state: () => Slice;
} {
  let state: Slice = { piModels: [] };
  return {
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
    },
    state: () => state,
  };
}

beforeEach(() => {
  resetPiCatalogLoaderForTest();
  resetPiCatalogRevision();
  (window as unknown as { cyberslots: unknown }).cyberslots = {};
});

afterEach(() => {
  vi.restoreAllMocks();
  resetPiCatalogLoaderForTest();
  resetPiCatalogRevision();
});

describe('loadPiCatalogAction', () => {
  it('★ 无 cliIdentity 的失败结果不得把旧模型回写（身份未解析 ≠ 新路径目录）', async () => {
    const h = harness();
    (window as unknown as { cyberslots: { piCatalogGet: unknown } }).cyberslots.piCatalogGet = vi.fn().mockResolvedValue({
      models: [modelA],
      error: 'Pi catalog probe identity timed out',
    });
    const snap = await loadPiCatalogAction({ get: h.get, set: h.set });
    expect(snap?.error).toContain('identity timed out');
    expect(h.state().piModels).toEqual([]);
    expect(getPiCatalogRevision()).toBe(0);
  });

  it('★ 空串 cliIdentity 同属「无身份」：模型不得回写', async () => {
    const h = harness();
    (window as unknown as { cyberslots: { piCatalogGet: unknown } }).cyberslots.piCatalogGet = vi.fn().mockResolvedValue({
      models: [modelA],
      cliIdentity: '',
    });
    await loadPiCatalogAction({ get: h.get, set: h.set });
    expect(h.state().piModels).toEqual([]);
    expect(getPiCatalogRevision()).toBe(0);
  });

  it('★ 同 CLI 的旧可靠目录（带 error）仍接受，并写入 revision', async () => {
    const h = harness();
    (window as unknown as { cyberslots: { piCatalogGet: unknown } }).cyberslots.piCatalogGet = vi.fn().mockResolvedValue({
      models: [modelA],
      cliIdentity: '/opt/pi-a',
      revision: 7,
      error: 'Pi catalog probe cleanup timed out',
    });
    await loadPiCatalogAction({ get: h.get, set: h.set });
    expect(h.state().piModels).toEqual([modelA]);
    expect(getPiCatalogRevision()).toBe(7);
  });
});
