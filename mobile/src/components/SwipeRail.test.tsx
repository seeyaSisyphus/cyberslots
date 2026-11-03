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
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SwipeRail } from './SwipeRail';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('SwipeRail 移动端行条横滑隐藏手势容器', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({ toast: null });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    host.remove();
  });

  const renderSwipeRail = (props: Partial<Parameters<typeof SwipeRail>[0]> = {}) => {
    const root = createRoot(host);
    roots.push(root);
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
    // 移动端左滑露出的隐藏胶囊同样是 EyeOff（共享原语），不是 X。
    expect(hideBtn?.querySelector('[data-rail-hide-icon]')).not.toBeNull();
    expect(hideBtn?.querySelector('.lucide-x')).toBeNull();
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

  it('调用方 style 的外观不被分隔线抹掉：separator 只追加 border-top', () => {
    renderSwipeRail({
      style: { background: 'color-mix(in srgb, var(--accent) 10%, var(--bg-panel))', border: '1px solid rgba(0,0,0,0.1)' },
      separator: true,
    });
    const rail = host.querySelector('.rail-row-in') as HTMLElement;
    expect(rail).not.toBeNull();
    // 调用方的四边描边必须活着（历史上写成 `borderTop: undefined` 会被 React 当作
    // 清空该长属性，把整体 border 一并抹掉 —— 首页赛马金卡就是这样丢描边的）。
    expect(rail.style.borderLeft).toContain('rgba(0, 0, 0, 0.1)');
    expect(rail.style.borderRight).toContain('rgba(0, 0, 0, 0.1)');
    expect(rail.style.borderBottom).toContain('rgba(0, 0, 0, 0.1)');
    // separator 只**追加**上边线，不覆盖调用方外观
    expect(rail.style.borderTop).toContain('1px solid');
    expect(rail.style.background).toContain('color-mix');
  });

  it('未传 style 时保持原 rails 行条外观（背景走类名，不注入内联背景）', () => {
    renderSwipeRail();
    const rail = host.querySelector('.rail-row-in') as HTMLElement;
    expect(rail.className).toContain('bg-bg-panel');
    expect(rail.style.background).toBe('');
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

  it('disabled：手势不吸附、不触发隐藏，隐藏胶囊也不可点（实时态势不可关）', async () => {
    // 「能红」点：把 disabled 只用于样式而漏在 onTouchStart/onTouchMove 的守卫里 →
    // 长滑仍会触发 onDismiss，第一条断言红。
    const onDismiss = vi.fn();
    renderSwipeRail({ onDismiss, disabled: true });
    const rail = host.querySelector('.rail-row-in') as HTMLElement;
    expect(rail.getAttribute('data-swipe-disabled')).toBe('');
    const hideBtn = host.querySelector('button[aria-label="隐藏"]') as HTMLButtonElement;
    expect(hideBtn.disabled).toBe(true);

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
          touches: [{ clientX: 60, clientY: 100 } as unknown as Touch], // dx = -140px
        }),
      );
      track.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    });

    expect(track.style.transform, '禁用时不得产生位移').toBe('translateX(0px)');
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('onDismiss 返回 false（未真正落库）时不弹「已隐藏」Toast', async () => {
    // 「能红」点：executeDismiss 若无视 onDismiss 返回值 → 本条 toast 断言红。
    renderSwipeRail({ onDismiss: () => false });
    const hideBtn = host.querySelector('button[aria-label="隐藏"]') as HTMLButtonElement;
    await act(async () => {
      hideBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(useRemoteStore.getState().toast).toBeNull();
  });
});
