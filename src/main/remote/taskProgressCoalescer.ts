/**
 * taskProgressCoalescer — 会话活动节流（session.invalidate 1.5s）与子代理/工作流增量推送（session.taskProgress 200ms）。
 *
 * 为什么拆分出独立模块：
 *  1) 将主进程节流状态从祖父基线 `remoteService.ts` 迁出，守住契约 452 体量棘轮；
 *  2) `tool.upsert` 对 task / workflow 卡不再只触发整窗 refetch，而是按卡 200ms 合并
 *     增量推送（终态立即冲刷），手机端内联过程流与抽屉唤醒不再每批卡 3–10s 后跳步。
 */

import type { EngineEventEnvelope, ToolCallStatus, UnifiedMessage, WorkflowRunView } from '@shared/types';
import type { RemoteTaskProgressEvent, RemoteTranscriptEntry } from '@shared/remote';
import { toRemoteSubagentActivity } from '@shared/subagentLiveness';
import { toolPresentationOf } from '@shared/toolPresentation';
import {
  REMOTE_BODY_INLINE_MAX,
  toRemoteTaskProgressSubagent,
  toRemoteTranscriptEntry,
  toRemoteWorkflowView,
} from './settingsProjection';

export const ACTIVITY_MIN_INTERVAL_MS = 1_500;
export const TASK_PROGRESS_FLUSH_MS = 200;
const MAX_SENT_CARDS = 200;

export interface TaskProgressCoalescerDeps {
  pushInvalidate: (sessionId: string) => void;
  pushTaskProgress: (payload: RemoteTaskProgressEvent) => void;
  getSessionMessages?: (sessionId: string) => UnifiedMessage[] | undefined;
}

type ToolCallMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

interface PendingCard {
  sessionId: string;
  msg: ToolCallMsg;
  isTask: boolean;
  workflow?: WorkflowRunView;
}

interface SentCardState {
  sessionId: string;
  status: ToolCallStatus;
  runEpoch?: number;
  wave?: number;
  line?: string;
  entries: Map<number, string>;
  idsKey?: string;
  activityAt?: number;
  workflowSig?: string;
  metaSig?: string;
  receipt?: boolean;
  bgFallbackSettled?: boolean;
}

function cardKey(sessionId: string, messageId: string): string {
  return `${sessionId}\0${messageId}`;
}

function entrySignature(e: RemoteTranscriptEntry): string {
  return JSON.stringify([
    e.kind,
    e.text ?? null,
    e.input ?? null,
    e.output ?? null,
    e.streaming ?? null,
    e.ok ?? null,
    e.toolName ?? null,
    e.toolKind ?? null,
    e.noticeLevel ?? null,
    e.locations ?? null,
    e.diff ?? null,
    e.patch ?? null,
    e.changeKind ?? null,
    e.additions ?? null,
    e.deletions ?? null,
  ]);
}

function transcriptCharLength(entries: readonly RemoteTranscriptEntry[]): number {
  let total = 0;
  for (const e of entries) {
    total +=
      (e.text?.length ?? 0) +
      (e.input?.length ?? 0) +
      (e.output?.length ?? 0) +
      (e.patch?.length ?? 0) +
      (e.diff?.oldText?.length ?? 0) +
      (e.diff?.newText?.length ?? 0);
  }
  return total;
}

function maxMapKey(map: Map<number, unknown>): number {
  let max = -Infinity;
  for (const k of map.keys()) {
    if (k > max) max = k;
  }
  return max;
}

export class TaskProgressCoalescer {
  private activityTimers = new Map<string, NodeJS.Timeout>();
  private activityLastPushAt = new Map<string, number>();
  private progressTimers = new Map<string, NodeJS.Timeout>();
  private pendingProgress = new Map<string, PendingCard>();
  private sentByCard = new Map<string, SentCardState>();

  constructor(private readonly deps: TaskProgressCoalescerDeps) {}

  noteActivityInvalidate(sessionId: string): void {
    if (this.activityTimers.has(sessionId)) return;
    const last = this.activityLastPushAt.get(sessionId) ?? 0;
    const wait = Math.max(0, ACTIVITY_MIN_INTERVAL_MS - (Date.now() - last));
    const timer = setTimeout(() => {
      this.activityTimers.delete(sessionId);
      this.activityLastPushAt.set(sessionId, Date.now());
      this.deps.pushInvalidate(sessionId);
    }, wait);
    if (timer.unref) timer.unref();
    this.activityTimers.set(sessionId, timer);
  }

