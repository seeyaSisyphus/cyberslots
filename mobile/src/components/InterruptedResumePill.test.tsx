/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { InterruptedResumePill, useInterruptedResumeView } from './InterruptedResumePill';
import { __resetInterruptedTasksStateForTest } from '../store/interruptedTasks';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionSummary } from '../rpc/protocol';

const callSpy = vi.spyOn(client, 'call');

function Probe({ sid, interrupted, busy }: { sid: string; interrupted?: { at: number }; busy: boolean }): JSX.Element {
  const view = useInterruptedResumeView(sid, interrupted, busy);
  return <span data-testid="probe">{view ? String(view.at) : 'none'}</span>;
}

describe('InterruptedResumePill 会话详情恢复行条', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    __resetInterruptedTasksStateForTest();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      sessions: [{ id: 's-1', interrupted: { at: 555 }, status: 'idle' } as SessionSummary],
      toast: null,
      refreshSessions: vi.fn().mockResolvedValue(undefined),
    });
    callSpy.mockReset();
    callSpy.mockResolvedValue({ accepted: true, messageId: 'm-1' });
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

  it('useInterruptedResumeView 在忙碌态收起、空闲+未消隐时放行', () => {
    act(() => root.render(<Probe sid="s-1" interrupted={{ at: 555 }} busy={true} />));
    expect(host.textContent).toBe('none');

    act(() => root.render(<Probe sid="s-1" interrupted={{ at: 555 }} busy={false} />));
    expect(host.textContent).toBe('555');
  });

  it('整行点击调 session.resumeInterrupted；同级 × 与左滑同走可撤销暂退，不永久删除', async () => {
    act(() => root.render(<InterruptedResumePill sessionId="s-1" interruptedAt={555} />));
    expect(host.textContent).toContain('此会话曾因重启中断');
    expect(host.textContent).toContain('继续处理');

    const resumeBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('继续处理'));
    await act(async () => {
      resumeBtn?.click();
      await Promise.resolve();
    });
    expect(callSpy).toHaveBeenCalledWith('session.resumeInterrupted', expect.objectContaining({ sessionId: 's-1' }));

    const dismissBtn = host.querySelector('button[aria-label="关闭提醒"]') as HTMLButtonElement | null;
    await act(async () => {
      dismissBtn?.click();
      vi.advanceTimersByTime(250);
      await Promise.resolve();
    });
    expect(callSpy).not.toHaveBeenCalledWith('session.markRead', { sessionId: 's-1' });
    expect(host.textContent).not.toContain('继续处理');
    expect(useRemoteStore.getState().toast?.actionLabel).toBeDefined();
  });

  it('左滑暂退写入本地签名后隐藏，撤销立刻恢复', async () => {
    act(() => root.render(<InterruptedResumePill sessionId="s-1" interruptedAt={555} />));
    const track = host.querySelector('.swipe-track') as HTMLElement;
    act(() => {
      track.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: 240, clientY: 10 }] as never }));
      track.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: 60, clientY: 10 }] as never }));
      track.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [{ clientX: 60, clientY: 10 }] as never }));
    });
    await act(async () => {
      vi.advanceTimersByTime(250);
      await Promise.resolve();
    });
    expect(host.textContent).not.toContain('继续处理');

    const toast = useRemoteStore.getState().toast;
    expect(toast?.actionLabel).toBeDefined();
    act(() => toast?.onAction?.());
    expect(host.textContent).toContain('继续处理');
  });
});
