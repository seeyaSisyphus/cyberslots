/**
 * claudeGoalRuntime — Claude Code 会话运行态控制器：
 *  - Goal 模式状态机（Stop-hook 续跑 / `active_goal` 权威面 / `pause` 死循环升级 / 30s 完成推断）
 *  - stdin 互斥排队（`waitEngineQuiesce` / `releaseEngineStdin`）与内部静默命令（`/effort`、`/goal clear`）
 *  - 权限模式切换（`set_permission_mode` + 拒绝回滚）、resume 用量补拉（`get_context_usage`）与压缩卡 id 配对
 */

import { randomUUID } from 'node:crypto';

import type { GoalControlAction, GoalInfo, PermissionMode } from '@shared/types';
import { CLAUDE_EFFORTS } from '@shared/engineModelCatalog';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import type { CanonicalFrameSink } from '../ir';
import { syntheticCardId } from '../toolCard';
import {
  clampEffortToListed,
  claudeSpawnEffortLevel,
  INTERNAL_COMMAND_STALE_GRACE_MS,
  INTERNAL_COMMAND_TIMEOUT_MS,
  MAX_STALE_INTERNAL_RESULTS,
  parseEffortOptions,
  RESUME_USAGE_TIMEOUT_MS,
} from './claudeWire';
import type {
  ClaudeDecodedActiveGoal,
  ClaudeDecodedCommandLifecycle,
  ClaudeDecodedResult,
} from './claudeWireDecoder';

function parseInternalCommandName(cmd: string): string {
  const trimmed = cmd.trim();
  if (!trimmed.startsWith('/')) return '';
  return trimmed.slice(1).split(/\s+/)[0]?.toLowerCase() ?? '';
}

export interface PendingInternalCommandMeta {
  readonly command: string;
  readonly uuid: string;
  state: 'sent' | 'queued' | 'started';
}

export interface ClaudeGoalRuntimeHost {
  readonly emitFrame: CanonicalFrameSink;
  emitGoalUpdate: (goal: GoalInfo | null) => void;
  emitUsageUpdate: (used: number, size: number) => void;
  hasChild: () => boolean;
  send: (obj: Record<string, unknown>) => boolean;
  sendInterrupt: () => void;
  captureSession: (rawId: unknown) => boolean | void;
  getTurnId: () => number;
  isDisposed: () => boolean;
  isPromptActive: () => boolean;
  getResetPendingOldSessionId: () => string | undefined;
  isResumingSpawn: () => boolean;
  hasCurrentTurnActivity: () => boolean;
  clearCancelRequested: () => void;
  sendInternalCommand?: (cmd: string) => Promise<void>;
}

export class ClaudeGoalRuntime {
  effort: string | undefined;
  appliedEffort: string | undefined;
  readonly effortFallbacks = new Set<string>();

  mode: PermissionMode;
  plan: boolean;
  appliedMode: { mode: PermissionMode; plan: boolean };
  readonly pendingModePushes = new Map<string, { mode: PermissionMode; plan: boolean }>();

  resumeUsageRequest: { requestId: string; timer: NodeJS.Timeout } | undefined;
  lastContextSize = 0;
  lastApiInputTokens = 0;
  injectedTurnActive = false;

  internalCommandDone: ((resultText?: string) => void) | undefined;
  internalCommandMeta: PendingInternalCommandMeta | undefined;
  staleInternalResults: number[] = [];
  private unconfirmedInternalCommands: Array<{ command: string; at: number }> = [];

  compactCardId: { turnId: number; id: string } | undefined;
  autoCompactCardId: { turnId: number; id: string } | undefined;

  goal: GoalInfo | null = null;
  goalAccumMs = 0;
  goalResumedAt = 0;
  goalPauseRequested = false;
  goalInterruptCount = 0;
  goalTokensAccum = 0;
  goalCompletionTimer: NodeJS.Timeout | undefined;
  goalCommandPending = false;
  goalCommandWaiters: Array<(claimed: boolean) => void> = [];
  goalHookWarned = false;
  goalHookBroken = false;
  goalEscalationClear = false;
  goalEscalationObjective: string | undefined;
  clearedGoalObjective: string | undefined;
  goalAuthority = false;

  engineIdleWaiters: Array<() => void> = [];
  engineStdinBusy = false;

  constructor(
    private readonly host: ClaudeGoalRuntimeHost,
    initial: { effort?: string; mode: PermissionMode; plan: boolean },
  ) {
    const cleanEffort = initial.effort?.trim();
    this.effort = cleanEffort && CLAUDE_EFFORTS.includes(cleanEffort) ? cleanEffort : undefined;
    this.appliedEffort = claudeSpawnEffortLevel(this.effort);
    this.mode = initial.mode;
    this.plan = initial.plan;
    this.appliedMode = { mode: initial.mode, plan: initial.plan };
  }