  noteToolUpsert(env: EngineEventEnvelope, toolCallId: string): void {
    const msg = this.resolveToolMessage(env, toolCallId);
    if (!msg) return;
    const isTask = toolPresentationOf(msg) === 'task';
    const workflow = toRemoteWorkflowView(msg);
    if (!isTask && !workflow) return;

    const key = cardKey(env.sessionId, msg.id);
    this.pendingProgress.set(key, { sessionId: env.sessionId, msg, isTask, workflow });

    const terminal = msg.status !== 'pending' && msg.status !== 'in_progress';
    if (terminal) {
      this.flushKey(key);
      return;
    }
    if (this.progressTimers.has(key)) return;
    const timer = setTimeout(() => {
      this.progressTimers.delete(key);
      this.flushKey(key);
    }, TASK_PROGRESS_FLUSH_MS);
    if (timer.unref) timer.unref();
    this.progressTimers.set(key, timer);
  }

  onTurnEnded(sessionId: string): void {
    const at = this.activityTimers.get(sessionId);
    if (at) clearTimeout(at);
    this.activityTimers.delete(sessionId);
    const prefix = `${sessionId}\0`;
    for (const key of [...this.pendingProgress.keys()]) {
      if (key.startsWith(prefix)) this.flushKey(key);
    }
  }

