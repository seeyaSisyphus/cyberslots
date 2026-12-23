import {
  PERF_BUDGETS,
  PERF_RENDERER_PROJECTOR_WINDOW_MS,
  PERF_SLOW_OPS_PER_WINDOW,
  PERF_THROTTLE_MS,
  PERF_WINDOW_MS,
  perfLoggingEnabled,
} from '@shared/perfBudgets';
import { PerfWindow, perfNow } from '@shared/perfWindow';
import { rlog } from './logger';

type PerfLogger = Pick<typeof rlog, 'info' | 'warn'>;
type RehydrateReason = 'gap' | 'digestMismatch' | 'missingAnchor';

export class RendererPerfMonitor {
  private longTasks = new PerfWindow(PERF_BUDGETS['renderer.longtask'].warnMs);
  private sessionSwitches = new PerfWindow(PERF_BUDGETS['renderer.sessionSwitch'].warnMs);
  private windowStartedAt = 0;
  private frames = 0;
  private droppedFrames = 0;
  private jankFrames = 0;
  private jankDroppedFrames = 0;
  private recentMaxTaskMs = 0;
  private recentLongTasks = 0;
  private lastJankWarnAt = Number.NEGATIVE_INFINITY;
  private switchWarnWindowAt = 0;
  private switchWarnCount = 0;
  private lastSwitchWarnAt = Number.NEGATIVE_INFINITY;
  private activeFrameUntil = 0;
  private observer?: PerformanceObserver;
  private flushTimer?: ReturnType<typeof setInterval>;
  private frameHandle?: number;
  private previousFrameAt?: number;
  private started = false;

  constructor(
    private readonly logger: PerfLogger = rlog,
    private readonly now: () => number = perfNow,
  ) {}

