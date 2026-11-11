import { describe, expect, it } from 'vitest';

import { RetryChain, type RetryRecord, type RetryChainHooks } from './retryChain';

/** 可注入时钟：按 at 顺序推进，不依赖墙钟（避免 flaky）。 */
function makeClock() {
  let now = 0;
  let seq = 0;
  let tasks: { id: number; at: number; fn: () => void }[] = [];
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      const id = ++seq;
      tasks.push({ id, at: now + ms, fn });
      return id;
    },
    clearTimeout: (handle: unknown) => {
      tasks = tasks.filter((task) => task.id !== handle);
    },
    advance(ms: number) {
      now += ms;
      for (;;) {
        const due = tasks.filter((task) => task.at <= now).sort((a, b) => a.at - b.at);
        const next = due[0];
        if (!next) return;
        tasks = tasks.filter((task) => task.id !== next.id);
        next.fn();
      }
    },
    pending: () => tasks.length,
  };
}

const CONFIG = { initialDelayMs: 1_000, maxDelayMs: 60_000, jitterRatio: 0 };

function makeChain() {
  const clock = makeClock();
  const scheduled: number[] = [];
  const fired: RetryRecord[] = [];
  const exhausted: string[] = [];
  const cancelled: string[] = [];
  const recovered: RetryRecord[] = [];
  const hooks: RetryChainHooks = {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onScheduled: (_record, delayMs) => scheduled.push(delayMs),
    onFire: (record) => fired.push({ ...record }),
    onExhausted: (_record, message) => exhausted.push(message),
    onCancelled: (_record, reason) => cancelled.push(reason),
    onRecovered: (record) => recovered.push({ ...record }),
  };
  const chain = new RetryChain(hooks);
  return { chain, clock, scheduled, fired, exhausted, cancelled, recovered };
}

