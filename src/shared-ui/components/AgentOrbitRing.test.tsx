// @vitest-environment jsdom
/**
 * shared-ui AgentOrbitRing DOM/几何契约（跨端唯一实现的搬移保真锚点）：
 * - 叠层根节点类名逐字保留 `pointer-events-none absolute -inset-1 flex items-center justify-center`；
 * - 轨道圆、`engine-orbit-ring` 组、3 颗 `brand-sparkle` 星芒与错峰 delay 逐字保留；
 * - 三套历史几何的 path d 必须与旧字面量逐字节一致（32/r14、36/r16、48/r21.5）；
 * - className 追加、children（中心图标）以绝对定位叠在圆心。
 *
 * 任一类名/结构/坐标被「重算」改写，本文件即红 —— 防止星轨在两端漂移。
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { orbitStarPath } from '@shared/starGlyphs';

import { AgentOrbitRing } from './AgentOrbitRing';

interface Mounted {
  host: HTMLDivElement;
  root: Root;
}

/** 挂载一个受控容器；调用方断言后必须 unmount + remove（测试基建自检要求）。 */
async function mount(node: ReactNode): Promise<Mounted> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(node);
  });
  return { host, root };
}

async function unmount({ host, root }: Mounted): Promise<void> {
  await act(async () => root.unmount());
  host.remove();
}

/** 旧实现逐字一致的叠层基础类名（顺序即契约）。 */
const BASE_CLASSES = [
  'pointer-events-none',
  'absolute',
  '-inset-1',
  'flex',
  'items-center',
  'justify-center',
];

function ringOf(mounted: Mounted): {
  root: HTMLDivElement;
  svg: SVGSVGElement;
  circle: SVGCircleElement;
  group: SVGGElement;
  paths: SVGPathElement[];
} {
  const root = mounted.host.firstElementChild as HTMLDivElement;
  const svg = root.querySelector('svg') as SVGSVGElement;
  const circle = svg.querySelector('circle') as SVGCircleElement;
  const group = svg.querySelector('g') as SVGGElement;
  const paths = Array.from(group.querySelectorAll('path'));
  return { root, svg, circle, group, paths };
}

