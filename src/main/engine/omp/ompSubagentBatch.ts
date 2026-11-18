/**
 * ompSubagentBatch —— 子代理视图索引、拆卡槽位、同 ID 歧义守卫与结果信封回填（omp）。
 *
 * 从 `OmpAdapter.ts` 抽出的视图台账与回填层：
 *  - `subagents`（viewKey -> SubagentView）、`idIndex`、`ambiguousIds`、`batchTaskParents`/`Members`、`recentRuns`；
 *  - 拆卡槽位创建/重用（`ensureSplitView`/`rebuildView`/`syncBatchMembersFromAck`）；
 *  - 年龄/重叠/歧义守卫与 `<task-result>` / `details.jobs` 回填；
 *  - 子代理增量用量采集汇总（`harvestSubagentUsage`）。
 */

import type { ToolCallStatus } from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';

import type { SettledTools } from '../toolCard';
import type { TurnUsageAccumulator } from '../turnUsage';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { ompAudit } from './identity';
import { OmpSubagentUsage } from './subagentUsage';
import { resultText } from './toolResult';
import {
  isRecord,
  num,
  parseTaskResultEnvelopes,
  str,
  subagentBackgroundTitle,
  toolStatusFromEnvelope,
  type SubagentView,
} from './ompWire';
import type { OmpFrame } from './rpcTransport';

export interface OmpSubagentBatchHost {
  readonly settledTools: SettledTools;
  readonly turnUsage: TurnUsageAccumulator;
  getTurnId: () => number;
  getActiveTurnId: () => number | undefined;
  isSessionSettled: () => boolean;
  emitSubagentStream: (viewKey: string, frame: SubagentProgressFrame) => void;
  emitSubagentCard: (
    view: SubagentView,
    extra: {
      status?: ToolCallStatus;
      background?: boolean;
      receipt?: boolean;
      transcript?: readonly import('@shared/types').SubagentTranscriptEntry[];
      stats?: Record<string, unknown>;
      text?: string;
    },
  ) => void;
  emitSubagentDuration: (turnId: number | undefined, durationMs: number) => void;
}

export class OmpSubagentBatch {
  readonly subagents = new Map<string, SubagentView>();
  readonly idIndex = new Map<string, string>();
  readonly ambiguousIds = new Set<string>();
  readonly batchTaskParents = new Set<string>();
  readonly batchTaskMembers = new Map<string, string[]>();
  readonly recentRuns = new Map<string, Array<{ startedAt: number; completedAt?: number }>>();
  readonly cardMemberSeq = new Map<string, number>();
  readonly subagentUsage = new OmpSubagentUsage();
  private backgroundDurationMs = 0;

  constructor(private readonly host: OmpSubagentBatchHost) {}

  splitCardId(parentToolCallId: string, slotIndex: number): string {
    return `subagent-card:${parentToolCallId}:${slotIndex}`;
  }

  viewKeyFor(cardId: string, engineId: string, split: boolean): string {
    return split ? cardId : `${cardId}::${engineId}`;
  }

  findViewByEngineId(id: string): SubagentView | undefined {
    if (this.ambiguousIds.has(id)) return undefined;
    const key = this.idIndex.get(id);
    return key !== undefined ? this.subagents.get(key) : undefined;
  }

  setViewId(view: SubagentView, nextId: string): void {
    if (view.id === nextId) {
      const existingKey = this.idIndex.get(nextId);
      if (existingKey === undefined) {
        this.idIndex.set(nextId, view.viewKey);
      } else if (existingKey !== view.viewKey) {
        const conflict = this.subagents.get(existingKey);
        if (conflict && !conflict.terminated) {
          this.ambiguousIds.add(nextId);
          ompAudit('protocol-mismatch', 'subagent-id-ambiguous', {
            id: nextId,
            a: existingKey,
            b: view.viewKey,
          });
        } else {
          this.idIndex.set(nextId, view.viewKey);
          this.ambiguousIds.delete(nextId);
        }
      }
      return;
    }
    const oldId = view.id;
    if (this.idIndex.get(oldId) === view.viewKey) this.idIndex.delete(oldId);
    const conflictKey = this.idIndex.get(nextId);
    if (conflictKey !== undefined && conflictKey !== view.viewKey) {
      const conflict = this.subagents.get(conflictKey);
      if (conflict && !conflict.terminated) {
        this.ambiguousIds.add(nextId);
        ompAudit('protocol-mismatch', 'subagent-id-ambiguous', {
          id: nextId,
          a: conflictKey,
          b: view.viewKey,
        });
      } else {
        this.idIndex.delete(nextId);
        this.ambiguousIds.delete(nextId);
      }
    }
    view.id = nextId;
    this.idIndex.set(nextId, view.viewKey);
  }

