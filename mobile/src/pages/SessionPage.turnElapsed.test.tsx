/**
 * @vitest-environment jsdom
 *
 * 手机端顶栏「执行中」胶囊改显执行时长（2026-10-05 用户需求：右上角已很拥挤，
 * 用时长替代「执行中」文字）。
 *
 * 数据源 = 桌面主进程投影的 `runtime.turnElapsedMs`（已流逝毫秒）。本端**绝不**
 * 裸减对方时钟（契约 44），只以收帧时刻为锚点本地外推 —— 本文件钉住：
 *  ① 有锚点：显示时长（`1m05s` 表款），不再显示「执行中」文字；
 *  ② 无锚点（旧桌面/引擎未回状态）：回落「执行中」，绝不显示可能失真的数字；
 *  ③ 本地每秒外推：锚点不动时显示值随时钟推进（不是化石数字）；
 *  ④ 新帧到达即重新对表（避免外推误差累积）；
 *  ⑤ 阶段文字优先：派发中/排队中/启动中不被时长顶掉。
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

const SID = 'sess-turn-elapsed';

function seedSession(opts: { status: SessionSummary['status']; turnElapsedMs?: number; turnClockId?: string }): void {
  useRemoteStore.setState({
    sessions: [
      {
        id: SID,
        engine: 'kimi',
        title: '计时胶囊测试',
        status: opts.status,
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
        turnElapsedMs: opts.turnElapsedMs,
        turnClockId: opts.turnClockId,
      } as unknown as SessionRuntimeView,
    },
  });
}

/** 顶栏胶囊（aria-label 恒为阶段词；视觉位可能是时长数字）。 */
const pill = (): HTMLElement | null =>
  document.querySelector('[aria-label="执行中"]') as HTMLElement | null;

describe('SessionPage 顶栏执行时长胶囊', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    callSpy.mockReset();
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') return Promise.resolve({ items: [], total: 0 });
      // session.getRuntime 返回当前 store 里的投影：页面挂载/重连时的补拉不得把
      // 用例种下的 turnElapsedMs 冲掉（真桌面同样回带该字段）。
      if (method === 'session.getRuntime') {
        return Promise.resolve(useRemoteStore.getState().runtimeBySession[SID] ?? {});
      }
      return Promise.resolve({});
    });
  });

  afterEach(() => {
    host.remove();
    vi.useRealTimers();
  });

  const render = async (root: ReturnType<typeof createRoot>): Promise<void> => {
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
  };

  it('★ 有锚点：显示时长（1m05s 表款），不显示「执行中」文字', async () => {
    seedSession({ status: 'running', turnElapsedMs: 65_000 });
    const root = createRoot(host);
    try {
      await render(root);
      const el = pill();
      expect(el).toBeTruthy();
      expect(el!.textContent).toContain('1m05s');
      expect(el!.textContent).not.toContain('执行中');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('★ 无锚点（旧桌面/引擎未回状态）：回落「执行中」文字，不显示数字', async () => {
    seedSession({ status: 'running', turnElapsedMs: undefined });
    const root = createRoot(host);
    try {
      await render(root);
      const el = pill();
      expect(el).toBeTruthy();
      expect(el!.textContent).toContain('执行中');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('★ 本地每秒外推：锚点不动时显示值随时钟推进（不是化石数字）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    seedSession({ status: 'running', turnElapsedMs: 10_000 });
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(pill()!.textContent).toContain('10s');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(pill()!.textContent).toContain('15s');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('★ 新帧到达即重新对表（外推误差不累积）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    seedSession({ status: 'running', turnElapsedMs: 10_000 });
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(pill()!.textContent).toContain('10s');
      // 服务端说「其实已跑 70s」（本端外推慢了）→ 以新帧为准。
      await act(async () => {
        useRemoteStore.setState({
          runtimeBySession: {
            [SID]: {
              models: { current: 'k3-256k', available: ['k3-256k'] },
              modes: { current: 'default', available: ['default'], planMode: false },
              turnElapsedMs: 70_000,
            } as unknown as SessionRuntimeView,
          },
        });
      });
      expect(pill()!.textContent).toContain('1m10s');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('★ 乱序补投的旧帧不倒流：同一回合只前进不后退（2026-10-06 真机「连上后时间跳变」回归）', async () => {
    seedSession({ status: 'running', turnElapsedMs: 300_000, turnClockId: 'turn-A' });
    const root = createRoot(host);
    try {
      await render(root);
      expect(pill()!.textContent).toContain('5m00s');
      // 断线窗口排队的**旧帧**在重连后补投：锚点更小、回合身份相同 → 整帧忽略。
      await act(async () => {
        useRemoteStore.setState({
          runtimeBySession: {
            [SID]: {
              models: { current: 'k3-256k', available: ['k3-256k'] },
              modes: { current: 'default', available: ['default'], planMode: false },
              turnElapsedMs: 12_000,
              turnClockId: 'turn-A',
            } as unknown as SessionRuntimeView,
          },
        });
      });
      expect(pill()!.textContent).toContain('5m00s');
      expect(pill()!.textContent).not.toContain('12s');
      // 前向帧照常对表（不是「永久冻结」）。
      await act(async () => {
        useRemoteStore.setState({
          runtimeBySession: {
            [SID]: {
              models: { current: 'k3-256k', available: ['k3-256k'] },
              modes: { current: 'default', available: ['default'], planMode: false },
              turnElapsedMs: 305_000,
              turnClockId: 'turn-A',
            } as unknown as SessionRuntimeView,
          },
        });
      });
      expect(pill()!.textContent).toContain('5m05s');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('★ 换回合允许回表：回合身份变化 → 按新起点重新起表', async () => {
    seedSession({ status: 'running', turnElapsedMs: 300_000, turnClockId: 'turn-A' });
    const root = createRoot(host);
    try {
      await render(root);
      expect(pill()!.textContent).toContain('5m00s');
      await act(async () => {
        useRemoteStore.setState({
          runtimeBySession: {
            [SID]: {
              models: { current: 'k3-256k', available: ['k3-256k'] },
              modes: { current: 'default', available: ['default'], planMode: false },
              turnElapsedMs: 2_000,
              turnClockId: 'turn-B',
            } as unknown as SessionRuntimeView,
          },
        });
      });
      expect(pill()!.textContent).toContain('2s');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('未连接（推送已断）时长降级为 ink-faint 观感：数字仍走但明示未对账', async () => {
    seedSession({ status: 'running', turnElapsedMs: 65_000, turnClockId: 'turn-A' });
    useRemoteStore.setState({ connState: 'reconnecting' });
    const root = createRoot(host);
    try {
      await render(root);
      const el = pill();
      expect(el).toBeTruthy();
      expect(el!.textContent).toContain('1m05s');
      expect(el!.querySelector('.opacity-60')).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('阶段文字优先：启动中不被时长顶掉（投递在途窗口）', async () => {
    seedSession({ status: 'starting', turnElapsedMs: 3_000 });
    const root = createRoot(host);
    try {
      await render(root);
      const el = document.querySelector('[aria-label="启动中"]') as HTMLElement | null;
      expect(el).toBeTruthy();
      expect(el!.textContent).toContain('启动中');
      expect(el!.textContent).not.toContain('3s');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
