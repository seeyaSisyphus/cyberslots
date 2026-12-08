import { describe, expect, it } from 'vitest';

import { ipcBudgetFor } from './channelPerfPolicy';
import { PERF_SLOW_OPS_PER_WINDOW, perfLoggingEnabled } from './perfBudgets';
import { PerfWindow, PerfWindowRegistry } from './perfWindow';

describe('PerfWindow', () => {
  it('pins logarithmic bucket boundaries and percentiles', () => {
    const tracker = new PerfWindow(50, 300_000, 0);
    for (const value of [0, 0.5, 1, 1.999, 2, 3.999, 4, 8, 16]) tracker.observe(value, 1);
    const summary = tracker.snapshot(2)!;
    expect(summary.count).toBe(9);
    expect(summary.p50).toBe(2);
    expect(summary.p95).toBe(16);
    expect(summary.max).toBe(16);
    expect(summary.slowCount).toBe(0);

    tracker.observe(50, 3);
    expect(tracker.snapshot(4)!.slowCount).toBe(1);
  });

  it('keeps sub-millisecond samples in bucket zero without corrupting percentiles', () => {
    const tracker = new PerfWindow(50, 300_000, 0);
    for (let index = 0; index < 99; index += 1) tracker.observe(0.2, 1);
    tracker.observe(500, 2);
    const summary = tracker.snapshot(3)!;
    expect(summary.count).toBe(100);
    expect(summary.p50).toBe(0);
    expect(summary.p95).toBe(0);
    expect(summary.max).toBe(500);
  });

  it('uses nearest-rank percentiles and reports an empty window', () => {
    const tracker = new PerfWindow(10, 1000, 0);
    expect(tracker.snapshot(1)).toMatchObject({ count: 0, p50: 0, p95: 0, max: 0 });
    for (const value of [1, 2, 3, 4]) tracker.observe(value, 1);
    expect(tracker.snapshot(2)).toMatchObject({ p50: 2, p95: 4, max: 4, slowCount: 0 });
  });

  it('invalidates observations after suspend-sized gaps', () => {
    const tracker = new PerfWindow(10, 100, 0);
    tracker.observe(4, 1);
    tracker.observe(8, 302);
    expect(tracker.snapshot(302)!.count).toBe(1);
    expect(tracker.snapshot(1000)).toBeNull();

    const stale = new PerfWindow(10, 100, 0);
    stale.observe(4, 1);
    expect(stale.snapshot(302)).toBeNull();
  });

  it('keeps memory bounded, caps slow reports and drains mature windows', () => {
    const registry = new PerfWindowRegistry(100_000, 2, PERF_SLOW_OPS_PER_WINDOW);
    let slowReports = 0;
    for (let index = 0; index < 10; index += 1) {
      if (registry.observe('ipc:a', 200, 150, index * 2000).reportSlow) slowReports += 1;
    }
    expect(slowReports).toBe(PERF_SLOW_OPS_PER_WINDOW);
    expect(registry.size).toBe(1);
    expect(registry.observe('ipc:b', 1, 150, 20_000).accepted).toBe(true);
    expect(registry.observe('ipc:c', 1, 150, 20_000).droppedKey).toBe(true);
    expect(registry.drainDroppedKeys()).toBe(1);
    expect(registry.drainDroppedKeys()).toBe(0);
    const drained = registry.drainReady(120_000);
    expect(drained).toHaveLength(2);
    const summary = drained.find(([key]) => key === 'ipc:a')?.[1];
    expect(summary?.slowCount).toBe(10);
    expect(registry.size).toBe(0);
  });

  it('drops stale entries after an observation gap and honors the global slow throttle', () => {
    const registry = new PerfWindowRegistry(100, 1, 5);
    expect(registry.observe('old', 200, 150, 0).reportSlow).toBe(true);
    expect(registry.observe('old', 200, 150, 999).reportSlow).toBe(false);
    expect(registry.observe('old', 200, 150, 1000).reportSlow).toBe(true);
    expect(registry.drainReady(2000).map(([key]) => key)).toEqual([]);
    expect(registry.size).toBe(0);
    expect(registry.observe('new', 1, 150, 2001).accepted).toBe(true);
  });

  it('uses explicit budgets and a global off switch', () => {
    expect(ipcBudgetFor('session:list').budgetMs).toBe(150);
    expect(ipcBudgetFor('session:create').budgetMs).toBe(2000);
    expect(ipcBudgetFor('worktree:merge').budgetMs).toBe(2000);
    expect(ipcBudgetFor('engine-cli:update').budgetMs).toBe(2000);
    expect(ipcBudgetFor('session:export-logs').budgetMs).toBe(2000);
    expect(ipcBudgetFor('remote:export-lan-cert').budgetMs).toBe(2000);
    expect(perfLoggingEnabled({ CS_PERF_LOG: '0' })).toBe(false);
    expect(perfLoggingEnabled({ CS_PERF_LOG: 'OFF' })).toBe(false);
    expect(perfLoggingEnabled({ CS_PERF_LOG: '1' })).toBe(true);
  });
});