  dropSession(sessionId: string): void {
    const at = this.activityTimers.get(sessionId);
    if (at) clearTimeout(at);
    this.activityTimers.delete(sessionId);
    this.activityLastPushAt.delete(sessionId);
    const prefix = `${sessionId}\0`;
    for (const [key, timer] of this.progressTimers) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        this.progressTimers.delete(key);
      }
    }
    for (const key of this.pendingProgress.keys()) {
      if (key.startsWith(prefix)) this.pendingProgress.delete(key);
    }
    for (const key of this.sentByCard.keys()) {
      if (key.startsWith(prefix)) this.sentByCard.delete(key);
    }
  }

  resetTimers(): void {
    for (const t of this.activityTimers.values()) clearTimeout(t);
    this.activityTimers.clear();
    for (const t of this.progressTimers.values()) clearTimeout(t);
    this.progressTimers.clear();
    this.pendingProgress.clear();
  }

  dispose(): void {
    this.resetTimers();
    this.activityLastPushAt.clear();
    this.sentByCard.clear();
  }

  private resolveToolMessage(env: EngineEventEnvelope, toolCallId: string): ToolCallMsg | undefined {
    const ops = env.ops;
    if (ops?.length) {
      for (let i = ops.length - 1; i >= 0; i--) {
        const op = ops[i];
        if (op && op.op === 'put' && op.msg.kind === 'tool_call' && op.msg.toolCallId === toolCallId) {
          return op.msg;
        }
      }
    }
    const msgs = this.deps.getSessionMessages?.(env.sessionId);
    if (!msgs?.length) return undefined;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m && m.kind === 'tool_call' && m.toolCallId === toolCallId) return m;
    }
    return undefined;
  }

  private flushKey(key: string): void {
    const timer = this.progressTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.progressTimers.delete(key);
    }
    const pending = this.pendingProgress.get(key);
    if (!pending) return;
    this.pendingProgress.delete(key);

    const { sessionId, msg, isTask, workflow } = pending;
    const prev = this.sentByCard.get(key);
    const terminal = msg.status !== 'pending' && msg.status !== 'in_progress';
    const c = msg.content;
    const runEpoch = c?.subagent?.runEpoch;
    const rawWave = c?.subagent?.wave;
    const wave =
      Math.max(prev?.wave ?? 1, rawWave ?? 1) > 1
        ? Math.max(prev?.wave ?? 1, rawWave ?? 1)
        : undefined;

    const payload: RemoteTaskProgressEvent = {
      sessionId,
      messageId: msg.id,
      status: msg.status,
      ...(runEpoch !== undefined ? { runEpoch } : {}),
      ...(wave !== undefined ? { wave } : {}),
    };
    let changed =
      !prev || prev.status !== msg.status || prev.runEpoch !== runEpoch || prev.wave !== wave;

    let nextEntries = prev ? new Map(prev.entries) : new Map<number, string>();
    let nextIdsKey = prev?.idsKey;
    let nextActivityAt = prev?.activityAt;
    let nextLine = prev?.line;
    let nextMetaSig = prev?.metaSig;
    let nextReceipt = prev?.receipt;
    let nextBgFallbackSettled = prev?.bgFallbackSettled;

    if (isTask) {
      const line = c?.progress?.line;
      if (line !== prev?.line) {
        if (line !== undefined || prev?.line !== undefined) payload.line = line ?? '';
        nextLine = line;
        changed = true;
      }

      const rawIds = c?.subagent?.transcriptIds;
      const idsKey = rawIds?.length ? rawIds.join('\0') : undefined;
      if (idsKey !== prev?.idsKey && rawIds?.length) {
        payload.transcriptIds = rawIds;
        nextIdsKey = idsKey;
        changed = true;
      }

      const rawTx = c?.progress?.transcript ?? [];
      const epochChanged = prev !== undefined && runEpoch !== prev.runEpoch;
      const firstSeq = rawTx[0]?.seq;
      const seqReplaced =
        !epochChanged &&
        prev !== undefined &&
        prev.entries.size > 0 &&
        firstSeq !== undefined &&
        rawTx.every((e) => !prev.entries.has(e.seq)) &&
        firstSeq <= maxMapKey(prev.entries);
      const reset = epochChanged || seqReplaced;

      const freshEntries = new Map<number, string>();
      const delta: RemoteTranscriptEntry[] = [];
      for (const rawEntry of rawTx) {
        const wire = toRemoteTranscriptEntry(rawEntry);
        const sig = entrySignature(wire);
        freshEntries.set(wire.seq, sig);
        if (reset || !prev || prev.entries.get(wire.seq) !== sig) {
          delta.push(wire);
        }
      }
      if (reset) {
        payload.transcriptReset = true;
        changed = true;
      }
      const hadPrior = !!prev && prev.entries.size > 0;
      const suppressColdTerminalDump =
        terminal && !hadPrior && delta.length > 0 && transcriptCharLength(delta) > REMOTE_BODY_INLINE_MAX;
      if (!suppressColdTerminalDump && delta.length > 0) {
        payload.transcript = delta;
        changed = true;
      }
      nextEntries = freshEntries;

      const rawAct = c?.progress?.activity;
      const actAt = rawAct?.at;
      if (rawAct && (actAt !== prev?.activityAt || delta.length > 0)) {
        payload.activity = toRemoteSubagentActivity(rawAct, Date.now());
        nextActivityAt = actAt;
        if (actAt !== prev?.activityAt) changed = true;
      }

      const durationMs =
        typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs) && msg.durationMs >= 0
          ? msg.durationMs
          : undefined;
      const receipt = c?.receipt === true;
      const bgTracking = c?.bgTracking;
      const bgFallbackSettled = c?.bgFallbackSettled === true;
      const subagent = toRemoteTaskProgressSubagent(c?.subagent);
      const metaSig = JSON.stringify([
        durationMs ?? null,
        receipt,
        bgTracking ?? null,
        bgFallbackSettled,
        subagent ?? null,
      ]);
      if (metaSig !== prev?.metaSig) {
        if (durationMs !== undefined) payload.durationMs = durationMs;
        if (receipt || prev?.receipt) payload.receipt = receipt;
        if (bgTracking !== undefined) payload.bgTracking = bgTracking;
        if (bgFallbackSettled || prev?.bgFallbackSettled) payload.bgFallbackSettled = bgFallbackSettled;
        if (subagent) payload.subagent = subagent;
        nextMetaSig = metaSig;
        changed = true;
      }
      nextReceipt = receipt || undefined;
      nextBgFallbackSettled = bgFallbackSettled || undefined;
    }

    let nextWorkflowSig = prev?.workflowSig;
    if (workflow) {
      const wfSig = JSON.stringify(workflow);
      if (wfSig !== prev?.workflowSig) {
        payload.workflow = workflow;
        nextWorkflowSig = wfSig;
        changed = true;
      }
    }

    if (!changed) return;

    this.recordSent(key, {
      sessionId,
      status: msg.status,
      runEpoch,
      wave,
      line: nextLine,
      entries: nextEntries,
      idsKey: nextIdsKey,
      activityAt: nextActivityAt,
      workflowSig: nextWorkflowSig,
      metaSig: nextMetaSig,
      receipt: nextReceipt,
      bgFallbackSettled: nextBgFallbackSettled,
    });
    this.deps.pushTaskProgress(payload);
  }

  private recordSent(key: string, next: SentCardState): void {
    this.sentByCard.delete(key);
    if (this.sentByCard.size >= MAX_SENT_CARDS) {
      let evictKey: string | undefined;
      for (const [k, v] of this.sentByCard) {
        if (v.status !== 'pending' && v.status !== 'in_progress') {
          evictKey = k;
          break;
        }
      }
      evictKey ??= this.sentByCard.keys().next().value;
      if (evictKey !== undefined) this.sentByCard.delete(evictKey);
    }
    this.sentByCard.set(key, next);
  }
}
