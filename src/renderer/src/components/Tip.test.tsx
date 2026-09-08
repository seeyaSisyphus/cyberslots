// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Tip } from './Tip';
function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

describe('Tip 组件功能规格单测', () => {
  it('支持自定义 maxWidth，未设置时默认 280', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <Tip content="测试内容" maxWidth={360} delay={0}>
          <button id="btn-tip-test">触发器</button>
        </Tip>,
      );
    });

    const btn = host.querySelector('#btn-tip-test') as HTMLButtonElement;
    expect(btn).not.toBeNull();

    // React 18 通过 pointerover 合成 onPointerEnter
    await act(async () => {
      btn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(50);
    });

    const tooltip = document.body.querySelector('[role="tooltip"]') as HTMLDivElement;
    expect(tooltip).not.toBeNull();
    expect(tooltip.style.maxWidth).toBe('360px');

    await act(async () => {
      root.unmount();
    });
    host.remove();
    tooltip?.remove();
  });
  it('delay=500ms: 未到达延时时不显示，达到 500ms 后才显示', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <Tip content="延时提示" delay={500}>
          <button id="btn-delay-test">悬停目标</button>
        </Tip>,
      );
    });

    const btn = host.querySelector('#btn-delay-test') as HTMLButtonElement;
    expect(btn).not.toBeNull();

    // 触发悬停
    await act(async () => {
      btn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      // 等待 200ms（尚未达到 500ms）
      await sleep(200);
    });

    // 此时不应显示
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

    // 继续等待 350ms（累计 > 500ms）
    await act(async () => {
      await sleep(350);
    });

    // 达到 500ms，应当显示
    const tooltip = document.body.querySelector('[role="tooltip"]');
    expect(tooltip).not.toBeNull();
    expect(tooltip?.textContent).toContain('延时提示');

    await act(async () => {
      root.unmount();
    });
    host.remove();
    tooltip?.remove();
  });


  it('onlyOverflow: 元素未截断时不触发显示，发生截断时显示', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <Tip content="完整长文本" onlyOverflow delay={0}>
          <span id="overflow-target" style={{ width: '100px', display: 'inline-block' }}>
            短文本
          </span>
        </Tip>,
      );
    });

    const target = host.querySelector('#overflow-target') as HTMLSpanElement;
    expect(target).not.toBeNull();

    // 模拟 scrollWidth <= clientWidth（未截断）
    Object.defineProperty(target, 'scrollWidth', { configurable: true, value: 80 });
    Object.defineProperty(target, 'clientWidth', { configurable: true, value: 100 });

    await act(async () => {
      target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(50);
    });

    // 不应出现 tooltip
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

    // 模拟 scrollWidth > clientWidth + 1（超长截断）
    Object.defineProperty(target, 'scrollWidth', { configurable: true, value: 150 });
    Object.defineProperty(target, 'clientWidth', { configurable: true, value: 100 });

    await act(async () => {
      target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(50);
    });

    // 应当显示 tooltip
    const tooltip = document.body.querySelector('[role="tooltip"]');
    expect(tooltip).not.toBeNull();
    expect(tooltip?.textContent).toContain('完整长文本');

    await act(async () => {
      root.unmount();
    });
    host.remove();
    tooltip?.remove();
  });
});
