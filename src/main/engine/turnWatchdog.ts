/**
 * turnWatchdog — 回合活性看门狗（codex / omp / kimi ACP+KAP / opencode 共用；
 * claude 用其内联同款实现，见 ClaudeAdapter.armTurnWatchdog）。
 *
 * stdio/HTTP 长连接引擎没有外部真源可查回合死活，唯一可观测信号是「还吐不
 * 吐事件」：回合开始 arm()，每条协议事件 feed() 重排，连续 N 分钟零事件判
 * 僵死 —— 先 onFire() 报错 + 尽力 interrupt 唤回，宽限 TURN_WATCHDOG_KILL_GRACE_MS
 * 内回合仍不收尾则 onKill() 强杀进程（各适配器保证下次 prompt 自动恢复、
 * 上下文不丢）。火灾后若活性恢复（假僵死），feed() 取消待发的强杀并重排。
 * 等待用户输入（AskUserQuestion/权限卡/计划审批）时 pause() 挂起：挂起期间
 * 的迟到协议事件（usage 回声/状态更新等）不再重排倒计时，否则一条杂讯就会
 * 把「等用户」重新变成「30 分钟判僵死」。
 *
 * **正交在途判据（契约 247，2026-10-03 dsh workflow 误杀实证）**：墙钟静默
 * 与「真僵死」在事件流上完全同形 —— 前台工具长执行（tool_use 已发、result
 * 未回）同样零协议帧。仅凭静默判死会把合法长任务杀掉（dsh workflow 扇出
 * 4 子代理、父回合阻塞等 `run.result`，30 分钟零事件被误判僵死、发
 * session/cancel，workflow 工具 exec.signal 桥接 run.cancel() → 非 completed
 * 一律 throw → 整场 run 作废）。故除墙钟外必须并列**在途工具账**：调用方在
 * 工具派发时 `holdTool(callId)`、结果到达时 `releaseTool(callId)`（**必须钉在
 * 一切早退分支之前且无条件**，否则 id 永久泄漏 → 守卫永久让位 → 回合收尾悬挂）。
 * 在途非空时静默到期**不判死**，改以 `yieldMs`（默认 5 分钟）重排继续等；
 * 同时用 `maxHoldMs`（默认 6 小时）作**绝对上界**兜底 —— 工具账泄漏或工具真
 * 僵死时仍有尽头，绝不无限让位。上界按「**本段**在途的墙钟」计（账清空即归零，
 * 下一段重新起算），与 `feed()` 重排解耦；`pause()` 期间的挂起时长不计入
 * （resume 时把起点前移等长时长，等用户绝不消耗让位预算）。
 */

/** 默认无活动分钟数（settings.engineTurnTimeoutMin 覆盖；0 = 关）。 */
export const DEFAULT_TURN_WATCHDOG_MIN = 30;
/** 火灾后的 interrupt 宽限：唤得回回合正常收尾，唤不回杀进程。 */
export const TURN_WATCHDOG_KILL_GRACE_MS = 15_000;
/** 在途工具让位重排间隔（契约 247）：静默到期但有在途工具账时不判死，按此重排续等。 */
export const TURN_WATCHDOG_YIELD_MS = 5 * 60_000;
/** 在途让位的**绝对上界**（契约 247）：自首次在途起的墙钟上限，超过即照常火灾 ——
 *  工具账泄漏/工具真僵死时仍有尽头，绝不无限让位。6 小时覆盖 workflow 级长编排。 */
export const TURN_WATCHDOG_MAX_HOLD_MS = 6 * 60 * 60_000;

export class TurnWatchdog {
  private timer: NodeJS.Timeout | undefined;
  private killTimer: NodeJS.Timeout | undefined;
  private armed = false;
  /** 等待用户输入中：feed 空转不重排，直到 resume()/disarm()。 */
  private paused = false;
  /** 在途工具账（契约 247）：callId 集合；非空时静默到期改让位重排，不判死。 */
  private readonly inFlightTools = new Set<string>();
  /** 首次进入「有在途工具」的墙钟（绝对上界的起点；账清空即归零）。 */
  private heldSinceMs: number | undefined;
  /** 进入 pause 的墙钟：恢复时把 heldSinceMs 前移同样时长 —— 等用户期间**不消耗**
   *  让位预算（pause 的语义是「等用户期间绝不火灾」，不能因挂起太久而一恢复就判死）。 */
  private pausedAtMs: number | undefined;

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

  /** 回合开始武装（同时解除上一回合可能残留的挂起态）。 */
  arm(): void {
    this.armed = true;
    this.paused = false;
    // 新回合清上一回合的在途账（迟到 result 不会再 release 旧 id，留着会永久让位）。
    this.inFlightTools.clear();
    this.heldSinceMs = undefined;
    this.pausedAtMs = undefined;
    this.rearm();
  }

