/**
 * childActivity — 子代理运行态活跃追踪与中断/超时部分正文抢救纯辅助。
 *
 * 从 `ChildRunner.ts` 下沉以控制主执行器分支预算，并确保流式进度与转录抢救口径单一。
 */

import { isEngineBookkeepingText, isFenceOnlyText } from '@shared/mdFence';
import type { EngineEvent, SubagentTranscriptEntry } from '@shared/types';
import type { XAgentLiveProgress, XAgentTaskStatus } from '@shared/xagent';
import { isXAgentActiveStatus } from '@shared/xagentStateMachine';

export interface ChildLiveActivityState {
  phase: string;
  outputChars: number;
  thinkingChars: number;
  lastActivityAt: number;
  openToolIds: Set<string>;
}

const MAX_PHASE_TOOL_NAME_LEN = 48;

export function createChildLiveActivity(now = Date.now(), phase = 'spawning'): ChildLiveActivityState {
  return {
    phase,
    outputChars: 0,
    thinkingChars: 0,
    lastActivityAt: now,
    openToolIds: new Set<string>(),
  };
}

export function isTurnTranscriptResetEvent(event: EngineEvent, sawTurnOpen: boolean): boolean {
  if (event.type === 'plan.document') return true;
  return (
    sawTurnOpen &&
    ((event.type === 'text.delta' && event.text.length > 0) ||
      (event.type === 'tool.upsert' &&
        event.toolKind !== 'compact' &&
        (event.status === 'pending' || event.status === 'in_progress')))
  );
}

/** 对齐 SessionManager `turnOpen` 状态机（含 `turn.ended` 清除）：防止 `turn.started → turn.ended` 后晚到裸正文/隐式工具回合绕过旧基线掩码。 */
export function updateTurnResetTracking(
  state: { sawTurnOpen?: boolean; sawTurnTranscriptReset?: boolean },
  event: EngineEvent,
): void {
  if (event.type === 'turn.started') {
    state.sawTurnOpen = true;
    return;
  }
  if (event.type === 'turn.ended') {
    state.sawTurnOpen = false;
    return;
  }
  if (!state.sawTurnTranscriptReset && isTurnTranscriptResetEvent(event, !!state.sawTurnOpen)) {
    state.sawTurnTranscriptReset = true;
  }
}

/** 在节流门外以 O(1) 维护活跃阶段与累计字符数，避免 1.2s 节流窗吞掉阶段跃迁。 */
export function recordChildActivityEvent(
  state: ChildLiveActivityState,
  event: EngineEvent,
  now = Date.now(),
): void {
  if (event.type === 'text.delta') {
    state.phase = 'writing';
    state.outputChars += event.text.length;
    state.lastActivityAt = now;
    return;
  }
  if (event.type === 'thinking.delta') {
    state.phase = 'thinking';
    state.thinkingChars += event.text.length;
    state.lastActivityAt = now;
    return;
  }
  if (event.type === 'tool.upsert') {
    state.lastActivityAt = now;
    const terminal = event.status === 'completed' || event.status === 'failed' || event.status === 'canceled';
    if (terminal) {
      state.openToolIds.delete(event.toolCallId);
      if (state.openToolIds.size === 0 && state.phase.startsWith('tool')) {
        state.phase = 'running';
      }
      return;
    }
    state.openToolIds.add(event.toolCallId);
    const cleanName = typeof event.toolName === 'string' ? event.toolName.trim().slice(0, MAX_PHASE_TOOL_NAME_LEN) : '';
    state.phase = cleanName ? `tool:${cleanName}` : 'tool';
    return;
  }
  if (event.type === 'turn.started' || (event.type === 'session.status' && event.status === 'running')) {
    if (state.phase === 'spawning') state.phase = 'running';
    state.lastActivityAt = now;
    return;
  }
  if (event.type === 'permission.request' || event.type === 'permission.resolved') {
    state.lastActivityAt = now;
  }
}

export function touchChildLiveActivity(state: ChildLiveActivityState, now = Date.now(), nextPhase?: string): void {
  if (nextPhase) state.phase = nextPhase;
  state.lastActivityAt = now;
}

