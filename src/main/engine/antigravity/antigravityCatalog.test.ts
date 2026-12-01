/**
 * antigravityCatalog 单测 —— 目录缓存的**身份隔离**与只读快照（此前无直接用例）。
 *
 * 事故形态（契约 477 的第一句）：目录按真实 CLI identity 为键共存；无 identity 的失败结果
 * 不得回落旧 authority。这里钉住：不同 identity 互不串目录、authority 只作缺省键、
 * 取出的快照是深拷贝（调用方改 efforts 不会污染缓存）、revision 单调。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  antigravityCatalogKeyForSlot,
  antigravityCatalogSupportsModel,
  antigravityCatalogViews,
  antigravityDefaultModel,
  antigravityEffortViewForModel,
  antigravityEffortsForModel,
  configureAntigravityCatalogCache,
  forgetAntigravityCatalog,
  getAntigravityCatalog,
  pickAntigravityFallbackModel,
  pruneAntigravityCatalogSlots,
  rememberAntigravityCatalog,
  resolveAntigravitySlotModelFallback,
  setAntigravityCatalogAuthority,
} from './antigravityCatalog';

/** 每个用例用独立 identity，避免模块级缓存互相污染（该模块无 reset）。 */
const identity = (name: string): string => `test-cli-${name}-${process.pid}`;

const model = (slug: string, efforts: string[], defaultEffort?: string) => ({
  slug,
  label: slug,
  efforts,
  ...(defaultEffort ? { defaultEffort } : {}),
});

