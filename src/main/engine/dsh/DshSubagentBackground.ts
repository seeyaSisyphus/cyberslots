import type { BackgroundLedger } from '../backgroundLedger';

const SUBAGENT_SETTLE_GRACE_MS = 5_000;

export class DshSubagentBackground {
  private readonly ended = new Set<string>();
  private readonly settleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly bg: BackgroundLedger) {}

  register(childId: string | undefined, title: string): void {
    if (!childId || this.ended.has(childId)) return;
    this.bg.register(childId, { title });
  }

  onTurnBoundary(childId: string, kind: string): void {
    if (kind === 'turnStart') this.resume(childId);
    if (kind === 'turnEnd') this.deferSettle(childId);
  }

  private resume(childId: string): void {
    const timer = this.settleTimers.get(childId);
    if (timer) clearTimeout(timer);
    this.settleTimers.delete(childId);
    this.ended.delete(childId);
  }

  private deferSettle(childId: string): void {
    this.ended.add(childId);
    if (this.settleTimers.has(childId)) return;
    const timer = setTimeout(() => {
      this.settleTimers.delete(childId);
      this.settle(childId);
    }, SUBAGENT_SETTLE_GRACE_MS);
    timer.unref?.();
    this.settleTimers.set(childId, timer);
  }

  settle(childId: string | undefined): void {
    if (!childId) return;
    this.resume(childId);
    this.ended.add(childId);
    const settled = this.bg.settle({ key: childId, onUnderflow: 'ignore', expectContinuation: false });
    if (settled) this.ended.delete(childId);
  }

  settleJobNotice(text: string | undefined): void {
    const jobId = /background job (\S+)\s*\(/i.exec(text ?? '')?.[1];
    if (jobId) this.bg.settle({ key: jobId, onUnderflow: 'ignore' });
  }

  rollback(): void {
    this.reset();
    this.bg.rollback();
  }

  dispose(): void {
    this.reset();
    this.bg.quietReset();
  }

  private reset(): void {
    for (const timer of this.settleTimers.values()) clearTimeout(timer);
    this.settleTimers.clear();
    this.ended.clear();
  }
}
