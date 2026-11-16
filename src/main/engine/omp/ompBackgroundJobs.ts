/**
 * ompBackgroundJobs —— 后台任务 rail 与共享后台账本协调器（omp）。
 *
 * 从 `OmpAdapter.ts` 抽出的后台任务状态与出账层：
 *  - `BackgroundLedger`（共享件）的代际隔离登记、ceiling 兜底与整批结算；
 *  - `background.task.upsert` / `background.task.settled` rail 去重推送；
 *  - `<task-result>` 增量扫描去重与 `session_settled`/`dispose`/`exit` 的 lost 收口。
 */

import type { SubagentTranscriptEntry, ToolCallStatus } from '@shared/types';
import type { BackgroundTaskKind, BackgroundTaskView } from '@shared/backgroundTask';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { CanonicalFrameSink } from '../ir';
import type { BackgroundLedger } from '../backgroundLedger';
import { SUBAGENT_LINE_MAX } from '../subagentStream';
import { OMP_ENGINE_ID, ompAudit } from './identity';
import {
  ASYNC_WORK_CEILING_MS,
  asyncBackgroundTaskId,
  asyncJobOf,
  backgroundStatusFromAsyncState,
  backgroundStatusFromTerminal,
  engineProgressLine,
  errorTextOf,
  isRecord,
  num,
  outputTailLines,
  str,
  subagentBackgroundTaskId,
  type SubagentView,
} from './ompWire';

export interface OmpBackgroundJobsHost {
  readonly bgLedger: BackgroundLedger;
  ingest: CanonicalFrameSink;
  getSpawnGen: () => number;
  getToolTitle: (toolCallId: string) => string | undefined;
  findViewByEngineId: (id: string) => SubagentView | undefined;
  getSubagents: () => Iterable<SubagentView>;
  isAmbiguousId: (id: string) => boolean;
  backfillSubagentResults: (text: string, receivedAt: number) => void;
  emitSubagentCard: (
    view: SubagentView,
    extra: {
      status?: ToolCallStatus;
      background?: boolean;
      receipt?: boolean;
      transcript?: readonly SubagentTranscriptEntry[];
      text?: string;
    },
  ) => void;
  harvestSubagentUsage: () => void;
}

