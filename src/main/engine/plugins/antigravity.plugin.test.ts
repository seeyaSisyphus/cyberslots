import { describe, expect, it, vi } from 'vitest';

import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';

const mocks = vi.hoisted(() => {
  const probedSlots: Array<{ slot: number; force: boolean }> = [];
  const cachedByKey = new Map<
    string,
    {
      models: Array<{ slug: string; displayName?: string; efforts: string[]; defaultEffort?: string }>;
      revision: number;
      cliIdentity: string;
      cliVersion?: string;
    }
  >();
  let snapshot: AntigravityAccountPoolSnapshot = {
    activeSlot: 1,
    queriedAt: 1,
    multiAccountSupported: true,
    accounts: [],
  };
  let cliVersion: string | undefined = '1.6.0';
  let probeFailureBySlot = new Map<number, string>();
  let probeReturnMissingIdentity = false;
  let restrictedPool = false;
  const usableSlots = new Set<number>([1, 2, 3, 4]);
  const pool = {
    get activeSlot() {
      return snapshot.activeSlot;
    },
    isSlotUsable: vi.fn((slot: number) => usableSlots.has(slot)),
    hasRestrictedSlot: vi.fn(() => restrictedPool),
    pickUsableSlot: vi.fn(() => (restrictedPool ? undefined : [...usableSlots][0])),
    account: vi.fn((slot: number) => ({
      slot,
      catalogKey: `/fake/agy#account-${slot}`,
      credentialIsolated: true,
      acpArgs: ['acp'],
    })),
    snapshot: vi.fn(() => snapshot),
  };
  return {
    probedSlots,
    cachedByKey,
    usableSlots,
    pool,
    get cliVersion() {
      return cliVersion;
    },
    setCliVersion(v: string | undefined) {
      cliVersion = v;
    },
    setProbeMissingIdentity(v: boolean) {
      probeReturnMissingIdentity = v;
    },
    get probeReturnMissingIdentity() {
      return probeReturnMissingIdentity;
    },
    setRestrictedPool(v: boolean) {
      restrictedPool = v;
    },
    setProbeFailure(slot: number, err: string | undefined) {
      if (err) probeFailureBySlot.set(slot, err);
      else probeFailureBySlot.delete(slot);
    },
    clearProbeFailures() {
      probeFailureBySlot = new Map();
    },
    getProbeFailure(slot: number) {
      return probeFailureBySlot.get(slot);
    },
    setSnapshot(next: AntigravityAccountPoolSnapshot) {
      snapshot = next;
    },
  };
});

vi.mock('../../providers/antigravity/accountPool', () => ({
  antigravityAccountPool: vi.fn(() => mocks.pool),
}));

vi.mock('../antigravity/resolveAntigravity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../antigravity/resolveAntigravity')>();
  return {
    ...actual,
    probeAntigravityVersion: vi.fn(() => mocks.cliVersion),
  };
});

vi.mock('../antigravity/antigravityCatalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../antigravity/antigravityCatalog')>();
  return {
    ...actual,
    getAntigravityCatalog: vi.fn((key?: string, expectedCliVersion?: string) => {
      if (!key) return undefined;
      const hit = mocks.cachedByKey.get(key);
      if (!hit) return undefined;
      if (expectedCliVersion && hit.cliVersion && hit.cliVersion !== expectedCliVersion) return undefined;
      return hit;
    }),
  };
});

vi.mock('../antigravity/antigravityCatalogProbe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../antigravity/antigravityCatalogProbe')>();
  return {
    ...actual,
    warmAntigravityCatalog: vi.fn(async (opts: { account?: { slot: number; catalogKey: string }; force?: boolean }) => {
      const slot = opts.account?.slot ?? 1;
      const key = opts.account?.catalogKey ?? `/fake/agy#account-${slot}`;
      mocks.probedSlots.push({ slot, force: Boolean(opts.force) });
      const err = mocks.getProbeFailure(slot);
      if (err) {
        return {
          ok: false,
          models: 0,
          error: err,
          ...(mocks.probeReturnMissingIdentity ? {} : { cliIdentity: key }),
        };
      }
      const snap = mocks.cachedByKey.get(key);
      return {
        ok: true,
        models: snap?.models.length ?? 0,
        cliIdentity: key,
      };
    }),
  };
});

