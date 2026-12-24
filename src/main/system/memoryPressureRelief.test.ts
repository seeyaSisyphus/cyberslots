import { describe, expect, it, vi } from 'vitest';

import {
  classifyMemoryPressureLevel,
  classifyPressureLevel,
  classifyProcessPressureLevel,
  createMemoryPressureRelief,
  MEMORY_PRESSURE_RELIEF_MSG,
} from './memoryPressureRelief';
import type { MainPerfSample } from './perfMonitor';

const makeSample = (over: Partial<MainPerfSample> = {}): MainPerfSample => ({
  heapUsedMb: 120,
  oldSpaceMb: 60,
  largeObjectMb: 8,
  processCount: 4,
  processByType: { Browser: 1 },
  processCpuPercent: 2,
  processMemoryMb: 300,
  ...over,
});

describe('classifyMemoryPressureLevel', () => {
  it('distinguishes below-warn, warn and critical thresholds', () => {
    expect(classifyMemoryPressureLevel(makeSample({ heapUsedMb: 260, largeObjectMb: 4 }), 4096)).toBeNull();
    expect(classifyMemoryPressureLevel(makeSample({ heapUsedMb: 512, largeObjectMb: 20 }), 4096)).toBe('warn');
    expect(classifyMemoryPressureLevel(makeSample({ heapUsedMb: 200, largeObjectMb: 128 }), 4096)).toBe('warn');
    expect(classifyMemoryPressureLevel(makeSample({ heapUsedMb: 1024, largeObjectMb: 20 }), 4096)).toBe('critical');
    expect(classifyMemoryPressureLevel(makeSample({ heapUsedMb: 300, largeObjectMb: 256 }), 4096)).toBe('critical');
    // heapUsed / heapLimit >= 0.7 triggers critical even if below 1024 MiB
    expect(classifyMemoryPressureLevel(makeSample({ heapUsedMb: 700, largeObjectMb: 20 }), 1000)).toBe('critical');
  });
});

describe('classifyPressureLevel', () => {
  it('dispatches memory pressure and process bloat with independent thresholds', () => {
    expect(classifyProcessPressureLevel(makeSample({ processCount: 23, processMemoryMb: 2047 }))).toBeNull();
    expect(classifyProcessPressureLevel(makeSample({ processCount: 24, processMemoryMb: 300 }))).toBe('warn');
    expect(classifyProcessPressureLevel(makeSample({ processCount: 4, processMemoryMb: 2048 }))).toBe('warn');
    expect(classifyProcessPressureLevel(makeSample({ processCount: 48, processMemoryMb: 300 }))).toBe('critical');
    expect(classifyProcessPressureLevel(makeSample({ processCount: 4, processMemoryMb: 4096 }))).toBe('critical');

    // 高堆内存不触发 process bloat；高进程数不触发 memory pressure
    expect(classifyPressureLevel('process bloat', makeSample({ heapUsedMb: 2000, largeObjectMb: 500, processCount: 4, processMemoryMb: 300 }), 4096)).toBeNull();
    expect(classifyPressureLevel('memory pressure', makeSample({ heapUsedMb: 120, largeObjectMb: 8, processCount: 50, processMemoryMb: 5000 }), 4096)).toBeNull();
    expect(classifyPressureLevel('process bloat', makeSample({ processCount: 30, processMemoryMb: 500 }), 4096)).toBe('warn');
    expect(classifyPressureLevel('memory pressure', makeSample({ heapUsedMb: 600 }), 4096)).toBe('warn');
  });
});

