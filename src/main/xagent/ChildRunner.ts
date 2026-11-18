/**
 * ChildRunner — 跨引擎子代理会话生命周期执行器。
 *
 * 负责：
 *   1. 创建隔离派生子会话（`derivedKind: 'xagent'`）；
 *   2. 订阅子会话事件：路由审批请求（ApprovalRelay）、更新父会话宿主机后台任务进度；
 *   3. 用共享 `settleEngineTurn` 判定回合真正交卷（含空转帧延长与 bg drain 兜底）；
 *   4. 单任务绝对超时守护（taskTimeoutMin）；
 *   5. 终态即时释放子会话运行时与派生记录（`child.released` 满足 I8 5 分钟 SLA）。
 */

import { cutText } from '@shared/text';
import type { EngineEvent, UsageInfo } from '@shared/types';
import { XAGENT_RESULT_MAX_CHARS, type XAgentAccess, type XAgentTaskRecord } from '@shared/xagent';
import { isXAgentTerminalStatus, mapTurnStopReasonToXAgentStatus, transitionXAgentStatus } from '@shared/xagentStateMachine';
import { settleEngineTurn, type TurnSettleResult } from '../infra/turnSettle';
import type { ApprovalRelay } from './ApprovalRelay';
import type { XAgentSessionPort, XAgentSessionUsageSnapshot, XAgentStreamFrame, XAgentSubagentStream } from './ports';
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
  released: boolean;
  childDeleted: boolean;
  lastError?: string;
  lastProgressPushAt: number;
  lastActivityNotifyAt?: number;
  wasAwaitingApproval?: boolean;
  lastObservedModel?: string;
  toolCallCount: number;
  seenTools: Map<string, { settled: boolean }>;
  stream: XAgentSubagentStream;
  unsubEvents?: () => void;
  unsubSettle?: () => void;
  timeoutTimer?: NodeJS.Timeout;
  stopGate?: Promise<void>;
  pendingSettleResult?: TurnSettleResult;
  abortOutcome?: 'done' | 'err' | 'timeout';
  releasePromise?: Promise<void>;
}

const PROGRESS_THROTTLE_MS = 1_200;
const ACTIVITY_NOTIFY_THROTTLE_MS = 3_000;
const CANCEL_ABORT_WAIT_MS = 2_000;

function totalUsageTokens(usage?: UsageInfo): number {
  if (!usage) return 0;
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cachedInputTokens ?? 0);
}