  start(): void {
    if (this.started || !perfLoggingEnabled()) return;
    this.started = true;
    this.windowStartedAt = this.now();
    if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
      this.observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) this.recordLongTask(entry.duration);
      });
      this.observer.observe({ type: 'longtask', buffered: true });
    }
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    document.addEventListener('pointerdown', this.onActivity, { passive: true });
    document.addEventListener('keydown', this.onActivity, { passive: true });
    this.flushTimer = setInterval(() => this.flushWindow(), PERF_THROTTLE_MS.rendererFlush);
  }

  stop(): void {
    this.started = false;
    this.observer?.disconnect();
    this.observer = undefined;
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = undefined;
    if (this.frameHandle !== undefined) cancelAnimationFrame(this.frameHandle);
    this.frameHandle = undefined;
    this.previousFrameAt = undefined;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    document.removeEventListener('pointerdown', this.onActivity);
    document.removeEventListener('keydown', this.onActivity);
  }

  recordLongTask(ms: number, activeView = currentActiveView()): void {
    if (!perfLoggingEnabled() || document.visibilityState !== 'visible') return;
    const now = this.now();
    this.armFrameSampling();
    if (ms >= PERF_BUDGETS['renderer.longtask'].collectMs) {
      this.longTasks.observe(ms, now);
      this.recentLongTasks += 1;
      this.recentMaxTaskMs = Math.max(this.recentMaxTaskMs, ms);
    }
    if (ms >= PERF_BUDGETS['renderer.longtask'].warnMs) this.warnJank(now, activeView);
  }

  recordFrame(deltaMs: number): void {
    if (!perfLoggingEnabled()) return;
    const dropped = Math.max(0, Math.round(deltaMs / (1000 / 60)) - 1);
    this.frames += 1;
    this.droppedFrames += dropped;
    this.jankFrames += 1;
    this.jankDroppedFrames += dropped;
    const now = this.now();
    if (this.jankFrames >= 30 && this.jankDroppedFrames / this.jankFrames >= PERF_BUDGETS['renderer.droppedFrameRatio'].warnRatio) {
      this.warnJank(now, currentActiveView());
    }
  }

  recordSessionSwitch(sessionId: string, ms: number): void {
    if (!perfLoggingEnabled()) return;
    const now = this.now();
    this.sessionSwitches.observe(ms, now);
    if (ms >= PERF_BUDGETS['renderer.sessionSwitch'].warnMs) {
      if (now - this.switchWarnWindowAt >= PERF_WINDOW_MS) {
        this.switchWarnWindowAt = now;
        this.switchWarnCount = 0;
      }
      if (this.switchWarnCount < PERF_SLOW_OPS_PER_WINDOW && now - this.lastSwitchWarnAt >= PERF_THROTTLE_MS.rendererSwitch) {
        this.switchWarnCount += 1;
        this.lastSwitchWarnAt = now;
        this.logger.warn('perf.renderer', 'session switch slow', { sessionId, switchMs: Math.round(ms * 10) / 10 });
      }
    }
  }

  snapshotWindow(): {
    visibilityState: string;
    blind: boolean;
    longtask: ReturnType<PerfWindow['snapshot']>;
    sessionSwitch: ReturnType<PerfWindow['snapshot']>;
    frames: number;
    droppedFrames: number;
    windowStartedAt: number;
  } {
    const now = this.now();
    return {
      visibilityState: document.visibilityState,
      blind: document.visibilityState !== 'visible',
      longtask: this.longTasks.snapshot(now),
      sessionSwitch: this.sessionSwitches.snapshot(now),
      frames: this.frames,
      droppedFrames: this.droppedFrames,
      windowStartedAt: this.windowStartedAt,
    };
  }

  forceFlush(): void {
    this.flushWindow(true);
  }

  flushWindow(force = false): void {
    const now = this.now();
    if (!perfLoggingEnabled()) return;
    if (!force && now - this.windowStartedAt < PERF_WINDOW_MS) return;
    const longTasks = this.longTasks.flush(now);
    const switches = this.sessionSwitches.flush(now);
    if ((longTasks?.count ?? 0) > 0 || (switches?.count ?? 0) > 0 || this.frames > 0) {
      this.logger.info('perf.renderer', 'window', {
        elapsedMs: now - this.windowStartedAt,
        longtask: longTasks,
        sessionSwitch: switches,
        frames: this.frames,
        droppedFrames: this.droppedFrames,
      });
    }
    this.windowStartedAt = now;
    this.longTasks = new PerfWindow(PERF_BUDGETS['renderer.longtask'].warnMs, PERF_WINDOW_MS, now);
    this.sessionSwitches = new PerfWindow(PERF_BUDGETS['renderer.sessionSwitch'].warnMs, PERF_WINDOW_MS, now);
    this.frames = 0;
    this.droppedFrames = 0;
  }

  private warnJank(now: number, activeView: string): void {
    if (now - this.lastJankWarnAt < PERF_THROTTLE_MS.rendererJank) return;
    this.lastJankWarnAt = now;
    this.logger.warn('perf.renderer', 'renderer jank', {
      maxTaskMs: Math.round(this.recentMaxTaskMs * 10) / 10,
      longTasks: this.recentLongTasks,
      droppedFrames: this.jankDroppedFrames,
      activeView,
    });
    this.recentMaxTaskMs = 0;
    this.recentLongTasks = 0;
    this.jankFrames = 0;
    this.jankDroppedFrames = 0;
  }

  private readonly onVisibilityChange = (): void => {
    this.previousFrameAt = undefined;
    if (document.visibilityState === 'visible') this.requestFrame();
    else if (this.frameHandle !== undefined) {
      cancelAnimationFrame(this.frameHandle);
      this.frameHandle = undefined;
    }
  };

  private readonly onActivity = (): void => {
    this.armFrameSampling();
  };

  private armFrameSampling(): void {
    if (!this.started) return;
    this.activeFrameUntil = this.now() + 2_000;
    this.requestFrame();
  }

  private requestFrame(): void {
    if (this.frameHandle !== undefined || !this.started || document.visibilityState !== 'visible') return;
    if (this.now() >= this.activeFrameUntil) {
      this.previousFrameAt = undefined;
      return;
    }
    this.frameHandle = requestAnimationFrame((at) => {
      this.frameHandle = undefined;
      if (this.previousFrameAt !== undefined) this.recordFrame(Math.max(0, at - this.previousFrameAt));
      this.previousFrameAt = at;
      this.requestFrame();
    });
  }
}