  // ------------------------------------------------ spawn / reset / dispose

  resetOnSpawn(): void {
    this.appliedEffort = claudeSpawnEffortLevel(this.effort);
    this.internalCommandMeta = undefined;
    this.staleInternalResults.length = 0;
    this.unconfirmedInternalCommands.length = 0;
    this.goalAuthority = false;
    this.clearedGoalObjective = undefined;
  }

  abortPendingInternalCommand(): void {
    this.internalCommandMeta = undefined;
    if (this.internalCommandDone) {
      const done = this.internalCommandDone;
      this.internalCommandDone = undefined;
      done('');
    }
  }

  resetOnConversationReset(): void {
    this.lastContextSize = 0;
    this.lastApiInputTokens = 0;
    this.clearResumeUsageRequest();
    this.staleInternalResults.length = 0;
    this.unconfirmedInternalCommands.length = 0;
    this.abortPendingInternalCommand();
    this.settleGoalCommand(false);
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
    this.goal = null;
    this.goalAccumMs = 0;
    this.goalResumedAt = 0;
    this.goalTokensAccum = 0;
    this.goalPauseRequested = false;
    this.goalInterruptCount = 0;
    this.goalHookWarned = false;
    this.goalHookBroken = false;
    this.goalEscalationClear = false;
    this.goalEscalationObjective = undefined;
    this.clearedGoalObjective = undefined;
    this.host.emitGoalUpdate(null);
  }

  dispose(): void {
    this.clearResumeUsageRequest();
    this.abortPendingInternalCommand();
    this.settleGoalCommand(false);
    this.staleInternalResults.length = 0;
    this.unconfirmedInternalCommands.length = 0;
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
    this.goal = null;
    this.goalAccumMs = 0;
    this.goalResumedAt = 0;
    this.goalTokensAccum = 0;
    this.goalPauseRequested = false;
    this.goalInterruptCount = 0;
    this.goalHookWarned = false;
    this.goalHookBroken = false;
    this.injectedTurnActive = false;
    this.goalEscalationClear = false;
    this.goalEscalationObjective = undefined;
    this.clearedGoalObjective = undefined;
    this.engineStdinBusy = false;
    this.settleEngineIdleWaiters();
  }

  onModelChanged(): void {
    if (this.effort) this.appliedEffort = undefined;
  }

  onGoalProposalApproved(): void {
    this.clearedGoalObjective = undefined;
    this.goalEscalationClear = false;
    this.goalEscalationObjective = undefined;
  }

  clearGoalCompletionTimer(): void {
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
  }

  recordStopHookFailure(): boolean {
    this.goalHookBroken = true;
    if (this.goalHookWarned) return false;
    this.goalHookWarned = true;
    return true;
  }

  accumulateGoalTokens(tokens: number): void {
    if (this.goal) this.goalTokensAccum += tokens;
  }

  // ------------------------------------------------ effort & internal cmds

  needsEffortSync(effort: string | undefined): boolean {
    return !!(effort && CLAUDE_EFFORTS.includes(effort) && effort !== this.appliedEffort);
  }

  /** 用户清除显式档位切回「跟随默认」时清空本地缓存档位，防止后续重拉进程在
   *  `buildSpawnArgs` 中继续拼旧 `--effort`（不发会改写用户 settings.json 的 `/effort auto`）。 */
  clearEffortOverride(): void {
    this.effort = undefined;
    this.appliedEffort = undefined;
  }

  /** 同步会话级思考档位覆盖（来自 `SessionManager.setEffort` 或无子进程时的首轮下发）：
   *  - 传 `undefined`/空白时清空覆盖；
   *  - 传合法档位时仅更新目标 `effort`（保留 `appliedEffort`，活跃进程下回合按需热切 `/effort`，重拉进程直带 `--effort`）。 */
  setEffortOverride(effort: string | undefined): void {
    const clean = effort?.trim();
    if (!clean) {
      this.clearEffortOverride();
      return;
    }
    if (CLAUDE_EFFORTS.includes(clean)) {
      this.effort = clean;
    }
  }

  async syncEffortBeforePrompt(effort: string | undefined): Promise<void> {
    if (this.needsEffortSync(effort)) {
      await this.applyEffort(effort!);
    }
  }

