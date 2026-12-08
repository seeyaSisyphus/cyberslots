/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';

import {
  markSessionSwitchIpcSettled,
  markSessionSwitchStart,
  ProjectorPerfTracker,
  RendererPerfMonitor,
  rendererPerfMonitor,
  ResidentThrashTracker,
} from './perfMonitor';

const logger = () => ({ info: vi.fn(), warn: vi.fn() });

describe('RendererPerfMonitor', () => {
  it('collects longtasks from 50ms, alerts from 200ms and throttles jank', () => {
    let now = 0;
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => now);
    monitor.recordLongTask(49, 'session');
    monitor.recordLongTask(200, 'session');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'renderer jank', {
      maxTaskMs: 200,
      longTasks: 1,
      droppedFrames: 0,
      activeView: 'session',
    });
    monitor.recordLongTask(240, 'session');
    expect(log.warn).toHaveBeenCalledTimes(1);
    now = 30_000;
    monitor.recordLongTask(220, 'session');
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('emits one non-empty five-minute window and stays silent when idle', () => {
    let now = 0;
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => now);
    monitor.recordLongTask(50, 'home');
    now = 299_999;
    monitor.flushWindow();
    expect(log.info).not.toHaveBeenCalled();
    now = 300_000;
    monitor.flushWindow();
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0]?.[2]).toMatchObject({ longtask: { count: 1, max: 50, slowCount: 0 }, droppedFrames: 0 });
    monitor.flushWindow(true);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('records switch duration and frame-drop jank', () => {
    let now = 0;
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => now);
    monitor.recordSessionSwitch('s1', 300);
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'session switch slow', { sessionId: 's1', switchMs: 300 });
    for (let index = 0; index < 30; index += 1) monitor.recordFrame(50);
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'renderer jank', expect.objectContaining({ droppedFrames: 60 }));
    now = 300_000;
    monitor.flushWindow();
    expect(log.info).toHaveBeenCalledWith('perf.renderer', 'window', expect.objectContaining({ droppedFrames: 60 }));
  });

  it('measures the switch through the next animation frame and recognizes the session view', () => {
    let callback: FrameRequestCallback | undefined;
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = vi.fn((fn: FrameRequestCallback) => {
      callback = fn;
      return 1;
    });
    const record = vi.spyOn(rendererPerfMonitor, 'recordSessionSwitch');
    const now = vi.spyOn(globalThis.performance, 'now').mockReturnValueOnce(5).mockReturnValueOnce(48);
    try {
      markSessionSwitchStart('s1');
      markSessionSwitchIpcSettled('s1');
      expect(callback).toBeDefined();
      callback?.(48);
      expect(record).toHaveBeenCalledWith('s1', 43);
    } finally {
      window.requestAnimationFrame = originalRaf;
      record.mockRestore();
      now.mockRestore();
    }
  });

  it('uses the actual chat scroller for activeView and ignores hidden-page longtasks', () => {
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => 0);
    const scroller = document.createElement('div');
    scroller.setAttribute('data-chat-scroll', 's1');
    document.body.append(scroller);
    monitor.recordLongTask(220);
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'renderer jank', expect.objectContaining({ activeView: 'session' }));
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    monitor.recordLongTask(500);
    expect(log.warn).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    scroller.remove();
  });

  it('caps slow-switch alerts at five per window with throttling', () => {
    let now = 0;
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => now);
    for (let index = 0; index < 10; index += 1) {
      now = index * 30_000;
      monitor.recordSessionSwitch(`s-${index}`, 400);
    }
    expect(log.warn).toHaveBeenCalledTimes(5);
  });

  it('honors CS_PERF_LOG=off', () => {
    process.env.CS_PERF_LOG = 'off';
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => 0);
    monitor.recordLongTask(500);
    monitor.recordSessionSwitch('s1', 500);
    expect(log.warn).not.toHaveBeenCalled();
    delete process.env.CS_PERF_LOG;
  });

  it('honors the renderer URL flag without process.env', () => {
    window.history.replaceState({}, '', '?csPerfLog=off');
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => 0);
    monitor.recordLongTask(500);
    expect(log.warn).not.toHaveBeenCalled();
    window.history.replaceState({}, '', '/');
  });
});

describe('ProjectorPerfTracker', () => {
  it('does not flag healthy coalescing but flags set-per-envelope degeneration', () => {
    let now = 0;
    const healthyLog = logger();
    const healthy = new ProjectorPerfTracker(healthyLog, () => now);
    healthy.noteEnvelopes(3200);
    healthy.noteSet();
    now = 30_000;
    healthy.noteSet();
    expect(healthyLog.warn).not.toHaveBeenCalled();

    now = 0;
    const stormLog = logger();
    const storm = new ProjectorPerfTracker(stormLog, () => now);
    for (let index = 0; index < 32; index += 1) {
      storm.noteEnvelopes(1);
      storm.noteSet();
    }
    now = 30_000;
    storm.noteSet();
    expect(stormLog.warn).toHaveBeenCalledWith('perf.renderer', 'projector storm', expect.objectContaining({ envelopePerSet: 1 }));
  });

  it('flushes isolated rehydrates on a timer and honors the off switch', () => {
    vi.useFakeTimers();
    let now = 0;
    const log = logger();
    const tracker = new ProjectorPerfTracker(log, () => now);
    tracker.start();
    tracker.noteRehydrate('gap');
    now = 30_000;
    vi.advanceTimersByTime(30_000);
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'projector storm', expect.objectContaining({ forcedRehydrates: 1, gap: 1 }));
    tracker.stop();

    process.env.CS_PERF_LOG = 'off';
    const disabled = new ProjectorPerfTracker(log, () => 0);
    disabled.noteEnvelopes(32);
    disabled.noteSet(32);
    expect(log.warn).toHaveBeenCalledTimes(1);
    delete process.env.CS_PERF_LOG;
    vi.useRealTimers();
  });

  it('reports real set counts, envelope ratio and rehydrate causes', () => {
    let now = 0;
    const log = logger();
    const tracker = new ProjectorPerfTracker(log, () => now);
    tracker.noteEnvelopes(20);
    tracker.noteSet(2);
    tracker.noteRehydrate('digestMismatch');
    now = 30_000;
    tracker.noteSet();
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'projector storm', expect.objectContaining({
      sets: 3,
      envelopes: 20,
      forcedRehydrates: 1,
      digestMismatch: 1,
    }));
  });
});

describe('ResidentThrashTracker', () => {
  it('warns on five evictions per minute and immediate reload of the same session', () => {
    let now = 0;
    const log = logger();
    const tracker = new ResidentThrashTracker(log, () => now);
    tracker.noteEvictions(['a', 'b', 'c', 'd', 'e']);
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'resident thrash', expect.objectContaining({ reason: 'eviction-burst' }));
    now = 60_001;
    tracker.noteEvictions(['s1']);
    now += 5_000;
    tracker.noteReload('s1');
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'resident thrash', expect.objectContaining({ reason: 'immediate-reload', sessionId: 's1' }));
  });
});
