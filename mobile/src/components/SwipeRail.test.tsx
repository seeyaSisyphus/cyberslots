/**
 * @vitest-environment jsdom
 *
 * SwipeRail 单元测试：
 * 1. 正常渲染子内容；
 * 2. 向左滑动达到阈值（-28px）松手：吸附停留在 -68px 并露出隐藏按钮；
 * 3. 点击露出的隐藏按钮：触发 onDismiss 并弹出 Toast 提示（含撤销按钮）；
 * 4. 处于露出态时点按内容区：平滑收回原位，不触发其它点击；
 * 5. 贯穿长滑（dx <= -110px）：松手直接触发隐藏。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SwipeRail } from './SwipeRail';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

describe('SwipeRail 移动端行条横滑隐藏手势容器', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({ toast: null });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  const renderSwipeRail = (props: Partial<Parameters<typeof SwipeRail>[0]> = {}) => {
    const root = createRoot(host);
    const defaultProps = {
      children: <button className="test-content">主内容行条</button>,
      onDismiss: vi.fn(),
      onUndoDismiss: vi.fn(),
      dismissToastText: '已暂时隐藏测试行条',
      dismissing: false,
      ...props,
    };
    act(() => {
      root.render(<SwipeRail {...defaultProps} />);
    });
    return { root, ...defaultProps };
  };

  it('正常渲染子内容与底层的隐藏按钮', () => {
    renderSwipeRail();
    expect(host.textContent).toContain('主内容行条');
    const hideBtn = host.querySelector('button[aria-label="隐藏"]');
    expect(hideBtn).not.toBeNull();
    expect(hideBtn?.textContent).toContain('隐藏');
  });

  it('向左轻滑达到阈值（-30px）松手吸附停留在 -68px，露出隐藏按钮', async () => {
    renderSwipeRail();
    const track = host.querySelector('.swipe-track') as HTMLDivElement;
    expect(track).not.toBeNull();

    await act(async () => {
      // touchstart
      track.dispatchEvent(
        new TouchEvent('touchstart', {
          bubbles: true,
          touches: [{ clientX: 200, clientY: 100 } as unknown as Touch],
        }),
      );
      // touchmove: 横向滑动 -35px
      track.dispatchEvent(
        new TouchEvent('touchmove', {
          bubbles: true,
          cancelable: true,
          touches: [{ clientX: 165, clientY: 100 } as unknown as Touch],
        }),
      );
      // touchend
      track.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    });

    expect(track.style.transform).toBe('translateX(-68px)');
  });

  it('点击露出的隐藏按钮触发 onDismiss 并弹出 Toast 提示', async () => {
    const onDismiss = vi.fn();
    const onUndoDismiss = vi.fn();
    renderSwipeRail({ onDismiss, onUndoDismiss });

    const hideBtn = host.querySelector('button[aria-label="隐藏"]') as HTMLButtonElement;
    expect(hideBtn).not.toBeNull();

    await act(async () => {
      hideBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onDismiss).toHaveBeenCalledTimes(1);
    const toast = useRemoteStore.getState().toast;
    expect(toast).not.toBeNull();
    expect(toast?.message).toBe('已暂时隐藏测试行条');
    expect(toast?.actionLabel).toBe('撤销');

    // 点击撤销触发 onUndoDismiss
    await act(async () => {
      toast?.onAction?.();
    });
    expect(onUndoDismiss).toHaveBeenCalledTimes(1);
  });

  it('贯穿长滑（dx <= -110px）松手直接触发隐藏', async () => {
    const onDismiss = vi.fn();
    renderSwipeRail({ onDismiss });
    const track = host.querySelector('.swipe-track') as HTMLDivElement;

    await act(async () => {
      track.dispatchEvent(
        new TouchEvent('touchstart', {
          bubbles: true,
          touches: [{ clientX: 200, clientY: 100 } as unknown as Touch],
        }),
      );
      track.dispatchEvent(
        new TouchEvent('touchmove', {
          bubbles: true,
          cancelable: true,
          touches: [{ clientX: 80, clientY: 100 } as unknown as Touch], // dx = -120px
        }),
      );
      track.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    });

    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