  recordRecentRun(id: string, startedAt: number, completedAt?: number): void {
    const list = this.recentRuns.get(id) ?? [];
    list.push({ startedAt, ...(completedAt !== undefined ? { completedAt } : {}) });
    if (list.length > 4) list.splice(0, list.length - 4);
    this.recentRuns.set(id, list);
  }

  rebuildView(view: SubagentView): void {
    const now = Date.now();
    const oldCompleted =
      view.stats?.totalDurationMs !== undefined
        ? (view.startedAt ?? now) + view.stats.totalDurationMs
        : now;
    if (view.startedAt !== undefined) this.recordRecentRun(view.id, view.startedAt, oldCompleted);
    this.host.settledTools.delete(view.cardId);
    view.stream.cancel();
    const ordinal = this.cardMemberSeq.get(view.cardId) ?? 0;
    this.cardMemberSeq.set(view.cardId, ordinal + 1);
    view.stream = new SubagentStream(
      { emit: (f) => this.host.emitSubagentStream(view.viewKey, f) },
      { seqBase: ordinal * 1_000_000 },
    );
    view.startedAt = now;
    view.terminated = false;
    view.resultSettled = undefined;
    view.resultText = undefined;
    view.resultLen = 0;
    view.resultSource = undefined;
    view.confirmed = false;
    view.sessionFile = undefined;
    view.agentType = undefined;
    view.detached = undefined;
    view.stats = undefined;
    view.model = undefined;
    view.modelSource = undefined;
    view.line = '';
    view.lineLockedToEngine = undefined;
    view._emitSig = undefined;
    if (view.splitCard) view.runEpoch = (view.runEpoch ?? 1) + 1;
  }

  isStaleEnvelope(view: SubagentView, receivedAt?: number, durationMs?: number): boolean {
    const hasReceivedAt = receivedAt !== undefined;
    const at = receivedAt ?? Date.now();
    const startedAt = view.startedAt ?? 0;
    if (durationMs === undefined) {
      if (view.splitCard) {
        ompAudit('protocol-mismatch', 'stale-async-result-unbounded', { id: view.id });
      }
      return hasReceivedAt && at < startedAt;
    }
    if (view.splitCard && !hasReceivedAt) {
      ompAudit('protocol-mismatch', 'stale-async-result-unbounded', { id: view.id });
    }
    const inferredStart = at - durationMs;
    const currentElapsed = Math.max(0, at - startedAt);
    for (const run of this.recentRuns.get(view.id) ?? []) {
      if (run.completedAt === undefined || run.completedAt > startedAt) continue;
      const oldDuration = run.completedAt - run.startedAt;
      const overlapsOldRun = inferredStart >= run.startedAt && inferredStart <= run.completedAt;
      const sameLengthButElapsedMismatch =
        Math.abs(oldDuration - durationMs) <= 5_000 && Math.abs(currentElapsed - durationMs) > 5_000;
      if (overlapsOldRun || sameLengthButElapsedMismatch) {
        ompAudit('protocol-mismatch', 'stale-async-result', { id: view.id, durationMs });
        return true;
      }
    }
    return (hasReceivedAt || view.splitCard === true) && at - durationMs < startedAt - 500;
  }

  applySubagentResult(
    view: SubagentView,
    body: string,
    opts: {
      status?: string;
      receivedAt?: number;
      durationMs?: number;
      source?: 'output' | 'preview' | 'merge';
    } = {},
  ): boolean {
    const raw = body.trim();
    if (this.isStaleEnvelope(view, opts.receivedAt, opts.durationMs)) return false;
    if (!raw) {
      const status = opts.status !== undefined ? toolStatusFromEnvelope(opts.status) : undefined;
      if (status !== undefined) {
        view.confirmed = true;
        view.resultSettled = true;
        view.terminated = true;
        view.stream.close();
        this.host.emitSubagentCard(view, {
          status,
          background: false,
          receipt: false,
          transcript: [...view.stream.transcript],
        });
        return true;
      }
      return false;
    }
    if (raw.length <= view.resultLen) return false;
    view.confirmed = true;
    view.resultText = raw;
    view.resultLen = raw.length;
    view.resultSource = opts.source ?? 'output';
    view.resultSettled = true;
    view.terminated = true;
    view.stream.close();
    const status = toolStatusFromEnvelope(opts.status) ?? 'completed';
    this.host.emitSubagentCard(view, {
      status,
      background: false,
      receipt: false,
      transcript: [...view.stream.transcript],
    });
    return true;
  }

