/**
 * async / net 工具单测 —— withDeadline / withTimeout / sleep / findFreePort。
 *
 * 钉住的契约（`src/main/util/async.ts`）：
 *  - withDeadline：超时**先调 `onTimeout`**（允许副作用，如 `host.stop()`），以其
 *    返回的 Error 拒绝；promise 先 settle 则清定时器并**原样透传**（不包装拒绝值）。
 *  - withTimeout：拒绝值统一归一成 Error（字符串拒绝也变 Error）；超时用调用方
 *    文案；先 settle 清定时器。
 *  - sleep：真按毫秒挂起（假时钟推进前不 resolve）。
 *  - findFreePort（`src/main/util/net.ts`，util 叶子兄弟；按审核要求并入本文件）：
 *    返回可 bind 的空闲端口，listen 报错必须 reject（不得吞成 port 0）。
 *
 * 可失败性自检（契约 203）：
 *  - 删掉成功 / 失败两条出口的 `clearTimeout(timer)` → 「定时器清理」用例的
 *    `vi.getTimerCount()` 停在 1 当场红；「先 resolve」用例在把时钟推过 deadline 后
 *    也会因 `onTimeout` 被调用而红（这正是「只断言没报错」永远抓不到的形态）；
 *  - 把 `onTimeout` 的调用时机挪错（构造时提前调一次 / 或只在拒绝被消费时才调）→
 *    「计时未到不调 onTimeout」与「恰好调用一次」两条用例红；
 *  - 把透传改成 `new Error(String(err))` 包装 → 「先 reject 原样透传」的 `toBe` 红；
 *  - 把 `reject(onTimeout())` 改成 `reject(new Error(...))` → 「拒绝值就是
 *    onTimeout 的返回值本身」的 `toBe` 红；
 *  - withTimeout 删掉 `err instanceof Error ? err : new Error(String(err))` →
 *    「非 Error 归一」用例红；删掉 `new Error(message)` 的 message →
 *    「超时文案透传」用例红；sleep 改成立即 resolve → 假时钟用例红；
 *  - findFreePort 删掉 `srv.once('error', reject)`（或把 error 吞成 resolve(0)）→
 *    EADDRINUSE 用例红。
 */
