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

  it('内容变化时按新尺寸重算位置（二段确认文案切换后不错位）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <Tip content="再点击一次停止任务并删除" delay={0}>
          <button id="btn-swap">删</button>
        </Tip>,
      );
    });
    const btn = host.querySelector('#btn-swap') as HTMLButtonElement;
    // 固定触发元素几何：cx = 110，top = 200
    Object.defineProperty(btn, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 100, top: 200, right: 120, bottom: 220, width: 20, height: 20, x: 100, y: 200, toJSON: () => ({}) }),
    });

    await act(async () => {
      btn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(50);
    });
    const tooltip = document.body.querySelector('[role="tooltip"]') as HTMLDivElement;
    expect(tooltip).not.toBeNull();

    // 宽 tip（确认文案 160×24）：left = 110−80 = 30，top = 200−24−9 = 167
    Object.defineProperty(tooltip, 'offsetWidth', { configurable: true, value: 160 });
    Object.defineProperty(tooltip, 'offsetHeight', { configurable: true, value: 24 });
    await act(async () => {
      root.render(
        <Tip content="删除" delay={0}>
          <button id="btn-swap">删</button>
        </Tip>,
      );
    });
    expect(tooltip.style.left).toBe('30px');
    expect(tooltip.style.top).toBe('167px');

    // 窄 tip（40×24）再换回长文案：left = 110−20 = 90
    Object.defineProperty(tooltip, 'offsetWidth', { configurable: true, value: 40 });
    await act(async () => {
      root.render(
        <Tip content="再点击一次停止任务并删除" delay={0}>
          <button id="btn-swap">删</button>
        </Tip>,
      );
    });
    expect(tooltip.style.left).toBe('90px');

    await act(async () => {
      root.unmount();
    });
    host.remove();
    tooltip?.remove();
  });

  it('折行内联元素按「指针所在行片段」锚定，不再用整段并集矩形', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <Tip content="文件链接说明" delay={0}>
          <a id="wrapped-link" href="#">
            03-architecture.md
          </a>
        </Tip>,
      );
    });

    const link = host.querySelector('#wrapped-link') as HTMLAnchorElement;
    expect(link).not.toBeNull();
    // 折行链接的两片：行尾 900..940（第一行）/ 下一行行首 280..420（第二行）。
    const frag0 = { left: 900, top: 640, right: 940, bottom: 660, width: 40, height: 20, x: 900, y: 640, toJSON: () => ({}) };
    const frag1 = { left: 280, top: 670, right: 420, bottom: 690, width: 140, height: 20, x: 280, y: 670, toJSON: () => ({}) };
    Object.defineProperty(link, 'getClientRects', { configurable: true, value: () => [frag0, frag1] });
    // 并集矩形：旧实现（getBoundingClientRect）会拿它居中 → left 落在整段中间 560。
    Object.defineProperty(link, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 280, top: 640, right: 940, bottom: 690, width: 660, height: 50, x: 280, y: 640, toJSON: () => ({}) }),
    });

    // 指针停在第二片（下一行行首）
    await act(async () => {
      link.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: 300, clientY: 675 }));
      await sleep(50);
    });
    const tooltip = document.body.querySelector('[role="tooltip"]') as HTMLDivElement;
    expect(tooltip).not.toBeNull();

    // 固定 tip 尺寸后走「内容变化重定位」路径重算：片宽 140、片中心 350
    Object.defineProperty(tooltip, 'offsetWidth', { configurable: true, value: 100 });
    Object.defineProperty(tooltip, 'offsetHeight', { configurable: true, value: 20 });
    await act(async () => {
      root.render(
        <Tip content="文件链接说明（重算）" delay={0}>
          <a id="wrapped-link" href="#">
            03-architecture.md
          </a>
        </Tip>,
      );
    });

    // 锚定第二片：left = 350 − 100/2 = 300；top = 670 − 20 − 9 = 641
    expect(tooltip.style.left).toBe('300px');
    expect(tooltip.style.top).toBe('641px');

    await act(async () => {
      root.unmount();
    });
    host.remove();
    tooltip?.remove();
  });

  it('指针在同一折行元素内换行移动时重锚到新的那一行', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const raf = globalThis.requestAnimationFrame ?? ((cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number);
    const originalRaf = globalThis.requestAnimationFrame;
    (globalThis as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame = raf;

    await act(async () => {
      root.render(
        <Tip content="重锚" delay={0}>
          <a id="wrapped-link-2" href="#">
            03-architecture.md
          </a>
        </Tip>,
      );
    });

    const link = host.querySelector('#wrapped-link-2') as HTMLAnchorElement;
    const frag0 = { left: 900, top: 640, right: 940, bottom: 660, width: 40, height: 20, x: 900, y: 640, toJSON: () => ({}) };
    const frag1 = { left: 280, top: 670, right: 420, bottom: 690, width: 140, height: 20, x: 280, y: 670, toJSON: () => ({}) };
    Object.defineProperty(link, 'getClientRects', { configurable: true, value: () => [frag1, frag0] });
    Object.defineProperty(link, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 280, top: 640, right: 940, bottom: 690, width: 660, height: 50, x: 280, y: 640, toJSON: () => ({}) }),
    });

    await act(async () => {
      link.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: 300, clientY: 675 }));
      await sleep(50);
    });
    const tooltip = document.body.querySelector('[role="tooltip"]') as HTMLDivElement;
    expect(tooltip).not.toBeNull();
    Object.defineProperty(tooltip, 'offsetWidth', { configurable: true, value: 100 });
    Object.defineProperty(tooltip, 'offsetHeight', { configurable: true, value: 20 });
    // 先重算到「指针所在片」（下标 0 = 280..420，中心 350 → left 300）
    await act(async () => {
      root.render(
        <Tip content="重锚 A" delay={0}>
          <a id="wrapped-link-2" href="#">
            03-architecture.md
          </a>
        </Tip>,
      );
    });
    // 触发元素重建后 ref 仍指向新的 <a>，重新挂几何桩
    const link2 = host.querySelector('#wrapped-link-2') as HTMLAnchorElement;
    Object.defineProperty(link2, 'getClientRects', { configurable: true, value: () => [frag1, frag0] });
    Object.defineProperty(link2, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 280, top: 640, right: 940, bottom: 690, width: 660, height: 50, x: 280, y: 640, toJSON: () => ({}) }),
    });
    await act(async () => {
      link2.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 910, clientY: 650 }));
      await sleep(50);
    });
    // 指针移到另一行那片（900..940，中心 920 → left 870；top = 640 − 20 − 9 = 611）
    expect(tooltip.style.left).toBe('870px');
    expect(tooltip.style.top).toBe('611px');

    await act(async () => {
      root.unmount();
    });
    host.remove();
    tooltip?.remove();
    if (originalRaf) globalThis.requestAnimationFrame = originalRaf;
  });


  it('interactive: 浮层不拦截点击的默认行为被打破（可滚动/可点选）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <Tip content="可交互内容" interactive delay={0}>
          <button id="btn-interactive">目标</button>
        </Tip>,
      );
    });

    const btn = host.querySelector('#btn-interactive') as HTMLButtonElement;
    await act(async () => {
      btn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(50);
    });
    const tooltip = document.body.querySelector('[role="tooltip"]') as HTMLDivElement;
    expect(tooltip).not.toBeNull();
    // interactive 浮层必须接管指针，否则内部滚动区收不到滚轮事件
    expect(tooltip.style.pointerEvents).toBe('auto');

    await act(async () => {
      root.unmount();
    });
    host.remove();
    tooltip?.remove();
  });

  it('默认（非 interactive）浮层仍不拦截点击，杜绝回归', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <Tip content="普通提示" delay={0}>
          <button id="btn-plain">目标</button>
        </Tip>,
      );
    });

    const btn = host.querySelector('#btn-plain') as HTMLButtonElement;
    await act(async () => {
      btn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(50);
    });
    const tooltip = document.body.querySelector('[role="tooltip"]') as HTMLDivElement;
    expect(tooltip.style.pointerEvents).toBe('none');

    await act(async () => {
      root.unmount();
    });
    host.remove();
    tooltip?.remove();
  });

  it('interactive: 指针离开触发元素移入浮层时不收起（宽限期内进浮层接管）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <Tip content="长列表浮层" interactive delay={0}>
          <button id="btn-bridge">目标</button>
        </Tip>,
      );
    });

    const btn = host.querySelector('#btn-bridge') as HTMLButtonElement;
    await act(async () => {
      btn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(50);
    });
    const tooltip = document.body.querySelector('[role="tooltip"]') as HTMLDivElement;
    expect(tooltip).not.toBeNull();

    // 指针离开触发元素（奔向浮层），随即进入浮层
    await act(async () => {
      btn.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
      tooltip.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(300); // 超过 PANEL_GRACE(180ms)
    });
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();

    // 指针真正离开浮层后才收起
    await act(async () => {
      tooltip.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
      await sleep(400);
    });
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('interactive: 浮层内滚动保持展开，不被 window scroll 监听误收', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <Tip content="可滚动列表" interactive delay={0}>
          <button id="btn-scroll">目标</button>
        </Tip>,
      );
    });

    const btn = host.querySelector('#btn-scroll') as HTMLButtonElement;
    await act(async () => {
      btn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(50);
    });
    const tooltip = document.body.querySelector('[role="tooltip"]') as HTMLDivElement;
    expect(tooltip).not.toBeNull();

    await act(async () => {
      btn.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
      tooltip.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(50);
    });
    // 在浮层内部滚动（事件 target 是浮层后代）
    const inner = document.createElement('div');
    tooltip.appendChild(inner);
    await act(async () => {
      inner.dispatchEvent(new Event('scroll', { bubbles: false }));
      await sleep(50);
    });
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('超高浮层的主轴坐标被夹进视口（长列表不被裁到视口外）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <Tip content="超高面板" side="bottom" delay={0}>
          <button id="btn-tall">目标</button>
        </Tip>,
      );
    });

    const btn = host.querySelector('#btn-tall') as HTMLButtonElement;
    // 触发元素贴近视口底部，面板远高于剩余空间
    Object.defineProperty(btn, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 100, top: 600, right: 200, bottom: 620, width: 100, height: 20, x: 100, y: 600, toJSON: () => ({}) }),
    });
    await act(async () => {
      btn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(50);
    });
    const tooltip = document.body.querySelector('[role="tooltip"]') as HTMLDivElement;
    expect(tooltip).not.toBeNull();
    // 面板比视口还高：上下两侧都放不下，翻转救不了 —— 只能靠主轴夹紧。
    const TALL = window.innerHeight + 200;
    Object.defineProperty(tooltip, 'offsetWidth', { configurable: true, value: 200 });
    Object.defineProperty(tooltip, 'offsetHeight', { configurable: true, value: TALL });

    await act(async () => {
      root.render(
        <Tip content="超高面板（重算）" side="bottom" delay={0}>
          <button id="btn-tall">目标</button>
        </Tip>,
      );
    });
    // 未夹紧时 top 会停在 629（翻转后的 bottom 位）——整块面板落在视口外，滚不到
    expect(tooltip.style.top).toBe('8px');
    expect(Number.parseFloat(tooltip.style.top) + TALL).toBeGreaterThan(window.innerHeight - 8);
    // 夹紧后浮层仍然贴合视口上缘，指针可从触发元素移入（不出现负坐标）
    expect(Number.parseFloat(tooltip.style.top)).toBeGreaterThanOrEqual(8);

    await act(async () => {
      root.unmount();
    });
    host.remove();
    tooltip?.remove();
  });

  it('滚动重定位时若指针已不在触发元素上（元素被换走）则收起，而非悬在原地', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const originalRaf = globalThis.requestAnimationFrame;
    (globalThis as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame =
      globalThis.requestAnimationFrame ?? ((cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number);

    await act(async () => {
      root.render(
        <Tip content="会被换走的提示" delay={0}>
          <button id="btn-vanish">目标</button>
        </Tip>,
      );
    });
    const btn = host.querySelector('#btn-vanish') as HTMLButtonElement;
    Object.defineProperty(btn, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 100, top: 200, right: 140, bottom: 220, width: 40, height: 20, x: 100, y: 200, toJSON: () => ({}) }),
    });

    await act(async () => {
      btn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: 120, clientY: 210 }));
      await sleep(50);
    });
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();

    // 模拟 React 把该元素换到别处（或整块重渲染后旧节点失去布局）
    Object.defineProperty(btn, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 900, top: 800, right: 940, bottom: 820, width: 40, height: 20, x: 900, y: 800, toJSON: () => ({}) }),
    });
    await act(async () => {
      window.dispatchEvent(new Event('scroll'));
      await sleep(50);
    });
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
    host.remove();
    if (originalRaf) globalThis.requestAnimationFrame = originalRaf;
  });

});
