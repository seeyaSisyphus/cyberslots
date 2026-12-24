/**
 * OmpAdapter — drives one `omp --mode rpc-ui` child process (oh-my-pi over its
 * native JSONL RPC surface) and translates its frames into engine-agnostic
 * `EngineEvent`s. 这是 oh-my-pi 唯一的接入形态（旧 ACP 壳已退役）。
 *
 * 与已退役 ACP 壳的关键差异：
 *   · 无空闲期黑洞：自发回合由 `agent_start` / `agent_end` / `session_settled` 原生表达。
 *   · 逐消息 usage 是「逐 API 调用增量」→ **禁差分**。
 *   · 回合收口只认 `prompt_result`（宿主回合）或 `session_settled`（自发回合）。
 *   · 审批是 `extension_ui_request{method:"select"}`，提问支持富 ask 与单值回退。
 *   · 上下文水位无事件通道：`usage.update` 由主动拉取驱动。
 *
 * 共享件直用（红线 11，禁重写）：`toolCard` / `turnUsage` / `turnWatchdog` /
 * `compatAudit`（经 `ompAudit`）/ `virtualPath`（经 toolCard）/ `killTree`
 * （经 rpcTransport）。内部按四层拆为：
 *   - 协议与纯投影：`./ompWire`
 *   - 后台与拆卡台账：`./ompBackgroundJobs` / `./ompSubagentBatch`
 *   - 领域协调器：`./ompSubagentCoordinator` / `./ompControlPlane` / `./ompTurnLifecycle` / `./ompRuntimeSync`
 *   - 适配器门面与帧路由：本文件。
 */

import type {
  GoalControlAction,
  GoalInfo,
  PermissionMode,
  UsageInfo,
  WorkflowAgentTranscript,
} from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import type {
  CancelableEngineRetry,
  CommandCatalogAware,
  Compactable,
  ContextWindowAware,
  DialectCensusAware,
  EngineAdapter,
  Goalable,
  BlockedRetryAbortable,
  InFlightUsageSnapshot,
  Steerable,
  SteerBoundaryNotifying,
  SubagentInspectable,
  TelemetryReadable,
} from '../EngineAdapter';
import {
  DialectCensusTracker,
  EngineSessionPipeline,
  type DialectCensusSnapshot,
  type EmittedEventSink,
  type TurnLifecycleKernel,
} from '../ir';
// 单源：profile 定义在插件层，适配器只引用（保留 `DEFAULT_OMP_FALLBACK_PROFILE`
// 这个既有导出名，测试与 wire 解码仍从本文件取）。插件对适配器只是 createAdapter
// 里的**动态** import，故此处静态引用不构成模块初始化环。
import { DEFAULT_OMP_FALLBACK_PROFILE } from '../plugins/omp.plugin';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { BackgroundLedger } from '../backgroundLedger';
import type { SubagentProgressFrame } from '../subagentStream';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { TurnUsageAccumulator } from '../turnUsage';
import { SettledTools } from '../toolCard';
import { OmpApprovalMode } from './approvalMode';
import { TOOL_APPROVAL_APPROVE } from './approvalTitle';
import { isReadOnlyToolName, readOnlyToolCategory } from '../readOnlyPolicy';
import { OmpCompactCards } from './compactCard';
import { extractOmpDataRecord } from './dialect/wireParse';
import { ompAudit, ompSpawnEnvAsync, resolveOmpCli } from './identity';
import type { HostToolCallOutcome, OmpHostToolsBridge } from './hostToolsBridge';
import { prepareOmpPromptFrame, prepareOmpSteerFrame } from './outboundPayload';
import { createOmpTransport, type OmpExit, type OmpFrame, type OmpTransportLike } from './rpcTransport';
import { OmpBackgroundJobs } from './ompBackgroundJobs';
import { OmpControlPlane } from './ompControlPlane';
import { OmpRuntimeSync, validateModelBeforeSpawn } from './ompRuntimeSync';
import { OmpSubagentBatch } from './ompSubagentBatch';
import { OmpSubagentCoordinator } from './ompSubagentCoordinator';
import { OmpTurnLifecycle } from './ompTurnLifecycle';
import {
  decodeOmpErrorFrame,
  decodeOmpGoalUpdateFrame,
  decodeOmpInboundFrame,
  decodeOmpModesFrame,
  decodeOmpModelsFrame,
  decodeOmpPlanUpdateFrame,
  decodeOmpTaskToolCardFrame,
  decodeOmpThinkingUpdateFrame,
  decodeOmpUsageFrame,
} from './ompWireDecoder';
import {
  ASYNC_WORK_CEILING_MS,
  type ActiveTurn,
  CONTROL_REQUEST_TIMEOUT_MS,
  type OmpAdapterOptions,
  type SubagentView,
  buildOmpArgs,
  frameBytes,
  str,
} from './ompWire';

export { approvalBucket, type ApprovalBucket } from './approvalMode';
export {
  ASYNC_WORK_CEILING_MS,
  OMP_GOAL_OVERLAY_YAML,
  buildOmpArgs,
  parseOmpDurationMs,
  parseTaskResultEnvelopes,
  resumeSessionFileExists,
  splitModelRef,
  type OmpAdapterOptions,
  type TaskResultEnvelope,
} from './ompWire';
export { validateModelBeforeSpawn } from './ompRuntimeSync';

/** 独立实例化 OmpAdapter 未从 plugin 注入时的保底协议画像（单源在 `plugins/omp.plugin.ts`）。 */
export { DEFAULT_OMP_FALLBACK_PROFILE };

