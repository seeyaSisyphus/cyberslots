/**
 * TurnOutputDurationTracker — measures the wall-clock time during which the
 * LLM is actually emitting output tokens.
 *
 * t/s under an AI answer should use outputTokens / outputDurationMs, not
 * outputTokens / turnDurationMs. The latter includes prompt-to-first-token
 * latency, tool execution and approval waits; the former only accumulates
 * intervals that contain text/thinking deltas.
 *
 * A turn may contain several LLM calls (tool loops). Each tool/permission/
 * usage boundary closes the current output segment; the next text/thinking
 * delta starts a new one. tool.upsert progress updates for an existing card
 * must NOT close the segment: kimi emits background-tool progress while the
 * main text stream is still flowing (see chatStore.foldMessage).
 *
 * **Why a segment opens at the boundary, not at the first delta** (2026-09-24):
 * some engines deliver a call's whole output in one burst at the *end* of
 * generation (omp 18.1.18 实测：一个 437 字符 thinking 块 durationMs=97ms，
 * 该回合 10 次 API 调用共 73.5s，而 tracker 只量到 939ms）。以「首个 delta
 * 到达」为段起点会把整段生成时间量成 ~0，分母塌缩 ⇒ t/s 虚高数十倍
 * （实测 2829 tokens / 939ms = 3012.8 t/s，同一回合按调用区间只有 ~47 t/s）。
 * 段起点改取「上一个边界结束时刻」（工具完成 / 审批答复 / 回合起跑 / 上一段
 * 收尾），于是：
 *   · 突发投递：lastTokenAt ≈ 该次调用结束 ⇒ 段长 = 调用全时长（含 TTFT）；
 *   · 渐进流式：段长同样 = 调用全时长。
 * 两种投递形态同一口径，且**只会把分母变大**（率更保守），不会再造虚高。
 *
 * **纯工具调用（无文本/思考）的 LLM 调用也必须计时**（2026-10-06）：omp + gemini-3.8-flash
 * 的工具循环里，绝大多数 API 调用只产出 tool_call（思考被引擎隐藏，没有任何
 * text/thinking delta）。旧口径只在 delta 上开段 ⇒ 这些调用的耗时一律为 0，
 * 而它们的输出 token（工具入参）仍计入分子：实测 34 次调用 / 170s 回合 / 7856
 * tokens，分母只量到 7.7s ⇒ 1022 t/s；整回合统计行曾显示 3000.7 t/s
 * （↓1.24M / 131m）。现在：某次调用若在「首次见到其工具卡」时尚未开过段，则
 * 该调用区间（上一边界 → 此刻）整段计入；并行多工具只记一次。
 *
 * **工具卡状态参与记账**（2026-10-08）：单帧即终态的卡（claude / kimi 压缩行、
 * 失败收尾帧）按「首见」入账后立即把记账位交还给下一次调用（它不会再有后续帧，
 * 残留记账位会把下一次纯工具调用整段漏掉）；同一卡的迟到重复终态帧不得推进
 * 边界（否则下一次调用的区间被截短、率虚高）；边界取所有已收终态时刻的**最大
 * 值**，并行工具因此自然落在最后一个收终态的时刻。
 *
 * **无终态帧的卡**（2026-10-09）：子代理卡跨回合在引擎侧继续跑，折叠侧只在回合收尾
 * 兜底收敛（messageFold 的 turn.ended 分支），tracker 永远拿不到终态帧。这类卡的
 * **过程帧**把边界推进到帧时刻 —— 否则边界停在「首见」时刻，下一次 LLM 调用的段起点
 * 被回拨到工具首见，整段工具执行漏进 t/s 分母（率被系统性压低，M2 复现）。
 * 例外：`content.background` 的后台卡（后台命令 / 后台子代理）不阻塞 LLM，其进度帧
 * 不推进边界（否则下一次调用的区间被截短、率虚高）。
 */

/**
 * Subagent usage accounting (2026-10-15, opencode v2 t/s bug fix):
 * Opencode v2 merges subagent tokens into parent turn's usage, but the tracker's segment
 * logic only measures the parent session's own text/thinking deltas. Result: subagent
 * execution time is excluded from denominator while their tokens are in numerator, causing
 * inflated t/s (e.g., 161k tokens / 157s = 1027 t/s instead of realistic ~100-150 t/s).
 *
 * Fix: Add cumulativeSubagentMs field to track total subagent generation time emitted by
 * adapters via a new event type 'usage.subagent-duration' at step boundaries. The adapter
 * must sum up all step intervals that produced output tokens and report them back to the
 * tracker at turn.ended. The tracker adds this to outputDurationMs at finish().
 *
 * 2026-10-16（契约 412 扩面）：`finish()` 同时把纯派生流时长单列透出为
 * `subagentMs` → turn.ended/turn_end 的 `subagentDurationMs`。`outputDurationMs`
 * 语义不变（= 父级输出流 + 派生流，单回合 tip 零回归）；会话用量面板的
 * 「LLM 耗时 / 生成速率」分母改由 `genMs = llmMs + ΣsubagentDurationMs(+台账/赛马)`
 * 承担（见 @shared/usageSummary）——面板**不消费** `outputDurationMs`（其含主线
 * 时长，会与 llmMs 双计）。
 */

