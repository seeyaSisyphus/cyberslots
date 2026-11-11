// @vitest-environment jsdom
/**
 * qoderCatalogLoader 回归 —— 目录缓存不能「一次写入永久有效」。
 *
 * 事故背景（2026-11-09）：用户在 `~/.qoder/settings.json` 里新增 `wb` provider
 * （6 个模型）后，**手机端立刻能看到 `wb/*`，桌面端设置页/选择器兜底一直看不到**。
 * 两边数据源不同：
 *   · 手机端 = 活会话的 runtime 快照（引擎重新 `session/new` 就带上新 provider）；
 *   · 桌面端 = 进程级 ACP 目录缓存（探针一次写入，无 TTL）。
 * 而渲染层 loader 只要 `qoderModels.length > 0` 就直接 return —— 连主进程那次
 * 「指纹失效 → 重探」的 IPC 都不发，于是桌面永远停在旧目录。
 *
 * 这里钉住 TTL 语义：TTL 内短路（不重复起探针进程），过期后必须重新拉取。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { QoderCatalogSnapshot } from '@shared/ipc';
import { QODER_CATALOG_TTL_MS, loadQoderCatalogAction, resetQoderCatalogLoaderForTest } from './qoderCatalogLoader';

interface Slice {
  qoderModels: QoderCatalogSnapshot['models'];
}

function harness(): {
  get: () => Slice;
  set: (patch: Partial<Slice>) => void;
  state: () => Slice;
} {
  let state: Slice = { qoderModels: [] };
  return {
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
    },
    state: () => state,
  };
}

const teamA = { slug: 'Ultimate-200K', efforts: [] };
const teamB = { slug: 'wb/deepseek-flash', efforts: [] };

beforeEach(() => {
  resetQoderCatalogLoaderForTest();
  (window as unknown as { cyberslots: unknown }).cyberslots = {};
});

afterEach(() => {
  vi.restoreAllMocks();
  resetQoderCatalogLoaderForTest();
});

describe('loadQoderCatalogAction', () => {
  it('TTL 内短路：已有目录时不重复发 IPC', async () => {
    const h = harness();
    const get = vi.fn().mockResolvedValue({ models: [teamA], cliIdentity: '/usr/local/bin/qodercli' });
    (window as unknown as { cyberslots: { qoderCatalogGet: unknown } }).cyberslots.qoderCatalogGet = get;

    const first = await loadQoderCatalogAction({ get: h.get, set: h.set });
    expect(first?.models).toHaveLength(1);
    expect(h.state().qoderModels.map((m) => m.slug)).toEqual(['Ultimate-200K']);

    const second = await loadQoderCatalogAction({ get: h.get, set: h.set });
    expect(second).toBeUndefined();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('★ TTL 过期后重新拉取：新 provider 能进入桌面目录', async () => {
    const h = harness();
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const get = vi
      .fn()
      .mockResolvedValueOnce({ models: [teamA], cliIdentity: 'cli' })
      .mockResolvedValueOnce({ models: [teamA, teamB], cliIdentity: 'cli' });
    (window as unknown as { cyberslots: { qoderCatalogGet: unknown } }).cyberslots.qoderCatalogGet = get;

    await loadQoderCatalogAction({ get: h.get, set: h.set });
    expect(h.state().qoderModels.map((m) => m.slug)).toEqual(['Ultimate-200K']);

    now += QODER_CATALOG_TTL_MS + 1; // 用户新增 wb provider 后过了 TTL
    await loadQoderCatalogAction({ get: h.get, set: h.set });
    expect(get).toHaveBeenCalledTimes(2);
    expect(h.state().qoderModels.map((m) => m.slug)).toEqual(['Ultimate-200K', 'wb/deepseek-flash']);
  });

  it('force 立即重取（设置页「刷新」不受 TTL 限制）', async () => {
    const h = harness();
    const get = vi.fn().mockResolvedValue({ models: [teamA], cliIdentity: 'cli' });
    (window as unknown as { cyberslots: { qoderCatalogGet: unknown } }).cyberslots.qoderCatalogGet = get;

    await loadQoderCatalogAction({ get: h.get, set: h.set });
    await loadQoderCatalogAction({ get: h.get, set: h.set, force: true });
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenLastCalledWith(true);
  });

  it('失败不回写（空目录不得清掉已知模型）', async () => {
    const h = harness();
    h.set({ qoderModels: [teamA] });
    const get = vi.fn().mockRejectedValue(new Error('probe timeout'));
    (window as unknown as { cyberslots: { qoderCatalogGet: unknown } }).cyberslots.qoderCatalogGet = get;

    const snap = await loadQoderCatalogAction({ get: h.get, set: h.set, force: true });
    expect(snap?.models).toEqual([]);
    expect(h.state().qoderModels.map((m) => m.slug)).toEqual(['Ultimate-200K']);
  });
});