function hasPositiveUsageTokens(usage?: UsageInfo): boolean {
  return totalUsageTokens(usage) > 0;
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

  private createRun(
    task: XAgentTaskRecord,
    opts?: { cancelled?: boolean; parentClosed?: boolean; title?: string },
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
      released: false,
      childDeleted: false,
      lastProgressPushAt: 0,
      toolCallCount: 0,
      seenTools: new Map(),
      stream: this.sessions.createSubagentStream((frame) => this.emitStreamFrame(run, frame)),
    };
    return run;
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
    const seen = run.seenTools.get(event.toolCallId);
    const displayTitle = event.title || event.toolName || event.toolCallId;
    const inputArg = event.content?.command ?? event.content?.diff?.path ?? event.locations?.[0];
    const terminal = event.status === 'completed' || event.status === 'failed' || event.status === 'canceled';
    if (!seen) {
      run.toolCallCount += 1;
      run.seenTools.set(event.toolCallId, { settled: terminal });
      run.stream.pushToolCall({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        text: displayTitle,
        input: inputArg,
        toolKind: event.toolKind,
      });
      if (terminal) {
        run.stream.pushToolResult({
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          text: displayTitle,
          output: event.content?.text,
          ok: event.status !== 'failed' && event.status !== 'canceled',
        });
      }
      return;
    }
    if (terminal && !seen.settled) {
      seen.settled = true;
      run.stream.pushToolResult({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        text: displayTitle,
        output: event.content?.text,
        ok: event.status !== 'failed' && event.status !== 'canceled',
      });
    }
  }

  async start(
    task: XAgentTaskRecord,
    initialPrompt: string,
    attachments: string[] | undefined,
    timeoutMin: number,
  ): Promise<void> {
    const title = summarizeXAgentObjective(initialPrompt);
    const parentMeta = this.sessions.metaOf(task.parentSessionId);
    if (!parentMeta) {
      await this.failBeforeChildCreated(task.id, 'Parent session not found', undefined, title);
      return;
    }

    const run = this.createRun(task, { title });
    this.runs.set(task.id, run);
    this.armTimeout(run, timeoutMin);
    this.sessions.injectHostEvent(
      task.parentSessionId,
      buildXAgentToolOpenEvent(task, run.turnId, initialPrompt),
    );

    let childMeta;
    try {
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
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.failBeforeChildCreated(task.id, msg, run);
      return;
    }

    run.childSessionId = childMeta.id;
    xlog('info', 'child.created', {
      taskId: task.id,
      parentSessionId: task.parentSessionId,
      childSessionId: childMeta.id,
      engine: task.engine,
      worktree: Boolean(childMeta.worktree),
    });

    const worktreePath = childMeta.worktree?.entries?.[0]?.path;
    const cur = this.store.get(task.id);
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
    this.hooks.onTaskChanged(task.id);

    this.attachChildSubscriptions(run, childMeta.id, timeoutMin);

    xlog('info', 'child.prompted', {
      taskId: task.id,
      parentSessionId: task.parentSessionId,
      childSessionId: childMeta.id,
      kind: 'initial',
    });

    try {
      const res = await this.sessions.prompt(childMeta.id, initialPrompt, attachments, task.effort, 'auto');
      if (!run.settled && !run.stopGate && !run.cancelled && !run.timedOut && res && typeof res === 'object' && res.delivered === false) {
        await this.finishTerminal(run, {
          status: 'failed',
          closeReason: 'failed',
          error: res.reason ?? 'Child session prompt was not delivered',
        });
      }
    } catch (err) {
      if (!run.settled && !run.stopGate && !run.cancelled && !run.timedOut) {
        await this.finishTerminal(run, {
          status: 'failed',
          closeReason: 'failed',
          error: err instanceof Error ? err.message : String(err),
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
        this.store.touchActivity(taskId);
        this.hooks.onTaskChanged(taskId);
        return { ok: true, steered: true };
      }

      const st = this.sessions.statusOf(task.childSessionId);
      if (st === 'idle') {
        const res = await this.sessions.prompt(task.childSessionId, message, attachments, task.effort, 'auto');
        if (res && typeof res === 'object' && res.delivered === false) {
          return { ok: false, error: res.reason ?? 'Child session declined prompt' };
        }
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
        await this.releaseRun(run, opts?.reason ?? 'already_settled');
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
      if (event.type === 'permission.request') {
        this.approvals.relay(run.taskId, childSessionId, event);
        return;
      }
      if (event.type === 'permission.resolved') {
        this.approvals.onChildResolved(run.taskId, event.requestId);
        return;
      }
      if (event.type === 'error') {
        run.lastError = event.message;
        return;
      }
      if (event.type === 'session.status') {
        if (event.status === 'error' && event.detail) {
          if (!run.lastError) run.lastError = event.detail;
          return;
        }
        if (event.status === 'running') {
          const now = Date.now();
          this.store.touchActivity(run.taskId, now);
          run.lastActivityNotifyAt = now;
          const curTask = this.store.get(run.taskId);
          if (curTask && !isXAgentTerminalStatus(curTask.status)) {
            this.sessions.injectHostEvent(
              run.parentSessionId,
              buildHostBackgroundEvent(curTask, { lastEvent: 'running' }),
            );
          }
          this.hooks.onTaskChanged(run.taskId);
          return;
        }
        return;
      }
      if (event.type === 'session.meta') {
        const modelId = typeof event.patch?.modelId === 'string' ? event.patch.modelId.trim() : '';
        if (modelId && modelId !== 'default' && modelId !== run.lastObservedModel) {
          run.lastObservedModel = modelId;
          const updatedTask = this.store.update(run.taskId, { resolvedModel: modelId }) ?? this.store.get(run.taskId);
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
    this.store.touchActivity(run.taskId, now);
    const task = this.store.get(run.taskId) ?? cur;
    this.sessions.injectHostEvent(run.parentSessionId, buildHostBackgroundEvent(task, { lastEvent: label }));
    if (now - (run.lastActivityNotifyAt ?? 0) >= ACTIVITY_NOTIFY_THROTTLE_MS) {
      run.lastActivityNotifyAt = now;
      this.hooks.onTaskChanged(run.taskId);
    }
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
  ): XAgentSessionUsageSnapshot | undefined {
    const postTok = totalUsageTokens(postSnap?.usage);
    const preTok = totalUsageTokens(preSnap?.usage);
    let chosen: XAgentSessionUsageSnapshot | undefined;
    if (postSnap && postTok > 0 && postTok >= preTok) {
      chosen = postSnap;
    } else if (preSnap && preTok > 0) {
      chosen = preSnap;
    } else if (settleResult && hasPositiveUsageTokens(settleResult.usage)) {
      const model = settleResult.resolvedModel ?? fallbackModel;
      const usageWithCtx =
        settleResult.usage.contextUsed === undefined && settleResult.contextUsed !== undefined
          ? { ...settleResult.usage, contextUsed: settleResult.contextUsed }
          : settleResult.usage;
      chosen = {
        usage: usageWithCtx,
        ...(model ? { resolvedModel: model } : {}),
        ...(settleResult.usage.durationMs !== undefined && settleResult.usage.durationMs > 0
          ? { genMs: settleResult.usage.durationMs }
          : {}),
      };
    }
    if (!chosen) return undefined;
    if (chosen.costUsd === undefined && childSessionId) {
      const costUsd = this.sessions.estimateCostUsd?.(
        childSessionId,
        chosen.usage,
        chosen.usage.contextUsed,
        chosen.resolvedModel ?? fallbackModel,
      );
      if (costUsd !== undefined) {
        return { ...chosen, costUsd };
      }
    }
    return chosen;
  }

  /** 先取快照再真正 abort 子会话（待有限窗口后才进 finishTerminal 删会话），
   *  通过 `stopGate` 防止 wait 期间 `handleSettled` 抢跑删会话（B2）。 */
  private async terminateWithAbort(
    run: ActiveChildRun,
    opts: {
      status: 'cancelled' | 'timed_out';
      closeReason: 'cancelled' | 'parent_closed' | 'timed_out';
      error?: string;
      logCancel?: { parentSessionId: string; reason: string };
    },
  ): Promise<void> {
    if (run.settled) return;
    if (run.stopGate) {
      await run.stopGate;
      return;
    }

    let releaseGate!: () => void;
    run.stopGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    try {
      const childSessionId = run.childSessionId ?? this.store.get(run.taskId)?.childSessionId;
      if (childSessionId && !run.childSessionId) run.childSessionId = childSessionId;
      const preSnap = childSessionId ? this.sessions.captureUsageSnapshot?.(childSessionId) : undefined;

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

      if (run.settled) return;
      const postSnap = childSessionId ? this.sessions.captureUsageSnapshot?.(childSessionId) : undefined;
      const picked = this.pickAuthoritativeUsage(
        childSessionId,
        postSnap,
        preSnap,
        run.pendingSettleResult,
        run.lastObservedModel,
      );

      await this.finishTerminal(run, {
        status: opts.status,
        closeReason: opts.closeReason,
        ...(opts.error !== undefined ? { error: opts.error } : {}),
        ...(picked?.usage ? { usage: picked.usage } : {}),
        ...(picked?.costUsd !== undefined ? { costUsd: picked.costUsd } : {}),
        ...(picked?.resolvedModel ? { resolvedModel: picked.resolvedModel } : {}),
        ...(picked?.genMs !== undefined ? { genMs: picked.genMs } : {}),
        ...(picked?.rateMs !== undefined ? { rateMs: picked.rateMs } : {}),
        ...(picked?.rateOutput !== undefined ? { rateOutput: picked.rateOutput } : {}),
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
    const transcript = run.childSessionId ? this.sessions.transcript(run.childSessionId).trim() : '';
    const summary = transcript ? cutText(transcript, XAGENT_RESULT_MAX_CHARS) : undefined;
    if (result.quotaExhausted && !transcript && mapped.status === 'completed') {
      mapped.status = 'failed';
      mapped.closeReason = 'failed';
    }
    const snap = run.childSessionId ? this.sessions.captureUsageSnapshot?.(run.childSessionId) : undefined;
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
    const genMs = useSnapshot ? (snap.genMs ?? result.usage?.durationMs) : (result.usage?.durationMs ?? snap?.genMs);
    const rateMs = useSnapshot ? snap.rateMs : undefined;
    const rateOutput = useSnapshot ? snap.rateOutput : undefined;
    const costUsd = useSnapshot && snap.costUsd !== undefined
      ? snap.costUsd
      : run.childSessionId
        ? this.sessions.estimateCostUsd?.(
            run.childSessionId,
            effectiveUsage,
            effectiveUsage.contextUsed ?? result.contextUsed,
            effectiveModel ?? run.lastObservedModel,
          )
        : undefined;
    const error =
      mapped.status === 'failed'
        ? (run.lastError ?? (result.quotaExhausted ? 'Quota exhausted' : 'Subagent failed'))
        : undefined;

    await this.finishTerminal(run, {
      status: mapped.status,
      closeReason: mapped.closeReason,
      resultSummary: summary,
      error,
      usage: effectiveUsage,
      costUsd,
      ...(genMs !== undefined && genMs > 0 ? { genMs } : {}),
      ...(rateMs !== undefined && rateMs > 0 ? { rateMs } : {}),
      ...(rateOutput !== undefined && rateOutput > 0 ? { rateOutput } : {}),
      resolvedModel: effectiveModel,
      stopReason: result.stopReason,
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
    if (run.settled) return;
    run.settled = true;
    // 先把在途正文/思考尾条同步冲进 run.stream.transcript，再清理定时器与订阅，
    // 终态 Snapshot 卡片即可一次性带上完整转录，无竞态延迟帧。
    run.stream.close();
    this.cleanupTimersAndSubs(run);

    // I5：终态转换前强行关闭并注销所有仍挂起的转发审批，避免孤儿审批留在父会话 UI。
    this.approvals.cancelForTask(run.taskId, outcome.closeReason);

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
    const updated = this.store.update(run.taskId, {
      status: transitionXAgentStatus(cur.status, outcome.status),
      closeReason: outcome.closeReason,
      endedAt,
      pendingApproval: undefined,
      ...(outcome.resolvedModel ? { resolvedModel: outcome.resolvedModel } : {}),
      ...(outcome.resultSummary !== undefined ? { resultSummary: outcome.resultSummary } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      ...(outcome.usage ? { usage: outcome.usage } : {}),
      ...(outcome.costUsd !== undefined ? { costUsd: outcome.costUsd } : {}),
      ...(outcome.genMs !== undefined ? { genMs: outcome.genMs } : {}),
      ...(outcome.rateMs !== undefined ? { rateMs: outcome.rateMs } : {}),
      ...(outcome.rateOutput !== undefined ? { rateOutput: outcome.rateOutput } : {}),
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
    this.hooks.onTaskTerminal(run.taskId);

    await this.releaseRun(run, outcome.closeReason);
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

  private releaseRun(run: ActiveChildRun, reason: string): Promise<void> {
    const prev = run.releasePromise ?? Promise.resolve();
    const next = prev.then(async () => {
      this.cleanupTimersAndSubs(run);
      if (run.childSessionId && !run.childDeleted && this.sessions.hasSession(run.childSessionId)) {
        run.childDeleted = true;
        try {
          await this.sessions.closeAndDeleteDerived(run.childSessionId);
        } catch {
          // ignore
        }
      }
      if (!run.released) {
        run.released = true;
        this.store.update(run.taskId, { releasedAt: Date.now() });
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

  async dispose(): Promise<void> {
    const activeRuns = [...this.runs.values()];
    for (const run of activeRuns) {
      this.cleanupTimersAndSubs(run);
      this.approvals.cancelForTask(run.taskId, 'disposed');
      if (!run.settled && !run.stopGate && run.childSessionId && this.sessions.hasSession(run.childSessionId)) {
        const snap = this.sessions.captureUsageSnapshot?.(run.childSessionId);
        if (snap && hasPositiveUsageTokens(snap.usage)) {
          const fallbackModel = snap.resolvedModel ?? run.lastObservedModel;
          const costUsd =
            snap.costUsd ??
            this.sessions.estimateCostUsd?.(run.childSessionId, snap.usage, snap.usage.contextUsed, fallbackModel);
          this.store.update(run.taskId, {
            usage: snap.usage,
            ...(costUsd !== undefined ? { costUsd } : {}),
            ...(snap.genMs !== undefined ? { genMs: snap.genMs } : {}),
            ...(snap.rateMs !== undefined ? { rateMs: snap.rateMs } : {}),
            ...(snap.rateOutput !== undefined ? { rateOutput: snap.rateOutput } : {}),
            ...(fallbackModel ? { resolvedModel: fallbackModel } : {}),
          });
        }
      }
    }
    await Promise.all(activeRuns.map((run) => this.releaseRun(run, 'disposed')));
  }
}
