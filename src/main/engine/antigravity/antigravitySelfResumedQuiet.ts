/**
 * antigravitySelfResumedQuiet — 自起接续回合的「静默窗口」计时器（P3 第十八刀）。
 *
 * agy 在无 prompt 在途时会自行推送内容（后台任务完成唤醒后的接续）；适配器为它开一个
 * 合成回合承接，并靠这个计时器判断「安静够久 → 回合真的结束了」：
 *   · 到点仍有待答审批 / 提问 / 在途工具 → **重新计时**（回合没结束，只是暂时没帧）；
 *   · 到点无挂账 → 以 `background` 收尾（与引擎自起回合的统一口径一致）；
 *   · `clear()` 立刻停表（回合已被 cancel/finish 接管）。
 *
 * 计时器以工厂注入（默认真实 setTimeout/clearTimeout）：单测能用假计时器精确验证
 * 「重计一次后仍会收尾」「clear 后绝不再回调」。
 */
export interface QuietTimer {
  unref?: () => void;
}

export interface QuietScheduler {
  set: (fn: () => void, ms: number) => QuietTimer;
  clear: (timer: QuietTimer) => void;
}

const realScheduler: QuietScheduler = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

export type SelfResumedWaitOutcome = boolean | 'settle' | 'abort' | { readonly waitMs: number };

export class SelfResumedQuiet {
  private timer: QuietTimer | undefined;
  private epoch = 0;

  constructor(
    private readonly quietMs: number,
    private readonly scheduler: QuietScheduler = realScheduler,
  ) {}

  /** 重新起表：每次有帧/进入挂账都调用（旧的计时器被撤销，保证只有一个在飞）。 */
  arm(stillWaiting: () => SelfResumedWaitOutcome, onQuiet: () => void, initialDelayMs?: number): void {
    this.schedule(initialDelayMs ?? this.quietMs, stillWaiting, onQuiet);
  }

  private schedule(delayMs: number, stillWaiting: () => SelfResumedWaitOutcome, onQuiet: () => void): void {
    this.cancel();
    const token = this.epoch;
    const timer = this.scheduler.set(() => {
      // Clear/re-arm 后调度层仍可能派发上一代回调：代次不一致即直接丢弃。
      if (token !== this.epoch) return;
      this.timer = undefined;
      const decision = stillWaiting();
      if (token !== this.epoch || decision === 'abort') return;
      if (decision === true) {
        this.schedule(this.quietMs, stillWaiting, onQuiet);
        return;
      }
      if (typeof decision === 'object') {
        this.schedule(Math.max(0, decision.waitMs), stillWaiting, onQuiet);
        return;
      }
      onQuiet();
    }, delayMs);
    timer.unref?.();
    this.timer = timer;
  }

  /** 停表（回合被 finish/cancel 接管后调用）。之后旧计时器即使触发也不再回调。 */
  clear(): void {
    this.cancel();
  }

  get pending(): boolean {
    return this.timer !== undefined;
  }

  private cancel(): void {
    this.epoch += 1;
    if (this.timer !== undefined) this.scheduler.clear(this.timer);
    this.timer = undefined;
  }
}
