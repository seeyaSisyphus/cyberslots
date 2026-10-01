/**
 * @vitest-environment jsdom
 *
 * 停止按钮「诚实确认」回归（2026-09-29 真机报障）：
 *
 * 用户点手机端停止后**立刻**弹「已停止」，但对话实际还在跑（截图：顶部仍「执行中」、
 * 底部占位仍「执行中…（发送即排队）」）。根因是 stopTurn() 把「RPC 请求被受理」当成
 * 了「回合已停止」—— 而主进程 session.cancel 是 fire-and-forget（只把中断转发给引擎
 * 就返回，不等 turn.ended）。引擎没停时（真机：kimi skill 回合卡死）就等于对用户撒谎。
 *
 * 本文件钉住三条：
 *  ① RPC 成功**不得**报喜；只有会话真正 busy→false 才提示「已停止」；
 *  ② 15s 内引擎不确认 → 显性告警（不是「已停止」）且按钮恢复可再点；
 *  ③ RPC 失败 → 失败提示，且同样不出现「已停止」。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

const { callSpy } = vi.hoisted(() => ({ callSpy: vi.fn() }));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), { call: callSpy }),
);

import SessionPage from './SessionPage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView, SessionSummary } from '../rpc/protocol';

const SID = 'sess-stop-confirm';

function seedRunningSession(): void {
  useRemoteStore.setState({
    sessions: [
      {
        id: SID,
        engine: 'kimi',
        title: '停止确认测试',
        status: 'running',
        updatedAt: Date.now(),
      } as unknown as SessionSummary,
    ],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    dispatching: {},
    toast: null,
    queues: {},
    runtimeBySession: {
      [SID]: {
        models: { current: 'k3-256k', available: ['k3-256k'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      } as unknown as SessionRuntimeView,
    },
  });
}

/** 会话 busy 回落（引擎确认停止）—— 走 store 更新，等价于 session.updated 推送。 */
function settleToIdle(): void {
  const cur = useRemoteStore.getState().sessions;
  useRemoteStore.setState({
    sessions: cur.map((s) => (s.id === SID ? ({ ...s, status: 'idle' } as SessionSummary) : s)),
  });
}

const toastText = (): string => String(useRemoteStore.getState().toast?.message ?? '');

const stopButton = (): HTMLButtonElement | null =>
  Array.from(document.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === '停止') as
    | HTMLButtonElement
    | null;

describe('SessionPage 停止按钮：只在引擎确认后才报「已停止」', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    callSpy.mockReset();
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') return Promise.resolve({ items: [], total: 0 });
      if (method === 'session.cancel') return Promise.resolve({});
      return Promise.resolve({});
    });
  });

  afterEach(() => {
    host.remove();
    vi.useRealTimers();
  });

  it('★ 核心回归：RPC 成功不报喜；busy 回落后才提示「已停止」', async () => {
    seedRunningSession();
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });

      const btn = stopButton();
      expect(btn).toBeTruthy();
      await act(async () => {
        btn!.click();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });

      // RPC 已发出并被受理……
      expect(callSpy.mock.calls.filter(([m]) => m === 'session.cancel')).toHaveLength(1);
      // ……但绝不能报喜：回合还没收尾（这正是真机 bug 的形态）。
      expect(toastText()).not.toContain('已停止');

      // 引擎确认停止（busy 回落）→ 此刻才提示。
      await act(async () => {
        settleToIdle();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(toastText()).toContain('已停止');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('★ 超时兜底：15s 未确认 → 告警（非「已停止」）且按钮恢复可再点', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    seedRunningSession();
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });

      const btn = stopButton();
      expect(btn).toBeTruthy();
      await act(async () => {
        btn!.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(toastText()).not.toContain('已停止');

      // 引擎迟迟不确认：推进过 15s 兜底线。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_500);
      });
      expect(toastText()).toContain('长时间未确认停止');
      expect(toastText()).not.toContain('已停止');

      // 按钮已恢复：可再次发起停止（把中断再送一遍）。
      const again = stopButton();
      expect(again).toBeTruthy();
      expect(again!.disabled).toBe(false);
      await act(async () => {
        again!.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(callSpy.mock.calls.filter(([m]) => m === 'session.cancel')).toHaveLength(2);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('RPC 失败：提示失败，且不出现「已停止」', async () => {
    seedRunningSession();
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') return Promise.resolve({ items: [], total: 0 });
      if (method === 'session.cancel') return Promise.reject(new Error('rpc down'));
      return Promise.resolve({});
    });
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });

      const btn = stopButton();
      expect(btn).toBeTruthy();
      await act(async () => {
        btn!.click();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(toastText()).not.toContain('已停止');
      expect(toastText().length).toBeGreaterThan(0);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