import { fetchAntigravityAccountCatalogSnapshot } from './antigravity.plugin';

describe('fetchAntigravityAccountCatalogSnapshot（唯一真源：池级总集 vs 单槽目录）', () => {
  it('不传 slot 返回跨健康账号的池级总集且不后台唤醒未缓存备用槽；传数字或 active 返回严格单槽目录', async () => {
    mocks.probedSlots.length = 0;
    mocks.cachedByKey.clear();
    mocks.clearProbeFailures();
    mocks.setProbeMissingIdentity(false);
    mocks.setRestrictedPool(false);
    mocks.setCliVersion('1.6.0');
    mocks.usableSlots.clear();
    for (const s of [1, 2, 3, 4]) mocks.usableSlots.add(s);

    mocks.setSnapshot({
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready' },
        { slot: 2, isolated: true, configured: true, status: 'ready' },
        // 槽 3：已配置但尚未落盘缓存 — 绝不能被后台唤醒探测
        { slot: 3, isolated: true, configured: true, status: 'ready' },
        // 槽 4：restricted 受限槽 — 即使有旧缓存也不得混入池级总集
        { slot: 4, isolated: true, configured: true, status: 'restricted' },
      ],
    });

    mocks.cachedByKey.set('/fake/agy#account-1', {
      cliIdentity: '/fake/agy#account-1',
      cliVersion: '1.6.0',
      revision: 1,
      models: [
        { slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low', 'high'], defaultEffort: 'low' },
      ],
    });
    mocks.cachedByKey.set('/fake/agy#account-2', {
      cliIdentity: '/fake/agy#account-2',
      cliVersion: '1.6.0',
      revision: 1,
      models: [
        { slug: 'gemini-3-flash', efforts: ['medium', 'xhigh'] },
        { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['medium', 'high'], defaultEffort: 'high' },
      ],
    });
    mocks.cachedByKey.set('/fake/agy#account-4', {
      cliIdentity: '/fake/agy#account-4',
      cliVersion: '1.6.0',
      revision: 1,
      models: [
        { slug: 'restricted-only-model', displayName: 'Restricted Only', efforts: ['high'] },
      ],
    });

    // 1) 池级总集（slot === undefined，含 force:true）：合并槽 1 + 槽 2，跳过受限槽 4，只探测主槽 1（不唤醒槽 2/3/4）
    const poolCatalog = await fetchAntigravityAccountCatalogSnapshot({
      rootDir: '/tmp/agy-test',
      cliPath: '/fake/agy',
      force: true,
    });
    expect(poolCatalog.models.map((m) => m.slug)).toEqual(['gemini-3-flash', 'claude-opus-4-6']);
    expect(poolCatalog.models[0]?.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(mocks.probedSlots).toEqual([{ slot: 1, force: true }]);

    // 2) 显式单槽（slot: 1）：严格返回槽 1 自身模型，不混入槽 2 的 Claude
    mocks.probedSlots.length = 0;
    const slot1Catalog = await fetchAntigravityAccountCatalogSnapshot({
      rootDir: '/tmp/agy-test',
      cliPath: '/fake/agy',
      slot: 1,
    });
    expect(slot1Catalog.models.map((m) => m.slug)).toEqual(['gemini-3-flash']);
    expect(slot1Catalog.models[0]?.efforts).toEqual(['low', 'high']);
    expect(mocks.probedSlots).toEqual([{ slot: 1, force: false }]);

    // 3) 显式单槽（slot: 'active'）：返回当前活跃槽 1 单槽模型，不混入槽 2
    mocks.probedSlots.length = 0;
    const activeCatalog = await fetchAntigravityAccountCatalogSnapshot({
      rootDir: '/tmp/agy-test',
      cliPath: '/fake/agy',
      slot: 'active',
    });
    expect(activeCatalog.models.map((m) => m.slug)).toEqual(['gemini-3-flash']);
    expect(mocks.probedSlots).toEqual([{ slot: 1, force: false }]);
  });

  it('主槽探针失败时降级保留健康备用槽缓存并集；CLI 版本失配的旧备用槽缓存安全缺席', async () => {
    mocks.probedSlots.length = 0;
    mocks.cachedByKey.clear();
    mocks.clearProbeFailures();
    mocks.setProbeMissingIdentity(false);
    mocks.setRestrictedPool(false);
    mocks.setCliVersion('2.0.0');
    mocks.usableSlots.clear();
    for (const s of [1, 2, 3]) mocks.usableSlots.add(s);

    mocks.setSnapshot({
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready' },
        { slot: 2, isolated: true, configured: true, status: 'ready' },
        { slot: 3, isolated: true, configured: true, status: 'ready' },
      ],
    });
    // 槽 1 瞬时探测失败且无缓存
    mocks.setProbeFailure(1, 'ACP timeout');
    // 槽 2 符合当前 CLI 版本 2.0.0
    mocks.cachedByKey.set('/fake/agy#account-2', {
      cliIdentity: '/fake/agy#account-2',
      cliVersion: '2.0.0',
      revision: 1,
      models: [{ slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] }],
    });
    // 槽 3 停留在旧版 1.5.0 缓存 — 版本失配应安全缺席，不能污染总集
    mocks.cachedByKey.set('/fake/agy#account-3', {
      cliIdentity: '/fake/agy#account-3',
      cliVersion: '1.5.0',
      revision: 1,
      models: [{ slug: 'legacy-removed-model', displayName: 'Legacy', efforts: ['low'] }],
    });

    const degraded = await fetchAntigravityAccountCatalogSnapshot({
      rootDir: '/tmp/agy-test',
      cliPath: '/fake/agy',
    });
    expect(degraded.error).toBeUndefined();
    expect(degraded.models.map((m) => m.slug)).toEqual(['claude-opus-4-6']);
    expect(degraded.cliIdentity).toBe('/fake/agy#account-2');
    expect(degraded.revision).toBe(1);
    expect(mocks.probedSlots).toEqual([{ slot: 1, force: false }]);

    // 当全池均无可用缓存且主槽报错时，如实透传主槽错误
    mocks.cachedByKey.delete('/fake/agy#account-2');
    const allFailed = await fetchAntigravityAccountCatalogSnapshot({
      rootDir: '/tmp/agy-test',
      cliPath: '/fake/agy',
    });
    expect(allFailed.error).toBe('ACP timeout');
    expect(allFailed.models).toEqual([]);
  });

  it('活跃槽不可用时自动切到可用健康槽作为主探针；单账号模式直返单槽', async () => {
    mocks.probedSlots.length = 0;
    mocks.cachedByKey.clear();
    mocks.clearProbeFailures();
    mocks.setProbeMissingIdentity(false);
    mocks.setRestrictedPool(false);
    mocks.setCliVersion('1.6.0');
    mocks.usableSlots.clear();
    mocks.usableSlots.add(2);

    mocks.setSnapshot({
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'auth-required' },
        { slot: 2, isolated: true, configured: true, status: 'ready' },
      ],
    });
    mocks.cachedByKey.set('/fake/agy#account-2', {
      cliIdentity: '/fake/agy#account-2',
      cliVersion: '1.6.0',
      revision: 1,
      models: [{ slug: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
    });

    const fallbackPrimary = await fetchAntigravityAccountCatalogSnapshot({
      rootDir: '/tmp/agy-test',
      cliPath: '/fake/agy',
    });
    expect(mocks.probedSlots).toEqual([{ slot: 2, force: false }]);
    expect(fallbackPrimary.models.map((m) => m.slug)).toEqual(['gemini-4-neon']);
  });

  it('CLI 缺失、403 全池熔断或槽位不健康时不启动探测也不从旧缓存泄漏模型列表', async () => {
    mocks.probedSlots.length = 0;
    mocks.cachedByKey.clear();
    mocks.clearProbeFailures();
    mocks.setProbeMissingIdentity(false);
    mocks.setRestrictedPool(false);
    mocks.setCliVersion('2.0.0');
    mocks.usableSlots.clear();
    mocks.usableSlots.add(1);

    mocks.cachedByKey.set('/fake/agy#account-1', {
      cliIdentity: '/fake/agy#account-1',
      cliVersion: '2.0.0',
      revision: 3,
      models: [{ slug: 'stale-restricted-model', efforts: ['high'] }],
    });
    mocks.cachedByKey.set('/fake/agy#account-2', {
      cliIdentity: '/fake/agy#account-2',
      cliVersion: '2.0.0',
      revision: 4,
      models: [{ slug: 'healthy-backup-pro', efforts: ['high'] }],
    });

    // 1) CLI 缺失（cliIdentity === undefined 且 snap.cliMissing = true）：严禁回落旧缓存或全局 authority
    mocks.setProbeFailure(1, 'agy not found');
    mocks.setProbeMissingIdentity(true);
    mocks.setSnapshot({
      activeSlot: 1,
      queriedAt: 1,
      cliMissing: true,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready' },
        { slot: 2, isolated: true, configured: true, status: 'ready' },
      ],
    });
    const missingCli = await fetchAntigravityAccountCatalogSnapshot({
      rootDir: '/tmp/agy-test',
      cliPath: '/fake/agy',
    });
    expect(missingCli.error).toBe('agy not found');
    expect(missingCli.models).toEqual([]);

    // 2) CLI 在位且无探针错误，但主槽 restricted + 全池均不可用：不启动 ACP 探针，也不吐出缓存旧模型
    mocks.probedSlots.length = 0;
    mocks.clearProbeFailures();
    mocks.setProbeMissingIdentity(false);
    mocks.usableSlots.clear();
    mocks.setRestrictedPool(true);
    mocks.setSnapshot({
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'restricted' },
        { slot: 2, isolated: true, configured: true, status: 'auth-required' },
      ],
    });
    const restrictedAll = await fetchAntigravityAccountCatalogSnapshot({
      rootDir: '/tmp/agy-test',
      cliPath: '/fake/agy',
    });
    expect(mocks.probedSlots).toEqual([]);
    expect(restrictedAll.models).toEqual([]);

    // 3) 单槽查询（slot: 1）在 restricted 槽上不探针、不吐缓存
    const restrictedSingle = await fetchAntigravityAccountCatalogSnapshot({
      rootDir: '/tmp/agy-test',
      cliPath: '/fake/agy',
      slot: 1,
    });
    expect(mocks.probedSlots).toEqual([]);
    expect(restrictedSingle.models).toEqual([]);

    // 4) 403 熔断期（槽 1 restricted、槽 2 健康）：严禁重定向探针唤醒槽 2，同时不泄露槽 1 旧模型
    mocks.usableSlots.add(2);
    mocks.setSnapshot({
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'restricted' },
        { slot: 2, isolated: true, configured: true, status: 'ready' },
      ],
    });
    const restrictedActiveSingle = await fetchAntigravityAccountCatalogSnapshot({
      rootDir: '/tmp/agy-test',
      cliPath: '/fake/agy',
      slot: 'active',
    });
    expect(mocks.probedSlots).toEqual([]);
    expect(restrictedActiveSingle.models).toEqual([]);

    const restrictedPoolCatalog = await fetchAntigravityAccountCatalogSnapshot({
      rootDir: '/tmp/agy-test',
      cliPath: '/fake/agy',
    });
    // 绝不唤醒槽 2 跑 ACP 探针，仅纯读健康槽 2 已有本地缓存
    expect(mocks.probedSlots).toEqual([]);
    expect(restrictedPoolCatalog.models.map((m) => m.slug)).toEqual(['healthy-backup-pro']);
  });
});
