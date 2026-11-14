/**
 * @vitest-environment jsdom
 *
 * StreamPane 向上分页 + 前插防跳锚点回归：
 * - hasOlder=true 时顶部显示「加载更早消息」入口，列表挂载 data-item-key 与 overflow-anchor: none；
 * - 上滑接近顶部触发 onLoadOlder，并在 commit 前调用 prependHandleRef.capture 完成锚点差值补偿（不回弹回底）；
 * - 列表不满一屏时，点击按钮与顶部上划手势（wheel / touchmove）都能触发加载；
 * - 初次贴底刚好落入触发阈值边界时，不误触发上滑分页；
 * - 加载失败后滚动通道进入退避冷却，手动点击可立即重试。
 */
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StreamPane, type StreamPanePrependHandle } from './StreamPane';
import { buildRenderItems, type StreamRenderContext } from './StreamItems';
import type { RemoteMessage } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

const makeMsg = (i: number): RemoteMessage => ({
  kind: 'text',
  id: `msg-${i}`,
  turnId: i,
  text: `item ${i}`,
  streaming: false,
  createdAt: i * 100,
});

const noopCtx: StreamRenderContext = {};

function setupScrollerMetrics(
  el: HTMLDivElement,
  metrics: { scrollHeight: number; clientHeight: number; scrollTop?: number },
): { setScrollHeight: (h: number) => void } {
  let scrollHeight = metrics.scrollHeight;
  let scrollTop = metrics.scrollTop ?? metrics.scrollHeight;
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => metrics.clientHeight });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = Math.max(0, v);
    },
  });
  return {
    setScrollHeight: (h: number) => {
      scrollHeight = h;
    },
  };
}