describe('RetryChain：会话级自动重试链', () => {
  it('起链按指数退避排期，到点 onFire 一次', () => {
    const { chain, clock, scheduled, fired } = makeChain();
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 3, message: 'boom', config: CONFIG });
    expect(scheduled).toEqual([1_000]);
    expect(chain.get()?.phase).toBe('waiting');
    clock.advance(999);
    expect(fired).toHaveLength(0);
    clock.advance(1);
    expect(fired).toHaveLength(1);
    expect(fired[0]?.retryId).toBe('r1');
  });

  it('begin 之后定时器到点不再 fire（phase=running）', () => {
    const { chain, clock, fired } = makeChain();
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 3, message: 'boom', config: CONFIG });
    expect(chain.begin('r1')).toBe(true);
    expect(chain.begin('r1')).toBe(false); // 幂等：已是 running
    clock.advance(10_000);
    expect(fired).toHaveLength(0);
    expect(chain.get()?.phase).toBe('running');
  });

  it('再失败递增退避；达到 maxAttempts 发 exhausted 并清状态', () => {
    const { chain, clock, scheduled, exhausted } = makeChain();
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 2, message: 'e1', config: CONFIG });
    expect(chain.fail({ message: 'e2', retryable: true, config: CONFIG })).toBe('scheduled');
    expect(chain.get()?.attempt).toBe(2);
    expect(scheduled).toEqual([1_000, 2_000]);
    clock.advance(2_000);
    expect(chain.fail({ message: 'e3', retryable: true, config: CONFIG })).toBe('exhausted');
    expect(exhausted).toEqual(['e3']);
    expect(chain.get()).toBeUndefined();
    expect(clock.pending()).toBe(0);
  });

  it('不可重试立刻耗尽，不再排期', () => {
    const { chain, clock, scheduled, exhausted } = makeChain();
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 3, message: 'e1', config: CONFIG });
    expect(chain.fail({ message: 'fatal', retryable: false, config: CONFIG })).toBe('exhausted');
    expect(exhausted).toEqual(['fatal']);
    expect(scheduled).toHaveLength(1);
    clock.advance(60_000);
    expect(chain.get()).toBeUndefined();
  });

  it('cancel 后迟到的定时器不触发（代际校验）', () => {
    const { chain, clock, fired, cancelled, exhausted } = makeChain();
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 3, message: 'boom', config: CONFIG });
    chain.cancel('user-cancel');
    expect(cancelled).toEqual(['user-cancel']);
    expect(clock.pending()).toBe(0);
    clock.advance(10_000);
    expect(fired).toHaveLength(0);
    expect(exhausted).toHaveLength(0);
    expect(chain.get()).toBeUndefined();
  });

  it('重复 start 先以 superseded 撤销旧链，且只剩一个定时器', () => {
    const { chain, clock, cancelled, fired } = makeChain();
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 3, message: 'm1', config: CONFIG });
    chain.start({ retryId: 'r2', failedTurnId: 8, maxAttempts: 3, message: 'm2', config: CONFIG });
    expect(cancelled).toEqual(['superseded']);
    expect(chain.get()?.retryId).toBe('r2');
    expect(clock.pending()).toBe(1);
    clock.advance(1_000);
    expect(fired.map((record) => record.retryId)).toEqual(['r2']);
  });

  it('退避基准沿用本链（不退回全局初始值），maxAttempts 只收紧不放宽', () => {
    const { chain, scheduled } = makeChain();
    chain.start({
      retryId: 'r1',
      failedTurnId: 7,
      maxAttempts: 5,
      message: 'm',
      baseDelayMs: 20_000,
      config: CONFIG,
    });
    expect(scheduled[0]).toBe(20_000);
    chain.fail({ message: 'm2', retryable: true, config: CONFIG });
    expect(scheduled[1]).toBe(40_000); // 沿用 20s 基准 ×2，而不是全局 1s ×2
    const attempts = chain.get()!.maxAttempts;
    chain.fail({ message: 'm3', retryable: true, retryMaxAttempts: 9, config: CONFIG });
    expect(chain.get()!.maxAttempts).toBe(attempts); // 只收紧不放宽
  });

  it('后续失败才收紧 maxAttempts 到已用次数 → 立即耗尽，不再多排一次', () => {
    const { chain, clock, scheduled, exhausted } = makeChain();
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 3, message: 'e1', config: CONFIG });
    expect(chain.fail({ message: 'e2', retryable: true, config: CONFIG })).toBe('scheduled');
    expect(chain.get()?.attempt).toBe(2);
    // 第二次失败才报告「只值得试一次」：attempt 已到 2，必须当场耗尽。
    expect(
      chain.fail({ message: 'e3', retryable: true, retryMaxAttempts: 2, config: CONFIG }),
    ).toBe('exhausted');
    expect(exhausted).toEqual(['e3']);
    expect(scheduled).toHaveLength(2); // 不得出现 attempt 3 / maxAttempts 2 的矛盾排期
    expect(chain.get()).toBeUndefined();
    clock.advance(60_000);
    expect(clock.pending()).toBe(0);
  });

  it('已入队的定时器在 cancel 后仍不触发（代际校验，模拟事件循环竞态）', () => {
    let queued: (() => void) | undefined;
    const fired: RetryRecord[] = [];
    const chain = new RetryChain({
      now: () => 0,
      setTimeout: (fn) => {
        queued = fn;
        return 1;
      },
      // 故意让 clearTimeout 无效：模拟「回调已经入队/正在执行」，清定时器救不了它。
      clearTimeout: () => undefined,
      onFire: (record) => fired.push(record),
    });
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 3, message: 'm', config: CONFIG });
    chain.cancel('user-cancel');
    queued?.();
    expect(fired).toHaveLength(0);
  });

  it('同一链 fail 重排后，已入队的旧定时器不得提前 fire（token 代际）', () => {
    const queued: (() => void)[] = [];
    const fired: RetryRecord[] = [];
    const chain = new RetryChain({
      now: () => 0,
      setTimeout: (fn) => {
        queued.push(fn);
        return queued.length;
      },
      // clearTimeout 无效：模拟「回调已经入队/正在执行」。
      clearTimeout: () => undefined,
      onFire: (record) => fired.push({ ...record }),
    });
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 3, message: 'e1', config: CONFIG });
    expect(queued).toHaveLength(1);
    expect(chain.fail({ message: 'e2', retryable: true, config: CONFIG })).toBe('scheduled');
    expect(queued).toHaveLength(2);
    queued[0]?.();
    expect(fired).toHaveLength(0); // 旧回调不得让第 2 次尝试提前开始
    queued[1]?.();
    expect(fired).toHaveLength(1);
    expect(fired[0]?.attempt).toBe(2);
  });

  it('begin 后已入队的定时器不得再 fire（clearTimeout 救不了已入队回调）', () => {
    const queued: (() => void)[] = [];
    const fired: RetryRecord[] = [];
    const chain = new RetryChain({
      now: () => 0,
      setTimeout: (fn) => {
        queued.push(fn);
        return queued.length;
      },
      clearTimeout: () => undefined,
      onFire: (record) => fired.push(record),
    });
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 3, message: 'm', config: CONFIG });
    expect(chain.begin('r1')).toBe(true);
    queued[0]?.();
    expect(fired).toHaveLength(0);
    expect(chain.get()?.phase).toBe('running');
  });

  it('settle 与 cancel 等价（终态出口别名）', () => {
    const { chain, cancelled } = makeChain();
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 3, message: 'm', config: CONFIG });
    chain.settle('closed');
    expect(cancelled).toEqual(['closed']);
    expect(chain.get()).toBeUndefined();
  });

  it('recover 发 onRecovered 且不发 onCancelled（恢复 ≠ 取消）', () => {
    const { chain, clock, fired, cancelled, recovered } = makeChain();
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 3, message: 'm', config: CONFIG });
    chain.recover();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.retryId).toBe('r1');
    expect(cancelled).toEqual([]);
    expect(clock.pending()).toBe(0);
    expect(chain.get()).toBeUndefined();
    clock.advance(10_000);
    expect(fired).toHaveLength(0);
    // 已结清后再 recover 是幂等 no-op（不得重复发 recovered）。
    chain.recover();
    expect(recovered).toHaveLength(1);
  });

  it('dispose 静默清账：无任何回调，定时器也不触发', () => {
    const { chain, clock, fired, cancelled, recovered } = makeChain();
    chain.start({ retryId: 'r1', failedTurnId: 7, maxAttempts: 3, message: 'm', config: CONFIG });
    chain.dispose();
    expect(chain.get()).toBeUndefined();
    expect(clock.pending()).toBe(0);
    clock.advance(10_000);
    expect(fired).toHaveLength(0);
    expect(cancelled).toEqual([]);
    expect(recovered).toEqual([]);
  });
});
