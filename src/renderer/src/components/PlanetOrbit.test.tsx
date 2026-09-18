// @vitest-environment jsdom
/**
 * PlanetOrbit 桌面端天体引力公转星轨动效测试：
 * 1. 渲染金色虚线引力星轨圆环（circle + stroke var(--accent)）；
 * 2. 包含顺时针 3.2s 公转的 .engine-orbit-ring 组；
 * 3. 包含 3 颗黄金角错峰脉冲星芒（.brand-sparkle），各错开 0.4s；
 * 4. 支持自定义星轨半径、星芒尺寸与填充色。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import PlanetOrbit, { orbitStarPath } from './PlanetOrbit';

const roots: Root[] = [];

async function mountOrbit(props: Parameters<typeof PlanetOrbit>[0] = {}): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<PlanetOrbit {...props} />);
  });
  return host;
}

describe('PlanetOrbit 天体引力公转星轨组件', () => {
  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    document.body.innerHTML = '';
  });

  it('orbitStarPath 生成四角凹菱形星芒 path', () => {
    const path = orbitStarPath(16, 16, 2.5);
    expect(path).toContain('M 16 13.5');
    expect(path).toContain('Q');
    expect(path).toContain('Z');
  });

  it('默认参数下渲染引力虚线圆环与公转星芒群', async () => {
    const host = await mountOrbit();
    const circle = host.querySelector('circle');
    expect(circle).not.toBeNull();
    expect(circle?.getAttribute('stroke')).toBe('var(--accent)');
    expect(circle?.getAttribute('stroke-dasharray')).toBe('1.5 2.5');

    // 顺时针公转组
    const orbitRing = host.querySelector('.engine-orbit-ring');
    expect(orbitRing).not.toBeNull();

    // 3 颗错峰脉冲星芒
    const sparkles = host.querySelectorAll('.brand-sparkle');
    expect(sparkles.length).toBe(3);

    // 错峰 delay 分布
    const delays = Array.from(sparkles).map((el) => (el as HTMLElement).style.animationDelay);
    expect(delays).toEqual(['0s', '-0.8s', '-0.4s']);
  });

  it('支持自定义 orbitRadius、starSizes 与 color', async () => {
    const host = await mountOrbit({
      orbitRadius: 12.5,
      starSizes: [2.2, 1.8, 1.5],
      color: '#ff0000',
      strokeWidth: 1.2,
    });

    const circle = host.querySelector('circle');
    expect(circle?.getAttribute('r')).toBe('12.5');
    expect(circle?.getAttribute('stroke-width')).toBe('1.2');

    const sparkles = host.querySelectorAll('.brand-sparkle');
    expect(sparkles.length).toBe(3);
    expect(sparkles[0]?.getAttribute('fill')).toBe('#ff0000');
  });
});
