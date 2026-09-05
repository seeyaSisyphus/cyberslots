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
    expect(document.querySelector('img')).toBeTruthy();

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
    const dialog = document.querySelector('[role="dialog"]');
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

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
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

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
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

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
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

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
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

  it('双击图片可放大至 2.5x，再次双击还原至 1x', async () => {
    const onClose = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Lightbox src="blob:http://localhost/test.png" onClose={onClose} />);
    });

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const img = document.querySelector('img') as HTMLImageElement;
    expect(dialog).toBeTruthy();
    expect(img).toBeTruthy();

    // 模拟第一次双击（两次 tap 时间差 < 280ms）
    await act(async () => {
      const t1 = new Event('touchstart', { bubbles: true });
      Object.assign(t1, { touches: [{ clientX: 200, clientY: 300 }] });
      dialog.dispatchEvent(t1);

      const e1 = new Event('touchend', { bubbles: true });
      Object.assign(e1, { touches: [] });
      dialog.dispatchEvent(e1);

      const t2 = new Event('touchstart', { bubbles: true });
      Object.assign(t2, { touches: [{ clientX: 202, clientY: 302 }] });
      dialog.dispatchEvent(t2);

      const e2 = new Event('touchend', { bubbles: true });
      Object.assign(e2, { touches: [] });
      dialog.dispatchEvent(e2);
    });

    // 此时图片放大至 scale(2.500)
    expect(img.style.transform).toContain('scale(2.500)');
    expect(onClose).not.toHaveBeenCalled();

    // 再次双击 -> 还原至 scale(1.000)
    await act(async () => {
      const t3 = new Event('touchstart', { bubbles: true });
      Object.assign(t3, { touches: [{ clientX: 200, clientY: 300 }] });
      dialog.dispatchEvent(t3);

      const e3 = new Event('touchend', { bubbles: true });
      Object.assign(e3, { touches: [] });
      dialog.dispatchEvent(e3);

      const t4 = new Event('touchstart', { bubbles: true });
      Object.assign(t4, { touches: [{ clientX: 202, clientY: 302 }] });
      dialog.dispatchEvent(t4);

      const e4 = new Event('touchend', { bubbles: true });
      Object.assign(e4, { touches: [] });
      dialog.dispatchEvent(e4);
    });

    expect(img.style.transform).toContain('scale(1.000)');
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    host.remove();
  });

  it('放大状态下单指滑动执行平移（Pan）且不触发下拉关闭', async () => {
    const onClose = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Lightbox src="blob:http://localhost/test.png" onClose={onClose} />);
    });

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const img = document.querySelector('img') as HTMLImageElement;

    // 先双击放大
    await act(async () => {
      const t1 = new Event('touchstart', { bubbles: true });
      Object.assign(t1, { touches: [{ clientX: 200, clientY: 300 }] });
      dialog.dispatchEvent(t1);
      const e1 = new Event('touchend', { bubbles: true });
      Object.assign(e1, { touches: [] });
      dialog.dispatchEvent(e1);

      const t2 = new Event('touchstart', { bubbles: true });
      Object.assign(t2, { touches: [{ clientX: 201, clientY: 301 }] });
      dialog.dispatchEvent(t2);
      const e2 = new Event('touchend', { bubbles: true });
      Object.assign(e2, { touches: [] });
      dialog.dispatchEvent(e2);
    });

    expect(img.style.transform).toContain('scale(2.500)');

    // 单指向下滑动 100px（原本在 1x 态会触发下拉关闭，在放大态执行平移）
    await act(async () => {
      const touchStart = new Event('touchstart', { bubbles: true });
      Object.assign(touchStart, { touches: [{ clientX: 100, clientY: 100 }] });
      dialog.dispatchEvent(touchStart);

      const touchMove = new Event('touchmove', { bubbles: true });
      Object.assign(touchMove, { touches: [{ clientX: 100, clientY: 200 }] });
      dialog.dispatchEvent(touchMove);

      const touchEnd = new Event('touchend', { bubbles: true });
      Object.assign(touchEnd, { touches: [] });
      dialog.dispatchEvent(touchEnd);
    });

    // 放大态单指滑动只做平移，不触发 onClose
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    host.remove();
  });

  it('双指 Pinch 手势可实时缩放图片', async () => {
    const onClose = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Lightbox src="blob:http://localhost/test.png" onClose={onClose} />);
    });

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const img = document.querySelector('img') as HTMLImageElement;

    // 双指 touchstart (间距 100px) -> touchmove (间距扩大到 200px, 放大 2x)
    await act(async () => {
      const touchStart = new Event('touchstart', { bubbles: true });
      Object.assign(touchStart, {
        touches: [
          { clientX: 100, clientY: 200 },
          { clientX: 200, clientY: 200 },
        ],
      });
      dialog.dispatchEvent(touchStart);

      const touchMove = new Event('touchmove', { bubbles: true });
      Object.assign(touchMove, {
        touches: [
          { clientX: 50, clientY: 200 },
          { clientX: 250, clientY: 200 },
        ],
      });
      dialog.dispatchEvent(touchMove);
    });

    expect(img.style.transform).toContain('scale(2.000)');

    await act(async () => {
      const touchEnd = new Event('touchend', { bubbles: true });
      Object.assign(touchEnd, { touches: [] });
      dialog.dispatchEvent(touchEnd);
    });

    expect(onClose).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    host.remove();
  });
});
