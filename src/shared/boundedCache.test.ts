import { describe, expect, it, vi } from 'vitest';

import { BoundedLruCache } from './boundedCache';

const makeCache = (options: Partial<ConstructorParameters<typeof BoundedLruCache<string, string>>[0]> = {}) =>
  new BoundedLruCache<string, string>({ maxEntries: 2, maxBytes: 10, sizeOf: (_key, value) => value.length, ...options });

describe('BoundedLruCache', () => {
  it('enforces entry and byte budgets with LRU eviction and statistics', () => {
    const cache = makeCache();
    expect(cache.set('a', '1234')).toBe(true);
    expect(cache.set('b', '5678')).toBe(true);
    expect(cache.get('a')).toBe('1234');
    expect(cache.set('c', '90')).toBe(true);
    expect(cache.has('b')).toBe(false);
    expect(cache.stats()).toMatchObject({ entries: 2, bytes: 6, hits: 1, misses: 0, evictions: 1 });
    expect(cache.get('missing')).toBeUndefined();
    expect(cache.stats().misses).toBe(1);

    cache.set('d', '123456');
    expect(cache.stats().bytes).toBeLessThanOrEqual(10);
    expect(cache.stats().entries).toBeLessThanOrEqual(2);
  });

  it('honors canEvict without silently exceeding either budget', () => {
    const cache = makeCache({ maxEntries: 2, maxBytes: 5, canEvict: (key) => key !== 'pinned' });
    cache.set('pinned', '1234');
    expect(cache.set('other', '56')).toBe(false);
    expect(cache.get('pinned')).toBe('1234');
    expect(cache.has('other')).toBe(false);
    expect(cache.stats().rejected).toBe(1);
  });

  it('restores a replaced value if the new value cannot fit', () => {
    const cache = makeCache({ maxEntries: 2, maxBytes: 5, canEvict: () => false });
    cache.set('a', 'pp');
    cache.set('b', 'qq');
    expect(cache.set('a', 'pppp')).toBe(false);
    expect(cache.get('a')).toBe('pp');
    expect(cache.stats().bytes).toBe(4);
  });

  it('reports eviction reasons and rejects oversized or invalid values', () => {
    const onEvict = vi.fn();
    const cache = makeCache({ onEvict });
    cache.set('a', '1');
    cache.set('b', '2');
    cache.set('c', '3');
    expect(onEvict).toHaveBeenCalledWith('a', '1', 'entries');
    expect(cache.delete('b')).toBe(true);
    expect(onEvict).toHaveBeenCalledWith('b', '2', 'delete');
    expect(cache.set('huge', '12345678901')).toBe(false);
    cache.clear();
    expect(onEvict).toHaveBeenCalledWith('c', '3', 'clear');
    expect(cache.stats().entries).toBe(0);
    expect(cache.stats().bytes).toBe(0);
  });

  it('rejects invalid constructor budgets', () => {
    expect(() => makeCache({ maxEntries: 0 })).toThrow(RangeError);
    expect(() => makeCache({ maxBytes: 0 })).toThrow(RangeError);
  });
});
