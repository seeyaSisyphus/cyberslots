/**
 * ClaudeAdapter — drives one persistent `claude` child process in
 * bidirectional stream-json mode over stdio and translates its NDJSON
 * event stream into engine-agnostic `EngineEvent`s.
 *
 * 与 headless 引擎（每回合一进程）不同：Claude Code 的
 * `--input-format stream-json --output-format stream-json` 是「常驻进程 +
 * 多回合」模型。协议状态与子系统已下沉到 `claudeWire` / `claudeAgentInit` /
 * `claudeWorkflows` / `claudeSubagents` / `claudeControlPlane` / `claudeGoalRuntime` /
 * `claudeMessageRouter` / `claudeSystemRouter` / `claudeResultRouter`，
 * 本类保留外观门面、进程生命周期、看门狗与 NDJSON 行分发。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import type {
  ErrorRetryRateLimitPolicy,
  GoalControlAction,
  GoalInfo,
  PermissionMode,
  PlanEntry,
  ResolvedSubagentDef,
  ToolCallContent,
  UsageInfo,
} from '@shared/types';
import { normalizeErrorRaw } from '@shared/errorDetail';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import type {
  Compactable,
  ContextWindowAware,
  DialectCensusAware,
  EffortSyncable,
  EngineAdapter,
  Goalable,
  InFlightUsageSnapshot,
  RateLimitPolicyAware,
  Steerable,
  SteerCancellable,
  SteerCancelResult,
  SubagentConfigurable,
  TelemetryReadable,
} from '../EngineAdapter';
import { readInlineImage } from '../attachments';
import { compatAudit } from '../compatAudit';
import { awaitEngineTreeExit, killEngineTree } from '../killTree';
import {
  managedChildPathHint,
  registerDarwinManagedChild,
  unregisterDarwinManagedChild,
} from '../../platform/processOwnership';
import { isolateLinuxChildProcess } from '../../platform/linuxChildIsolation';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { CLAUDE_READONLY_ALLOWED_TOOLS, CLAUDE_READONLY_DISALLOWED_TOOLS, readOnlySystemInstruction } from '../readOnlyPolicy';
import {
  DialectCensusTracker,
  EngineSessionPipeline,
  reportProtocolIssue,
  TurnLifecycleKernel,
  TurnSettlementController,
  type DialectCensusSnapshot,
  type EmittedEventSink,
} from '../ir';
import { CLAUDE_PROTOCOL_PROFILE } from '../plugins/claude.plugin';
import { parseClaudeWireLine } from './dialect/wireParse';

/** 兼容旧引用：与插件 `CLAUDE_PROTOCOL_PROFILE` 同一对象（单源，见 plugins/claude.plugin.ts）。 */
export { CLAUDE_PROTOCOL_PROFILE as DEFAULT_CLAUDE_FALLBACK_PROFILE } from '../plugins/claude.plugin';
import type { QuestionFlowController } from '../lifecycle/questionFlowController';
import { createStdioLineReader } from '../stdioLines';
import type { TurnUsageAccumulator } from '../turnUsage';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { ClaudeAgentInit } from './claudeAgentInit';
import { ClaudeControlPlane } from './claudeControlPlane';
import { ClaudeGoalRuntime } from './claudeGoalRuntime';
import { ClaudeMessageRouter } from './claudeMessageRouter';
import { ClaudeResultRouter } from './claudeResultRouter';
import { ClaudeSubagents } from './claudeSubagents';
import { ClaudeSystemRouter } from './claudeSystemRouter';
import { decodeClaudeInboundObject, type ClaudeDecodedEvent } from './claudeWireDecoder';
import { ClaudeWorkflows } from './claudeWorkflows';
import { claudeModelWindows } from './modelWindows';
import {
  type ClaudeAdapterOptions,
  type ClaudeMonitorCard,
  type PendingPermission,
  type PendingQuestionFlow,
  MAX_STDOUT_BUFFER_CHARS,
  TURN_WATCHDOG_DEFAULT_MIN,
  USER_STOP_KILL_GRACE_MS,
  WATCHDOG_KILL_GRACE_MS,
  boundedSetAdd,
  claudeSpawnEffortLevel,
  effectiveClaudeMode,
  str,
} from './claudeWire';
import {
  claudeSpawnEnvWithBuiltinSwitches,
  claudeSupportsForwardSubagentText,
  claudeSupportsGoalCommand,
  readClaudeModelSlugs,
  resolveClaudeCli,
  resolveClaudeCustomModelId,
} from './resolveClaude';

export {
  CLAUDE_MODEL_SLUGS,
  clampEffortToListed,
  claudeSpawnEffortLevel,
  effectiveClaudeMode,
  parseEffortOptions,
  type ClaudeAdapterOptions,
} from './claudeWire';

function classifyExit(tail: string): 'client' | 'engine' | 'provider' {
  const m = tail.toLowerCase();
  if (m.includes('unauthenticated') || m.includes('401') || m.includes('403') || m.includes('login')) return 'provider';
  if (m.includes('quota') || m.includes('rate limit') || m.includes('429') || m.includes('overloaded')) return 'provider';
  if (m.includes('spawn') || m.includes('enoent')) return 'client';
  return 'engine';
}

function parseClaudeConfigCorruption(tail: string): { path: string } | undefined {
  const m =
    /Claude configuration file at (.+?) is corrupted: JSON Parse error/i.exec(tail) ??
    /Configuration error in (.+?): JSON Parse error/i.exec(tail);
  return m ? { path: m[1]!.trim() } : undefined;
}