export function buildChildLiveProgress(
  state: ChildLiveActivityState | undefined,
  taskStatus: XAgentTaskStatus,
  settled: boolean,
  toolCallCount: number,
  now = Date.now(),
): XAgentLiveProgress | undefined {
  if (!state || settled || !isXAgentActiveStatus(taskStatus)) return undefined;
  return {
    phase: taskStatus === 'awaiting_approval' ? 'awaiting_approval' : state.phase,
    toolCallCount,
    outputChars: state.outputChars,
    thinkingChars: state.thinkingChars,
    lastActivityAt: state.lastActivityAt,
    idleMs: Math.max(0, now - state.lastActivityAt),
  };
}

export function resolveChildTranscriptWithMaskInfo(opts: {
  raw: string | undefined;
  baseline: string | undefined;
  sawTurnReset: boolean;
  reusedChild?: boolean;
}): { text: string; masked: boolean } {
  if (opts.reusedChild && opts.baseline === undefined) return { text: '', masked: true };
  const trimmed = typeof opts.raw === 'string' ? opts.raw.trim() : '';
  if (!trimmed) return { text: '', masked: false };
  if (!opts.sawTurnReset && opts.baseline && trimmed === opts.baseline) {
    return { text: '', masked: true };
  }
  return { text: trimmed, masked: false };
}

export function sanitizeTranscriptSample(
  raw: string | undefined,
  baseline: string | undefined,
  sawTurnReset: boolean,
  reusedChild = false,
): string {
  return resolveChildTranscriptWithMaskInfo({ raw, baseline, sawTurnReset, reusedChild }).text;
}

export function resolveEffectiveChildTranscript(opts: {
  childSessionId: string | undefined;
  parentClosed: boolean;
  hasSession: (sessionId: string) => boolean;
  readTranscript: (sessionId: string) => string | undefined;
  baseline: string | undefined;
  sawTurnReset: boolean;
  reusedChild: boolean;
  streamTranscript?: readonly SubagentTranscriptEntry[];
  fallbackToStreamOnMask?: boolean;
}): string {
  const { childSessionId, parentClosed } = opts;
  if (!childSessionId || parentClosed || !opts.hasSession(childSessionId)) return '';
  try {
    const resolved = resolveChildTranscriptWithMaskInfo({
      raw: opts.readTranscript(childSessionId),
      baseline: opts.baseline,
      sawTurnReset: opts.sawTurnReset,
      reusedChild: opts.reusedChild,
    });
    if (!resolved.text && resolved.masked && opts.fallbackToStreamOnMask) {
      return pickSalvagedTranscript({
        preTranscript: '',
        postTranscript: '',
        streamTranscript: opts.streamTranscript,
      }) ?? '';
    }
    return resolved.text;
  } catch {
    return '';
  }
}

export function salvageAbortedChildTranscript(opts: {
  parentClosed: boolean;
  preTranscript: string;
  postTranscript: string;
  streamTranscript?: readonly SubagentTranscriptEntry[];
}): string | undefined {
  if (opts.parentClosed) return undefined;
  try {
    return pickSalvagedTranscript({
      preTranscript: opts.preTranscript,
      postTranscript: opts.postTranscript,
      streamTranscript: opts.streamTranscript,
    });
  } catch {
    return undefined;
  }
}

export function positiveOrUndefined(n: number | undefined): number | undefined {
  return n !== undefined && n > 0 ? n : undefined;
}

export function compactDefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

export function pickSalvagedTranscript(opts: {
  preTranscript: string;
  postTranscript: string;
  streamTranscript?: readonly SubagentTranscriptEntry[];
}): string | undefined {
  const { preTranscript, postTranscript, streamTranscript } = opts;
  const sessionBest = postTranscript.length >= preTranscript.length ? postTranscript : preTranscript;
  if (sessionBest) return sessionBest;
  if (!streamTranscript || streamTranscript.length === 0) return undefined;
  for (let i = streamTranscript.length - 1; i >= 0; i -= 1) {
    const entry = streamTranscript[i];
    if (!entry || entry.kind !== 'text') continue;
    const trimmed = entry.text?.trim();
    if (!trimmed) continue;
    if (isEngineBookkeepingText(trimmed) || isFenceOnlyText(trimmed)) continue;
    return trimmed;
  }
  return undefined;
}
