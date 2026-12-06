/**
 * ChildRunner — 跨引擎子代理会话生命周期执行器。
 *
 * 负责：
 *   1. 创建隔离派生子会话（`derivedKind: 'xagent'`）；
 *   2. 订阅子会话事件：路由审批请求（ApprovalRelay）、更新父会话宿主机后台任务进度；
 *   3. 用共享 `settleEngineTurn` 判定回合真正交卷（含空转帧延长与 bg drain 兜底）；
 *   4. 单任务绝对超时守护（taskTimeoutMin）；
 *   5. 终态即时释放子会话运行时并保留复用现场；父会话关闭或保留期到期再删除派生记录。
 */

import { redactErrorMessage } from '@shared/errorDetail';
import type { EngineEvent, SessionStatus, UsageInfo, UsageModelSegment } from '@shared/types';
import type {
  XAgentAccess,
  XAgentLiveProgress,
  XAgentResumeMode,
  XAgentRetaskMode,
  XAgentTaskRecord,
  XAgentTaskStatus,
  XAgentTimingTotals,
} from '@shared/xagent';
import { canResumeXAgentTask, findActiveXAgentChildUser, isXAgentTerminalStatus, mapTurnStopReasonToXAgentStatus, transitionXAgentStatus } from '@shared/xagentStateMachine';
import { settleEngineTurn, type TurnSettleResult } from '../infra/turnSettle';
import type { ApprovalRelay } from './ApprovalRelay';
import {
  buildChildLiveProgress,
  compactDefined,
  createChildLiveActivity,
  positiveOrUndefined,
  recordChildActivityEvent,
  resolveEffectiveChildTranscript,
  salvageAbortedChildTranscript,
  touchChildLiveActivity,
  updateTurnResetTracking,
  type ChildLiveActivityState,
} from './childActivity';
import type { XAgentSessionPort, XAgentSessionUsageSnapshot, XAgentStreamFrame, XAgentSubagentStream } from './ports';
import { forwardChildToolUpsert, type SeenChildToolState } from './childToolTranscript';
import {
  buildHostBackgroundEvent,
  buildXAgentToolOpenEvent,
  buildXAgentToolPatchEvent,
  buildXAgentToolTerminalEvent,
  summarizeXAgentObjective,
} from './projections';
import type { XAgentTaskStore } from './XAgentTaskStore';
import { xlog } from './xlog';

export interface ChildRunnerSettleOverrides {
  settleMs?: number;
  verifyMs?: number;
  busyMaxWaitMs?: number;
  bgDrainMaxWaitMs?: number;
  cancelAbortWaitMs?: number;
}

export interface ChildRunnerHooks {
  onTaskChanged: (taskId: string) => void;
  onTaskTerminal: (taskId: string) => void;
  settleOverrides?: ChildRunnerSettleOverrides;
}

export interface ChildRunnerStartOptions {
  resume?: {
    mode: XAgentResumeMode;
    executionPrompt: string;
    reuseChildSessionId?: string;
  };
  retask?: {
    mode: XAgentRetaskMode;
    executionPrompt: string;
    reuseChildSessionId?: string;
  };
}

interface ActiveChildRun {
  taskId: string;
  parentSessionId: string;
  turnId: number;
  title?: string;
  childSessionId?: string;
  access: XAgentAccess;
  settled: boolean;
  cancelled: boolean;
  timedOut: boolean;
  parentClosed: boolean;
  preserveForRestart: boolean;
  released: boolean;
  childReleased: boolean;
  usageBaseline?: UsageInfo;
  costBaseline?: number;
  timingBaseline?: XAgentTimingTotals;
  usageSubtract?: UsageInfo;
  costSubtract?: number;
  timingSubtract?: XAgentTimingTotals;
  lastError?: string;
  lastChildStatus?: SessionStatus;
  lastProgressPushAt: number;
  wasAwaitingApproval?: boolean;
  lastObservedModel?: string;
  toolCallCount: number;
  seenTools: Map<string, SeenChildToolState>;
  stream: XAgentSubagentStream;
  unsubEvents?: () => void;
  unsubSettle?: () => void;
  timeoutTimer?: NodeJS.Timeout;
  stopGate?: Promise<void>;
  pendingSettleResult?: TurnSettleResult;
  abortOutcome?: 'done' | 'err' | 'timeout';
  terminalPromise?: Promise<void>;
  releasePromise?: Promise<void>;
  live: ChildLiveActivityState;
  reusedChild?: boolean;
  sawTurnOpen?: boolean;
  initialTranscriptBaseline?: string;
  sawTurnTranscriptReset?: boolean;
}

const PROGRESS_THROTTLE_MS = 1_200;
const CANCEL_ABORT_WAIT_MS = 2_000;
const RELEASE_WAIT_MS = 5_000;

function totalUsageTokens(usage?: UsageInfo): number {
  if (!usage) return 0;
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cachedInputTokens ?? 0);
}

function hasPositiveUsageTokens(usage?: UsageInfo): boolean {
  return totalUsageTokens(usage) > 0;
}

function sumMetric(a?: number, b?: number): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

function usageSegments(usage: UsageInfo, fallbackModel?: string): UsageModelSegment[] | undefined {
  if (usage.byModel?.length) return usage.byModel;
  if (!fallbackModel || !hasPositiveUsageTokens(usage)) return undefined;
  return [{
    model: fallbackModel,
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    ...(usage.cachedInputTokens !== undefined ? { cachedInputTokens: usage.cachedInputTokens } : {}),
    ...(usage.apiCalls !== undefined ? { calls: usage.apiCalls } : {}),
  }];
}

export function mergeResumedUsage(base: UsageInfo | undefined, incoming: UsageInfo | undefined, fallbackModel?: string): UsageInfo | undefined {
  if (!base) return incoming;
  if (!incoming) return base;
  let byModel: UsageModelSegment[] | undefined;
  if (base.byModel?.length || incoming.byModel?.length) {
    const left = usageSegments(base, fallbackModel);
    const right = usageSegments(incoming, fallbackModel);
    if (left && right) {
      const segments = new Map<string, UsageModelSegment>();
      for (const seg of [...left, ...right]) {
        const prev = segments.get(seg.model);
        segments.set(seg.model, prev
          ? {
              model: seg.model,
              inputTokens: prev.inputTokens + seg.inputTokens,
              outputTokens: prev.outputTokens + seg.outputTokens,
              cachedInputTokens: sumMetric(prev.cachedInputTokens, seg.cachedInputTokens),
              calls: sumMetric(prev.calls, seg.calls),
            }
          : { ...seg });
      }
      const candidate = [...segments.values()];
      const sums = candidate.reduce(
        (acc, seg) => ({
          input: acc.input + seg.inputTokens,
          output: acc.output + seg.outputTokens,
          cached: acc.cached + (seg.cachedInputTokens ?? 0),
        }),
        { input: 0, output: 0, cached: 0 },
      );
      if (
        sums.input === (base.inputTokens ?? 0) + (incoming.inputTokens ?? 0) &&
        sums.output === (base.outputTokens ?? 0) + (incoming.outputTokens ?? 0) &&
        sums.cached === (base.cachedInputTokens ?? 0) + (incoming.cachedInputTokens ?? 0)
      ) {
        byModel = candidate;
      }
    }
  }
  return {
    ...base,
    ...incoming,
    inputTokens: sumMetric(base.inputTokens, incoming.inputTokens),
    outputTokens: sumMetric(base.outputTokens, incoming.outputTokens),
    totalTokens: sumMetric(base.totalTokens, incoming.totalTokens),
    cachedInputTokens: sumMetric(base.cachedInputTokens, incoming.cachedInputTokens),
    apiCalls: sumMetric(base.apiCalls, incoming.apiCalls),
    genMs: sumMetric(base.genMs, incoming.genMs),
    mainGenMs: sumMetric(base.mainGenMs, incoming.mainGenMs),
    subagentGenMs: sumMetric(base.subagentGenMs, incoming.subagentGenMs),
    untimedOutputTokens: sumMetric(base.untimedOutputTokens, incoming.untimedOutputTokens),
    untimedSubagentOutputTokens: sumMetric(base.untimedSubagentOutputTokens, incoming.untimedSubagentOutputTokens),
    toolCalls: sumMetric(base.toolCalls, incoming.toolCalls),
    contextUsed: incoming.contextUsed,
    contextMax: incoming.contextMax,
    byModel,
  };
}

