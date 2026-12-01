/**
 * deferredBodyAutoFetch — 详细过程（CLI 风格）档下工具卡「默认展开 → 自动取回按需正文」的
 * 节流闸。
 *
 * 背景：大正文（shell 输出 / edit patch·diff）按需下发（defer），标准档只在用户点开时
 * 取一次。详细过程档把卡默认展开，若每张卡挂载即 `ensure()`，长历史一屏外的几十张卡
 * 会同时打 `session.messageBody`，中继链路出现请求尖峰。
 *
 * 两道闸：
 * 1. **可视才排队**：卡根节点进入最近滚动容器可视区 ± `AUTO_FETCH_MARGIN` 才入队；
 *    还在排队时被快速滑出视野就撤队，不为划过的卡付请求。
 * 2. **全局并发上限** `AUTO_FETCH_CONCURRENCY`：模块级 FIFO，同时在途最多 N 个。
 *
 * 用户点按（onToggle 里的 `ensure()`）不经过本闸，交互请求永远即时。取回开始即锁存
 * （不论成败都不再自动重试，失败态沿用卡内「点按重试」路径）。无 IntersectionObserver
 * 的环境（jsdom / 老内核）退化为「挂载即入队」，仍受并发上限约束。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

/** 同时在途的自动取回上限。 */
export const AUTO_FETCH_CONCURRENCY = 2;
/** 预取边距：可视区上下各 400px 内即入队。 */
export const AUTO_FETCH_MARGIN = '400px 0px';

let inFlight = 0;
const waiting: Array<() => void> = [];

function pump(): void {
  while (inFlight < AUTO_FETCH_CONCURRENCY && waiting.length > 0) waiting.shift()!();
}

/** 入队一个自动取回任务；返回撤队函数（仅对尚未开始的任务生效）。 */
export function enqueueAutoFetch(task: () => Promise<unknown>): () => void {
  let state: 'queued' | 'running' | 'settled' | 'canceled' = 'queued';
  const start = (): void => {
    if (state !== 'queued') return;
    state = 'running';
    inFlight += 1;
    let p: Promise<unknown>;
    try {
      p = task();
    } catch {
      p = Promise.resolve();
    }
    void p
      .catch(() => undefined)
      .finally(() => {
        state = 'settled';
        inFlight -= 1;
        pump();
      });
  };
  waiting.push(start);
  pump();
  return () => {
    if (state !== 'queued') return;
    state = 'canceled';
    const i = waiting.indexOf(start);
    if (i >= 0) waiting.splice(i, 1);
  };
}

/** 测试用：当前在途数与排队数。 */
export function autoFetchQueueStats(): { inFlight: number; waiting: number } {
  return { inFlight, waiting: waiting.length };
}

function nearestScroller(el: HTMLElement): HTMLElement | null {
  let node = el.parentElement;
  while (node) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
    node = node.parentElement;
  }
  return null;
}

/**
 * 卡片接入：`enabled` = 「已展开 且 正文仍未到手」。返回挂到卡根节点的 callback ref。
 * `ensure` 取最新引用，不进依赖（与卡内原一次性守卫同口径）。
 */
export function useDeferredBodyAutoFetch(
  enabled: boolean,
  ensure: () => Promise<boolean>,
): (el: HTMLElement | null) => void {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const ref = useCallback((node: HTMLElement | null) => setEl(node), []);
  const ensureRef = useRef(ensure);
  ensureRef.current = ensure;
  const startedRef = useRef(false);
  useEffect(() => {
    if (!enabled || startedRef.current) return;
    let cancel: (() => void) | null = null;
    const join = (): void => {
      if (cancel || startedRef.current) return;
      cancel = enqueueAutoFetch(() => {
        startedRef.current = true;
        return ensureRef.current();
      });
    };
    const leave = (): void => {
      cancel?.();
      cancel = null;
    };
    if (typeof IntersectionObserver === 'undefined') {
      join();
      return leave;
    }
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((e) => e.isIntersecting);
        if (visible) join();
        else if (!startedRef.current) leave();
        if (startedRef.current) io.disconnect();
      },
      { root: nearestScroller(el), rootMargin: AUTO_FETCH_MARGIN },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      leave();
    };
  }, [enabled, el]);
  return ref;
}
