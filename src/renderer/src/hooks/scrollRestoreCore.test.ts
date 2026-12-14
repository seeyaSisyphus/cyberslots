// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attachContentObservers,
  attachUserScrollAbortListeners,
  createPixelScrollRestoreController,
  isProgrammaticScrollReconciled,
  startDeepLinkScrollCommit,
} from './scrollRestoreCore';

describe('scrollRestoreCore · 值对账与双观察器恢复内核', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('不提前手工 clamp 目标值：首写被临时高度钳小后，MO-only 仅插入子节点也能重贴至完整目标', async () => {
    let dynamicHeight = 100;
    let internalTop = 0;
    Object.defineProperty(host, 'scrollHeight', { get: () => dynamicHeight, configurable: true });
    Object.defineProperty(host, 'clientHeight', { get: () => 50, configurable: true });
    Object.defineProperty(host, 'scrollTop', {
      get: () => internalTop,
      set: (v: number) => {
        const max = Math.max(0, dynamicHeight - 50);
        internalTop = Math.max(0, Math.min(v, max));
      },
      configurable: true,
    });

    const settled = vi.fn();
    const ctrl = createPixelScrollRestoreController();
    const stopObservers = attachContentObservers(host, () => ctrl.reapply(host));

    // 目标 240，但当前 maxScroll=50 → 浏览器暂钳为 50，controller 仍保持 active
    ctrl.start(host, { top: 240 }, { onSettled: settled });
    expect(host.scrollTop).toBe(50);
    expect(ctrl.isActive()).toBe(true);
    expect(settled).not.toHaveBeenCalled();

    // 容器尺寸不变（不触发 ResizeObserver），仅向容器追加子节点触发 MutationObserver
    dynamicHeight = 400;
    const child = document.createElement('p');
    child.textContent = 'loaded';
    host.appendChild(child);

    await Promise.resolve();
    await Promise.resolve();

    expect(host.scrollTop).toBe(240);
    expect(ctrl.isActive()).toBe(false);
    expect(settled).toHaveBeenCalledWith('reached', expect.any(Number));

    stopObservers();
    ctrl.dispose();
  });

  it('值对账与用户输入打断（wheel / pointerdown / 滚动热键）均立即撤回待定恢复并转回用户记账', () => {
    let internalTop = 0;
    let maxScroll = 50;
    Object.defineProperty(host, 'scrollTop', {
      get: () => internalTop,
      set: (v: number) => {
        internalTop = Math.max(0, Math.min(v, maxScroll));
      },
      configurable: true,
    });

    const settled = vi.fn();
    const ctrl = createPixelScrollRestoreController();
    const stopAbort = attachUserScrollAbortListeners(host, () => ctrl.abort('aborted'));

    ctrl.start(host, { top: 240 }, { onSettled: settled });
    expect(host.scrollTop).toBe(50);
    // 浏览器异步补发对应程序写位的 scroll → 判 programmatic
    expect(ctrl.handleScroll(host)).toBe('programmatic');

    // 用户滚动滚轮 → 立即终止；即便高度随后撑开也不再拽回 240
    host.dispatchEvent(new Event('wheel'));
    expect(ctrl.isActive()).toBe(false);
    expect(settled).toHaveBeenCalledWith('aborted', expect.any(Number));

    maxScroll = 600;
    expect(ctrl.reapply(host)).toBe(false);
    expect(host.scrollTop).toBe(50);

    // 非自身值变化同样在 scroll 事件中立刻识别为 user 并清空基准
    ctrl.start(host, { top: 200 });
    expect(host.scrollTop).toBe(200);
    internalTop = 120;
    expect(ctrl.handleScroll(host)).toBe('user');
    expect(isProgrammaticScrollReconciled(120, null)).toBe(false);

    // 滚动快捷键中止，但普通字符键不中止
    maxScroll = 100;
    ctrl.start(host, { top: 500 });
    expect(ctrl.isActive()).toBe(true);
    maxScroll = 500;
    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    expect(ctrl.isActive()).toBe(true);
    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown' }));
    expect(ctrl.isActive()).toBe(false);

    stopAbort();
    ctrl.dispose();
  });

  it('有界恢复窗口超时停止并通知 window-expired；preempt 优先抢占并递增 attemptToken', () => {
    vi.useFakeTimers();
    const settled = vi.fn();
    let maxScroll = 20;
    let top = 0;
    Object.defineProperty(host, 'scrollTop', {
      get: () => top,
      set: (v: number) => {
        top = Math.min(v, maxScroll);
      },
      configurable: true,
    });

    const ctrl = createPixelScrollRestoreController();
    const t1 = ctrl.start(host, { top: 200 }, { windowMs: 1200, onSettled: settled });
    expect(ctrl.isActive()).toBe(true);
    vi.advanceTimersByTime(1200);
    expect(ctrl.isActive()).toBe(false);
    expect(settled).toHaveBeenCalledWith('window-expired', t1);

    const t2 = ctrl.start(host, { top: 200 }, { windowMs: 1200, onSettled: settled });
    ctrl.preempt();
    expect(ctrl.isActive()).toBe(false);
    expect(ctrl.getAttemptToken()).toBeGreaterThan(t2);
    expect(settled).toHaveBeenCalledWith('preempted', t2);
  });

  it('startDeepLinkScrollCommit：StrictMode 卸载取消旧 rAF 不误提交；smooth 等 scrollend + <=2px 校对才提交', () => {
    let top = 0;
    Object.defineProperty(host, 'scrollHeight', { get: () => 2000, configurable: true });
    Object.defineProperty(host, 'clientHeight', { get: () => 400, configurable: true });
    Object.defineProperty(host, 'scrollTop', {
      get: () => top,
      set: (v: number) => { top = v; },
      configurable: true,
    });

    const rafQueue: Array<() => void> = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(() => cb(performance.now()));
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    // 1. StrictMode 首轮立即卸载：旧 rAF 就算被冲刷也不提交
    const commit1 = vi.fn();
    const cancel1 = startDeepLinkScrollCommit({
      el: host,
      targetTop: 300,
      behavior: 'auto',
      onCommit: commit1,
    });
    cancel1();
    rafQueue.forEach((fn) => fn());
    expect(commit1).not.toHaveBeenCalled();

    // 2. smooth + 支持 scrollend：中途只滚到半路收到 scrollend 不算到达（不提交）
    Object.defineProperty(host, 'onscrollend', { value: null, configurable: true });
    host.scrollTo = vi.fn();
    top = 0;
    const commit2 = vi.fn();
    const abort2 = vi.fn();
    const cancel2 = startDeepLinkScrollCommit({
      el: host,
      targetTop: 500,
      behavior: 'smooth',
      onCommit: commit2,
      onAbort: abort2,
    });
    top = 200; // 半路停下
    host.dispatchEvent(new Event('scrollend'));
    expect(commit2).not.toHaveBeenCalled();
    expect(abort2).toHaveBeenCalledTimes(1);
    cancel2();

    // 3. smooth 到位（误差 1px <= 2px）且未卸载 → 权威提交
    top = 0;
    const commit3 = vi.fn();
    const cancel3 = startDeepLinkScrollCommit({
      el: host,
      targetTop: 500,
      behavior: 'smooth',
      onCommit: commit3,
    });
    top = 501;
    host.dispatchEvent(new Event('scrollend'));
    expect(commit3).toHaveBeenCalledTimes(1);
    cancel3();
  });
});