import type { EngineEvent } from '@shared/types';

interface OutputClock {
  turnId: number;
  totalMs: number;
  /** Cumulative time from all subagent steps that contributed to this turn's usage. */
  cumulativeSubagentMs: number;
  /** 当前输出段起点（undefined = 无在流段）。取「上一个边界结束时刻」，见模块头。 */
  segmentStartedAt: number | undefined;
  /** 上一个非 LLM 区间（工具执行 / 审批等待）结束时刻 —— 新段的起点。 */
  lastBoundaryAt: number;
  lastTokenAt: number;
  /** 自上一个边界起，当前这次 LLM 调用的耗时是否已入账（delta 开段 / 工具卡首见）。 */
  callAccounted: boolean;
  /** 已收终态的工具卡（去重迟到重复帧；边界取终态时刻的最大值）。 */
  readonly settledToolIds: Set<string>;
  readonly toolCallIds: Set<string>;
  readonly permissionIds: Set<string>;
}

export class TurnOutputDurationTracker {
  private clock: OutputClock | undefined;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /**
   * Observe one engine event. Returns the same event, except for turn.ended
   * where the measured output duration is attached as `outputDurationMs`
   * (adapter-provided values, when present, are left untouched).
   */
  observe(event: EngineEvent): EngineEvent {
    switch (event.type) {
      case 'turn.started':
        this.reset(event.turnId);
        return event;
      case 'text.delta':
      case 'thinking.delta': {
        if (event.turnId <= 0) return event;
        if (!this.clock || this.clock.turnId !== event.turnId) this.reset(event.turnId);
        const clock = this.clock!;
        const now = this.now();
        const durationMs = event.type === 'thinking.delta' ? event.durationMs : undefined;
        if (!event.text && !durationMs) return event;
        // 段起点 = 上一个边界结束时刻（不是首个 delta 到达时刻）：突发投递下
        // 后者会把整段生成量成 ~0，见模块头。
        if (clock.segmentStartedAt === undefined) clock.segmentStartedAt = clock.lastBoundaryAt;
        clock.callAccounted = true;
        if (event.text) clock.lastTokenAt = Math.max(clock.lastTokenAt, now);
        // opencode reports the real reasoning interval in thinking.delta
        // (SSE snapshots often arrive in one burst, so local wall time is
        // useless for that segment). Use the reported end when available.
        if (durationMs != null && durationMs > 0 && clock.segmentStartedAt !== undefined) {
          clock.lastTokenAt = Math.max(clock.lastTokenAt, clock.segmentStartedAt + durationMs);
        }
        return event;
      }
      case 'tool.upsert': {
        const clock = this.matchingClock(event.turnId);
        if (!clock) return event;
        // First sighting of a tool call = the previous LLM output segment has
        // finished. Subsequent updates (progress / terminal status) must not
        // split a still-flowing text stream — but the tool's *completion* is
        // when the engine becomes free to start the next LLM call, so it sets
        // the boundary a later segment opens from.
        const terminal = event.status === 'completed' || event.status === 'failed' || event.status === 'canceled';
        if (!clock.toolCallIds.has(event.toolCallId)) {
          clock.toolCallIds.add(event.toolCallId);
          const now = this.now();
          if (clock.segmentStartedAt !== undefined) {
            this.closeSegment(clock, now);
          } else if (!clock.callAccounted && now > clock.lastBoundaryAt) {
            // 纯工具调用：没有任何 delta，调用区间 = 上一边界 → 工具卡首见。
            // callAccounted 守卫使同一次调用的并行多工具只记一次。
            clock.totalMs += now - clock.lastBoundaryAt;
          }
          clock.callAccounted = true;
          clock.lastBoundaryAt = now;
          if (terminal) {
            // 单帧即终态的卡（claude / kimi 压缩行、失败收尾帧）不会再有后续
            // 帧：此刻即下一次 LLM 调用的起点，立即置位而非等未来帧 —— 否则
            // callAccounted 残留会把下一次纯工具调用整段漏掉。
            clock.settledToolIds.add(event.toolCallId);
            clock.callAccounted = false;
          }
        } else if (!clock.settledToolIds.has(event.toolCallId)) {
          const now = this.now();
          if (terminal) {
            clock.settledToolIds.add(event.toolCallId);
            // 终态 = 引擎可开始下一次调用；并行工具靠 max 自然落在**最后一个**
            // 收终态的时刻。同一卡的迟到重复终态帧（已 settled）整体跳过 ——
            // 否则边界被顶到重复帧时刻，下一次调用的区间被截短、率虚高。
            clock.lastBoundaryAt = Math.max(clock.lastBoundaryAt, now);
            clock.callAccounted = false;
          } else if (event.content?.background !== true) {
            // 未收终态的过程帧 = 「该工具此刻仍在跑」的最新证据，边界随之推进
            // （2026-10-09）：无终态帧的卡（子代理卡，或只由折叠在回合收尾兜底
            // 收敛的卡）否则会把边界留在**首见**时刻 —— 下一次 LLM 调用的段起点
            // 被回拨到工具首见，整段工具执行漏进 t/s 分母（率被系统性压低）。
            // 后台卡（content.background：后台命令 / 后台子代理）不阻塞 LLM，其
            // 进度帧不构成调用起点证据，不推进（否则下一次调用的区间被截短、率虚高）。
            clock.lastBoundaryAt = Math.max(clock.lastBoundaryAt, now);
          }
        }
        return event;
      }
      case 'permission.request': {
        const clock = this.matchingClock(event.turnId);
        if (!clock) return event;
        if (!clock.permissionIds.has(event.requestId)) {
          clock.permissionIds.add(event.requestId);
          const now = this.now();
          this.closeSegment(clock, now);
          clock.lastBoundaryAt = now;
          // 发起审批的那次调用已结束（段已收）：下一次调用要等答复后才开始，
          // 记账位在此交还 —— 否则审批后的纯工具调用会因 callAccounted 残留
          // 被整段漏掉。
          clock.callAccounted = false;
        }
        return event;
      }
      case 'permission.resolved': {
        // 审批答复 = 非 LLM 区间结束（下一次调用从这里起算）。事件不带 turnId，
        // 按 requestId 归属到已知的审批回合。
        const clock = this.clock;
        if (clock?.permissionIds.has(event.requestId)) {
          clock.lastBoundaryAt = Math.max(clock.lastBoundaryAt, this.now());
        }
        return event;
      }
      case 'plan.update': {
        const clock = this.matchingClock(event.turnId);
        if (clock) {
          const now = this.now();
          this.closeSegment(clock, now);
          clock.lastBoundaryAt = now;
          clock.callAccounted = false;
        }
        return event;
      }
      case 'usage.update': {
        // Several engines emit usage.update at LLM-call boundaries
        // (opencode step-finish, dsh usage chunk, codex tokenUsage/updated).
        const clock = this.matchingClock((event as { turnId?: number }).turnId);
        if (clock) {
          const now = this.now();
          this.closeSegment(clock, now);
          clock.lastBoundaryAt = now;
          clock.callAccounted = false;
        }
        return event;
      }
      case 'turn.ended': {
        const measured = this.finish();
        if (measured === undefined) return event;
        // 派生流时长单列透出（>0 才带）：面板 genMs 口径的消息通道来源。
        const sub = measured.subagentMs > 0 ? { subagentDurationMs: measured.subagentMs } : undefined;
        if (event.outputDurationMs !== undefined) return { ...event, ...sub };
        return { ...event, outputDurationMs: measured.outputDurationMs, ...sub };
      }
      default:
        return event;
    }
  }

