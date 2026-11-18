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
import { describe, expect, it } from 'vitest';

import {
  antigravityCatalogViews,
  antigravityDefaultModel,
  antigravityEffortViewForModel,
  antigravityEffortsForModel,
  configureAntigravityCatalogCache,
  getAntigravityCatalog,
  rememberAntigravityCatalog,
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
});
