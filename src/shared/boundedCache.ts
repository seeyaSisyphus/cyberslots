export interface BoundedLruCacheOptions<K, V> {
  maxEntries: number;
  maxBytes: number;
  sizeOf: (key: K, value: V) => number;
  canEvict?: (key: K, value: V) => boolean;
  onEvict?: (key: K, value: V, reason: 'entries' | 'bytes' | 'delete' | 'clear') => void;
}

export interface BoundedLruCacheStats {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  evictions: number;
  rejected: number;
}

interface Entry<V> {
  value: V;
  bytes: number;
}

export class BoundedLruCache<K, V> {
  private values = new Map<K, Entry<V>>();
  private bytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private rejected = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(private readonly options: BoundedLruCacheOptions<K, V>) {
    if (!Number.isInteger(options.maxEntries) || options.maxEntries <= 0) throw new RangeError('maxEntries must be a positive integer');
    if (!Number.isFinite(options.maxBytes) || options.maxBytes <= 0) throw new RangeError('maxBytes must be positive');
    this.maxEntries = options.maxEntries;
    this.maxBytes = Math.floor(options.maxBytes);
  }

  get(key: K): V | undefined {
    const entry = this.values.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    this.values.delete(key);
    this.values.set(key, entry);
    return entry.value;
  }

  peek(key: K): V | undefined {
    return this.values.get(key)?.value;
  }

  has(key: K): boolean {
    return this.values.has(key);
  }

  set(key: K, value: V): boolean {
    const bytes = this.options.sizeOf(key, value);
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.maxBytes) {
      this.rejected += 1;
      return false;
    }
    const previous = this.values.get(key);
    if (previous) {
      this.values.delete(key);
      this.bytes -= previous.bytes;
    }
    this.values.set(key, { value, bytes });
    this.bytes += bytes;
    if (!this.enforceBudgets(key)) {
      this.values.delete(key);
      this.bytes -= bytes;
      if (previous) {
        this.values.set(key, previous);
        this.bytes += previous.bytes;
      }
      this.rejected += 1;
      return false;
    }
    return true;
  }

  delete(key: K): boolean {
    const entry = this.values.get(key);
    if (!entry) return false;
    this.values.delete(key);
    this.bytes -= entry.bytes;
    this.options.onEvict?.(key, entry.value, 'delete');
    return true;
  }

  clear(): void {
    for (const [key, entry] of this.values) this.options.onEvict?.(key, entry.value, 'clear');
    this.values.clear();
    this.bytes = 0;
  }

  stats(): BoundedLruCacheStats {
    return {
      entries: this.values.size,
      bytes: this.bytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      rejected: this.rejected,
    };
  }

  keys(): K[] {
    return [...this.values.keys()];
  }

  private enforceBudgets(protectedKey: K): boolean {
    while (this.values.size > this.maxEntries || this.bytes > this.maxBytes) {
      const reason = this.values.size > this.maxEntries ? 'entries' : 'bytes';
      let candidate: K | undefined;
      for (const [key, entry] of this.values) {
        if (key === protectedKey) continue;
        if (this.options.canEvict?.(key, entry.value) === false) continue;
        candidate = key;
        break;
      }
      if (candidate === undefined) return false;
      const entry = this.values.get(candidate)!;
      this.values.delete(candidate);
      this.bytes -= entry.bytes;
      this.evictions += 1;
      this.options.onEvict?.(candidate, entry.value, reason);
    }
    return true;
  }
}