/** Claude Code stream-json 适配器。 */
export class ClaudeAdapter
  implements
    EngineAdapter,
    SubagentConfigurable,
    Compactable,
    Steerable,
    SteerCancellable,
    Partial<Goalable>,
    TelemetryReadable,
    ContextWindowAware,
    DialectCensusAware,
    EffortSyncable,
    RateLimitPolicyAware
{
  private child: ChildProcessWithoutNullStreams | undefined;
  private sessionId = '';
  private disposed = false;
  private promptActive = false;
  private turnInterruptOrigin: 'user' | 'watchdog' | 'pending-cancel' | undefined;
  private modelId: string;
  private resolvedModel: string | undefined;
  private rateLimitPolicyGetter: (() => ErrorRetryRateLimitPolicy) | undefined;

  setRateLimitPolicyGetter(getter: () => ErrorRetryRateLimitPolicy): void {
    this.rateLimitPolicyGetter = getter;
  }

  private get turnId(): number {
    return this.turnSettlement.turnId;
  }

  private get cancelRequested(): boolean {
    return this.turnSettlement.isCancelRequested();
  }

  private set cancelRequested(v: boolean) {
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: v ? 'cancel-requested' : 'cancel-cleared',
    });
  }
  private engineCapabilities = new Set<string>();
  private announcedMeta = false;
  private ownSessionId = false;
  private readonly skillProposals: boolean;
  private lastActivityAt = 0;
  private turnDone: (() => void) | undefined;
  private turnWatchdog: NodeJS.Timeout | undefined;
  private watchdogPaused = false;
  private watchdogKillTimer: NodeJS.Timeout | undefined;
  private watchdogKilling = false;
  private stopKillTimer: NodeJS.Timeout | undefined;
  private stopKilling = false;
  private expectedResumeSessionId: string | undefined;
  private resumeMismatchAborted = false;
  private quietResumeFallback: boolean;
  private promptPreSyncContext: { isManualCompact: boolean; slashCommand?: string } | undefined;
  private activePromptSlashCommand: string | undefined;
  private resetPendingOldSessionId: string | undefined;
  private readonly pendingInterruptIds = new Set<string>();
  private lastInterruptSent = true;
  private readonly stderrTail: string[] = [];
  private readonly readOnly: boolean;
  private readOnlyInitMode: string | undefined;
  private readOnlyInitSeen = false;
  private readOnlyInitViolation: string | undefined;
  private readOnlySpawnArgs: string[] = [];
  private readOnlyHandshakeActive = false;
  private readOnlyHandshakeGotInit = false;
  private readOnlyHandshakeTimer: NodeJS.Timeout | undefined;
  private readOnlyHandshakeResolve: (() => void) | undefined;
  private readOnlyHandshakeReject: ((err: Error) => void) | undefined;
  private readOnlyHandshakePromise: Promise<void> | undefined;

  private readonly stdoutReader = createStdioLineReader({
    maxBufferedBytes: MAX_STDOUT_BUFFER_CHARS,
    onOverflow: () => compatAudit.record('claude', 'parse-error', 'stdout-buffer-overflow'),
    onLine: (raw) => {
      const line = raw.trim();
      if (line) this.handleLine(line);
    },
  });

  private readonly pipeline: EngineSessionPipeline;
  private readonly kernel: TurnLifecycleKernel;
  private readonly turnSettlement: TurnSettlementController;
  readonly dialectCensus = new DialectCensusTracker('claude');
  private hasSpawnedOnce = false;
  private forwardSubagentText?: boolean;
  private readonly toolCards: ToolCardController;
  private readonly agentInit: ClaudeAgentInit;
  private readonly subagents: ClaudeSubagents;
  private readonly workflows: ClaudeWorkflows;
  private readonly controlPlane: ClaudeControlPlane;
  private readonly goalRuntime: ClaudeGoalRuntime;
  private readonly messageRouter: ClaudeMessageRouter;
  private readonly systemRouter: ClaudeSystemRouter;
  private readonly resultRouter: ClaudeResultRouter;

  /** steer 返回 true 后引擎会异步 emit `steer.confirmed`（见 handleCommandLifecycle）。 */
  readonly steerConfirmable = true;
  /** 协议证据：异步命令可在下一回合边界被消费（`command_lifecycle started` 晚到）。 */
  readonly steerTurnTopology = 'hybrid' as const;

  /** 版本门（2.1.0+）：旧版 CLI 不支持 `/goal`，构造期不挂载这两个属性，使能力快照如实收紧。 */
  setGoal?: (objective: string) => Promise<void>;
  controlGoal?: (action: GoalControlAction) => Promise<void>;

  constructor(
    private readonly opts: ClaudeAdapterOptions,
    emit: EmittedEventSink,
  ) {
    this.modelId = opts.modelId || 'default';
    this.readOnly = opts.readOnly === true;
    this.skillProposals = opts.skillProposals === true;
    this.quietResumeFallback = opts.quietResumeFallback === true;
    this.sessionId = opts.resumeSessionId ? opts.resumeSessionId : opts.forkFromSessionId ? '' : randomUUID();
    if (!opts.resumeSessionId && !opts.forkFromSessionId) this.ownSessionId = true;

    this.pipeline = new EngineSessionPipeline({
      engine: 'claude',
      sessionId: this.sessionId || `claude:${opts.cwd}`,
      emit,
      profile: opts.protocolProfile ?? CLAUDE_PROTOCOL_PROFILE,
      toolCardOptions: {
        getCwd: () => this.opts.cwd,
        cleanTitle: 'execute-only',
        onLostContent: ({ toolCallId, lostKeys }) => {
          log.warn('engine.claude', 'tool card settle lost open structure — repaired in frame', {
            toolCallId,
            lostKeys,
          });
        },
      },
    });
    this.kernel = this.pipeline.turnKernel;
    this.toolCards = this.kernel.toolCards;
    this.turnSettlement = this.pipeline.settlement;

    this.agentInit = new ClaudeAgentInit(
      {
        emitFrame: (frame) => this.kernel.applyIntent(frame),
        toolCards: this.toolCards,
        hasChild: () => !!this.child,
        send: (obj) => this.send(obj),
        getCwd: () => this.opts.cwd,
        getCliEntry: () => this.opts.cliEntry,
        getMode: () => this.goalRuntime.mode,
        getPlan: () => this.goalRuntime.plan,
        getPendingModePushCount: () => this.goalRuntime.pendingModePushes.size,
        getTurnId: () => this.turnId,
        getModelId: () => this.modelId,
        getResolvedModel: () => this.resolvedModel,
        emitSubagentsUpdate: (patch) => this.kernel.applyIntent({ kind: 'subagents.update', ...patch }),
      },
      {
        subagentRoles: opts.subagentRoles,
        builtinAgentSwitches: opts.builtinAgentSwitches,
        builtinAgentTakeovers: opts.builtinAgentTakeovers,
        cliEntry: opts.cliEntry,
      },
    );

    this.subagents = new ClaudeSubagents({
      toolCards: this.toolCards,
      getSessionId: () => this.sessionId,
      getTurnId: () => this.turnId,
      isDisposed: () => this.disposed,
      isTurnActive: () => this.promptActive,
      hasOpenPermissionsOrQuestions: () => this.controlPlane.pendingPermissions.size > 0 || this.controlPlane.questions.flowCount > 0,
      hasInFlightForegroundWork: () => this.messageRouter.toolCallSeen.size > 0 || this.systemRouter.requestInFlight,
      getLastActivityAt: () => this.lastActivityAt,
      getLastUsage: () => this.subagents.lastUsage,
      tryHandleMonitorNotification: (ev) => this.workflows.tryHandleMonitorNotification(ev),
      cancelOpenMonitorCards: (onCleanIds) => this.workflows.cancelOpenMonitorCards(onCleanIds),
      countAliveMonitors: () => this.workflows.countAliveMonitors(),
      emitBackgroundStatus: (status) => this.kernel.applyIntent({ kind: 'background.status', ...status }),
      backgroundProfile: this.pipeline.profile.background,
      usageProfile: this.pipeline.profile.usage,
      subagentCardProfile: this.pipeline.profile.subagentCard,
      supportsForwardSubagentText: () =>
        (this.forwardSubagentText ??= claudeSupportsForwardSubagentText(this.opts.cliEntry)),
      finishTurn: (stopReason, startedAt, usage, durationMs, emitIdle) =>
        this.finishTurn(stopReason, startedAt, usage, durationMs, emitIdle),
    });

    this.workflows = new ClaudeWorkflows({
      toolCards: this.toolCards,
      backgroundUsage: this.subagents.backgroundUsage,
      getCwd: () => this.opts.cwd,
      getTurnId: () => this.turnId,
      registerBackground: (id, title) => this.subagents.bg.register(id, { title }),
      settleBackground: (o) => this.subagents.bg.settle(o),
      revokeBackground: (id) => this.subagents.bg.revoke(id),
      isBackgroundAlive: (id) => this.subagents.bg.isAlive(id),
      onMonitorSettled: (id) => this.subagents.cleanMonitorIds(id),
      markBgReceiptTombstone: (id) => boundedSetAdd(this.subagents.bgReceiptTombstones, id, 64),
    });

    this.controlPlane = new ClaudeControlPlane({
      kernel: this.kernel,
      steerKernel: this.pipeline.steer,
      emitQuestionCard: (payload) => this.kernel.applyIntent({ kind: 'permission.request', ...payload, isQuestion: true }),
      questionKernel: this.pipeline.question,
      settleQuestionsOnTurnEnd: (opts) => this.pipeline.settleQuestionsOnTurnEnd(opts),
      hasChild: () => !!this.child,
      send: (obj) => this.send(obj),
      hasCapability: (cap) => this.engineCapabilities.has(cap),
      captureSession: (rawId) => this.captureSession(rawId),
      buildUserContent: (t, a) => this.buildUserContent(t, a),
      getMode: () => this.goalRuntime.mode,
      isUnattended: () => this.opts.unattended === true,
      isReadOnly: () => this.readOnly,
      getSessionId: () => this.sessionId,
      isDisposed: () => this.disposed,
      isPromptActive: () => this.promptActive,
      isInjectedTurnActive: () => this.goalRuntime.injectedTurnActive,
      getTurnId: () => this.turnId,
      pauseTurnWatchdog: () => this.pauseTurnWatchdog(),
      resumeTurnWatchdog: () => this.resumeTurnWatchdog(),
      onGoalProposalApproved: () => this.goalRuntime.onGoalProposalApproved(),
      onVisibleOutput: () => this.messageRouter.markVisibleOutput(),
    });

    this.goalRuntime = new ClaudeGoalRuntime(
      {
        emitFrame: (frame) => this.kernel.applyIntent(frame),
        emitGoalUpdate: (goal) => this.kernel.applyIntent({ kind: 'goal.update', goal: goal ? { ...goal } : null }),
        emitUsageUpdate: (used, size) => this.kernel.applyIntent({ kind: 'usage.update', used, size }),
        hasChild: () => !!this.child,
        send: (obj) => this.send(obj),
        sendInterrupt: () => this.sendInterrupt(),
        captureSession: (rawId) => this.captureSession(rawId),
        getTurnId: () => this.turnId,
        isDisposed: () => this.disposed,
        isPromptActive: () => this.promptActive,
        getResetPendingOldSessionId: () => this.resetPendingOldSessionId,
        isResumingSpawn: () => !!(this.opts.resumeSessionId && !this.ownSessionId) || !!this.opts.forkFromSessionId,
        hasCurrentTurnActivity: () => this.messageRouter.hasTurnActivity(),
        clearCancelRequested: () => {
          this.cancelRequested = false;
        },
        sendInternalCommand: (cmd) => this.sendInternalCommand(cmd),
      },
      {
        effort: opts.effort || undefined,
        mode: this.readOnly ? 'default' : (opts.permissionMode ?? 'default'),
        plan: this.readOnly ? false : opts.planMode === true,
      },
    );

    this.messageRouter = new ClaudeMessageRouter({
      emitFrame: (frame) => this.kernel.applyIntent(frame),
      toolCards: this.toolCards,
      subagents: this.subagents,
      workflows: this.workflows,
      agentInit: this.agentInit,
      getCwd: () => this.opts.cwd,
      getTurnId: () => this.turnId,
      isInternalCommandDone: () => !!this.goalRuntime.internalCommandDone,
      updateLastApiInputTokens: (tokens) => {
        this.goalRuntime.lastApiInputTokens = tokens;
      },
      emitPlanUpdate: (turnId, entries) => this.kernel.applyIntent({ kind: 'plan.update', turnId, entries }),
      captureTaskPrompt: (raw) => captureTaskPrompt(raw),
    });

    this.systemRouter = new ClaudeSystemRouter({
      emitFrame: (frame) => this.kernel.applyIntent(frame),
      toolCards: this.toolCards,
      ...(this.pipeline.profile.compaction ? { compactionProfile: this.pipeline.profile.compaction } : {}),
      ...(this.pipeline.profile.retry ? { retryProfile: this.pipeline.profile.retry } : {}),
      agentInit: this.agentInit,
      controlPlane: this.controlPlane,
      goalRuntime: this.goalRuntime,
      messageRouter: this.messageRouter,
      subagents: this.subagents,
      workflows: this.workflows,
      captureSession: (rawId) => this.captureSession(rawId),
      setEngineCapabilities: (caps) => {
        this.engineCapabilities = caps;
      },
      clearOwnSessionId: () => {
        this.ownSessionId = false;
      },
      setResolvedModel: (m) => {
        this.resolvedModel = m;
        if (this.modelId) claudeModelWindows().recordAlias(this.modelId, m);
      },
      onInitFrame: (init) => this.handleReadOnlyInit(init),
      beginInjectedTurn: (userMessageUuids?: readonly string[]) => this.beginInjectedTurn(userMessageUuids),
      getTurnId: () => this.turnId,
      isPromptActive: () => this.promptActive,
      isTurnHeld: () => this.subagents.turnHeld,
      setTurnHeld: (held) => {
        this.subagents.turnHeld = held;
      },
      recordCompactOverflowTokens: (used) => {
        this.goalRuntime.lastApiInputTokens = used;
        this.kernel.applyIntent({ kind: 'usage.update', used, size: 0 });
      },
      getRateLimitPolicy: () => this.rateLimitPolicyGetter?.() ?? 'delay',
      abortBlockedRetry: async (turnId, opts) => {
        const childAtStart = this.child;
        const isTargetActive = (): boolean =>
          !this.disposed &&
          this.turnId === turnId &&
          (this.promptActive || this.goalRuntime.injectedTurnActive) &&
          this.child === childAtStart;
        if (!isTargetActive()) return;
        if (opts?.escalate) {
          if (childAtStart) {
            this.watchdogKilling = true;
            killEngineTree(childAtStart);
          }
          return;
        }
        this.lastInterruptSent = true;
        try {
          await this.cancel();
          if (!this.lastInterruptSent) {
            throw new Error('claude interrupt write failed');
          }
        } catch (err) {
          // P1-1 代际复核：仅当同一回合与同一子进程仍活跃时才强停，避免迟到失败误杀新回合。
          if (!isTargetActive()) {
            log.debug('engine.claude', 'ignored stale abortBlockedRetry failure after turn advanced', {
              turnId,
              error: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
          log.warn('engine.claude', 'cancel blocked retry failed; force-stopping claude process', {
            turnId,
            error: err instanceof Error ? err.message : String(err),
          });
          if (childAtStart) {
            this.watchdogKilling = true;
            killEngineTree(childAtStart);
          }
          throw err;
        }
      },
    });

    this.resultRouter = new ClaudeResultRouter(
      {
        kernel: this.kernel,
        turnSettlement: this.turnSettlement,
        usageProfile: this.pipeline.profile.usage,
        toolCards: this.toolCards,
        subagents: this.subagents,
        workflows: this.workflows,
        controlPlane: this.controlPlane,
        goalRuntime: this.goalRuntime,
        messageRouter: this.messageRouter,
        systemRouter: this.systemRouter,
        captureSession: (rawId) => this.captureSession(rawId),
        getResetPendingOldSessionId: () => this.resetPendingOldSessionId,
        getModelId: () => this.modelId,
        getResolvedModel: () => this.resolvedModel,
        getTurnId: () => this.turnId,
        isDisposed: () => this.disposed,
        isPromptActive: () => this.promptActive,
        hasTurnDone: () => !!this.turnDone,
        completeTurnDone: () => {
          this.promptActive = false;
          this.activePromptSlashCommand = undefined;
          this.turnInterruptOrigin = undefined;
          this.turnDone?.();
          this.turnDone = undefined;
        },
        clearTurnTimersOnFinish: () => this.clearTurnTimersOnFinish(),
        wasTurnInterrupted: () => this.turnInterruptOrigin !== undefined,
        clearTurnInterruptOrigin: () => {
          this.turnInterruptOrigin = undefined;
        },
        getActivePromptSlashCommand: () => this.activePromptSlashCommand,
        emitUsageUpdate: (used, size, costUsd) =>
          this.kernel.applyIntent({ kind: 'usage.update', used, size, ...(costUsd !== undefined ? { costUsd } : {}) }),
      },
      !opts.resumeSessionId,
    );

    if (claudeSupportsGoalCommand(opts.cliEntry)) {
      this.setGoal = async (objective: string) => {
        await this.goalRuntime.setGoal(objective);
      };
      this.controlGoal = async (action: GoalControlAction) => {
        await this.goalRuntime.controlGoal(action);
      };
    }
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<{ engineSessionId: string }> {
    this.kernel.setStatus('starting');
    this.spawnProcess();
    this.announceMeta();
    this.kernel.applyIntent({ kind: 'goal.update', goal: null });
    this.kernel.setStatus('idle');
    return { engineSessionId: this.sessionId };
  }

  private announceMeta(): void {
    if (this.announcedMeta) return;
    this.announcedMeta = true;
    this.kernel.applyIntent({ kind: 'models.update', current: this.modelId, available: readClaudeModelSlugs() });
    this.kernel.applyIntent({
      kind: 'modes.update',
      current: this.goalRuntime.mode,
      available: ['default', 'auto', 'yolo'],
      planMode: this.goalRuntime.plan,
    });
  }

  private handleProcessExit(code: number | null, signal: string | null): void {
    if (this.disposed) return;
    this.controlPlane.abandonOpenQuestions('cancel');
    this.controlPlane.abandonOpenPermissions();
    this.subagents.stopAllOutputPollers();
    this.subagents.cancelOpenSubagentCards();
    this.workflows.cancelOpenWorkflowCards();
    this.subagents.resetBackgroundLedger('spawn');
    if (this.stopKilling) {
      this.stopKilling = false;
      this.watchdogKilling = false;
      this.child = undefined;
      log.warn('engine.claude', 'engine killed to honor user stop', { code, signal: signal ?? 'none' });
      this.finishTurn('interrupted');
      return;
    }
    if (this.watchdogKilling) {
      this.watchdogKilling = false;
      this.child = undefined;
      log.warn('engine.claude', 'engine killed by turn watchdog', { code, signal: signal ?? 'none' });
      this.finishTurn('error');
      return;
    }
    if (
      this.opts.resumeSessionId &&
      !this.promptActive &&
      code !== 0 &&
      this.stderrTail.some((l) => l.includes('No conversation found'))
    ) {
      const quiet = this.quietResumeFallback;
      this.quietResumeFallback = false;
      log.warn('engine.claude', 'resume target missing, falling back to a fresh session', {
        staleSessionId: this.sessionId,
        code,
        signal: signal ?? 'none',
        quiet,
      });
      this.sessionId = randomUUID();
      this.ownSessionId = true;
      this.stderrTail.length = 0;
      this.child = undefined;
      this.spawnProcess();
      this.kernel.applyIntent({
        kind: 'session.meta',
        patch: { engineSessionId: this.sessionId, ...(quiet ? {} : { resumeDowngraded: true }) },
      });
      if (!quiet) {
        this.kernel.applyIntent({
          kind: 'error',
          source: 'engine',
          transient: false,
          code: 'conversation not found',
          message: L(
            '引擎端找不到本会话的记录（可能从未落盘或已被清理），已按新会话继续，历史将从本地重播。',
            'The engine has no record of this session (never persisted or since removed). Continuing in a fresh session; history will be replayed from local storage.',
          ),
        });
      }
      return;
    }
    log.warn('engine.claude', 'engine exited unexpectedly', {
      code,
      signal: signal ?? 'none',
      pid: this.child?.pid,
      promptActive: this.promptActive,
      stderrTail: this.stderrTail.slice(-8).join(' | '),
    });
    if (this.promptActive || this.goalRuntime.injectedTurnActive) {
      const tail = this.stderrTail.slice(-8).join('\n');
      this.kernel.applyIntent({
        kind: 'error',
        source: classifyExit(tail),
        code: 'process exited unexpectedly',
        message: `${L('claude 进程意外退出', 'claude process exited unexpectedly')} (code=${code} signal=${signal ?? 'none'})\n${tail}`.trim(),
      });
      this.finishTurn('error', undefined, undefined, undefined, false);
    } else {
      this.emitStartupConfigErrorIfAny();
    }
    this.kernel.setStatus('error', 'engine-exited');
    this.child = undefined;
  }

  private emitStartupConfigErrorIfAny(): void {
    const fullTail = this.stderrTail.join('\n');
    const config = parseClaudeConfigCorruption(fullTail);
    if (!config) return;
    const raw = normalizeErrorRaw(fullTail);
    this.kernel.applyIntent({
      kind: 'error',
      source: 'engine',
      code: 'claude.config.corrupt',
      message: L(
        `Claude Code 读取配置失败：${config.path} JSON 解析错误`,
        `Claude Code failed to read config: ${config.path} JSON parse error`,
      ),
      detail: {
        source: 'engine',
        cause: 'engine-config',
        impact: 'blocking',
        phase: 'config',
        configStage: 'parse',
        evidence: { sourceId: 'claude.state', locator: 'file', displayPath: config.path },
        code: 'claude.config.corrupt',
        ...(raw ? { raw } : {}),
      },
    });
  }

  private spawnProcess(): void {
    this.resumeMismatchAborted = false;
    this.stdoutReader.reset();
    this.expectedResumeSessionId =
      !this.opts.forkFromSessionId && !this.ownSessionId && this.sessionId ? this.sessionId : undefined;
    if (this.hasSpawnedOnce) {
      this.kernel.advanceEpoch();
    } else {
      this.hasSpawnedOnce = true;
    }
    const args = this.buildSpawnArgs();
    this.readOnlySpawnArgs = [...args];
    this.resetReadOnlyInitState();
    const spec = resolveClaudeCli(args, this.opts.cliEntry);
    const spawnEnv = claudeSpawnEnvWithBuiltinSwitches(spec, this.agentInit.builtinSwitches, this.skillProposals);
    const child = this.opts.createProcess
      ? this.opts.createProcess({
          command: spec.command,
          args: spec.args,
          cwd: this.opts.cwd,
          env: spawnEnv,
          shell: spec.shell ?? false,
        })
      : (spawn(spec.command, spec.args, {
          cwd: this.opts.cwd,
          shell: spec.shell ?? false,
          env: spawnEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        }) as ChildProcessWithoutNullStreams);
    this.child = child;
    if (child.pid && !this.opts.createProcess) {
      registerDarwinManagedChild({
        pid: child.pid,
        pathHint: managedChildPathHint(spec.command, spec.args, 'claude'),
        kind: 'claude',
      });
    }
    if (child.pid && !this.opts.createProcess) {
      void isolateLinuxChildProcess({ pid: child.pid, kind: 'engine-session', tag: 'claude' });
    }
    this.goalRuntime.resetOnSpawn();
    this.subagents.resetBackgroundLedger();
    this.controlPlane.resetGenerationSteers();
    this.turnInterruptOrigin = undefined;
    this.pendingInterruptIds.clear();
    this.workflows.monitorTaskIdToToolUse.clear();
    this.engineCapabilities.clear();
    this.messageRouter.resetOnSpawn();
    this.stopKilling = false;
    this.watchdogKilling = false;
    log.info('engine.claude', 'engine spawned', {
      command: spec.command,
      args: spec.args.join(' '),
      cwd: this.opts.cwd,
      pid: child.pid,
      resumed: !!this.opts.resumeSessionId && !this.ownSessionId,
      mcpServers: this.opts.mcpServerNames,
      shell: spec.shell ?? false,
    });
    if (spec.shell === true && this.opts.systemPrompt && /[\r\n]/.test(this.opts.systemPrompt)) {
      log.warn('engine.claude', 'shell launch with multiline system prompt may truncate trailing CLI arguments', {
        command: spec.command,
        resumed: !!this.expectedResumeSessionId,
      });
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      if (this.disposed || this.child !== child) return;
      this.stdoutReader.push(d);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      if (this.disposed || this.child !== child) return;
      for (const line of d.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 60) this.stderrTail.shift();
      }
    });
    child.on('error', (err) => {
      if (child.pid && !this.opts.createProcess) unregisterDarwinManagedChild(child.pid);
      if (this.disposed || this.child !== child) return;
      log.error('engine.claude', 'engine spawn failed', { command: spec.command }, err);
      this.kernel.applyIntent({ kind: 'error', source: 'client', message: `${L('无法启动 claude CLI', 'Failed to launch the claude CLI')}: ${err.message}` });
      this.kernel.setStatus('error', 'spawn-failed');
    });
    child.on('exit', (code, signal) => {
      if (child.pid && !this.opts.createProcess) unregisterDarwinManagedChild(child.pid);
      if (this.disposed || this.child !== child) return;
      this.handleProcessExit(code, signal);
    });
    if (!this.readOnly) this.syncAgentsInit();
    this.pullContextUsageOnResume();
  }

  private buildSpawnArgs(): string[] {
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--include-partial-messages',
      '--verbose',
      '--permission-prompt-tool', 'stdio',
    ];
    const forwardSubagentText = claudeSupportsForwardSubagentText(this.opts.cliEntry);
    this.forwardSubagentText = forwardSubagentText;
    if (forwardSubagentText) args.push('--forward-subagent-text');
    const model = this.resolveModelId();
    if (model) args.push('--model', model);
    if (this.readOnly) {
      args.push('--permission-mode', 'default');
      args.push('--tools', CLAUDE_READONLY_ALLOWED_TOOLS.join(','));
      args.push('--disallowedTools', ...CLAUDE_READONLY_DISALLOWED_TOOLS);
      args.push('--strict-mcp-config');
    } else {
      args.push('--permission-mode', effectiveClaudeMode(this.goalRuntime.mode, this.goalRuntime.plan));
      args.push('--allow-dangerously-skip-permissions');
    }
    const spawnEffort = claudeSpawnEffortLevel(this.goalRuntime.effort);
    if (spawnEffort) args.push('--effort', spawnEffort);
    if (this.opts.mcpConfigPath && !this.readOnly) args.push('--mcp-config', this.opts.mcpConfigPath);
    const systemPrompt = this.readOnly
      ? [readOnlySystemInstruction(), this.opts.systemPrompt?.trim()].filter(Boolean).join('\n\n')
      : this.opts.systemPrompt;
    if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
    if (this.opts.forkFromSessionId) {
      args.push('--resume', this.opts.forkFromSessionId, '--fork-session');
    } else if (this.ownSessionId && this.sessionId) {
      args.push('--session-id', this.sessionId);
    } else if (this.sessionId) {
      args.push('--resume', this.sessionId);
    }
    for (const dir of this.opts.extraDirs ?? []) args.push('--add-dir', dir);
    return args;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    clearTimeout(this.turnWatchdog);
    clearTimeout(this.watchdogKillTimer);
    clearTimeout(this.stopKillTimer);
    this.turnWatchdog = undefined;
    this.watchdogKillTimer = undefined;
    this.stopKillTimer = undefined;
    this.stopKilling = false;
    if (!this.subagents.backgroundUsage.isEmpty()) {
      const leftover = this.subagents.backgroundUsage.finish();
      this.subagents.backgroundUsage.reset();
      const calls = leftover?.apiCalls ?? 0;
      const tokens = leftover?.totalTokens ?? 0;
      compatAudit.record('claude', 'usage-dropped', `background usage dropped at dispose: apiCalls=${calls} tokens=${tokens}`);
      log.warn('claude', 'background usage dropped at dispose (not flushed to ledger)', { apiCalls: calls, tokens });
    }
    this.agentInit.resetGenerationState({ resetMcpFailureReported: false, resetAppliedKey: false });
    // 本地提问镜像在此摘除；K6 账本留给 `pipeline.dispose` 统一按 dispose 结清（逐卡裸 resolved）。
    this.controlPlane.dispose();
    if (this.turnDone) {
      this.turnDone();
      this.turnDone = undefined;
    }
    this.subagents.disposeOnSessionEnd();
    this.workflows.clearMonitorsOnSessionEnd();
    this.workflows.cancelOpenWorkflowCards();
    this.messageRouter.dispose();
    this.systemRouter.dispose();
    this.resultRouter.dispose();
    this.goalRuntime.dispose();
    this.turnInterruptOrigin = undefined;
    this.pipeline.dispose({ settleOpenTurn: false });
    const child = this.child;
    this.child = undefined;
    if (child) {
      killEngineTree(child);
      await awaitEngineTreeExit(child);
      if (child.pid && !this.opts.createProcess) unregisterDarwinManagedChild(child.pid);
    }
  }

  // ------------------------------------------------------------- actions

  private openPromptTurnSlot(isManualCompact: boolean, slashCommand?: string): void {
    const turnId = this.turnSettlement.turnId + 1;
    this.systemRouter.startManualCompactPrompt(isManualCompact, turnId);
    this.promptActive = true;
    this.activePromptSlashCommand = slashCommand;
    this.turnInterruptOrigin = undefined;
    this.systemRouter.resetOnTurnStart();
    this.goalRuntime.clearGoalCompletionTimer();
    this.messageRouter.resetOnTurnStart();
    this.kernel.beginPrompt({ turnId, emitFrames: false });
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'prompt-dispatched',
      turnId,
      exactTurnId: true,
      origin: isManualCompact ? 'compaction' : 'user',
    });
  }

  /** 同步会话级思考档位覆盖（由 SessionManager.setEffort 调用，避免与自动重试/队列/压缩的无参 prompt 混淆）。 */
  setEffort(effort: string | undefined): void {
    this.goalRuntime.setEffortOverride(effort);
  }

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    if (this.disposed) throw new Error('claude session disposed');
    if (this.promptActive) throw new Error(L('回合进行中，无法发送', 'Turn in flight — cannot send'));
    await this.goalRuntime.waitEngineQuiesce(true);
    this.restartForPendingAgents();
    let turnPromise: Promise<void> | undefined;
    try {
      const trimmedPrompt = text.trim();
      const promptSlashCommand = trimmedPrompt.startsWith('/')
        ? trimmedPrompt.slice(1).split(/\s+/)[0]?.toLowerCase() || undefined
        : undefined;
      const isManualCompact =
        this.systemRouter.compactTurnActive || promptSlashCommand === 'compact';
      if (!this.child) {
        if (effort) this.goalRuntime.setEffortOverride(effort);
        this.spawnProcess();
      }
      if (this.goalRuntime.needsEffortSync(effort)) {
        this.promptPreSyncContext = { isManualCompact, slashCommand: promptSlashCommand };
        try {
          await this.goalRuntime.applyEffort(effort!);
        } finally {
          this.promptPreSyncContext = undefined;
        }
        if (this.resumeMismatchAborted) return;
      }
      const pendingCancel = this.cancelRequested;
      const content = this.buildUserContent(text, attachments);
      this.openPromptTurnSlot(isManualCompact, promptSlashCommand);
      turnPromise = new Promise<void>((resolve) => {
        this.turnDone = () => {
          this.turnDone = undefined;
          this.promptActive = false;
          resolve();
        };
      });
      try {
        this.send({ type: 'user', message: { role: 'user', content } });
      } catch (err) {
        this.turnDone = undefined;
        this.promptActive = false;
        throw err;
      }
      if (this.resumeMismatchAborted) {
        if (this.turnDone) {
          this.turnDone();
        } else {
          this.promptActive = false;
        }
        return;
      }
      if (pendingCancel && this.turnDone) {
        this.sendInterrupt('pending-cancel');
      }
    } finally {
      this.goalRuntime.releaseEngineStdin();
    }
    if (this.turnDone) {
      this.watchdogPaused = false;
      this.armTurnWatchdog();
    }
    await turnPromise;
  }

  private buildUserContent(text: string, attachments?: string[]): Array<Record<string, unknown>> {
    const blocks: Array<Record<string, unknown>> = [];
    const pathRefs: string[] = [];
    const images: Array<Record<string, unknown>> = [];
    for (const path of attachments ?? []) {
      const img = readInlineImage(path);
      if (img) {
        images.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
      } else {
        pathRefs.push(path);
      }
    }
    let body = text;
    if (pathRefs.length) {
      const tag = L('[附件]', '[Attachment]');
      const notes = pathRefs.map((path) => `${tag} ${path}`).join('\n');
      body = body.trim() ? `${body}\n${notes}` : notes;
    }
    if (body.trim() || images.length === 0) blocks.push({ type: 'text', text: body });
    blocks.push(...images);
    return blocks;
  }

  async cancel(): Promise<void> {
    this.controlPlane.cancelOpenQuestions();
    this.controlPlane.cancelOpenPermissions();
    if (!this.promptActive) {
      if (this.goalRuntime.injectedTurnActive) {
        this.sendInterrupt('user');
        return;
      }
      this.cancelRequested = true;
      return;
    }
    this.sendInterrupt('user');
    if (this.subagents.turnHeld) this.armStopKillFallback();
  }

  private sendInterrupt(origin: 'user' | 'watchdog' | 'pending-cancel' = 'user'): void {
    this.turnInterruptOrigin = origin;
    const cancelQueued = this.controlPlane.pendingSteerCount() > 0;
    const requestId = `int-${randomUUID().slice(0, 8)}`;
    this.pendingInterruptIds.add(requestId);
    while (this.pendingInterruptIds.size > 8) {
      const oldest = this.pendingInterruptIds.values().next().value;
      if (oldest === undefined) break;
      this.pendingInterruptIds.delete(oldest);
    }
    const sent = this.send({
      type: 'control_request',
      request_id: requestId,
      request: cancelQueued ? { subtype: 'interrupt', cancel_queued: true } : { subtype: 'interrupt' },
    });
    this.lastInterruptSent = sent;
    if (cancelQueued) {
      log.info('engine.claude', 'interrupt cancels queued steers', { count: this.controlPlane.pendingSteerCount() });
    }
  }

  private armStopKillFallback(): void {
    if (this.stopKillTimer || this.stopKilling) return;
    this.stopKillTimer = setTimeout(() => {
      this.stopKillTimer = undefined;
      if (this.disposed || !this.subagents.turnHeld || !this.promptActive || !this.child) return;
      this.subagents.clearAgentSettleTimer();
      log.warn('engine.claude', 'user stop unanswered on held turn — killing engine tree', {
        turnId: this.turnId,
        pid: this.child.pid,
      });
      this.stopKilling = true;
      killEngineTree(this.child);
    }, USER_STOP_KILL_GRACE_MS);
    this.stopKillTimer.unref?.();
  }

  async setModel(modelId: string): Promise<void> {
    this.modelId = modelId;
    this.resolvedModel = undefined;
    this.activePromptSlashCommand = undefined;
    this.goalRuntime.onModelChanged();
    this.kernel.applyIntent({ kind: 'models.update', current: modelId, available: readClaudeModelSlugs() });
    if (this.child) {
      this.send({
        type: 'control_request',
        request_id: `model-${randomUUID().slice(0, 8)}`,
        request: { subtype: 'set_model', model: this.resolveModelId() },
      });
    }
  }

  private resolveModelId(): string | undefined {
    if (this.modelId === 'custom') return resolveClaudeCustomModelId();
    return this.modelId && this.modelId !== 'default' ? this.modelId : undefined;
  }

  async setMode(mode: PermissionMode): Promise<void> {
    if (this.readOnly) throw new Error(L('只读分支不可切换权限模式', 'Read-only branch cannot change permission mode'));
    await this.goalRuntime.setMode(mode);
  }

  async setPlanMode(active: boolean): Promise<void> {
    if (this.readOnly) throw new Error(L('只读分支不可切换 Plan 模式', 'Read-only branch cannot toggle Plan mode'));
    await this.goalRuntime.setPlanMode(active);
  }

  private resetReadOnlyInitState(): void {
    this.readOnlyInitMode = undefined;
    this.readOnlyInitSeen = false;
    this.readOnlyInitViolation = undefined;
    this.readOnlyHandshakeGotInit = false;
    if (this.readOnlyHandshakeTimer !== undefined) {
      clearTimeout(this.readOnlyHandshakeTimer);
      this.readOnlyHandshakeTimer = undefined;
    }
    const reject = this.readOnlyHandshakeReject;
    this.readOnlyHandshakeActive = false;
    this.readOnlyHandshakeResolve = undefined;
    this.readOnlyHandshakeReject = undefined;
    this.readOnlyHandshakePromise = undefined;
    reject?.(new Error('read-only init reset'));
  }

  private finishReadOnlyHandshake(error?: Error): void {
    if (this.readOnlyHandshakeTimer !== undefined) {
      clearTimeout(this.readOnlyHandshakeTimer);
      this.readOnlyHandshakeTimer = undefined;
    }
    const resolve = this.readOnlyHandshakeResolve;
    const reject = this.readOnlyHandshakeReject;
    const gotInit = this.readOnlyHandshakeGotInit;
    this.readOnlyHandshakeActive = false;
    this.readOnlyHandshakeResolve = undefined;
    this.readOnlyHandshakeReject = undefined;
    this.readOnlyHandshakePromise = undefined;
    if (error || !gotInit) reject?.(error ?? new Error('read-only init not received'));
    else resolve?.();
  }

  private runReadOnlyInitHandshake(): Promise<void> {
    if (this.readOnlyInitSeen) return Promise.resolve();
    if (this.readOnlyHandshakePromise) return this.readOnlyHandshakePromise;
    if (!this.child) return Promise.reject(new Error('not-spawned'));
    const timeoutMs = Math.max(1, this.opts.readOnlyInitTimeoutMs ?? 4000);
    const promise = new Promise<void>((resolve, reject) => {
      this.readOnlyHandshakeActive = true;
      this.readOnlyHandshakeGotInit = false;
      this.readOnlyHandshakeResolve = resolve;
      this.readOnlyHandshakeReject = reject;
      this.readOnlyHandshakeTimer = setTimeout(() => {
        this.readOnlyInitViolation = 'init-timeout';
        log.warn('session', 'claude read-only init handshake timed out', {
          sessionId: this.sessionId,
          engine: 'claude',
          phase: 'init',
          reason: 'init-timeout',
        });
        this.finishReadOnlyHandshake(new Error('init timeout'));
      }, timeoutMs);
      this.readOnlyHandshakeTimer.unref?.();
      const sent = this.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '/status' }] } });
      if (!sent) {
        this.readOnlyInitViolation = 'init-handshake-send-failed';
        this.finishReadOnlyHandshake(new Error('handshake send failed'));
      }
    });
    this.readOnlyHandshakePromise = promise;
    void promise.then(
      () => {
        if (this.readOnlyHandshakePromise === promise) this.readOnlyHandshakePromise = undefined;
      },
      () => {
        if (this.readOnlyHandshakePromise === promise) this.readOnlyHandshakePromise = undefined;
      },
    );
    return promise;
  }

  private handleReadOnlyInit(init: { tools?: readonly string[]; permissionMode?: string }): void {
    if (!this.readOnly) return;
    this.readOnlyInitSeen = true;
    this.readOnlyHandshakeGotInit = true;
    this.readOnlyInitMode = init.permissionMode;
    const disallowed = new Set<string>(CLAUDE_READONLY_DISALLOWED_TOOLS);
    const allowed = new Set<string>(CLAUDE_READONLY_ALLOWED_TOOLS);
    const tools = Array.isArray(init.tools) ? init.tools : undefined;
    const leaked = (tools ?? []).filter((tool) => disallowed.has(tool));
    const mcpLeaked = (tools ?? []).filter((tool) => /^mcp__/i.test(tool));
    const notAllowed = (tools ?? []).filter((tool) => !allowed.has(tool) && !disallowed.has(tool) && !/^mcp__/i.test(tool));
    if (tools === undefined) this.readOnlyInitViolation = 'init-tools-missing';
    else if (mcpLeaked.length > 0) this.readOnlyInitViolation = 'mcp-tools-present';
    else if (leaked.length > 0) this.readOnlyInitViolation = 'disallowed-tools-present';
    else if (notAllowed.length > 0) this.readOnlyInitViolation = 'tools-outside-allowlist';
    if (init.permissionMode === undefined) {
      this.readOnlyInitViolation = this.readOnlyInitViolation ?? 'init-permission-mode-missing';
    }
    const modeDrift = init.permissionMode !== undefined && init.permissionMode !== 'default';
    if (leaked.length === 0 && mcpLeaked.length === 0 && notAllowed.length === 0 && tools !== undefined && !modeDrift && init.permissionMode !== undefined) return;
    log.warn('session', 'claude read-only init drift detected', {
      sessionId: this.sessionId,
      engine: 'claude',
      phase: 'init',
      reason: modeDrift ? 'init-permission-mode-drift' : leaked.length > 0 ? 'init-tools-drift' : mcpLeaked.length > 0 ? 'init-mcp-tools' : notAllowed.length > 0 ? 'tools-outside-allowlist' : 'init-mode-or-tools-missing',
    });
    const current: PermissionMode =
      init.permissionMode === 'bypassPermissions'
        ? 'yolo'
        : init.permissionMode === 'acceptEdits' || init.permissionMode === 'auto'
          ? 'auto'
          : 'default';
    this.kernel.applyIntent({
      kind: 'modes.update',
      current,
      available: ['default', 'auto', 'yolo'],
      planMode: init.permissionMode === 'plan' || leaked.length > 0 || mcpLeaked.length > 0,
    });
  }

  async assertReadOnlyEnforced(): Promise<{ enforcement: 'native-tool-fence'; active: boolean; toolMode?: 'read-only-tools'; detail?: string }> {
    if (!this.readOnly) {
      return { enforcement: 'native-tool-fence', active: false, detail: 'not-read-only' };
    }
    if (this.child && !this.readOnlyInitSeen) {
      await this.runReadOnlyInitHandshake().catch(() => undefined);
    }
    const args = this.readOnlySpawnArgs;
    const hasDisallow = args.includes('--disallowedTools');
    const toolsIdx = args.indexOf('--tools');
    const toolsArg = toolsIdx >= 0 ? (args[toolsIdx + 1] ?? '') : '';
    const toolsAllowlisted =
      toolsArg.length > 0 &&
      toolsArg.split(',').every((name) => (CLAUDE_READONLY_ALLOWED_TOOLS as readonly string[]).includes(name.trim()));
    const defaultMode = args.some((a, i) => a === '--permission-mode' && args[i + 1] === 'default');
    const noSkip = !args.includes('--allow-dangerously-skip-permissions');
    const mcpFree = !args.includes('--mcp-config') && args.includes('--strict-mcp-config');
    const initOk = this.readOnlyInitSeen && this.readOnlyInitMode === 'default';
    const active = !!this.child && hasDisallow && toolsAllowlisted && defaultMode && noSkip && mcpFree && initOk && !this.readOnlyInitViolation;
    return {
      enforcement: 'native-tool-fence',
      active,
      toolMode: 'read-only-tools',
      ...(active
        ? {}
        : {
            detail: !this.child
              ? 'not-spawned'
              : !hasDisallow
                ? 'missing-disallowed-tools'
                : !toolsAllowlisted
                  ? 'tools-args-invalid'
                : !defaultMode
                  ? 'mode-not-default'
                  : !noSkip
                    ? 'skip-permissions-enabled'
                    : !mcpFree
                      ? 'mcp-present'
                      : !this.readOnlyInitSeen
                        ? this.readOnlyInitViolation ?? 'init-not-received'
                        : this.readOnlyInitMode !== 'default'
                          ? 'init-mode-drift'
                          : this.readOnlyInitViolation ?? 'init-tools-drift',
          }),
    };
  }

  setSubagentModels(defs: ResolvedSubagentDef[]): void {
    this.agentInit.setSubagentModels(defs);
  }

  setBuiltinAgentTakeovers(keys: string[] | undefined): void {
    this.agentInit.setBuiltinAgentTakeovers(keys);
  }

  setBuiltinAgentSwitches(switches: string[] | undefined): void {
    this.agentInit.setBuiltinAgentSwitches(switches);
  }

  private restartForPendingAgents(): void {
    if (!this.child || !this.agentInit.hasPendingAgentRestart()) return;
    this.subagents.cancelOpenSubagentCards();
    this.subagents.stopAllOutputPollers();
    const old = this.child;
    this.child = undefined;
    this.kernel.setStatus('starting');
    log.info('engine.claude', 'restarting engine to apply subagent models', {
      pid: old.pid,
      roles: this.agentInit.subagentDefs.length,
    });
    killEngineTree(old);
  }

  async compact(): Promise<void> {
    this.systemRouter.compactTurnActive = true;
    try {
      await this.prompt('/compact');
    } finally {
      this.systemRouter.compactTurnActive = false;
    }
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    const noteText = note?.trim();
    this.controlPlane.answerPermission(requestId, optionId, noteText);
  }

  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    return this.controlPlane.steer(text, attachments, messageId);
  }

  async cancelSteer(messageId: string): Promise<SteerCancelResult> {
    return this.controlPlane.cancelSteer(messageId);
  }

  setContextWindow(size: number): void {
    this.goalRuntime.setContextWindow(size);
  }

  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    return this.subagents.turnUsage.snapshot();
  }

  takeBackgroundUsage(): UsageInfo | undefined {
    return this.subagents.takeBackgroundUsage();
  }

  // ------------------------------------------------------------- stream dispatch
  getDialectCensus(): DialectCensusSnapshot {
    return this.dialectCensus.snapshot();
  }

  /** 公开 stdout 行入口：真实 spawn 与回放/测试共用同一解析器（不另造第二套语义）。 */
  ingestStreamLine(line: string): void {
    this.handleLine(line);
  }

  private handleLine(line: string): void {
    let ev: Record<string, unknown>;
    try {
      ev = parseClaudeWireLine(line);
    } catch {
      if (line.startsWith('{')) compatAudit.record('claude', 'parse-error', 'stdout-malformed-json', line);
      return;
    }
    if (this.readOnlyHandshakeActive) {
      if (ev.type === 'system' && ev.subtype === 'init') {
        // 让 init 帧走正常路由（handleReadOnlyInit 校验并记回显）；其余握手副本帧全部吞掉。
      } else if (ev.type === 'result') {
        this.finishReadOnlyHandshake();
        return;
      } else {
        return;
      }
    }
    if (this.stopKilling || this.watchdogKilling || this.resumeMismatchAborted) return;
    if (!this.readOnlyHandshakeActive) {
      this.lastActivityAt = Date.now();
      this.armTurnWatchdog();
    }
    const decoded = decodeClaudeInboundObject(ev, {
      census: this.dialectCensus,
      cwd: this.opts.cwd,
    });
    const e = decoded.event;
    if (e.kind !== 'conversation_reset' && !this.captureSession(e.sessionId)) return;
    if (e.kind === 'stream_event' || e.kind === 'assistant' || e.kind === 'user' || e.kind === 'result') {
      this.systemRouter.resetOnProgressFrame();
    }
    this.pipeline.applyDecodeResult(decoded.result);
    switch (e.kind) {
      case 'system':
        this.systemRouter.handleSystem(e.system, e.sessionId);
        return;
      case 'command_lifecycle':
        if (this.goalRuntime.handleInternalCommandLifecycle(e)) return;
        this.controlPlane.handleCommandLifecycle(e);
        return;
      case 'active_goal':
        this.goalRuntime.handleActiveGoal(e);
        return;
      case 'workflow_agent':
        this.workflows.handleWorkflowAgent(e.entry);
        return;
      case 'tool_progress':
        this.messageRouter.handleToolProgress(e);
        return;
      case 'tool_use_summary':
        this.messageRouter.handleToolUseSummary(e);
        return;
      case 'stream_event':
        this.messageRouter.handleStreamEvent(e);
        return;
      case 'assistant':
      case 'user':
        if (e.kind === 'user' && e.monitorUser?.matched && this.workflows.handleMonitorUserEvent(e.monitorUser)) return;
        this.messageRouter.handleMessage(e);
        return;
      case 'control_cancel_request':
        this.controlPlane.handleControlCancelRequest(e.requestId, e.auditRaw);
        return;
      case 'conversation_reset':
        this.handleConversationReset(e);
        return;
      case 'control_request':
        this.controlPlane.handleControlRequest(e);
        return;
      case 'control_response':
        this.handleControlResponse(e);
        return;
      case 'result':
        this.resultRouter.handleResult(e);
        return;
      default:
        return;
    }
  }

  private handleControlResponse(ev: Extract<ClaudeDecodedEvent, { kind: 'control_response' }>): void {
    const requestId = ev.requestId;
    if (requestId.startsWith('csc-')) {
      this.controlPlane.handleSteerCancelResponse(requestId, ev.cancelled, ev.auditRaw);
      return;
    }
    if (requestId.startsWith('mode-')) {
      this.goalRuntime.handleModeResponse(requestId, ev.subtype, ev.error);
      return;
    }
    if (requestId.startsWith('int-')) {
      this.pendingInterruptIds.delete(requestId);
      log.info('engine.claude', 'interrupt response', {
        requestId,
        subtype: ev.subtype ?? '',
        stillQueued: ev.stillQueued.length,
        cancelled: ev.cancelledList.length,
      });
      if (
        ev.subtype === 'error' &&
        this.systemRouter.hasBlockedRetryAbort(this.turnId) &&
        (this.promptActive || this.goalRuntime.injectedTurnActive) &&
        this.child &&
        !this.disposed
      ) {
        log.warn('engine.claude', 'interrupt rejected for blocked retry; force-stopping claude process', {
          requestId,
          turnId: this.turnId,
          error: ev.error,
        });
        this.watchdogKilling = true;
        killEngineTree(this.child);
      }
      if (ev.stillQueued.length) {
        reportProtocolIssue({
          kind: 'unknown',
          engine: 'claude',
          detail: `interrupt.still_queued:${ev.stillQueued.length}`,
          raw: { stillQueued: ev.stillQueued },
        });
      }
      return;
    }
    if (requestId.startsWith('ctx-usage-')) {
      this.goalRuntime.handleContextUsageResponse(requestId, ev.subtype, ev.error, ev.contextUsage);
      return;
    }
    this.agentInit.handleAgentsInitResponse(requestId, ev.subtype);
  }

  private handleConversationReset(ev: Extract<ClaudeDecodedEvent, { kind: 'conversation_reset' }>): void {
    const newConversationId = ev.newConversationId;
    if (!newConversationId) {
      compatAudit.record('claude', 'parse-error', 'conversation_reset:missing-new-conversation-id', ev.auditRaw ?? ev);
      return;
    }
    const oldId = this.sessionId;
    const trigger = ev.trigger;
    const at = ev.timestamp;
    this.sessionId = randomUUID();
    this.ownSessionId = true;
    this.expectedResumeSessionId = undefined;
    this.resetPendingOldSessionId = oldId || undefined;
    this.resolvedModel = undefined;
    this.activePromptSlashCommand = undefined;
    const activeTurn = this.promptActive || this.goalRuntime.injectedTurnActive;
    if (!this.promptActive && this.turnSettlement.isTurnActive()) {
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'turn-finished',
        stopReason: 'cancelled',
        emitIdle: false,
      });
      this.goalRuntime.injectedTurnActive = false;
    }
    if (!activeTurn) {
      this.subagents.lastUsage = undefined;
      this.subagents.turnUsage.reset();
      this.subagents.heldDurationMs = 0;
      this.resultRouter.clearReportedCallsOnConversationReset();
    }
    const hadPlan = this.messageRouter.resetOnConversationReset(!activeTurn);
    if (hadPlan) this.kernel.applyIntent({ kind: 'plan.update', turnId: this.turnId, entries: [] });
    this.controlPlane.resetGenerationSteers();
    this.turnInterruptOrigin = undefined;
    this.pendingInterruptIds.clear();
    this.cancelRequested = false;
    this.systemRouter.resetOnConversationReset();
    this.subagents.cancelOpenSubagentCards();
    this.workflows.cancelOpenWorkflowCards();
    this.subagents.stopAllOutputPollers();
    this.subagents.resetBackgroundLedger('interrupted');
    this.subagents.clearAgentSettleTimer();
    clearTimeout(this.stopKillTimer);
    clearTimeout(this.watchdogKillTimer);
    this.stopKillTimer = undefined;
    this.watchdogKillTimer = undefined;
    this.stopKilling = false;
    this.subagents.turnHeld = false;
    this.goalRuntime.resetOnConversationReset();
    this.controlPlane.clearPromptsOnReset();
    this.kernel.applyIntent({ kind: 'usage.update', used: 0, size: 0 });
    this.kernel.applyIntent({ kind: 'session.meta', patch: { engineSessionId: undefined } });
    if (!activeTurn) this.kernel.advanceEpoch();
    this.resumeTurnWatchdog();
    this.controlPlane.emitStatusAfterAnswer();
    this.kernel.applyIntent({
      kind: 'system.notice',
      turnId: -1,
      text: L(`对话已重置（${trigger ?? 'unknown'}）`, `Conversation reset (${trigger ?? 'unknown'})`),
    });
    log.info('engine.claude', 'conversation reset', { oldId, newConversationId, respawnSessionId: this.sessionId, trigger, at });
  }

  private beginInjectedTurn(userMessageUuids?: readonly string[]): void {
    this.goalRuntime.injectedTurnActive = true;
    this.activePromptSlashCommand = undefined;
    this.turnInterruptOrigin = undefined;
    this.systemRouter.resetOnInjectedTurnStart();
    this.messageRouter.resetOnInjectedTurnStart();
    this.subagents.settleBackgroundOnContinuation();
    const pendingCancel = this.cancelRequested;
    const steerContinuation = this.controlPlane.consumeInterTurnConfirmedSteer(userMessageUuids);
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'spontaneous-started',
      origin: steerContinuation ? 'user' : 'continuation',
    });
    if (steerContinuation) {
      this.controlPlane.markConfirmedSteerTurn(this.turnId);
    }
    if (pendingCancel) {
      this.sendInterrupt('pending-cancel');
    }
  }

  // ------------------------------------------------------------- watchdog & io

  private armTurnWatchdog(): void {
    clearTimeout(this.turnWatchdog);
    this.turnWatchdog = undefined;
    if (!this.turnDone && !this.goalRuntime.injectedTurnActive) return;
    if (this.watchdogPaused) return;
    const min = this.opts.turnTimeoutMin ?? TURN_WATCHDOG_DEFAULT_MIN;
    if (min <= 0) return;
    this.turnWatchdog = setTimeout(() => this.onTurnWatchdogFire(min), min * 60_000);
    this.turnWatchdog.unref?.();
  }

  private pauseTurnWatchdog(): void {
    this.watchdogPaused = true;
    clearTimeout(this.turnWatchdog);
    clearTimeout(this.watchdogKillTimer);
    this.turnWatchdog = undefined;
    this.watchdogKillTimer = undefined;
  }

  private resumeTurnWatchdog(): void {
    this.watchdogPaused = false;
    this.armTurnWatchdog();
  }

  private onTurnWatchdogFire(min: number): void {
    if (!this.turnDone && !this.goalRuntime.injectedTurnActive) return;
    log.warn('engine.claude', 'turn watchdog fired — no protocol activity', {
      idleMin: min,
      turnId: this.turnId,
      pid: this.child?.pid,
    });
    this.kernel.applyIntent({
      kind: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L(`claude 回合无响应（${min} 分钟无活动），已发送中断信号`, `claude turn unresponsive (no activity for ${min} min) — interrupt sent`),
      code: 'watchdog-idle-timeout',
      transient: true,
    });
    this.sendInterrupt('watchdog');
    this.watchdogKillTimer = setTimeout(() => {
      this.watchdogKillTimer = undefined;
      if ((!this.turnDone && !this.goalRuntime.injectedTurnActive) || !this.child || this.stopKilling) return;
      log.warn('engine.claude', 'interrupt failed to recover the turn — killing engine tree', { pid: this.child.pid });
      this.kernel.applyIntent({
        kind: 'error',
        turnId: this.turnId,
        source: 'client',
        message: L('claude 中断无效，已强制结束引擎进程（下次发消息自动恢复会话）', 'claude interrupt ineffective — engine killed (session auto-resumes on next message)'),
        code: 'watchdog-kill-escalated',
        transient: true,
      });
      this.watchdogKilling = true;
      killEngineTree(this.child);
    }, WATCHDOG_KILL_GRACE_MS);
    this.watchdogKillTimer.unref?.();
  }

  private clearTurnTimersOnFinish(): void {
    clearTimeout(this.turnWatchdog);
    clearTimeout(this.watchdogKillTimer);
    clearTimeout(this.stopKillTimer);
    this.turnWatchdog = undefined;
    this.watchdogKillTimer = undefined;
    this.stopKillTimer = undefined;
  }

  private captureSession(raw: unknown): boolean {
    const sid = str(raw);
    if (sid && this.resetPendingOldSessionId) {
      if (sid === this.resetPendingOldSessionId) return true;
      this.resetPendingOldSessionId = undefined;
    }
    if (!sid) return true;
    const expected = this.expectedResumeSessionId;
    if (expected) {
      this.expectedResumeSessionId = undefined;
      if (sid !== expected) return this.handleResumeSessionMismatch(expected, sid);
    }
    this.quietResumeFallback = false;
    if (sid !== this.sessionId) {
      this.sessionId = sid;
      this.ownSessionId = false;
      if (this.opts.forkFromSessionId && sid !== this.opts.forkFromSessionId) {
        this.opts.forkFromSessionId = undefined;
      }
      this.kernel.applyIntent({ kind: 'session.meta', patch: { engineSessionId: sid } });
    }
    return true;
  }

  private handleResumeSessionMismatch(expected: string, actual: string): boolean {
    if (this.quietResumeFallback) {
      this.quietResumeFallback = false;
      log.warn('engine.claude', 'resume session_id mismatch on empty session; adopting engine session', {
        expected,
        actual,
      });
      this.sessionId = actual;
      this.ownSessionId = false;
      this.kernel.applyIntent({ kind: 'session.meta', patch: { engineSessionId: actual } });
      return true;
    }
    log.warn('engine.claude', 'resume session_id mismatch — aborting empty session and downgrading to local history seed', {
      expected,
      actual,
      promptActive: this.promptActive,
    });
    compatAudit.record('claude', 'protocol-mismatch', 'resume:session-id-mismatch', { expected, actual });
    this.resumeMismatchAborted = true;
    this.stdoutReader.reset();
    if (this.child) {
      const stale = this.child;
      this.child = undefined;
      killEngineTree(stale);
    }
    this.goalRuntime.clearResumeUsageRequest();
    this.agentInit.resetGenerationState({ resetMcpFailureReported: false, resetAppliedKey: false });
    this.goalRuntime.rollbackPendingGoalOnMismatch();
    this.goalRuntime.abortPendingInternalCommand();
    const nextSessionId = randomUUID();
    this.sessionId = nextSessionId;
    this.ownSessionId = true;
    this.stderrTail.length = 0;
    const preSync = this.promptPreSyncContext;
    this.promptPreSyncContext = undefined;
    if (!this.promptActive && preSync) {
      this.openPromptTurnSlot(preSync.isManualCompact, preSync.slashCommand);
    }
    this.kernel.applyIntent({
      kind: 'session.meta',
      patch: { engineSessionId: nextSessionId, resumeDowngraded: true },
    });
    this.kernel.applyIntent({
      kind: 'error',
      ...(this.promptActive ? { turnId: this.turnId } : {}),
      source: 'engine',
      transient: false,
      code: 'resume-session-mismatch',
      message: L(
        '引擎未能恢复目标会话（返回了新的空会话，历史上下文未加载），已中止本次请求；再次发送时将自动从本地重播历史上下文。',
        'The engine failed to resume the target session (opened a fresh empty session without history). This request was aborted; local history will be replayed automatically on your next message.',
      ),
    });
    if (this.promptActive) {
      this.finishTurn('error', undefined, undefined, undefined, true);
    } else {
      this.kernel.setStatus('idle');
    }
    return false;
  }

  private send(obj: Record<string, unknown>): boolean {
    if (!this.child || this.disposed) return false;
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  // --------------------------------------------------- test/internal bridge

  private sendInternalCommand = (cmd: string): Promise<void> => this.goalRuntime.sendInternalCommand(cmd);
  private agentsKey(defs: ResolvedSubagentDef[]): string { return this.agentInit.agentsKey(defs); }
  private syncAgentsInit(): void { this.agentInit.syncAgentsInit(); }
  private pullContextUsageOnResume(): void { this.goalRuntime.pullContextUsageOnResume(); }
  private handleGoalContinuationInit(): void { this.goalRuntime.handleGoalContinuationInit(); }
  private hasBackgroundPending(): boolean { return this.subagents.hasBackgroundPending(); }
  private resetBackgroundLedger(reason: 'spawn' | 'interrupted' = 'spawn'): void {
    this.subagents.resetBackgroundLedger(reason);
  }
  private cancelOpenSubagentCards(): void { this.subagents.cancelOpenSubagentCards(); }
  private expireInternalCommand(): void { this.goalRuntime.expireInternalCommand(); }
  private finishTurn(
    stopReason: string,
    startedAt?: number,
    usage?: UsageInfo,
    durationMs?: number,
    emitIdle = true,
  ): void {
    if (stopReason !== 'error') this.quietResumeFallback = false;
    this.resultRouter.finishTurn(stopReason, startedAt, usage, durationMs, emitIdle);
  }

  private get pendingAgentsKey(): string | undefined { return this.agentInit.pendingAgentsKey; }
  private set pendingAgentsKey(v: string | undefined) { this.agentInit.pendingAgentsKey = v; }
  private get appliedAgentsKey(): string | undefined { return this.agentInit.appliedAgentsKey; }
  private set appliedAgentsKey(v: string | undefined) { this.agentInit.appliedAgentsKey = v; }
  private get asyncTaskIds(): Set<string> { return this.subagents.asyncTaskIds; }
  private set asyncTaskIds(v: Set<string>) { this.subagents.asyncTaskIds = v; }
  private get closedSubagentToolUses(): Map<string, ToolCallContent['subagent']> {
    return this.subagents.closedSubagentToolUses;
  }
  private get bgTaskToolUses(): Set<string> { return this.subagents.bgTaskToolUses; }
  private get bgTaskTitles(): Map<string, string> { return this.subagents.bgTaskTitles; }
  private get agentSettleTimer(): NodeJS.Timeout | undefined { return this.subagents.agentSettleTimer; }
  private set agentSettleTimer(v: NodeJS.Timeout | undefined) { this.subagents.agentSettleTimer = v; }
  private get bg() { return this.subagents.bg; }
  private get lastUsage(): UsageInfo | undefined { return this.subagents.lastUsage; }
  private set lastUsage(v: UsageInfo | undefined) { this.subagents.lastUsage = v; }
  private get turnUsage(): TurnUsageAccumulator { return this.subagents.turnUsage; }
  private get heldDurationMs(): number { return this.subagents.heldDurationMs; }
  private set heldDurationMs(v: number) { this.subagents.heldDurationMs = v; }
  private get turnHeld(): boolean { return this.subagents.turnHeld; }
  private set turnHeld(v: boolean) { this.subagents.turnHeld = v; }
  private get monitorCards(): Map<string, ClaudeMonitorCard> { return this.workflows.monitorCards; }
  private get monitorTaskIdToToolUse(): Map<string, string> { return this.workflows.monitorTaskIdToToolUse; }
  private get toolCallSeen(): Set<string> { return this.messageRouter.toolCallSeen; }
  private get apiCallIdsByModel(): Map<string, Set<string>> { return this.messageRouter.apiCallIdsByModel; }
  private get turnOutputChars(): number { return this.messageRouter.turnOutputChars; }
  private set turnOutputChars(v: number) { this.messageRouter.turnOutputChars = v; }
  private get taskEntries(): Map<string, PlanEntry> { return this.messageRouter.taskEntries; }
  private get pendingPermissions(): Map<string, PendingPermission> { return this.controlPlane.pendingPermissions; }
  private get questions(): QuestionFlowController<PendingQuestionFlow> { return this.controlPlane.questions; }
  private get agentInitAckFor(): string | undefined { return this.agentInit.agentInitAckFor; }
  private get agentInitAckTimer(): NodeJS.Timeout | undefined { return this.agentInit.agentInitAckTimer; }
  private get effort(): string | undefined { return this.goalRuntime.effort; }
  private set effort(v: string | undefined) { this.goalRuntime.effort = v; }
  private get appliedEffort(): string | undefined { return this.goalRuntime.appliedEffort; }
  private set appliedEffort(v: string | undefined) { this.goalRuntime.appliedEffort = v; }
  private get mode(): PermissionMode { return this.goalRuntime.mode; }
  private set mode(v: PermissionMode) { this.goalRuntime.mode = v; }
  private get appliedMode(): { mode: PermissionMode; plan: boolean } { return this.goalRuntime.appliedMode; }
  private set appliedMode(v: { mode: PermissionMode; plan: boolean }) { this.goalRuntime.appliedMode = v; }
  private get pendingModePushes(): Map<string, { mode: PermissionMode; plan: boolean }> {
    return this.goalRuntime.pendingModePushes;
  }
  private get staleInternalResults(): number[] { return this.goalRuntime.staleInternalResults; }
  private get lastApiInputTokens(): number { return this.goalRuntime.lastApiInputTokens; }
  private set lastApiInputTokens(v: number) { this.goalRuntime.lastApiInputTokens = v; }
  private get lastContextSize(): number { return this.goalRuntime.lastContextSize; }
  private set lastContextSize(v: number) { this.goalRuntime.lastContextSize = v; }
  private get injectedTurnActive(): boolean { return this.goalRuntime.injectedTurnActive; }
  private set injectedTurnActive(v: boolean) { this.goalRuntime.injectedTurnActive = v; }
  private get internalCommandDone(): ((t?: string) => void) | undefined { return this.goalRuntime.internalCommandDone; }
  private set internalCommandDone(v: ((t?: string) => void) | undefined) { this.goalRuntime.internalCommandDone = v; }
  private get goal(): GoalInfo | null { return this.goalRuntime.goal; }
  private set goal(v: GoalInfo | null) { this.goalRuntime.goal = v; }
  private get goalAuthority(): boolean { return this.goalRuntime.goalAuthority; }
  private get goalCommandPending(): boolean { return this.goalRuntime.goalCommandPending; }
  private get goalCompletionTimer(): NodeJS.Timeout | undefined { return this.goalRuntime.goalCompletionTimer; }
  private get goalEscalationClear(): boolean { return this.goalRuntime.goalEscalationClear; }
  private get goalEscalationObjective(): string | undefined { return this.goalRuntime.goalEscalationObjective; }
  private get clearedGoalObjective(): string | undefined { return this.goalRuntime.clearedGoalObjective; }
  private get goalInterruptCount(): number { return this.goalRuntime.goalInterruptCount; }
  private set goalInterruptCount(v: number) { this.goalRuntime.goalInterruptCount = v; }
  private get goalResumedAt(): number { return this.goalRuntime.goalResumedAt; }
  private set goalResumedAt(v: number) { this.goalRuntime.goalResumedAt = v; }
  private get goalTokensAccum(): number { return this.goalRuntime.goalTokensAccum; }
  private set goalTokensAccum(v: number) { this.goalRuntime.goalTokensAccum = v; }
  private get goalHookBroken(): boolean { return this.goalRuntime.goalHookBroken; }
  private set goalHookBroken(v: boolean) { this.goalRuntime.goalHookBroken = v; }
  private get goalPauseRequested(): boolean { return this.goalRuntime.goalPauseRequested; }
  private set goalPauseRequested(v: boolean) { this.goalRuntime.goalPauseRequested = v; }
  private get compactPromptActive(): boolean { return this.systemRouter.compactPromptActive; }
  private set compactPromptActive(v: boolean) { this.systemRouter.compactPromptActive = v; }
  private get preemptedTurn(): boolean { return this.systemRouter.preemptedTurn; }
  private set preemptedTurn(v: boolean) { this.systemRouter.preemptedTurn = v; }
  private get apiRetryNoticeSent(): boolean { return this.systemRouter.apiRetryNoticeSent; }
  private get consecutiveApiErrors(): number { return this.systemRouter.consecutiveApiErrors; }
  private get requestInFlight(): boolean { return this.systemRouter.requestInFlight; }
  private set requestInFlight(v: boolean) { this.systemRouter.requestInFlight = v; }
}
