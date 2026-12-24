import { describe, expect, it, vi } from 'vitest';

import {
  createAsyncSemaphore,
  createKeyedMutex,
  createLatestWinsGate,
} from './concurrency';

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createAsyncSemaphore', () => {
  it('校验 limit 必须为 >= 1 的有限整数', () => {
    expect(() => createAsyncSemaphore(0)).toThrow(RangeError);
    expect(() => createAsyncSemaphore(-2)).toThrow(RangeError);
    expect(() => createAsyncSemaphore(1.5)).toThrow(RangeError);
    expect(() => createAsyncSemaphore(Number.NaN)).toThrow(RangeError);
    expect(() => createAsyncSemaphore(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  it('只暴露 run 与只读计数/resetForTest，不暴露裸 acquire/release', () => {
    const sem = createAsyncSemaphore(2);
    expect('acquire' in sem).toBe(false);
    expect('release' in sem).toBe(false);
    expect(sem.activeCount).toBe(0);
    expect(sem.waitingCount).toBe(0);
  });

  it('按 limit 限制并发并遵循 FIFO 顺序，任务抛错后仍释放槽位', async () => {
    const sem = createAsyncSemaphore(2);
    const gates = [deferred(), deferred(), deferred(), deferred()];
    const started: number[] = [];
    let peak = 0;

    const tasks = gates.map((gate, i) =>
      sem.run(async () => {
        started.push(i);
        peak = Math.max(peak, sem.activeCount);
        await gate.promise;
        if (i === 0) throw new Error('boom');
        return i;
      }),
    );

    expect(started).toEqual([0, 1]);
    expect(sem.activeCount).toBe(2);
    expect(sem.waitingCount).toBe(2);

    gates[0]!.reject(new Error('gate-0'));
    await expect(tasks[0]).rejects.toThrow('gate-0');
    await Promise.resolve();
    await Promise.resolve();

    expect(started).toEqual([0, 1, 2]);
    expect(sem.activeCount).toBe(2);
    expect(sem.waitingCount).toBe(1);

    gates[1]!.resolve();
    gates[2]!.resolve();
    gates[3]!.resolve();

    await expect(Promise.all(tasks.slice(1))).resolves.toEqual([1, 2, 3]);
    expect(peak).toBe(2);
    expect(sem.activeCount).toBe(0);
    expect(sem.waitingCount).toBe(0);
    expect(() => sem.resetForTest()).not.toThrow();
  });

  it('已中止的 signal 在入队前拒绝且不调用 fn', async () => {
    const sem = createAsyncSemaphore(1);
    const ac = new AbortController();
    const reason = new Error('pre-aborted');
    ac.abort(reason);
    const fn = vi.fn(() => 'never');

    await expect(sem.run(fn, ac.signal)).rejects.toBe(reason);
    expect(fn).not.toHaveBeenCalled();
    expect(sem.activeCount).toBe(0);
    expect(sem.waitingCount).toBe(0);
  });

  it('排队中中止时立即移除等待者与 abort 监听，不阻塞后续任务', async () => {
    const sem = createAsyncSemaphore(1);
    const first = deferred();
    const second = deferred();
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
    const abortedFn = vi.fn(() => 'never');
    const reason = new Error('wait-cancelled');

    const p1 = sem.run(() => first.promise);
    const p2 = sem.run(abortedFn, ac.signal);
    const p3 = sem.run(() => second.promise);

    expect(sem.waitingCount).toBe(2);
    ac.abort(reason);

    await expect(p2).rejects.toBe(reason);
    expect(abortedFn).not.toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(sem.waitingCount).toBe(1);

    first.resolve();
    await p1;
    second.resolve();
    await p3;
    expect(sem.activeCount).toBe(0);
    expect(sem.waitingCount).toBe(0);
  });

  it('拿到槽位后若 signal 已在交接窗口内中止，则不执行 fn 并归还槽位', async () => {
    const sem = createAsyncSemaphore(1);
    const first = deferred();
    let aborted = false;
    const listeners = new Set<() => void>();
    const fakeSignal = {
      get aborted(): boolean {
        return aborted;
      },
      reason: new Error('handoff-abort'),
      addEventListener(type: string, listener: () => void): void {
        if (type === 'abort') listeners.add(listener);
      },
      removeEventListener(type: string, listener: () => void): void {
        if (type === 'abort') listeners.delete(listener);
      },
    } as unknown as AbortSignal;

    const fn2 = vi.fn(() => 'should-not-run');
    const p1 = sem.run(() => first.promise);
    const p2 = sem.run(fn2, fakeSignal);
    const p3 = sem.run(() => 'third-ok');

    // 不触发 abort 事件直接翻转为 aborted，模拟释放与恢复 microtask 之间的竞争窗口。
    aborted = true;
    first.resolve();
    await p1;

    await expect(p2).rejects.toBe(fakeSignal.reason);
    expect(fn2).not.toHaveBeenCalled();
    await expect(p3).resolves.toBe('third-ok');
    expect(listeners.size).toBe(0);
    expect(sem.activeCount).toBe(0);
    expect(sem.waitingCount).toBe(0);
  });

  it('busy 状态下 resetForTest 必须抛错拒绝重置', async () => {
    const sem = createAsyncSemaphore(1);
    const gate = deferred();
    const p1 = sem.run(() => gate.promise);

    expect(() => sem.resetForTest()).toThrow(/busy/i);
    const p2 = sem.run(() => 'ok');
    expect(() => sem.resetForTest()).toThrow(/busy/i);

    gate.resolve();
    await p1;
    await p2;
    expect(() => sem.resetForTest()).not.toThrow();
  });
});

describe('createKeyedMutex', () => {
  it('同 key 严格 FIFO 串行，不同 key 可并行，排空后立即解除锁定', async () => {
    const mutex = createKeyedMutex();
    const order: string[] = [];
    const gateA1 = deferred();
    const gateB1 = deferred();

    const a1 = mutex.run('a', async () => {
      order.push('a1-start');
      await gateA1.promise;
      order.push('a1-end');
      return 1;
    });
    const b1 = mutex.run('b', async () => {
      order.push('b1-start');
      await gateB1.promise;
      order.push('b1-end');
      return 2;
    });
    const a2 = mutex.run('a', async () => {
      order.push('a2-start');
      return 3;
    });

    expect(mutex.isLocked('a')).toBe(true);
    expect(mutex.isLocked('b')).toBe(true);
    expect(mutex.isLocked('c')).toBe(false);
    expect(order).toEqual(['a1-start', 'b1-start']);
    expect(() => mutex.resetForTest()).toThrow(/busy/i);

    gateA1.resolve();
    await expect(a1).resolves.toBe(1);
    await expect(a2).resolves.toBe(3);
    expect(mutex.isLocked('a')).toBe(false);
    expect(mutex.isLocked('b')).toBe(true);
    expect(order).toEqual(['a1-start', 'b1-start', 'a1-end', 'a2-start']);

    gateB1.resolve();
    await expect(b1).resolves.toBe(2);
    expect(mutex.isLocked('b')).toBe(false);
    expect(() => mutex.resetForTest()).not.toThrow();
  });

  it('任务同步抛错或异步 reject 后仍释放后续等待者并清理锁定态', async () => {
    const mutex = createKeyedMutex();
    const syncErr = new Error('sync-fail');
    const asyncErr = new Error('async-fail');

    await expect(
      mutex.run('k', () => {
        throw syncErr;
      }),
    ).rejects.toBe(syncErr);
    expect(mutex.isLocked('k')).toBe(false);

    const gate = deferred();
    const p1 = mutex.run('k', async () => {
      await gate.promise;
      throw asyncErr;
    });
    const p2 = mutex.run('k', () => 'recovered');

    expect(mutex.isLocked('k')).toBe(true);
    gate.resolve();

    await expect(p1).rejects.toBe(asyncErr);
    await expect(p2).resolves.toBe('recovered');
    expect(mutex.isLocked('k')).toBe(false);
  });

  it('已中止的 signal 在入队前立即拒绝且不占用锁', async () => {
    const mutex = createKeyedMutex();
    const ac = new AbortController();
    const reason = new Error('mutex-pre-aborted');
    ac.abort(reason);
    const fn = vi.fn(() => 'never');

    await expect(mutex.run('k', fn, ac.signal)).rejects.toBe(reason);
    expect(fn).not.toHaveBeenCalled();
    expect(mutex.isLocked('k')).toBe(false);
    expect(() => mutex.resetForTest()).not.toThrow();
  });

  it('等待阶段中止首/中/尾等待者均立即移除监听且不破坏 FIFO 与空闲回收', async () => {
    const runCase = async (abortTarget: 'first' | 'middle' | 'last'): Promise<void> => {
      const mutex = createKeyedMutex();
      const holder = deferred();
      const acFirst = new AbortController();
      const acMiddle = new AbortController();
      const acLast = new AbortController();
      const order: string[] = [];
      const removed = {
        first: vi.spyOn(acFirst.signal, 'removeEventListener'),
        middle: vi.spyOn(acMiddle.signal, 'removeEventListener'),
        last: vi.spyOn(acLast.signal, 'removeEventListener'),
      };

      const pHolder = mutex.run('k', async () => {
        order.push('holder');
        await holder.promise;
      });
      const pFirst = mutex.run('k', () => order.push('first'), acFirst.signal);
      const pMiddle = mutex.run('k', () => order.push('middle'), acMiddle.signal);
      const pLast = mutex.run('k', () => order.push('last'), acLast.signal);

      const reason = new Error(`abort-${abortTarget}`);
      const target = {
        first: { ac: acFirst, p: pFirst },
        middle: { ac: acMiddle, p: pMiddle },
        last: { ac: acLast, p: pLast },
      }[abortTarget];
      target.ac.abort(reason);

      await expect(target.p).rejects.toBe(reason);
      expect(removed[abortTarget]).toHaveBeenCalledTimes(1);
      expect(mutex.isLocked('k')).toBe(true);

      holder.resolve();
      const remaining = (['first', 'middle', 'last'] as const).filter((k) => k !== abortTarget);
      await Promise.all([
        pHolder,
        ...remaining.map((k) => ({ first: pFirst, middle: pMiddle, last: pLast })[k]),
      ]);
      expect(order).toEqual(['holder', ...remaining]);
      expect(mutex.isLocked('k')).toBe(false);
      expect(() => mutex.resetForTest()).not.toThrow();
    };

    await runCase('first');
    await runCase('middle');
    await runCase('last');
  });

  it('所有等待者中止后，当前持有者结束仍能干净回收 Map', async () => {
    const mutex = createKeyedMutex();
    const holder = deferred();
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    const p0 = mutex.run('k', () => holder.promise);
    const p1 = mutex.run('k', () => 'never-1', ac1.signal);
    const p2 = mutex.run('k', () => 'never-2', ac2.signal);

    ac1.abort(new Error('c1'));
    ac2.abort(new Error('c2'));
    await expect(p1).rejects.toThrow('c1');
    await expect(p2).rejects.toThrow('c2');
    expect(mutex.isLocked('k')).toBe(true);

    holder.resolve();
    await p0;
    expect(mutex.isLocked('k')).toBe(false);
    expect(() => mutex.resetForTest()).not.toThrow();
  });

  it('获得锁后中止 signal 仍协作式跑完 fn，且交接窗口内中止不执行 fn', async () => {
    const mutex = createKeyedMutex();
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
    const gate = deferred();
    const holder = deferred();

    const p0 = mutex.run('k', () => holder.promise);
    const p1 = mutex.run(
      'k',
      async () => {
        // 已获锁：此刻 abort 监听应已移除，且 fn 必须协作式跑完而不被 Promise.race 抢跑。
        ac.abort(new Error('post-acquire'));
        await gate.promise;
        return 'coop-done';
      },
      ac.signal,
    );
    const p2 = mutex.run('k', () => 'after-coop');

    holder.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(mutex.isLocked('k')).toBe(true);

    gate.resolve();
    await expect(p1).resolves.toBe('coop-done');
    await expect(p2).resolves.toBe('after-coop');
    await p0;
    expect(mutex.isLocked('k')).toBe(false);

    // 交接窗口竞争：不触发 abort 事件直接置 aborted=true，fn 不应被调用且锁归还后续等待者。
    let aborted = false;
    const listeners = new Set<() => void>();
    const fakeSignal = {
      get aborted(): boolean {
        return aborted;
      },
      reason: new Error('mutex-handoff-abort'),
      addEventListener(type: string, listener: () => void): void {
        if (type === 'abort') listeners.add(listener);
      },
      removeEventListener(type: string, listener: () => void): void {
        if (type === 'abort') listeners.delete(listener);
      },
    } as unknown as AbortSignal;
    const gate2 = deferred();
    const skippedFn = vi.fn(() => 'should-not-run');
    const h0 = mutex.run('k', () => gate2.promise);
    const h1 = mutex.run('k', skippedFn, fakeSignal);
    const h2 = mutex.run('k', () => 'handoff-next');

    aborted = true;
    gate2.resolve();
    await h0;
    await expect(h1).rejects.toBe(fakeSignal.reason);
    expect(skippedFn).not.toHaveBeenCalled();
    await expect(h2).resolves.toBe('handoff-next');
    expect(listeners.size).toBe(0);
    expect(mutex.isLocked('k')).toBe(false);
  });

  it('tryRunIfIdle 原子检查并加锁、忙时立即跳过、抛错后仍释放并回收 Map', async () => {
    const mutex = createKeyedMutex();
    const gate = deferred<number>();
    const skippedFn = vi.fn(() => 999);
    const order: string[] = [];

    // 同步连续两次调用：第一次零 await 隙即占锁，第二次立即返回 { acquired: false }。
    const first = mutex.tryRunIfIdle('k', async () => {
      order.push('first-start');
      const v = await gate.promise;
      order.push('first-end');
      return v;
    });
    expect(mutex.isLocked('k')).toBe(true);
    const second = mutex.tryRunIfIdle('k', skippedFn);
    const queued = mutex.run('k', () => {
      order.push('queued');
      return 'after';
    });

    await expect(second).resolves.toEqual({ acquired: false });
    expect(skippedFn).not.toHaveBeenCalled();
    expect(order).toEqual(['first-start']);

    gate.resolve(42);
    await expect(first).resolves.toEqual({ acquired: true, value: 42 });
    await expect(queued).resolves.toBe('after');
    expect(order).toEqual(['first-start', 'first-end', 'queued']);
    expect(mutex.isLocked('k')).toBe(false);

    // 异常清理：同步抛错与异步 reject 均须释放锁并回收 Map。
    const syncErr = new Error('try-sync-err');
    await expect(
      mutex.tryRunIfIdle('k', () => {
        throw syncErr;
      }),
    ).rejects.toBe(syncErr);
    expect(mutex.isLocked('k')).toBe(false);

    const asyncErr = new Error('try-async-err');
    const errGate = deferred();
    const pErr = mutex.tryRunIfIdle('k', async () => {
      await errGate.promise;
      throw asyncErr;
    });
    const busyWhileFailing = mutex.tryRunIfIdle('k', skippedFn);
    await expect(busyWhileFailing).resolves.toEqual({ acquired: false });
    errGate.resolve();
    await expect(pErr).rejects.toBe(asyncErr);
    expect(mutex.isLocked('k')).toBe(false);
    await expect(mutex.tryRunIfIdle('k', () => 'recovered')).resolves.toEqual({
      acquired: true,
      value: 'recovered',
    });
    expect(mutex.isLocked('k')).toBe(false);
    expect(() => mutex.resetForTest()).not.toThrow();
  });
});

describe('createLatestWinsGate', () => {
  it('同 key 新 begin 使旧 token 失效，不同 key 互相独立', () => {
    const gate = createLatestWinsGate();
    const a1 = gate.begin('a');
    const b1 = gate.begin('b');
    expect(gate.isCurrent(a1)).toBe(true);
    expect(gate.isCurrent(b1)).toBe(true);

    const a2 = gate.begin('a');
    expect(gate.isCurrent(a1)).toBe(false);
    expect(gate.isCurrent(a2)).toBe(true);
    expect(gate.isCurrent(b1)).toBe(true);
  });

  it('invalidate / invalidateAll / forget 后旧 token 永不复活', () => {
    const gate = createLatestWinsGate();
    const a1 = gate.begin('a');
    gate.invalidate('a');
    expect(gate.isCurrent(a1)).toBe(false);

    const a2 = gate.begin('a');
    expect(gate.isCurrent(a1)).toBe(false);
    expect(gate.isCurrent(a2)).toBe(true);

    const b1 = gate.begin('b');
    gate.invalidateAll();
    expect(gate.isCurrent(a2)).toBe(false);
    expect(gate.isCurrent(b1)).toBe(false);

    const a3 = gate.begin('a');
    expect(gate.isCurrent(a1)).toBe(false);
    expect(gate.isCurrent(a2)).toBe(false);
    expect(gate.isCurrent(a3)).toBe(true);

    gate.forget('a');
    expect(gate.isCurrent(a3)).toBe(false);
    const a4 = gate.begin('a');
    expect(gate.isCurrent(a3)).toBe(false);
    expect(gate.isCurrent(a4)).toBe(true);
  });
});