  /** 发一条内部静默 `/effort <level>` 回合热切思考档；若被引擎拒绝并需回落，串行等待回落完成再放行正文。 */
  async applyEffort(effort: string): Promise<void> {
    if (!this.host.hasChild() || this.host.isDisposed()) return;
    const resultText = await this.dispatchEffortLevel(effort);
    const fallback = resultText ? this.reconcileEffort(effort, resultText) : undefined;
    if (fallback && fallback !== effort && this.host.hasChild() && !this.host.isDisposed()) {
      await this.dispatchEffortLevel(fallback);
    }
  }

  private dispatchEffortLevel(effort: string): Promise<string> {
    if (!this.host.hasChild() || this.host.isDisposed()) return Promise.resolve('');
    this.appliedEffort = effort;
    this.effort = effort;
    const uuid = randomUUID();
    this.noteUnconfirmedInternalCommand('effort');
    return new Promise<string>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const done = (resultText?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        timer = undefined;
        if (this.internalCommandDone === done) {
          this.internalCommandDone = undefined;
          this.internalCommandMeta = undefined;
        }
        resolve(resultText ?? '');
        this.settleEngineIdleWaiters();
      };
      this.internalCommandDone = done;
      this.internalCommandMeta = { command: 'effort', uuid, state: 'sent' };
      timer = setTimeout(() => {
        this.expireInternalCommand();
        done('');
      }, INTERNAL_COMMAND_TIMEOUT_MS);
      timer.unref?.();
      this.host.send({
        type: 'user',
        uuid,
        message: { role: 'user', content: [{ type: 'text', text: `/effort ${effort}` }] },
      });
    });
  }

  /** 消费属于在途内部命令的 `command_lifecycle` 帧，防止排在后台通知之后时被前序 `result` 抢先兑现。 */
  handleInternalCommandLifecycle(ev: Pick<ClaudeDecodedCommandLifecycle, 'commandUuid' | 'state'>): boolean {
    const meta = this.internalCommandMeta;
    if (!meta || !ev.commandUuid || ev.commandUuid !== meta.uuid) return false;
    if (ev.state === 'queued') {
      meta.state = 'queued';
      return true;
    }
    if (ev.state === 'started') {
      meta.state = 'started';
      return true;
    }
    if (ev.state === 'cancelled' || ev.state === 'discarded' || ev.state === 'refused') {
      this.consumeUnconfirmedInternalCommand(meta.command);
      this.abortPendingInternalCommand();
      return true;
    }
    return true;
  }

  /** 判断当前到达的 `result` 是否真的属于在途内部静默命令（防止前序 task-notification 抢槽）。 */
  matchesPendingInternalCommandResult(
    ev: Pick<ClaudeDecodedResult, 'isError' | 'hasUsage' | 'numTurns' | 'localCommand' | 'resultText'>,
  ): boolean {
    if (!this.internalCommandDone) return false;
    const meta = this.internalCommandMeta;
    if (!meta) return true;
    const localCmd = ev.localCommand?.trim().toLowerCase();
    if (localCmd) return localCmd === meta.command;
    if (meta.state === 'queued') return false;
    if ((ev.resultText ?? '').trim() === 'No response requested.') return false;
    return true;
  }

  consumePendingInternalCommandResult(
    ev: Pick<ClaudeDecodedResult, 'localCommand' | 'resultText'>,
  ): void {
    const done = this.internalCommandDone;
    if (!done) return;
    const meta = this.internalCommandMeta;
    const localCmd = ev.localCommand?.trim().toLowerCase();
    if (meta && localCmd && localCmd === meta.command) {
      this.consumeUnconfirmedInternalCommand(meta.command);
    }
    done(ev.resultText ?? '');
  }

  expireInternalCommand(): void {
    const now = Date.now();
    this.pruneStaleInternalResults(now);
    this.staleInternalResults.push(now);
    while (this.staleInternalResults.length > MAX_STALE_INTERNAL_RESULTS) this.staleInternalResults.shift();
    log.debug('engine.claude', 'internal command ack timed out; late result will be swallowed', {
      pending: this.staleInternalResults.length,
    });
  }

  private pruneStaleInternalResults(now: number): void {
    if (this.staleInternalResults.length > 0) {
      this.staleInternalResults = this.staleInternalResults.filter(
        (at) => now - at <= INTERNAL_COMMAND_STALE_GRACE_MS,
      );
    }
    if (this.unconfirmedInternalCommands.length > 0) {
      this.unconfirmedInternalCommands = this.unconfirmedInternalCommands.filter(
        (entry) => now - entry.at <= INTERNAL_COMMAND_STALE_GRACE_MS,
      );
    }
  }

  private noteUnconfirmedInternalCommand(command: string): void {
    if (!command) return;
    const now = Date.now();
    this.pruneStaleInternalResults(now);
    this.unconfirmedInternalCommands.push({ command, at: now });
    while (this.unconfirmedInternalCommands.length > MAX_STALE_INTERNAL_RESULTS) {
      this.unconfirmedInternalCommands.shift();
    }
  }

  private hasUnconfirmedInternalCommand(command: string, now = Date.now()): boolean {
    this.pruneStaleInternalResults(now);
    return this.unconfirmedInternalCommands.some((entry) => entry.command === command);
  }

  private consumeUnconfirmedInternalCommand(command: string, now = Date.now()): void {
    this.pruneStaleInternalResults(now);
    const idx = this.unconfirmedInternalCommands.findIndex((entry) => entry.command === command);
    if (idx >= 0) this.unconfirmedInternalCommands.splice(idx, 1);
  }

  isStaleInternalCommandResult(
    ev: Pick<ClaudeDecodedResult, 'isError' | 'hasUsage' | 'numTurns' | 'localCommand'>,
    activePromptSlashCommand?: string,
  ): boolean {
    const now = Date.now();
    this.pruneStaleInternalResults(now);
    if (ev.isError) return false;
    if (this.host.hasCurrentTurnActivity()) return false;
    if (ev.hasUsage) return false;
    if (ev.numTurns !== 0) return false;
    if (this.staleInternalResults.length > 0) return true;
    const localCmd = ev.localCommand?.trim().toLowerCase();
    if (
      localCmd &&
      localCmd !== activePromptSlashCommand &&
      this.hasUnconfirmedInternalCommand(localCmd, now)
    ) {
      return true;
    }
    return false;
  }

  consumeStaleInternalResult(now: number, localCommand?: string): void {
    this.pruneStaleInternalResults(now);
    if (this.staleInternalResults.length > 0) this.staleInternalResults.shift();
    const localCmd = localCommand?.trim().toLowerCase();
    if (localCmd) this.consumeUnconfirmedInternalCommand(localCmd, now);
  }

  private reconcileEffort(requested: string, resultText: string): string | undefined {
    if (this.effortFallbacks.has(requested)) return undefined;
    const listed = parseEffortOptions(resultText);
    if (!listed.length || listed.includes(requested)) return undefined;
    const fallback = clampEffortToListed(requested, listed);
    this.effortFallbacks.add(requested);
    compatAudit.record('claude', 'rejected-method', `effort:${requested}`, { requested, listed, fallback });
    log.warn('engine.claude', 'effort level rejected by engine, clamping', { requested, listed, fallback });
    this.host.emitFrame({
      kind: 'system.notice',
      turnId: -1,
      text: fallback
        ? L(
            `当前 Claude Code 版本/模型不接受思考档 ${requested}，已按 ${fallback} 运行`,
            `This Claude Code version/model does not accept effort "${requested}"; running at "${fallback}"`,
          )
        : L(
            `当前 Claude Code 版本不支持思考档 ${requested}，已按引擎默认档运行`,
            `This Claude Code version does not support effort "${requested}"; using the engine default`,
          ),
    });
    return fallback && fallback !== requested ? fallback : undefined;
  }

  // ------------------------------------------------ mode / plan / context

  async setMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
    this.host.emitFrame({ kind: 'modes.update', current: mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    this.pushPermissionMode();
  }

  async setPlanMode(active: boolean): Promise<void> {
    this.plan = active;
    this.host.emitFrame({ kind: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: active });
    this.pushPermissionMode();
  }

  private pushPermissionMode(): void {
    if (!this.host.hasChild()) return;
    const requestId = `mode-${randomUUID().slice(0, 8)}`;
    this.pendingModePushes.set(requestId, { mode: this.mode, plan: this.plan });
    this.host.send({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'set_permission_mode', mode: this.plan ? 'plan' : (this.mode === 'auto' ? 'acceptEdits' : this.mode === 'yolo' ? 'bypassPermissions' : 'default') },
    });
  }

  handleModeResponse(requestId: string, subtype?: string, error?: string): void {
    const pending = this.pendingModePushes.get(requestId);
    if (!pending) return;
    this.pendingModePushes.delete(requestId);
    if (subtype === 'success') {
      this.appliedMode = pending;
      return;
    }
    const reason = error ?? subtype ?? 'unknown';
    const prev = this.appliedMode;
    this.mode = prev.mode;
    this.plan = prev.plan;
    this.host.emitFrame({ kind: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    this.host.emitFrame({
      kind: 'system.notice',
      turnId: -1,
      text: L(
        `引擎拒绝切换权限模式（${reason}），已回退为 ${prev.mode}`,
        `Engine rejected the permission mode switch (${reason}); reverted to ${prev.mode}`,
      ),
    });
  }

  pullContextUsageOnResume(): void {
    this.clearResumeUsageRequest();
    if (!this.host.hasChild() || this.host.isDisposed()) return;
    if (!this.host.isResumingSpawn()) return;
    const requestId = `ctx-usage-${randomUUID().slice(0, 8)}`;
    const timer = setTimeout(() => {
      this.resumeUsageRequest = undefined;
      log.debug('engine.claude', 'get_context_usage timed out on resume — degraded silently', { requestId });
    }, RESUME_USAGE_TIMEOUT_MS);
    timer.unref?.();
    this.resumeUsageRequest = { requestId, timer };
    // detail:'summary' 仅用于 resume 的即时预取：引擎走本地估算立即回执，不串行调 token-count API
    // （默认 detail:'full' 会长时间 pending）。数值只作首帧占位，后续回合真实用量照常校正。
    this.host.send({ type: 'control_request', request_id: requestId, request: { subtype: 'get_context_usage', detail: 'summary' } });
  }

  handleContextUsageResponse(
    requestId: string,
    subtype?: string,
    error?: string,
    contextUsage?: { readonly totalTokens?: number; readonly maxTokens?: number },
  ): void {
    if (this.resumeUsageRequest?.requestId !== requestId) return;
    this.clearResumeUsageRequest();
    if (subtype !== 'success') {
      log.debug('engine.claude', 'get_context_usage rejected on resume', {
        requestId,
        error: error ?? subtype ?? '',
      });
      return;
    }
    const used = contextUsage?.totalTokens;
    const size = contextUsage?.maxTokens;
    if (used == null || size == null || size <= 0) {
      log.debug('engine.claude', 'get_context_usage response missing token fields on resume', { requestId });
      return;
    }
    this.lastContextSize = size;
    this.host.emitUsageUpdate(used, size);
  }

  clearResumeUsageRequest(): void {
    if (!this.resumeUsageRequest) return;
    clearTimeout(this.resumeUsageRequest.timer);
    this.resumeUsageRequest = undefined;
  }

  setContextWindow(size: number): void {
    if (size > 0) this.lastContextSize = size;
  }

  autoCompactCardIdFor(): string {
    const turnId = this.host.getTurnId();
    if (this.autoCompactCardId?.turnId !== turnId) {
      this.autoCompactCardId = { turnId, id: syntheticCardId('auto-compact') };
    }
    return this.autoCompactCardId.id;
  }

  compactCardIdFor(): string {
    const turnId = this.host.getTurnId();
    if (this.compactCardId?.turnId !== turnId) {
      this.compactCardId = { turnId, id: syntheticCardId('compact') };
    }
    return this.compactCardId.id;
  }

  applyCompactTokens(post: number | undefined): void {
    const used = post != null && post >= 0 ? post : 0;
    this.lastApiInputTokens = used;
    this.host.emitUsageUpdate(used, this.lastContextSize);
  }

  // ------------------------------------------------ goal & stdin quiesce

  async setGoal(objective: string): Promise<void> {
    const text = objective.trim();
    if (!text) throw new Error(L('goal 目标不能为空', 'Goal objective must not be empty'));
    if (this.host.isDisposed()) throw new Error('claude session disposed');
    await this.waitEngineQuiesce();
    let claimedPromise!: Promise<boolean>;
    try {
      clearTimeout(this.goalCompletionTimer);
      this.goalCompletionTimer = undefined;
      this.goalEscalationClear = false;
      this.goalEscalationObjective = undefined;
      if (this.goal) {
        this.clearedGoalObjective = this.goal.objective;
        this.goal = null;
        this.goalAccumMs = 0;
        this.goalResumedAt = 0;
        this.goalTokensAccum = 0;
        this.goalPauseRequested = false;
        this.goalInterruptCount = 0;
        await this.dispatchInternalCommand('/goal clear');
      }
      this.goal = {
        objective: text,
        status: 'active',
        tokensUsed: 0,
        timeUsedSeconds: 0,
        roundsStarted: undefined,
        lastReason: undefined,
      };
      this.clearedGoalObjective = undefined;
      this.goalAccumMs = 0;
      this.goalResumedAt = Date.now();
      this.goalTokensAccum = 0;
      this.goalPauseRequested = false;
      this.goalInterruptCount = 0;
      this.goalHookWarned = false;
      this.goalHookBroken = false;
      this.emitGoalUpdate();
      this.goalCommandPending = true;
      let timer: NodeJS.Timeout | undefined;
      claimedPromise = new Promise<boolean>((resolve) => {
        const settle = (ok: boolean): void => {
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          resolve(ok);
        };
        this.goalCommandWaiters.push(settle);
        timer = setTimeout(() => this.settleGoalCommand(false), 8_000);
        timer.unref?.();
      });
      try {
        this.host.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `/goal ${text}` }] } });
      } catch (err) {
        this.settleGoalCommand(false);
        throw err;
      }
    } finally {
      this.releaseEngineStdin();
    }
    const claimed = await claimedPromise;
    if (!claimed && this.goal?.status === 'active' && this.goal.objective === text) {
      const msg = L('目标命令未被引擎消费（8s 无回合开始）', 'Goal command was not consumed by the engine (no turn started within 8s)');
      compatAudit.record('claude', 'rejected-method', '/goal set', msg);
      log.warn('engine.claude', '/goal command not claimed by a turn');
      this.goal = { ...this.goal, status: 'blocked' };
      this.emitGoalUpdate();
      this.host.emitFrame({
        kind: 'system.notice',
        turnId: -1,
        text: L(
          `⚠ 设置目标失败：${msg}。请检查 claude CLI 版本是否支持 /goal 命令。`,
          `⚠ Failed to set goal: ${msg}. Please check if your claude CLI version supports the /goal command.`,
        ),
      });
    }
  }

  async controlGoal(action: GoalControlAction): Promise<void> {
    if (!this.goal) return;
    if (action === 'pause') {
      this.goalPauseRequested = true;
      this.goalInterruptCount = 0;
      clearTimeout(this.goalCompletionTimer);
      this.goalCompletionTimer = undefined;
      this.stopGoalClock();
      this.goal = { ...this.goal, status: 'paused', timeUsedSeconds: this.goalTimeSeconds() };
      this.emitGoalUpdate();
      return;
    }
    if (action === 'resume') {
      this.goalPauseRequested = false;
      this.goalInterruptCount = 0;
      this.goalHookWarned = false;
      this.goalHookBroken = false;
      clearTimeout(this.goalCompletionTimer);
      this.goalCompletionTimer = undefined;
      this.goal = { ...this.goal, status: 'active' };
      this.goalResumedAt = Date.now();
      this.emitGoalUpdate();
      return;
    }
    this.clearedGoalObjective = this.goal.objective;
    this.goal = null;
    this.goalAccumMs = 0;
    this.goalResumedAt = 0;
    this.goalTokensAccum = 0;
    this.goalPauseRequested = false;
    this.goalInterruptCount = 0;
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
    this.goalEscalationClear = false;
    this.goalEscalationObjective = undefined;
    this.emitGoalUpdate();
    try {
      await this.waitEngineQuiesce();
      try {
        await this.dispatchInternalCommand('/goal clear');
      } finally {
        this.releaseEngineStdin();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      compatAudit.record('claude', 'rejected-method', '/goal clear', msg);
    }
  }

  private stopGoalClock(): void {
    this.goalAccumMs += this.goalResumedAt ? Date.now() - this.goalResumedAt : 0;
    this.goalResumedAt = 0;
  }

  private goalTimeSeconds(): number {
    const ms = this.goalAccumMs + (this.goalResumedAt ? Date.now() - this.goalResumedAt : 0);
    return Math.round(ms / 1000);
  }

  emitGoalUpdate(): void {
    if (this.host.isDisposed()) return;
    this.host.emitGoalUpdate(this.goal);
  }

  handleActiveGoal(ev: ClaudeDecodedActiveGoal): void {
    const sid = ev.sessionId;
    const resetOld = this.host.getResetPendingOldSessionId();
    if (sid && resetOld && sid === resetOld) {
      log.info('engine.claude', 'ignoring late active_goal from reset conversation', { sessionId: sid });
      return;
    }
    if (this.host.captureSession(sid) === false) return;
    this.goalAuthority = true;
    if (!ev.hasValue) {
      compatAudit.record('claude', 'parse-error', 'active_goal:missing-value', ev.auditRaw ?? ev);
      return;
    }
    if (ev.valueKind === 'null') {
      this.handleAuthoritativeGoalCleared();
      return;
    }
    if (ev.valueKind === 'bad') {
      compatAudit.record('claude', 'parse-error', 'active_goal:bad-value', ev.auditRaw ?? ev);
      return;
    }
    const condition = ev.condition;
    if (!condition) {
      compatAudit.record('claude', 'parse-error', 'active_goal:missing-condition', ev.auditRaw ?? ev);
      return;
    }
    if (this.clearedGoalObjective !== undefined) {
      if (condition === this.clearedGoalObjective) return;
      this.clearedGoalObjective = undefined;
    }
    if (this.goalEscalationClear) {
      if (condition === this.goalEscalationObjective) return;
      this.goalEscalationClear = false;
      this.goalEscalationObjective = undefined;
    }
    const isNew = !this.goal || this.goal.status === 'complete' || this.goal.objective !== condition;
    if (isNew) {
      this.goalTokensAccum = 0;
      this.goalAccumMs = 0;
      this.goalResumedAt = Date.now();
      this.goalPauseRequested = false;
      this.goalInterruptCount = 0;
      this.goalHookWarned = false;
      this.goalHookBroken = false;
      this.goalEscalationClear = false;
      this.goalEscalationObjective = undefined;
    } else if (!this.goalPauseRequested && !this.goalResumedAt) {
      this.goalResumedAt = Date.now();
    }
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
    const iterations = ev.iterations;
    const lastReason = ev.lastReason;
    this.goal = {
      ...(isNew ? {} : (this.goal ?? {})),
      objective: condition,
      status: this.goalPauseRequested ? 'paused' : 'active',
      tokensUsed: this.goalTokensAccum,
      timeUsedSeconds: this.goalTimeSeconds(),
      roundsStarted: iterations ?? (isNew ? undefined : this.goal?.roundsStarted),
      lastReason,
    };
    this.emitGoalUpdate();
  }

  private handleAuthoritativeGoalCleared(): void {
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
    this.clearedGoalObjective = undefined;
    const had = this.goal;
    if (!had) return;
    this.stopGoalClock();
    if (had.status === 'complete') return;
    this.goal = {
      ...had,
      status: 'complete',
      tokensUsed: this.goalTokensAccum,
      timeUsedSeconds: this.goalTimeSeconds(),
      lastReason: undefined,
    };
    this.emitGoalUpdate();
  }

  settleGoalCommand(claimed: boolean): void {
    if (!this.goalCommandPending && this.goalCommandWaiters.length === 0) return;
    this.goalCommandPending = false;
    if (!claimed) this.host.clearCancelRequested();
    const waiters = this.goalCommandWaiters;
    this.goalCommandWaiters = [];
    for (const w of waiters) w(claimed);
    this.settleEngineIdleWaiters();
  }

  rollbackPendingGoalOnMismatch(): void {
    if (!this.goalCommandPending && this.goalCommandWaiters.length === 0) return;
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
    this.clearedGoalObjective = undefined;
    if (this.goal) {
      this.goal = null;
      this.goalAccumMs = 0;
      this.goalResumedAt = 0;
      this.goalTokensAccum = 0;
      this.goalPauseRequested = false;
      this.goalInterruptCount = 0;
      this.emitGoalUpdate();
    }
    this.settleGoalCommand(false);
  }

  async waitEngineQuiesce(promptMode = false): Promise<void> {
    for (;;) {
      if (this.host.isDisposed()) throw new Error('claude session disposed');
      if (promptMode && this.host.isPromptActive()) throw new Error(L('回合进行中，无法发送', 'Turn in flight — cannot send'));
      if (
        !this.engineStdinBusy &&
        !this.host.isPromptActive() &&
        !this.injectedTurnActive &&
        !this.goalCommandPending &&
        !this.internalCommandDone
      ) {
        this.engineStdinBusy = true;
        return;
      }
      await new Promise<void>((resolve) => this.engineIdleWaiters.push(resolve));
    }
  }

  releaseEngineStdin(): void {
    if (!this.engineStdinBusy) return;
    this.engineStdinBusy = false;
    this.settleEngineIdleWaiters();
  }

  settleEngineIdleWaiters(): void {
    const ws = this.engineIdleWaiters;
    this.engineIdleWaiters = [];
    for (const w of ws) w();
  }

  private dispatchInternalCommand(cmd: string): Promise<void> {
    return this.host.sendInternalCommand ? this.host.sendInternalCommand(cmd) : this.sendInternalCommand(cmd);
  }

  sendInternalCommand(cmd: string): Promise<void> {
    if (!this.host.hasChild() || this.host.isDisposed()) return Promise.resolve();
    const command = parseInternalCommandName(cmd);
    const uuid = randomUUID();
    this.noteUnconfirmedInternalCommand(command);
    return new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (this.internalCommandDone === done) {
          this.internalCommandDone = undefined;
          this.internalCommandMeta = undefined;
        }
        resolve();
        this.settleEngineIdleWaiters();
      };
      this.internalCommandDone = done;
      this.internalCommandMeta = command ? { command, uuid, state: 'sent' } : undefined;
      timer = setTimeout(() => {
        this.expireInternalCommand();
        done();
      }, INTERNAL_COMMAND_TIMEOUT_MS);
      timer.unref?.();
      this.host.send({
        type: 'user',
        uuid,
        message: { role: 'user', content: [{ type: 'text', text: cmd }] },
      });
    });
  }

  handleGoalContinuationInit(): void {
    if (!this.goal || this.goal.status === 'complete') return;
    clearTimeout(this.goalCompletionTimer);
    this.goalCompletionTimer = undefined;
    this.goalHookBroken = false;
    if (!this.goalPauseRequested) {
      if (!this.goalResumedAt) this.goalResumedAt = Date.now();
    }
    this.goal = {
      ...this.goal,
      ...(this.goalPauseRequested ? {} : { status: 'active' as const }),
      tokensUsed: this.goalTokensAccum,
      timeUsedSeconds: this.goalTimeSeconds(),
    };
    this.emitGoalUpdate();
    if (this.goalPauseRequested) {
      this.goalInterruptCount++;
      if (this.goalInterruptCount >= 3) {
        log.warn('engine.claude', 'goal pause interrupt loop — escalating to clear', { count: this.goalInterruptCount });
        this.goalEscalationObjective = this.goal.objective;
        this.clearedGoalObjective = this.goal.objective;
        this.goal = null;
        this.goalAccumMs = 0;
        this.goalResumedAt = 0;
        this.goalPauseRequested = false;
        this.goalInterruptCount = 0;
        this.emitGoalUpdate();
        this.host.emitFrame({
          kind: 'system.notice',
          turnId: -1,
          text: L(
            '⚠ 暂停无法生效，已自动清空目标（引擎 Stop hook 持续续跑）。',
            '⚠ Pause could not take effect — goal has been cleared (engine Stop hook kept restarting).',
          ),
        });
        this.host.sendInterrupt();
        this.goalEscalationClear = true;
      } else {
        this.host.sendInterrupt();
      }
    }
  }

  /** `finishTurn` 尾部：goal 完成推断定时器 + stdin 空闲唤醒 + pause 升级清除延迟落笔。 */
  onTurnFinished(compacting: boolean, stopReason: string): void {
    const goalInference = !this.goalAuthority || this.goalHookBroken;
    if (goalInference && !compacting && stopReason !== 'error' && stopReason !== 'interrupted' && this.goal?.status === 'active' && !this.host.isDisposed()) {
      clearTimeout(this.goalCompletionTimer);
      this.goalCompletionTimer = setTimeout(() => {
        this.goalCompletionTimer = undefined;
        if (this.goal?.status !== 'active' || this.host.isDisposed()) return;
        if (this.goalHookBroken) {
          log.warn('engine.claude', 'goal stalled — stop hook broken, marking blocked (not complete)', {
            objective: this.goal.objective,
            tokensAccum: this.goalTokensAccum,
          });
          this.stopGoalClock();
          this.goal = {
            ...this.goal,
            status: 'blocked',
            tokensUsed: this.goalTokensAccum,
            timeUsedSeconds: this.goalTimeSeconds(),
          };
          this.emitGoalUpdate();
          this.host.emitFrame({
            kind: 'system.notice',
            turnId: -1,
            text: L(
              '⚠ 目标停在中途（非完成）：Stop hook 报错导致自动续跑失效。可清除目标后以普通消息继续推进。',
              '⚠ Goal stalled mid-way (not complete): Stop hook error disabled automatic continuation. Clear the goal and continue with a normal message.',
            ),
          });
          return;
        }
        log.info('engine.claude', 'goal inferred complete (no continuation turn within window)', {
          objective: this.goal.objective,
          tokensAccum: this.goalTokensAccum,
        });
        this.stopGoalClock();
        this.goal = {
          ...this.goal,
          status: 'complete',
          tokensUsed: this.goalTokensAccum,
          timeUsedSeconds: this.goalTimeSeconds(),
        };
        this.emitGoalUpdate();
      }, 30_000);
      this.goalCompletionTimer.unref?.();
    } else if (this.goalCompletionTimer) {
      clearTimeout(this.goalCompletionTimer);
      this.goalCompletionTimer = undefined;
    }
    this.settleEngineIdleWaiters();
    if (this.goalEscalationClear) {
      this.goalEscalationClear = false;
      this.goalEscalationObjective = undefined;
      void this.dispatchInternalCommand('/goal clear').catch(() => undefined);
    }
  }
}