  applySubagentJobResult(view: SubagentView, job: Record<string, unknown>, receivedAt: number): void {
    const id = str(job.id) ?? str(job.jobId);
    if (!id || id !== view.id) return;
    const status = str(job.status);
    const durationMs = num(job.durationMs);
    if (status !== 'running') {
      const startedAt = view.startedAt ?? 0;
      if (durationMs === undefined) {
        if (receivedAt < startedAt) {
          ompAudit('protocol-mismatch', 'stale-job-result-unbounded', { id: view.id });
          return;
        }
      } else {
        const inferredStart = receivedAt - durationMs;
        const currentElapsed = Math.max(0, receivedAt - startedAt);
        for (const run of this.recentRuns.get(view.id) ?? []) {
          if (run.completedAt === undefined || run.completedAt > startedAt) continue;
          const oldDuration = run.completedAt - run.startedAt;
          const overlapsOldRun = inferredStart >= run.startedAt && inferredStart <= run.completedAt;
          const sameLengthButElapsedMismatch =
            Math.abs(oldDuration - durationMs) <= 5_000 && Math.abs(currentElapsed - durationMs) > 5_000;
          if (overlapsOldRun || sameLengthButElapsedMismatch) {
            ompAudit('protocol-mismatch', 'stale-job-result', { id: view.id, durationMs });
            return;
          }
        }
        if (receivedAt - durationMs < startedAt - 500) {
          ompAudit('protocol-mismatch', 'stale-job-result', { id: view.id, durationMs });
          return;
        }
      }
    }
    const model = str(job.resolvedModel) ?? str(job.resolvedModelIdentity);
    if (model) {
      view.model = model;
      view.modelSource = 'engine';
    }
    const text = str(job.resultText);
    if (text) {
      for (const env of parseTaskResultEnvelopes(text)) {
        if (env.id !== view.id) continue;
        this.applySubagentResult(view, env.output ?? '', {
          status: env.status,
          receivedAt,
          durationMs: env.durationMs ?? durationMs,
          source: env.source,
        });
      }
      return;
    }
    if (status === 'running') return;
    if (!view.terminated) {
      view.terminated = true;
      view.stream.close();
      this.host.emitSubagentCard(view, {
        status: toolStatusFromEnvelope(status) ?? 'completed',
        background: false,
        receipt: false,
        transcript: [...view.stream.transcript],
      });
    }
  }

  backfillSubagentResults(text: string, receivedAt: number): void {
    if (!text.includes('<task-result')) return;
    for (const env of parseTaskResultEnvelopes(text)) {
      const view = this.findViewByEngineId(env.id);
      if (!view) {
        if (!this.ambiguousIds.has(env.id)) {
          ompAudit('protocol-mismatch', 'task-result-unknown-id', { id: env.id });
        }
        continue;
      }
      this.applySubagentResult(view, env.output ?? '', {
        status: env.status,
        receivedAt,
        durationMs: env.durationMs,
        source: env.source,
      });
    }
  }