export class ProjectorPerfTracker {
  private startedAt?: number;
  private envelopes = 0;
  private sets = 0;
  private rehydrates = { gap: 0, digestMismatch: 0, missingAnchor: 0 };
  private flushTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly logger: PerfLogger = rlog,
    private readonly now: () => number = perfNow,
  ) {}

  start(): void {
    if (this.flushTimer || !perfLoggingEnabled()) return;
    this.flushTimer = setInterval(() => this.flushIfNeeded(), PERF_RENDERER_PROJECTOR_WINDOW_MS);
  }

  stop(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = undefined;
  }

  noteEnvelopes(count: number): void {
    if (!perfLoggingEnabled()) return;
    this.envelopes += Math.max(0, count);
    this.flushIfNeeded();
  }

  noteSet(count = 1): void {
    if (!perfLoggingEnabled()) return;
    this.sets += Math.max(0, count);
    this.flushIfNeeded();
  }

  noteRehydrate(reason: RehydrateReason): void {
    if (!perfLoggingEnabled()) return;
    this.rehydrates[reason] += 1;
    this.flushIfNeeded();
  }

  snapshot(): { envelopes: number; sets: number; rehydrates: Record<RehydrateReason, number> } {
    return { envelopes: this.envelopes, sets: this.sets, rehydrates: { ...this.rehydrates } };
  }

  private flushIfNeeded(): void {
    if (!perfLoggingEnabled()) return;
    const now = this.now();
    if (this.startedAt === undefined) this.startedAt = now;
    if (now - this.startedAt < PERF_RENDERER_PROJECTOR_WINDOW_MS) return;
    const forced = this.rehydrates.gap + this.rehydrates.digestMismatch + this.rehydrates.missingAnchor;
    const ratio = this.sets > 0 ? this.envelopes / this.sets : this.envelopes;
    if (
      this.sets >= PERF_BUDGETS['renderer.projectorStorm'].warnSetCount ||
      (this.envelopes >= PERF_BUDGETS['renderer.projectorStorm'].warnEnvelopeRatio && ratio <= 1) ||
      forced >= PERF_BUDGETS['renderer.projectorStorm'].warnRehydrateCount
    ) {
      this.logger.warn('perf.renderer', 'projector storm', {
        windowMs: now - this.startedAt,
        sets: this.sets,
        envelopes: this.envelopes,
        envelopePerSet: Math.round(ratio * 10) / 10,
        forcedRehydrates: forced,
        ...this.rehydrates,
      });
    }
    this.startedAt = now;
    this.envelopes = 0;
    this.sets = 0;
    this.rehydrates = { gap: 0, digestMismatch: 0, missingAnchor: 0 };
  }
}

export class ResidentThrashTracker {
  private evictions: number[] = [];
  private lastEvictedAt = new Map<string, number>();
  private lastWarnAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly logger: PerfLogger = rlog,
    private readonly now: () => number = perfNow,
  ) {}

  noteEvictions(sessionIds: readonly string[]): void {
    if (!perfLoggingEnabled()) return;
    const now = this.now();
    for (const id of sessionIds) this.lastEvictedAt.set(id, now);
    this.evictions.push(...sessionIds.map(() => now));
    this.evictions = this.evictions.filter((at) => now - at <= PERF_BUDGETS['renderer.residentThrash'].windowMs);
    if (this.evictions.length >= PERF_BUDGETS['renderer.residentThrash'].warnEvictions) this.warn('eviction-burst', undefined, now);
  }

  noteReload(sessionId: string): void {
    if (!perfLoggingEnabled()) return;
    const now = this.now();
    const evictedAt = this.lastEvictedAt.get(sessionId);
    if (evictedAt !== undefined && now - evictedAt <= PERF_BUDGETS['renderer.residentThrash'].reloadWithinMs) {
      this.warn('immediate-reload', sessionId, now);
    }
  }

  private warn(reason: string, sessionId: string | undefined, now: number): void {
    if (now - this.lastWarnAt < PERF_THROTTLE_MS.rendererResident) return;
    this.lastWarnAt = now;
    this.logger.warn('perf.renderer', 'resident thrash', {
      reason,
      sessionId,
      evictions60s: this.evictions.length,
    });
  }
}

export const rendererPerfMonitor = new RendererPerfMonitor();
export const projectorPerfTracker = new ProjectorPerfTracker();
export const residentThrashTracker = new ResidentThrashTracker();

let pendingSwitch: { sessionId: string; startedAt: number } | undefined;

export function markSessionSwitchStart(sessionId: string): void {
  if (!perfLoggingEnabled()) return;
  pendingSwitch = { sessionId, startedAt: perfNow() };
}

export function markSessionSwitchIpcSettled(sessionId: string): void {
  const pending = pendingSwitch;
  if (!pending || pending.sessionId !== sessionId || !perfLoggingEnabled()) return;
  pendingSwitch = undefined;
  const report = (): void => rendererPerfMonitor.recordSessionSwitch(sessionId, Math.max(0, perfNow() - pending.startedAt));
  if (document.visibilityState === 'visible') requestAnimationFrame(report);
  else setTimeout(report, 0);
}

export function startRendererPerfMonitoring(): void {
  rendererPerfMonitor.start();
  projectorPerfTracker.start();
}

function currentActiveView(): string {
  return document.querySelector('[data-chat-scroll]') ? 'session' : 'home';
}
