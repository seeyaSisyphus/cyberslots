/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { InterruptedTasksCard } from './InterruptedTasksCard';
import type { CronRun, RemoteCronTask, SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { __resetInterruptedTasksStateForTest } from '../store/interruptedTasks';

const callSpy = vi.spyOn(client, 'call');

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's-int-1',
    title: '架构迁移中断任务',
    engine: 'claude',
    status: 'idle',
    interrupted: { at: Date.now() - 60_000 },
    cwd: '/repo',
    updatedAt: Date.now(),
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'auto',
    planMode: false,
    pinned: false,
    ...overrides,
  } as SessionSummary;
}

function makeCronRun(overrides: Partial<CronRun> = {}): CronRun {
  return {
    id: 'run-1',
    taskId: 'task-1',
    firedAt: 1000,
    interrupted: true,
    items: [
      { sessionId: 'c1', status: 'done' },
      { sessionId: 'c2', status: 'pending' },
    ],
    ...overrides,
  } as CronRun;
}

describe('InterruptedTasksCard 首页重启中断恢复卡', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    __resetInterruptedTasksStateForTest();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      sessions: [],
      digests: {},
      dispatching: {},
      crons: [{ id: 'task-1', name: '每日代码审计' } as RemoteCronTask],
      cronRuns: [],
      toast: null,
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshCronRuns: vi.fn().mockResolvedValue(undefined),
    });
    callSpy.mockReset();
    callSpy.mockResolvedValue({ accepted: true, messageId: 'm1' });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    __resetInterruptedTasksStateForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('无未归档/非忙碌中断项时不渲染；排除已归档与运行中会话', () => {
    useRemoteStore.setState({
      sessions: [
        makeSession({ id: 'archived-1', archivedAt: 100 }),
        makeSession({ id: 'running-1', status: 'running' }),
        makeSession({ id: 'normal-1', interrupted: undefined }),
      ],
    });
    act(() => root.render(<InterruptedTasksCard onOpenSession={vi.fn()} />));
    expect(host.innerHTML).toBe('');
  });

  it('单项中断会话直接展成紧凑卡：点左侧进会话、点继续调 session.resumeInterrupted、点×清提醒', async () => {
    const onOpenSession = vi.fn();
    useRemoteStore.setState({ sessions: [makeSession()] });
    act(() => root.render(<InterruptedTasksCard onOpenSession={onOpenSession} />));

    expect(host.textContent).toContain('架构迁移中断任务');
    expect(host.textContent).toContain('继续');

    const titleBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('架构迁移中断任务'),
    );
    act(() => titleBtn?.click());
    expect(onOpenSession).toHaveBeenCalledWith('s-int-1');

    const resumeBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '继续');
    await act(async () => {
      resumeBtn?.click();
      await Promise.resolve();
    });
    expect(callSpy).toHaveBeenCalledWith(
      'session.resumeInterrupted',
      expect.objectContaining({ sessionId: 's-int-1' }),
    );
    expect(useRemoteStore.getState().sessions[0]?.interrupted).toBeUndefined();
  });

  it('多项中断任务（会话 + 定时批量运行）默认折叠，点击展开后不渲染死按钮并可各自恢复', async () => {
    useRemoteStore.setState({
      sessions: [makeSession({ id: 's-1', title: '任务甲' })],
      cronRuns: [makeCronRun()],
    });
    act(() => root.render(<InterruptedTasksCard onOpenSession={vi.fn()} />));

    expect(host.textContent).toContain('2 项任务因重启中断');
    const summaryBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('2 项任务因重启中断'),
    );
    expect(summaryBtn?.getAttribute('aria-expanded')).toBe('false');

    // !onOpenCronRun 时 cron 信息容器为非 button，无死按钮
    act(() => summaryBtn?.click());
    expect(summaryBtn?.getAttribute('aria-expanded')).toBe('true');
    const cronButton = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('每日代码审计'),
    );
    expect(cronButton).toBeUndefined();
    expect(host.textContent).toContain('每日代码审计');

    const resumeAllBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('全部恢复'),
    );
    await act(async () => {
      resumeAllBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(callSpy).toHaveBeenCalledWith('session.resumeInterrupted', expect.objectContaining({ sessionId: 's-1' }));
    expect(callSpy).toHaveBeenCalledWith('cron.trigger', { id: 'task-1', onlySessionIds: ['c2'] });
  });

  it('左滑暂退写入签名后隐藏，出现新中断签名自动重现', () => {
    useRemoteStore.setState({ sessions: [makeSession({ id: 's-1', interrupted: { at: 100 } })] });
    act(() => root.render(<InterruptedTasksCard onOpenSession={vi.fn()} />));

    const track = host.querySelector('.swipe-track') as HTMLElement;
    act(() => {
      track.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: 240, clientY: 10 }] as never }));
      track.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: 60, clientY: 10 }] as never }));
      track.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [{ clientX: 60, clientY: 10 }] as never }));
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.textContent).not.toContain('架构迁移中断任务');

    act(() => {
      useRemoteStore.setState({ sessions: [makeSession({ id: 's-1', interrupted: { at: 200 } })] });
    });
    expect(host.textContent).toContain('架构迁移中断任务');
  });
});