  /** 协议活性：未武装（回合外/已关闭）不重排；pause 挂起中（等用户输入）
   *  空转不重排；火灾后活性恢复 = 假僵死，取消待发强杀。 */
  feed(): void {
    if (!this.armed) return;
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = undefined;
    }
    if (this.paused) return;
    this.rearm();
  }

  /** 工具派发入账（契约 247 正交在途判据）：该调用在途期间静默不判死。 */
  holdTool(callId: string): void {
    if (!this.armed) return;
    if (this.inFlightTools.size === 0) this.heldSinceMs = Date.now();
    this.inFlightTools.add(callId);
  }

  /** 工具结算出账。**必须钉在一切早退分支之前且无条件** —— 漏一次出账即永久
   *  让位（直到 arm/disarm 或绝对上界）。 */
  releaseTool(callId: string): void {
    if (this.inFlightTools.delete(callId) && this.inFlightTools.size === 0) {
      this.heldSinceMs = undefined;
    }
  }

  /** 在途工具数（测试/诊断用）。 */
  inFlightCount(): number {
    return this.inFlightTools.size;
  }

  /** 回合收尾 / dispose 撤防（含火灾后的强杀宽限计时）。 */
  disarm(): void {
    this.armed = false;
    this.paused = false;
    this.inFlightTools.clear();
    this.heldSinceMs = undefined;
    this.pausedAtMs = undefined;
    if (this.timer) clearTimeout(this.timer);
    if (this.killTimer) clearTimeout(this.killTimer);
    this.timer = undefined;
    this.killTimer = undefined;
  }

  /** 等待用户输入（AskUserQuestion/权限卡/计划审批）时暂停计时：清表不撤防，
   *  armed 保持 true —— 等用户期间零事件不算超时、绝不火灾；期间的迟到协议
   *  事件（usage 回声/状态更新等）也不再重启倒计时（feed 空转）。用户应答后
   *  resume() 恢复计时（各适配器所有应答/自动放行路径都汇经 answerPermission
   *  → resume()，挂起不会被漏解）。 */
  pause(): void {
    if (!this.armed) return;
    // 重复 pause 幂等：已挂起时**不得覆盖起点**，否则 [上一次 pause, 本次 pause) 这段
    // 同样是「等用户」的时间会漏冻结（审核逮出：dsh 同回合有审批/提问两处 pause 调用点）。
    if (this.paused) return;
    this.paused = true;
    // 记录挂起起点：resume 时把 heldSinceMs 前移等长时长，等用户期间不消耗让位预算。
    this.pausedAtMs = Date.now();
    if (this.timer) clearTimeout(this.timer);
    if (this.killTimer) clearTimeout(this.killTimer);
    this.timer = undefined;
    this.killTimer = undefined;
  }

  /** 用户应答后恢复计时：解除挂起并从零重排。 */
  resume(): void {
    if (!this.armed) return;
    this.paused = false;
    // 冻结让位预算（否则挂起 > maxHold 后一恢复就立刻判死，与 pause 语义相反）：
    //   · 起点**早于**挂起（pause 前就在途）→ 前移「本次挂起时长」，挂起不消耗预算；
    //   · 起点**落在挂起窗口内**（pause 期间新入账）→ 该段自**恢复时刻**起算，绝不
    //     叠加挂起时长（否则 heldFor 变负、上界被延长最多一个挂起时长 —— 审核逮出）。
    if (this.pausedAtMs !== undefined && this.heldSinceMs !== undefined) {
      this.heldSinceMs =
        this.heldSinceMs <= this.pausedAtMs
          ? this.heldSinceMs + (Date.now() - this.pausedAtMs)
          : Date.now();
    }
    this.pausedAtMs = undefined;
    this.rearm();
  }

  private rearm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const min = this.minutes();
    if (min <= 0) {
      this.armed = false;
      return;
    }
    // 在途工具让位（契约 247）：静默窗口到期时若仍有工具在途，**不判死** ——
    // 按 yieldMs 重排继续等（前台工具长执行与真僵死在事件流上同形，单维静默必误杀）。
    // 绝对上界（自首次在途起的墙钟）到顶即放行火灾，防账泄漏/工具真僵死时无限让位。
    const onDeadline = (): void => {
      if (this.inFlightTools.size > 0) {
        const heldFor = this.heldSinceMs === undefined ? 0 : Date.now() - this.heldSinceMs;
        if (heldFor < TURN_WATCHDOG_MAX_HOLD_MS) {
          this.timer = setTimeout(
            onDeadline,
            Math.min(TURN_WATCHDOG_YIELD_MS, TURN_WATCHDOG_MAX_HOLD_MS - heldFor),
          );
          this.timer.unref?.();
          return;
        }
      }
      this.fire(min);
    };
    this.timer = setTimeout(onDeadline, min * 60_000);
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
