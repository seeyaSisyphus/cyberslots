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
  WorkflowAgentTranscript,
} from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { EngineAdapter, EngineEventSink, InFlightUsageSnapshot } from '../EngineAdapter';
import { BackgroundLedger } from '../backgroundLedger';
import { ToolCardController } from '../lifecycle/toolCardController';
import type { SubagentProgressFrame } from '../subagentStream';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { TurnUsageAccumulator } from '../turnUsage';
import { SettledTools, buildToolCard } from '../toolCard';
import { OmpApprovalMode } from './approvalMode';
import { TOOL_APPROVAL_APPROVE } from './approvalTitle';
import { OmpCompactCards } from './compactCard';
import type { HostToolCallOutcome, OmpHostToolsBridge } from './hostToolsBridge';
import { ompAudit, ompSpawnEnv, resolveOmpCli } from './identity';
import { prepareOmpPromptFrame, prepareOmpSteerFrame } from './outboundPayload';
import { createOmpTransport, OmpTransport, type OmpExit, type OmpFrame } from './rpcTransport';
import { OmpBackgroundJobs } from './ompBackgroundJobs';
import { OmpControlPlane } from './ompControlPlane';
import { OmpRuntimeSync, validateModelBeforeSpawn } from './ompRuntimeSync';
import { OmpSubagentBatch } from './ompSubagentBatch';
import { OmpSubagentCoordinator } from './ompSubagentCoordinator';
import { OmpTurnLifecycle } from './ompTurnLifecycle';
import {
  AVAILABLE_MODES,
  type ActiveTurn,
  CONTROL_REQUEST_TIMEOUT_MS,
  DEFERRED_FRAMES,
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

export class OmpAdapter implements EngineAdapter {
  private transport: OmpTransport | undefined;
  private engineSessionId = '';
  private disposed = false;
  private suppressExitEmit = false;
  private spawnGen = 0;

  private readonly approvalMode: OmpApprovalMode;
  private readonly turnWatchdog: TurnWatchdog;
  private readonly turnUsage = new TurnUsageAccumulator();
  private readonly settledTools = new SettledTools();
  private readonly toolCards: ToolCardController;
  private readonly bgLedger: BackgroundLedger;
  private readonly compactCards: OmpCompactCards;

  private readonly subagentBatch: OmpSubagentBatch;
  private readonly background: OmpBackgroundJobs;
  private readonly subagentCoord: OmpSubagentCoordinator;
  private readonly controlPlane: OmpControlPlane;
  private readonly runtimeSync: OmpRuntimeSync;
  private readonly turnLifecycle: OmpTurnLifecycle;

  readonly commandsReady: Promise<void>;

  constructor(
    private readonly opts: OmpAdapterOptions,
    private readonly emit: EngineEventSink,
  ) {
    this.approvalMode = new OmpApprovalMode(opts.permissionMode, {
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
      reportStatus: () => this.emit({ type: 'session.status', status: 'error', detail: 'respawn-failed' }),
      logError: (message, mode, err) => log.error('engine.omp', message, { mode }, err),
    });
    this.toolCards = new ToolCardController({
      emit: (ev) => this.emit(ev),
      getCwd: () => this.opts.cwd,
      terminalMode: 'full',
      openMode: 'patch',
      settled: this.settledTools,
    });
    this.bgLedger = new BackgroundLedger(
      {
        emit: (status) => this.emit({ type: 'background.status', ...status }),
        log: (message, fields) => log.debug('engine.omp', message, fields ?? {}),
      },
      { pendingChannel: false },
    );
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN,
      (min) => this.onTurnWatchdogFire(min),
      () => this.onTurnWatchdogKill(),
    );
    this.compactCards = new OmpCompactCards({
      emit: (event) => this.emit(event),
      turnId: () => (this.activeTurn ? this.activeTurn.id : this.ensureTurn(false)),
      cardOpts: () => ({ cwd: this.opts.cwd, settled: this.settledTools }),
      windows: () => ({
        engine: this.runtimeSync.engineContextWindow,
        fallback: this.runtimeSync.fallbackContextWindow,
      }),
      refreshUsage: (timeoutMs) => this.refreshContextUsage(undefined, timeoutMs),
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
      emitSubagentDuration: (turnId, durationMs) => {
        this.emit({
          type: 'usage.subagent-duration',
          ...(turnId !== undefined ? { turnId } : {}),
          durationMs,
        });
      },
    });
    this.background = new OmpBackgroundJobs({
      bgLedger: this.bgLedger,
      emit: (ev) => this.emit(ev),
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
        const card = buildToolCard(
          {
            turnId: input.turnId,
            toolCallId: input.toolCallId,
            toolKind: 'task',
            toolName: 'task',
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.content !== undefined ? { content: input.content } : {}),
          },
          { cwd: this.opts.cwd, settled: this.settledTools },
        );
        if (card) this.emit(card);
      },
    });
    this.controlPlane = new OmpControlPlane({
      emit: (ev) => this.emit(ev),
      turnWatchdog: this.turnWatchdog,
      approvalMode: this.approvalMode,
      getCwd: () => this.opts.cwd,
      getUnattended: () => this.opts.unattended === true,
      getHostMcpServers: () => this.opts.hostMcpServers,
      getTurnId: () => (this.activeTurn ? this.activeTurn.id : this.turnLifecycle.turnId),
      hasActiveTurn: () => this.activeTurn !== undefined,
      getTransport: () => this.transport,
      requireTransport: () => this.requireTransport(),
      emitError: (source, message, code, status, transient) =>
        this.emitError(source, message, code, status, transient),
      emitQuestionRequest: (req) => this.emit({ type: 'permission.request', ...req, isQuestion: true }),
    });
    this.runtimeSync = new OmpRuntimeSync({
      emit: (ev) => this.emit(ev),
      compactCards: this.compactCards,
      getInitialModelId: () => this.opts.modelId,
      getResumeSessionIdOpt: () => this.opts.resumeSessionId,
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
        this.emit({ type: 'plan.update', turnId, ...(sessionLevel ? { sessionLevel: true } : {}), entries }),
      emitUsageUpdate: (used, size, origin) =>
        this.emit({ type: 'usage.update', used, size, ...(origin ? { origin } : {}) }),
      emitGoalUpdate: (goal: GoalInfo | null) => this.emit({ type: 'goal.update', goal }),
      emitThinkingUpdate: (current, available, model) =>
        this.emit({ type: 'thinking.update', current, available, ...(model ? { model } : {}) }),
    });
    this.commandsReady = this.runtimeSync.commandsReady;
    this.turnLifecycle = new OmpTurnLifecycle({
      emit: (ev) => this.emit(ev),
      turnWatchdog: this.turnWatchdog,
      turnUsage: this.turnUsage,
      toolCards: this.toolCards,
      bgLedger: this.bgLedger,
      approvalMode: this.approvalMode,
      background: this.background,
      batch: this.subagentBatch,
      subagentCoord: this.subagentCoord,
      controlPlane: this.controlPlane,
      getCwd: () => this.opts.cwd,
      captureTaskPrompt: (raw) => captureTaskPrompt(raw),
      getLastUsageUsed: () => this.runtimeSync.lastUsage?.used,
      getEffectiveContextWindow: () => this.runtimeSync.getEffectiveContextWindow(),
      requireTransport: () => this.requireTransport(),
      emitError: (source, message, code, status, transient, retry) =>
        this.emitError(source, message, code, status, transient, retry),
      refreshContextUsage: (origin) => this.refreshContextUsage(origin),
    });
  }

  // ---- 测试可见的薄转发访问器（保持既有单测私有探测不改）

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
    return this.runtimeSync.ensureResumeModel();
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
    this.emit({ type: 'session.status', status: 'starting' });
    this.subagentBatch.subagentUsage.begin();
    this.background.resetBackgroundLedger();
    await this.ensureResumeModel();

    if (this.disposed) {
      log.warn('engine.omp', 'disposed before model validation', { cwd: this.opts.cwd });
      throw new Error('Engine disposed during start');
    }
    const validatedModelId = await validateModelBeforeSpawn(this.runtimeSync.currentModelId, this.opts.cwd);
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
    this.approvalMode.noteSpawned(await this.spawnEngine());
    if (adapterAtStart !== this) {
      log.debug('engine.omp', 'adapter changed during spawn, skipping cleanup of old instance', { cwd: this.opts.cwd });
      return { engineSessionId: this.engineSessionId };
    }
    await this.runtimeSync.postSpawnHandshake();
    await this.controlPlane.setupHostTools();

    this.emitModes();
    if (this.runtimeSync.currentModelId) {
      this.emit({
        type: 'models.update',
        current: this.runtimeSync.currentModelId,
        available: this.runtimeSync.modelValues,
      });
    }
    void this.runtimeSync.refreshModelCatalog();
    this.emit({ type: 'session.status', status: 'idle' });
    return { engineSessionId: this.engineSessionId };
  }

  private async spawnEngine(): Promise<PermissionMode> {
    this.spawnGen += 1;
    this.toolCards.clear({ keepSettled: true });
    this.controlPlane.clearQuestions();
    const options = this.spawnOptions();
    const spec = resolveOmpCli(buildOmpArgs(options), this.opts.cliPath);
    const transport = createOmpTransport(
      {
        command: spec.command,
        args: spec.args,
        cwd: this.opts.cwd,
        env: ompSpawnEnv(),
        onFrame: (frame) => this.handleFrame(frame),
        onExit: (exit) => this.handleExit(exit),
      },
      this.opts.createTransport,
    );
    this.transport = transport;
    await transport.start();
    void this.refreshContextUsage(undefined);
    return options.permissionMode;
  }

  private spawnOptions(): OmpAdapterOptions & { permissionMode: PermissionMode } {
    return {
      ...this.opts,
      modelId: this.runtimeSync.overrideModelId ?? this.opts.modelId,
      resumeSessionId: this.runtimeSync.overrideResumePath ?? this.opts.resumeSessionId,
      permissionMode: this.approvalMode.mode,
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.activeTurn) this.turnLifecycle.settleTurn('cancelled', { backgroundPending: false });
    this.background.settleLostBackgroundTasks(
      L('引擎已结束，任务结果未知', 'Engine disposed before the task reported a result'),
    );
    this.background.resetBackgroundLedger();
    this.background.clearScanLens();
    this.turnWatchdog.disarm();
    this.subagentBatch.dispose();
    this.toolCards.clear();
    const orphanPrompt = this.turnLifecycle.pendingPrompt;
    this.turnLifecycle.dispose();
    this.runtimeSync.settleCommandsReady();
    this.controlPlane.withdrawPendingInputs('dispose');
    this.controlPlane.settleHostCalls();
    await this.controlPlane.closeHostTools();
    orphanPrompt?.resolve();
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

    const turnId = this.turnLifecycle.openTurn(true);
    const settled = new Promise<void>((resolve, reject) => {
      this.turnLifecycle.pendingPrompt = { id: promptId, turnId, resolve, reject };
    });

    const ack = await transport
      .request(frame, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS })
      .catch((err: unknown) => {
        this.turnLifecycle.pendingPrompt = undefined;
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
    await settled;
  }

  async cancel(): Promise<void> {
    const transport = this.transport;
    if (!transport || this.disposed) return;
    this.controlPlane.withdrawPendingInputs('cancel');
    this.controlPlane.settleHostCalls();
    this.turnWatchdog.resume();
    const restored = await transport
      .request({ type: 'abort_and_restore_queue' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS })
      .catch((err: unknown) => {
        log.warn('engine.omp', 'abort_and_restore_queue failed', { detail: String(err) });
        return undefined;
      });
    if (!restored || restored.success !== true) {
      ompAudit('rejected-method', 'abort_and_restore_queue', restored ?? 'no-response');
      await transport.request({ type: 'abort' }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS }).catch((err: unknown) => {
        log.warn('engine.omp', 'abort failed', { detail: String(err) });
      });
    }
    if (restored && restored.success === true && typeof restored.data === 'object' && restored.data !== null) {
      const data = restored.data as Record<string, unknown>;
      const steering = Array.isArray(data.steering) ? data.steering : [];
      const followUp = Array.isArray(data.followUp) ? data.followUp : [];
      const count = steering.length + followUp.length;
      if (count > 0) {
        log.info('engine.omp', 'abort withdrew queued input', {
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

  async setPlanMode(_active: boolean): Promise<void> {
    this.emitModes();
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    const noteText = note?.trim() || undefined;
    this.controlPlane.answerPermission(requestId, optionId, noteText, note);
  }

  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    this.subagentBatch.harvestSubagentUsage();
    return this.turnUsage.snapshot();
  }

  setContextWindow(size: number): void {
    this.runtimeSync.setContextWindow(size);
  }

  compact(): Promise<void> {
    return this.runtimeSync.compact();
  }

  async steer(text: string, attachments?: string[], _messageId?: string): Promise<boolean> {
    const transport = this.transport;
    if (!transport || this.disposed) return false;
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
    return true;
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

  // ------------------------------------------------------------- frame mapping

  private ensureTurn(host: boolean): number {
    return this.turnLifecycle.ensureTurn(host);
  }

  private handleFrame(frame: OmpFrame): void {
    if (this.disposed) return;
    const type = str(frame.type);
    if (!type) return;
    this.turnWatchdog.feed();

    switch (type) {
      case 'agent_start':
        this.ensureTurn(false);
        return;
      case 'turn_start':
        return;
      case 'message_start':
      case 'message_update':
        if (this.turnLifecycle.dropLateAfterSettle(type)) return;
        this.turnLifecycle.onMessageFrame(frame);
        return;
      case 'message_end':
        if (this.turnLifecycle.dropLateAfterSettle(type)) return;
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
        this.compactCards.onAutoStart(frame);
        return;
      case 'auto_compaction_end':
        this.compactCards.onAutoEnd(frame);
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
          id: str(frame.id) ?? '',
          targetId: str(frame.targetId) ?? '',
        });
        return;
      case 'host_tool_update':
        log.debug('engine.omp', 'ignoring inbound host_tool_update', { id: str(frame.id) ?? '' });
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
        this.subagentCoord.onSubagentFrame(type, frame);
        return;
      case 'queue_update':
        this.runtimeSync.onQueueUpdate(frame);
        return;
      case 'goal_updated':
        this.runtimeSync.onGoalUpdated(frame);
        return;
      case 'todo_reminder':
        this.runtimeSync.onTodoReminder(frame);
        return;
      case 'available_commands_update':
        if (Array.isArray(frame.commands)) this.runtimeSync.emitCommands(frame.commands);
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
          command: str(frame.command),
          success: frame.success,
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
        if (DEFERRED_FRAMES.has(type)) return;
        ompAudit('unknown-event', `frame:${type}`, frame);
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
    this.emit({
      type: 'error',
      turnId: this.activeTurn.id,
      source: 'client',
      message: L(
        `omp 回合无响应（${min} 分钟无活动），已发送中断信号`,
        `omp turn unresponsive (no activity for ${min} min) — interrupt sent`,
      ),
      code: 'watchdog-idle-timeout',
      transient: true,
    });
    void this.cancel().catch(() => undefined);
  }

  private onTurnWatchdogKill(): void {
    if (!this.activeTurn) return;
    log.warn('engine.omp', 'cancel failed to recover the turn — disposing engine');
    this.emit({
      type: 'error',
      turnId: this.activeTurn.id,
      source: 'client',
      message: L(
        'omp 中断无效，已结束引擎进程（下次发消息自动恢复会话）',
        'omp interrupt ineffective — engine disposed (session auto-resumes on next message)',
      ),
      code: 'watchdog-kill-escalated',
      transient: true,
    });
    const pending = this.turnLifecycle.pendingPrompt;
    this.turnLifecycle.pendingPrompt = undefined;
    pending?.reject(new Error(L('omp 回合无响应，已结束引擎进程', 'omp turn unresponsive — engine disposed')));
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
    this.emit({ type: 'session.status', status: 'error', detail: 'engine-exited' });
    const pending = this.turnLifecycle.pendingPrompt;
    this.turnLifecycle.pendingPrompt = undefined;
    this.turnLifecycle.activeTurn = undefined;
    this.turnWatchdog.disarm();
    pending?.reject(exit.error);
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
    this.overrideResumePath = this.engineSessionId;
    this.approvalMode.noteSpawned(await this.spawnEngine());
    if (this.disposed) {
      await (this.transport as OmpTransport | undefined)?.dispose(new Error('omp: adapter disposed'));
      throw new Error('omp: adapter disposed');
    }
    this.suppressExitEmit = false;
    this.background.resetBackgroundLedger();
    await this.runtimeSync.postSpawnHandshake();
    await this.controlPlane.registerHostTools();
    this.emitModes();
    if (this.runtimeSync.currentModelId) {
      this.emit({
        type: 'models.update',
        current: this.runtimeSync.currentModelId,
        available: this.runtimeSync.modelValues,
      });
    }
    this.emit({ type: 'session.status', status: 'idle' });
    return this.approvalMode.spawned;
  }

  private emitModes(): void {
    this.emit({ type: 'modes.update', current: this.approvalMode.mode, available: AVAILABLE_MODES, planMode: false });
  }

  private emitError(
    source: 'client' | 'engine' | 'provider',
    message: string,
    code?: string,
    status?: number,
    transient?: boolean,
    retry?: { text?: string; displayText?: string; maxAttempts?: number },
  ): void {
    this.emit({
      type: 'error',
      ...(this.activeTurn ? { turnId: this.activeTurn.id } : {}),
      source,
      message,
      ...(code ? { code } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(transient !== undefined ? { transient } : {}),
      ...(retry?.text ? { retryText: retry.text } : {}),
      ...(retry?.displayText ? { retryDisplayText: retry.displayText } : {}),
      ...(retry?.maxAttempts !== undefined ? { retryMaxAttempts: retry.maxAttempts } : {}),
    });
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

  private requireTransport(): OmpTransport {
    if (!this.transport || this.disposed) throw new Error('omp: 引擎未启动或已销毁');
    return this.transport;
  }
}