describe('antigravityCatalog', () => {
  it('★ identity 隔离：A 的目录不会出现在 B 名下', () => {
    const a = identity('iso-a');
    const b = identity('iso-b');
    rememberAntigravityCatalog([model('model-a', ['low'])], a);
    rememberAntigravityCatalog([model('model-b', ['high'])], b);
    expect(antigravityCatalogViews(a).map((m) => m.slug)).toEqual(['model-a']);
    expect(antigravityCatalogViews(b).map((m) => m.slug)).toEqual(['model-b']);
    // 不存在的 identity / 无 authority → undefined（不回落别人的目录）。
    expect(getAntigravityCatalog(identity('missing'))).toBeUndefined();
  });

  it('authority 只作缺省键：传 identity 时优先用显式值', () => {
    const auth = identity('auth');
    const other = identity('explicit');
    rememberAntigravityCatalog([model('under-auth', [])], auth);
    rememberAntigravityCatalog([model('under-explicit', [])], other);
    setAntigravityCatalogAuthority(auth);
    try {
      expect(antigravityCatalogViews().map((m) => m.slug)).toEqual(['under-auth']);
      expect(antigravityCatalogViews(other).map((m) => m.slug)).toEqual(['under-explicit']);
    } finally {
      // 清掉 authority，避免影响后续用例（模块无 reset，用传空字符串不可行，故设回旧值）。
      setAntigravityCatalogAuthority('');
    }
  });

  it('★ 快照是深拷贝：调用方改 efforts 不污染缓存', () => {
    const id = identity('copy');
    rememberAntigravityCatalog([model('m', ['low', 'high'])], id);
    const first = antigravityCatalogViews(id);
    first[0]!.efforts.push('mutated');
    expect(antigravityCatalogViews(id)[0]!.efforts).toEqual(['low', 'high']);
  });

  it('revision 单调递增（同 identity 每次 remember +1）', () => {
    const id = identity('rev');
    rememberAntigravityCatalog([model('m', [])], id);
    const r1 = getAntigravityCatalog(id)!.revision;
    rememberAntigravityCatalog([model('m', [])], id);
    expect(getAntigravityCatalog(id)!.revision).toBe(r1 + 1);
  });

  it('★ 思考档查询按 canonical 基名（variant 也能查到）', () => {
    const id = identity('effort');
    rememberAntigravityCatalog([model('gemini-4-argon', ['low', 'high'], 'high')], id);
    expect(antigravityEffortsForModel('gemini-4-argon-high', id)).toEqual(['low', 'high']);
    expect(antigravityEffortViewForModel('gemini-4-argon', id)).toEqual({
      efforts: ['low', 'high'],
      defaultEffort: 'high',
    });
    // 无 efforts 的模型 → undefined（不编造档位）。
    rememberAntigravityCatalog([model('no-effort', [])], id);
    expect(antigravityEffortViewForModel('no-effort', id)).toBeUndefined();
  });

  it('默认模型 = 目录首项；未知 identity → 空串', () => {
    const id = identity('default');
    rememberAntigravityCatalog([model('first', []), model('second', [])], id);
    expect(antigravityDefaultModel(id)).toBe('first');
    expect(antigravityDefaultModel(identity('nope'))).toBe('');
  });

  it('磁盘持久化与 CLI 版本失效：从 catalog-cache.json 冷启动恢复且版本升级时自动失配', () => {
    const root1 = mkdtempSync(join(tmpdir(), 'agy-cat-cache-1-'));
    const root2 = mkdtempSync(join(tmpdir(), 'agy-cat-cache-2-'));
    try {
      const preloadedId = identity('disk-preloaded');
      writeFileSync(
        join(root1, 'catalog-cache.json'),
        JSON.stringify({
          version: 1,
          entries: {
            [preloadedId]: {
              cliVersion: '1.5.7',
              models: [{ slug: 'gemini-4-argon', displayName: 'Gemini 4 Argon', efforts: ['low', 'high'], defaultEffort: 'high' }],
            },
          },
        }),
      );

      configureAntigravityCatalogCache(root1);
      expect(getAntigravityCatalog(preloadedId)?.models).toEqual([
        expect.objectContaining({ slug: 'gemini-4-argon', efforts: ['low', 'high'], defaultEffort: 'high' }),
      ]);
      expect(getAntigravityCatalog(preloadedId, '1.5.7')).toBeDefined();
      expect(getAntigravityCatalog(preloadedId, '1.5.8')).toBeUndefined();

      configureAntigravityCatalogCache(root2);
      const writtenId = identity('disk-written');
      rememberAntigravityCatalog(
        [{ slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', efforts: ['low', 'high'], defaultEffort: 'high' }],
        writtenId,
        '1.5.8',
      );
      const cacheFile = join(root2, 'catalog-cache.json');
      expect(existsSync(cacheFile)).toBe(true);
      const persisted = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
        version: number;
        entries: Record<string, { cliVersion?: string; models: Array<{ slug: string }> }>;
      };
      expect(persisted.version).toBe(1);
      expect(persisted.entries[writtenId]?.cliVersion).toBe('1.5.8');
      expect(persisted.entries[writtenId]?.models.map((m) => m.slug)).toEqual(['claude-sonnet-4-6']);
    } finally {
      rmSync(root1, { recursive: true, force: true });
      rmSync(root2, { recursive: true, force: true });
    }
  });

  it('antigravityCatalogSupportsModel / pickAntigravityFallbackModel / resolveAntigravitySlotModelFallback 按优先序与同族相似度收敛', () => {
    const cliPath = `/tmp/fake-agy-fallback-${process.pid}`;
    const slot1Key = antigravityCatalogKeyForSlot(cliPath, 1);
    const slot2Key = antigravityCatalogKeyForSlot(cliPath, 2);

    // 未知目录返回 unknown，resolve 返回 undefined（不误降级）
    expect(antigravityCatalogSupportsModel(slot2Key, 'gemini-pro-orchestrator')).toBe('unknown');
    expect(resolveAntigravitySlotModelFallback({
      cliPath,
      targetSlot: 2,
      modelId: 'gemini-pro-orchestrator',
      effort: 'xhigh',
    })).toBeUndefined();

    rememberAntigravityCatalog(
      [
        { slug: 'gemini-4-argon', efforts: ['low', 'high'], defaultEffort: 'high' },
        { slug: 'gemini-4-hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'xhigh' },
        { slug: 'gemini-pro-orchestrator-g1-pro', efforts: ['low', 'high'], defaultEffort: 'high' },
        { slug: 'claude-opus-5-5', efforts: ['low', 'high'], defaultEffort: 'high' },
        { slug: 'claude-sonnet-5-5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      ],
      slot1Key,
    );

    expect(antigravityCatalogSupportsModel(slot1Key, 'gemini-4-argon-high')).toBe('yes');
    expect(antigravityCatalogSupportsModel(slot1Key, 'gemini-pro-orchestrator')).toBe('no');

    // 1) 未配置 preferredModelId 时：按同族相似度选出相近兄弟，并校正不兼容的思考档
    const orchestratorFallback = resolveAntigravitySlotModelFallback({
      cliPath,
      targetSlot: 1,
      modelId: 'gemini-pro-orchestrator',
      effort: 'xhigh',
    });
    expect(orchestratorFallback).toMatchObject({
      fromModelId: 'gemini-pro-orchestrator',
      toModelId: 'gemini-pro-orchestrator-g1-pro',
      toEffort: 'high',
    });

    const claudeFallback = pickAntigravityFallbackModel({
      cliIdentity: slot1Key,
      currentModelId: 'claude-sonnet-4-6',
      currentEffort: 'xhigh',
    });
    expect(claudeFallback).toEqual({ modelId: 'claude-sonnet-5-5', effort: 'medium' });

    // 2) 配置了在目录内的 preferredModelId 时优先使用 preferredModelId
    const preferredFallback = pickAntigravityFallbackModel({
      cliIdentity: slot1Key,
      currentModelId: 'gemini-4-carbon',
      currentEffort: 'xhigh',
      preferredModelId: 'gemini-4-hydrogen',
    });
    expect(preferredFallback).toEqual({ modelId: 'gemini-4-hydrogen', effort: 'xhigh' });

    // 3) 跳过已标记不可用的候选
    const skipBlocked = pickAntigravityFallbackModel({
      cliIdentity: slot1Key,
      currentModelId: 'gemini-pro-orchestrator',
      isModelUnavailable: (slug) => slug === 'gemini-pro-orchestrator-g1-pro',
    });
    expect(skipBlocked?.modelId).toBe('gemini-4-argon');
  });

  it('forgetAntigravityCatalog 与 pruneAntigravityCatalogSlots 清理已删除槽位缓存并同步落盘', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-cat-prune-'));
    try {
      const cliPath = `/tmp/fake-agy-prune-${process.pid}`;
      const k1 = antigravityCatalogKeyForSlot(cliPath, 1);
      const k8 = antigravityCatalogKeyForSlot(cliPath, 8);
      configureAntigravityCatalogCache(root);
      rememberAntigravityCatalog([model('gemini-4-hydrogen', ['high'])], k1);
      rememberAntigravityCatalog([model('gemini-pro-orchestrator', ['high'])], k8);
      expect(getAntigravityCatalog(k8)).toBeDefined();

      pruneAntigravityCatalogSlots(cliPath, [1, 2, 3]);
      expect(getAntigravityCatalog(k1)).toBeDefined();
      expect(getAntigravityCatalog(k8)).toBeUndefined();

      forgetAntigravityCatalog(k1);
      expect(getAntigravityCatalog(k1)).toBeUndefined();
      const persisted = JSON.parse(readFileSync(join(root, 'catalog-cache.json'), 'utf8')) as {
        entries: Record<string, unknown>;
      };
      expect(persisted.entries[k1]).toBeUndefined();
      expect(persisted.entries[k8]).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('catalog-cache.json 持久化官方 tier、兼容旧无 tier 文件，并支持 rememberAntigravityCatalogTier 被动更新', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-cat-tier-'));
    try {
      const cliPath = `/tmp/fake-agy-tier-${process.pid}`;
      const k1 = antigravityCatalogKeyForSlot(cliPath, 1);
      configureAntigravityCatalogCache(root);
      rememberAntigravityCatalog([model('gemini-4-hydrogen', ['high'])], k1, '1.5.18', {
        id: 'g1-pro-tier',
        name: 'Google AI Pro',
      });
      expect(getAntigravityCatalog(k1)?.tier).toEqual({ id: 'g1-pro-tier', name: 'Google AI Pro' });

      // 相同模型集不传 tier 时保留既有 tier；模型集变化且不传 tier 时清掉旧 tier 防过期残留
      rememberAntigravityCatalog([model('gemini-4-hydrogen', ['low', 'high'])], k1, '1.5.18');
      expect(getAntigravityCatalog(k1)?.tier).toEqual({ id: 'g1-pro-tier', name: 'Google AI Pro' });
      rememberAntigravityCatalog([model('gemini-4-hydrogen', ['high']), model('gemini-4-neon', ['high'])], k1, '1.5.18');
      expect(getAntigravityCatalog(k1)?.tier).toBeUndefined();

      // 被动回填 tier 并落盘（含无目录冷槽独立保活且不伪造 0 模型目录）
      const { rememberAntigravityCatalogTier, getAntigravityCatalogTier } = await import('./antigravityCatalog');
      const coldKey = antigravityCatalogKeyForSlot(cliPath, 9);
      rememberAntigravityCatalogTier(coldKey, { id: 'free-tier', name: 'Google AI Free' });
      expect(getAntigravityCatalog(coldKey)).toBeUndefined();
      expect(getAntigravityCatalogTier(coldKey)).toEqual({ id: 'free-tier', name: 'Google AI Free' });

      // 混合矩阵被动同步不抹空既有非 variant 模型的 efforts/defaultEffort/contextWindow，且无变化时不涨 revision
      const beforeRev = getAntigravityCatalog(k1)!.revision;
      rememberAntigravityCatalog(
        [
          { slug: 'gemini-4-hydrogen', efforts: ['high'], defaultEffort: 'high', contextWindow: 1_000_000 },
          { slug: 'gpt-oss-120b-medium', efforts: ['low', 'medium'], defaultEffort: 'medium' },
        ],
        k1,
        '1.5.18',
        { id: 'g1-pro-tier', name: 'Google AI Pro' },
      );
      const mergedRev = getAntigravityCatalog(k1)!.revision;
      expect(mergedRev).toBeGreaterThan(beforeRev);
      rememberAntigravityCatalog(
        [
          { slug: 'gemini-4-hydrogen', efforts: ['high'] },
          { slug: 'gpt-oss-120b-medium', efforts: [] },
        ],
        k1,
        '1.5.18',
        { id: 'g1-pro-tier', name: 'Google AI Pro' },
        { skipIfUnchanged: true },
      );
      expect(getAntigravityCatalog(k1)!.revision).toBe(mergedRev);
      expect(getAntigravityCatalog(k1)?.models).toEqual([
        expect.objectContaining({ slug: 'gemini-4-hydrogen', efforts: ['high'], defaultEffort: 'high', contextWindow: 1_000_000 }),
        expect.objectContaining({ slug: 'gpt-oss-120b-medium', efforts: ['low', 'medium'], defaultEffort: 'medium' }),
      ]);

      // 快照防御性隔离：外部改写返回对象不污染缓存
      const snap = getAntigravityCatalog(k1)!;
      snap.models[0]!.efforts.push('mutated');
      if (snap.tier) snap.tier.id = 'mutated';
      expect(getAntigravityCatalog(k1)?.models[0]?.efforts).toEqual(['high']);
      expect(getAntigravityCatalogTier(k1)?.id).toBe('g1-pro-tier');

      rememberAntigravityCatalogTier(k1, { id: 'g1-ultra-tier', name: 'Google AI Ultra' });
      expect(getAntigravityCatalogTier(k1)).toEqual({ id: 'g1-ultra-tier', name: 'Google AI Ultra' });

      rememberAntigravityCatalog(
        [{ slug: 'gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)', efforts: [] }],
        antigravityCatalogKeyForSlot(cliPath, 4),
      );
      const { findAntigravityCatalogDisplayName } = await import('./antigravityCatalog');
      expect(findAntigravityCatalogDisplayName(cliPath, 'gemini-pro-orchestrator')).toBe('Orchestrator (Carbon)');
      expect(findAntigravityCatalogDisplayName(cliPath, 'unknown-slug')).toBeUndefined();

      const persisted = JSON.parse(readFileSync(join(root, 'catalog-cache.json'), 'utf8')) as {
        entries: Record<string, { tier?: { id?: string; name?: string } }>;
        tiers?: Record<string, { id?: string; name?: string }>;
      };
      expect(persisted.entries[k1]?.tier).toEqual({ id: 'g1-ultra-tier', name: 'Google AI Ultra' });
      expect(persisted.tiers?.[coldKey]).toEqual({ id: 'free-tier', name: 'Google AI Free' });

      // 重新加载隔离模块实例：验证完整目录与冷槽独立 tier 均可从磁盘恢复
      vi.resetModules();
      const reloaded = await import('./antigravityCatalog');
      reloaded.configureAntigravityCatalogCache(root);
      expect(reloaded.getAntigravityCatalogTier(k1)).toEqual({ id: 'g1-ultra-tier', name: 'Google AI Ultra' });
      expect(reloaded.getAntigravityCatalog(coldKey)).toBeUndefined();
      expect(reloaded.getAntigravityCatalogTier(coldKey)).toEqual({ id: 'free-tier', name: 'Google AI Free' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