  applyJobSnapshots(envelope: unknown): void {
    if (!isRecord(envelope)) return;
    const details = isRecord(envelope.details) ? envelope.details : undefined;
    if (!details) return;
    const receivedAt = Date.now();
    for (const key of ['jobs', 'results'] as const) {
      const list = details[key];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (!isRecord(entry)) continue;
        const id = str(entry.id) ?? str(entry.jobId);
        if (!id) continue;
        const view = this.findViewByEngineId(id);
        if (!view) continue;
        this.applySubagentJobResult(view, entry, receivedAt);
      }
    }
  }

  dispatchMembersFromArgs(
    args: Record<string, unknown> | undefined,
  ): Array<{ id: string; title?: string; agent?: string; taskPrompt?: string }> {
    const tasks = args?.tasks;
    if (!Array.isArray(tasks) || tasks.length <= 1) return [];
    const out: Array<{ id: string; title?: string; agent?: string; taskPrompt?: string }> = [];
    tasks.forEach((entry, index) => {
      if (!isRecord(entry)) return;
      const name = str(entry.name);
      const id = name ?? str(entry.id) ?? `slot:${index}`;
      const agent = str(entry.agent);
      const taskPrompt = str(entry.task);
      out.push({
        id,
        ...(name ? { title: name } : {}),
        ...(agent ? { agent } : {}),
        ...(taskPrompt ? { taskPrompt } : {}),
      });
    });
    return out;
  }

  ensureSplitView(
    parentToolCallId: string,
    slotIndex: number,
    member: { id: string; title?: string; agent?: string; taskPrompt?: string },
  ): SubagentView {
    const cardId = this.splitCardId(parentToolCallId, slotIndex);
    const existing = this.subagents.get(cardId);
    if (existing) {
      if (existing.terminated) {
        existing._emitSig = undefined;
        existing.lineLockedToEngine = undefined;
      }
      if (existing.id !== member.id) this.setViewId(existing, member.id);
      if (existing.title === undefined && member.title !== undefined) existing.title = member.title;
      if (existing.agentType === undefined && member.agent !== undefined) existing.agentType = member.agent;
      if (existing.taskPrompt === undefined && member.taskPrompt !== undefined) {
        existing.taskPrompt = member.taskPrompt;
        existing.taskPromptTruncated = false;
      }
      return existing;
    }
    const turnId = this.host.getTurnId();
    const ordinal = this.cardMemberSeq.get(cardId) ?? 0;
    this.cardMemberSeq.set(cardId, ordinal + 1);
    const view: SubagentView = {
      id: member.id,
      viewKey: cardId,
      cardId,
      splitCard: true,
      slotIndex,
      parentToolCallId,
      turnId,
      ...(member.title !== undefined ? { title: member.title } : {}),
      ...(member.agent !== undefined ? { agentType: member.agent } : {}),
      ...(member.taskPrompt !== undefined ? { taskPrompt: member.taskPrompt, taskPromptTruncated: false } : {}),
      startedAt: Date.now(),
      stream: new SubagentStream(
        { emit: (f) => this.host.emitSubagentStream(cardId, f) },
        { seqBase: ordinal * 1_000_000 },
      ),
      line: '',
      confirmed: false,
      runEpoch: 1,
      resultLen: 0,
      terminated: false,
    };
    this.subagents.set(cardId, view);
    this.setViewId(view, member.id);
    return view;
  }

  nextSplitSlot(parentToolCallId: string): number {
    let max = -1;
    for (const cardId of this.batchTaskMembers.get(parentToolCallId) ?? []) {
      const slot = this.subagents.get(cardId)?.slotIndex;
      if (slot !== undefined) max = Math.max(max, slot);
    }
    for (const view of this.subagents.values()) {
      if (view.parentToolCallId === parentToolCallId && view.slotIndex !== undefined) {
        max = Math.max(max, view.slotIndex);
      }
    }
    return max + 1;
  }

  fillSplitViewFromPayload(view: SubagentView, payload: Record<string, unknown>): SubagentView {
    const title = subagentBackgroundTitle(payload);
    if (title !== undefined) view.title = title;
    const agent = str(payload.agent);
    if (agent !== undefined && (view.agentType === undefined || view.agentType === 'task')) view.agentType = agent;
    if (view.taskPrompt === undefined) {
      const captured = captureTaskPrompt(payload.assignment) ?? captureTaskPrompt(payload.task);
      if (captured) {
        view.taskPrompt = captured.taskPrompt;
        view.taskPromptTruncated = captured.taskPromptTruncated;
      }
    }
    const sessionFile = str(payload.sessionFile);
    if (sessionFile !== undefined) {
      view.sessionFile = sessionFile;
      this.subagentUsage.observe(sessionFile, view.turnId);
    }
    if (typeof payload.detached === 'boolean') view.detached = payload.detached;
    return view;
  }

  syncBatchMembersFromAck(toolCallId: string, frame: OmpFrame): void {
    const result = isRecord(frame.result) ? frame.result : undefined;
    const details = result && isRecord(result.details) ? result.details : undefined;
    const progressList = details && Array.isArray(details.progress) ? details.progress : undefined;
    const asyncRunning = str(isRecord(result?.details) && isRecord(result.details.async) ? result.details.async.state : undefined) === 'running';
    const cardIds = this.batchTaskMembers.get(toolCallId) ?? [];
    if (progressList && progressList.length > 0) {
      progressList.forEach((entry, fallbackIndex) => {
        if (!isRecord(entry)) return;
        const index = num(entry.index) ?? fallbackIndex;
        const id = str(entry.id) ?? str(entry.name) ?? `slot:${index}`;
        const captured = captureTaskPrompt(entry.task) ?? captureTaskPrompt(entry.assignment);
        let view = this.subagents.get(this.splitCardId(toolCallId, index));
        if (!view) {
          view = this.ensureSplitView(toolCallId, index, {
            id,
            ...(str(entry.agent) !== undefined ? { agent: str(entry.agent)! } : {}),
            ...(captured !== undefined ? { taskPrompt: captured.taskPrompt } : {}),
          });
        } else {
          if (view.terminated) {
            view._emitSig = undefined;
            view.lineLockedToEngine = undefined;
          }
          this.setViewId(view, id);
          const agent = str(entry.agent);
          if (agent !== undefined && (view.agentType === undefined || view.agentType === 'task')) {
            view.agentType = agent;
          }
          if (view.taskPrompt === undefined && captured !== undefined) {
            view.taskPrompt = captured.taskPrompt;
            view.taskPromptTruncated = captured.taskPromptTruncated;
          }
        }
        if (!cardIds.includes(view.cardId)) cardIds.push(view.cardId);
        view.confirmed = true;
        if (asyncRunning) view.detached = true;
        const tokens = num(entry.tokens);
        const durationMs = num(entry.durationMs);
        const toolCount = num(entry.toolCount);
        if (tokens !== undefined || durationMs !== undefined || toolCount !== undefined) {
          view.stats = {
            ...(tokens !== undefined ? { totalTokens: tokens } : {}),
            ...(durationMs !== undefined ? { totalDurationMs: durationMs } : {}),
            ...(toolCount !== undefined ? { totalToolUseCount: toolCount } : {}),
          };
        }
        const model = str(entry.resolvedModel) ?? str(entry.resolvedModelIdentity);
        if (model !== undefined) {
          view.model = model;
          view.modelSource = 'engine';
        }
        const entryStatus = str(entry.status);
        const toolStatus: ToolCallStatus =
          entryStatus === 'failed'
            ? 'failed'
            : entryStatus === 'aborted' || entryStatus === 'cancelled' || entryStatus === 'canceled'
              ? 'canceled'
              : entryStatus === 'completed'
                ? 'completed'
                : 'in_progress';
        if (toolStatus !== 'in_progress') {
          view.terminated = true;
          view.stream.close();
          const now = Date.now();
          this.recordRecentRun(
            view.id,
            view.startedAt ?? now,
            view.stats?.totalDurationMs !== undefined
              ? (view.startedAt ?? now) + view.stats.totalDurationMs
              : now,
          );
        }
        this.host.emitSubagentCard(view, {
          status: toolStatus,
          background: toolStatus === 'in_progress' && view.detached === true,
          receipt: false,
        });
      });
    } else if (frame.isError !== true) {
      ompAudit('protocol-mismatch', 'batch-ack-without-progress', { toolCallId });
    }
    this.batchTaskMembers.set(toolCallId, cardIds);
    if (frame.isError === true) {
      const errorText = resultText(frame.result);
      for (const cardId of cardIds) {
        const view = this.subagents.get(cardId);
        if (!view || view.confirmed || view.terminated) continue;
        view.terminated = true;
        view.stream.close();
        this.host.emitSubagentCard(view, {
          status: 'failed',
          background: false,
          receipt: false,
          ...(errorText !== undefined ? { text: errorText } : {}),
        });
      }
    }
  }

  harvestSubagentUsage(): void {
    for (const entry of this.subagentUsage.harvestByTurn()) {
      for (const sample of entry.samples) {
        this.host.turnUsage.addSubagent(sample.breakdown, {
          calls: sample.calls,
          ...(sample.model ? { model: sample.model } : {}),
          ...(entry.turnId !== undefined ? { turnId: entry.turnId } : {}),
        });
      }
      if (entry.durationMs > 0) {
        const ownerTurn = entry.turnId ?? this.host.getActiveTurnId();
        if (ownerTurn !== undefined && (entry.turnId === undefined || this.host.turnUsage.hasOpenTurn(ownerTurn))) {
          this.host.emitSubagentDuration(ownerTurn, entry.durationMs);
        } else {
          this.backgroundDurationMs += entry.durationMs;
        }
      }
    }
  }

  takeBackgroundDurationMs(): number {
    const ms = this.backgroundDurationMs;
    this.backgroundDurationMs = 0;
    return ms;
  }

  onSessionSettled(): void {
    this.batchTaskMembers.clear();
    for (const id of this.ambiguousIds) this.idIndex.delete(id);
    this.ambiguousIds.clear();
    this.recentRuns.clear();
  }

  dispose(): void {
    for (const view of this.subagents.values()) view.stream.cancel();
    this.subagents.clear();
    this.idIndex.clear();
    this.ambiguousIds.clear();
    this.batchTaskParents.clear();
    this.batchTaskMembers.clear();
    this.recentRuns.clear();
    this.cardMemberSeq.clear();
    this.subagentUsage.clear();
    this.backgroundDurationMs = 0;
  }
}
