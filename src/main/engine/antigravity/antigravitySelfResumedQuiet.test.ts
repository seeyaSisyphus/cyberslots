/**
 * SelfResumedQuiet 单测 —— 自起接续回合的静默窗口（P3 第十八刀）。
 *
 * 三条语义：
 *   · 到点无挂账 → onQuiet（回合以 background 收尾）；
 *   · 到点仍有挂账 → 重新计时，直到真正安静；
 *   · clear（回合被 cancel/finish 接管）→ 旧计时器绝不再回调；重复 arm 只保留一个在飞。
 */
import { describe, expect, it, vi } from 'vitest';

import { SelfResumedQuiet, type QuietScheduler, type QuietTimer } from './antigravitySelfResumedQuiet';

function fakeScheduler() {
  const pending = new Map<QuietTimer, () => void>();
  const captured: Array<() => void> = [];
  const delays: number[] = [];
  let seq = 0;
  const scheduler: QuietScheduler = {
    set: (fn, ms) => {
      const timer: QuietTimer & { id: number } = {
        id: ++seq,
        unref: () => undefined,
      };
      pending.set(timer, fn);
      captured.push(fn);
      delays.push(ms);
      return timer;
    },
    clear: (timer) => {
      pending.delete(timer);
    },
  };
  const fireAll = (): void => {
    for (const [timer, fn] of [...pending.entries()]) {
      pending.delete(timer);
      fn();
    }
  };
  return { scheduler, fireAll, pendingCount: () => pending.size, capturedAt: (i: number) => captured[i], delays };
}

describe('SelfResumedQuiet', () => {
  it('到点无挂账 → onQuiet 一次，计时器清空', () => {
    const s = fakeScheduler();
    const onQuiet = vi.fn();
    const quiet = new SelfResumedQuiet(1000, s.scheduler);
    quiet.arm(() => false, onQuiet);
    expect(quiet.pending).toBe(true);
    s.fireAll();
    expect(onQuiet).toHaveBeenCalledTimes(1);
    expect(quiet.pending).toBe(false);
  });

  it('★ 到点仍有挂账（审批/提问/工具）→ 重新计时，不误收回合', () => {
    const s = fakeScheduler();
    const onQuiet = vi.fn();
    let waiting = true;
    const quiet = new SelfResumedQuiet(1000, s.scheduler);
    quiet.arm(() => waiting, onQuiet);
    s.fireAll();
    expect(onQuiet).not.toHaveBeenCalled();
    expect(s.pendingCount()).toBe(1); // 已重计
    waiting = false;
    s.fireAll();
    expect(onQuiet).toHaveBeenCalledTimes(1);
  });

  it('★ clear 之后旧计时器即使触发也不再回调', () => {
    const s = fakeScheduler();
    const onQuiet = vi.fn();
    const quiet = new SelfResumedQuiet(1000, s.scheduler);
    quiet.arm(() => false, onQuiet);
    const staleCb = s.capturedAt(0)!;
    quiet.clear();
    expect(quiet.pending).toBe(false);
    // 真实触发已清除前捕获的旧回调（模拟 setTimeout 排队竞态）：必须被代次守卫丢弃。
    staleCb();
    expect(onQuiet).not.toHaveBeenCalled();
  });

  it('★ re-arm 之后旧计时器触发不触发 onQuiet 也不顶掉新 timer', () => {
    const s = fakeScheduler();
    const onQuiet = vi.fn();
    const quiet = new SelfResumedQuiet(1000, s.scheduler);
    quiet.arm(() => false, onQuiet);
    const staleCb = s.capturedAt(0)!;
    quiet.arm(() => false, onQuiet);
    staleCb();
    expect(onQuiet).not.toHaveBeenCalled();
    expect(quiet.pending).toBe(true);
    s.fireAll();
    expect(onQuiet).toHaveBeenCalledTimes(1);
  });

  it('重复 arm 只保留一个在飞（只有最后一次会回调）', () => {
    const s = fakeScheduler();
    const onQuiet = vi.fn();
    const quiet = new SelfResumedQuiet(1000, s.scheduler);
    quiet.arm(() => false, onQuiet);
    quiet.arm(() => false, onQuiet);
    expect(s.pendingCount()).toBe(1);
    s.fireAll();
    expect(onQuiet).toHaveBeenCalledTimes(1);
  });

  it('支持 { waitMs } 短复检调度与 abort 中止（不触发 onQuiet 且清表）', () => {
    const s = fakeScheduler();
    const onQuiet = vi.fn();
    const quiet = new SelfResumedQuiet(30_000, s.scheduler);
    let outcome: ReturnType<Parameters<SelfResumedQuiet['arm']>[0]> = { waitMs: 2_000 };
    quiet.arm(() => outcome, onQuiet);
    expect(s.delays).toEqual([30_000]);

    s.fireAll();
    expect(onQuiet).not.toHaveBeenCalled();
    expect(s.delays).toEqual([30_000, 2_000]);

    outcome = 'settle';
    s.fireAll();
    expect(onQuiet).toHaveBeenCalledTimes(1);
    expect(quiet.pending).toBe(false);

    outcome = 'abort';
    quiet.arm(() => outcome, onQuiet);
    s.fireAll();
    expect(onQuiet).toHaveBeenCalledTimes(1);
    expect(s.pendingCount()).toBe(0);
    expect(quiet.pending).toBe(false);
  });
});