function subtractMetric(current?: number, baseline?: number): number | undefined {
  return current === undefined && baseline === undefined ? undefined : Math.max(0, (current ?? 0) - (baseline ?? 0));
}

export function subtractRetaskUsage(current: UsageInfo | undefined, baseline: UsageInfo | undefined, fallbackModel?: string): UsageInfo | undefined {
  if (!baseline) return current;
  if (!current) return undefined;
  let byModel: UsageModelSegment[] | undefined;
  if (current.byModel?.length || baseline.byModel?.length) {
    const left = usageSegments(current, fallbackModel);
    const right = usageSegments(baseline, fallbackModel);
    if (left && right) {
      const baseByModel = new Map(right.map((seg) => [seg.model, seg]));
      const candidate = left.map((seg) => {
        const base = baseByModel.get(seg.model);
        return {
          model: seg.model,
          inputTokens: Math.max(0, seg.inputTokens - (base?.inputTokens ?? 0)),
          outputTokens: Math.max(0, seg.outputTokens - (base?.outputTokens ?? 0)),
          cachedInputTokens: subtractMetric(seg.cachedInputTokens, base?.cachedInputTokens),
          calls: subtractMetric(seg.calls, base?.calls),
        };
      }).filter((seg) => seg.inputTokens + seg.outputTokens + (seg.cachedInputTokens ?? 0) + (seg.calls ?? 0) > 0);
      const sums = candidate.reduce(
        (acc, seg) => ({
          input: acc.input + seg.inputTokens,
          output: acc.output + seg.outputTokens,
          cached: acc.cached + (seg.cachedInputTokens ?? 0),
        }),
        { input: 0, output: 0, cached: 0 },
      );
      if (
        sums.input === Math.max(0, (current.inputTokens ?? 0) - (baseline.inputTokens ?? 0)) &&
        sums.output === Math.max(0, (current.outputTokens ?? 0) - (baseline.outputTokens ?? 0)) &&
        sums.cached === Math.max(0, (current.cachedInputTokens ?? 0) - (baseline.cachedInputTokens ?? 0))
      ) {
        byModel = candidate;
      }
    }
  }
  return {
    ...current,
    inputTokens: subtractMetric(current.inputTokens, baseline.inputTokens),
    outputTokens: subtractMetric(current.outputTokens, baseline.outputTokens),
    totalTokens: subtractMetric(current.totalTokens, baseline.totalTokens),
    cachedInputTokens: subtractMetric(current.cachedInputTokens, baseline.cachedInputTokens),
    apiCalls: subtractMetric(current.apiCalls, baseline.apiCalls),
    genMs: subtractMetric(current.genMs, baseline.genMs),
    mainGenMs: subtractMetric(current.mainGenMs, baseline.mainGenMs),
    subagentGenMs: subtractMetric(current.subagentGenMs, baseline.subagentGenMs),
    untimedOutputTokens: subtractMetric(current.untimedOutputTokens, baseline.untimedOutputTokens),
    untimedSubagentOutputTokens: subtractMetric(current.untimedSubagentOutputTokens, baseline.untimedSubagentOutputTokens),
    toolCalls: subtractMetric(current.toolCalls, baseline.toolCalls),
    byModel,
  };
}

export function subtractRetaskCost(current: number | undefined, baseline: number | undefined): number | undefined {
  return current === undefined && baseline === undefined ? undefined : Math.max(0, (current ?? 0) - (baseline ?? 0));
}

export function timingOfRecord(t?: XAgentTimingTotals): XAgentTimingTotals | undefined {
  if (!t) return undefined;
  const genMs = positiveOrUndefined(t.genMs);
  const rateMs = positiveOrUndefined(t.rateMs);
  const rateOutput = positiveOrUndefined(t.rateOutput);
  if (genMs === undefined && rateMs === undefined && rateOutput === undefined) return undefined;
  return compactDefined({ genMs, rateMs, rateOutput });
}

export function subtractRetaskTiming(
  current?: XAgentTimingTotals,
  baseline?: XAgentTimingTotals,
): XAgentTimingTotals {
  if (!current) return {};
  if (!baseline) return timingOfRecord(current) ?? {};
  const genMs = positiveOrUndefined(subtractMetric(positiveOrUndefined(current.genMs), positiveOrUndefined(baseline.genMs)));
  const rateMs = positiveOrUndefined(subtractMetric(positiveOrUndefined(current.rateMs), positiveOrUndefined(baseline.rateMs)));
  const rateOutput = positiveOrUndefined(
    subtractMetric(positiveOrUndefined(current.rateOutput), positiveOrUndefined(baseline.rateOutput)),
  );
  return compactDefined({ genMs, rateMs, rateOutput });
}

export function mergeResumedTiming(
  base?: XAgentTimingTotals,
  incoming?: XAgentTimingTotals,
): XAgentTimingTotals {
  if (!base) return timingOfRecord(incoming) ?? {};
  if (!incoming) return timingOfRecord(base) ?? {};
  const genMs = positiveOrUndefined(sumMetric(positiveOrUndefined(base.genMs), positiveOrUndefined(incoming.genMs)));
  const rateMs = positiveOrUndefined(sumMetric(positiveOrUndefined(base.rateMs), positiveOrUndefined(incoming.rateMs)));
  const rateOutput = positiveOrUndefined(
    sumMetric(positiveOrUndefined(base.rateOutput), positiveOrUndefined(incoming.rateOutput)),
  );
  return compactDefined({ genMs, rateMs, rateOutput });
}

function timingFromSettleResult(settleResult: TurnSettleResult): XAgentTimingTotals {
  const genMs = positiveOrUndefined(settleResult.genMs ?? settleResult.usage?.genMs);
  const hasTurnSettleTiming =
    settleResult.genMs !== undefined ||
    settleResult.rateMs !== undefined ||
    settleResult.rateOutput !== undefined;
  if (hasTurnSettleTiming) {
    return compactDefined({
      genMs,
      rateMs: positiveOrUndefined(settleResult.rateMs),
      rateOutput: positiveOrUndefined(settleResult.rateOutput),
    });
  }
  const untimedOut = settleResult.usage?.untimedOutputTokens ?? 0;
  const rawOut = settleResult.usage?.outputTokens ?? 0;
  const fallbackRateOut = genMs !== undefined && rawOut > untimedOut ? rawOut - untimedOut : undefined;
  return compactDefined({
    genMs,
    rateMs: fallbackRateOut !== undefined ? genMs : undefined,
    rateOutput: fallbackRateOut,
  });
}

