/**
 * @vitest-environment jsdom
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { QUOTA_TONE_CSS, QuotaLevelGlyph } from './QuotaLevelGlyph';

interface Mounted {
  host: HTMLDivElement;
  root: Root;
}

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

describe('shared-ui QuotaLevelGlyph DOM 契约', () => {
  it('按剩余百分比限制在 0..100 并映射 ok / warn / err 色阶与液面高度', async () => {
    expect(QUOTA_TONE_CSS).toEqual({
      ok: 'var(--ok)',
      warn: 'var(--warn)',
      err: 'var(--err)',
    });

    const cases = [
      { input: -5, level: '0', tone: 'err', hasLiquid: false, hasMeniscus: false },
      { input: 0, level: '0', tone: 'err', hasLiquid: false, hasMeniscus: false },
      { input: 10, level: '10', tone: 'err', hasLiquid: true, hasMeniscus: true },
      { input: 25, level: '25', tone: 'warn', hasLiquid: true, hasMeniscus: true },
      { input: 85, level: '85', tone: 'ok', hasLiquid: true, hasMeniscus: true },
      { input: 105, level: '100', tone: 'ok', hasLiquid: true, hasMeniscus: false },
    ];

    for (const c of cases) {
      const mounted = await mount(<QuotaLevelGlyph percent={c.input} />);
      const svg = mounted.host.querySelector('svg');
      expect(svg).toBeTruthy();
      expect(svg?.getAttribute('data-quota-level')).toBe(c.level);
      expect(svg?.getAttribute('data-quota-tone')).toBe(c.tone);
      const clipRects = mounted.host.querySelectorAll('g > rect');
      expect(clipRects.length).toBe(c.hasLiquid ? (c.hasMeniscus ? 2 : 1) : 0);
      await unmount(mounted);
    }

    const overridden = await mount(<QuotaLevelGlyph percent={85} tone="err" />);
    expect(overridden.host.querySelector('svg')?.getAttribute('data-quota-tone')).toBe('err');
    await unmount(overridden);
  });

  it('同屏多个实例生成彼此独立的 clipPath id', async () => {
    const mounted = await mount(
      <div>
        <QuotaLevelGlyph percent={20} />
        <QuotaLevelGlyph percent={80} />
      </div>,
    );
    const clipIds = [...mounted.host.querySelectorAll('clipPath')].map((el) => el.id);
    expect(clipIds).toHaveLength(2);
    expect(clipIds[0]).not.toBe(clipIds[1]);
    await unmount(mounted);
  });
});
