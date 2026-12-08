import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getAppMetrics: vi.fn(() => []) } }));

import { MainPerfMonitor, type MainPerfSample } from './perfMonitor';

const sample = (overrides: Partial<MainPerfSample> = {}): MainPerfSample => ({
  heapUsedMb: 100,
  oldSpaceMb: 50,
  largeObjectMb: 4,
  processCount: 4,
  processByType: { Browser: 1, Tab: 1, GPU: 1, Utility: 1 },
  processCpuPercent: 2,
  processMemoryMb: 300,
  ...overrides,
});

const setup = (samples: MainPerfSample[], eventLoop = { p95Ms: 1, maxMs: 2, elu: 0.1 }) => {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const onPressure = vi.fn();
  let index = 0;
  const monitor = new MainPerfMonitor({
    sample: () => samples[Math.min(index++, samples.length - 1)]!,
    eventLoop: () => eventLoop,
    logger,
    onPressure,
  });
  return { monitor, logger, onPressure };
};

describe('MainPerfMonitor', () => {
  it('writes one aggregate info window per five minutes, not one per sample', () => {
    const { monitor, logger } = setup([sample()]);
    for (let at = 0; at < 300_000; at += 30_000) monitor.sampleOnce(at);
    expect(logger.info).not.toHaveBeenCalled();
    monitor.sampleOnce(300_000);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info.mock.calls[0]).toEqual([
      'perf.main',
      'window',
      expect.objectContaining({ eventLoop: expect.objectContaining({ p50Ms: 1, p95Ms: 1, maxMs: 2 }), heapUsedMb: 100 }),
    ]);
  });

  it('warns on event loop stalls with a 30 second throttle', () => {
    const { monitor, logger } = setup([sample()], { p95Ms: 90, maxMs: 240, elu: 0.9 });
    monitor.sampleOnce(0);
    monitor.sampleOnce(10_000);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('perf.main', 'event loop stall', { maxLagMs: 240, p95LagMs: 90, elu: 0.9 });
    monitor.sampleOnce(30_000);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('captures heap, large-object and sustained growth pressure', () => {
    const { monitor, logger, onPressure } = setup([
      sample({ heapUsedMb: 100 }),
      sample({ heapUsedMb: 160 }),
      sample({ heapUsedMb: 260, largeObjectMb: 130 }),
    ]);
    monitor.sampleOnce(0);
    monitor.sampleOnce(30_000);
    expect(onPressure).not.toHaveBeenCalled();
    monitor.sampleOnce(60_000);
    expect(onPressure).toHaveBeenCalledWith(expect.objectContaining({ kind: 'memory pressure' }));
    expect(logger.warn).toHaveBeenCalledWith('perf.main', 'memory pressure', expect.objectContaining({ growthMb: 160, largeObjectMb: 130 }));
  });

  it('detects exact app process-count bloat independently of system load', () => {
    const { monitor, logger, onPressure } = setup([sample({ processCount: 24 })]);
    monitor.sampleOnce(0);
    expect(onPressure).toHaveBeenCalledWith(expect.objectContaining({ kind: 'process bloat' }));
    expect(logger.warn).toHaveBeenCalledWith('perf.main', 'process bloat', expect.objectContaining({ processCount: 24 }));
  });

  it('invalidates growth and stall evidence across an observation gap', () => {
    const { monitor, logger } = setup([sample({ heapUsedMb: 100 }), sample({ heapUsedMb: 160 }), sample({ heapUsedMb: 400 })], { p95Ms: 100, maxMs: 300, elu: 0.95 });
    monitor.sampleOnce(0);
    monitor.sampleOnce(30_000);
    logger.warn.mockClear();
    monitor.sampleOnce(130_000);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('can be stopped and started without retaining a disabled histogram', () => {
    const { monitor } = setup([sample()]);
    monitor.start();
    monitor.stop();
    expect(() => monitor.start()).not.toThrow();
    monitor.stop();
  });

  it('honors the global off switch without sampling or logging', () => {
    process.env.CS_PERF_LOG = 'off';
    const sampler = vi.fn(() => sample());
    const logger = { info: vi.fn(), warn: vi.fn() };
    const monitor = new MainPerfMonitor({ sample: sampler, eventLoop: () => ({ p95Ms: 0, maxMs: 0, elu: 0 }), logger });
    monitor.start();
    monitor.sampleOnce(0);
    expect(sampler).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    monitor.stop();
    delete process.env.CS_PERF_LOG;
  });
});
