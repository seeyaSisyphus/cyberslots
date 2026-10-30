/**
 * @vitest-environment jsdom
 *
 * 移动端 BrandSpinner 品牌三星芒组件测试：
 * 1. 默认渲染 24x24 viewBox 的 SVG，外层带 aria-label="loading"；
 * 2. 包含 3 颗星芒（3 个 g transform 插槽，内层 path 挂载 brand-sparkle 动画）；
 * 3. 支持自定义 color 覆盖 fill，默认跟随 currentColor；
 * 4. spinning=false 时取消动画类，作为定格态。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it } from 'vitest';

import { BrandSpinner } from './BrandSpinner';

describe('BrandSpinner 移动端品牌星芒加载组件', () => {
  it('默认正确渲染 3 颗 AI 星芒与 loading 语义标签', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<BrandSpinner size={14} />);
    });

    const svg = host.querySelector('svg[aria-label="loading"]');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('width')).toBe('14');
    expect(svg?.getAttribute('height')).toBe('14');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24');

    const groups = svg?.querySelectorAll('g');
    expect(groups?.length).toBe(3);

    const paths = svg?.querySelectorAll('path.brand-sparkle');
    expect(paths?.length).toBe(3);

    await act(async () => root.unmount());
  });

  it('支持自定义 color 属性注入', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<BrandSpinner size={13} color="#ffffff" />);
    });

    const svg = host.querySelector('svg');
    expect(svg?.getAttribute('fill')).toBe('#ffffff');

    await act(async () => root.unmount());
  });

  it('支持传入 var(--accent) 品牌主体色', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<BrandSpinner size={14} color="var(--accent)" />);
    });

    const svg = host.querySelector('svg');
    expect(svg?.getAttribute('fill')).toBe('var(--accent)');

    await act(async () => root.unmount());
  });

  it('动画起跑时把三星芒脉冲与星芒公转的 startTime 一并钉零（多实例时钟同步）', () => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    document.body.appendChild(el);
    const pulse = { animationName: 'brand-sparkle-pulse', startTime: 123 };
    const orbit = { animationName: 'engine-orbit-rotate', startTime: 456 };
    const other = { animationName: 'card-sweep', startTime: 789 };
    Object.defineProperty(el, 'getAnimations', { value: () => [pulse, orbit, other] });

    el.dispatchEvent(new Event('animationstart'));

    expect(pulse.startTime, '三星芒脉冲必须钉零').toBe(0);
    expect(orbit.startTime, '星芒公转必须钉零（移动端首页多卡片同相）').toBe(0);
    expect(other.startTime, '无关动画不得被重定时').toBe(789);
    el.remove();
  });

  it('spinning=false 时移除 brand-sparkle 动画类定格', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<BrandSpinner size={14} spinning={false} />);
    });

    const paths = host.querySelectorAll('path.brand-sparkle');
    expect(paths.length).toBe(0);

    const staticPaths = host.querySelectorAll('path');
    expect(staticPaths.length).toBe(3);

    await act(async () => root.unmount());
  });
});
