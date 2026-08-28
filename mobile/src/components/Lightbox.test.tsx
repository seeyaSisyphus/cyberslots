/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { Lightbox } from './Lightbox';

describe('Lightbox 移动端图片灯箱与系统返回键拦截', () => {
  it('打开图片时 pushState 压栈，触发 popstate 事件时调用 onClose 且不重复 back', async () => {
    const pushSpy = vi.spyOn(history, 'pushState');
    const backSpy = vi.spyOn(history, 'back');
    const onClose = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    // 1. 渲染空状态
    await act(async () => {
      root.render(<Lightbox src={null} onClose={onClose} />);
    });
    expect(pushSpy).not.toHaveBeenCalled();

    // 2. 打开图片 -> 触发 pushState
    await act(async () => {
      root.render(<Lightbox src="blob:http://localhost/test.png" onClose={onClose} />);
    });
    expect(pushSpy).toHaveBeenCalledWith({ modal: 'lightbox' }, '');
    expect(host.querySelector('img')).toBeTruthy();

    // 3. 用户按系统返回键（触发 popstate）
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 4. 父组件关闭后传入 src=null，因为是 popstate 触发的，不再调 history.back()
    await act(async () => {
      root.render(<Lightbox src={null} onClose={onClose} />);
    });
    expect(backSpy).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    host.remove();
    pushSpy.mockRestore();
    backSpy.mockRestore();
  });

  it('点击遮罩主动关闭时，自动执行 history.back 弹出虚拟历史', async () => {
    const pushSpy = vi.spyOn(history, 'pushState');
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => {});
    let currentSrc: string | null = 'data:image/png;base64,test';
    const onClose = vi.fn(() => {
      currentSrc = null;
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Lightbox src={currentSrc} onClose={onClose} />);
    });
    expect(pushSpy).toHaveBeenCalled();

    // 点击背景触发 onClose
    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    await act(async () => {
      dialog?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 模拟父组件重渲染传入 src=null
    await act(async () => {
      root.render(<Lightbox src={null} onClose={onClose} />);
    });
    expect(backSpy).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    host.remove();
    pushSpy.mockRestore();
    backSpy.mockRestore();
  });

  it('手指下拉超过距离阈值（>80px）时触发 onClose 关闭预览', async () => {
    const onClose = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Lightbox src="blob:http://localhost/test.png" onClose={onClose} />);
    });

    const dialog = host.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();

    // 模拟 touchstart -> touchmove (下拉 120px) -> touchend
    await act(async () => {
      const touchStart = new Event('touchstart', { bubbles: true });
      Object.assign(touchStart, { touches: [{ clientX: 100, clientY: 100 }] });
      dialog.dispatchEvent(touchStart);

      const touchMove1 = new Event('touchmove', { bubbles: true });
      Object.assign(touchMove1, { touches: [{ clientX: 100, clientY: 120 }] });
      dialog.dispatchEvent(touchMove1);

      const touchMove2 = new Event('touchmove', { bubbles: true });
      Object.assign(touchMove2, { touches: [{ clientX: 105, clientY: 230 }] });
      dialog.dispatchEvent(touchMove2);

      const touchEnd = new Event('touchend', { bubbles: true });
      Object.assign(touchEnd, { touches: [] });
      dialog.dispatchEvent(touchEnd);
    });

    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    host.remove();
  });

  it('手指下拉距离较小（<=80px 且速度慢）时，不触发 onClose 并弹性回弹', async () => {
    const onClose = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Lightbox src="blob:http://localhost/test.png" onClose={onClose} />);
    });

    const dialog = host.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();

    await act(async () => {
      const touchStart = new Event('touchstart', { bubbles: true });
      Object.assign(touchStart, { touches: [{ clientX: 100, clientY: 100 }] });
      dialog.dispatchEvent(touchStart);

      const touchMove1 = new Event('touchmove', { bubbles: true });
      Object.assign(touchMove1, { touches: [{ clientX: 100, clientY: 110 }] });
      dialog.dispatchEvent(touchMove1);

      const touchMove2 = new Event('touchmove', { bubbles: true });
      Object.assign(touchMove2, { touches: [{ clientX: 100, clientY: 130 }] });
      dialog.dispatchEvent(touchMove2);

      const touchEnd = new Event('touchend', { bubbles: true });
      Object.assign(touchEnd, { touches: [] });
      dialog.dispatchEvent(touchEnd);
    });

    expect(onClose).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    host.remove();
  });

  it('水平滑动不触发下拉关闭', async () => {
    const onClose = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Lightbox src="blob:http://localhost/test.png" onClose={onClose} />);
    });

    const dialog = host.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();

    await act(async () => {
      const touchStart = new Event('touchstart', { bubbles: true });
      Object.assign(touchStart, { touches: [{ clientX: 100, clientY: 100 }] });
      dialog.dispatchEvent(touchStart);

      // 横滑 150px，纵向位移 5px
      const touchMove1 = new Event('touchmove', { bubbles: true });
      Object.assign(touchMove1, { touches: [{ clientX: 180, clientY: 102 }] });
      dialog.dispatchEvent(touchMove1);

      const touchMove2 = new Event('touchmove', { bubbles: true });
      Object.assign(touchMove2, { touches: [{ clientX: 250, clientY: 105 }] });
      dialog.dispatchEvent(touchMove2);

      const touchEnd = new Event('touchend', { bubbles: true });
      Object.assign(touchEnd, { touches: [] });
      dialog.dispatchEvent(touchEnd);
    });

    expect(onClose).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    host.remove();
  });

  it('快速向下滑动（dy > 30px 且速度快）时触发 onClose 关闭预览', async () => {
    const onClose = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Lightbox src="blob:http://localhost/test.png" onClose={onClose} />);
    });

    const dialog = host.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();

    await act(async () => {
      const touchStart = new Event('touchstart', { bubbles: true });
      Object.assign(touchStart, { touches: [{ clientX: 100, clientY: 100 }] });
      dialog.dispatchEvent(touchStart);

      const touchMove1 = new Event('touchmove', { bubbles: true });
      Object.assign(touchMove1, { touches: [{ clientX: 100, clientY: 120 }] });
      dialog.dispatchEvent(touchMove1);

      const touchMove2 = new Event('touchmove', { bubbles: true });
      Object.assign(touchMove2, { touches: [{ clientX: 102, clientY: 150 }] });
      dialog.dispatchEvent(touchMove2);

      const touchEnd = new Event('touchend', { bubbles: true });
      Object.assign(touchEnd, { touches: [] });
      dialog.dispatchEvent(touchEnd);
    });

    // dy = 50px (> 30px), 且短时间内触发 vy 快速滑动
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    host.remove();
  });
});
