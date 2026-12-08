import {
  PERF_MAX_WINDOW_KEYS,
  PERF_OBSERVATION_GAP_FACTOR,
  PERF_SLOW_OPS_PER_WINDOW,
  PERF_THROTTLE_MS,
  PERF_WINDOW_MS,
} from './perfBudgets';

const BUCKET_COUNT = 64;

export interface PerfWindowSummary {
  count: number;
  p50: number;
  p95: number;
  max: number;
  slowCount: number;
  elapsedMs: number;
}

export function perfNow(): number {
  return globalThis.performance.now();
}

function bucketIndex(ms: number): number {
  if (!Number.isFinite(ms) || ms < 1) return 0;
  return Math.min(BUCKET_COUNT - 1, Math.floor(Math.log2(ms)) + 1);
}

function bucketValue(index: number): number {
  return index <= 0 ? 0 : 2 ** (index - 1);
}

export class PerfWindow {
  private buckets = new Uint32Array(BUCKET_COUNT);
  private startedAt: number;
  private lastObservationAt: number;
  private count = 0;
  private max = 0;
  private slowCount = 0;

  constructor(
    private readonly slowMs: number,
    private readonly periodMs = PERF_WINDOW_MS,
    now = perfNow(),
  ) {
    this.startedAt = now;
    this.lastObservationAt = now;
  }

  observe(ms: number, now = perfNow()): void {
    this.resetAfterGap(now);
    const value = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    const bucket = bucketIndex(value);
    this.buckets[bucket] = (this.buckets[bucket] ?? 0) + 1;
    this.count += 1;
    this.max = Math.max(this.max, value);
    if (value >= this.slowMs) this.slowCount += 1;
    this.lastObservationAt = now;
  }

  keepAlive(now = perfNow()): void {
    this.resetAfterGap(now);
    this.lastObservationAt = now;
  }

  snapshot(now = perfNow()): PerfWindowSummary | null {
    if (now - this.startedAt > this.periodMs * PERF_OBSERVATION_GAP_FACTOR) return null;
    if (now - this.lastObservationAt > this.periodMs * PERF_OBSERVATION_GAP_FACTOR) return null;
    return {
      count: this.count,
      p50: this.percentile(0.5),
      p95: this.percentile(0.95),
      max: this.max,
      slowCount: this.slowCount,
      elapsedMs: Math.max(0, now - this.startedAt),
    };
  }

  flush(now = perfNow()): PerfWindowSummary | null {
    const result = this.snapshot(now);
    this.reset(now);
    return result;
  }

  private percentile(ratio: number): number {
    if (this.count === 0) return 0;
    const rank = Math.max(1, Math.ceil(this.count * ratio));
    let seen = 0;
    for (let index = 0; index < BUCKET_COUNT; index += 1) {
      seen += this.buckets[index] ?? 0;
      if (seen >= rank) return bucketValue(index);
    }
    return this.max;
  }

  private resetAfterGap(now: number): void {
    if (now < this.lastObservationAt || now - this.lastObservationAt > this.periodMs * PERF_OBSERVATION_GAP_FACTOR) {
      this.reset(now);
    }
  }

  private reset(now: number): void {
    this.buckets = new Uint32Array(BUCKET_COUNT);
    this.startedAt = now;
    this.lastObservationAt = now;
    this.count = 0;
    this.max = 0;
    this.slowCount = 0;
  }
}

interface RegistryEntry {
  window: PerfWindow;
  slowReported: number;
  lastSlowAt: number;
}

export interface SlowObservation {
  accepted: boolean;
  reportSlow: boolean;
  droppedKey: boolean;
}

export class PerfWindowRegistry {
  private entries = new Map<string, RegistryEntry>();
  private lastAnySlowAt = Number.NEGATIVE_INFINITY;
  private droppedKeyCount = 0;

  constructor(
    private readonly periodMs = PERF_WINDOW_MS,
    private readonly maxKeys = PERF_MAX_WINDOW_KEYS,
    private readonly maxSlowPerWindow = PERF_SLOW_OPS_PER_WINDOW,
  ) {}

  observe(key: string, ms: number, slowMs: number, now = perfNow(), throttleMs = 0): SlowObservation {
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= this.maxKeys) {
        this.droppedKeyCount += 1;
        return { accepted: false, reportSlow: false, droppedKey: true };
      }
      entry = { window: new PerfWindow(slowMs, this.periodMs, now), slowReported: 0, lastSlowAt: Number.NEGATIVE_INFINITY };
      this.entries.set(key, entry);
    }
    entry.window.observe(ms, now);
    const slow = ms >= slowMs;
    const throttled = now - entry.lastSlowAt < throttleMs || now - this.lastAnySlowAt < PERF_THROTTLE_MS.globalSlow;
    const reportSlow = slow && entry.slowReported < this.maxSlowPerWindow && !throttled;
    if (reportSlow) {
      entry.slowReported += 1;
      entry.lastSlowAt = now;
      this.lastAnySlowAt = now;
    }
    return { accepted: true, reportSlow, droppedKey: false };
  }

  drainReady(now = perfNow()): Array<[string, PerfWindowSummary]> {
    const output: Array<[string, PerfWindowSummary]> = [];
    for (const [key, entry] of this.entries) {
      const snapshot = entry.window.snapshot(now);
      if (!snapshot) {
        this.entries.delete(key);
        continue;
      }
      if (snapshot.elapsedMs < this.periodMs) continue;
      this.entries.delete(key);
      if (snapshot.count > 0) output.push([key, snapshot]);
    }
    return output;
  }

  keepAlive(now = perfNow()): void {
    for (const entry of this.entries.values()) entry.window.keepAlive(now);
  }

  drainDroppedKeys(): number {
    const count = this.droppedKeyCount;
    this.droppedKeyCount = 0;
    return count;
  }

  clear(): void {
    this.entries.clear();
    this.lastAnySlowAt = Number.NEGATIVE_INFINITY;
    this.droppedKeyCount = 0;
  }

  get size(): number {
    return this.entries.size;
  }
}

