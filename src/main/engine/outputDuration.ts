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
 */

import type { EngineEvent } from '@shared/types';

interface OutputClock {
  turnId: number;
  totalMs: number;
  segmentStartedAt: number;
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
        if (!clock.segmentStartedAt) clock.segmentStartedAt = now;
        if (event.text) clock.lastTokenAt = Math.max(clock.lastTokenAt, now);
        // opencode reports the real reasoning interval in thinking.delta
        // (SSE snapshots often arrive in one burst, so local wall time is
        // useless for that segment). Use the reported end when available.
        if (durationMs != null && durationMs > 0) {
          clock.lastTokenAt = Math.max(clock.lastTokenAt, clock.segmentStartedAt + durationMs);
        }
        return event;
      }
      case 'tool.upsert': {
        const clock = this.matchingClock(event.turnId);
        if (!clock) return event;
        // First sighting of a tool call = the previous LLM output segment has
        // finished. Subsequent updates (progress / terminal status) must not
        // split a still-flowing text stream.
        if (!clock.toolCallIds.has(event.toolCallId)) {
          clock.toolCallIds.add(event.toolCallId);
          this.closeSegment(clock, this.now());
        }
        return event;
      }
      case 'permission.request': {
        const clock = this.matchingClock(event.turnId);
        if (!clock) return event;
        if (!clock.permissionIds.has(event.requestId)) {
          clock.permissionIds.add(event.requestId);
          this.closeSegment(clock, this.now());
        }
        return event;
      }
      case 'plan.update': {
        const clock = this.matchingClock(event.turnId);
        if (clock) this.closeSegment(clock, this.now());
        return event;
      }
      case 'usage.update': {
        // Several engines emit usage.update at LLM-call boundaries
        // (opencode step-finish, dsh usage chunk, codex tokenUsage/updated).
        const clock = this.matchingClock((event as { turnId?: number }).turnId);
        if (clock) this.closeSegment(clock, this.now());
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
    this.clock = {
      turnId,
      totalMs: 0,
      segmentStartedAt: 0,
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
    if (!clock.segmentStartedAt) return;
    const end = Math.max(clock.segmentStartedAt, clock.lastTokenAt, endAt ?? 0);
    if (end > clock.segmentStartedAt) clock.totalMs += end - clock.segmentStartedAt;
    clock.segmentStartedAt = 0;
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
