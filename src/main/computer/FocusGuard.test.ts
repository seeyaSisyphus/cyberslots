/**
 * FocusGuard 状态机单测：fake 窗口 + fake globalShortcut + fake timers 覆盖
 * engage/refresh/到期/幂等 release/审批暂停/手动 suspend/逃生键再按/设置关闭/
 * 注册失败降级。electron 不被本模块 import，无需 mock；logger mock 掉只留调用断言。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { FocusGuard, type FocusGuardState, type FocusGuardWindow } from './FocusGuard';
import { log } from '../log/logger';

/** fake 窗口：记录 setIgnoreMouseEvents 调用序列，show/focus 计数。 */
function fakeWindow(): FocusGuardWindow & {
  calls: Array<{ ignore: boolean; options?: { forward: boolean } }>;
  shows: number;
  focuses: number;
} {
  const calls: Array<{ ignore: boolean; options?: { forward: boolean } }> = [];
  return {
    calls,
    shows: 0,
    focuses: 0,
    setIgnoreMouseEvents(ignore, options) {
      calls.push({ ignore, ...(options ? { options } : {}) });
    },
    isDestroyed: () => false,
    show() {
      this.shows += 1;
    },
    focus() {
      this.focuses += 1;
    },
  };
}

/** fake globalShortcut：记录注册/反注册，可触发回调；regOk 控制注册成败。 */
function fakeShortcut(regOk = true): {
  registered: string[];
  unregistered: string[];
  fire: () => void;
  register: (acc: string, cb: () => void) => boolean;
  unregister: (acc: string) => void;
} {
  const cbs = new Map<string, () => void>();
  const registered: string[] = [];
  const unregistered: string[] = [];
  return {
    registered,
    unregistered,
    fire: () => cbs.get('Ctrl+Alt+C')?.(),
    register(acc, cb) {
      if (!regOk) return false;
      registered.push(acc);
      cbs.set(acc, cb);
      return true;
    },
    unregister(acc) {
      unregistered.push(acc);
      cbs.delete(acc);
    },
  };
}

