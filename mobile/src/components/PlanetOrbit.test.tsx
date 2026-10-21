// @vitest-environment jsdom
/**
 * 移动端 PlanetOrbit memo 适配器契约：
 * - 默认覆盖：starSizes [2.8, 2.2, 1.8]、strokeWidth 0.8、fallbackStarRadius 2.0；
 * - 调用方显式传入 starSizes 时仍然覆盖适配器默认值（公开 props 不被吞掉）；
 * - 几何与共享实现同源（targetSize 24 / orbitGap 1.5 → effectiveR 13.5、boxSize 35、c 17.5）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import PlanetOrbit, { orbitStarPath, type PlanetOrbitProps } from './PlanetOrbit';

const roots: Root[] = [];

async function mountOrbit(props: PlanetOrbitProps = {}): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<PlanetOrbit {...props} />);
  });
  return host;
}

const C = 17.5;
const R = 13.5;
const angles = [-90, 30, 150];

function expectedPath(deg: number, radius: number): string {
  const rad = (deg * Math.PI) / 180;
  const x = Number((C + R * Math.cos(rad)).toFixed(2));
  const y = Number((C + R * Math.sin(rad)).toFixed(2));
  return orbitStarPath(x, y, radius);
}

describe('移动端 PlanetOrbit 适配器', () => {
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

  it('默认覆盖 starSizes [2.8,2.2,1.8] 与 strokeWidth 0.8', async () => {
    const host = await mountOrbit();

    const circle = host.querySelector('circle');
    expect(circle?.getAttribute('r')).toBe('13.5');
    expect(circle?.getAttribute('stroke-width')).toBe('0.8');

    const paths = Array.from(host.querySelectorAll('.brand-sparkle')).map((el) =>
      el.getAttribute('d'),
    );
    expect(paths).toEqual([
      expectedPath(angles[0] ?? 0, 2.8),
      expectedPath(angles[1] ?? 0, 2.2),
      expectedPath(angles[2] ?? 0, 1.8),
    ]);
  });

  it('显式 starSizes 覆盖适配器默认值', async () => {
    const host = await mountOrbit({ starSizes: [3.2, 2.6, 2.0] });

    const paths = Array.from(host.querySelectorAll('.brand-sparkle')).map((el) =>
      el.getAttribute('d'),
    );
    expect(paths).toEqual([
      expectedPath(angles[0] ?? 0, 3.2),
      expectedPath(angles[1] ?? 0, 2.6),
      expectedPath(angles[2] ?? 0, 2.0),
    ]);
  });

  it('starSizes 缺位时兜底 fallbackStarRadius = 2.0（桌面为 1.8）', async () => {
    const host = await mountOrbit({ starSizes: [] as unknown as [number, number, number] });

    const paths = Array.from(host.querySelectorAll('.brand-sparkle')).map((el) =>
      el.getAttribute('d'),
    );
    expect(paths).toEqual([
      expectedPath(angles[0] ?? 0, 2.0),
      expectedPath(angles[1] ?? 0, 2.0),
      expectedPath(angles[2] ?? 0, 2.0),
    ]);
  });

  it('orbitStarPath 继续从移动端包装器导出（公开 API 保持）', () => {
    const path = orbitStarPath(16, 16, 2.5);
    expect(path).toContain('M 16 13.5');
    expect(path).toContain('Z');
  });
});
