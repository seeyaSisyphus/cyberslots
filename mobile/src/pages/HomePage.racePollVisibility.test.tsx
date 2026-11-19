/**
 * @vitest-environment jsdom
 *
 * 赛马轮询的**可见性闸**回归（2026-10-08）。
 *
 * 背景：新构建活跃段的 RPC 分布里，`race.list` 排第 4（219 次 / 5.5h），由三处
 * **无条件**轮询驱动（HomePage 5s / RacePage 2.5s / RaceStatusPill 5s）。页面不可见时
 * 这些轮询没有任何消费者 —— 用户看不到结果，却照样占桌面限流器的配额（回填仅 3/s）
 * 与链路带宽；而真机的限流突发正是这么攒出来的。
 *
 * 本文件钉住 HomePage 这一处（量级最大）的语义：**隐藏期不拉、回到前台继续**。
 * 另外四处（RacePage / RaceStatusPill / SessionPage 的两条韧性补拉环）是同一行模式，
 * 未各自建锚点。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import HomePage from './HomePage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
}

let host: HTMLDivElement;

/** race.list 的累计调用次数（跨 refreshAll 的尾部与轮询，两者都算「拉了赛马投影」）。 */
function raceListCalls(): number {
  const mock = client.call as unknown as { mock: { calls: unknown[][] } };
  return mock.mock.calls.filter((c) => c[0] === 'race.list').length;
}

beforeEach(() => {
  window.location.hash = '#home';
  setVisibility('visible');
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({
    sessions: [],
    archivedSessions: [],
    connState: 'ready',
    sessionsLoaded: true,
    races: [],
    raceViewModels: {},
  });
  vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
    if (method === 'engine.listAvailable' || method === 'project.list' || method === 'workspace.list') return [];
    if (method === 'race.list') return [];
    return {};
  });
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.useRealTimers();
  setVisibility('visible');
});

describe('HomePage 赛马轮询的可见性闸', () => {
  it('★ 隐藏期不轮询 race.list，回到前台后继续', async () => {
    vi.useFakeTimers();
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<HomePage />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      const atMount = raceListCalls();

      // 可见期：5s 轮询照常推进。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      const afterVisible = raceListCalls();
      expect(afterVisible, '可见期 5s 轮询应继续').toBeGreaterThan(atMount);

      // 隐藏期：一拍都不许发。
      setVisibility('hidden');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(raceListCalls(), '隐藏期不得再拉 race.list').toBe(afterVisible);

      // 回到前台：闸打开，下一拍继续（不能把轮询彻底停掉）。
      setVisibility('visible');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(raceListCalls(), '回到前台应继续轮询').toBeGreaterThan(afterVisible);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