describe('createMemoryPressureRelief', () => {
  it('ignores below-threshold process bloat and growth-only memory pressure, and handles process bloat above threshold', () => {
    const reclaim = vi.fn(() => ({ cleared: 1 }));
    const logger = { warn: vi.fn() };
    const relief = createMemoryPressureRelief({
      reclaimers: [{ name: 'webBrowser', reclaim }],
      heapLimitMb: () => 4096,
      logger,
    });

    expect(relief.handlePressure({ kind: 'process bloat', sample: makeSample({ processCount: 10, largeObjectMb: 300 }) })).toBeNull();
    expect(relief.handlePressure({ kind: 'memory pressure', sample: makeSample({ heapUsedMb: 260, largeObjectMb: 4, processCount: 40 }) })).toBeNull();
    expect(reclaim).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();

    const bloat = relief.handlePressure({ kind: 'process bloat', sample: makeSample({ processCount: 30, processMemoryMb: 1200 }) });
    expect(bloat).toMatchObject({ kind: 'process bloat', level: 'warn', processCount: 30, processMemoryMb: 1200 });
    expect(reclaim).toHaveBeenCalledWith('warn');
    expect(logger.warn).toHaveBeenCalledWith(
      'perf.main',
      MEMORY_PRESSURE_RELIEF_MSG,
      expect.objectContaining({ kind: 'process bloat', level: 'warn', processCount: 30, processMemoryMb: 1200 }),
    );
  });

  it('dispatches process bloat warn/critical by processMemoryMb even when processCount is low', () => {
    let clock = 100_000;
    const reclaim = vi.fn(() => ({ cleared: 1 }));
    const relief = createMemoryPressureRelief({
      reclaimers: [{ name: 'webBrowser', reclaim }],
      now: () => clock,
      heapLimitMb: () => 4096,
      logger: { warn: vi.fn() },
      cooldownMs: 30_000,
    });

    expect(relief.handlePressure({ kind: 'process bloat', sample: makeSample({ processCount: 4, processMemoryMb: 2047 }) })).toBeNull();
    expect(relief.handlePressure({ kind: 'process bloat', sample: makeSample({ processCount: 4, processMemoryMb: 2048 }) })).toMatchObject({
      kind: 'process bloat',
      level: 'warn',
      processCount: 4,
      processMemoryMb: 2048,
    });
    clock += 5_000;
    expect(relief.handlePressure({ kind: 'process bloat', sample: makeSample({ processCount: 4, processMemoryMb: 4096 }) })).toMatchObject({
      kind: 'process bloat',
      level: 'critical',
      processCount: 4,
      processMemoryMb: 4096,
    });
    expect(reclaim).toHaveBeenNthCalledWith(1, 'warn');
    expect(reclaim).toHaveBeenNthCalledWith(2, 'critical');
  });

  it('tracks independent cooldown and escalation per pressure kind', () => {
    let clock = 100_000;
    const reclaim = vi.fn(() => ({ cleared: 1 }));
    const relief = createMemoryPressureRelief({
      reclaimers: [{ name: 'webBrowser', reclaim }],
      now: () => clock,
      heapLimitMb: () => 4096,
      logger: { warn: vi.fn() },
      cooldownMs: 30_000,
    });

    expect(relief.handlePressure({ kind: 'memory pressure', sample: makeSample({ heapUsedMb: 600 }) })?.level).toBe('warn');
    // 同窗口内 memory pressure 被冷却拦下，但 process bloat 不受影响
    clock += 5_000;
    expect(relief.handlePressure({ kind: 'memory pressure', sample: makeSample({ heapUsedMb: 620 }) })).toBeNull();
    expect(relief.handlePressure({ kind: 'process bloat', sample: makeSample({ processCount: 30 }) })?.level).toBe('warn');
    // process bloat 自身冷却生效，但 critical 立即穿透
    clock += 5_000;
    expect(relief.handlePressure({ kind: 'process bloat', sample: makeSample({ processCount: 32 }) })).toBeNull();
    expect(relief.handlePressure({ kind: 'process bloat', sample: makeSample({ processCount: 50 }) })?.level).toBe('critical');
    expect(reclaim).toHaveBeenCalledTimes(3);
  });

  it('runs reclaimers on warn/critical, enforces cooldown, and escalates warn->critical immediately', () => {
    let clock = 100_000;
    const reclaim = vi.fn((level: 'warn' | 'critical') => ({ tabsTouched: level === 'critical' ? 3 : 1 }));
    const logger = { warn: vi.fn() };
    const relief = createMemoryPressureRelief({
      reclaimers: [{ name: 'webBrowser', reclaim }],
      now: () => clock,
      heapLimitMb: () => 4096,
      logger,
      cooldownMs: 30_000,
    });

    const first = relief.handlePressure({
      kind: 'memory pressure',
      sample: makeSample({ heapUsedMb: 300, largeObjectMb: 140 }),
    });
    expect(first?.level).toBe('warn');
    expect(reclaim).toHaveBeenCalledWith('warn');
    expect(logger.warn).toHaveBeenCalledWith(
      'perf.main',
      MEMORY_PRESSURE_RELIEF_MSG,
      expect.objectContaining({
        level: 'warn',
        largeObjectMb: 140,
        reclaimed: { webBrowser: { tabsTouched: 1 } },
      }),
    );

    // Same warn tier inside cooldown is throttled
    clock += 10_000;
    expect(relief.handlePressure({
      kind: 'memory pressure',
      sample: makeSample({ heapUsedMb: 320, largeObjectMb: 160 }),
    })).toBeNull();
    expect(reclaim).toHaveBeenCalledTimes(1);

    // Escalating to critical bypasses cooldown
    clock += 5_000;
    const escalated = relief.handlePressure({
      kind: 'memory pressure',
      sample: makeSample({ heapUsedMb: 400, largeObjectMb: 280 }),
    });
    expect(escalated?.level).toBe('critical');
    expect(reclaim).toHaveBeenNthCalledWith(2, 'critical');

    // After cooldown expires, another run succeeds
    clock += 30_000;
    const afterCooldown = relief.handlePressure({
      kind: 'memory pressure',
      sample: makeSample({ heapUsedMb: 400, largeObjectMb: 280 }),
    });
    expect(afterCooldown?.level).toBe('critical');
    expect(reclaim).toHaveBeenCalledTimes(3);
  });

  it('isolates reclaimer errors so remaining reclaimers and telemetry still run', () => {
    const logger = { warn: vi.fn() };
    const second = vi.fn(() => ({ droppedResponses: 5 }));
    const relief = createMemoryPressureRelief({
      reclaimers: [
        {
          name: 'broken',
          reclaim: () => {
            throw new Error('boom');
          },
        },
        { name: 'browser', reclaim: second },
      ],
      heapLimitMb: () => 4096,
      logger,
    });

    const result = relief.handlePressure({
      kind: 'memory pressure',
      sample: makeSample({ heapUsedMb: 600, largeObjectMb: 20 }),
    });
    expect(second).toHaveBeenCalledWith('warn');
    expect(result?.reclaimed).toEqual({ browser: { droppedResponses: 5 } });
    expect(logger.warn).toHaveBeenCalledWith(
      'perf.main',
      'memory pressure reclaimer failed',
      { kind: 'memory pressure', reclaimer: 'broken', level: 'warn' },
      expect.any(Error),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'perf.main',
      MEMORY_PRESSURE_RELIEF_MSG,
      expect.objectContaining({ level: 'warn', reclaimed: { browser: { droppedResponses: 5 } } }),
    );
  });

  it('throttles repeated zero-reclaim warn logs while still invoking reclaimers after cooldown', () => {
    let clock = 100_000;
    const reclaim = vi.fn(() => ({ tabsTouched: 0 }));
    const logger = { warn: vi.fn() };
    const relief = createMemoryPressureRelief({
      reclaimers: [{ name: 'webBrowser', reclaim }],
      now: () => clock,
      heapLimitMb: () => 4096,
      logger,
      cooldownMs: 30_000,
      logThrottleMs: 300_000,
    });

    relief.handlePressure({ kind: 'memory pressure', sample: makeSample({ heapUsedMb: 600 }) });
    expect(reclaim).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    clock += 60_000;
    relief.handlePressure({ kind: 'memory pressure', sample: makeSample({ heapUsedMb: 610 }) });
    expect(reclaim).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    clock += 240_000;
    relief.handlePressure({ kind: 'memory pressure', sample: makeSample({ heapUsedMb: 620 }) });
    expect(reclaim).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('starts fallback guard silently when CS_PERF_LOG=off and skips when perf logging is enabled', () => {
    const logger = { warn: vi.fn() };
    const reclaim = vi.fn(() => ({ tabsTouched: 1 }));
    const relief = createMemoryPressureRelief({
      reclaimers: [{ name: 'webBrowser', reclaim }],
      heapLimitMb: () => 4096,
      logger,
    });

    delete process.env.CS_PERF_LOG;
    expect(relief.startFallbackIfPerfLogOff()).toBeUndefined();

    process.env.CS_PERF_LOG = 'off';
    const handle = relief.startFallbackIfPerfLogOff(() => makeSample({ heapUsedMb: 600 }));
    try {
      expect(handle).toBeDefined();
      relief.handlePressure({ kind: 'memory pressure', sample: makeSample({ heapUsedMb: 600 }) });
      expect(reclaim).toHaveBeenCalledWith('warn');
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      handle?.stop();
      delete process.env.CS_PERF_LOG;
    }
  });

  it('uses optional collectSample hook in fallback mode and dispatches process bloat', () => {
    vi.useFakeTimers();
    process.env.CS_PERF_LOG = 'off';
    const reclaim = vi.fn(() => ({ tabsTouched: 1 }));
    const relief = createMemoryPressureRelief({
      reclaimers: [{ name: 'webBrowser', reclaim }],
      collectSample: () => makeSample({ processCount: 30, processMemoryMb: 500 }),
      heapLimitMb: () => 4096,
      logger: { warn: vi.fn() },
    });
    const handle = relief.startFallbackIfPerfLogOff();
    try {
      expect(handle).toBeDefined();
      vi.advanceTimersByTime(30_000);
      expect(reclaim).toHaveBeenCalledWith('warn');
    } finally {
      handle?.stop();
      delete process.env.CS_PERF_LOG;
      vi.useRealTimers();
    }
  });
});
