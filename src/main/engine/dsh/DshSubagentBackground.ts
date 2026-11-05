import type { BackgroundLedger } from '../backgroundLedger';
import type { DshRailTasks } from './dshRailTasks';

const SUBAGENT_SETTLE_GRACE_MS = 5_000;

export class DshSubagentBackground {
  private readonly ended = new Set<string>();
  private readonly settleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly bg: BackgroundLedger,
    /** 明细台账镜像（计数与明细同批增删，契约 506）。 */
    private readonly rail: DshRailTasks,
  ) {}

  register(childId: string | undefined, title: string): void {
    // 已结算（tombstone）或**已在册**都不重复登记：旧版回执的兼容兜底可能先按
    // UUID 登记，随后迟到的 catalog 认领又会登记同一 childId —— 账本重复登记会被
    // 拒并刷日志，rail 也会重复 upsert。
    if (!childId || this.ended.has(childId) || this.bg.isAlive(childId)) return;
    this.bg.register(childId, { title });
    this.rail.subagentStart(childId, title);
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
    this.rail.subagentEnd(childId);
  }

  settleJobNotice(text: string | undefined): void {
    const jobId = /background job (\S+)\s*\(/i.exec(text ?? '')?.[1];
    if (jobId) {
      this.bg.settle({ key: jobId, onUnderflow: 'ignore' });
      this.rail.subagentEnd(jobId);
    }
  }

  rollback(): void {
    this.reset();
    this.bg.rollback();
    this.rail.reset();
  }

  dispose(): void {
    this.reset();
    this.rail.clear();
    this.bg.quietReset();
  }

  private reset(): void {
    for (const timer of this.settleTimers.values()) clearTimeout(timer);
    this.settleTimers.clear();
    this.ended.clear();
  }
}