export class OmpBackgroundJobs {
  /** 已上报后台任务 rail 的子代理任务（taskId → 进度字段签名）。 */
  private readonly bgTaskSigs = new Map<string, string>();
  /** 已上报后台任务 rail 的异步作业 taskId（bash/eval 等非 task 型）。 */
  private readonly bgAsyncTaskIds = new Set<string>();
  /** 本适配器登记过的后台账 key。 */
  private readonly bgKeys = new Set<string>();
  /** 已扫描 `<task-result>` 的工具文本长度。 */
  private readonly resultScanLens = new Map<string, number>();
  /** `agent_end.awaitingAsyncWork` 合成 key 的代级。 */
  private asyncGen = 0;
  /** `rpc:async:<gen>` 合成 key 的绝对生命周期上界定时器。 */
  private asyncWorkCeilingTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly host: OmpBackgroundJobsHost) {}

  scanToolResultText(toolCallId: string, toolName: string, text: string, kind: 'update' | 'end'): void {
    if (!text.includes('<task-result')) return;
    if (kind === 'update') {
      const title = this.host.getToolTitle(toolCallId) ?? '';
      const relevant =
        toolName === 'wait' ||
        toolName === 'jobs' ||
        (toolName === 'read' && title.includes('agent://'));
      const key = `${toolCallId}:update`;
      const prev = this.resultScanLens.get(key) ?? 0;
      if (!relevant && text.length <= prev) return;
      this.resultScanLens.set(key, text.length);
    }
    this.host.backfillSubagentResults(text, Date.now());
  }

  observeAsyncJob(
    envelope: unknown,
    ctx: { toolCallId?: string; toolName?: string; title?: string } = {},
  ): void {
    const async = asyncJobOf(envelope);
    if (async) {
      const jobId = str(async.jobId);
      if (jobId) {
        const state = str(async.state);
        const type = str(async.type);
        if (state === 'running') {
          this.registerBackgroundJob(this.asyncTaskId(jobId), type);
          if (type !== undefined) {
            this.ensureAsyncBackgroundTask(jobId, type, {
              ...(ctx.toolCallId !== undefined ? { toolCallId: ctx.toolCallId } : {}),
              ...(ctx.title !== undefined ? { title: ctx.title } : {}),
            });
          }
        } else {
          this.settleBackgroundJob(this.asyncTaskId(jobId), type);
          this.settleAsyncBackgroundTask(jobId, state);
        }
      }
    }
    this.settleAsyncJobSnapshots(envelope);
  }

  settleAsyncJobSnapshots(envelope: unknown): void {
    if (!isRecord(envelope)) return;
    const details = isRecord(envelope.details) ? envelope.details : undefined;
    if (!details) return;
    const jobs = details.jobs;
    if (Array.isArray(jobs)) {
      for (const job of jobs) {
        if (!isRecord(job)) continue;
        const id = str(job.id);
        if (!id) continue;
        const type = str(job.type);
        if (type === 'task' || this.host.findViewByEngineId(id)) continue;
        const status = str(job.status);
        if (status === undefined || status === 'running') continue;
        this.settleBackgroundJob(this.asyncTaskId(id), type);
        this.settleAsyncBackgroundTask(id, status);
      }
    }
    const cancelled = details.cancelled;
    if (Array.isArray(cancelled)) {
      for (const item of cancelled) {
        if (!isRecord(item)) continue;
        const id = str(item.id);
        if (!id || this.host.findViewByEngineId(id)) continue;
        this.settleBackgroundJob(this.asyncTaskId(id), 'cancelled');
        this.settleAsyncBackgroundTask(id, str(item.status) ?? 'cancelled');
      }
    }
  }

  asyncTaskId(jobId: string): string {
    return asyncBackgroundTaskId(this.host.getSpawnGen(), jobId);
  }

  subagentTaskId(view: SubagentView): string {
    return view.splitCard
      ? `subagent:${view.parentToolCallId ?? 'unknown'}:${view.slotIndex ?? 0}`
      : subagentBackgroundTaskId(view);
  }

  registerBackgroundJob(key: string, title?: string): void {
    if (this.host.bgLedger.isAlive(key)) return;
    if (this.host.bgLedger.register(key, title !== undefined ? { title } : undefined)) this.bgKeys.add(key);
  }

  registerAsyncWork(): void {
    this.registerBackgroundJob(`rpc:async:${this.asyncGen}`);
    if (this.asyncWorkCeilingTimer) return;
    if (ASYNC_WORK_CEILING_MS <= 0) return;
    this.asyncWorkCeilingTimer = setTimeout(() => {
      this.asyncWorkCeilingTimer = undefined;
      if (this.host.bgLedger.alive === 0) return;
      log.warn('engine.omp', 'async work ceiling reached — settled synthetic background key', {
        asyncGen: this.asyncGen,
      });
      ompAudit('protocol-mismatch', 'async-work-ceiling', { asyncGen: this.asyncGen });
      this.settleBackgroundJobs();
    }, ASYNC_WORK_CEILING_MS);
    this.asyncWorkCeilingTimer.unref?.();
  }

  settleBackgroundJob(key: string, title?: string): void {
    this.bgKeys.delete(key);
    this.host.bgLedger.settle({ key, onUnderflow: 'ignore', ...(title !== undefined ? { title } : {}) });
  }

  settleBackgroundJobs(opts?: { keepLiveAsyncJobs?: boolean }): void {
    this.clearAsyncWorkCeiling();
    for (const key of [...this.bgKeys]) {
      if (opts?.keepLiveAsyncJobs && this.bgAsyncTaskIds.has(key)) continue;
      this.settleBackgroundJob(key);
    }
    this.asyncGen += 1;
  }

  resetBackgroundLedger(): void {
    this.clearAsyncWorkCeiling();
    this.bgKeys.clear();
    this.bgTaskSigs.clear();
    this.bgAsyncTaskIds.clear();
    this.asyncGen += 1;
    this.host.bgLedger.rollback();
  }

  clearAsyncWorkCeiling(): void {
    if (!this.asyncWorkCeilingTimer) return;
    clearTimeout(this.asyncWorkCeilingTimer);
    this.asyncWorkCeilingTimer = undefined;
  }

  clearScanLens(toolCallId?: string): void {
    if (toolCallId === undefined) {
      this.resultScanLens.clear();
      return;
    }
    this.resultScanLens.delete(`${toolCallId}:update`);
    this.resultScanLens.delete(`${toolCallId}:end`);
  }

  clearAll(): void {
    this.clearAsyncWorkCeiling();
    this.resultScanLens.clear();
    this.bgTaskSigs.clear();
    this.bgAsyncTaskIds.clear();
  }

  private subagentLinkToolCallId(view: SubagentView): string | undefined {
    return view.cardId.startsWith('subagent:') ? undefined : view.cardId;
  }

  ensureSubagentBackgroundTask(view: SubagentView): void {
    if (view.detached !== true) return;
    const taskId = this.subagentTaskId(view);
    if (this.bgTaskSigs.has(taskId)) return;
    this.bgTaskSigs.set(taskId, '{}');
    const toolCallId = this.subagentLinkToolCallId(view);
    const detail: NonNullable<BackgroundTaskView['detail']> = {
      ...(view.agentType !== undefined ? { agentType: view.agentType } : {}),
      ...(view.model !== undefined ? { model: view.model } : {}),
    };
    this.host.ingest({
      kind: 'background.task.upsert',
      task: {
        id: taskId,
        engine: OMP_ENGINE_ID,
        kind: 'subagent',
        status: 'running',
        title: view.title ?? view.id,
        ...(view.startedAt !== undefined ? { startedAt: view.startedAt } : {}),
        updatedAt: Date.now(),
        cancellable: true,
        tracking: 'live',
        ...(toolCallId !== undefined ? { link: { toolCallId } } : {}),
        source: 'engine',
        ...(Object.keys(detail).length > 0 ? { detail } : {}),
      },
    });
  }

  emitSubagentBackgroundProgress(view: SubagentView, progress: Record<string, unknown>): void {
    if (view.detached !== true) return;
    this.ensureSubagentBackgroundTask(view);
    const taskId = this.subagentTaskId(view);
    if (!this.bgTaskSigs.has(taskId)) return;

    const progressText = engineProgressLine(progress)?.slice(0, SUBAGENT_LINE_MAX);
    const outputTail = outputTailLines(progress.recentOutput);
    const lastEvent = outputTail && outputTail.length > 0 ? outputTail[outputTail.length - 1] : undefined;
    const eventCount = num(progress.toolCount);
    const elapsedMs = num(progress.durationMs);
    const tokens = num(progress.tokens);
    const cost = num(progress.cost);
    const model = str(progress.resolvedModel) ?? str(progress.resolvedModelIdentity) ?? view.model;

    const fields = {
      progressText,
      eventCount,
      lastEvent,
      outputTail,
      elapsedMs,
      tokens,
      cost,
      toolCount: eventCount,
      model,
    };
    const sig = JSON.stringify(fields);
    if (this.bgTaskSigs.get(taskId) === sig) return;
    this.bgTaskSigs.set(taskId, sig);

    const detail: NonNullable<BackgroundTaskView['detail']> = {
      ...(view.agentType !== undefined ? { agentType: view.agentType } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(cost !== undefined ? { cost } : {}),
      ...(eventCount !== undefined ? { toolCount: eventCount } : {}),
    };
    const toolCallId = this.subagentLinkToolCallId(view);
    this.host.ingest({
      kind: 'background.task.upsert',
      task: {
        id: taskId,
        engine: OMP_ENGINE_ID,
        kind: 'subagent',
        status: 'running',
        title: view.title ?? view.id,
        ...(view.startedAt !== undefined ? { startedAt: view.startedAt } : {}),
        updatedAt: Date.now(),
        ...(progressText !== undefined ? { progressText } : {}),
        ...(eventCount !== undefined ? { eventCount } : {}),
        ...(lastEvent !== undefined ? { lastEvent } : {}),
        ...(outputTail !== undefined ? { outputTail } : {}),
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        cancellable: true,
        tracking: 'live',
        ...(toolCallId !== undefined ? { link: { toolCallId } } : {}),
        source: 'engine',
        ...(Object.keys(detail).length > 0 ? { detail } : {}),
      },
    });
  }

  settleSubagentBackgroundTask(
    view: SubagentView,
    rawStatus: string | undefined,
    detail?: Record<string, unknown>,
  ): void {
    if (view.detached !== true) return;
    const taskId = this.subagentTaskId(view);
    if (!this.bgTaskSigs.delete(taskId)) return;
    const error = errorTextOf(detail);
    const exitCode = detail ? num(detail.exitCode) : undefined;
    this.host.ingest({
      kind: 'background.task.settled',
      taskId,
      status: backgroundStatusFromTerminal(rawStatus),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(error !== undefined ? { error } : {}),
    });
  }

  ensureAsyncBackgroundTask(
    jobId: string,
    type: string | undefined,
    ctx: { toolCallId?: string; title?: string },
  ): void {
    if (type === 'task') return;
    const taskId = this.asyncTaskId(jobId);
    if (this.bgAsyncTaskIds.has(taskId)) return;
    this.bgAsyncTaskIds.add(taskId);
    const kind: BackgroundTaskKind = type === 'bash' ? 'shell' : 'job';
    this.host.ingest({
      kind: 'background.task.upsert',
      task: {
        id: taskId,
        engine: OMP_ENGINE_ID,
        kind,
        status: 'running',
        title: ctx.title ?? type ?? jobId,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        cancellable: false,
        tracking: 'live',
        ...(ctx.toolCallId !== undefined ? { link: { toolCallId: ctx.toolCallId } } : {}),
        source: 'engine',
      },
    });
  }

  settleAsyncBackgroundTask(jobId: string, rawState: string | undefined): void {
    const taskId = this.asyncTaskId(jobId);
    if (!this.bgAsyncTaskIds.delete(taskId)) return;
    this.host.ingest({ kind: 'background.task.settled', taskId, status: backgroundStatusFromAsyncState(rawState) });
  }

  settleLostBackgroundTasks(reason?: string): void {
    const error = reason ?? L('会话已结算，任务结果未知', 'Session settled before the task reported a result');
    const lostViews: SubagentView[] = [];
    for (const view of this.host.getSubagents()) {
      const taskId = this.subagentTaskId(view);
      const reported = this.bgTaskSigs.delete(taskId);
      if (reported) this.host.ingest({ kind: 'background.task.settled', taskId, status: 'lost', error });
      if (view.terminated) continue;
      const shouldSettle = view.splitCard ? !view.resultSettled : view.detached === true;
      if (!shouldSettle) continue;
      view.terminated = true;
      view.stream.close();
      lostViews.push(view);
    }
    for (const view of lostViews) {
      this.host.emitSubagentCard(view, {
        status: 'canceled',
        background: false,
        receipt: false,
        ...(view.resultText !== undefined
          ? { text: view.resultText }
          : {
              text: this.host.isAmbiguousId(view.id)
                ? L(
                    '结果归属不明（同名子代理并发），未写入该卡',
                    'Result attribution ambiguous (same-name subagents); not written to this card',
                  )
                : error,
            }),
        transcript: [...view.stream.transcript],
      });
    }
    for (const taskId of [...this.bgAsyncTaskIds]) {
      this.bgAsyncTaskIds.delete(taskId);
      this.host.ingest({ kind: 'background.task.settled', taskId, status: 'lost', error });
    }
    if (lostViews.length > 0) this.host.harvestSubagentUsage();
  }
}
