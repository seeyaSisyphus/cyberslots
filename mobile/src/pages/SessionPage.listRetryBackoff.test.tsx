/**
 * @vitest-environment jsdom
 *
 * 会话列表**兜底重试必须退避**的回归锚点（2026-10-07 真机）。
 *
 * 事故：手机端单分钟 222 个 RPC、单窗 145 次被限流（桌面令牌桶只有 3/s 回填），
 * 连接被拖到 rttMax 3095ms 后以 1006 断开。链路是**自激**的 ——
 *   SessionPage 的兜底环以 `sessionsLoaded` 为闸，而 `sessionsLoaded` 只在
 *   refreshAll 成功落地时才置真；固定 2.5s 匀速重试会把刚回填的令牌立刻抽干，
 *   于是「越限流越重试、越重试越限流」。
 *
 * 本文件钉住**退避排程本身**：只数挂载突发之后的调用（挂载期那几次来自其它 effect，
 * 两版实现相同），把兜底环的贡献单独隔离出来。旧实现（固定 2.5s `setInterval`）在
 * 30s 窗口里是 12 次，退避后是 4 次 —— 这条断言就是「不得回到匀速」的守卫。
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
import { RpcError } from '../rpc/client';

const SID = 'sess-list-retry';
/** 挂载突发的判定边界：t≈0 的那几次调用与兜底环无关。 */
const MOUNT_BURST_MS = 1_000;

let host: HTMLDivElement;

function seedNotLoaded(): void {
  useRemoteStore.setState({
    connState: 'ready',
    sessionsLoaded: false,
    deviceToken: 'tok-test',
    sessions: [],
    digests: {},
    approvals: [],
    notifications: [],
    crons: [],
    races: [],
    settings: undefined,
    toast: null,
    dispatching: {},
    streamBySession: {},
    queues: {},
    runtimeBySession: {},
    messagesInvalidated: {},
  });
}

describe('SessionPage 列表兜底重试必须退避', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
    callSpy.mockReset();
  });

  afterEach(() => {
    host.remove();
    vi.useRealTimers();
  });

  it('★ 限流持续 30s：兜底重试落在退避量级（旧实现 12 次）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    seedNotLoaded();
    // 全程限流：所有 RPC 都以 4029 拒绝（模拟令牌桶见底）。列表因此永远落不了地，
    // 兜底环会一直重试 —— 正是要观察的场景。用虚拟时钟记每次 session.list 的偏移。
    const t0 = Date.now();
    const listAt: number[] = [];
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.list') listAt.push(Date.now() - t0);
      return Promise.reject(new RpcError(4029, 'rate_limited'));
    });

    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });

      const retries = listAt.filter((t) => t > MOUNT_BURST_MS);
      const desc = `兜底重试时间戳 ${retries.join(',')}（全部 ${listAt.join(',')}）`;
      // 上界：固定 2.5s 的旧实现在同一窗口是 12 次 —— 匀速重试 = 与限流互相点火。
      expect(retries.length, `${desc}｜次数`).toBeLessThanOrEqual(6);
      // 下界（反方向）：重试太少 = 认证晚到时无人补拉，用户被永久钉在加载态。
      expect(retries.length, `${desc}｜次数`).toBeGreaterThanOrEqual(3);
      // 形状：必须是**退避**而非匀速 —— 末段间隔要显著大于首段（旧实现各段恒为 2500）。
      // 用「间隔增长」而不是「精确等于 [2500,5000,10000,20000]」：后者会被任何无关的
      // 中段 stray 调用（如 scheduleListRefresh 的 600ms 防抖）打成假红。
      const gaps = retries.slice(1).map((t, i) => t - (retries[i] ?? 0));
      expect(gaps[gaps.length - 1] ?? 0, `${desc}｜间隔 ${gaps.join(',')}`).toBeGreaterThan(
        (gaps[0] ?? 0) * 2,
      );
      // 全程被拒 → 列表确实没落地（证明上面数的确实是兜底重试，而非「已经加载完了」）。
      expect(useRemoteStore.getState().sessionsLoaded).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
