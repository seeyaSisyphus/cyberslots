/**
 * usageAggregation — 用量统计的时间范围解析、缓存命中率与分模型排序纯核（双端 SSOT）。
 *
 * 将桌面 `UsageView.tsx` 与手机 `UsageStatsTab.tsx` 中原先各自复制的 `dayStart`、
 * `resolveRange`、实际上行/缓存命中率计算、排序方向切换与模型明细表排序收归唯一实现。
 */

import { startOfDay } from './dates';

const DAY_MS = 86_400_000;

export { startOfDay as dayStart };

export type UsageRangePreset = 'today' | '1d' | '7d' | '14d' | '30d';

export type UsageRangeSelection =
  | UsageRangePreset
  | {
      readonly preset: UsageRangePreset | 'custom';
      readonly start?: number;
      readonly end?: number;
      readonly liveEnd?: boolean;
    };

export function resolveUsageRange(
  sel: UsageRangeSelection,
  now = Date.now(),
): { start: number; end: number } {
  const preset = typeof sel === 'string' ? sel : sel.preset;
  switch (preset) {
    case 'today':
      return { start: startOfDay(now), end: now };
    case '1d':
      return { start: now - DAY_MS, end: now };
    case '7d':
      return { start: startOfDay(now - 6 * DAY_MS), end: now };
    case '14d':
      return { start: startOfDay(now - 13 * DAY_MS), end: now };
    case '30d':
      return { start: startOfDay(now - 29 * DAY_MS), end: now };
    case 'custom': {
      const obj = typeof sel === 'string' ? undefined : sel;
      return {
        start: obj?.start ?? now - DAY_MS,
        end: obj?.liveEnd ? now : (obj?.end ?? now),
      };
    }
  }
}

export function computeFreshInputTokens(inputTokens: number, cachedTokens: number): number {
  return Math.max(0, inputTokens - cachedTokens);
}

export function computeCacheHitPercent(inputTokens: number, cachedTokens: number): number {
  const rate = inputTokens > 0 ? cachedTokens / inputTokens : 0;
  return Math.max(0, Math.min(100, rate * 100));
}

export function formatCacheHitPercent(pct: number): string {
  return `${pct.toFixed(pct >= 99.95 ? 0 : 1)}%`;
}

export type ModelSortKey =
  | 'cost'
  | 'requests'
  | 'fresh'
  | 'input'
  | 'output'
  | 'cacheRate'
  | 'model';

export interface ModelSortState {
  readonly key: ModelSortKey;
  readonly dir: 'asc' | 'desc';
}

export function nextModelSortState(prev: ModelSortState, key: ModelSortKey): ModelSortState {
  if (prev.key === key) {
    return { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' };
  }
  return { key, dir: key === 'model' ? 'asc' : 'desc' };
}

export interface SortableModelUsageRow {
  readonly model: string;
  readonly requests: number;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
}

export function sortModelUsageRows<T extends SortableModelUsageRow>(
  rows: readonly T[],
  sort: ModelSortState,
  opts?: { readonly lang?: string; readonly defaultModelLabel?: string },
): T[] {
  const dir = sort.dir === 'asc' ? 1 : -1;
  const locale = opts?.lang === 'zh' ? 'zh-Hans-CN' : 'en';
  const fallbackModel = opts?.defaultModelLabel ?? '';

  const pick = (mb: T): number | string => {
    switch (sort.key) {
      case 'model':
        return mb.model || fallbackModel;
      case 'requests':
        return mb.requests;
      case 'input':
        return mb.inputTokens;
      case 'fresh':
        return computeFreshInputTokens(mb.inputTokens, mb.cachedTokens);
      case 'output':
        return mb.outputTokens;
      case 'cacheRate':
        return mb.inputTokens > 0 ? mb.cachedTokens / mb.inputTokens : 0;
      case 'cost':
        return mb.costUsd;
    }
  };

  return [...rows].sort((a, b) => {
    const av = pick(a);
    const bv = pick(b);
    if (typeof av === 'string') {
      return dir * av.localeCompare(bv as string, locale, { numeric: true, sensitivity: 'base' });
    }
    return dir * ((av as number) - (bv as number));
  });
}