function harness(opts?: { regOk?: boolean; suspendMs?: number }) {
  const win = fakeWindow();
  const shortcut = fakeShortcut(opts?.regOk ?? true);
  const states: FocusGuardState[] = [];
  const guard = new FocusGuard({
    globalShortcut: shortcut,
    onState: (s) => states.push(s),
    ...(opts?.suspendMs !== undefined ? { suspendMs: opts.suspendMs } : {}),
  });
  guard.attach(win);
  return { guard, win, shortcut, states };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('engage / refresh / 到期', () => {
  it('engage：穿透开启（forward）+ 逃生键注册 + 状态推送 active=true', () => {
    const { guard, win, shortcut, states } = harness();
    guard.engage(Date.now() + 600_000, 's1');
    expect(win.calls).toEqual([{ ignore: true, options: { forward: true } }]);
    expect(shortcut.registered).toEqual(['Ctrl+Alt+C']);
    expect(guard.getState()).toEqual({ active: true });
    expect(states).toEqual([{ active: true }]);
  });

  it('refresh 顺延到期：原到期点不释放，新到期点自动 release', () => {
    const { guard, win, shortcut } = harness();
    guard.engage(Date.now() + 1_000, 's1');
    guard.refresh(Date.now() + 5_000);
    vi.advanceTimersByTime(1_500);
    expect(guard.getState().active).toBe(true); // 原 expiresAt 已过仍存活
    vi.advanceTimersByTime(3_500);
    expect(guard.getState()).toEqual({ active: false }); // 新到期点自动 release
    expect(win.calls.at(-1)).toEqual({ ignore: false });
    expect(shortcut.unregistered).toEqual(['Ctrl+Alt+C']);
  });

  it('engage 重复调用按 refresh 处理：不重复开穿透、不重复注册快捷键', () => {
    const { guard, win, shortcut } = harness();
    guard.engage(Date.now() + 1_000, 's1');
    guard.engage(Date.now() + 60_000, 's1');
    expect(win.calls).toHaveLength(1);
    expect(shortcut.registered).toHaveLength(1);
    vi.advanceTimersByTime(61_000);
    expect(guard.getState().active).toBe(false);
  });

  it('到期自动 release：恢复交互 + 清定时器 + 反注册快捷键 + 推状态', () => {
    const { guard, win, shortcut, states } = harness();
    guard.engage(Date.now() + 10_000, 's1');
    vi.advanceTimersByTime(10_000);
    expect(win.calls).toEqual([
      { ignore: true, options: { forward: true } },
      { ignore: false },
    ]);
    expect(shortcut.unregistered).toEqual(['Ctrl+Alt+C']);
    expect(states).toEqual([{ active: true }, { active: false }]);
  });

  it('release 幂等：重复调用不重复恢复交互、不重复推状态', () => {
    const { guard, win, states } = harness();
    guard.engage(Date.now() + 10_000, 's1');
    guard.release();
    guard.release();
    expect(win.calls).toEqual([
      { ignore: true, options: { forward: true } },
      { ignore: false },
    ]);
    expect(states).toEqual([{ active: true }, { active: false }]);
  });
});

describe('审批暂停', () => {
  it('审批挂起：恢复交互 + show/focus 主窗；落定回到穿透', () => {
    const { guard, win } = harness();
    guard.engage(Date.now() + 60_000, 's1');
    guard.setApprovalPaused(true);
    expect(win.calls.at(-1)).toEqual({ ignore: false });
    expect(win.shows).toBe(1);
    expect(win.focuses).toBe(1);
    expect(guard.getState()).toEqual({ active: false }); // 暂停时 active=false，横幅让位审批卡
    guard.setApprovalPaused(false);
    expect(win.calls.at(-1)).toEqual({ ignore: true, options: { forward: true } });
    expect(guard.getState()).toEqual({ active: true });
  });

  it('占用获取前的审批（首个写动作）：仅记标志，不动窗口', () => {
    const { guard, win } = harness();
    guard.setApprovalPaused(true);
    guard.setApprovalPaused(false);
    expect(win.calls).toHaveLength(0);
    expect(guard.getState()).toEqual({ active: false });
  });

  it('审批暂停期间占用到期：release 后审批落定不再回穿透', () => {
    const { guard, win } = harness();
    guard.engage(Date.now() + 5_000, 's1');
    guard.setApprovalPaused(true);
    vi.advanceTimersByTime(5_000); // 到期自动 release
    expect(guard.getState().active).toBe(false);
    guard.setApprovalPaused(false); // 审批落定：占用已无效
    expect(guard.getState().active).toBe(false);
    expect(win.calls.filter((c) => c.ignore)).toHaveLength(1); // 只有 engage 那一次穿透
  });
});

describe('手动 suspend（逃生键）', () => {
  it('suspend 60s 后自动回穿透（占用仍在）', () => {
    const { guard, win, shortcut } = harness({ suspendMs: 60_000 });
    guard.engage(Date.now() + 600_000, 's1');
    shortcut.fire();
    expect(win.calls.at(-1)).toEqual({ ignore: false });
    const suspended = guard.getState();
    expect(suspended.active).toBe(false);
    expect(suspended.suspendedUntil).toBe(Date.now() + 60_000);
    vi.advanceTimersByTime(60_000);
    expect(win.calls.at(-1)).toEqual({ ignore: true, options: { forward: true } });
    expect(guard.getState()).toEqual({ active: true }); // suspendedUntil 已清
  });

  it('suspend 中再按逃生键：立即回到穿透（suspend 定时器失效）', () => {
    const { guard, win, shortcut } = harness({ suspendMs: 60_000 });
    guard.engage(Date.now() + 600_000, 's1');
    shortcut.fire();
    shortcut.fire();
    expect(guard.getState()).toEqual({ active: true });
    expect(win.calls).toEqual([
      { ignore: true, options: { forward: true } },
      { ignore: false },
      { ignore: true, options: { forward: true } },
    ]);
    vi.advanceTimersByTime(120_000); // suspend 定时器已被清，不会再触发额外跃迁
    expect(guard.getState()).toEqual({ active: true });
    expect(win.calls).toHaveLength(3);
  });

  it('审批暂停期间逃生键无效（窗口本就交互态）', () => {
    const { guard, win, shortcut } = harness();
    guard.engage(Date.now() + 600_000, 's1');
    guard.setApprovalPaused(true);
    const before = win.calls.length;
    shortcut.fire();
    expect(win.calls).toHaveLength(before);
    expect(guard.getState().suspendedUntil).toBeUndefined();
  });
});

describe('设置开关与降级', () => {
  it('enabled=false 时 engage 为 no-op：不开穿透、不注册快捷键', () => {
    const { guard, win, shortcut, states } = harness();
    guard.setEnabled(false);
    guard.engage(Date.now() + 60_000, 's1');
    expect(win.calls).toHaveLength(0);
    expect(shortcut.registered).toHaveLength(0);
    expect(states).toHaveLength(0);
    expect(guard.getState()).toEqual({ active: false });
  });

  it('穿透中设置关闭：ensure release（恢复交互 + 反注册快捷键）', () => {
    const { guard, win, shortcut } = harness();
    guard.engage(Date.now() + 60_000, 's1');
    guard.setEnabled(false);
    expect(win.calls.at(-1)).toEqual({ ignore: false });
    expect(shortcut.unregistered).toEqual(['Ctrl+Alt+C']);
    expect(guard.getState()).toEqual({ active: false });
  });

  it('逃生键注册失败（键位冲突）：warn 降级，穿透照常生效', () => {
    const { guard, win, shortcut } = harness({ regOk: false });
    guard.engage(Date.now() + 60_000, 's1');
    expect(win.calls).toEqual([{ ignore: true, options: { forward: true } }]);
    expect(log.warn).toHaveBeenCalled();
    expect(guard.getState().active).toBe(true);
    expect(shortcut.unregistered).toHaveLength(0); // 没注册成功就不反注册
  });

  it('换绑窗口：穿透态平移到新窗，旧窗恢复交互', () => {
    const { guard, win } = harness();
    guard.engage(Date.now() + 60_000, 's1');
    const win2 = fakeWindow();
    guard.attach(win2);
    expect(win.calls.at(-1)).toEqual({ ignore: false }); // 旧窗恢复
    expect(win2.calls).toEqual([{ ignore: true, options: { forward: true } }]); // 新窗穿透
  });
});