describe('StreamPane · 向上分页与前插锚点补偿', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = null;
    host.remove();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('hasOlder=true 时挂载顶部入口、data-item-key 与 overflow-anchor: none', async () => {
    const items = buildRenderItems([makeMsg(10), makeMsg(11)], { taskRunSettled: true, turnActive: false });
    const onLoadOlder = vi.fn();

    await act(async () => {
      root!.render(
        <StreamPane items={items} ctx={noopCtx} scrollKey="k1" hasOlder onLoadOlder={onLoadOlder} />,
      );
    });

    const scroller = host.querySelector<HTMLDivElement>('[data-stream-pane]')!;
    expect(scroller.style.overflowAnchor).toBe('none');
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="stream-pane-load-older"]');
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toContain('加载更早消息');
    expect(host.querySelectorAll('[data-item-key]').length).toBe(items.length);
  });

  it('上滑接近顶部触发 onLoadOlder，前插通过锚点补偿保留视口位置', async () => {
    const tail = [makeMsg(10), makeMsg(11), makeMsg(12)];
    const older = [makeMsg(7), makeMsg(8), makeMsg(9)];
    const prependRef = createRef<StreamPanePrependHandle | null>();
    const onLoadOlder = vi.fn().mockResolvedValue(true);

    await act(async () => {
      root!.render(
        <StreamPane
          items={buildRenderItems(tail, { taskRunSettled: true, turnActive: false })}
          ctx={noopCtx}
          scrollKey="k2"
          hasOlder
          onLoadOlder={onLoadOlder}
          prependHandleRef={prependRef}
        />,
      );
    });

    const scroller = host.querySelector<HTMLDivElement>('[data-stream-pane]')!;
    const { setScrollHeight } = setupScrollerMetrics(scroller, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });

    // 给尾段某条挂稳态 rect：前插 3 条后它在文档里的位置整体下移 +320px。
    let anchorShift = 0;
    const bindItemRect = (msgId: string, baseTop: number): void => {
      const node = scroller.querySelector<HTMLElement>(`[data-item-key="${msgId}"]`);
      if (!node) return;
      node.getBoundingClientRect = () => ({ top: baseTop + anchorShift, bottom: baseTop + anchorShift + 40, left: 0, right: 300, width: 300, height: 40, x: 0, y: baseTop + anchorShift, toJSON: () => ({}) });
    };
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 300, width: 300, height: 400, x: 0, y: 0, toJSON: () => ({}) });
    bindItemRect('msg-10', 80);
    bindItemRect('msg-11', 140);
    bindItemRect('msg-12', 200);

    // 模拟用户从 600 滚到靠近顶部 24px（先过 500 建立 prevTop，再往上滚到 24）。
    await act(async () => {
      scroller.scrollTop = 500;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(onLoadOlder).not.toHaveBeenCalled();

    await act(async () => {
      scroller.scrollTop = 24;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(onLoadOlder).toHaveBeenCalledWith({ trigger: 'scroll' });

    // 前插前最后一步抓 DOM 锚点，然后插入更早消息并让下游节点 rect 下移 320px。
    prependRef.current!.capture({ viewport: false, preservePin: false });
    anchorShift = 320;
    setScrollHeight(1320);

    await act(async () => {
      root!.render(
        <StreamPane
          items={buildRenderItems([...older, ...tail], { taskRunSettled: true, turnActive: false })}
          ctx={noopCtx}
          scrollKey="k2"
          hasOlder={false}
          onLoadOlder={onLoadOlder}
          prependHandleRef={prependRef}
        />,
      );
      bindItemRect('msg-10', 80);
      bindItemRect('msg-11', 140);
      bindItemRect('msg-12', 200);
    });

    // scrollTop 应向上精确补偿 +320（从 24 到 344），绝不能跳回底部 1320！
    expect(scroller.scrollTop).toBe(344);
    expect(host.querySelector('[data-testid="stream-pane-load-older"]')).toBeNull();
  });

  it('列表不满一屏时：点击按钮与顶部继续上划手势（wheel / touchmove）都能触发加载', async () => {
    const items = buildRenderItems([makeMsg(50)], { taskRunSettled: true, turnActive: false });
    const onLoadOlder = vi.fn().mockResolvedValue(true);

    await act(async () => {
      root!.render(
        <StreamPane items={items} ctx={noopCtx} scrollKey="k3" hasOlder onLoadOlder={onLoadOlder} />,
      );
    });

    const scroller = host.querySelector<HTMLDivElement>('[data-stream-pane]')!;
    setupScrollerMetrics(scroller, { scrollHeight: 120, clientHeight: 600, scrollTop: 0 });

    // 1) 手动点击顶部按钮
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="stream-pane-load-older"]')!.click();
    });
    expect(onLoadOlder).toHaveBeenCalledWith({ manual: true });

    // 等待 Promise microtask 解锁
    await act(async () => Promise.resolve());

    // 2) 在 scrollTop=0 处滚轮向上（deltaY < 0）触发加载
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
    expect(onLoadOlder).toHaveBeenLastCalledWith({ trigger: 'scroll' });

    await act(async () => Promise.resolve());

    // 3) 在 scrollTop=0 处触屏向下拖动（手指下滑 = 内容上翻，dy > 8）触发加载
    const touchEvent = (type: string, y: number): Event => {
      const ev = new Event(type, { bubbles: true });
      Object.defineProperty(ev, 'touches', { value: [{ clientX: 50, clientY: y }] });
      return ev;
    };
    await act(async () => {
      scroller.dispatchEvent(touchEvent('touchstart', 100));
      scroller.dispatchEvent(touchEvent('touchmove', 120));
      scroller.dispatchEvent(new Event('touchend', { bubbles: true }));
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(3);
  });

  it('初次贴底刚好处于顶部阈值内（刚超一屏）不误触发上滑加载', async () => {
    const items = buildRenderItems([makeMsg(1), makeMsg(2)], { taskRunSettled: true, turnActive: false });
    const onLoadOlder = vi.fn().mockResolvedValue(true);

    await act(async () => {
      root!.render(
        <StreamPane items={items} ctx={noopCtx} scrollKey="k4" hasOlder onLoadOlder={onLoadOlder} />,
      );
    });

    const scroller = host.querySelector<HTMLDivElement>('[data-stream-pane]')!;
    setupScrollerMetrics(scroller, { scrollHeight: 620, clientHeight: 600, scrollTop: 20 });

    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(onLoadOlder).not.toHaveBeenCalled();
  });

  it('加载失败后滚动进入退避冷却，手动点击立即绕过冷却重试', async () => {
    const items = buildRenderItems([makeMsg(10), makeMsg(11)], { taskRunSettled: true, turnActive: false });
    const onLoadOlder = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await act(async () => {
      root!.render(
        <StreamPane items={items} ctx={noopCtx} scrollKey="k5" hasOlder onLoadOlder={onLoadOlder} />,
      );
    });

    const scroller = host.querySelector<HTMLDivElement>('[data-stream-pane]')!;
    setupScrollerMetrics(scroller, { scrollHeight: 1000, clientHeight: 400, scrollTop: 500 });

    await act(async () => {
      scroller.scrollTop = 500;
      scroller.dispatchEvent(new Event('scroll'));
      scroller.scrollTop = 20;
      scroller.dispatchEvent(new Event('scroll'));
    });
    await act(async () => Promise.resolve());
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    // 冷却期内再次向上抖动不重打
    await act(async () => {
      scroller.scrollTop = 10;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    // 手动点击立即清冷却重试
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="stream-pane-load-older"]')!.click();
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
    expect(onLoadOlder).toHaveBeenLastCalledWith({ manual: true });
  });
});