import { createServer, Server as NetServer } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sleep, throwIfAborted, withDeadline, withTimeout } from './async';
import { findFreePort } from './net';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('withDeadline', () => {
  it('超时：先调 onTimeout，以其返回的 Error 拒绝（计时未到不许提前收口）', async () => {
    const pending = new Promise<never>(() => {});
    const deadlineError = new Error('dsh 启动超时');
    const onTimeout = vi.fn(() => deadlineError);
    const p = withDeadline(pending, 1_000, onTimeout);
    // 先挂上拒绝处理，避免超时瞬间产生 unhandled rejection。
    const caught = p.catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(999);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    await expect(caught).resolves.toBe(deadlineError);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it('先 resolve：值透传、不调 onTimeout、定时器清掉', async () => {
    const onTimeout = vi.fn(() => new Error('deadline'));
    let release!: (value: string) => void;
    const p = withDeadline(
      new Promise<string>((resolve) => {
        release = resolve;
      }),
      1_000,
      onTimeout,
    );
    expect(vi.getTimerCount()).toBe(1);

    release('ok');
    await expect(p).resolves.toBe('ok');
    expect(onTimeout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // 定时器真被清掉：把时钟推过 deadline 也不会再触发 onTimeout。
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('先 reject：原样透传同一错误实例（不包装）', async () => {
    const original = new Error('host spawn failed');
    const onTimeout = vi.fn(() => new Error('deadline'));
    const p = withDeadline(Promise.reject(original), 1_000, onTimeout);

    await expect(p).rejects.toBe(original);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('先 reject 非 Error：同样原样透传（与 withTimeout 的 Error 归一不同）', async () => {
    const onTimeout = vi.fn(() => new Error('deadline'));
    const p = withDeadline(Promise.reject('rpc closed'), 1_000, onTimeout);

    await expect(p).rejects.toBe('rpc closed');
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('定时器清理：先 settle 后不残留挂起定时器（删 clearTimeout 即红）', async () => {
    expect(vi.getTimerCount()).toBe(0);
    let release!: (value: number) => void;
    const p = withDeadline(
      new Promise<number>((resolve) => {
        release = resolve;
      }),
      60_000,
      () => new Error('deadline'),
    );
    expect(vi.getTimerCount()).toBe(1);

    release(1);
    await expect(p).resolves.toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('超时后原 promise 迟到 settle：结果不变、不重复调 onTimeout', async () => {
    const onTimeout = vi.fn(() => new Error('deadline'));
    let release!: (value: string) => void;
    const p = withDeadline(
      new Promise<string>((resolve) => {
        release = resolve;
      }),
      1_000,
      onTimeout,
    );
    const caught = p.catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);

    release('late');
    await vi.advanceTimersByTimeAsync(0);
    await expect(caught).resolves.toBeInstanceOf(Error);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('withTimeout', () => {
  it('非 Error 拒绝值归一为 Error（删掉 instanceof 分支即红）', async () => {
    // 删掉 `reject(err instanceof Error ? err : new Error(String(err)))` 的归一
    // → 拒绝值仍是字符串 'x'，toBeInstanceOf(Error) 红。
    await expect(withTimeout(Promise.reject('x'), 1_000, 'probe timeout')).rejects.toBeInstanceOf(Error);
    // 归一后文案保留原值（String(err)），不是笼统的 'timeout'。
    await expect(withTimeout(Promise.reject('x'), 1_000, 'probe timeout')).rejects.toThrow('x');
  });

  it('超时用调用方文案拒绝，并清掉定时器（删掉 new Error(message) 的 message 即红）', async () => {
    const message = 'browser 探测超时：CDP 未响应';
    const p = withTimeout(new Promise<never>(() => {}), 1_000, message);
    const caught = p.catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(999);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    const err = await caught;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(message);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('先 resolve：值透传且清掉定时器（删掉成功出口 clearTimeout 即红）', async () => {
    let release!: (value: string) => void;
    const p = withTimeout(
      new Promise<string>((resolve) => {
        release = resolve;
      }),
      1_000,
      'timeout',
    );
    expect(vi.getTimerCount()).toBe(1);

    release('ok');
    await expect(p).resolves.toBe('ok');
    expect(vi.getTimerCount()).toBe(0);
    // 定时器真被清掉：推过 deadline 不再有任何收口副作用（此处以 timer 数判定）。
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('throwIfAborted', () => {
  it('未中止 / 未传信号：静默返回', () => {
    expect(() => throwIfAborted(undefined)).not.toThrow();
    expect(() => throwIfAborted(new AbortController().signal)).not.toThrow();
  });

  it('已中止：抛 signal.reason 本身（删掉 reason 分支 → 自定义 reason 断言红）', () => {
    const custom = new Error('user stopped');
    const ctrl = new AbortController();
    ctrl.abort(custom);
    expect(() => throwIfAborted(ctrl.signal)).toThrow(custom);
  });

  it('abort() 无自定义 reason：抛 AbortError（DOMException）', () => {
    const ctrl = new AbortController();
    ctrl.abort();
    try {
      throwIfAborted(ctrl.signal);
      expect.unreachable('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(DOMException);
      expect((err as DOMException).name).toBe('AbortError');
    }
  });
});

describe('sleep', () => {
  it('假时钟推进前不 resolve，推进到点才 resolve（改成立即 resolve 即红）', async () => {
    let done = false;
    const p = sleep(1_000).then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('findFreePort（util/net）', () => {
  it('返回一个真的可 bind 的空闲端口', async () => {
    const port = await findFreePort();
    expect(port).toBeGreaterThan(0);

    // 端口真可用：在返回的端口上重新 listen 成功即证（若实现 resolve 0 / 返回
    // 一个仍被自己占用的端口，这里 EADDRINUSE 红）。窗口极短，唯一风险是外部
    // 进程恰好抢走同一端口 —— 与 findFreePort 本身的语义同级。
    const probe = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(port, '127.0.0.1', () => resolve());
      });
    } finally {
      await new Promise<void>((resolve) => probe.close(() => resolve()));
    }
  });

  it('listen 报错时 reject（EADDRINUSE 不得被吞成 port 0）', async () => {
    // 删掉 `srv.once('error', reject)` → 错误成为 unhandled 'error'（用例红），
    // 或若被吞成 resolve(0) → rejects 断言红。
    const spy = vi.spyOn(NetServer.prototype, 'listen').mockImplementationOnce(function (this: NetServer) {
      process.nextTick(() => this.emit('error', new Error('listen EADDRINUSE: address already in use')));
      return this;
    } as unknown as typeof NetServer.prototype.listen);

    try {
      await expect(findFreePort()).rejects.toThrow(/EADDRINUSE/);
    } finally {
      spy.mockRestore();
    }
  });
});
