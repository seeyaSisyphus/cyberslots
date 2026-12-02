/**
 * @vitest-environment jsdom
 *
 * SessionPage LiveScreenPill 集成回归：
 *  1) 收到 computer session.toolActivity (acting: true) → 输入框上方立即渲染「正在操作电脑」与摘要；
 *  2) 动作结束（acting: false）后进入 30s 驻留态「操作了电脑」，期间若触发 screencast.activity 空快照对账不得提前抹掉行条；
 *  3) 极短脉冲（同帧内 acting: true → false 在 React 渲染前完成）仍能靠本地到达时间戳触发 30s 驻留；
 *  4) 若断线漏推导致悬挂 acting: true 被 screencast.activity 清理，showLivePill 同步收敛为 false，绝不留空壳或给下方行条多出假分隔线。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { client, useRemoteStore } from '../store/remoteStore';
import { clearToolActivityLocalAt } from '../store/taskProgressOverlay';
import { useI18nStore } from '../i18n';
import { LIVE_PILL_LINGER_MS } from './session/sessionScrollHelpers';
import { __resetInterruptedTasksStateForTest } from '../store/interruptedTasks';

const SID = 's-live-pill';
const NOW = 1_700_000_000_000;

describe('SessionPage · LiveScreenPill 观测行条与对账保活', () => {
  let host: HTMLDivElement;
  let root: Root;
  let activityCalls = 0;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    localStorage.clear();
    clearToolActivityLocalAt();
    __resetInterruptedTasksStateForTest();
    useI18nStore.getState().setLocale('zh');
    activityCalls = 0;

    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [
        {
          id: SID,
          title: '电脑操作测试',
          engine: 'pi',
          status: 'running',
          cwd: '/repo',
          updatedAt: NOW,
          createdAt: NOW - 10_000,
        } as never,
      ],
      digests: {},
      approvals: [],
      settings: {
        screencast: { browserEnabled: true, computerEnabled: true },
      } as never,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      dispatching: {},
      runtimeBySession: {},
      toolActivity: {},
      refreshSessions: vi.fn().mockResolvedValue(undefined),
    });

    vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'screencast.activity') {
        activityCalls += 1;
        return Promise.resolve({ sessionId: SID, activities: [] });
      }
      if (method === 'session.getMeta') {
        return Promise.resolve({
          id: SID,
          title: '电脑操作测试',
          engine: 'pi',
          status: 'running',
          cwd: '/repo',
          createdAt: NOW - 10_000,
          updatedAt: NOW,
        });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'claude-sonnet', available: ['claude-sonnet'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          capabilities: { tower: true, goal: true, steer: true, fork: true, compact: true },
        });
      }
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return Promise.resolve({ total: 0, items: [], messages: [] });
      }
      if (method === 'session.getQueued') {
        return Promise.resolve({ sessionId: SID, items: [] });
      }
      return Promise.resolve({ accepted: true });
    });

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    clearToolActivityLocalAt();
    __resetInterruptedTasksStateForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('acting:true 浮现 → acting:false 驻留 30s → 重连 screencast.activity 对账不提前抹掉行条', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(host.textContent).not.toContain('正在操作电脑');
    expect(host.textContent).not.toContain('操作了电脑');

    // 1. 收到 computer acting: true
    act(() => {
      useRemoteStore.getState().handleEvent('session.toolActivity', {
        sessionId: SID,
        kind: 'computer',
        acting: true,
        running: 1,
        summary: '点击 (100, 200)',
        at: NOW,
      });
    });
    expect(host.textContent).toContain('正在操作电脑');
    expect(host.textContent).toContain('点击 (100, 200)');
    expect(host.textContent).toContain('观看');

    // 2. 动作结束 acting: false → 转「操作了电脑」驻留态
    act(() => {
      useRemoteStore.getState().handleEvent('session.toolActivity', {
        sessionId: SID,
        kind: 'computer',
        acting: false,
        running: 0,
        at: NOW + 50,
      });
    });
    expect(host.textContent).toContain('操作了电脑');
    expect(host.textContent).toContain('点击 (100, 200)');

    // 3. 5s 后触发断线重连（connState reconnecting → ready）触发 screencast.activity 返回空列表
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      useRemoteStore.setState({ connState: 'reconnecting' });
    });
    await act(async () => {
      useRemoteStore.setState({ connState: 'ready' });
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(activityCalls).toBeGreaterThanOrEqual(2);
    // 驻留期间不得被 screencast.activity 空快照抹掉
    expect(host.textContent).toContain('操作了电脑');
    expect(host.textContent).toContain('点击 (100, 200)');

    // 4. 30s 驻留完整走完后自动卸载
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_PILL_LINGER_MS);
    });
    expect(host.textContent).not.toContain('操作了电脑');
  });

  it('同帧极短脉冲（acting: true → false 在单次渲染前完成）仍展示 30s 驻留行条', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
      await vi.advanceTimersByTimeAsync(20);
    });

    act(() => {
      const handle = useRemoteStore.getState().handleEvent;
      handle('session.toolActivity', {
        sessionId: SID,
        kind: 'computer',
        acting: true,
        running: 1,
        summary: '截取主屏',
        at: NOW,
      });
      handle('session.toolActivity', {
        sessionId: SID,
        kind: 'computer',
        acting: false,
        running: 0,
        at: NOW + 5,
      });
    });

    expect(host.textContent).toContain('操作了电脑');
    expect(host.textContent).toContain('截取主屏');
  });

  it('悬挂 acting: true 被 screencast.activity 清空后，live 槽同步失活，不给下方行条留假分隔线', async () => {
    useRemoteStore.setState((s) => ({
      sessions: s.sessions.map((x) =>
        x.id === SID ? { ...x, status: 'idle', interrupted: { at: NOW - 1000 } } : x,
      ),
      toolActivity: {
        [SID]: {
          computer: { sessionId: SID, kind: 'computer', acting: true, running: 1, summary: '卡住动作', at: NOW - 500 },
        },
      },
    }));

    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
      await vi.advanceTimersByTimeAsync(20);
    });

    // screencast.activity 清理悬挂 acting: true 后，live 槽退出，interrupted 成首行且无顶线
    expect(host.textContent).not.toContain('卡住动作');
    expect(host.textContent).toContain('此会话曾因重启中断');
    const interruptedBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('此会话曾因重启中断'),
    );
    const interruptedShell = interruptedBtn?.parentElement;
    expect(interruptedShell?.style.borderTop).toBe('');
  });
});