async function raceWithTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  if (ms <= 0) return Promise.race([promise, Promise.resolve(fallback)]);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class ChildRunner {
  private readonly runs = new Map<string, ActiveChildRun>();

  constructor(
    private readonly sessions: XAgentSessionPort,
    private readonly store: XAgentTaskStore,
    private readonly approvals: ApprovalRelay,
    private readonly hooks: ChildRunnerHooks,
  ) {}

  hasActive(taskId: string): boolean {
    const run = this.runs.get(taskId);
    return !!run && !run.settled;
  }

  async waitForRelease(taskId: string): Promise<void> {
    await raceWithTimeout(Promise.resolve(this.runs.get(taskId)?.releasePromise).catch(() => undefined), RELEASE_WAIT_MS, undefined);
  }

  private createRun(
    task: XAgentTaskRecord,
    opts?: { cancelled?: boolean; parentClosed?: boolean; title?: string; resumed?: boolean; reusedChild?: boolean },
  ): ActiveChildRun {
    const turnId = this.sessions.currentTurnId?.(task.parentSessionId) ?? 0;
    const run: ActiveChildRun = {
      taskId: task.id,
      parentSessionId: task.parentSessionId,
      turnId,
      ...(opts?.title ? { title: opts.title } : {}),
      childSessionId: task.childSessionId,
      access: task.access,
      settled: false,
      cancelled: !!opts?.cancelled,
      timedOut: false,
      parentClosed: !!opts?.parentClosed,
      preserveForRestart: false,
      released: false,
      childReleased: false,
      ...(opts?.resumed && task.usageBeforeHandover ? { usageBaseline: task.usageBeforeHandover } : {}),
      ...(opts?.resumed && task.costBeforeHandover !== undefined ? { costBaseline: task.costBeforeHandover } : {}),
      ...(opts?.resumed && timingOfRecord(task.timingBeforeHandover)
        ? { timingBaseline: timingOfRecord(task.timingBeforeHandover) }
        : {}),
      ...(task.usageBaselineForRetask ? { usageSubtract: task.usageBaselineForRetask } : {}),
      ...(task.costBaselineForRetask !== undefined ? { costSubtract: task.costBaselineForRetask } : {}),
      ...(timingOfRecord(task.timingBaselineForRetask)
        ? { timingSubtract: timingOfRecord(task.timingBaselineForRetask) }
        : {}),
      lastProgressPushAt: 0,
      toolCallCount: 0,
      seenTools: new Map(),
      stream: this.sessions.createSubagentStream((frame) => this.emitStreamFrame(run, frame)),
      live: createChildLiveActivity(Date.now(), task.status === 'running' ? 'running' : 'spawning'),
      ...(opts?.reusedChild ? { reusedChild: true } : {}),
    };
    return run;
  }

  getLiveProgress(taskId: string, taskStatus: XAgentTaskStatus, now = Date.now()): XAgentLiveProgress | undefined {
    const run = this.runs.get(taskId);
    if (!run) return undefined;
    return buildChildLiveProgress(run.live, taskStatus, run.settled, run.toolCallCount, now);
  }

  private emitStreamFrame(run: ActiveChildRun, frame: XAgentStreamFrame): void {
    if (run.settled) return;
    const task = this.store.get(run.taskId);
    if (!task || isXAgentTerminalStatus(task.status)) return;
    this.sessions.injectHostEvent(
      run.parentSessionId,
      buildXAgentToolPatchEvent(task, run.turnId, {
        progress: {
          line: frame.line,
          ...(frame.transcript !== undefined ? { transcript: frame.transcript } : {}),
          activity: { at: Date.now() },
        },
      }),
    );
  }

  syncCardApprovalState(task: XAgentTaskRecord): void {
    const run = this.runs.get(task.id);
    if (!run || run.settled || isXAgentTerminalStatus(task.status)) return;
    if (task.status === 'awaiting_approval') {
      run.wasAwaitingApproval = true;
      const line = task.pendingApproval?.title
        ? `Awaiting approval: ${task.pendingApproval.title}`
        : 'Awaiting approval…';
      run.stream.setLine(line, { force: true });
      this.sessions.injectHostEvent(
        run.parentSessionId,
        buildXAgentToolPatchEvent(task, run.turnId, {
          progress: { line, activity: { at: Date.now() } },
        }),
      );
      return;
    }
    if (run.wasAwaitingApproval && task.status === 'running') {
      run.wasAwaitingApproval = false;
      const line = 'Running…';
      run.stream.setLine(line, { force: true });
      this.sessions.injectHostEvent(
        run.parentSessionId,
        buildXAgentToolPatchEvent(task, run.turnId, {
          progress: { line, activity: { at: Date.now() } },
        }),
      );
    }
  }

  private recordChildToolEvent(run: ActiveChildRun, event: Extract<EngineEvent, { type: 'tool.upsert' }>): void {
    forwardChildToolUpsert(run.stream, run.seenTools, event, () => {
      run.toolCallCount += 1;
    });
  }

  async start(
    task: XAgentTaskRecord,
    initialPrompt: string,
    attachments: string[] | undefined,
    timeoutMin: number,
    opts?: ChildRunnerStartOptions,
  ): Promise<void> {
    const title = summarizeXAgentObjective(initialPrompt);
    const parentMeta = this.sessions.metaOf(task.parentSessionId);
    if (!parentMeta) {
      await this.failBeforeChildCreated(task.id, 'Parent session not found', undefined, title);
      return;
    }

    if (opts?.resume) {
      const cur = this.store.get(task.id);
      if (!cur || !canResumeXAgentTask(cur) || this.hasActive(task.id)) return;
      const activeUser = cur.childSessionId
        ? findActiveXAgentChildUser(this.store.listByParent(cur.parentSessionId), cur.childSessionId, cur.id)
        : undefined;
      if (activeUser) return;
      const now = Date.now();
      task = this.store.update(task.id, {
        status: 'spawning',
        closeReason: undefined,
        error: undefined,
        resultSummary: undefined,
        pendingApproval: undefined,
        endedAt: undefined,
        releasedAt: undefined,
        interruptedByRestart: undefined,
        returnedToParent: false,
        updatedAt: now,
        resumeCount: (cur.resumeCount ?? 0) + 1,
        lastResumeMode: opts.resume.mode,
        ...(opts.resume.mode === 'restarted_with_handover'
          ? {
              usageBeforeHandover: cur.usage,
              costBeforeHandover: cur.costUsd,
              timingBeforeHandover: timingOfRecord(cur),
              usageBaselineForRetask: undefined,
              costBaselineForRetask: undefined,
              timingBaselineForRetask: undefined,
            }
          : {}),
      }) ?? cur;
      xlog('info', 'task.resumed', {
        taskId: task.id,
        parentSessionId: task.parentSessionId,
        childSessionId: opts.resume.reuseChildSessionId,
        mode: opts.resume.mode,
        resumeCount: task.resumeCount,
      });
    }

    const reuseChildSessionId = opts?.resume?.reuseChildSessionId ?? opts?.retask?.reuseChildSessionId;
    const executionPrompt = opts?.resume?.executionPrompt ?? opts?.retask?.executionPrompt ?? initialPrompt;
    const progressLine = opts?.resume
      ? opts.resume.mode === 'resumed' ? 'Resuming…' : 'Restarting with handover…'
      : opts?.retask
        ? opts.retask.mode === 'retasked' ? 'Starting new task…' : 'Restarting with handover…'
        : undefined;
    const run = this.createRun(task, { title, resumed: !!opts?.resume, reusedChild: !!reuseChildSessionId });
    this.runs.set(task.id, run);
    this.armTimeout(run, timeoutMin);
    this.sessions.injectHostEvent(
      task.parentSessionId,
      buildXAgentToolOpenEvent(task, run.turnId, initialPrompt, progressLine ? { progressLine } : undefined),
    );

    let childMeta;
    try {
      if (reuseChildSessionId) {
        await this.sessions.closeDerived(reuseChildSessionId);
        if (run.settled) return;
        childMeta = this.sessions.metaOf(reuseChildSessionId);
        if (!childMeta) throw new Error('Original child session is no longer available');
        if (!run.preserveForRestart && !run.cancelled && !run.timedOut) {
          await this.sessions.configureDerivedForReuse(reuseChildSessionId, {
            ...(task.modelId ? { modelId: task.modelId } : {}),
            ...(task.effort ? { effort: task.effort } : {}),
            permissionMode: task.permissionMode,
          });
          childMeta = this.sessions.metaOf(reuseChildSessionId) ?? childMeta;
        }
      } else {
        const roleTag = task.role ? ` (${task.role})` : '';
        const parentIsWork = parentMeta.chatMode === 'work';
        childMeta = await this.sessions.createDerivedSession({
          engine: task.engine,
          cwd: parentIsWork ? parentMeta.cwd : '',
          workspaceId: parentIsWork ? parentMeta.workspaceId : undefined,
          modelId: task.modelId,
          effort: task.effort,
          agentPreset: task.agentPreset,
          permissionMode: task.permissionMode,
          planMode: false,
          worktree: parentIsWork && task.access === 'worktree',
          title: `Subagent${roleTag}`,
          parentSessionId: task.parentSessionId,
          derivedKind: 'xagent',
        });
      }
    } catch (err) {
      if (run.preserveForRestart) return;
      const msg = err instanceof Error ? err.message : String(err);
      await this.failBeforeChildCreated(task.id, msg, run);
      return;
    }

    run.childSessionId = childMeta.id;
    xlog('info', reuseChildSessionId ? 'child.resumed' : 'child.created', {
      taskId: task.id,
      parentSessionId: task.parentSessionId,
      childSessionId: childMeta.id,
      engine: task.engine,
      worktree: Boolean(childMeta.worktree),
    });

    const worktreePath = childMeta.worktree?.entries?.[0]?.path;
    const cur = this.store.get(task.id);
    if (run.preserveForRestart) {
      this.store.update(task.id, { childSessionId: childMeta.id, worktreePath });
      this.store.flushNow();
      xlog('info', 'child.retained', {
        taskId: task.id,
        parentSessionId: task.parentSessionId,
        childSessionId: childMeta.id,
        reason: 'application_shutdown',
      });
      return;
    }
    if (run.cancelled || run.timedOut || run.settled || !cur || isXAgentTerminalStatus(cur.status) || !this.sessions.hasSession(task.parentSessionId)) {
      this.store.update(task.id, {
        childSessionId: childMeta.id,
        worktreePath,
      });
      if (run.stopGate) await run.stopGate;
      if (!run.settled && cur && !isXAgentTerminalStatus(cur.status)) {
        await this.finishTerminal(run, {
          status: 'cancelled',
          closeReason: run.parentClosed ? 'parent_closed' : 'cancelled',
          skipTerminalXlog: true,
        });
      } else {
        await this.releaseRun(run, run.parentClosed ? 'parent_closed' : 'cancelled_during_spawn');
      }
      return;
    }

    const runningTask = this.store.update(task.id, {
      childSessionId: childMeta.id,
      worktreePath,
      status: transitionXAgentStatus(cur.status, 'running'),
    });
    if (runningTask) {
      this.sessions.injectHostEvent(task.parentSessionId, buildHostBackgroundEvent(runningTask, { lastEvent: 'running' }));
      this.sessions.injectHostEvent(
        task.parentSessionId,
        buildXAgentToolPatchEvent(runningTask, run.turnId, {
          progress: { line: 'Running…', activity: { at: Date.now() } },
        }),
      );
    }
    this.store.flushNow();
    this.hooks.onTaskChanged(task.id);

    touchChildLiveActivity(run.live, Date.now(), 'running');
    run.initialTranscriptBaseline = reuseChildSessionId ? (this.sessions.transcript(childMeta.id)?.trim() ?? '') : '';

    this.attachChildSubscriptions(run, childMeta.id, timeoutMin);

    xlog('info', 'child.prompted', {
      taskId: task.id,
      parentSessionId: task.parentSessionId,
      childSessionId: childMeta.id,
      kind: opts?.resume?.mode ?? opts?.retask?.mode ?? 'initial',
    });

    try {
      const dispatchEffort = task.effort !== undefined ? (childMeta.effort ?? task.effort) : undefined;
      const res = await this.sessions.prompt(childMeta.id, executionPrompt, attachments, dispatchEffort, 'auto');
      if (!run.settled && !run.stopGate && !run.cancelled && !run.timedOut && !run.preserveForRestart && res && typeof res === 'object' && res.delivered === false) {
        await this.finishTerminal(run, {
          status: 'failed',
          closeReason: 'failed',
          error: res.reason ?? 'Child session prompt was not delivered',
        });
      }
    } catch (err) {
      if (!run.settled && !run.stopGate && !run.cancelled && !run.timedOut && !run.preserveForRestart) {
        const errMessage =
          run.lastError ??
          (err && typeof err === 'object' && 'fullMessage' in err && typeof err.fullMessage === 'string'
            ? err.fullMessage
            : err instanceof Error
              ? (redactErrorMessage(err.message) ?? err.message)
              : (redactErrorMessage(String(err)) ?? String(err)));
        await this.finishTerminal(run, {
          status: 'failed',
          closeReason: 'failed',
          error: errMessage,
        });
      }
    }
  }

  async sendFollowUp(
    taskId: string,
    message: string,
    attachments?: string[],
  ): Promise<{ ok: boolean; steered?: boolean; error?: string }> {
    const run = this.runs.get(taskId);
    const task = this.store.get(taskId);
    if (!run || run.settled || run.cancelled || run.timedOut || run.stopGate || !task || isXAgentTerminalStatus(task.status) || !task.childSessionId) {
      return { ok: false, error: 'Task is not running' };
    }
    xlog('info', 'child.prompted', {
      taskId,
      parentSessionId: task.parentSessionId,
      childSessionId: task.childSessionId,
      kind: 'followup',
    });
    try {
      const steered = await this.sessions.steer(task.childSessionId, message, attachments);
      if (steered) {
        touchChildLiveActivity(run.live);
        this.store.touchActivity(taskId);
        this.hooks.onTaskChanged(taskId);
        return { ok: true, steered: true };
      }

      const st = this.sessions.statusOf(task.childSessionId);
      if (st === 'idle') {
        const followUpEffort =
          task.effort !== undefined ? (this.sessions.metaOf(task.childSessionId)?.effort ?? task.effort) : undefined;
        const res = await this.sessions.prompt(task.childSessionId, message, attachments, followUpEffort, 'auto');
        if (res && typeof res === 'object' && res.delivered === false) {
          return { ok: false, error: res.reason ?? 'Child session declined prompt' };
        }
        touchChildLiveActivity(run.live);
        this.store.touchActivity(taskId);
        this.hooks.onTaskChanged(taskId);
        return { ok: true, steered: false };
      }
      return { ok: false, error: 'Child engine does not support mid-turn steer while busy' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async cancel(taskId: string, opts?: { parentClosed?: boolean; reason?: string }): Promise<void> {
    const run = this.runs.get(taskId);
    const task = this.store.get(taskId);
    if (!task) return;
    if (run) {
      if (run.settled) {
        await (run.terminalPromise ?? this.releaseRun(run, opts?.reason ?? 'already_settled'));
        return;
      }
      if (!run.stopGate) {
        run.cancelled = true;
        if (opts?.parentClosed) run.parentClosed = true;
      }
    }
    if (isXAgentTerminalStatus(task.status)) {
      if (run) await this.releaseRun(run, opts?.reason ?? 'already_terminal');
      return;
    }

    const closeReason = opts?.parentClosed ? 'parent_closed' : 'cancelled';
    const targetRun: ActiveChildRun = run ?? this.createRun(task, { cancelled: true, parentClosed: !!opts?.parentClosed });
    this.runs.set(taskId, targetRun);

    await this.terminateWithAbort(targetRun, {
      status: 'cancelled',
      closeReason,
      logCancel: { parentSessionId: task.parentSessionId, reason: opts?.reason ?? closeReason },
    });
  }

  private attachChildSubscriptions(run: ActiveChildRun, childSessionId: string, timeoutMin: number): void {
    run.unsubEvents = this.sessions.subscribe(childSessionId, (event: EngineEvent) => {
      if (run.settled) return;
      if (event.type === 'turn.started') {
        // 切号重跑新回合时清掉上一槽位残留的错误，避免后续状态失败沿用过期配额文案。
        run.lastError = undefined;
      }
      updateTurnResetTracking(run, event);
      recordChildActivityEvent(run.live, event);
      if (event.type === 'permission.request') {
        this.approvals.relay(run.taskId, childSessionId, event);
        return;
      }
      if (event.type === 'permission.resolved') {
        this.approvals.onChildResolved(run.taskId, event.requestId);
        return;
      }
      if (event.type === 'error') {
        run.lastError = event.fullMessage ?? event.message;
        return;
      }
      if (event.type === 'session.status') {
        const prevChildStatus = run.lastChildStatus;
        run.lastChildStatus = event.status;
        if (event.status === 'error' && event.detail) {
          if (!run.lastError) run.lastError = event.detail;
          return;
        }
        if (event.status === 'running') {
          const curTask = this.store.get(run.taskId);
          if (curTask && !isXAgentTerminalStatus(curTask.status)) {
            this.sessions.injectHostEvent(
              run.parentSessionId,
              buildHostBackgroundEvent(curTask, { lastEvent: 'running' }),
            );
          }
          // 仅在状态真正转入 running 时刷新活跃戳；引擎回合内重复广播 running 不得推进排序时间（契约 24）。
          if (prevChildStatus !== 'running') {
            this.store.touchActivity(run.taskId, Date.now());
            this.hooks.onTaskChanged(run.taskId);
          }
          return;
        }
        return;
      }
      if (event.type === 'session.meta') {
        const modelId = typeof event.patch?.modelId === 'string' ? event.patch.modelId.trim() : '';
        if (modelId && modelId !== 'default' && modelId !== run.lastObservedModel) {
          run.lastObservedModel = modelId;
          const curTask = this.store.get(run.taskId);
          const updatedTask =
            this.store.update(run.taskId, {
              resolvedModel: modelId,
              ...(curTask ? { updatedAt: curTask.updatedAt } : {}),
            }) ?? curTask;
          if (updatedTask && !isXAgentTerminalStatus(updatedTask.status)) {
            this.sessions.injectHostEvent(
              run.parentSessionId,
              buildXAgentToolPatchEvent(updatedTask, run.turnId, { resolvedModel: modelId }),
            );
          }
        }
        return;
      }
      if (event.type === 'tool.upsert') {
        this.recordChildToolEvent(run, event);
        this.pushProgress(run, event.toolName ? `tool:${event.toolName}` : 'tool');
        return;
      }
      if (event.type === 'text.delta') {
        run.stream.pushText(event.text);
        this.pushProgress(run, 'writing');
        return;
      }
      if (event.type === 'thinking.delta') {
        run.stream.pushThink(event.text);
        this.pushProgress(run, 'thinking');
      }
    });

    const settleMs = this.hooks.settleOverrides?.settleMs ?? this.sessions.settleWindowMs(this.store.get(run.taskId)!.engine);
    run.unsubSettle = settleEngineTurn({
      sessionId: childSessionId,
      subscribe: (sid, listener) => this.sessions.subscribe(sid, listener),
      automatedPromptBlockingStatus: (sid) => this.sessions.automatedPromptBlockingStatus(sid),
      pendingAccountRecovery: (sid) => this.sessions.pendingAccountRecovery(sid),
      settleMs,
      verifyMs: this.hooks.settleOverrides?.verifyMs,
      busyMaxWaitMs: this.hooks.settleOverrides?.busyMaxWaitMs,
      bgDrainMaxWaitMs: this.hooks.settleOverrides?.bgDrainMaxWaitMs,
      logScope: 'session',
      onSettled: (result) => {
        void this.handleSettled(run, result);
      },
    });

    this.armTimeout(run, timeoutMin);
  }

  private armTimeout(run: ActiveChildRun, timeoutMin: number): void {
    if (run.timeoutTimer) {
      clearTimeout(run.timeoutTimer);
      run.timeoutTimer = undefined;
    }
    const timeoutMs = Math.max(60_000, timeoutMin * 60_000);
    run.timeoutTimer = setTimeout(() => {
      void this.handleTimeout(run, timeoutMin);
    }, timeoutMs);
    run.timeoutTimer.unref?.();
  }

  private pushProgress(run: ActiveChildRun, label: string): void {
    const now = Date.now();
    if (now - run.lastProgressPushAt < PROGRESS_THROTTLE_MS) return;
    run.lastProgressPushAt = now;
    const cur = this.store.get(run.taskId);
    if (!cur || isXAgentTerminalStatus(cur.status)) return;
    // 流式增量仅刷新后台 rail 状态行；严禁在此推进 task.updatedAt / activeAt，避免多进行中 XAgent 对话在排序中竞相超车（契约 24/682）。
    this.sessions.injectHostEvent(run.parentSessionId, buildHostBackgroundEvent(cur, { lastEvent: label }));
  }

  private async handleTimeout(run: ActiveChildRun, timeoutMin: number): Promise<void> {
    if (run.settled || run.cancelled || run.timedOut || run.stopGate) return;
    run.timedOut = true;
    xlog('warn', 'task.timed_out', {
      taskId: run.taskId,
      parentSessionId: run.parentSessionId,
      childSessionId: run.childSessionId,
      timeoutMin,
    });
    await this.terminateWithAbort(run, {
      status: 'timed_out',
      closeReason: 'timed_out',
      error: `Subagent timed out after ${timeoutMin} minute(s)`,
    });
  }

  /** 按单一完整口径择优挑选用量快照（B3：防跨口径混拼，防双计）。
   *  优先级：取消后单调增强的会话累计快照 → 取消前会话累计快照 → settle 回合累计。 */
  private pickAuthoritativeUsage(
    childSessionId: string | undefined,
    postSnap: XAgentSessionUsageSnapshot | undefined,
    preSnap: XAgentSessionUsageSnapshot | undefined,
    settleResult: TurnSettleResult | undefined,
    fallbackModel?: string,
  ): { snapshot: XAgentSessionUsageSnapshot; fromSnapshot: boolean } | undefined {
    const postTok = totalUsageTokens(postSnap?.usage);
    const preTok = totalUsageTokens(preSnap?.usage);
    let chosen: XAgentSessionUsageSnapshot | undefined;
    let fromSnapshot = false;
    if (postSnap && postTok > 0 && postTok >= preTok) {
      chosen = postSnap;
      fromSnapshot = true;
    } else if (preSnap && preTok > 0) {
      chosen = preSnap;
      fromSnapshot = true;
    } else if (settleResult && hasPositiveUsageTokens(settleResult.usage)) {
      const model = settleResult.resolvedModel ?? fallbackModel;
      const usageWithCtx =
        settleResult.usage.contextUsed === undefined && settleResult.contextUsed !== undefined
          ? { ...settleResult.usage, contextUsed: settleResult.contextUsed }
          : settleResult.usage;
      const settleTiming = timingFromSettleResult(settleResult);
      chosen = {
        usage: usageWithCtx,
        ...(model ? { resolvedModel: model } : {}),
        ...settleTiming,
      };
    }
    if (!chosen) return undefined;
    if (chosen.costUsd === undefined && childSessionId) {
      const costUsd = this.safeEstimateCostUsd(
        childSessionId,
        chosen.usage,
        chosen.usage.contextUsed,
        chosen.resolvedModel ?? fallbackModel,
      );
      if (costUsd !== undefined) {
        return { snapshot: { ...chosen, costUsd }, fromSnapshot };
      }
    }
    return { snapshot: chosen, fromSnapshot };
  }

  /** 先取快照再真正 abort 子会话（待有限窗口后才进 finishTerminal 释放运行时），
   *  通过 `stopGate` 防止 wait 期间 `handleSettled` 抢跑释放（B2）。 */
  private safeCaptureUsageSnapshot(childSessionId: string | undefined): XAgentSessionUsageSnapshot | undefined {
    if (!childSessionId) return undefined;
    try {
      return this.sessions.captureUsageSnapshot?.(childSessionId);
    } catch {
      return undefined;
    }
  }

  private safeEstimateCostUsd(
    childSessionId: string | undefined,
    usage: UsageInfo,
    contextUsed: number | undefined,
    model: string | undefined,
  ): number | undefined {
    if (!childSessionId) return undefined;
    try {
      return this.sessions.estimateCostUsd?.(childSessionId, usage, contextUsed, model);
    } catch {
      return undefined;
    }
  }

  private readChildTranscript(
    run: ActiveChildRun,
    childSessionId: string | undefined,
    opts?: { fallbackToStreamOnMask?: boolean },
  ): string {
    return resolveEffectiveChildTranscript({
      childSessionId,
      parentClosed: run.parentClosed,
      hasSession: (sid) => this.sessions.hasSession(sid),
      readTranscript: (sid) => this.sessions.transcript(sid),
      baseline: run.initialTranscriptBaseline,
      sawTurnReset: !!run.sawTurnTranscriptReset,
      reusedChild: !!run.reusedChild,
      streamTranscript: run.stream.transcript,
      fallbackToStreamOnMask: opts?.fallbackToStreamOnMask,
    });
  }

  private async terminateWithAbort(
    run: ActiveChildRun,
    opts: {
      status: 'cancelled' | 'timed_out';
      closeReason: 'cancelled' | 'parent_closed' | 'timed_out';
      error?: string;
      logCancel?: { parentSessionId: string; reason: string };
    },
  ): Promise<void> {
    if (run.settled) {
      await run.terminalPromise;
      return;
    }
    if (run.stopGate) {
      await run.stopGate;
      await run.terminalPromise;
      return;
    }

    let releaseGate!: () => void;
    run.stopGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    try {
      const childSessionId = run.childSessionId ?? this.store.get(run.taskId)?.childSessionId;
      if (childSessionId && !run.childSessionId) run.childSessionId = childSessionId;
      const preSnap = this.safeCaptureUsageSnapshot(childSessionId);
      const preTranscript = this.readChildTranscript(run, childSessionId);

      if (opts.logCancel) {
        xlog('info', 'task.cancelled', {
          taskId: run.taskId,
          parentSessionId: opts.logCancel.parentSessionId,
          reason: opts.logCancel.reason,
        });
      }

      if (childSessionId && this.sessions.hasSession(childSessionId)) {
        const waitMs = this.hooks.settleOverrides?.cancelAbortWaitMs ?? CANCEL_ABORT_WAIT_MS;
        run.abortOutcome = await raceWithTimeout(
          this.sessions.cancel(childSessionId).then(
            () => 'done' as const,
            () => 'err' as const,
          ),
          waitMs,
          'timeout' as const,
        );
      }

      if (run.settled) {
        await run.terminalPromise;
        return;
      }
      const postSnap = this.safeCaptureUsageSnapshot(childSessionId);
      const postTranscript = this.readChildTranscript(run, childSessionId);
      const salvagedSummary = salvageAbortedChildTranscript({
        parentClosed: run.parentClosed,
        preTranscript,
        postTranscript,
        streamTranscript: run.stream.transcript,
      });
      let pickedResult: { snapshot: XAgentSessionUsageSnapshot; fromSnapshot: boolean } | undefined;
      try {
        pickedResult = this.pickAuthoritativeUsage(
          childSessionId,
          postSnap,
          preSnap,
          run.pendingSettleResult,
          run.lastObservedModel,
        );
      } catch {
        // 快照/计价异常不得丢弃已抢救的正文，亦不得阻断 finishTerminal 收口
      }

      const picked = pickedResult?.snapshot;
      const hasCumulativeSnapshot = !!pickedResult?.fromSnapshot;
      const taskUsage = hasCumulativeSnapshot
        ? subtractRetaskUsage(picked?.usage, run.usageSubtract, picked?.resolvedModel ?? run.lastObservedModel)
        : picked?.usage;
      const taskCostUsd = hasCumulativeSnapshot ? subtractRetaskCost(picked?.costUsd, run.costSubtract) : picked?.costUsd;
      const taskTiming = hasCumulativeSnapshot ? subtractRetaskTiming(picked, run.timingSubtract) : timingOfRecord(picked);

      await this.finishTerminal(run, {
        status: opts.status,
        closeReason: opts.closeReason,
        ...compactDefined({
          error: opts.error,
          resultSummary: salvagedSummary,
          usage: taskUsage,
          costUsd: taskCostUsd,
          resolvedModel: picked?.resolvedModel || undefined,
          genMs: taskTiming?.genMs,
          rateMs: taskTiming?.rateMs,
          rateOutput: taskTiming?.rateOutput,
        }),
        skipTerminalXlog: true,
      });
    } finally {
      run.stopGate = undefined;
      releaseGate();
    }
  }

  private async handleSettled(run: ActiveChildRun, result: TurnSettleResult): Promise<void> {
    if (run.stopGate) {
      run.pendingSettleResult = result;
      await run.stopGate;
    }
    if (run.settled) return;
    const mapped = mapTurnStopReasonToXAgentStatus(result.stopReason, {
      parentClosed: run.parentClosed,
      timedOut: run.timedOut,
    });
    if (run.cancelled && mapped.status !== 'cancelled') {
      mapped.status = 'cancelled';
      mapped.closeReason = run.parentClosed ? 'parent_closed' : 'cancelled';
    } else if (run.timedOut && mapped.status !== 'timed_out') {
      mapped.status = 'timed_out';
      mapped.closeReason = 'timed_out';
    }
    const transcript = this.readChildTranscript(run, run.childSessionId, { fallbackToStreamOnMask: true });
    const summary = transcript || undefined;
    if (result.quotaExhausted && !transcript && mapped.status === 'completed') {
      mapped.status = 'failed';
      mapped.closeReason = 'failed';
    }
    const snap = this.safeCaptureUsageSnapshot(run.childSessionId);
    const snapTok = totalUsageTokens(snap?.usage);
    const resTok = totalUsageTokens(result.usage);
    const useSnapshot =
      snap != null &&
      snapTok > 0 &&
      (resTok <= 0 ||
        (result.usage.approx === true && snap.usage.approx !== true) ||
        (snap.usage.approx !== true && snapTok >= resTok));
    const effectiveUsage = useSnapshot ? snap.usage : result.usage;
    const effectiveModel = useSnapshot ? (snap.resolvedModel ?? result.resolvedModel) : result.resolvedModel;
    const rawTiming = useSnapshot
      ? (timingOfRecord(snap) ?? {})
      : timingFromSettleResult(result);
    const taskTiming = useSnapshot ? subtractRetaskTiming(rawTiming, run.timingSubtract) : rawTiming;
    const costUsd = useSnapshot && snap.costUsd !== undefined
      ? snap.costUsd
      : this.safeEstimateCostUsd(
          run.childSessionId,
          effectiveUsage,
          effectiveUsage.contextUsed ?? result.contextUsed,
          effectiveModel ?? run.lastObservedModel,
        );
    const taskUsage = useSnapshot
      ? subtractRetaskUsage(effectiveUsage, run.usageSubtract, effectiveModel ?? run.lastObservedModel)
      : effectiveUsage;
    const taskCostUsd = useSnapshot ? subtractRetaskCost(costUsd, run.costSubtract) : costUsd;
    const error =
      mapped.status === 'failed'
        ? (run.lastError ?? (result.quotaExhausted ? 'Quota exhausted' : 'Subagent failed'))
        : undefined;

    await this.finishTerminal(run, {
      status: mapped.status,
      closeReason: mapped.closeReason,
      ...compactDefined({
        resultSummary: summary,
        error,
        usage: taskUsage,
        costUsd: taskCostUsd,
        genMs: taskTiming.genMs,
        rateMs: taskTiming.rateMs,
        rateOutput: taskTiming.rateOutput,
        resolvedModel: effectiveModel,
        stopReason: result.stopReason,
      }),
    });
  }

  private async failBeforeChildCreated(
    taskId: string,
    error: string,
    existingRun?: ActiveChildRun,
    title?: string,
  ): Promise<void> {
    const task = this.store.get(taskId);
    if (!task) return;
    const run: ActiveChildRun = existingRun ?? this.createRun(task, { title });
    this.runs.set(taskId, run);
    await this.finishTerminal(run, {
      status: 'failed',
      closeReason: 'failed',
      error,
    });
  }

  private async finishTerminal(
    run: ActiveChildRun,
    outcome: {
      status: 'completed' | 'failed' | 'cancelled' | 'timed_out';
      closeReason: 'normal' | 'failed' | 'cancelled' | 'timed_out' | 'parent_closed';
      resultSummary?: string;
      error?: string;
      usage?: XAgentTaskRecord['usage'];
      costUsd?: number;
      genMs?: number;
      rateMs?: number;
      rateOutput?: number;
      resolvedModel?: string;
      stopReason?: string;
      skipTerminalXlog?: boolean;
    },
  ): Promise<void> {
    if (run.settled) {
      await run.terminalPromise;
      return;
    }
    run.settled = true;
    // 先同步创建并挂载 terminalPromise（含 absorbChanges → store.update → onTaskTerminal → releaseRun），
    // 让 absorbChanges 挂起窗口期内并发到达的 ChildRunner.cancel 等待整条终态收口完成后再返回。
    const terminalTask = this.finalizeTerminalRun(run, outcome);
    run.terminalPromise = terminalTask;
    await terminalTask;
  }

  private async finalizeTerminalRun(
    run: ActiveChildRun,
    outcome: {
      status: 'completed' | 'failed' | 'cancelled' | 'timed_out';
      closeReason: 'normal' | 'failed' | 'cancelled' | 'timed_out' | 'parent_closed';
      stopReason?: string;
      resultSummary?: string;
      error?: string;
      usage?: UsageInfo;
      costUsd?: number;
      resolvedModel?: string;
      genMs?: number;
      rateMs?: number;
      rateOutput?: number;
      skipTerminalXlog?: boolean;
    },
  ): Promise<void> {
    // 先把在途正文/思考尾条同步冲进 run.stream.transcript，再清理定时器与订阅，
    // 终态 Snapshot 卡片即可一次性带上完整转录，无竞态延迟帧。
    run.stream.close();
    this.cleanupTimersAndSubs(run);

    // I5 + 契约 643：终态转换前强行关闭并注销所有仍挂起的转发审批，投影异常不得阻断收口与释放。
    this.projectionStep(run, () => this.approvals.cancelForTask(run.taskId, outcome.closeReason));

    const cur = this.store.get(run.taskId);
    if (!cur || isXAgentTerminalStatus(cur.status)) {
      await this.releaseRun(run, outcome.closeReason);
      return;
    }

    if (run.access === 'shared' && run.childSessionId) {
      try {
        if (this.sessions.absorbChanges) {
          await this.sessions.absorbChanges(run.parentSessionId, run.childSessionId);
        } else {
          this.sessions.linkChanges(run.parentSessionId, run.childSessionId);
        }
      } catch {
        // 变更吸纳属尽力而为，不阻断主流程收口
      }
    }

    const endedAt = Date.now();
    const usage = mergeResumedUsage(
      run.usageBaseline,
      outcome.usage,
      outcome.resolvedModel ?? run.lastObservedModel ?? cur.resolvedModel ?? cur.modelId,
    );
    const costUsd = sumMetric(run.costBaseline, outcome.costUsd);
    const mergedTiming = mergeResumedTiming(run.timingBaseline, outcome);
    const updated = this.store.update(run.taskId, {
      status: transitionXAgentStatus(cur.status, outcome.status),
      closeReason: outcome.closeReason,
      endedAt,
      pendingApproval: undefined,
      ...(outcome.resultSummary !== undefined ? { recoverySnapshot: undefined } : {}),
      ...compactDefined({
        resolvedModel: outcome.resolvedModel || undefined,
        resultSummary: outcome.resultSummary,
        error: outcome.error,
        usage,
        costUsd,
        genMs: mergedTiming.genMs,
        rateMs: mergedTiming.rateMs,
        rateOutput: mergedTiming.rateOutput,
      }),
    });

    if (!outcome.skipTerminalXlog) {
      if (outcome.status === 'cancelled') {
        xlog('info', 'task.cancelled', {
          taskId: run.taskId,
          parentSessionId: run.parentSessionId,
          childSessionId: run.childSessionId,
          reason: outcome.closeReason,
        });
      } else {
        xlog('info', 'child.settled', {
          taskId: run.taskId,
          parentSessionId: run.parentSessionId,
          childSessionId: run.childSessionId,
          status: outcome.status,
          closeReason: outcome.closeReason,
          stopReason: outcome.stopReason,
          costUsd: outcome.costUsd,
        });
      }
    }

    this.projectionStep(run, () => {
      if (updated) {
        this.sessions.injectHostEvent(
          run.parentSessionId,
          buildHostBackgroundEvent(updated, { lastEvent: outcome.status }),
        );
        this.sessions.injectHostEvent(
          run.parentSessionId,
          buildXAgentToolTerminalEvent(updated, run.turnId, {
            title: run.title,
            resolvedModel: outcome.resolvedModel ?? run.lastObservedModel,
            text: outcome.resultSummary ?? outcome.error,
            toolCallCount: run.toolCallCount,
            transcript: run.stream.transcript,
          }),
        );
      }
      this.hooks.onTaskChanged(run.taskId);
    });
    this.projectionStep(run, () => this.hooks.onTaskTerminal(run.taskId));
    await this.releaseRun(run, outcome.closeReason);
  }

  private projectionStep(run: ActiveChildRun, step: () => void): void {
    try {
      step();
    } catch (err) {
      xlog('warn', 'child.projection_failed', {
        taskId: run.taskId,
        parentSessionId: run.parentSessionId,
        childSessionId: run.childSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private cleanupTimersAndSubs(run: ActiveChildRun): void {
    run.stream.cancel();
    if (run.timeoutTimer) {
      clearTimeout(run.timeoutTimer);
      run.timeoutTimer = undefined;
    }
    try {
      run.unsubSettle?.();
    } catch {
      // ignore
    }
    run.unsubSettle = undefined;
    try {
      run.unsubEvents?.();
    } catch {
      // ignore
    }
    run.unsubEvents = undefined;
  }

  private refreshTerminalUsageAfterClose(run: ActiveChildRun): void {
    if (!run.childSessionId) return;
    const task = this.store.get(run.taskId);
    if (!task || !isXAgentTerminalStatus(task.status)) return;
    const snapshot = this.sessions.captureUsageSnapshot?.(run.childSessionId);
    if (!snapshot || (!hasPositiveUsageTokens(snapshot.usage) && snapshot.costUsd === undefined)) return;
    const model = snapshot.resolvedModel ?? run.lastObservedModel ?? task.resolvedModel ?? task.modelId;
    const snapshotCost = snapshot.costUsd ?? this.sessions.estimateCostUsd?.(
      run.childSessionId,
      snapshot.usage,
      snapshot.usage.contextUsed,
      model,
    );
    const taskUsage = subtractRetaskUsage(snapshot.usage, run.usageSubtract, model);
    const usage = mergeResumedUsage(run.usageBaseline, taskUsage, model);
    const taskCostUsd = subtractRetaskCost(snapshotCost, run.costSubtract);
    const costUsd = sumMetric(run.costBaseline, taskCostUsd);
    const taskTiming = subtractRetaskTiming(snapshot, run.timingSubtract);
    const mergedTiming = mergeResumedTiming(run.timingBaseline, taskTiming);
    if (totalUsageTokens(usage) < totalUsageTokens(task.usage)) return;
    this.store.update(run.taskId, compactDefined({
      usage,
      costUsd,
      resolvedModel: model || undefined,
      genMs: mergedTiming.genMs,
      rateMs: mergedTiming.rateMs,
      rateOutput: mergedTiming.rateOutput,
      updatedAt: task.updatedAt,
    }));
  }

  private releaseRun(run: ActiveChildRun, reason: string): Promise<void> {
    const prev = run.releasePromise ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(async () => {
      this.cleanupTimersAndSubs(run);
      if (run.childSessionId && !run.childReleased && this.sessions.hasSession(run.childSessionId)) {
        run.childReleased = true;
        try {
          await raceWithTimeout(
            (run.parentClosed || reason === 'parent_closed'
              ? this.sessions.closeAndDeleteDerived(run.childSessionId)
              : this.sessions.closeDerived(run.childSessionId)
            ).catch(() => undefined),
            RELEASE_WAIT_MS,
            undefined,
          );
        } catch {
          // ignore
        }
        this.projectionStep(run, () => this.refreshTerminalUsageAfterClose(run));
      }
      if (!run.released) {
        run.released = true;
        const curTask = this.store.get(run.taskId);
        this.store.update(run.taskId, {
          releasedAt: Date.now(),
          ...(curTask ? { updatedAt: curTask.updatedAt } : {}),
        });
        this.store.flushNow();
        xlog('info', 'child.released', {
          taskId: run.taskId,
          parentSessionId: run.parentSessionId,
          childSessionId: run.childSessionId,
          reason,
          ...(run.abortOutcome ? { abortOutcome: run.abortOutcome } : {}),
        });
      }
      if (this.runs.get(run.taskId) === run) {
        this.runs.delete(run.taskId);
      }
    });
    run.releasePromise = next;
    return next;
  }

  async purgeDerivedSession(taskOrId: string | XAgentTaskRecord, reason: 'parent_closed' | 'retention_pruned'): Promise<void> {
    const task = typeof taskOrId === 'string' ? this.store.get(taskOrId) : taskOrId;
    if (!task?.childSessionId) return;
    const taskId = task.id;
    const run = this.runs.get(taskId);
    if (run && !run.settled) return;
    const hasRetainedReference = reason === 'retention_pruned' && this.store.listByParent(task.parentSessionId).some(
      (candidate) => candidate.id !== task.id && candidate.childSessionId === task.childSessionId,
    );
    if (hasRetainedReference) return;
    if (run) run.childReleased = true;
    if (this.sessions.hasSession(task.childSessionId)) {
      try {
        await raceWithTimeout(
          this.sessions.closeAndDeleteDerived(task.childSessionId).catch(() => undefined),
          RELEASE_WAIT_MS,
          undefined,
        );
      } catch {
        return;
      }
    }
    xlog('info', 'child.released', {
      taskId,
      parentSessionId: task.parentSessionId,
      childSessionId: task.childSessionId,
      reason,
    });
  }

  async dispose(): Promise<void> {
    const activeRuns = [...this.runs.values()];
    const releasable: ActiveChildRun[] = [];
    for (const run of activeRuns) {
      this.cleanupTimersAndSubs(run);
      this.approvals.cancelForTask(run.taskId, 'disposed');
      const retain = !run.settled && !run.stopGate && !run.cancelled && !run.timedOut && !run.parentClosed;
      if (!retain) {
        releasable.push(run);
        continue;
      }
      run.preserveForRestart = true;
      if (run.childSessionId && this.sessions.hasSession(run.childSessionId)) {
        const snap = this.safeCaptureUsageSnapshot(run.childSessionId);
        const fallbackModel = snap?.resolvedModel ?? run.lastObservedModel;
        const rawSnapshotCost = snap
          ? snap.costUsd ?? this.safeEstimateCostUsd(run.childSessionId, snap.usage, snap.usage.contextUsed, fallbackModel)
          : undefined;
        const snapshotCost = subtractRetaskCost(rawSnapshotCost, run.costSubtract);
        const snapshotUsage = snap ? subtractRetaskUsage(snap.usage, run.usageSubtract, fallbackModel) : undefined;
        const snapshotTiming = snap ? subtractRetaskTiming(snap, run.timingSubtract) : undefined;
        const usage = snapshotUsage && hasPositiveUsageTokens(snapshotUsage)
          ? mergeResumedUsage(run.usageBaseline, snapshotUsage, fallbackModel)
          : undefined;
        const costUsd = sumMetric(run.costBaseline, snapshotCost);
        const mergedTiming = snapshotTiming ? mergeResumedTiming(run.timingBaseline, snapshotTiming) : timingOfRecord(run.timingBaseline);
        const transcript = this.readChildTranscript(run, run.childSessionId, { fallbackToStreamOnMask: true });
        const curTask = this.store.get(run.taskId);
        this.store.update(run.taskId, compactDefined({
          usage,
          costUsd,
          genMs: mergedTiming?.genMs,
          rateMs: mergedTiming?.rateMs,
          rateOutput: mergedTiming?.rateOutput,
          resolvedModel: fallbackModel || undefined,
          recoverySnapshot: transcript || undefined,
          updatedAt: curTask?.updatedAt,
        }));
      }
      xlog('info', 'child.retained', {
        taskId: run.taskId,
        parentSessionId: run.parentSessionId,
        childSessionId: run.childSessionId,
        reason: 'application_shutdown',
      });
      if (this.runs.get(run.taskId) === run) this.runs.delete(run.taskId);
    }
    await Promise.all(releasable.map((run) => this.releaseRun(run, 'disposed')));
  }
}
