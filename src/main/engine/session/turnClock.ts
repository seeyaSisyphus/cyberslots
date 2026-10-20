import { randomUUID } from 'node:crypto';

/** 本轮执行已流逝毫秒 + 回合身份（跨端消费侧按 id 判定「同一回合只前进不后退」）。 */
export interface TurnElapsed {
  id: string;
  ms: number;
}

export interface TurnClockHost {
  /** 会话当前是否处于活跃回合。必须复刻原判定顺序：先判会话存在，再判
   *  status==='running' || status==='awaiting' || isDispatching(sessionId)。 */
  isActiveTurn(sessionId: string): boolean;
  /** 时钟，默认 Date.now（测试可注入确定性时钟）。 */
  now?(): number;
  /** 回合身份生成器，默认 randomUUID（测试可注入确定性回合号）。 */
  newId?(): string;
}

/**
 * 本轮计时台账（手机端顶栏「执行中」胶囊的时长基准）。
 *
 * 各会话**本轮执行起点**（wall clock 毫秒）—— 时长基准（经
 * `SessionManager.turnElapsedFor` 投影为 `SessionSummary.turnElapsedMs` 已流逝
 * 毫秒；跨端绝不裸减对方时钟，契约 44）。
 *
 * 语义 = 桌面渲染层 `chatStore.ui[sessionId].turnStartedAt` 的主进程孪生：
 * 空闲→忙碌跳变盖章、回合收尾（turn.ended / 状态回落非运行态）收表。
 * 为什么不复用 `inFlightTurn`（兜底记账在途回合）：它按 turnId>0 过滤，
 * 「无回合」哨兵与 dispatching 窗口都不在册，而胶囊在那些窗口同样在显示。
 * 为什么不落盘：回合是进程内概念，重启后没有在跑的回合，落盘只会留下
 * 陈旧起点（旧值 + 新时钟 = 越界时长）。
 */
export class TurnClock {
  private readonly startedAt = new Map<string, { startedAt: number; id: string }>();
  /** 同回合「已上屏时长」单调台账（**每会话一条**，随回合开表重置）：
   *  跨端链路乱序可达，旧帧补投时不得让已跑很久的计时倒退（见 elapsed）。 */
  private readonly shownMs = new Map<string, { id: string; ms: number }>();
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly host: TurnClockHost) {
    this.now = host.now ?? (() => Date.now());
    this.newId = host.newId ?? (() => randomUUID());
  }

  /** 本轮执行已流逝毫秒 + **回合身份**（手机端顶栏「执行中」胶囊的时长基准）。
   *  无活跃回合返回 undefined = 消费侧回落「执行中」文字，绝不显示可能失真的数字。
   *
   *  为什么必须带身份 id（2026-10-06 真机报障「连上后时间跳变」）：跨端链路是
   *  **乱序可达**的 —— 断线窗口里排队的旧帧会在重连后补投，而手机端的显示值是
   *  「锚点 + 本地外推」，一个**更早**的锚点（起点更晚盖、或上一回合的残帧）落到
   *  已跑很久的画面上就是**时间倒流**。消费侧靠 id 判定「同一回合只前进不后退」，
   *  跨回合则按新起点重新起表（id 变化 = 换回合，允许回表到小值）。
   *
   *  单调性由此表自身兜底（`shownMs`）：同一回合内后取的值永不小于先取的
   *  ——即使某条路径漏了 clear 导致起点被重盖，已上屏的时长也不会倒退。 */
  elapsed(sessionId: string): TurnElapsed | undefined {
    const cur = this.startedAt.get(sessionId);
    if (!cur) return undefined;
    const ms = Math.max(0, this.now() - cur.startedAt);
    const shown = this.shownMs.get(sessionId);
    if (shown !== undefined && shown.id === cur.id && ms < shown.ms) return shown;
    const next = { id: cur.id, ms };
    this.shownMs.set(sessionId, next);
    return next;
  }

  /** 空闲→忙碌跳变盖章（同桌面渲染层 chatStore.stampTurnStart：已忙碌不重盖，
   *  否则 steer / 排队续发 / 后台续跑会把本轮起点越推越晚，时长永远从 0 起）。
   *  刻意用**本地判定**（status/dispatching，由 host.isActiveTurn 提供）而不看
   *  引擎的 turn.started：后者对同一会话会重发（工具续跑等），一重盖时长就倒退。 */
  stamp(sessionId: string): void {
    if (this.startedAt.has(sessionId)) return;
    if (!this.host.isActiveTurn(sessionId)) return;
    this.startedAt.set(sessionId, { startedAt: this.now(), id: this.newId() });
  }

  /** 回表（非运行态 / 回合收尾）：删表而非保留 —— 下一次空闲→忙碌跳变会重新
   *  盖章，陈旧起点只会造出越界时长。单调台账一并清（下一次盖章是**新**回合，
   *  允许显示值回落到小值）。 */
  clear(sessionId: string): void {
    this.startedAt.delete(sessionId);
    this.shownMs.delete(sessionId);
  }

  /** 会话删除语义：只删起点、保留已上屏台账（与 SessionManager.delete 现状
   *  逐字一致）。无起点即不再投影，残留台账不参与任何判定。 */
  forgetSession(sessionId: string): void {
    this.startedAt.delete(sessionId);
  }

  /** 进程退出语义：只清起点、保留已上屏台账（与 SessionManager.disposeAll 现状
   *  逐字一致）。退出后不再投影，台账随进程消亡。 */
  clearAll(): void {
    this.startedAt.clear();
  }
}
