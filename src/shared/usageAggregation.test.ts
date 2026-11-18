import { describe, expect, it } from 'vitest';
import {
  computeCacheHitPercent,
  computeFreshInputTokens,
  dayStart,
  formatCacheHitPercent,
  nextModelSortState,
  resolveUsageRange,
  sortModelUsageRows,
} from './usageAggregation';

describe('usageAggregation', () => {
  it('resolves preset and custom ranges identically', () => {
    const now = new Date(2026, 9, 15, 14, 30, 0, 0).getTime();
    expect(resolveUsageRange('today', now)).toEqual({ start: dayStart(now), end: now });
    expect(resolveUsageRange('1d', now)).toEqual({ start: now - 86_400_000, end: now });
    expect(resolveUsageRange('7d', now)).toEqual({ start: dayStart(now - 6 * 86_400_000), end: now });
    expect(resolveUsageRange('14d', now)).toEqual({ start: dayStart(now - 13 * 86_400_000), end: now });
    expect(resolveUsageRange('30d', now)).toEqual({ start: dayStart(now - 29 * 86_400_000), end: now });
    expect(resolveUsageRange({ preset: 'custom', start: 100, end: 200, liveEnd: false }, now)).toEqual({
      start: 100,
      end: 200,
    });
    expect(resolveUsageRange({ preset: 'custom', start: 100, end: 200, liveEnd: true }, now)).toEqual({
      start: 100,
      end: now,
    });
  });

  it('computes fresh input, cache hit percent, formatting, and model row sorting', () => {
    expect(computeFreshInputTokens(100, 30)).toBe(70);
    expect(computeFreshInputTokens(10, 50)).toBe(0);
    expect(computeCacheHitPercent(0, 10)).toBe(0);
    expect(computeCacheHitPercent(200, 100)).toBe(50);
    expect(computeCacheHitPercent(100, 120)).toBe(100);
    expect(formatCacheHitPercent(99.96)).toBe('100%');
    expect(formatCacheHitPercent(45.24)).toBe('45.2%');

    expect(nextModelSortState({ key: 'requests', dir: 'desc' }, 'requests')).toEqual({
      key: 'requests',
      dir: 'asc',
    });
    expect(nextModelSortState({ key: 'requests', dir: 'desc' }, 'model')).toEqual({
      key: 'model',
      dir: 'asc',
    });
    expect(nextModelSortState({ key: 'requests', dir: 'desc' }, 'cost')).toEqual({
      key: 'cost',
      dir: 'desc',
    });

    const rows = [
      { model: 'b-2', requests: 10, inputTokens: 100, cachedTokens: 20, outputTokens: 5, costUsd: 2 },
      { model: '', requests: 30, inputTokens: 200, cachedTokens: 150, outputTokens: 10, costUsd: 1 },
      { model: 'a-10', requests: 20, inputTokens: 150, cachedTokens: 0, outputTokens: 30, costUsd: 5 },
    ];
    expect(sortModelUsageRows(rows, { key: 'fresh', dir: 'desc' }).map((r) => r.model)).toEqual([
      'a-10',
      'b-2',
      '',
    ]);
    expect(
      sortModelUsageRows(rows, { key: 'model', dir: 'asc' }, { lang: 'en', defaultModelLabel: 'Default model' }).map(
        (r) => r.model,
      ),
    ).toEqual(['a-10', 'b-2', '']);
  });
});
