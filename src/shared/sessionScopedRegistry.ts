export type SessionEvictionPolicy =
  | { readonly kind: 'session-bound' }
  | { readonly kind: 'bounded'; readonly maxEntries: number };

export type SessionDisposeReason = 'delete' | 'replace' | 'evict' | 'session' | 'clear';

export interface SessionScopedHooks<K, V> {
  readonly canDispose?: (key: K, value: V, reason: SessionDisposeReason) => boolean;
  readonly onDispose?: (key: K, value: V, reason: SessionDisposeReason) => void;
}

interface ScopedContainer<K> {
  readonly size: number;
  keys(): Iterable<K>;
  disposeKey(key: K, reason: SessionDisposeReason): boolean;
  disposeAll(reason: SessionDisposeReason): void;
}

function validatePolicy(policy: SessionEvictionPolicy): void {
  if (!policy || (policy.kind !== 'session-bound' && policy.kind !== 'bounded')) {
    throw new TypeError('an explicit evictionPolicy is required');
  }
  if (policy.kind === 'bounded' && (!Number.isInteger(policy.maxEntries) || policy.maxEntries <= 0)) {
    throw new RangeError('bounded evictionPolicy requires a positive integer maxEntries');
  }
}

class ScopedMap<K, V> implements Map<K, V>, ScopedContainer<K> {
  private readonly store = new Map<K, V>();
  readonly [Symbol.toStringTag] = 'Map';

  constructor(
    private readonly policy: SessionEvictionPolicy,
    private readonly hooks: SessionScopedHooks<K, V>,
  ) {}

  get size(): number {
    return this.store.size;
  }

  get(key: K): V | undefined {
    if (!this.store.has(key)) return undefined;
    const value = this.store.get(key)!;
    if (this.policy.kind === 'bounded') {
      this.store.delete(key);
      this.store.set(key, value);
    }
    return value;
  }

  has(key: K): boolean {
    return this.store.has(key);
  }

  set(key: K, value: V): this {
    if (this.policy.kind === 'session-bound' && typeof key !== 'string') {
      throw new TypeError('session-bound keys must be sessionId strings');
    }
    const hadPrevious = this.store.has(key);
    const previous = this.store.get(key);
    if (hadPrevious) {
      this.store.delete(key);
      if (previous !== value) this.hooks.onDispose?.(key, previous as V, 'replace');
    }
    this.store.set(key, value);
    this.enforceBound(key);
    return this;
  }

  delete(key: K): boolean {
    return this.disposeKey(key, 'delete');
  }

  clear(): void {
    this.disposeAll('clear');
  }

  forEach(callbackfn: (value: V, key: K, map: Map<K, V>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.store) callbackfn.call(thisArg, value, key, this);
  }

  entries(): MapIterator<[K, V]> {
    return this.store.entries();
  }

  keys(): MapIterator<K> {
    return this.store.keys();
  }

  values(): MapIterator<V> {
    return this.store.values();
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries();
  }

  disposeKey(key: K, reason: SessionDisposeReason): boolean {
    if (!this.store.has(key)) return false;
    const value = this.store.get(key)!;
    if ((reason === 'session' || reason === 'evict') && this.hooks.canDispose?.(key, value, reason) === false) return false;
    this.store.delete(key);
    this.hooks.onDispose?.(key, value, reason);
    return true;
  }

  disposeAll(reason: SessionDisposeReason): void {
    for (const key of [...this.store.keys()]) this.disposeKey(key, reason);
  }

  private enforceBound(protectedKey: K): void {
    if (this.policy.kind !== 'bounded') return;
    while (this.store.size > this.policy.maxEntries) {
      let candidate: K | undefined;
      for (const [key, value] of this.store) {
        if (key === protectedKey || this.hooks.canDispose?.(key, value, 'evict') === false) continue;
        candidate = key;
        break;
      }
      if (candidate !== undefined) {
        this.disposeKey(candidate, 'evict');
        continue;
      }
      if (this.hooks.canDispose?.(protectedKey, this.store.get(protectedKey)!, 'evict') !== false) {
        this.disposeKey(protectedKey, 'evict');
      }
      return;
    }
  }
}

