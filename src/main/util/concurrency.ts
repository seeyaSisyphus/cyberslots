/**
 * concurrency — 主进程并发原语（信号量 / 按键 FIFO 互斥锁 / 最新胜出世代闸）。
 *
 * 设计约束：
 *  - 信号量只暴露 `run(fn, signal?)`，不提供裸 `acquire`/`release`，杜绝跨 await 忘释放导致死锁；
 *  - 互斥锁在队列排空时立即从内部 Map 删除 key，杜绝按会话/路径累积的常驻 Map 泄漏；
 *  - 世代闸与上述容器的内部 Map 一律收在工厂闭包内，避免顶层无界缓存（perf-hygiene P7）。
 */
import { throwIfAborted } from './async';

export interface AsyncSemaphore {
  run<T>(fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T>;
  readonly activeCount: number;
  readonly waitingCount: number;
  resetForTest(): void;
}

interface QueueWaiter {
  resolve: () => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
}

function rejectWithAbort(signal: AbortSignal, reject: (reason: unknown) => void): void {
  try {
    throwIfAborted(signal);
  } catch (err) {
    reject(err);
  }
}

function enqueueWaiter(waiters: QueueWaiter[], signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const waiter: QueueWaiter = { resolve, reject, signal, settled: false };
    if (signal) {
      const onAbort = (): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        signal.removeEventListener('abort', onAbort);
        const idx = waiters.indexOf(waiter);
        if (idx >= 0) waiters.splice(idx, 1);
        rejectWithAbort(signal, reject);
      };
      waiter.onAbort = onAbort;
      signal.addEventListener('abort', onAbort, { once: true });
    }
    waiters.push(waiter);
  });
}

function wakeNextWaiter(waiters: QueueWaiter[]): boolean {
  while (waiters.length > 0) {
    const next = waiters.shift()!;
    if (next.signal && next.onAbort) {
      next.signal.removeEventListener('abort', next.onAbort);
    }
    if (next.settled) continue;
    if (next.signal?.aborted) {
      next.settled = true;
      rejectWithAbort(next.signal, next.reject);
      continue;
    }
    next.settled = true;
    // 直接过户槽位/锁，避免新调用插队越界或破坏 FIFO。
    next.resolve();
    return true;
  }
  return false;
}

/** 创建带并发上限与 FIFO 公平排队的异步信号量。 */
export function createAsyncSemaphore(limit: number): AsyncSemaphore {
  if (!Number.isInteger(limit) || !Number.isFinite(limit) || limit < 1) {
    throw new RangeError(`Semaphore limit must be a finite integer >= 1, received ${limit}`);
  }

  let active = 0;
  const waiters: QueueWaiter[] = [];

  const releaseSlot = (): void => {
    if (!wakeNextWaiter(waiters)) {
      active -= 1;
    }
  };

  return {
    async run<T>(fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
      throwIfAborted(signal);
      if (active < limit) {
        active += 1;
      } else {
        await enqueueWaiter(waiters, signal);
      }

      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        releaseSlot();
      };

      try {
        throwIfAborted(signal);
        return await fn();
      } finally {
        release();
      }
    },
    get activeCount(): number {
      return active;
    },
    get waitingCount(): number {
      return waiters.length;
    },
    resetForTest(): void {
      if (active > 0 || waiters.length > 0) {
        throw new Error(
          `Cannot reset AsyncSemaphore while busy (active=${active}, waiting=${waiters.length})`,
        );
      }
      waiters.length = 0;
    },
  };
}

export type KeyedMutexTryResult<T> = { acquired: false } | { acquired: true; value: T };

export interface KeyedMutex<K = string> {
  run<T>(key: K, fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T>;
  tryRunIfIdle<T>(key: K, fn: () => Promise<T> | T): Promise<KeyedMutexTryResult<T>>;
  isLocked(key: K): boolean;
  resetForTest(): void;
}

interface MutexQueue {
  waiters: QueueWaiter[];
}

/** 创建按 key 隔离的 FIFO 互斥锁；某 key 队列排空后立即从内部 Map 回收。 */
export function createKeyedMutex<K = string>(): KeyedMutex<K> {
  const queues = new Map<K, MutexQueue>();

  const makeRelease = (key: K, entry: MutexQueue): (() => void) => {
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      if (!wakeNextWaiter(entry.waiters) && queues.get(key) === entry) {
        queues.delete(key);
      }
    };
  };

  return {
    async run<T>(key: K, fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
      throwIfAborted(signal);
      let entry = queues.get(key);
      if (!entry) {
        entry = { waiters: [] };
        queues.set(key, entry);
      } else {
        await enqueueWaiter(entry.waiters, signal);
      }

      const release = makeRelease(key, entry);
      try {
        throwIfAborted(signal);
        return await fn();
      } finally {
        release();
      }
    },
    async tryRunIfIdle<T>(key: K, fn: () => Promise<T> | T): Promise<KeyedMutexTryResult<T>> {
      if (queues.has(key)) return { acquired: false };
      const entry: MutexQueue = { waiters: [] };
      queues.set(key, entry);
      const release = makeRelease(key, entry);
      try {
        const value = await fn();
        return { acquired: true, value };
      } finally {
        release();
      }
    },
    isLocked(key: K): boolean {
      return queues.has(key);
    },
    resetForTest(): void {
      if (queues.size > 0) {
        throw new Error(`Cannot reset KeyedMutex while busy (lockedKeys=${queues.size})`);
      }
      queues.clear();
    },
  };
}

export interface LatestWinsToken<K = string> {
  readonly key: K;
  readonly generation: number;
}

export interface LatestWinsGate<K = string> {
  begin(key: K): LatestWinsToken<K>;
  isCurrent(token: LatestWinsToken<K>): boolean;
  invalidate(key: K): void;
  invalidateAll(): void;
  forget(key: K): void;
}

/** 创建按 key 隔离的「最新胜出」世代闸（单调递增世代号，invalidate/forget 后旧票据永不复活）。 */
export function createLatestWinsGate<K = string>(): LatestWinsGate<K> {
  let nextGen = 0;
  const generations = new Map<K, number>();

  return {
    begin(key: K): LatestWinsToken<K> {
      const generation = ++nextGen;
      generations.set(key, generation);
      return { key, generation };
    },
    isCurrent(token: LatestWinsToken<K>): boolean {
      return generations.get(token.key) === token.generation;
    },
    invalidate(key: K): void {
      generations.delete(key);
    },
    invalidateAll(): void {
      generations.clear();
    },
    forget(key: K): void {
      generations.delete(key);
    },
  };
}
