/**
 * turnWatchdog — 回合活性看门狗（codex / omp / kimi ACP+KAP / opencode 共用；
 * claude 用其内联同款实现，见 ClaudeAdapter.armTurnWatchdog）。
 *
 * stdio/HTTP 长连接引擎没有外部真源可查回合死活，唯一可观测信号是「还吐不
 * 吐事件」：回合开始 arm()，每条协议事件 feed() 重排，连续 N 分钟零事件判
 * 僵死 —— 先 onFire() 报错 + 尽力 interrupt 唤回，宽限 TURN_WATCHDOG_KILL_GRACE_MS
 * 内回合仍不收尾则 onKill() 强杀进程（各适配器保证下次 prompt 自动恢复、
 * 上下文不丢）。火灾后若活性恢复（假僵死），feed() 取消待发的强杀并重排。
 */

/** 默认无活动分钟数（settings.engineTurnTimeoutMin 覆盖；0 = 关）。 */
export const DEFAULT_TURN_WATCHDOG_MIN = 30;
/** 火灾后的 interrupt 宽限：唤得回回合正常收尾，唤不回杀进程。 */
export const TURN_WATCHDOG_KILL_GRACE_MS = 15_000;

export class TurnWatchdog {
  private timer: NodeJS.Timeout | undefined;
  private killTimer: NodeJS.Timeout | undefined;
  private armed = false;

  /**
   * @param minutes 当前生效分钟数（每次重排重读；<=0 = 关闭）。
   * @param onFire 火灾回调：报错 + 尽力 interrupt（实现方保证 fire-and-forget、不抛）。
   * @param onKill 宽限期满回调：强杀进程（实现方先判回合仍在跑再动手）。
   */
  constructor(
    private readonly minutes: () => number,
    private readonly onFire: (min: number) => void,
    private readonly onKill: () => void,
  ) {}

  /** 回合开始武装。 */
  arm(): void {
    this.armed = true;
    this.rearm();
  }

  /** 协议活性：未武装（回合外/已关闭）不重排；火灾后活性恢复 = 假僵死，取消强杀。 */
  feed(): void {
    if (!this.armed) return;
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = undefined;
    }
    this.rearm();
  }

  /** 回合收尾 / dispose 撤防（含火灾后的强杀宽限计时）。 */
  disarm(): void {
    this.armed = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.killTimer) clearTimeout(this.killTimer);
    this.timer = undefined;
    this.killTimer = undefined;
  }

  private rearm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const min = this.minutes();
    if (min <= 0) {
      this.armed = false;
      return;
    }
    this.timer = setTimeout(() => this.fire(min), min * 60_000);
    this.timer.unref?.();
  }

  private fire(min: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.onFire(min);
    this.killTimer = setTimeout(() => {
      this.killTimer = undefined;
      this.onKill();
    }, TURN_WATCHDOG_KILL_GRACE_MS);
    this.killTimer.unref?.();
  }
}
