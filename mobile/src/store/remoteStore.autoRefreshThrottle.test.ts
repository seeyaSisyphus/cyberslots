/**
 * @vitest-environment jsdom
 *
 * 自动触发源的整轮刷新节流（2026-10-07 真机）。
 *
 * 事故背景：`client.onRefresh` 在**每次认证成功**都触发（连接每抖动一次就来一发），
 * SessionPage 的 `connState → ready` effect 再来一次 —— 一次 flap 最多打 2 轮 refreshAll
 * （约 12 个请求）。真机连接反复以 `code=1006` 异常断开时，这条足以把速率推回桌面限流器
 * 的 3/s 回填线以上，重新点燃「越限流越重试」的自激。
 *
 * 本文件钉住三条：① 窗口内多次请求只打**一轮**（一次 flap 的双触发被合并）；
 * ② 窗口内不再补尾部（同一事件不重复对账）；③ 窗口外**立即**执行（不像纯防抖一律延迟）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetAutoRefreshForTest, scheduleAutoRefreshAll, useRemoteStore } from './remoteStore';

const WINDOW_MS = 1500;

let refreshAll: ReturnType<typeof vi.fn>;

beforeEach(() => {
  refreshAll = vi.fn().mockResolvedValue(true);
  useRemoteStore.setState({ refreshAll: refreshAll as never });
  __resetAutoRefreshForTest();
  vi.useFakeTimers();
});

afterEach(() => {
  __resetAutoRefreshForTest();
  vi.useRealTimers();
});

describe('自动刷新节流', () => {
  it('★ 窗口内多次请求只打一轮（一次 flap 的 2 个触发被合并成 6 个请求而非 12 个）', () => {
    scheduleAutoRefreshAll('auth-ok');
    scheduleAutoRefreshAll('auth-ok');
    scheduleAutoRefreshAll('auth-ok');
    expect(refreshAll).toHaveBeenCalledTimes(1);
    // 不补尾部：这三个触发说的是同一件事（本连接刚 ready），重复对账只是白占配额。
    vi.advanceTimersByTime(WINDOW_MS);
    expect(refreshAll, '窗口内不该补第二轮').toHaveBeenCalledTimes(1);
  });

  it('窗口边界：恰好满窗即执行，未满窗则丢弃', () => {
    scheduleAutoRefreshAll('auth-ok');
    expect(refreshAll).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(WINDOW_MS - 100);
    scheduleAutoRefreshAll('auth-ok');
    expect(refreshAll, '差 100ms 到窗口 → 丢弃').toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    scheduleAutoRefreshAll('auth-ok');
    expect(refreshAll, '满窗 → 立即执行').toHaveBeenCalledTimes(2);
  });

  it('窗口外的请求立即执行（长时间静止后 / 首屏的刷新不被延迟）', () => {
    scheduleAutoRefreshAll('auth-ok');
    expect(refreshAll).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(WINDOW_MS + 100);
    scheduleAutoRefreshAll('auth-ok');
    expect(refreshAll).toHaveBeenCalledTimes(2);
  });
});
