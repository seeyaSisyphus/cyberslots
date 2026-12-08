import { afterEach, describe, expect, it, vi } from 'vitest';

import { SessionScopedRegistry } from './sessionScopedRegistry';

afterEach(() => {
  vi.useRealTimers();
});

describe('SessionScopedRegistry', () => {
  it('requires an explicit valid eviction policy and sessionId keys', () => {
    expect(() => new SessionScopedRegistry(undefined as never)).toThrow('evictionPolicy');
    expect(() => new SessionScopedRegistry({ evictionPolicy: { kind: 'bounded', maxEntries: 0 } })).toThrow('positive integer');
    const registry = new SessionScopedRegistry({ evictionPolicy: { kind: 'session-bound' } });
    const map = registry.createMap<string, number>();
    expect(() => map.set(1 as unknown as string, 1)).toThrow('sessionId');
  });

  it('disposes maps, sets and timers by session and by disposeAll', () => {
    vi.useFakeTimers();
    const disposed: string[] = [];
    const registry = new SessionScopedRegistry({ evictionPolicy: { kind: 'session-bound' } });
    const map = registry.createMap<string, { value: string }>({
      onDispose: (key, _value, reason) => disposed.push(`${key}:${reason}`),
    });
    const set = registry.createSet<string>();
    map.set('s1', { value: 'a' });
    map.set('s2', { value: 'b' });
    set.add('s1');
    const timer = registry.createTimer('s1', vi.fn(), 1000);
    expect(registry.stats()).toMatchObject({ entries: 3, sessions: 2, timers: 1 });

    registry.disposeSession('s1');
    expect(map.has('s1')).toBe(false);
    expect(set.has('s1')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(registry.stats()).toMatchObject({ entries: 1, sessions: 1, timers: 0 });
    expect(disposed).toContain('s1:session');
    clearTimeout(timer);

    map.set('s3', { value: 'c' });
    registry.createTimer('s3', vi.fn(), 1000);
    registry.disposeAll();
    expect(registry.stats()).toMatchObject({ entries: 0, sessions: 0, timers: 0 });
  });

  it('bounded maps use LRU and honor canDispose/onDispose', () => {
    const evicted: string[] = [];
    const registry = new SessionScopedRegistry({ evictionPolicy: { kind: 'bounded', maxEntries: 2 } });
    const map = registry.createMap<string, string>({
      canDispose: (key) => key !== 'pinned',
      onDispose: (key, _value, reason) => {
        if (reason === 'evict') evicted.push(key);
      },
    });
    map.set('a', '1');
    map.set('b', '2');
    map.get('a');
    map.set('c', '3');
    expect([...map.keys()]).toEqual(['a', 'c']);
    expect(evicted).toEqual(['b']);

    map.set('pinned', '4');
    map.set('a', '5');
    expect(map.has('pinned')).toBe(true);
    expect(map.size).toBeLessThanOrEqual(2);
  });

  it('retains an async in-flight value until canDispose permits cleanup', () => {
    let ready = false;
    const registry = new SessionScopedRegistry({ evictionPolicy: { kind: 'session-bound' } });
    const map = registry.createMap<string, string>({ canDispose: () => ready });
    map.set('s1', 'pending');
    registry.disposeSession('s1');
    expect(map.has('s1')).toBe(true);
    ready = true;
    registry.disposeSession('s1');
    expect(map.size).toBe(0);
  });
});
