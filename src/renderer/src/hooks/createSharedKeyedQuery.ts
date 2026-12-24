/**
 * createSharedKeyedQuery — 基于 React 18 `useSyncExternalStore` 与 `BoundedLruCache`
 * 的进程内共享按键查询缓存。
 *
 * 设计要点：
 * 1. 严格稳定的快照引用：`peek(key)` / `getSnapshot` 始终返回缓存条目上的冻结快照对象
 *    （空态共用模块级常量），避免 `useSyncExternalStore` 无谓重渲染或 torn read。
 * 2. 拒绝引用计数卸载清理：条目由 `BoundedLruCache`（默认 maxEntries=8）有界回收，
 *    免疫 React 18 `<StrictMode>` 双挂载重复请求，并支持弹窗/面板重开即显上次缓存值。
 * 3. 三概念分离：`key`（资源标识）、`revisionKey`（刷新代次，不拼进缓存键）、
 *    `enabled`（拉取开关）。
 * 4. 并发竞态守卫：每条目维护递增 `requestSeq`，落盘前同时校验 `cache.peek(key) === entry`
 *    与 `entry.requestSeq === seq`，自动丢弃已被 `force` / `invalidate` / LRU 淘汰的迟到响应。
 * 5. 错误保留陈旧数据且不死循环：失败结果写进快照并推进 `settledRevision`，仅在显式
 *    `refresh()` 或 `revisionKey` 变化时重试，杜绝挂载→失败→重挂载无限重试。
 */

import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { BoundedLruCache } from '@shared/boundedCache';

export interface SharedKeyedQuerySnapshot<T> {
  readonly data: T | undefined;
  readonly error: unknown;
  readonly hasError: boolean;
  readonly loading: boolean;
  readonly hasData: boolean;
  readonly updatedAt: number | null;
  readonly settledRevision: string | undefined;
  readonly requestSeq: number;
}

export interface SharedKeyedQueryUseOptions {
  readonly enabled?: boolean;
  readonly revisionKey?: string;
}

export interface SharedKeyedQueryRefreshOptions {
  readonly force?: boolean;
  readonly revisionKey?: string;
}

export interface SharedKeyedQuerySeedOptions {
  readonly revisionKey?: string;
}

export interface SharedKeyedQueryOptions<T> {
  readonly fetcher: (key: string) => Promise<T>;
  readonly maxEntries?: number;
  readonly onError?: (key: string, err: unknown) => void;
  readonly onEvict?: (key: string, reason: 'entries' | 'bytes') => void;
}

export interface SharedKeyedQuery<T> {
  use(key: string | null | undefined, opts?: SharedKeyedQueryUseOptions): SharedKeyedQuerySnapshot<T>;
  peek(key: string): SharedKeyedQuerySnapshot<T>;
  refresh(key: string, opts?: SharedKeyedQueryRefreshOptions): Promise<T>;
  invalidate(key: string): void;
  seed(key: string, data: T, opts?: SharedKeyedQuerySeedOptions): void;
  resetForTest(): void;
}

interface InFlightRequest<T> {
  readonly seq: number;
  readonly revisionKey: string;
  readonly promise: Promise<T>;
}

interface QueryEntry<T> {
  snapshot: SharedKeyedQuerySnapshot<T>;
  requestSeq: number;
  inFlight: InFlightRequest<T> | null;
}

const DEFAULT_MAX_ENTRIES = 8;

const EMPTY_SNAPSHOT: SharedKeyedQuerySnapshot<never> = Object.freeze({
  data: undefined,
  error: null,
  hasError: false,
  loading: false,
  hasData: false,
  updatedAt: null,
  settledRevision: undefined,
  requestSeq: 0,
});

const noopUnsubscribe = (): void => {};