describe('shared-ui AgentOrbitRing DOM/几何契约', () => {
  it('默认 32/r14：叠层类名、轨道圆、engine-orbit-ring 与三颗星 path 逐字保留', async () => {
    const mounted = await mount(<AgentOrbitRing />);
    const { root, svg, circle, group, paths } = ringOf(mounted);

    expect(root.tagName).toBe('DIV');
    expect(Array.from(root.classList)).toEqual(BASE_CLASSES);

    expect(svg.getAttribute('width')).toBe('32');
    expect(svg.getAttribute('height')).toBe('32');
    expect(svg.getAttribute('viewBox')).toBe('0 0 32 32');
    expect(svg.getAttribute('fill')).toBe('none');
    expect(svg.getAttribute('class')).toBe('overflow-visible');

    expect(circle.getAttribute('cx')).toBe('16');
    expect(circle.getAttribute('cy')).toBe('16');
    expect(circle.getAttribute('r')).toBe('14');
    expect(circle.getAttribute('stroke')).toBe('var(--accent)');
    expect(circle.getAttribute('stroke-width')).toBe('0.75');
    expect(circle.getAttribute('stroke-dasharray')).toBe('1.5 2.5');
    expect(circle.getAttribute('opacity')).toBe('0.35');

    expect(group.getAttribute('class')).toBe('engine-orbit-ring');
    expect(group.getAttribute('style')).toContain('transform-origin: 16px 16px');

    expect(paths).toHaveLength(3);
    // 三套坐标逐字搬移：28.12/23、3.88/23 与 12 点的 16/2（120° 均分）。
    expect(paths.map((p) => p.getAttribute('d'))).toEqual([
      orbitStarPath(16, 2, 2.6),
      orbitStarPath(28.12, 23, 2.0),
      orbitStarPath(3.88, 23, 1.6),
    ]);
    expect(paths.map((p) => p.getAttribute('class'))).toEqual([
      'brand-sparkle',
      'brand-sparkle',
      'brand-sparkle',
    ]);
    expect(paths.map((p) => p.getAttribute('fill'))).toEqual([
      'var(--brand-star)',
      'var(--brand-star)',
      'var(--brand-star)',
    ]);
    expect(paths.map((p) => p.getAttribute('style'))).toEqual([
      'animation-delay: 0s;',
      'animation-delay: -0.8s;',
      'animation-delay: -0.4s;',
    ]);

    await unmount(mounted);
  });

  it('className 追加在基础类名之后（SessionCard 的 scale-[0.82] 用法）', async () => {
    const mounted = await mount(<AgentOrbitRing className="scale-[0.82]" />);
    const { root } = ringOf(mounted);

    expect(Array.from(root.classList)).toEqual([...BASE_CLASSES, 'scale-[0.82]']);

    await unmount(mounted);
  });

  it('children（中心图标）以绝对定位叠在圆心，不把 SVG 挤成并排', async () => {
    const mounted = await mount(
      <AgentOrbitRing>
        <span data-testid="center-icon">i</span>
      </AgentOrbitRing>,
    );
    const { root } = ringOf(mounted);

    expect(root.children).toHaveLength(2);
    expect(root.children[0]!.tagName.toLowerCase()).toBe('svg');
    const center = root.children[1] as HTMLSpanElement;
    expect(Array.from(center.classList)).toEqual([
      'absolute',
      'inset-0',
      'flex',
      'items-center',
      'justify-center',
    ]);
    expect(center.querySelector('[data-testid="center-icon"]')).toBeTruthy();
    expect(root.textContent).toBe('i');

    await unmount(mounted);
  });

  it('36/r16 变体：31.86/26、4.14/26 与 18/2 逐字一致（WorkflowRail 口径）', async () => {
    const mounted = await mount(
      <AgentOrbitRing size={36} radius={16} starSizes={[2.8, 2.2, 1.8]} />,
    );
    const { svg, circle, group, paths } = ringOf(mounted);

    expect(svg.getAttribute('width')).toBe('36');
    expect(svg.getAttribute('viewBox')).toBe('0 0 36 36');
    expect(circle.getAttribute('r')).toBe('16');
    expect(group.getAttribute('style')).toContain('transform-origin: 18px 18px');
    expect(paths.map((p) => p.getAttribute('d'))).toEqual([
      orbitStarPath(18, 2, 2.8),
      orbitStarPath(31.86, 26, 2.2),
      orbitStarPath(4.14, 26, 1.8),
    ]);

    await unmount(mounted);
  });

  it('48/r21.5 变体：42.62/34.75、5.38/34.75 与 24/2.5 逐字一致（SessionCard 口径）', async () => {
    const mounted = await mount(
      <AgentOrbitRing
        size={48}
        radius={21.5}
        starSizes={[4.2, 3.2, 2.6]}
        strokeWidth={0.8}
        dashArray="2 3"
      />,
    );
    const { svg, circle, group, paths } = ringOf(mounted);

    expect(svg.getAttribute('width')).toBe('48');
    expect(svg.getAttribute('viewBox')).toBe('0 0 48 48');
    expect(circle.getAttribute('r')).toBe('21.5');
    expect(circle.getAttribute('stroke-width')).toBe('0.8');
    expect(circle.getAttribute('stroke-dasharray')).toBe('2 3');
    expect(group.getAttribute('style')).toContain('transform-origin: 24px 24px');
    expect(paths.map((p) => p.getAttribute('d'))).toEqual([
      orbitStarPath(24, 2.5, 4.2),
      orbitStarPath(42.62, 34.75, 3.2),
      orbitStarPath(5.38, 34.75, 2.6),
    ]);

    await unmount(mounted);
  });
});