  private matchingClock(turnId: number | undefined): OutputClock | undefined {
    if (!this.clock) return undefined;
    if (turnId !== undefined && turnId !== this.clock.turnId) return undefined;
    return this.clock;
  }

  private reset(turnId: number): void {
    const now = this.now();
    this.clock = {
      turnId,
      totalMs: 0,
      cumulativeSubagentMs: 0,
      segmentStartedAt: undefined,
      lastBoundaryAt: now,
      lastTokenAt: 0,
      callAccounted: false,
      settledToolIds: new Set(),
      toolCallIds: new Set(),
      permissionIds: new Set(),
    };
  }

  /**
   * @param endAt segment end timestamp. Omitted = end at the last token
   * (turn.ended post-processing must not enter the t/s denominator).
   * Explicit boundary events use their own arrival time so a single-burst
   * delta followed by a tool/permission boundary still has a measurable
   * segment.
   */
  private closeSegment(clock: OutputClock, endAt?: number): void {
    const start = clock.segmentStartedAt;
    if (start === undefined) return;
    const end = Math.max(start, clock.lastTokenAt, endAt ?? 0);
    if (end > start) clock.totalMs += end - start;
    clock.segmentStartedAt = undefined;
    clock.lastTokenAt = 0;
  }

  observeUsageSubagentDuration(event: Extract<EngineEvent, { type: 'usage.subagent-duration' }>): void {
    const clock = this.clock;
    if (!clock) return;
    if (event.turnId !== undefined && event.turnId !== clock.turnId) return;
    // Sum all subagent duration contributions for fairer denominator
    clock.cumulativeSubagentMs += event.durationMs;
  }

  /** 收尾测量：`outputDurationMs` 语义不变（父级输出流 + 派生流，tip 口径），
   *  `subagentMs` 是纯派生流时长的单列透出（面板 genMs 用，互不双计）。 */
  private finish(): { outputDurationMs: number; subagentMs: number } | undefined {
    if (!this.clock) return undefined;
    this.closeSegment(this.clock);
    const subagentMs = this.clock.cumulativeSubagentMs;
    const total = this.clock.totalMs + subagentMs;
    this.clock = undefined;
    return total > 0 ? { outputDurationMs: total, subagentMs } : undefined;
  }
}