export class OmpAdapter
  implements
    EngineAdapter,
    BlockedRetryAbortable,
    CancelableEngineRetry,
    Compactable,
    CommandCatalogAware,
    Steerable,
    SteerBoundaryNotifying,
    Goalable,
    TelemetryReadable,
    ContextWindowAware,
    SubagentInspectable,
    DialectCensusAware
{
  private readonly readOnly: boolean;
  private readOnlySettlementFailed = false;
  private readOnlyArmed = false;
  private readOnlyDriftSeen = false;
  private readOnlyDriftReason: string | undefined;
  private transport: OmpTransportLike | undefined;
  private engineSessionId = '';
  private disposed = false;
  private suppressExitEmit = false;
  private spawnGen = 0;

  private readonly approvalMode: OmpApprovalMode;
  private readonly turnWatchdog: TurnWatchdog;
  private readonly turnUsage: TurnUsageAccumulator;
  private readonly settledTools = new SettledTools();
  private readonly pipeline: EngineSessionPipeline;
  private readonly kernel: TurnLifecycleKernel;
  readonly dialectCensus = new DialectCensusTracker('omp');
  private readonly toolCards: ToolCardController;
  private readonly bgLedger: BackgroundLedger;
  private readonly compactCards: OmpCompactCards;

  private readonly subagentBatch: OmpSubagentBatch;
  private readonly background: OmpBackgroundJobs;
  private readonly subagentCoord: OmpSubagentCoordinator;
  private readonly controlPlane: OmpControlPlane;
  private readonly runtimeSync: OmpRuntimeSync;
  private readonly turnLifecycle: OmpTurnLifecycle;
  private steerBoundaryListener: (() => void) | undefined;

  readonly commandsReady: Promise<void>;
  readonly supportsLiveGoalEdit = true;

  private static nextKernelSeq = 0;

  constructor(
    private readonly opts: OmpAdapterOptions,
    emit: EmittedEventSink,
  ) {
    this.readOnly = opts.readOnly === true;
    const kernelSessionId = opts.resumeSessionId ?? `omp:${opts.cwd}#${++OmpAdapter.nextKernelSeq}`;
    this.pipeline = new EngineSessionPipeline({
      engine: 'omp',
      sessionId: kernelSessionId,
      emit,
      profile: opts.protocolProfile ?? DEFAULT_OMP_FALLBACK_PROFILE,
      toolCardOptions: {
        getCwd: () => this.opts.cwd,
        settled: this.settledTools,
      },
    });
    this.kernel = this.pipeline.turnKernel;
    this.toolCards = this.pipeline.turnKernel.toolCards;
    this.turnUsage = new TurnUsageAccumulator({
      profile: this.pipeline.profile.usage,
      emit: (frame) => this.kernel.applyIntent(frame),
    });

    this.approvalMode = new OmpApprovalMode(this.readOnly ? 'default' : opts.permissionMode, {
      hasActiveTurn: () => this.activeTurn !== undefined,
      hasSession: () => this.engineSessionId.length > 0,
      isDisposed: () => this.disposed,
      emitModes: () => this.emitModes(),
      pendingApprovalIds: () => this.controlPlane.pendingApprovalIds(),
      approve: (id) => this.answerPermission(id, TOOL_APPROVAL_APPROVE),
      respawn: () => this.respawnForApproval(),
      reportError: (detail) =>
        this.emitError(
          'client',
          `${L('切换权限模式失败（引擎重启未完成）', 'Failed to switch permission mode (engine restart incomplete)')}: ${detail}`,
        ),
      reportStatus: () => this.kernel.setStatus('error', 'respawn-failed'),
      logError: (message, mode, err) => log.error('engine.omp', message, { mode }, err),
    });
    this.bgLedger = new BackgroundLedger(
      {
        emit: (status) => this.kernel.applyIntent({ kind: 'background.status', ...status }),
        log: (message, fields) => log.debug('engine.omp', message, fields ?? {}),
        onCeilingExpired: () => {
          log.warn('engine.omp', 'async work ceiling reached — settled synthetic background key');
          ompAudit('protocol-mismatch', 'async-work-ceiling', {});
          this.background.settleBackgroundJobs();
        },
      },
      this.pipeline.profile.background ?? {
        pendingChannel: false,
        exemptTaskKinds: ['task'],
        perJobCeilingMs: ASYNC_WORK_CEILING_MS,
      },
    );
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN,
      (min) => this.onTurnWatchdogFire(min),
      () => this.onTurnWatchdogKill(),
    );
    this.compactCards = new OmpCompactCards({
      emitFrame: (frame) => this.kernel.applyIntent(frame),
      turnId: () => (this.activeTurn ? this.activeTurn.id : this.ensureTurn(false)),
      windows: () => ({
        engine: this.runtimeSync.engineContextWindow,
        fallback: this.runtimeSync.fallbackContextWindow,
      }),
      refreshUsage: (timeoutMs) => this.refreshContextUsage(undefined, timeoutMs),
      getLastUsageUsed: () => this.runtimeSync.lastUsage?.used,
      isDisposed: () => this.disposed,
      compactionProfile: this.pipeline.profile.compaction,
    });
    this.subagentBatch = new OmpSubagentBatch({
      settledTools: this.settledTools,
      turnUsage: this.turnUsage,
      getTurnId: () => (this.activeTurn ? this.activeTurn.id : this.turnLifecycle.turnId),
      getActiveTurnId: () => this.activeTurn?.id,
      isSessionSettled: () => this.turnLifecycle.sessionSettled,
      emitSubagentStream: (viewKey: string, frame: SubagentProgressFrame) =>
        this.subagentCoord.onSubagentStream(viewKey, frame),
      emitSubagentCard: (view, extra) => this.subagentCoord.emitSubagentCard(view, extra),
    });
    this.background = new OmpBackgroundJobs({
      bgLedger: this.bgLedger,
      emitFrame: (frame) => this.kernel.applyIntent(frame),
      getSpawnGen: () => this.spawnGen,
      getToolTitle: (toolCallId) => this.turnLifecycle.toolTitles.get(toolCallId),
      findViewByEngineId: (id) => this.subagentBatch.findViewByEngineId(id),
      getSubagents: () => this.subagentBatch.subagents.values(),
      isAmbiguousId: (id) => this.subagentBatch.ambiguousIds.has(id),
      backfillSubagentResults: (text, receivedAt) => this.subagentBatch.backfillSubagentResults(text, receivedAt),
      emitSubagentCard: (view, extra) => this.subagentCoord.emitSubagentCard(view, extra),
      harvestSubagentUsage: () => this.subagentBatch.harvestSubagentUsage(),
    });
    this.subagentCoord = new OmpSubagentCoordinator({
      batch: this.subagentBatch,
      background: this.background,
      settledTools: this.settledTools,
      getCwd: () => this.opts.cwd,
      getTurnId: () => (this.activeTurn ? this.activeTurn.id : this.turnLifecycle.turnId),
      getActiveTurnId: () => this.activeTurn?.id,
      isSessionSettled: () => this.turnLifecycle.sessionSettled,
      requireTransport: () => this.requireTransport(),
      emitTaskToolCard: (input) => {
        this.kernel.applyIntent(decodeOmpTaskToolCardFrame(input));
      },
      subagentCardProfile: this.pipeline.profile.subagentCard,
    });
    this.controlPlane = new OmpControlPlane({
      kernel: this.kernel,
      applyDecodeResult: (result) => this.pipeline.applyDecodeResult(result),
      // K6 单一权威账：控制面直接复用 pipeline 的提问内核与回合末结算入口。
      questionKernel: this.pipeline.question,
      settleQuestionsOnTurnEnd: (opts) => this.pipeline.settleQuestionsOnTurnEnd(opts),
      census: this.dialectCensus,
      turnWatchdog: this.turnWatchdog,
      approvalMode: this.approvalMode,
      getCwd: () => this.opts.cwd,
      getUnattended: () => this.opts.unattended === true,
      getReadOnly: () => this.readOnly,
      isDisposed: () => this.disposed,
      getSessionId: () => this.opts.sessionId ?? 'omp',
      onReadOnlySettlementFailed: () => this.failReadOnlyInteractionSettlement(),
      getHostMcpServers: () => this.opts.hostMcpServers,
      getTurnId: () => (this.activeTurn ? this.activeTurn.id : this.turnLifecycle.turnId),
      hasActiveTurn: () => this.activeTurn !== undefined,
      getTransport: () => this.transport,
      requireTransport: () => this.requireTransport(),
      emitError: (source, message, code, status, transient) =>
        this.emitError(source, message, code, status, transient),
      emitQuestionRequest: (req) =>
        this.kernel.applyIntent({ kind: 'permission.request', ...req, isQuestion: true }),
      emitPlanDocument: (turnId, text) =>
        this.kernel.applyIntent({ kind: 'plan.document', turnId, text }),
      onPlanApprovalSettled: () => {
        void this.runtimeSync.refreshPlanMode();
      },
    });
    this.runtimeSync = new OmpRuntimeSync({
      emitFrame: (frame) => this.kernel.applyIntent(frame),
      compactCards: this.compactCards,
      getInitialModelId: () => this.opts.modelId,
      getResumeSessionIdOpt: () => this.opts.resumeSessionId,
      getReadOnly: () => this.readOnly,
      isDisposed: () => this.disposed,
      getTransport: () => this.transport,
      requireTransport: () => this.requireTransport(),
      getActiveTurn: () => this.activeTurn,
      openTurn: (host) => this.turnLifecycle.openTurn(host),
      settleTurn: (stopReason, extra) => this.turnLifecycle.settleTurn(stopReason, extra),
      setEngineSessionId: (id) => {
        this.engineSessionId = id;
      },
      requestQuiet: (command, label) => this.requestQuiet(command, label),
      emitError: (source, message, code) => this.emitError(source, message, code),
      emitPlanUpdate: (turnId, entries, sessionLevel) =>
        this.kernel.applyIntent(decodeOmpPlanUpdateFrame(turnId, entries, sessionLevel)),
      emitUsageUpdate: (used, size, origin) =>
        this.kernel.applyIntent(decodeOmpUsageFrame(used, size, origin)),
      emitGoalUpdate: (goal: GoalInfo | null) => this.kernel.applyIntent(decodeOmpGoalUpdateFrame(goal)),
      emitThinkingUpdate: (current, available, model) =>
        this.kernel.applyIntent(decodeOmpThinkingUpdateFrame(current, available, model)),
      emitModes: () => this.emitModes(),
    });
    this.commandsReady = this.runtimeSync.commandsReady;
    this.turnLifecycle = new OmpTurnLifecycle({
      kernel: this.kernel,
      turnWatchdog: this.turnWatchdog,
      turnUsage: this.turnUsage,
      bgLedger: this.bgLedger,
      approvalMode: this.approvalMode,
      background: this.background,
      batch: this.subagentBatch,
      subagentCoord: this.subagentCoord,
      controlPlane: this.controlPlane,
      getCwd: () => this.opts.cwd,
      getLastUsageUsed: () => this.runtimeSync.lastUsage?.used,
      getEffectiveContextWindow: () => this.runtimeSync.getEffectiveContextWindow(),
      requireTransport: () => this.requireTransport(),
      emitError: (source, message, code, status, transient, retry) =>
        this.emitError(source, message, code, status, transient, retry),
      refreshContextUsage: (origin) => this.refreshContextUsage(origin),
      refreshPlanMode: () => {
        void this.runtimeSync.refreshPlanMode();
      },
      notifySteerBoundary: () => this.steerBoundaryListener?.(),
      isManualCompactInFlight: () => this.runtimeSync.manualCompactInFlight,
      isCurrentTransport: (t) => this.transport === t,
      forceStopBlockedTurn: (turnId, expectedTransport) => this.forceStopBlockedTurn(turnId, expectedTransport),
      settlement: this.pipeline.settlement,
      retryKernel: this.pipeline.retry,
      turnSettlement: this.pipeline.profile.turnSettlement,
      retry: this.pipeline.profile.retry,
    });
  }

  // ---- 测试可见的薄转发访问器（保持既有单测私有探测不改）

  private get turnSettlement() {
    return this.turnLifecycle.turnSettlement;
  }

  private get activeTurn(): ActiveTurn | undefined {
    return this.turnLifecycle.activeTurn;
  }

  private set activeTurn(value: ActiveTurn | undefined) {
    this.turnLifecycle.activeTurn = value;
  }

  private get subagents(): Map<string, SubagentView> {
    return this.subagentBatch.subagents;
  }

  private get modelEfforts(): string[] | undefined {
    return this.runtimeSync.modelEfforts;
  }

  private set modelEfforts(value: string[] | undefined) {
    this.runtimeSync.modelEfforts = value;
  }

  private get overrideResumePath(): string | undefined {
    return this.runtimeSync.overrideResumePath;
  }

  private set overrideResumePath(value: string | undefined) {
    this.runtimeSync.overrideResumePath = value;
  }

  private get hostTools(): OmpHostToolsBridge | undefined {
    return this.controlPlane.hostTools;
  }

  private set hostTools(value: OmpHostToolsBridge | undefined) {
    this.controlPlane.hostTools = value;
  }

  private applySubagentJobResult(view: SubagentView, job: Record<string, unknown>, receivedAt: number): void {
    this.subagentBatch.applySubagentJobResult(view, job, receivedAt);
  }

  private ensureResumeModel(): Promise<void> {
    return this.runtimeSync.ensureResumeModel(this.opts.preferredModelId).then(() => undefined);
  }

  private applyThinkingLevel(effort: string): Promise<void> {
    return this.runtimeSync.applyThinkingLevel(effort);
  }

  private refreshContextUsage(origin: 'model-switch' | undefined, timeoutMs?: number): Promise<number | undefined> {
    return this.runtimeSync.refreshContextUsage(origin, timeoutMs);
  }

  private refreshCommands(): Promise<void> {
    return this.runtimeSync.refreshCommands();
  }

  private sendHostToolResult(id: string, outcome: HostToolCallOutcome): void {
    this.controlPlane.sendHostToolResult(id, outcome);
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<{ engineSessionId: string }> {
    const startAt = Date.now();
    if (this.readOnly) {
      this.readOnlyArmed = false;
      this.readOnlyDriftSeen = false;
      this.readOnlyDriftReason = undefined;
      this.readOnlySettlementFailed = false;
    }
    this.kernel.setStatus('starting');
    this.subagentBatch.subagentUsage.begin();
    this.background.resetBackgroundLedger();
    const resumeModelRes = await this.runtimeSync.ensureResumeModel(this.opts.preferredModelId);

    if (this.disposed) {
      log.warn('engine.omp', 'disposed before model validation', { cwd: this.opts.cwd });
      throw new Error('Engine disposed during start');
    }
    const validatedModelId = await validateModelBeforeSpawn(this.runtimeSync.currentModelId, this.opts.cwd, {
      preferredModelId: this.opts.preferredModelId,
      ...resumeModelRes,
    });
    const resolveModelMs = Date.now() - startAt;
    if (this.disposed) {
      log.warn('engine.omp', 'disposed after model validation', { cwd: this.opts.cwd });
      throw new Error('Engine disposed during start');
    }
    if (validatedModelId !== this.runtimeSync.currentModelId) {
      log.info('engine.omp', 'model validated and replaced before spawn', {
        from: this.runtimeSync.currentModelId,
        to: validatedModelId,
        cwd: this.opts.cwd,
      });
      this.runtimeSync.overrideModelId = validatedModelId;
      this.runtimeSync.currentModelId = validatedModelId;
    }

    const adapterAtStart = this;
    const expectedSpawnGen = this.spawnGen + 1;
    // 与 spawnEngine + postSpawnHandshake 并行建立宿主 MCP 桥（只读分支跳过）；
    // 若中途抛错或 dispose，finally 必定回收已连上的 bridge，杜绝孤儿 stdio 子进程。
    let bridgeAdopted = false;
    const bridgePromise = this.readOnly ? undefined : this.controlPlane.connectHostTools();
    let spawnMs = 0;
    let handshakeMs = 0;
    let hostToolsMs = 0;
    try {
      const tSpawn = Date.now();
      this.approvalMode.noteSpawned(await this.spawnEngine());
      spawnMs = Date.now() - tSpawn;
      if (adapterAtStart !== this) {
        log.debug('engine.omp', 'adapter changed during spawn, skipping cleanup of old instance', { cwd: this.opts.cwd });
        return { engineSessionId: this.engineSessionId };
      }
      const tHandshake = Date.now();
      await this.runtimeSync.postSpawnHandshake();
      handshakeMs = Date.now() - tHandshake;
      const tHost = Date.now();
      bridgeAdopted = true;
      await this.controlPlane.setupHostTools(
        bridgePromise,
        () => !this.disposed && this.spawnGen === expectedSpawnGen,
      );
      hostToolsMs = Date.now() - tHost;
    } finally {
      if (bridgePromise && !bridgeAdopted) {
        void bridgePromise.then((bridge) => bridge?.close().catch(() => undefined)).catch(() => undefined);
      }
    }

    this.emitModes();
    if (this.runtimeSync.currentModelId) {
      this.kernel.applyIntent(decodeOmpModelsFrame(this.runtimeSync.currentModelId, this.runtimeSync.modelValues));
    }
    void this.runtimeSync.refreshModelCatalog();
    this.kernel.setStatus('idle');
    log.info('engine.omp', 'startup timing', {
      sessionId: this.opts.sessionId,
      resumed: Boolean(this.opts.resumeSessionId),
      resolveModelMs,
      spawnMs,
      handshakeMs,
      hostToolsMs,
      totalMs: Date.now() - startAt,
    });
    return { engineSessionId: this.engineSessionId };
  }

  private async spawnEngine(): Promise<PermissionMode> {
    this.spawnGen += 1;
    if (this.readOnly) {
      this.readOnlyArmed = false;
      this.readOnlyDriftSeen = false;
      this.readOnlyDriftReason = undefined;
    }
    this.toolCards.clear({ keepSettled: true });
    this.controlPlane.clearQuestions();
    const options = this.spawnOptions();
    const spec = resolveOmpCli(buildOmpArgs(options), this.opts.cliPath);
    const env = await ompSpawnEnvAsync();
    if (this.disposed) {
      throw new Error('omp: adapter disposed before spawn');
    }
    const transport = createOmpTransport(
      {
        command: spec.command,
        args: spec.args,
        shell: spec.shell,
        cwd: this.opts.cwd,
        env,
        onFrame: (frame) => this.handleFrame(frame),
        onExit: (exit) => this.handleExit(exit),
      },
      this.opts.createTransport,
    );
    this.transport = transport;
    await transport.start();
    if (this.disposed) {
      await transport.dispose().catch(() => undefined);
      throw new Error('omp: adapter disposed during start');
    }
    void this.refreshContextUsage(undefined);
    return options.permissionMode;
  }

  private spawnOptions(): OmpAdapterOptions & { permissionMode: PermissionMode } {
    return {
      ...this.opts,
      modelId: this.runtimeSync.overrideModelId ?? this.opts.modelId,
      resumeSessionId: this.runtimeSync.overrideResumePath ?? this.opts.resumeSessionId,
      permissionMode: this.readOnly ? 'default' : this.approvalMode.mode,
      ...(this.readOnly ? { configFiles: undefined, hostMcpServers: undefined } : {}),
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.compactCards.settleOpenOnDispose('omp transport disposed');
    if (this.activeTurn) this.turnLifecycle.settleTurn('cancelled', { backgroundPending: false, emitIdle: false });
    this.background.settleLostBackgroundTasks(
      L('引擎已结束，任务结果未知', 'Engine disposed before the task reported a result'),
    );
    this.background.resetBackgroundLedger();
    this.background.clearScanLens();
    this.turnWatchdog.disarm();
    this.subagentBatch.dispose();
    this.toolCards.clear();
    this.turnLifecycle.dispose();
    this.runtimeSync.settleCommandsReady();
    this.controlPlane.withdrawPendingInputs('dispose');
    this.controlPlane.settleHostCalls();
    await this.controlPlane.closeHostTools();
    this.pipeline.dispose({ settleOpenTurn: false });
    const transport = this.transport;
    this.transport = undefined;
    await transport?.dispose();
  }

  // ------------------------------------------------------------------ actions

  prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    const respawn = this.approvalMode.beforePrompt();
    if (respawn) return respawn.then(() => this.approvalMode.trackPrompt(this.promptInner(text, attachments, effort)));
    return this.approvalMode.trackPrompt(this.promptInner(text, attachments, effort));
  }

  private async promptInner(text: string, attachments?: string[], effort?: string): Promise<void> {
    if (this.readOnly) {
      const att = await this.assertReadOnlyEnforced();
      if (!att.active) {
        throw new Error(
          L(
            `只读分支投递前断言失败（${att.detail ?? 'unknown'}）`,
            `Read-only attestation failed before dispatch (${att.detail ?? 'unknown'})`,
          ),
        );
      }
    }
    const transport = this.requireTransport();
    this.turnLifecycle.sessionSettled = false;
    this.turnLifecycle.promptSettled = false;
    this.toolCards.clear({ keepSettled: true });

    if (effort) await this.applyThinkingLevel(effort);

    const promptId = transport.newId();
    const frame = prepareOmpPromptFrame(
      promptId,
      text,
      attachments,
      transport.maxOutboundBytes,
      frameBytes,
      (detail) => this.emitError('client', detail, 'omp-prompt-send-failed'),
    );

    const pending = this.turnLifecycle.beginPrompt(promptId);

    const ack = await transport
      .request(frame, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS })
      .catch((err: unknown) => {
        this.turnLifecycle.abortUnsentPrompt(pending, 'prompt-send-failed');
        const detail = err instanceof Error ? err.message : String(err);
        this.emitError(
          'client',
          L(`omp 消息发送失败：${detail}`, `omp prompt failed: ${detail}`),
          'omp-prompt-send-failed',
        );
        this.turnLifecycle.settleTurn('error', { backgroundPending: false });
        throw new Error(detail);
      });
    if (ack.success === false) {
      log.warn('engine.omp', 'prompt ack reported failure', { detail: str(ack.error) ?? '' });
    }
    const ackData = extractOmpDataRecord(ack.data);
    if (ack.success === true && ackData?.agentInvoked === false) {
      this.turnLifecycle.completeLocalPrompt(pending);
      void this.runtimeSync.refreshPlanMode();
      return;
    }
    if (ack.success === true && /^\/plan(?:\s|$)/i.test(text.trimStart())) {
      void this.runtimeSync.refreshPlanMode();
    }
    await this.turnLifecycle.waitPromptSettled(pending);
  }

  async cancel(): Promise<void> {
    if (!this.transport || this.disposed) return;
    this.turnSettlement.submit({ kind: 'turn.settlement', op: 'cancel-requested' });
    await this.abortTransport('user');
  }

  private async abortTransport(origin: 'user' | 'watchdog'): Promise<void> {
    const transport = this.transport;
    if (!transport || this.disposed) return;
    this.controlPlane.withdrawPendingInputs('cancel');
    this.controlPlane.settleHostCalls();
    this.turnWatchdog.resume();
    const restored = await transport
      .request({ type: 'abort_and_restore_queue' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS })
      .catch((err: unknown) => {
        log.warn('engine.omp', 'abort_and_restore_queue failed', { origin, detail: String(err) });
        return undefined;
      });
    if (!restored || restored.success !== true) {
      ompAudit('rejected-method', 'abort_and_restore_queue', restored ?? 'no-response');
      await transport.request({ type: 'abort' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS }).catch((err: unknown) => {
        log.warn('engine.omp', 'abort failed', { origin, detail: String(err) });
      });
    }
    if (restored && restored.success === true && typeof restored.data === 'object' && restored.data !== null) {
      const data = restored.data as Record<string, unknown>;
      const steering = Array.isArray(data.steering) ? data.steering : [];
      const followUp = Array.isArray(data.followUp) ? data.followUp : [];
      const count = steering.length + followUp.length;
      if (count > 0) {
        log.info('engine.omp', 'abort withdrew queued input', {
          origin,
          count,
          steering: steering.length,
          followUp: followUp.length,
          ...(data.truncated === true ? { truncated: true } : {}),
          ...(data.imagesDropped === true ? { imagesDropped: true } : {}),
        });
      }
    }
  }

  setModel(modelId: string): Promise<void> {
    return this.runtimeSync.setModel(modelId);
  }

  async setMode(mode: PermissionMode): Promise<void> {
    if (this.readOnly) throw new Error(L('只读分支不可切换权限模式', 'Read-only branch cannot change permission mode'));
    await this.approvalMode.setMode(mode);
  }

  cancelSubagent(subagentId: string): Promise<boolean> {
    return this.subagentCoord.cancelSubagent(subagentId);
  }

  readSubagentTranscript(ref: { subagentId?: string; sessionFile?: string }, fromByte = 0): Promise<WorkflowAgentTranscript> {
    return this.subagentCoord.readSubagentTranscript(ref, fromByte);
  }

  listSubagents(): Promise<Array<{ id: string; parentToolCallId?: string; sessionFile?: string }>> {
    return this.subagentCoord.listSubagents();
  }

  async setPlanMode(active: boolean): Promise<void> {
    if (this.readOnly) throw new Error(L('只读分支不可切换 Plan 模式', 'Read-only branch cannot toggle Plan mode'));
    await this.runtimeSync.setPlanMode(active);
  }

  async assertReadOnlyEnforced(): Promise<{ enforcement: 'native-tool-fence'; active: boolean; toolMode?: 'read-only-tools'; detail?: string }> {
    if (!this.readOnly) return { enforcement: 'native-tool-fence', active: false, detail: 'not-read-only' };
    if (!this.transport || this.disposed) return { enforcement: 'native-tool-fence', active: false, detail: 'not-live' };
    if (this.readOnlySettlementFailed) {
      return { enforcement: 'native-tool-fence', active: false, toolMode: 'read-only-tools', detail: 'interaction-settlement-failed' };
    }
    if (this.readOnlyDriftSeen) {
      return {
        enforcement: 'native-tool-fence',
        active: false,
        toolMode: 'read-only-tools',
        detail: this.readOnlyDriftReason ?? 'tools-drift',
      };
    }
    // 每次断言前重新读取权威工具面（get_state.dumpTools），不得复用启动缓存。
    const tools = await this.runtimeSync.refreshReadOnlyToolFace();
    if (!tools) return { enforcement: 'native-tool-fence', active: false, toolMode: 'read-only-tools', detail: 'tools-unverified' };
    const denied = tools.filter((name) => !isReadOnlyToolName(name));
    const args = buildOmpArgs(this.spawnOptions());
    const hasNoTools = args.includes('--no-tools');
    const hasAlwaysAsk = args.some((a, i) => a === '--approval-mode' && args[i + 1] === 'always-ask');
    const active = hasNoTools && hasAlwaysAsk && denied.length === 0;
    if (!active) {
      const detail = denied.length > 0 ? `denied:${denied.map((n) => readOnlyToolCategory(n)).join(',')}` : 'args-drift';
      if (this.readOnlyArmed) {
        this.readOnlyDriftSeen = true;
        this.readOnlyDriftReason = detail;
        log.warn('session', 'omp read-only runtime drift detected', {
          sessionId: this.opts.sessionId ?? 'omp',
          engine: 'omp',
          phase: 'runtime',
          reason: denied.length > 0 ? 'tools-drift' : 'args-drift',
        });
        void this.cancel().catch(() => undefined);
      }
      return { enforcement: 'native-tool-fence', active: false, toolMode: 'read-only-tools', detail };
    }
    this.readOnlyArmed = true;
    return { enforcement: 'native-tool-fence', active: true, toolMode: 'read-only-tools' };
  }

  private failReadOnlyInteractionSettlement(): void {
    if (!this.readOnly || this.readOnlySettlementFailed) return;
    this.readOnlySettlementFailed = true;
    log.warn('session', 'omp read-only interaction settlement failed', {
      sessionId: this.opts.sessionId ?? 'omp',
      engine: 'omp',
      phase: 'approval',
      reason: 'send-failed',
    });
    void this.cancel().catch(() => undefined);
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    const noteText = note?.trim() || undefined;
    this.controlPlane.answerPermission(requestId, optionId, noteText, note);
  }

  snapshotInFlightUsage(turnId?: number): InFlightUsageSnapshot | null {
    this.subagentBatch.harvestSubagentUsage();
    const activeId = turnId !== undefined && turnId > 0 ? turnId : this.activeTurn?.id;
    return activeId !== undefined ? this.turnUsage.snapshotTurnInFlight(activeId) : this.turnUsage.snapshot();
  }

  takeBackgroundUsage(): UsageInfo | undefined {
    this.subagentBatch.harvestSubagentUsage();
    return this.turnUsage.takeBackground();
  }

  setContextWindow(size: number): void {
    this.runtimeSync.setContextWindow(size);
  }

  compact(): Promise<void> {
    return this.runtimeSync.compact();
  }

  async steer(text: string, attachments?: string[], _messageId?: string): Promise<boolean> {
    const transport = this.transport;
    if (!transport || this.disposed || !this.activeTurn || this.turnSettlement.isCancelRequested()) return false;
    const id = transport.newId();
    const frame = prepareOmpSteerFrame(
      id,
      text,
      attachments,
      transport.maxOutboundBytes,
      frameBytes,
      (detail) => log.warn('engine.omp', 'steer payload preparation failed', { detail }),
    );
    if (!frame) return false;
    const res = await transport
      .request(frame, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS })
      .catch((err: unknown) => {
        ompAudit('rejected-method', 'steer', String(err));
        return undefined;
      });
    if (!res || res.success !== true) {
      ompAudit('rejected-method', 'steer', res ? (str(res.error) ?? res) : 'no-response');
      return false;
    }
    if (this.disposed || this.turnSettlement.isCancelRequested()) {
      void transport.request({ type: 'abort_and_restore_queue' }, { timeoutMs: 5_000 }).catch(() => undefined);
      return false;
    }
    return true;
  }

  setSteerBoundaryListener(listener?: () => void): void {
    this.steerBoundaryListener = listener;
  }

  setGoal(objective: string): Promise<void> {
    return this.runtimeSync.setGoal(objective);
  }

  controlGoal(action: GoalControlAction): Promise<void> {
    return this.runtimeSync.controlGoal(action);
  }

  cancelEngineRetry(): Promise<void> {
    return this.turnLifecycle.cancelEngineRetry();
  }

  /** 集中总闸阻断重试的严格强停：绝不吞错 resolve；按回合与 transport 代际双复核，必要时静默强停并结清 turn。 */
  async abortBlockedRetry(turnId: number, opts?: { escalate?: boolean }): Promise<void> {
    const transportAtStart = this.transport;
    const isCurrent = (): boolean =>
      !this.disposed && this.activeTurn?.id === turnId && this.transport === transportAtStart;
    if (!isCurrent()) return;
    if (opts?.escalate) {
      await this.forceStopBlockedTurn(turnId, transportAtStart);
      return;
    }
    if (this.turnLifecycle.retryKernel.activeChain) {
      try {
        await this.turnLifecycle.cancelEngineRetry();
        return;
      } catch (err) {
        log.warn('engine.omp', 'abortBlockedRetry: abort_retry failed; escalating to strict abort', {
          turnId,
          detail: String(err),
        });
      }
    }
    if (!isCurrent() || !transportAtStart) return;
    this.controlPlane.withdrawPendingInputs('cancel');
    this.controlPlane.settleHostCalls();
    this.turnWatchdog.resume();
    try {
      const restored = await transportAtStart.request({ type: 'abort_and_restore_queue' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS });
      if (restored && restored.success === true) return;
    } catch (err) {
      log.warn('engine.omp', 'abortBlockedRetry: abort_and_restore_queue failed', { turnId, detail: String(err) });
    }
    if (!isCurrent()) return;
    try {
      const aborted = await transportAtStart.request({ type: 'abort' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS });
      if (aborted && aborted.success === true) return;
    } catch (err) {
      log.warn('engine.omp', 'abortBlockedRetry: abort failed', { turnId, detail: String(err) });
    }
    if (!isCurrent()) return;
    await this.forceStopBlockedTurn(turnId, transportAtStart);
  }

  /** 静默强停被阻断重试的回合与底层进程：复用看门狗的 suppressExitEmit，并校验 transport 代际避免误杀换代后的新 transport。 */
  private async forceStopBlockedTurn(
    turnId: number,
    expectedTransport?: Pick<OmpTransportLike, 'request'>,
  ): Promise<void> {
    if (this.disposed || this.activeTurn?.id !== turnId) return;
    if (expectedTransport !== undefined && this.transport !== expectedTransport) return;
    const transport = this.transport;
    this.transport = undefined;
    this.suppressExitEmit = true;
    this.controlPlane.withdrawPendingInputs('error');
    this.controlPlane.settleHostCalls();
    void this.controlPlane.closeHostTools();
    this.turnLifecycle.settleBlockedTurnAsError(turnId);
    this.kernel.setStatus('closed', 'engine-exited');
    await transport?.dispose(new Error('blocked engine retry force-stopped')).catch(() => undefined);
  }

  // ------------------------------------------------------------- frame mapping

  private ensureTurn(host: boolean): number {
    return this.turnLifecycle.ensureTurn(host);
  }
  getDialectCensus(): DialectCensusSnapshot {
    return this.dialectCensus.snapshot();
  }

  private handleFrame(frame: OmpFrame): void {
    if (this.disposed) return;
    const decoded = decodeOmpInboundFrame(frame, { census: this.dialectCensus });
    const type = decoded.type;
    if (!type) return;
    this.turnWatchdog.feed();
    const e = decoded.event;
    if (e.kind !== 'extension_ui_request') {
      this.pipeline.applyDecodeResult(decoded.result);
    }

    switch (e.kind) {
      case 'agent_start':
        this.ensureTurn(false);
        return;
      case 'turn_start':
        return;
      case 'message_start':
        if (e.compactionMarker) {
          this.compactCards.onCompactionMarker(e.compactionMarker);
        }
        return;
      case 'message_update':
        if (this.turnLifecycle.dropLateAfterSettle(type)) return;
        this.turnLifecycle.onMessageFrame(frame);
        return;
      case 'message_end':
        if (this.turnLifecycle.dropLateAfterSettle(type, frame)) return;
        this.turnLifecycle.onMessageEnd(frame);
        return;
      case 'tool_execution_start':
        if (this.turnLifecycle.dropLateAfterSettle(type)) return;
        this.turnLifecycle.onToolStart(frame);
        return;
      case 'tool_execution_update':
        if (this.turnLifecycle.dropLateAfterSettle(type)) return;
        this.turnLifecycle.onToolUpdate(frame);
        return;
      case 'tool_execution_end': {
        if (this.turnLifecycle.dropLateAfterSettle(type)) {
          const lateToolCallId = str(frame.toolCallId);
          if (lateToolCallId !== undefined) this.turnWatchdog.releaseTool(lateToolCallId);
          return;
        }
        this.turnLifecycle.onToolEnd(frame);
        return;
      }
      case 'turn_end':
        this.turnLifecycle.onTurnEnd(frame);
        return;
      case 'agent_end':
        this.turnLifecycle.onAgentEnd(frame);
        return;
      case 'prompt_result':
        this.turnLifecycle.onPromptResult(frame);
        return;
      case 'session_settled':
        this.turnLifecycle.onSessionSettled();
        return;
      case 'auto_compaction_start':
        this.compactCards.onAutoStart(e);
        return;
      case 'auto_compaction_end':
        this.compactCards.onAutoEnd(e);
        return;
      case 'extension_ui_request':
        this.controlPlane.onExtensionUiRequest(frame);
        return;
      case 'host_tool_call':
        this.controlPlane.onHostToolCall(frame);
        return;
      case 'host_tool_cancel':
        this.controlPlane.onHostToolCancel(frame);
        return;
      case 'host_uri_request':
        this.controlPlane.onHostUriRequest(frame);
        return;
      case 'host_uri_cancel':
        log.debug('engine.omp', 'ignoring inbound host_uri_cancel (no URI schemes published)', {
          id: e.id,
          targetId: e.targetId,
        });
        return;
      case 'host_tool_update':
        log.debug('engine.omp', 'ignoring inbound host_tool_update', { id: e.id });
        return;
      case 'thinking_level_changed':
        this.runtimeSync.onThinkingLevelChanged(frame);
        return;
      case 'config_update':
        this.runtimeSync.onConfigUpdate(frame);
        return;
      case 'session_info_update':
        this.runtimeSync.onSessionInfoUpdate(frame);
        return;
      case 'subagent_lifecycle':
      case 'subagent_progress':
      case 'subagent_event':
        this.subagentCoord.onSubagentFrame(e.type, e.frame);
        return;
      case 'queue_update':
        this.runtimeSync.onQueueUpdate(frame);
        return;
      case 'goal_updated':
        this.runtimeSync.onGoalUpdated(frame);
        return;
      case 'todo_reminder':
        this.turnLifecycle.onTodoReminder(frame);
        this.runtimeSync.onTodoReminder(frame);
        return;
      case 'todo_updated':
        this.runtimeSync.onTodoUpdated(frame);
        return;
      case 'available_commands_update':
        if (e.commands) {
          this.kernel.applyIntent({ kind: 'commands.update', commands: e.commands });
          this.runtimeSync.settleCommandsReady();
        }
        return;
      case 'command_output':
        this.runtimeSync.onCommandOutput(frame);
        return;
      case 'notice':
        this.runtimeSync.onNotice(frame);
        return;
      case 'extension_error':
        this.runtimeSync.onExtensionError(frame);
        return;
      case 'rpc_frame_error':
        this.runtimeSync.onRpcFrameError(frame);
        return;
      case 'response':
        log.debug('engine.omp', 'unmatched response frame', {
          command: e.command,
          success: e.success,
        });
        return;
      case 'ready':
      case 'rpc_chunk':
        return;
      case 'auto_retry_start':
        this.turnLifecycle.onAutoRetryStart(frame);
        return;
      case 'auto_retry_end':
        this.turnLifecycle.onAutoRetryEnd(frame);
        return;
      default:
        return;
    }
  }

  // ---------------------------------------------------------------- 看门狗 / 退出 / 重启

  private onTurnWatchdogFire(min: number): void {
    if (!this.activeTurn) return;
    log.warn('engine.omp', 'turn watchdog fired — no protocol activity', {
      idleMin: min,
      turnId: this.activeTurn.id,
    });
    this.kernel.applyIntent(
      decodeOmpErrorFrame({
        turnId: this.activeTurn.id,
        source: 'client',
        message: L(
          `omp 回合无响应（${min} 分钟无活动），已发送中断信号`,
          `omp turn unresponsive (no activity for ${min} min) — interrupt sent`,
        ),
        code: 'watchdog-idle-timeout',
        transient: true,
      }),
    );
    void this.abortTransport('watchdog').catch(() => undefined);
  }

  private onTurnWatchdogKill(): void {
    if (!this.activeTurn) return;
    log.warn('engine.omp', 'cancel failed to recover the turn — disposing engine');
    this.kernel.applyIntent(
      decodeOmpErrorFrame({
        turnId: this.activeTurn.id,
        source: 'client',
        message: L(
          'omp 中断无效，已结束引擎进程（下次发消息自动恢复会话）',
          'omp interrupt ineffective — engine disposed (session auto-resumes on next message)',
        ),
        code: 'watchdog-kill-escalated',
        transient: true,
      }),
    );
    this.turnLifecycle.rejectPendingPrompt(
      new Error(L('omp 回合无响应，已结束引擎进程', 'omp turn unresponsive — engine disposed')),
      'watchdog-kill',
    );
    const transport = this.transport;
    this.transport = undefined;
    this.suppressExitEmit = true;
    this.controlPlane.withdrawPendingInputs('error');
    this.controlPlane.settleHostCalls();
    void this.controlPlane.closeHostTools();
    this.turnLifecycle.settleTurn('error', { backgroundPending: false });
    void transport?.dispose(new Error('turn watchdog kill')).catch(() => undefined);
  }

  private handleExit(exit: OmpExit): void {
    if (this.disposed || this.suppressExitEmit) return;
    log.warn('engine.omp', 'engine exited unexpectedly', { code: exit.code, signal: exit.signal ?? 'none' });
    this.controlPlane.withdrawPendingInputs('cancel');
    this.controlPlane.settleHostCalls();
    void this.controlPlane.closeHostTools();
    this.background.settleLostBackgroundTasks(
      L('引擎已退出，任务结果未知', 'Engine exited before the task reported a result'),
    );
    this.background.resetBackgroundLedger();

    const stderrText = exit.error instanceof Error ? exit.error.message : undefined;
    const fullMessage =
      stderrText && stderrText.length > 0
        ? `${L('omp 进程意外退出', 'omp process exited unexpectedly')} (code=${exit.code ?? 'null'} signal=${exit.signal ?? 'none'})\n${stderrText}`
        : `${L('omp 进程意外退出', 'omp process exited unexpectedly')} (code=${exit.code ?? 'null'} signal=${exit.signal ?? 'none'})`;

    this.emitError('engine', fullMessage, 'omp-exit');
    const exitError = exit.error;
    this.turnLifecycle.rejectPendingPrompt(exitError, 'engine-exited');
    if (this.activeTurn) {
      this.turnLifecycle.settleTurn('error', { backgroundPending: false, emitIdle: false });
    }
    this.kernel.setStatus('error', 'engine-exited');
    this.turnWatchdog.disarm();
  }

  private async respawnForApproval(): Promise<PermissionMode> {
    this.controlPlane.withdrawPendingInputs('cancel');
    this.controlPlane.settleHostCalls();
    this.background.settleLostBackgroundTasks(
      L('引擎已重启，任务结果未知', 'Engine restarted before the task reported a result'),
    );
    this.background.resetBackgroundLedger();
    const old = this.transport;
    this.transport = undefined;
    this.suppressExitEmit = true;
    await old?.dispose(new Error('approval-mode respawn'));
    if (this.disposed) throw new Error('omp: adapter disposed');
    this.kernel.advanceEpoch();
    this.overrideResumePath = this.engineSessionId;
    this.approvalMode.noteSpawned(await this.spawnEngine());
    if (this.disposed) {
      await (this.transport as OmpTransportLike | undefined)?.dispose(new Error('omp: adapter disposed'));
      throw new Error('omp: adapter disposed');
    }
    this.suppressExitEmit = false;
    this.background.resetBackgroundLedger();
    await this.runtimeSync.postSpawnHandshake();
    await this.controlPlane.registerHostTools();
    this.emitModes();
    if (this.runtimeSync.currentModelId) {
      this.kernel.applyIntent(decodeOmpModelsFrame(this.runtimeSync.currentModelId, this.runtimeSync.modelValues));
    }
    this.kernel.setStatus('idle');
    return this.approvalMode.spawned;
  }

  private emitModes(): void {
    this.kernel.applyIntent(decodeOmpModesFrame(this.approvalMode.mode, this.runtimeSync.planMode));
  }

  private emitError(
    source: 'client' | 'engine' | 'provider',
    message: string,
    code?: string,
    status?: number,
    transient?: boolean,
    retry?: { text?: string; displayText?: string; maxAttempts?: number },
  ): void {
    this.kernel.applyIntent(
      decodeOmpErrorFrame({
        ...(this.activeTurn ? { turnId: this.activeTurn.id } : {}),
        source,
        message,
        ...(code ? { code } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(transient !== undefined ? { transient } : {}),
        ...(retry ? { retry } : {}),
      }),
    );
  }

  private async requestQuiet(command: OmpFrame, label: string): Promise<void> {
    const transport = this.transport;
    if (!transport) return;
    try {
      const res = await transport.request(command, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS });
      if (res.success !== true) ompAudit('rejected-method', label, str(res.error) ?? res);
    } catch (err) {
      ompAudit('rejected-method', label, String(err));
    }
  }

  private requireTransport(): OmpTransportLike {
    if (!this.transport || this.disposed) throw new Error('omp: 引擎未启动或已销毁');
    return this.transport;
  }
}
