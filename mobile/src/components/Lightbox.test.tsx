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
});
