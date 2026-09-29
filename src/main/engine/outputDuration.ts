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
 */

import type { EngineEvent } from '@shared/types';

interface OutputClock {
  turnId: number;
  totalMs: number;
  /** 当前输出段起点（undefined = 无在流段）。取「上一个边界结束时刻」，见模块头。 */
  segmentStartedAt: number | undefined;
  /** 上一个非 LLM 区间（工具执行 / 审批等待）结束时刻 —— 新段的起点。 */
  lastBoundaryAt: number;
  lastTokenAt: number;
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
        if (!clock.toolCallIds.has(event.toolCallId)) {
          clock.toolCallIds.add(event.toolCallId);
          const now = this.now();
          this.closeSegment(clock, now);
          clock.lastBoundaryAt = now;
        } else if (event.status === 'completed' || event.status === 'failed' || event.status === 'canceled') {
          clock.lastBoundaryAt = Math.max(clock.lastBoundaryAt, this.now());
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
        }
        return event;
      }
      case 'turn.ended': {
        const measured = this.finish();
        if (measured === undefined || event.outputDurationMs !== undefined) return event;
        return { ...event, outputDurationMs: measured };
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
      segmentStartedAt: undefined,
      lastBoundaryAt: now,
      lastTokenAt: 0,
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

  private finish(): number | undefined {
    if (!this.clock) return undefined;
    this.closeSegment(this.clock);
    const total = this.clock.totalMs;
    this.clock = undefined;
    return total > 0 ? total : undefined;
  }
}
