// @vitest-environment jsdom
/**
 * shared-ui PlanetOrbit 默认值契约（桌面端口径 = 共享默认值）：
 * - 无 props 时 starSizes 为 [2.4, 1.9, 1.5]、strokeWidth 为 0.75；
 * - starSizes 缺位时兜底半径 fallbackStarRadius 为 1.8；
 * - 几何（effectiveR / boxSize / 三个角度）与旧桌面实现逐字一致。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { PlanetOrbit, orbitStarPath } from './PlanetOrbit';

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

/** 桌面默认几何：targetSize 24 / orbitGap 1.5 → effectiveR 13.5、boxSize 35、c 17.5。 */
const C = 17.5;
const R = 13.5;
const angles = [-90, 30, 150];

function expectedPath(deg: number, radius: number): string {
  const rad = (deg * Math.PI) / 180;
  const x = Number((C + R * Math.cos(rad)).toFixed(2));
  const y = Number((C + R * Math.sin(rad)).toFixed(2));
  return orbitStarPath(x, y, radius);
}

describe('shared-ui PlanetOrbit 默认值（桌面口径）', () => {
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

  it('无 props：starSizes [2.4,1.9,1.5] 与 strokeWidth 0.75', async () => {
    const host = await mountOrbit();

    const circle = host.querySelector('circle');
    expect(circle?.getAttribute('r')).toBe('13.5');
    expect(circle?.getAttribute('stroke-width')).toBe('0.75');

    const paths = Array.from(host.querySelectorAll('.brand-sparkle')).map((el) =>
      el.getAttribute('d'),
    );
    expect(paths).toEqual([
      expectedPath(angles[0] ?? 0, 2.4),
      expectedPath(angles[1] ?? 0, 1.9),
      expectedPath(angles[2] ?? 0, 1.5),
    ]);
  });

  it('starSizes 缺位时兜底 fallbackStarRadius = 1.8', async () => {
    const host = await mountOrbit({ starSizes: [] as unknown as [number, number, number] });

    const paths = Array.from(host.querySelectorAll('.brand-sparkle')).map((el) =>
      el.getAttribute('d'),
    );
    expect(paths).toEqual([
      expectedPath(angles[0] ?? 0, 1.8),
      expectedPath(angles[1] ?? 0, 1.8),
      expectedPath(angles[2] ?? 0, 1.8),
    ]);
  });
});