export function createSharedKeyedQuery<T>(options: SharedKeyedQueryOptions<T>): SharedKeyedQuery<T> {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  // 订阅表随工厂闭包隔离（非模块顶层无界 Map），监听集合归零即删键。
  const listeners = new Map<string, Set<() => void>>();
  const empty = EMPTY_SNAPSHOT as SharedKeyedQuerySnapshot<T>;

  const notify = (key: string): void => {
    const set = listeners.get(key);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) listener();
  };

  let pendingEvicts: Array<{ key: string; reason: 'entries' | 'bytes' }> | null = null;
  const flushEvicts = (items: Array<{ key: string; reason: 'entries' | 'bytes' }> | null): void => {
    if (!items) return;
    for (const { key: evictedKey, reason } of items) {
      try {
        options.onEvict?.(evictedKey, reason);
      } catch {
        // 单个淘汰回调异常不阻断其余淘汰键通知与当前请求状态收口。
      }
      try {
        notify(evictedKey);
      } catch {
        // 单个旧键订阅者抛错不阻断其余订阅者或新键初始化。
      }
    }
  };
  const runWithDeferredEvict = (fn: () => void): void => {
    const prev = pendingEvicts;
    const batch: Array<{ key: string; reason: 'entries' | 'bytes' }> = [];
    pendingEvicts = batch;
    try {
      fn();
    } finally {
      pendingEvicts = prev;
    }
    flushEvicts(batch);
  };

  const cache = new BoundedLruCache<string, QueryEntry<T>>({
    maxEntries,
    maxBytes: maxEntries,
    sizeOf: () => 1,
    onEvict: (key, entry, reason) => {
      entry.requestSeq += 1;
      entry.inFlight = null;
      // 显式 invalidate / resetForTest 自行控制通知，避免重复 notify。
      if (reason === 'entries' || reason === 'bytes') {
        if (pendingEvicts) {
          pendingEvicts.push({ key, reason });
        } else {
          options.onEvict?.(key, reason);
          notify(key);
        }
      }
    },
  });

  const subscribe = (key: string, listener: () => void): (() => void) => {
    let set = listeners.get(key);
    if (!set) {
      set = new Set();
      listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) listeners.delete(key);
    };
  };

  const peek = (key: string): SharedKeyedQuerySnapshot<T> => {
    const entry = cache.peek(key);
    return entry ? entry.snapshot : empty;
  };

  const refresh = (key: string, opts?: SharedKeyedQueryRefreshOptions): Promise<T> => {
    const force = opts?.force ?? false;
    let entry = cache.get(key);
    const targetRevision =
      opts?.revisionKey ?? entry?.inFlight?.revisionKey ?? entry?.snapshot.settledRevision ?? '';

    if (!force && entry?.inFlight && entry.inFlight.revisionKey === targetRevision) {
      return entry.inFlight.promise;
    }

    let isNew = false;
    if (!entry) {
      isNew = true;
      entry = {
        snapshot: empty,
        requestSeq: 0,
        inFlight: null,
      };
    }

    const liveEntry = entry;
    const seq = liveEntry.requestSeq + 1;
    liveEntry.requestSeq = seq;
    liveEntry.snapshot = Object.freeze({
      data: liveEntry.snapshot.data,
      error: null,
      hasError: false,
      loading: true,
      hasData: liveEntry.snapshot.hasData,
      updatedAt: liveEntry.snapshot.updatedAt,
      settledRevision: liveEntry.snapshot.settledRevision,
      requestSeq: seq,
    });

    if (isNew) {
      runWithDeferredEvict(() => {
        cache.set(key, liveEntry);
      });
    }

    if (cache.peek(key) !== liveEntry || liveEntry.requestSeq !== seq) {
      return Promise.reject(new Error('query superseded before fetch'));
    }

    let raw: Promise<T>;
    try {
      raw = options.fetcher(key);
    } catch (err) {
      raw = Promise.reject(err);
    }

    const promise = raw.then(
      (data) => {
        if (cache.peek(key) === liveEntry && liveEntry.requestSeq === seq) {
          liveEntry.inFlight = null;
          liveEntry.snapshot = Object.freeze({
            data,
            error: null,
            hasError: false,
            loading: false,
            hasData: true,
            updatedAt: Date.now(),
            settledRevision: targetRevision,
            requestSeq: seq,
          });
          notify(key);
        }
        return data;
      },
      (err) => {
        if (cache.peek(key) === liveEntry && liveEntry.requestSeq === seq) {
          liveEntry.inFlight = null;
          liveEntry.snapshot = Object.freeze({
            data: liveEntry.snapshot.data,
            error: err,
            hasError: true,
            loading: false,
            hasData: liveEntry.snapshot.hasData,
            updatedAt: liveEntry.snapshot.updatedAt,
            settledRevision: targetRevision,
            requestSeq: seq,
          });
          options.onError?.(key, err);
          notify(key);
        }
        throw err;
      },
    );

    if (cache.peek(key) === liveEntry && liveEntry.requestSeq === seq) {
      liveEntry.inFlight = { seq, revisionKey: targetRevision, promise };
      notify(key);
    }
    return promise;
  };

  const invalidate = (key: string): void => {
    if (!cache.delete(key)) return;
    notify(key);
  };

  const seed = (key: string, data: T, opts?: SharedKeyedQuerySeedOptions): void => {
    let entry = cache.get(key);
    let isNew = false;
    if (!entry) {
      isNew = true;
      entry = {
        snapshot: empty,
        requestSeq: 0,
        inFlight: null,
      };
    }
    const seq = entry.requestSeq + 1;
    entry.requestSeq = seq;
    entry.inFlight = null;
    entry.snapshot = Object.freeze({
      data,
      error: null,
      hasError: false,
      loading: false,
      hasData: true,
      updatedAt: Date.now(),
      settledRevision: opts?.revisionKey ?? '',
      requestSeq: seq,
    });
    if (isNew) {
      runWithDeferredEvict(() => {
        cache.set(key, entry!);
      });
    }
    notify(key);
  };

  const use = (
    key: string | null | undefined,
    opts?: SharedKeyedQueryUseOptions,
  ): SharedKeyedQuerySnapshot<T> => {
    const enabled = opts?.enabled ?? true;
    const revisionKey = opts?.revisionKey ?? '';

    const subscribeKey = useCallback(
      (listener: () => void) => (key ? subscribe(key, listener) : noopUnsubscribe),
      [key],
    );
    const getSnapshot = useCallback(
      () => (key ? peek(key) : empty),
      [key],
    );
    const snapshot = useSyncExternalStore(subscribeKey, getSnapshot, getSnapshot);

    useEffect(() => {
      if (!enabled || !key) return;
      const entry = cache.peek(key);
      if (
        entry &&
        (entry.inFlight?.revisionKey === revisionKey ||
          entry.snapshot.settledRevision === revisionKey)
      ) {
        return;
      }
      void refresh(key, { revisionKey }).catch(() => undefined);
    }, [key, enabled, revisionKey]);

    return snapshot;
  };

  const resetForTest = (): void => {
    cache.clear();
    listeners.clear();
  };

  return { use, peek, refresh, invalidate, seed, resetForTest };
}
