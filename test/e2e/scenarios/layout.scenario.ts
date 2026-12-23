import { describe, expect, it } from 'vitest';

import { Harness } from '../sdk/harness';

describe('E2E 可见无焦布局神谕', () => {
  it('visible/dpr=1/zoom=1 下运行实际公理检查并覆盖 A1 锚点', async () => {
    const harness = await Harness.attach();
    const result = await harness.layout() as {
      ok: boolean;
      blind?: boolean;
      A1: string;
      health: { visibilityState: string; dpr: number; zoomFactor: number };
      violations: unknown[];
      staleExemptions: unknown[];
      stats: { elementsScanned: number; linesFound: number; columnGroups: number };
    };
    expect(result.blind).not.toBe(true);
    expect(result.health).toEqual({ visibilityState: 'visible', dpr: 1, zoomFactor: 1 });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.staleExemptions).toEqual([]);
    expect(result.stats.elementsScanned).toBeGreaterThan(0);
    expect(typeof result.stats.columnGroups).toBe('number');
    expect(result.A1).toBe(Number.isInteger(result.stats.columnGroups) ? 'implemented' : 'unavailable');
    expect(result.stats.columnGroups).toBeGreaterThanOrEqual(0);
  });

  it('隐藏选区返回 blind 而非通过', async () => {
    const harness = await Harness.attach();
    await harness.act('evaluate', "document.body.style.display = 'none'");
    try {
      const result = await harness.layout() as { ok: boolean; blind?: boolean; reason?: string };
      expect(result.ok).toBe(false);
      expect(result.blind).toBe(true);
    } finally {
      await harness.act('evaluate', "document.body.style.display = ''");
    }
  });
});