class ScopedSet<T> implements Set<T>, ScopedContainer<T> {
  private readonly map: ScopedMap<T, T>;
  readonly [Symbol.toStringTag] = 'Set';

  constructor(policy: SessionEvictionPolicy, hooks: SessionScopedHooks<T, T>) {
    this.map = new ScopedMap(policy, hooks);
  }

  get size(): number {
    return this.map.size;
  }

  add(value: T): this {
    this.map.set(value, value);
    return this;
  }

  has(value: T): boolean {
    return this.map.has(value);
  }

  delete(value: T): boolean {
    return this.map.delete(value);
  }

  clear(): void {
    this.map.clear();
  }

  forEach(callbackfn: (value: T, value2: T, set: Set<T>) => void, thisArg?: unknown): void {
    for (const value of this.map.values()) callbackfn.call(thisArg, value, value, this);
  }

  entries(): SetIterator<[T, T]> {
    return this.map.entries();
  }

  keys(): SetIterator<T> {
    return this.map.keys();
  }

  values(): SetIterator<T> {
    return this.map.values();
  }

  [Symbol.iterator](): SetIterator<T> {
    return this.values();
  }

  disposeKey(key: T, reason: SessionDisposeReason): boolean {
    return this.map.disposeKey(key, reason);
  }

  disposeAll(reason: SessionDisposeReason): void {
    this.map.disposeAll(reason);
  }
}

export class SessionScopedRegistry {
  private readonly containers = new Set<ScopedContainer<unknown>>();
  private readonly timers = new Map<string, Set<ReturnType<typeof setTimeout>>>();

  constructor(readonly options: { readonly evictionPolicy: SessionEvictionPolicy }) {
    validatePolicy(options?.evictionPolicy);
  }

  get evictionPolicy(): SessionEvictionPolicy {
    return this.options.evictionPolicy;
  }

  createMap<K, V>(hooks: SessionScopedHooks<K, V> = {}): Map<K, V> & ScopedContainer<K> {
    const map = new ScopedMap(this.evictionPolicy, hooks);
    this.containers.add(map as ScopedContainer<unknown>);
    return map;
  }

  createSet<T>(hooks: SessionScopedHooks<T, T> = {}): Set<T> & ScopedContainer<T> {
    const set = new ScopedSet(this.evictionPolicy, hooks);
    this.containers.add(set as ScopedContainer<unknown>);
    return set;
  }

  createTimer(sessionId: string, fn: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    if (this.evictionPolicy.kind !== 'session-bound') throw new TypeError('timers require session-bound evictionPolicy');
    const timer = setTimeout(() => {
      const timers = this.timers.get(sessionId);
      timers?.delete(timer);
      if (timers?.size === 0) this.timers.delete(sessionId);
      fn();
    }, delayMs);
    const timers = this.timers.get(sessionId) ?? new Set<ReturnType<typeof setTimeout>>();
    timers.add(timer);
    this.timers.set(sessionId, timers);
    return timer;
  }

  disposeSession(sessionId: string): void {
    for (const container of this.containers) container.disposeKey(sessionId, 'session');
    const timers = this.timers.get(sessionId);
    if (timers) {
      for (const timer of timers) clearTimeout(timer);
      this.timers.delete(sessionId);
    }
  }

  disposeAll(): void {
    for (const container of this.containers) container.disposeAll('clear');
    for (const timers of this.timers.values()) {
      for (const timer of timers) clearTimeout(timer);
    }
    this.timers.clear();
  }

  stats(): { containers: number; entries: number; sessions: number; timers: number } {
    let entries = 0;
    let timers = 0;
    const sessionIds = new Set<string>();
    for (const container of this.containers) {
      entries += container.size;
      for (const key of container.keys()) if (typeof key === 'string') sessionIds.add(key);
    }
    for (const [sessionId, group] of this.timers) {
      timers += group.size;
      sessionIds.add(sessionId);
    }
    return { containers: this.containers.size, entries, sessions: sessionIds.size, timers };
  }
}
