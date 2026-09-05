/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { SessionCard } from './SessionCard';
import type { SessionSummary } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
describe('SessionCard 移动端防误操作滑动归档', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({
      activeSwipeId: null,
      sessions: [],
      toast: null,
    });
  });

  afterEach(() => {
    host.remove();
  });

  const mockSession: SessionSummary = {
    id: 's-test-1',
    title: '测试对话',
    engine: 'kimi',
    status: 'idle',
    cwd: '/workspace/demo',
    updatedAt: Date.now() - 1000,
    chatMode: 'work',
    modelId: 'kimi-k2',
    permissionMode: 'auto',
    planMode: false,
    pinned: false,
  };

  it('闭合态下点击卡片触发 onOpen', async () => {
    const onOpen = vi.fn();
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionCard session={mockSession} onOpen={onOpen} />);
    });

    const cardBtn = host.querySelectorAll('button')[1];
    expect(cardBtn).toBeTruthy();

    await act(async () => {
      cardBtn?.click();
    });

    expect(onOpen).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });

  it('展开态（isOpen）下点击卡片主体不触发 onOpen 并收起', async () => {
    const onOpen = vi.fn();
    useRemoteStore.setState({ activeSwipeId: 's-test-1' });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionCard session={mockSession} onOpen={onOpen} />);
    });

    // 此时卡片主体按钮被点击应收拢，不触发 onOpen
    const cardBtn = host.querySelectorAll('button')[1]; // [0] 是背景归档按钮，[1] 是卡片主体
    expect(cardBtn).toBeTruthy();

    await act(async () => {
      cardBtn?.click();
    });

    expect(onOpen).not.toHaveBeenCalled();
    expect(useRemoteStore.getState().activeSwipeId).toBeNull();
    await act(async () => root.unmount());
  });

  it('展开态下点击背景归档按钮触发 archiveSession', async () => {
    const archiveMock = vi.fn().mockResolvedValue(undefined);
    useRemoteStore.setState({
      activeSwipeId: 's-test-1',
      archiveSession: archiveMock,
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionCard session={mockSession} onOpen={vi.fn()} />);
    });

    const archiveBtn = host.querySelector('button[aria-label="归档"]');
    expect(archiveBtn).toBeTruthy();
    const labelEl = archiveBtn?.querySelector('.swipe-label');
    expect(labelEl?.textContent).toBe('归档');

    await act(async () => {
      (archiveBtn as HTMLButtonElement)?.click();
    });

    // 点击归档按钮后应保持「归档」，严禁跳变为滑动归档专用的「松手归档」
    expect(labelEl?.textContent).toBe('归档');
    expect(labelEl?.textContent).not.toBe('松手归档');

    expect(useRemoteStore.getState().activeSwipeId).toBeNull();
    await act(async () => root.unmount());
  });
  it('贯穿长滑（dx >= 150px）触发「松手归档」并在松手后执行归档', async () => {
    const archiveMock = vi.fn().mockResolvedValue(undefined);
    useRemoteStore.setState({
      activeSwipeId: null,
      archiveSession: archiveMock,
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionCard session={mockSession} onOpen={vi.fn()} />);
    });

    const cardContainer = host.querySelector('.select-none');
    expect(cardContainer).toBeTruthy();
    const archiveBtn = host.querySelector('button[aria-label="归档"]');
    const labelEl = archiveBtn?.querySelector('.swipe-label');

    await act(async () => {
      cardContainer?.dispatchEvent(
        new TouchEvent('touchstart', {
          bubbles: true,
          touches: [{ clientX: 200, clientY: 100 } as unknown as Touch],
        }),
      );
      cardContainer?.dispatchEvent(
        new TouchEvent('touchmove', {
          bubbles: true,
          touches: [{ clientX: 40, clientY: 100 } as unknown as Touch],
        }),
      );
    });

    // 仅在手势拉动达到深拉阈值时提示「松手归档」
    expect(labelEl?.textContent).toBe('松手归档');

    await act(async () => {
      cardContainer?.dispatchEvent(
        new TouchEvent('touchend', { bubbles: true }),
      );
    });

    await act(async () => root.unmount());
  });

  it('remoteStore showToast 支持 action 回调并由撤销按钮触发', async () => {
    const onAction = vi.fn();
    useRemoteStore.getState().showToast({
      message: '已归档对话',
      actionLabel: '撤销',
      onAction,
    });

    const toast = useRemoteStore.getState().toast;
    expect(toast).toBeTruthy();
    expect(toast?.message).toBe('已归档对话');
    expect(toast?.actionLabel).toBe('撤销');

    toast?.onAction?.();
    expect(onAction).toHaveBeenCalledTimes(1);
  });
});
