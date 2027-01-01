/**
 * RaceOrchestrator — drives a RaceGroup through its stage machine:
 *
 *   planning(A∥B) → rebuttal(A⇄B, plans frozen) → judging(fuse→annotate/revise)
 *     → building → auditing → (repair↺auditing, bounded) → done
 *
 * It owns race state and control flow only. All session side effects go
 * through the injected `RaceSessionHost` seam, so the orchestrator is
 * decoupled from SessionManager and unit-testable in isolation.
 *
 * Invariant: only the Builder role writes to disk; every other role runs
 * read-only (plan mode / kimi read-only guard), so concurrent role sessions
 * in the same cwd never collide.
 */

import { randomUUID } from 'node:crypto';

import type { EffortSwitchEffect } from '@shared/effortSwitchEffect';
import type { EngineEventEnvelope, EngineId, PermissionMode, SessionStatus, SteerCancelResult, UnifiedMessage, UsageInfo } from '@shared/types';
import type {
  AuditorRole,
  PreparedRaceCreateRequest,
  RaceAdoptStrategy,
  RaceArtifacts,
  RaceAuditResult,
  RaceAuditRoleBinding,
  RaceBuilderRevertResult,
  RaceEvent,
  RaceFinalizeOptions,
  RaceGroup,
  RaceOutcome,
  RacePendingSteer,
  RacePendingSteerReturnReason,
  RaceReopenOptions,
  RaceRepairDecision,
  RaceRepairRound,
  RaceRole,
  RaceRoleConfig,
  RaceSendSteeringOptions,
  RaceSetPreJudgeModeOptions,
  RaceStage,
  RaceSteerableRole,
  RaceSteeringDelivery,
  RaceUpdateRoleOptions,
  RaceWorkStage,
  RacerRole,
} from '@shared/race';
import {
  AUDITOR_ROLES,
  DEFAULT_MAX_REPAIR_ROUNDS,
  RACE_RUNTIME_ROLES,
  RACER_ROLES,
  STEERABLE_ROLES,
  raceFlowSpec,
  raceHasPendingRevision,
  raceHoldsWriteLock,
  readOnlyMode,
  resolveRaceWorkflowMode,
  resolveRoleMode,
} from '@shared/race';
import {
  applyRaceTransition,
  createInitialRaceRuntimeState,
  isRaceResumingActive,
  raceCommandAllowed,
  type RaceRuntimeState,
  type RaceTransition,
  type RaceTransitionResult,
} from '@shared/raceReducer';
import { log } from '../log/logger';
import { RaceControlError } from './raceChainError';
import { RoleTurnRunner, type RoleTurnLiveState } from './RoleTurnRunner';
import {
  activeStageRolesOf,
  applyRaceCancelSteering,
  applyRaceDismissSteering,
  applyRaceOverrideAudit,
  applyRaceRetryRacer,
  applyRaceSendSteering,
  applyRaceStopRole,
  applyRaceUpdateRole,
  applyRaceUpdateRoleWithReceipt,
  handleRaceChainFailure,
  normalizeRaceCreateRoles,
  partitionResumeBusyRoles,
  roleSessionLostError,
  type RaceRoleSupportHost,
  type RaceUpdateRoleReceipt,
} from './raceRoleSupport';
import {
  continuePrompt,
  finalPlanProblems,
  roleSessionTitle,
} from './racePrompts';
import {
  buildRacerStagePrompt,
  executeRaceRacerTurn,
  runRacePlanningStage,
  runRaceRebuttalStage,
  type RacePlanningSupportHost,
} from './racePlanningSupport';
import {
  executeRaceRepairTurn,
  executeSteerableTurn,
  runRaceBuildingStage,
  runRaceRepairStage,
  type RaceBuildingSupportHost,
  type RunSteerableTurnParams,
} from './raceBuildingSupport';
import {
  eliminateRaceAuditor,
  retryRaceAuditor,
  runRaceAuditing,
  setRaceAuditorRoster,
  type RaceAuditSupportHost,
} from './raceAuditSupport';
import { RaceStatsTracker } from './raceStatsTracker';
import { L } from '../i18n';
import {
  ensureRacePreJudgeSession,
  runRaceFuse,
  runRaceJudging,
  runRacePreJudge,
  runRaceRevise,
  type RaceJudgingSupportHost,
} from './raceJudgingSupport';
import {
  applyRaceReopen,
  applyRaceSetPreJudgeMode,
  openRepairRoundForResume,
  reconcilePersistedGroupAuditsInPlace,
  type RaceReopenSupportHost,
  validateRaceCreatePreconditions,
} from './raceReopenSupport';

/** Session spawn spec handed to the host. */
export interface RaceSpawnSpec {
  role: RaceRole;
  engine: EngineId;
  cwd: string;
  modelId: string;
  effort?: string;
  permissionMode: PermissionMode;
  /** 计划模式独立开关（与 permissionMode 正交；只读角色 = plan:true+default）。 */
  planMode: boolean;
  /** dsh agent preset（由 resolveRoleMode 解析：选手/裁判/审计恒 'standard'，
   *  builder 由用户选）。非 dsh 引擎为 undefined。 */
  agentPreset?: string;
  title: string;
  /** 所属赛马 id —— 角色会话的侧栏隐藏标记（寄生于宿主对话）。 */
  raceId: string;
  /** 宿主对话会话 id（总控台直发无宿主 = undefined）。角色会话数据上仍是
   *  独立会话，但它是宿主对话的**家族成员**：宿主行靠家族时间戳冒泡被
   *  顶到「最近更新」前列（@shared/sessionFamily）。缺这一环，赛马跑得再
   *  热闹也顶不起宿主行 —— 用户按更新时间排序时找不到自己的对话。 */
  parentSessionId?: string;
}

/**
 * The seam between the orchestrator and the session/engine layer.
 * Implemented by a thin adapter over SessionManager (see main wiring).
 */
export interface RaceSessionHost {
  /** Create a role session; resolves to its app-level session id. */
  spawn(spec: RaceSpawnSpec): Promise<string>;
  /** Dispatch a prompt to a session (awaits engine readiness internally).
   *  attachments 为绝对路径附件（图片为主），仅规划回合首发携带。
   *  `echoMessageId` = 回显气泡的消息 id（调用方预生成）：修复回环据此把
   *  每轮修复钉在 builder 会话的具体区间上（回看逐轮切分），拿不到就退化为
   *  整条泳道。 */
  prompt(sessionId: string, text: string, effort?: string, attachments?: string[], echoMessageId?: string, commandId?: string): Promise<void>;
  /** 取消会话当前回合（剔除选手时就地叫停其运行中回合）。 */
  cancelTurn(sessionId: string): void;
  /** 可选异步取消等待口（供 interrupted+idle 后台残余恢复前等待底层取消落地）。 */
  cancelTurnWait?(sessionId: string): Promise<void>;
  /** Inject into a role's active turn. False means the adapter did not accept the steer. */
  steer?(sessionId: string, text: string, attachments?: string[], messageId?: string): Promise<boolean>;
  /** 可选运行期思考深度切换：在飞角色仅改 effort 时尝试调用引擎 setEffort（返回 hot / next-turn）。 */
  setEffort?(sessionId: string, effort: string | null): Promise<EffortSwitchEffect>;
  /** 可选查询会话已生效的思考深度（用于 setEffort clamp 回写对账，区分未知与空值）。 */
  sessionEffortOf?(sessionId: string): { known: boolean; effort?: string } | undefined;
  /** 撤回一条已受理但尚未被引擎消费的 steer。 */
  cancelSteer?(sessionId: string, messageId: string): Promise<SteerCancelResult>;
  /** 查询会话 steer 确认/撤回能力（confirmable / cancellable）。 */
  steerCapabilities?(sessionId: string): { confirmable: boolean; cancellable: boolean } | undefined;
  /** 查询消息库中是否已落入指定 id 的用户回显气泡。 */
  hasMessageEcho?(sessionId: string, messageId: string): boolean;
  /** 可选同步水合消息读口（确保赛马冻结快照含全部外置 patch/input/taskPrompt/selections 侧车正文）。 */
  getHydratedMessagesSync?(sessionId: string): UnifiedMessage[];
  /** 会话是否仍存活（未被删除/归档）。ensureRole 用它避免复用死 id：
   *  角色会话被外部删除后（桌面归档页/未来入口），缓存的 g.sessions[role]
   *  会指向一个不存在的会话，prompt 抛 unknown session → 阶段永久报错循环。 */
  isSessionAlive?(sessionId: string): boolean;
  /** 会话当前是否仍在引擎侧忙碌（含在飞回合与后台挂起等 drain）：用于兜底
   *  识别已与 RoleTurnRunner 解耦的在飞回合，防止 stopRole/cancel 漏停。 */
  isSessionBusy?(sessionId: string): boolean;
  isForegroundBusy?(sessionId: string): boolean;
  sessionStatusOf?(sessionId: string): SessionStatus | undefined;
  isWorkspaceMutationBusy?(sessionId: string): boolean;
  hasActiveBackgroundWork?(sessionId: string, bgDrainSessions?: readonly string[]): boolean;
  adapterEpochOf?(sessionId: string): number;
  commandIdForTurn?(sessionId: string, turnId: number, producerEpoch?: number): string | undefined;
  subscribeDomainEvents?(listener: (batch: readonly EngineEventEnvelope[]) => void): () => void;
  onBgDrainChanged?(sessionId: string, awaiting: boolean, emitEvent: boolean): void;
  /** Fold a session's assistant output into plain text (for hand-off). */
  transcript(sessionId: string): string;
  /** A textual digest of the builder's file changes (for the auditor). */
  changesDigest(sessionId: string): Promise<string>;
  /** Aggregated textual digest across multiple builder sessions (when builder was swapped mid-race). */
  changesDigestMany?(sessionIds: readonly string[]): Promise<string>;
  /** Revert changes across prior builder sessions when swapping builder with clean rollback (§4.2). */
  revertBuilderSessions?(hostSessionId: string | undefined, sessionIds: readonly string[], root: string): Promise<RaceBuilderRevertResult>;
  /** Subscribe to one turn completion on a session; returns unsubscribe.
   *  usage 为本次交卷所含全部内部回合的 token 用量累计（可缺省，cachedInputTokens
   *  为其中命中 provider 缓存的上行子集）；quotaExhausted 标记本次失败是否
   *  坐实为额度耗尽（引擎在 turn.ended 前完成核实）。costUsd 为本次交卷的
   *  估算费用合计（USD，官方名义价；未匹配费率的回合不计，undefined = 无数据）。 */
  onTurnEnded(sessionId: string, cb: (stopReason: string, usage?: UsageInfo, quotaExhausted?: boolean, costUsd?: number, costPartial?: boolean) => void, expectedCommandId?: string): () => void;
  /** 会话是否存在未完结的后台任务或待接续 drain（用于判定宿主忙态）。 */
  isHostBusyForRepair?(parentSessionId: string): boolean;
  /** 赛马退出写锁（done / interrupted）时通知宿主立刻尝试唤醒阻塞在 Outbox 中的队列。 */
  onWriteLockChanged?(parentSessionId: string): void;
  /** 可选读取分阶段 sidecar bundle（生产期 RaceManager 必实现；测试缺省安全回落 undefined）。 */
  readStagedBundle?(raceId: string): Promise<import('./RaceStagedContextStore').RaceStagedBundle | undefined>;
  /** 可选解析冻结附件绝对路径。 */
  resolveStagedAttachmentPath?(raceId: string, attFile: string): Promise<string | null>;
  /** 可选采集宿主未提交且非存疑改动线索（不混入 builderChangesDigest）。 */
  collectHostChangeClue?(parentSessionId: string): Promise<string>;
  /** Push a race-level event to the renderer. */
  emit(raceId: string, event: RaceEvent): void;
  /** Persist the current set of race groups. */
  persist(groups: RaceGroup[]): void;
}

/** Transient per-race artifacts — superseded: 产物现在直接落在
 *  RaceGroup.artifacts（持久化 + race.artifacts 事件推送裁判预览）。 */

const DEFAULT_MAX_REPAIR = DEFAULT_MAX_REPAIR_ROUNDS;

export interface RaceClock {
  now(): number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}

export interface RaceOrchestratorOptions {
  clock?: RaceClock;
  idGenerator?: () => string;
  emptyTextRetryDelayMs?: number;
  auditEmptyDiffRecheckMs?: number;
  retryBackoffBaseMs?: number;
  bgDrainMaxWaitMs?: number;
}

const RUNTIME_VIEW_KEYS: ReadonlySet<string> = new Set(['stageAt', 'roleAt', 'bgDrainSessions', 'stats', 'pendingSteers']);

/** 将纯 reducer 返回的持久化快照同步回内存 RaceGroup 引用（保留仅内存计时视图键）。 */
function syncPersistedRecord(target: RaceGroup, next: RaceGroup): void {
  const mut = target as unknown as Record<string, unknown>;
  const nxt = next as unknown as Record<string, unknown>;
  for (const key of Object.keys(mut)) {
    if (RUNTIME_VIEW_KEYS.has(key)) continue;
    if (!(key in nxt) || nxt[key] === undefined) delete mut[key];
  }
  for (const [key, value] of Object.entries(nxt)) {
    if (RUNTIME_VIEW_KEYS.has(key)) continue;
    if (value === undefined) delete mut[key];
    else mut[key] = value;
  }
}

export class RaceOrchestrator {
  private readonly groups = new Map<string, RaceGroup>();
  /** 赛马内存运行态（彻底脱离持久化 Record：chainActive / resuming / retrying / generation / bgDrain / clocks）。 */
  private readonly runtimes = new Map<string, RaceRuntimeState>();
  /** 赛马计时/用量记账叶子（契约 448：状态所有权唯一）：`g.stageAt` 与
   *  `g.stats` 的写权只在 tracker，本类不得再直接赋值。 */
  private readonly tracker: RaceStatsTracker;
  /** 角色回合生命周期统一持有者：收编在途等待、重试退避、后台挂起与计时窗关闭。 */
  readonly roleRunner: RoleTurnRunner;
  private readonly roleHost: RaceRoleSupportHost;
  private readonly reopenHost: RaceReopenSupportHost;
  private readonly judgingHost: RaceJudgingSupportHost;
  private readonly auditHost: RaceAuditSupportHost;
  private readonly planningHost: RacePlanningSupportHost;
  private readonly buildingHost: RaceBuildingSupportHost;
  /** 正在等待「打断并原地带着新指令续跑」的角色槽位（`${raceId}:${role}` → sessionId）。 */
  private readonly interruptTakeovers = new Map<string, string>();
  /** 进程内有效的审计规格投递内存账本（`${raceId}:${role}` → `{ sessionId, requirementHash, compactEpoch }`）：
   *  仅在当前进程且该会话未发生上下文压缩/丢失时有效，重启或 compact 后自动回全量重发需求与附件。 */
  private readonly liveAuditorSpecAcks = new Map<
    string,
    { sessionId: string; requirementHash: string; compactEpoch: number }
  >();
  /** 按会话单调递增的上下文压缩/丢失代次（防提示词装配与 `onFirstDispatched` 之间发生 compact 的迟到 ACK 竞态）。 */
  private readonly sessionCompactEpochs = new Map<string, number>();
  /** 在途建会话 single-flight 去重表（`${raceId}:${role}:${engine}:${modelId}:${preset}` → Promise<sessionId>），防并发双 spawn 泄漏孤儿会话。 */
  private readonly inflightSpawns = new Map<string, Promise<string>>();
  private readonly clock?: RaceClock;
  private readonly nextId: () => string;
  private readonly emptyTextRetryDelayMs: number;
  private readonly auditEmptyDiffRecheckMs: number;
  private readonly retryBackoffBaseMs: number;

  constructor(private readonly host: RaceSessionHost, persisted?: RaceGroup[], options: RaceOrchestratorOptions = {}) {
    const {
      clock,
      idGenerator = randomUUID,
      emptyTextRetryDelayMs = 1500,
      auditEmptyDiffRecheckMs = 5000,
      retryBackoffBaseMs = 1500,
    } = options;
    this.clock = clock;
    this.nextId = idGenerator;
    this.emptyTextRetryDelayMs = emptyTextRetryDelayMs;
    this.auditEmptyDiffRecheckMs = auditEmptyDiffRecheckMs;
    this.retryBackoffBaseMs = retryBackoffBaseMs;
    for (const g of persisted ?? []) {
      delete g.preparingRoles;
      delete g.revertingBuilder;
      reconcilePersistedGroupAuditsInPlace(g);
      this.groups.set(g.id, g);
      this.runtimes.set(g.id, createInitialRaceRuntimeState(g));
    }
    this.tracker = new RaceStatsTracker(
      {
        emit: (raceId, event) => this.host.emit(raceId, event),
        touch: (g) => this.touch(g),
      },
      { now: () => this.nowMs() },
    );
    this.roleRunner = new RoleTurnRunner(
      {
        prompt: (sid, text, effort, atts, echoId, cmdId) => this.host.prompt(sid, text, effort, atts, echoId, cmdId),
        cancelTurn: (sid) => this.host.cancelTurn(sid),
        ...(this.host.cancelTurnWait ? { cancelTurnWait: (sid) => this.host.cancelTurnWait!(sid) } : {}),
        transcript: (sid) => this.host.transcript(sid),
        onTurnEnded: (sid, cb, cmdId) => this.host.onTurnEnded(sid, cb, cmdId),
        isSessionBusy: (sid) => this.host.isSessionBusy?.(sid) ?? false,
        isForegroundBusy: (sid) => this.host.isForegroundBusy?.(sid) ?? this.host.isSessionBusy?.(sid) ?? false,
        hasActiveBackgroundWork: (sid, raceId) =>
          Boolean(this.host.hasActiveBackgroundWork?.(sid, raceId ? this.groups.get(raceId)?.bgDrainSessions : undefined)),
        adapterEpochOf: (sid) => this.host.adapterEpochOf?.(sid) ?? 0,
        commandIdForTurn: (sid, tid, ep) => this.host.commandIdForTurn?.(sid, tid, ep),
        subscribeDomainEvents: (listener) => this.host.subscribeDomainEvents?.(listener) ?? (() => undefined),
        onSessionCompacted: (sid) => this.invalidateLiveAuditorSpecsForSession(sid),
        onBgDrainChanged: (sid, awaiting, emitEvent) => this.host.onBgDrainChanged?.(sid, awaiting, emitEvent),
        openTurnWindow: (g) => this.openTurnWindow(g),
        openRoleTurnWindow: (g, sid) => this.openRoleTurnWindow(g, sid),
        recordUsage: (g, usage, costUsd, stage, costPartial) => this.recordUsage(g, usage, costUsd, stage, costPartial),
        currentGeneration: (raceId) => this.generationOf(raceId),
        isTerminal: (raceId) => this.groups.get(raceId)?.stage === 'done',
        resolveSessionId: (raceId, role) => this.groups.get(raceId)?.sessions[role],
        onRetireSession: (raceId, role, sessionId) => {
          this.clearLiveAuditorSpec(raceId, role, sessionId);
          const group = this.groups.get(raceId);
          if (group) {
            this.commitTransition(group, { type: 'role.sessionUnlinked', role, expectedSessionId: sessionId }, { persist: false });
          }
        },
      },
      {
        clock,
        idGenerator: this.nextId,
        retryBackoffBaseMs: this.retryBackoffBaseMs,
        bgDrainMaxWaitMs: options.bgDrainMaxWaitMs,
      },
    );
    this.roleHost = {
      groups: this.groups,
      host: this.host,
      roleRunner: this.roleRunner,
      nextId: () => this.nextId(),
      nowMs: () => this.nowMs(),
      touch: (g) => this.touch(g),
      planKeyOf: (r) => this.planKeyOf(r),
      rebutKeyOf: (r) => this.rebutKeyOf(r),
      clearInterrupted: (g, emitStage, persist) => this.clearInterrupted(g, emitStage, persist),
      commitTransition: (g, t, opts) => this.commitTransition(g, t, opts),
      runtimeOf: (id) => this.runtimeOf(id),
      isRoleSessionBusy: (sid, raceId) => this.isRoleSessionBusy(sid, raceId),
      isRoleSpawning: (raceId, role) => this.isRoleSpawning(raceId, role),
      setRolePreparing: (g, r, active) => this.setRolePreparing(g, r, active),
      ensureRole: (g, role) => this.ensureRole(g, role),
      racerStagePrompt: (g, r) => this.racerStagePrompt(g, r),
      runRacerTurn: (g, role, sessionId, key, prompt, attachments, expectedGen) =>
        this.runRacerTurn(g, role, sessionId, key, prompt, attachments, expectedGen),
      advanceIfChainDead: (g) => this.advanceIfChainDead(g),
      safe: (raceId, fn, lane) => this.safe(raceId, fn, lane),
      runFuse: (g) => this.runFuse(g),
      runPreJudge: (g) => this.runPreJudge(g),
      runRevise: (g, annotation) => this.runRevise(g, annotation),
      resume: (raceId, opts) => this.resume(raceId, opts),
      retryAuditor: (raceId, role) => this.retryAuditor(raceId, role),
      requestInterruptTakeover: (raceId, role, sessionId) => {
        this.interruptTakeovers.set(`${raceId}:${role}`, sessionId);
      },
      clearInterruptTakeover: (raceId, role) => {
        this.interruptTakeovers.delete(`${raceId}:${role}`);
      },
      hasQueuedAfterTurn: (raceId, role, sessionId, steerId) => {
        const list = this.runtimeOf(raceId).pendingSteers[role];
        if (!list?.length) return false;
        return list.some(
          (it) =>
            it.status === 'queued_after_turn' &&
            it.sessionId === sessionId &&
            (!steerId || it.id === steerId),
        );
      },
      settleStageTimer: (g) => this.settleStageTimer(g),
      beginTrackerStage: (g) => this.tracker.beginStage(g),
    };
    this.reopenHost = {
      groups: this.groups,
      host: this.host,
      roleRunner: this.roleRunner,
      runtimeOf: (id) => this.runtimeOf(id),
      isRoleSessionBusy: (sid) => this.isRoleSessionBusy(sid),
      clearInterrupted: (g, emitStage, persist) => this.clearInterrupted(g, emitStage, persist),
      commitTransition: (g, t, opts) => this.commitTransition(g, t, opts),
      adoptStrategy: (raceId, strategy, comment) => this.adoptStrategy(raceId, strategy, comment),
      resume: (raceId, opts) => this.resume(raceId, opts),
      safe: (raceId, fn) => this.safe(raceId, fn),
      runPreJudge: (g) => this.runPreJudge(g),
      runRepair: (g, trigger) => this.runRepair(g, trigger),
      runAuditing: (g) => this.runAuditing(g),
    };
    this.judgingHost = {
      host: this.host,
      generationOf: (id) => this.generationOf(id),
      stale: (g, gen) => this.stale(g, gen),
      setStage: (g, stage) => this.setStage(g, stage),
      setRolePreparing: (g, role, active) => this.setRolePreparing(g, role, active),
      isRoleSessionBusy: (sid) => this.isRoleSessionBusy(sid),
      ensureRole: (g, role) => this.ensureRole(g, role),
      spawnSingleFlight: (spawnKey, spec) => this.spawnRoleSingleFlight(spawnKey, spec),
      adoptStrategy: (raceId, strategy, comment) => this.adoptStrategy(raceId, strategy, comment),
      finalize: (raceId) => this.finalize(raceId),
      racersOf: (g) => this.racersOf(g),
      racerLetter: (r) => this.racerLetter(r),
      planKeyOf: (r) => this.planKeyOf(r),
      rebutKeyOf: (r) => this.rebutKeyOf(r),
      needsGuard: (role, cfg) => this.needsGuard(role, cfg),
      commitTransition: (g, t, opts) => this.commitTransition(g, t, opts),
      runTurnWithRetry: (g, role, sessionId, text, cfg, retryText) =>
        this.runTurnWithRetry(g, role, sessionId, text, cfg, retryText),
    };
    this.auditHost = {
      groups: this.groups,
      host: this.host,
      roleRunner: this.roleRunner,
      auditEmptyDiffRecheckMs: this.auditEmptyDiffRecheckMs,
      runtimeOf: (id) => this.runtimeOf(id),
      generationOf: (id) => this.generationOf(id),
      stageAborted: (g, gen, stage) => this.stageAborted(g, gen, stage),
      setStage: (g, stage) => this.setStage(g, stage),
      beginRolePreparing: (g, role, gen) => this.beginRolePreparing(g, role, gen),
      ensureRole: (g, role) => this.ensureRole(g, role),
      needsGuard: (role, cfg) => this.needsGuard(role, cfg),
      commitTransition: (g, t, opts) => this.commitTransition(g, t, opts),
      runSteerableTurn: (params) => this.runSteerableTurn(params),
      runRepair: (g, trigger) => this.runRepair(g, trigger),
      finish: (g, outcome, meta) => this.finish(g, outcome, meta),
      safe: (raceId, fn) => this.safe(raceId, fn),
      sleepMs: (ms) => this.sleepMs(ms),
      nowMs: () => this.nowMs(),
      clearInterruptTakeover: (raceId, role) => {
        this.interruptTakeovers.delete(`${raceId}:${role}`);
      },
      getSessionCompactEpoch: (sessionId) => this.sessionCompactEpochs.get(sessionId) ?? 0,
      isLiveAuditorSpecValid: (raceId, role, sessionId, requirementHash) => {
        const ack = this.liveAuditorSpecAcks.get(`${raceId}:${role}`);
        const curEpoch = this.sessionCompactEpochs.get(sessionId) ?? 0;
        return Boolean(
          ack &&
            ack.sessionId === sessionId &&
            ack.requirementHash === requirementHash &&
            ack.compactEpoch === curEpoch,
        );
      },
      markLiveAuditorSpecDelivered: (raceId, role, sessionId, requirementHash, compactEpoch) => {
        this.liveAuditorSpecAcks.set(`${raceId}:${role}`, { sessionId, requirementHash, compactEpoch });
      },
      settleStageTimer: (g) => this.settleStageTimer(g),
      setChainActive: (g, active) => {
        this.commitTransition(g, { type: 'runtime.setChainActive', active }, { persist: false, emit: false });
      },
    };
    this.planningHost = {
      groups: this.groups,
      host: this.host,
      roleRunner: this.roleRunner,
      emptyTextRetryDelayMs: this.emptyTextRetryDelayMs,
      generationOf: (id) => this.generationOf(id),
      runtimeOf: (id) => this.runtimeOf(id),
      stale: (g, gen) => this.stale(g, gen),
      setStage: (g, stage) => this.setStage(g, stage),
      ensureRole: (g, role) => this.ensureRole(g, role),
      racersOf: (g) => this.racersOf(g),
      planKeyOf: (r) => this.planKeyOf(r),
      rebutKeyOf: (r) => this.rebutKeyOf(r),
      racerLetter: (r) => this.racerLetter(r),
      racerLabel: (r) => this.racerLabel(r),
      stageComplete: (g, kind) => this.stageComplete(g, kind),
      needsGuard: (role, cfg) => this.needsGuard(role, cfg),
      commitTransition: (g, t, opts) => this.commitTransition(g, t, opts),
      runTurnWithRetry: (g, role, sid, text, cfg, retryText, atts, echoId, onDispatched) =>
        this.runTurnWithRetry(g, role, sid, text, cfg, retryText, atts, echoId, onDispatched),
      runRebuttal: (g) => this.runRebuttal(g),
      runJudging: (g) => this.runJudging(g),
      sleepMs: (ms) => this.sleepMs(ms),
    };
    this.buildingHost = {
      host: this.host,
      nextId: () => this.nextId(),
      nowMs: () => this.nowMs(),
      generationOf: (id) => this.generationOf(id),
      runtimeOf: (id) => this.runtimeOf(id),
      stale: (g, gen) => this.stale(g, gen),
      stageAborted: (g, gen, stage) => this.stageAborted(g, gen, stage),
      repairAborted: (g, gen) => this.repairAborted(g, gen),
      setStage: (g, stage) => this.setStage(g, stage),
      settleStageTimer: (g) => this.settleStageTimer(g),
      beginTrackerStage: (g) => this.tracker.beginStage(g),
      beginRolePreparing: (g, role, gen) => this.beginRolePreparing(g, role, gen),
      ensureRole: (g, role) => this.ensureRole(g, role),
      needsGuard: (role, cfg) => this.needsGuard(role, cfg),
      consumeInterruptTakeover: (raceId, role, sid) => this.consumeInterruptTakeover(raceId, role, sid),
      dequeueAfterTurnSteers: (g, role, sid) => this.dequeueAfterTurnSteers(g, role, sid),
      commitTransition: (g, t, opts) => this.commitTransition(g, t, opts),
      runTurnWithRetry: (g, role, sid, text, cfg, retryText, atts, echoId, onDispatched) =>
        this.runTurnWithRetry(g, role, sid, text, cfg, retryText, atts, echoId, onDispatched),
      runAuditing: (g) => this.runAuditing(g),
      stopForHuman: (g) => this.stopForHuman(g),
      finish: (g, outcome, meta) => this.finish(g, outcome, meta),
      checkRepairEntryConflict: (g) => this.checkRepairEntryConflict(g),
    };
    // 持久化的 stageAt 属于上一进程的计时窗，重启后本进程没有在飞回合 → 一律清空
    // （口径：只算 AI 跑的时间，停机与人工处理时段都不计）。理由详见 tracker.resetAll。
    this.tracker.resetAll(this.groups.values());
  }

  private runtimeOf(raceId: string): RaceRuntimeState {
    let rt = this.runtimes.get(raceId);
    if (!rt) {
      rt = createInitialRaceRuntimeState(this.groups.get(raceId));
      this.runtimes.set(raceId, rt);
    }
    return rt;
  }

  private generationOf(raceId: string): number {
    return this.runtimes.get(raceId)?.generation ?? 0;
  }

  private commitTransition(
    g: RaceGroup,
    transition: RaceTransition,
    opts: { generation?: number; persist?: boolean; emit?: boolean; forceTouch?: boolean } = {},
  ): RaceTransitionResult {
    const rt = this.runtimeOf(g.id);
    const res = applyRaceTransition(g, rt, transition, {
      now: this.nowMs(),
      ...(opts.generation !== undefined ? { generation: opts.generation } : {}),
    });
    this.runtimes.set(g.id, res.runtime);
    if (res.runtimeChanged) {
      const nextSteers: Partial<Record<RaceSteerableRole, RacePendingSteer[]>> = {};
      let hasSteers = false;
      for (const sr of STEERABLE_ROLES) {
        const list = res.runtime.pendingSteers[sr];
        if (list?.length) {
          nextSteers[sr] = list.map((i) => ({ ...i }));
          hasSteers = true;
        }
      }
      if (hasSteers) g.pendingSteers = nextSteers;
      else delete g.pendingSteers;
    }
    if (res.changed) {
      const wasLocked = raceHoldsWriteLock(g);
      syncPersistedRecord(g, res.record);
      if (opts.persist !== false) this.host.persist(this.list());
      if (wasLocked && !raceHoldsWriteLock(g) && g.parentSessionId) {
        this.host.onWriteLockChanged?.(g.parentSessionId);
      }
    } else if (opts.forceTouch) {
      this.host.persist(this.list());
    }
    if (opts.emit !== false) {
      for (const ev of res.events) this.host.emit(g.id, ev);
    }
    return res;
  }

  recordDeliveryReceipt(raceId: string, receiptKey: string): boolean {
    const g = this.groups.get(raceId);
    if (!g) return false;
    return this.commitTransition(g, { type: 'receipt.recorded', receiptKey }).changed;
  }

  syncBgDrain(sessionId: string, awaiting: boolean, emitEvent = true): void {
    for (const g of this.list()) {
      if (!Object.values(g.sessions).includes(sessionId)) continue;
      const res = this.commitTransition(
        g,
        { type: 'runtime.setBgDrain', sessionId, awaiting },
        { persist: false, emit: false },
      );
      if (res.runtime.bgDrainSessions.length) {
        g.bgDrainSessions = [...res.runtime.bgDrainSessions];
      } else {
        delete g.bgDrainSessions;
      }
      if (emitEvent && g.stage !== 'done' && !g.interrupted) {
        this.host.emit(g.id, { type: 'race.bgDrain', sessionId, awaiting });
      }
      return;
    }
  }

  getRoleLiveState(raceId: string, role: RaceRole): RoleTurnLiveState | undefined {
    return this.roleRunner.getRoleLiveState(raceId, role);
  }

  private nowMs(): number {
    return this.clock?.now() ?? Date.now();
  }

  private sleepMs(ms: number): Promise<void> {
    const { setTimeout: set = setTimeout } = this.clock ?? {};
    return new Promise((r) => set(r, ms));
  }

  list(): RaceGroup[] {
    return [...this.groups.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(raceId: string): RaceGroup | undefined {
    return this.groups.get(raceId);
  }

  /** Start a new race: create the record and kick off its mode's entry stage. */
  create(req: PreparedRaceCreateRequest): RaceGroup {
    validateRaceCreatePreconditions(this.groups, req);
    const mode = resolveRaceWorkflowMode(req.mode);
    const spec = raceFlowSpec(mode);
    const now = this.nowMs();
    const trimmedSource = req.sourcePlan?.trim() || undefined;
    const buildPlan = mode === 'build_audit' ? trimmedSource : undefined;
    const finalPlanVersion = mode === 'audit_repair' || (mode === 'build_audit' && !buildPlan) ? 0 : 1;
    const raceId = req.id ?? this.nextId();
    if (this.groups.has(raceId)) {
      throw new Error('race_id_conflict');
    }
    const upstreamRace =
      mode === 'build_audit' && req.continuation?.fromRaceId ? this.groups.get(req.continuation.fromRaceId) : undefined;
    const judgeProducedPlan = Boolean(
      buildPlan && upstreamRace?.finalPlan?.trim() && buildPlan === upstreamRace.finalPlan.trim(),
    );
    const g: RaceGroup = {
      id: raceId,
      mode,
      prompt: req.prompt,
      ...(spec.participatesInPlanning && trimmedSource ? { planSubject: trimmedSource } : {}),
      ...(mode === 'build_audit' && req.continuation ? { continuation: req.continuation } : {}),
      ...(judgeProducedPlan ? { judgeProducedPlan: true } : {}),
      ...(mode === 'build_audit' && req.continuationRequestId ? { continuationRequestId: req.continuationRequestId } : {}),
      attachments: req.attachments?.length ? req.attachments : undefined,
      cwd: req.cwd,
      roles: normalizeRaceCreateRoles(req.roles),
      ...(req.auditRoleBindings ? { auditRoleBindings: req.auditRoleBindings } : {}),
      stage: spec.entryStage,
      sessions: {},
      ...(buildPlan ? { finalPlan: buildPlan } : {}),
      finalPlanVersion,
      annotations: [],
      repairRound: 0,
      maxRepairRounds: req.maxRepairRounds ?? DEFAULT_MAX_REPAIR,
      parentSessionId: req.parentSessionId,
      contextSeed: req.contextSeed,
      contextSnapshotId: req.contextSnapshotId,
      ...(req.inputRoute ? { inputRoute: req.inputRoute } : {}),
      ...(req.promptDerived ? { promptDerived: true } : {}),
      ...(req.stagedBundleRef ? { stagedBundleRef: req.stagedBundleRef } : {}),
      ...(req.stagedContextHash ? { stagedContextHash: req.stagedContextHash } : {}),
      ...(req.stagedTurnCount !== undefined ? { stagedTurnCount: req.stagedTurnCount } : {}),
      ...(req.hasLaunchSupplement ? { hasLaunchSupplement: true } : {}),
      ...(req.launchSupplementHash ? { launchSupplementHash: req.launchSupplementHash } : {}),
      ...(req.attachmentManifest?.length ? { attachmentManifest: req.attachmentManifest } : {}),
      preJudgeMode: spec.participatesInPlanning ? (req.preJudgeMode ?? 'off') : 'off',
      designateStrategy: spec.participatesInPlanning ? req.designateStrategy : undefined,
      designateComment: spec.participatesInPlanning ? req.designateComment : undefined,
      revision: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.groups.set(g.id, g);
    this.runtimes.set(g.id, createInitialRaceRuntimeState(g));
    this.touch(g);
    log.info('race', 'race created', {
      raceId: g.id,
      mode,
      entryStage: spec.entryStage,
      cwd: g.cwd,
      promptChars: g.prompt.length,
      hasPlanSubject: Boolean(g.planSubject),
      attachments: g.attachments?.length ?? 0,
      roles: Object.fromEntries(Object.entries(g.roles).map(([r, c]) => [r, `${c.engine}${c.modelId ? ':' + c.modelId : ''}`])),
      efforts: Object.fromEntries(Object.entries(g.roles).map(([r, c]) => [r, c.effort || 'engine-current'])),
      maxRepairRounds: g.maxRepairRounds,
      parentSessionId: g.parentSessionId,
    });
    this.setStage(g, spec.entryStage);
    if (spec.entryStage === 'building') {
      void this.safe(g.id, () => this.runBuilding(g));
    } else if (spec.entryStage === 'auditing') {
      void this.safe(g.id, () => this.runAuditing(g));
    } else {
      void this.safe(g.id, () => this.runPlanning(g));
    }
    return g;
  }

  /** 用户选定采纳策略（4 选 1 + 可选评语）→ 裁判据此产出最终方案 v1。 */
  adoptStrategy(raceId: string, strategy: RaceAdoptStrategy, comment?: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'adopt' }).ok) return;
    const hadBanner = Boolean(g.interrupted || g.error);
    const preJudgeId = g.sessions.preJudge;
    if (!g.preJudgeRecommendation && preJudgeId && this.isRoleSessionBusy(preJudgeId)) {
      this.roleRunner.abortRoleTurn(raceId, 'preJudge', 'retire-session');
    } else if (preJudgeId || g.preparingRoles?.includes('preJudge')) {
      this.roleRunner.abortRoleTurn(raceId, 'preJudge', 'supersede', { cancelIfIdle: false });
    }
    if (!this.commitTransition(g, { type: 'adopt.set', strategy, comment }).changed) return;
    void this.safe(raceId, () => this.runFuse(g));
    if (hadBanner && g.stage === 'judging') this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
  }

  /** 裁判按已定策略出方案（adoptStrategy 与重启恢复共用）。 */
  private runFuse(g: RaceGroup): Promise<void> {
    return runRaceFuse(this.judgingHost, g);
  }

  /** 让裁判按既定采纳策略重新出方案（换裁判引擎后手动重跑）：叫停
   *  进行中的裁判回合，弃用旧会话后重跑 fuse；新方案以 v+1 覆盖
   *  展示。仅裁判环节且已选策略时可用。 */
  rerunJudge(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'rerunJudge' }).ok) return;
    const judgeId = g.sessions.judge;
    if (judgeId) {
      // 白纸重来：先停在飞/退避与计时窗，再弃用旧裁判会话。
      this.roleRunner.abortRoleTurn(raceId, 'judge', 'retire-session');
    }
    const hadBanner = Boolean(g.interrupted || g.error);
    this.commitTransition(g, { type: 'finalPlan.invalidateForRerun' }, { forceTouch: true });
    void this.safe(g.id, () => this.runFuse(g));
    if (hadBanner && g.stage === 'judging') this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
  }

  /** Judge revision loop: apply a user annotation and re-fuse. */
  reviseJudge(raceId: string, annotation: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'revise' }).ok) return;
    const hadBanner = Boolean(g.interrupted || g.error);
    const judgeId = g.sessions.judge;
    if (judgeId && this.isRoleSessionBusy(judgeId)) {
      this.roleRunner.abortRoleTurn(raceId, 'judge', 'retire-session');
    } else if (judgeId || g.preparingRoles?.includes('judge')) {
      this.roleRunner.abortRoleTurn(raceId, 'judge', 'supersede', { cancelIfIdle: false });
    }
    if (!this.commitTransition(g, { type: 'annotation.push', annotation }).changed) return;
    void this.safe(raceId, () => this.runRevise(g, annotation));
    if (hadBanner && g.stage === 'judging') this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
  }

  /** 按批注修订方案（reviseJudge 与重启恢复共用）。 */
  private runRevise(g: RaceGroup, annotation: string): Promise<void> {
    return runRaceRevise(this.judgingHost, g, annotation);
  }

  /** ④a 反悔：撤回采纳决策（仅裁判尚未出方案时）—— 叫停裁判进行中
   *  的回合，回到「选择采纳策略」关口重选；已出方案后不提供
   *  （那时用批注修订道义更顺）。 */
  revokeAdopt(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'revokeAdopt' }).ok) return;
    const judgeId = g.sessions.judge;
    if (judgeId) {
      // 在飞裁判会话改用 retire-session 解绑，避免立即重选策略时复用尚未取消完的旧会话撞 AUTOMATED_PROMPT_BLOCKED。
      const busy = this.isRoleSessionBusy(judgeId);
      this.roleRunner.abortRoleTurn(raceId, 'judge', busy ? 'retire-session' : 'supersede', busy ? undefined : { cancelIfIdle: false });
    }
    this.commitTransition(g, { type: 'adopt.revoke' });
  }

  /** User approved the final plan → hand off to the Builder, or finish read-only for `plan_only`. */
  finalize(raceId: string, _opts: RaceFinalizeOptions = {}): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'finalize' }).ok) return;
    // 入口再拦一次：防旧数据/被篡改的 race 携带占位方案直接进实施或定稿。
    const problems = finalPlanProblems(g.finalPlan);
    if (problems.length) {
      this.commitTransition(g, {
        type: 'error.set',
        role: 'judge',
        message: L(
          `最终方案不可审计，无法定稿：${problems.join('；')}。请重跑裁判或先补充方案内容。`,
          `Final plan is not auditable, cannot finalize: ${problems.join('; ')}. Rerun the judge or complete the plan first.`,
        ),
      });
      return;
    }
    const spec = raceFlowSpec(g.mode);
    if (spec.finalizeAs === 'done_plan') {
      if (g.sessions.judge || g.preparingRoles?.includes('judge')) {
        this.roleRunner.abortRoleTurn(raceId, 'judge', 'supersede', { cancelIfIdle: false });
      }
      this.commitTransition(g, { type: 'runtime.bumpGeneration' }, { persist: false, emit: false });
      this.finish(g, 'delivered');
      return;
    }
    if (g.sessions.judge || g.preparingRoles?.includes('judge')) {
      this.roleRunner.abortRoleTurn(raceId, 'judge', 'supersede', { cancelIfIdle: false });
    }
    this.commitTransition(g, { type: 'runtime.bumpGeneration' }, { persist: false, emit: false });
    // 同步先切阶段：堵住双击/重复 IPC 导致的 Builder 双发 prompt。
    this.setStage(g, 'building');
    void this.safe(raceId, () => this.runBuilding(g));
  }

  /** §4.1b：从「修复预算耗尽未交付 (undelivered)」显式追加轮数重进 repairing。 */
  reopen(raceId: string, opts?: RaceReopenOptions): void {
    applyRaceReopen(this.reopenHost, raceId, opts);
  }

  /** §4.3C：赛中切换 AI 初审模式。 */
  setPreJudgeMode(raceId: string, opts: RaceSetPreJudgeModeOptions): void {
    applyRaceSetPreJudgeMode(this.reopenHost, raceId, opts);
  }

  /** 重试前调整角色配置（选手 A/B/C、初审、裁判、执行者、审计）；引擎/模型变更时
   *  弃用旧会话（保留为普通会话），重跑阶段时以新配置重建。 */
  updateRole(raceId: string, role: RaceRole, cfg: RaceRoleConfig, opts: RaceUpdateRoleOptions = {}): void {
    applyRaceUpdateRole(this.roleHost, raceId, role, cfg, opts);
  }

  /** 与 updateRole 同源，额外返回在飞角色仅改思考深度时的会话 setEffort 热切回执 Promise。 */
  updateRoleWithReceipt(
    raceId: string,
    role: RaceRole,
    cfg: RaceRoleConfig,
    opts: RaceUpdateRoleOptions = {},
  ): RaceUpdateRoleReceipt {
    return applyRaceUpdateRoleWithReceipt(this.roleHost, raceId, role, cfg, opts);
  }

  /** 单选手重试：只补跑该选手当前阶段回合（另一侧产物/进行中回合不受
   *  影响）；若补齐后双产物齐且阶段链已死，由此处代为推进下一阶段。 */
  retryRacer(raceId: string, role: RaceRole): void {
    applyRaceRetryRacer(this.roleHost, raceId, role);
  }

  /** 审计前编组原子替换（仅 planning/rebuttal/judging/building 开放）。 */
  setAuditorRoster(
    raceId: string,
    auditors: Array<{ role: AuditorRole; config: RaceRoleConfig; binding: RaceAuditRoleBinding }>,
  ): void {
    setRaceAuditorRoster(this.auditHost, raceId, auditors);
    for (const ar of AUDITOR_ROLES) {
      const g = this.groups.get(raceId);
      if (!g || !g.sessions[ar]) this.clearLiveAuditorSpec(raceId, ar);
    }
  }

  /** 单槽位审计重试：仅中断目标槽位并推进其独立重试令牌，绝不打断并发兄弟槽位。 */
  retryAuditor(raceId: string, role: AuditorRole): void {
    retryRaceAuditor(this.auditHost, raceId, role);
  }

  /** 方案 A：永久移除当轮无有效裁决的故障审计槽位，并立即尝试屏障收口防死锁。 */
  eliminateAuditor(raceId: string, role: AuditorRole): void {
    eliminateRaceAuditor(this.auditHost, raceId, role);
    this.clearLiveAuditorSpec(raceId, role);
  }

  private invalidateLiveAuditorSpecsForSession(sessionId: string): void {
    if (!sessionId) return;
    this.sessionCompactEpochs.set(sessionId, (this.sessionCompactEpochs.get(sessionId) ?? 0) + 1);
    for (const [k, v] of this.liveAuditorSpecAcks) {
      if (v.sessionId === sessionId) this.liveAuditorSpecAcks.delete(k);
    }
  }

  private clearLiveAuditorSpec(raceId: string, role?: RaceRole, expectedSessionId?: string): void {
    if (role !== undefined) {
      const key = `${raceId}:${role}`;
      const cur = this.liveAuditorSpecAcks.get(key);
      if (cur && (!expectedSessionId || cur.sessionId === expectedSessionId)) {
        this.liveAuditorSpecAcks.delete(key);
      }
      return;
    }
    const prefix = `${raceId}:`;
    for (const key of [...this.liveAuditorSpecAcks.keys()]) {
      if (key.startsWith(prefix)) this.liveAuditorSpecAcks.delete(key);
    }
  }

  /** 摘掉打断标记与残留错误（重试/续跑/重跑裁判 = 恢复运行），免得链被此路径拉活后
   *  双端仍保留旧横幅；`emitStage` 用于不经 `setStage()` 的路径同步清掉渲染层 `errors`。 */
  private clearInterrupted(g: RaceGroup, emitStage = false, persist = true): boolean {
    const res = this.commitTransition(g, { type: 'resume.clearInterrupted', clearError: true }, { persist });
    if (!res.changed) return false;
    if (emitStage) this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
    return true;
  }

  /** 阶段链已死且当前阶段产物已齐 → 代为推进下一阶段（链活着则由它推进）。 */
  private advanceIfChainDead(g: RaceGroup): void {
    if (this.runtimeOf(g.id).chainActive) return;
    if (g.stage === 'planning' && this.stageComplete(g, 'plan')) {
      void this.safe(g.id, () => this.runRebuttal(g));
    } else if (g.stage === 'rebuttal' && this.stageComplete(g, 'rebuttal')) {
      void this.safe(g.id, () => this.runJudging(g));
    }
  }

  /** 对双方方案不满意 → 清空产物回炉重赛（仅裁判选策略前允许；
   *  出方案/执行之后不提供回退）。重赛 = 重新参赛：弃用各选手旧
   *  会话（保留可回看，不删数据），以原配置重建全新会话白纸重来，
   *  不带上一轮记忆（避免旧思路锚定，与调整引擎后的重跑行为对齐）。 */
  restartPlanning(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g) return;
    if (!raceCommandAllowed(g, { type: 'restartPlanning' }).ok) return;
    for (const r of this.racersOf(g)) {
      if (!g.sessions[r]) continue;
      // 严格按 retire-session 顺序清理：叫停在飞/清等待 → 关计时窗 → 解绑旧会话引用。
      this.roleRunner.abortRoleTurn(g.id, r, 'retire-session');
    }
    if (g.sessions.preJudge) {
      this.roleRunner.abortRoleTurn(g.id, 'preJudge', 'retire-session');
    }
    this.settleStageTimer(g);
    this.tracker.beginStage(g);
    if (!this.commitTransition(g, { type: 'planning.restart' }).changed) return;
    void this.safe(g.id, () => this.runPlanning(g));
  }

  /** 角色会话是否仍在飞（统一委托 RoleTurnRunner 持有判断）。 */
  private isRoleSessionBusy(sessionId: string | undefined, raceId?: string): boolean {
    return this.roleRunner.isSessionBusy(sessionId, raceId);
  }

  /** 指定角色当前是否存在在途 spawn（用于仅调 effort 时避免误拉起并行 retryRacer 双发 prompt）。 */
  private isRoleSpawning(raceId: string, role: RaceRole): boolean {
    const prefix = `${raceId}:${role}:`;
    for (const key of this.inflightSpawns.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  /** 单角色停止：只中止该角色当前回合，**不终止整场赛马**（与 {@link cancel} 严格区分）。 */
  stopRole(raceId: string, role: RaceRole): boolean {
    return applyRaceStopRole(this.roleHost, raceId, role);
  }

  /** Abort a race (best-effort): mark done; role sessions are left intact. */
  cancel(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g) return;
    this.interruptTakeovers.delete(`${raceId}:builder`);
    for (const ar of AUDITOR_ROLES) {
      this.interruptTakeovers.delete(`${raceId}:${ar}`);
    }
    this.commitTransition(g, { type: 'runtime.bumpGeneration' }, { persist: false, emit: false });
    this.roleRunner.abortRaceTurns(raceId, 'supersede', { cancelIfIdle: false });
    this.finish(g, 'aborted');
  }

  /** 某会话被删除时的编排器侧级联（由 RaceManager.onSessionDeleted 接线调用）。 */
  dropSession(sessionId: string): void {
    if (!sessionId) return;
    this.roleRunner.abortSessionTurns(sessionId);
    for (const [k, v] of this.liveAuditorSpecAcks) {
      if (v.sessionId === sessionId) this.liveAuditorSpecAcks.delete(k);
    }
    this.sessionCompactEpochs.delete(sessionId);
    let dropped = 0;
    for (const g of this.groups.values()) {
      for (const role of RACE_RUNTIME_ROLES) {
        if (g.sessions[role] !== sessionId) continue;
        this.roleRunner.abortRoleTurn(g.id, role, 'retire-session', { cancelHost: false, sessionId });
        if (g.sessions[role] !== sessionId) dropped++;
      }
    }
    if (dropped) {
      log.warn('race', 'deleted session unlinked from race role slots', { sessionId, dropped });
    }
  }

  overrideAudit(raceId: string): void {
    applyRaceOverrideAudit(this.roleHost, raceId);
  }

  private stale(g: RaceGroup, myGen: number): boolean {
    return g.stage === 'done' || this.generationOf(g.id) !== myGen;
  }

  private stageAborted(g: RaceGroup, myGen: number, expectedStage?: RaceStage): boolean {
    return this.stale(g, myGen) || Boolean(g.interrupted) || (expectedStage !== undefined && g.stage !== expectedStage);
  }

  private repairAborted(g: RaceGroup, myGen: number): boolean {
    return this.stageAborted(g, myGen, 'repairing');
  }

  /**
   * 重启后继续被打断的赛马：重跑当前阶段（复用已有角色会话，
   * ensureRuntime 会自动复活引擎进程）。judging 纯等待态无需重跑，
   * 仅重发事件让 UI 对齐。由用户手动触发，不自动（防重启风暴）。
   */
  resume(raceId: string, opts?: { forceTakeover?: boolean }): void {
    const g = this.groups.get(raceId);
    const forceTakeover = Boolean(opts?.forceTakeover);
    if (!g || !raceCommandAllowed(g, { type: 'resume', forceTakeover }).ok) return;
    if (resolveRaceWorkflowMode(g.mode) === 'audit_repair' && g.stage === 'repairing' && !forceTakeover) {
      if (g.parentSessionId && this.host.isHostBusyForRepair?.(g.parentSessionId)) {
        const msg = L(
          '宿主对话正在运行或待审批，暂缓进入审修写盘；请待宿主空闲后再点「继续」',
          'Host conversation is busy or awaiting approval; paused before writing repairs. Resume once the host is idle.',
        );
        this.commitTransition(g, { type: 'halt.markInterrupted', message: msg });
        return;
      }
    }
    const hadBanner = Boolean(g.interrupted || g.error);
    // 选手阶段链还活着（回合在跑）时重入会对同一会话双发 prompt ——
    // 此时无需恢复，只消横幅（防误点/重启横幅残留的重复触发）。
    // 错误横幅一并消：链活着说明阶段并未失败，残留 error 只会诱导再点一次。
    if ((g.stage === 'planning' || g.stage === 'rebuttal') && this.runtimeOf(g.id).chainActive) {
      this.commitTransition(g, { type: 'resume.clearInterrupted', clearError: hadBanner });
      return;
    }
    // 恢复链在途守卫（普通 resume 防止双端重复点击并发起跑；换角色显式 forceTakeover
    // 已按新 generation 接管，不受历史 resume 链锁死限制）。
    const rt = this.runtimeOf(raceId);
    const activeRoles = activeStageRolesOf(g);
    const hasManagedTurn = activeRoles.some((role) => this.roleRunner.isRoleTurnSettling(g.id, role, g.sessions[role]));
    if (
      !forceTakeover &&
      (isRaceResumingActive(rt) || rt.revertingBuilder || g.revertingBuilder || g.preparingRoles?.length || hasManagedTurn)
    ) {
      this.commitTransition(g, { type: 'resume.clearInterrupted', clearError: false });
      return;
    }
    // 链已脱离但当前阶段活跃角色会话仍在引擎侧真实运行（UI 上必定 canStop=true）：
    // 绝不清实时计时窗再撞 AUTOMATED_PROMPT_BLOCKED，而是保留 interrupted 并提示先停止该角色；
    // 若 UI 已因 interrupted + idle 将后台残余收敛为 stopped（无停止钮），则先在 resume 链异步取消并等待后台清理后再续跑。
    const { blockRoles, deferBgCancelRoles } = partitionResumeBusyRoles(this.roleHost, g, activeRoles, forceTakeover);
    if (blockRoles.length > 0) {
      const msg = L(
        '当前阶段仍有角色回合在运行或等待后台任务收尾，请先停止该角色回合后再继续',
        'A role turn in the current stage is still active or awaiting background tasks — stop it first before resuming',
      );
      this.commitTransition(g, { type: 'halt.markInterrupted', message: msg });
      return;
    }
    const clearedBanner = this.commitTransition(
      g,
      { type: 'resume.begin', ...(forceTakeover ? { forceTakeover: true } : {}) },
      { persist: false, emit: false },
    ).changed;
    const resumeGen = this.generationOf(g.id);
    // 计时表是内存态：重启后没有在飞回合，停机时段天然不计（口径 = 只算 AI
    // 在跑）。恢复动作本身也不计时 —— 真正起表的是随后开窗的角色回合；清表针
    // 的细节（在飞窗归窗口自己所有）见 tracker.clearStageClock。
    this.tracker.clearStageClock(g);
    this.host.persist(this.list());
    const startStage = g.stage;
    void this.safe(raceId, async () => {
      if (deferBgCancelRoles.length > 0) {
        for (const role of deferBgCancelRoles) {
          const res = this.roleRunner.abortRoleTurn(g.id, role, 'supersede', {
            cancelIfIdle: false,
            captureCancelPromise: true,
          });
          if (res.cancelPromise) await res.cancelPromise;
        }
        if (this.stageAborted(g, resumeGen, startStage)) return;
        if (deferBgCancelRoles.some((role) => this.isRoleSessionBusy(g.sessions[role], g.id))) {
          const msg = L(
            '当前阶段仍有角色回合在运行或等待后台任务收尾，请先停止该角色回合后再继续',
            'A role turn in the current stage is still active or awaiting background tasks — stop it first before resuming',
          );
          this.commitTransition(g, { type: 'halt.markInterrupted', message: msg }, { generation: resumeGen });
          return;
        }
      }
      switch (g.stage) {
        case 'planning':
          return this.runPlanning(g);
        case 'rebuttal':
          return this.runRebuttal(g);
        case 'judging': {
          // designate 模式恢复：预置策略尚未采纳 → 重新自动采纳。
          if (g.preJudgeMode === 'designate' && g.designateStrategy && !g.adopt) {
            log.info('race', 'resume: designate mode re-adopting preset strategy', {
              raceId: g.id, strategy: g.designateStrategy,
            });
            // 必须 emit：渲染层据此乐观设置 adopt 切出 4 选 1 界面（adoptStrategy 本身不广播）。
            this.host.emit(g.id, { type: 'race.preJudgeAutoAdopted', strategy: g.designateStrategy });
            this.adoptStrategy(g.id, g.designateStrategy, g.designateComment);
            return;
          }
          // AI 初审恢复：preJudge 模式且未产出推荐且未采纳 → 重跑 preJudge；
          // auto 模式已有推荐但未采纳（中断在推荐产出与自动采纳之间）→ 自动采纳。
          if (g.preJudgeMode && g.preJudgeMode !== 'off' && g.preJudgeMode !== 'designate' && !g.adopt) {
            if (!g.preJudgeRecommendation) return this.runPreJudge(g);
            if (g.preJudgeMode === 'auto') {
              this.host.emit(g.id, { type: 'race.preJudgeAutoAdopted', strategy: g.preJudgeRecommendation.strategy });
              this.adoptStrategy(g.id, g.preJudgeRecommendation.strategy);
              return;
            }
          }
          // 裁判出方案/修订中被打断 → 重跑那一步；纯等待态 → 重发事件即可。
          if (g.adopt && !g.finalPlan) return this.runFuse(g);
          if (raceHasPendingRevision(g) && g.annotations.length > 0) {
            return this.runRevise(g, g.annotations[g.annotations.length - 1]!);
          }
          this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
          if (g.finalPlan) {
            this.host.emit(g.id, { type: 'race.finalPlan', version: g.finalPlanVersion, text: g.finalPlan });
          }
          return;
        }
        case 'building':
          return this.runBuilding(g);
        case 'auditing':
          return this.runAuditing(g);
        case 'repairing': {
          // 修复中断 → 先续/重跑当前修复回合，不跳过执行者；执行者若拒绝
          // 全部审计意见则停下交人工，不再自动进入审计。
          // 台账里已有表态 = 修复回合其实已收笔（中断发生在「修完 → 重审」之间），
          // 此时重跑执行者会白烧一轮：直接进重审；但若未交付 reopen 在开轮前
          // 回滚失败停摆（repairRound < maxRepairRounds 且审计仍 FAIL），须正式开新轮。
          const entry = this.openRepairRound(g);
          if (entry) {
            const decision = await this.runRepairTurn(g, entry, resumeGen);
            if (decision.skipped || this.repairAborted(g, resumeGen)) return;
            if (decision.rejectedAll) this.stopForHuman(g);
            if (this.repairAborted(g, resumeGen)) return;
            return this.runAuditing(g);
          }
          const lastRound = g.repairHistory?.[g.repairHistory.length - 1];
          const needsNewRound = !lastRound || Boolean(lastRound.outcome);
          if (needsNewRound && g.audit && !g.audit.passed && g.repairRound < g.maxRepairRounds) {
            return this.runRepair(g, g.audit);
          }
          if (this.stale(g, resumeGen)) return;
          return this.runAuditing(g);
        }
        default:
          return;
      }
    }).finally(() => {
      const cur = this.groups.get(raceId);
      if (cur) this.commitTransition(cur, { type: 'resume.end', generation: resumeGen }, { persist: false, emit: false });
    });
    if (clearedBanner && g.stage === startStage && (startStage === 'planning' || startStage === 'judging' || startStage === 'repairing')) {
      // 在 safe() 同步前缀完成 attempts / preparingRoles 登记后再复播 stage，避免投影闪出 stopped。
      this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
    }
  }

  // ------------------------------------------------------------- stages

  private runPlanning(g: RaceGroup): Promise<void> {
    return runRacePlanningStage(this.planningHost, g, continuePrompt());
  }

  private runRebuttal(g: RaceGroup): Promise<void> {
    return runRaceRebuttalStage(this.planningHost, g, continuePrompt());
  }

  /** 当前阶段下该选手的回合提示词（规划/反驳共用，含只读护栏）。 */
  private racerStagePrompt(g: RaceGroup, role: RacerRole): string {
    return buildRacerStagePrompt(this.planningHost, g, role);
  }

  /** ✂ 剔除选手（标记式，不删数据）：仅三人及以上在场且裁判选
   *  策略前允许，剩余必须 ≥2。被剔者运行中回合就地取消（其失败由
   *  runRacerTurn 的剔除静默分支吞掉）；链已死且剩余产物齐时代为推进。 */
  eliminateRacer(raceId: string, role: RaceRole): void {
    const g = this.groups.get(raceId);
    if (!g) return;
    if (!raceCommandAllowed(g, { type: 'eliminateRacer', role }).ok) return; // 窗口 + 参赛资格 + 铁规「剩余 ≥2」
    const racer = role as RacerRole;
    if (!this.commitTransition(g, { type: 'racer.eliminate', role: racer }).changed) return;
    const sessionId = g.sessions[racer];
    if (sessionId) {
      this.roleRunner.abortRoleTurn(g.id, racer, 'supersede');
    }
    if (this.runtimeOf(g.id).chainActive) {
      this.clearInterrupted(g);
      return;
    }
    if (g.stage === 'planning' && this.stageComplete(g, 'plan')) {
      void this.safe(g.id, () => this.runRebuttal(g));
    } else if (g.stage === 'rebuttal' && this.stageComplete(g, 'rebuttal')) {
      void this.safe(g.id, () => this.runJudging(g));
    }
  }

  private runRacerTurn(
    g: RaceGroup,
    role: RacerRole,
    sessionId: string,
    key: keyof RaceArtifacts,
    text: string,
    attachments?: string[],
    expectedGen?: number,
  ): Promise<void> {
    return executeRaceRacerTurn(this.planningHost, g, role, sessionId, key, text, continuePrompt(), attachments, expectedGen);
  }

  // ------------------------------------------------- racer set helpers

  /** 本场参赛选手（A/B 必有；C 仅在发起时启用才存在；剔除者退场）。 */
  private racersOf(g: RaceGroup): RacerRole[] {
    return RACER_ROLES.filter((r) => !!g.roles[r] && !g.eliminated?.includes(r));
  }

  private static readonly RACER_META: Record<
    RacerRole,
    { plan: 'planA' | 'planB' | 'planC'; rebut: 'rebuttalA' | 'rebuttalB' | 'rebuttalC'; letter: string }
  > = {
    racerA: { plan: 'planA', rebut: 'rebuttalA', letter: 'A' },
    racerB: { plan: 'planB', rebut: 'rebuttalB', letter: 'B' },
    racerC: { plan: 'planC', rebut: 'rebuttalC', letter: 'C' },
  };

  private planKeyOf(r: RacerRole): 'planA' | 'planB' | 'planC' {
    return RaceOrchestrator.RACER_META[r].plan;
  }

  private rebutKeyOf(r: RacerRole): 'rebuttalA' | 'rebuttalB' | 'rebuttalC' {
    return RaceOrchestrator.RACER_META[r].rebut;
  }

  private racerLetter(r: RacerRole): string {
    return RaceOrchestrator.RACER_META[r].letter;
  }

  private racerLabel(r: RacerRole): string {
    return L(`选手 ${this.racerLetter(r)}`, `Racer ${this.racerLetter(r)}`);
  }

  /** 本阶段产物是否已齐（所有参赛选手都落盘）。 */
  private stageComplete(g: RaceGroup, kind: 'plan' | 'rebuttal'): boolean {
    const art = g.artifacts ?? {};
    return this.racersOf(g).every((r) => !!art[kind === 'plan' ? this.planKeyOf(r) : this.rebutKeyOf(r)]);
  }

  private runJudging(g: RaceGroup): Promise<void> {
    return runRaceJudging(this.judgingHost, g);
  }

  private runPreJudge(g: RaceGroup): Promise<void> {
    return runRacePreJudge(this.judgingHost, g);
  }

  private ensurePreJudgeSession(g: RaceGroup, myGen?: number): Promise<string> {
    return ensureRacePreJudgeSession(this.judgingHost, g, myGen);
  }

  /** 用户在 UI 上点"采纳 AI 初审建议"：等同于用推荐策略调 adoptStrategy。 */
  acceptPreJudge(raceId: string): void {
    const g = this.groups.get(raceId);
    const rec = g?.preJudgeRecommendation;
    if (!g || !rec || !raceCommandAllowed(g, { type: 'acceptPreJudge' }).ok) return;
    log.info('race', 'accept pre-judge recommendation', { raceId, strategy: rec.strategy });
    this.adoptStrategy(raceId, rec.strategy);
  }

  /** 用户在 UI 上点"忽略 AI 初审建议"：清除推荐，回到纯人工 4 选 1。 */
  dismissPreJudge(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'dismissPreJudge' }).ok) return;
    log.info('race', 'dismiss pre-judge recommendation', { raceId });
    this.commitTransition(g, { type: 'preJudge.dismiss' });
  }

  /** Only the live builder or auditor may receive an intervention.
   *  - mode='steer'（缺省）：走原生 steer，不受理直接报错（契约 422）；
   *  - mode='after_turn'：编排器托管，本轮收笔后同会话追加一轮再推进；
   *  - mode='interrupt'：中止当前步并在同会话带新指令原地续跑（不进停摆态）。 */
  sendSteering(
    raceId: string,
    sessionId: string,
    text: string,
    attachments: string[] = [],
    opts?: RaceSendSteeringOptions,
  ): Promise<{ delivery: RaceSteeringDelivery }> {
    return applyRaceSendSteering(this.roleHost, raceId, sessionId, text, attachments, opts);
  }

  cancelSteering(raceId: string, role: RaceSteerableRole, steerId: string): Promise<SteerCancelResult> {
    return applyRaceCancelSteering(this.roleHost, raceId, role, steerId);
  }

  dismissSteering(raceId: string, role: RaceSteerableRole, steerId: string): boolean {
    return applyRaceDismissSteering(this.roleHost, raceId, role, steerId);
  }

  getPendingSteerAttachments(raceId: string, role: RaceSteerableRole, steerId: string): string[] | undefined {
    const g = this.groups.get(raceId);
    if (!g) return undefined;
    const item = g.pendingSteers?.[role]?.find((it) => it.id === steerId);
    if (!item || !item.attachments?.length) return undefined;
    if (g.sessions[role] !== item.sessionId) return undefined;
    return [...item.attachments];
  }

  onSteerConsumed(sessionId: string, messageId: string): void {
    if (!sessionId || !messageId) return;
    for (const g of this.groups.values()) {
      if (!STEERABLE_ROLES.some((sr) => g.pendingSteers?.[sr]?.some((i) => i.sessionId === sessionId && i.id === messageId))) {
        continue;
      }
      this.commitTransition(g, { type: 'runtime.steerConsumed', sessionId, messageId }, { persist: false });
    }
  }

  onSteerReturned(sessionId: string, messageId: string, reason: RacePendingSteerReturnReason): void {
    if (!sessionId || !messageId) return;
    for (const g of this.groups.values()) {
      if (
        !STEERABLE_ROLES.some((sr) =>
          g.pendingSteers?.[sr]?.some((i) => i.sessionId === sessionId && i.id === messageId && i.status === 'accepted'),
        )
      ) {
        continue;
      }
      this.commitTransition(g, { type: 'runtime.steerReturned', sessionId, messageId, reason }, { persist: false });
    }
  }

  private consumeInterruptTakeover(raceId: string, role: RaceSteerableRole, sessionId: string): boolean {
    const key = `${raceId}:${role}`;
    if (this.interruptTakeovers.get(key) !== sessionId) return false;
    this.interruptTakeovers.delete(key);
    return true;
  }

  private dequeueAfterTurnSteers(g: RaceGroup, role: RaceSteerableRole, sessionId: string): RacePendingSteer[] {
    const list = this.runtimeOf(g.id).pendingSteers[role];
    if (!list?.length) return [];
    const queued = list.filter((it) => it.status === 'queued_after_turn' && it.sessionId === sessionId);
    if (!queued.length) return [];
    this.commitTransition(g, { type: 'runtime.steerDequeueAfterTurn', role, sessionId });
    return queued;
  }

  /** 执行可介入角色（builder/auditor）回合，并在回合收笔或显式打断接管时消化 `queued_after_turn` 队列。 */
  private runSteerableTurn(params: RunSteerableTurnParams): Promise<string> {
    return executeSteerableTurn(this.buildingHost, params);
  }

  private beginRolePreparing(g: RaceGroup, role: RaceRole, myGen: number): () => void {
    let active = true;
    this.setRolePreparing(g, role, true);
    return () => {
      if (!active) return;
      active = false;
      if (!this.stale(g, myGen)) this.setRolePreparing(g, role, false);
    };
  }

  private runBuilding(g: RaceGroup): Promise<void> {
    return runRaceBuildingStage(this.buildingHost, g);
  }

  /** 跑一轮审计（统一 0..3 槽位并行屏障与断点续跑委托至 raceAuditSupport）。 */
  private runAuditing(g: RaceGroup, auditAttempt = 1): Promise<void> {
    return runRaceAuditing(this.auditHost, g, auditAttempt);
  }

  private runRepair(g: RaceGroup, trigger: RaceAuditResult): Promise<void> {
    return runRaceRepairStage(this.buildingHost, g, trigger);
  }

  private runRepairTurn(
    g: RaceGroup,
    entry: RaceRepairRound,
    myGen = this.generationOf(g.id),
  ): Promise<{ rejectedAll: boolean; decision?: RaceRepairDecision; skipped?: boolean }> {
    return executeRaceRepairTurn(this.buildingHost, g, entry, myGen);
  }

  private checkRepairEntryConflict(g: RaceGroup): string | null {
    if (g.parentSessionId && this.host.isHostBusyForRepair?.(g.parentSessionId)) {
      return L(
        '宿主对话正在运行或待审批，已暂停于修复写盘前以释放写锁；请待宿主空闲后点「继续」开始修复',
        'Host conversation is busy or awaiting approval; paused before repair writes to release the write lock. Click Resume once the host is idle.',
      );
    }
    return null;
  }

  private openRepairRound(g: RaceGroup): RaceRepairRound | undefined {
    return openRepairRoundForResume(this.reopenHost, g, this.nowMs());
  }

  /** 执行者拒绝全部审计意见：作为"待人工介入"停下，不自动进入下一轮。 */
  private stopForHuman(g: RaceGroup): never {
    log.warn('race', 'builder rejected all audit issues; awaiting human decision', {
      raceId: g.id,
      repairRound: g.repairRound,
    });
    throw new RaceControlError(
      'builder-rejected-all',
      L(
        '执行者拒绝全部审计意见，回合已停止，请人工介入',
        'Builder rejected all audit issues; turn stopped for manual review',
      ),
    );
  }

  /** 收官并盖章终局性质。`outcome` 必须由调用方明确传入 —— 四类终局里
   *  「用户中止」与「修复预算耗尽」在 `delivered` 上同为 false，靠既有字段
   *  事后无法区分（见 {@link RaceOutcome}），这个字段是唯一的记录点。 */
  private finish(
    g: RaceGroup,
    outcome: RaceOutcome,
    meta?: { decisionReason?: import('@shared/race').RaceDecisionReason; unaudited?: boolean },
  ): void {
    // done 是硬终态：仅允许「修复预算耗尽未交付 (undelivered) → 人工放行 (overridden)」这一次终态翻案，
    // 其余重复 cancel / 迟到 delivered 一律幂等跳过（防用户中止被迟到回调改写或连击 cancel 覆盖 delivered）。
    if (g.stage === 'done' && !(outcome === 'overridden' && g.outcome === 'undelivered')) return;
    this.settleStageTimer(g);
    this.tracker.beginStage(g);
    log.info('race', 'stage transition', { raceId: g.id, from: g.stage, to: 'done', repairRound: g.repairRound });
    const res = this.commitTransition(
      g,
      {
        type: 'finish',
        outcome,
        ...(meta?.decisionReason ? { decisionReason: meta.decisionReason } : {}),
        ...(meta?.unaudited ? { unaudited: true } : {}),
      },
      { emit: false },
    );
    // 修复预算耗尽收官时停掉已解耦但仍在跑的 builder/auditor（须在状态切入 done 之后、广播 race.done 清 bgDrain 之前执行）。
    this.clearLiveAuditorSpec(g.id);
    if (outcome === 'undelivered') {
      for (const role of ['builder', ...AUDITOR_ROLES] as const) {
        this.roleRunner.abortRoleTurn(g.id, role, 'supersede', { cancelIfIdle: false });
      }
    }
    for (const ev of res.events) this.host.emit(g.id, ev);
  }

  // ------------------------------------------------------------- helpers

  /** 取角色已有会话，没有才新建（重启恢复/重跑阶段时不重复 spawn）。
   *  preJudge 走独立的 ensurePreJudgeSession（复用 judge 配置），不经过此路径。
   *
   *  **存活校验**：缓存的 id 可能已被外部删除（桌面归档页删除角色会话等）——
   *  此时必须丢弃旧 id 重 spawn，否则 prompt 抛 `unknown session`、重试耗尽后
   *  变成永久报错循环（重试当前阶段永远打同一个死 id）。 */
  private async ensureRole(g: RaceGroup, role: Exclude<RaceRole, 'preJudge'>): Promise<string> {
    const existing = g.sessions[role];
    if (existing && (this.host.isSessionAlive?.(existing) ?? true)) return existing;
    if (existing) {
      log.warn('race', 'role session gone; respawning', { raceId: g.id, role, sessionId: existing });
      this.commitTransition(g, { type: 'role.sessionUnlinked', role, expectedSessionId: existing });
    }
    return this.spawnRole(g, role);
  }

  /** 同一配置键下并发建会话走 single-flight 去重，防止孤儿会话泄漏（`spawnRole` 与 `ensureRacePreJudgeSession` 共用）。 */
  private spawnRoleSingleFlight(spawnKey: string, spec: Parameters<RaceSessionHost['spawn']>[0]): Promise<string> {
    let pending = this.inflightSpawns.get(spawnKey);
    if (!pending) {
      pending = this.host.spawn(spec);
      this.inflightSpawns.set(spawnKey, pending);
      const cleanup = (): void => {
        if (this.inflightSpawns.get(spawnKey) === pending) {
          this.inflightSpawns.delete(spawnKey);
        }
      };
      pending.then(cleanup, cleanup);
    }
    return pending;
  }

  /** Spawn a role's session, record it, and announce to the renderer. */
  private async spawnRole(g: RaceGroup, role: Exclude<RaceRole, 'preJudge'>): Promise<string> {
    const cfg = g.roles[role];
    if (!cfg) throw new Error(L(`角色未配置：${role}`, `Role not configured: ${role}`));
    const myGen = this.generationOf(g.id);
    const spawnKey = `${g.id}:${role}:${cfg.engine}:${cfg.modelId ?? ''}:${role === 'builder' ? (cfg.agentPreset ?? '') : ''}`;
    const id = await this.spawnRoleSingleFlight(spawnKey, {
      role,
      engine: cfg.engine,
      cwd: g.cwd,
      modelId: cfg.modelId,
      ...(cfg.effort ? { effort: cfg.effort } : {}),
      ...resolveRoleMode(role, cfg),
      title: roleSessionTitle(role, g.prompt),
      raceId: g.id,
      // 家族挂接（同 preJudge）：角色会话是宿主对话的后代。
      parentSessionId: g.parentSessionId,
    });
    if (this.stale(g, myGen)) return id;
    const curCfg = g.roles[role];
    if (
      !curCfg ||
      curCfg.engine !== cfg.engine ||
      (curCfg.modelId ?? '') !== (cfg.modelId ?? '') ||
      (role === 'builder' && (curCfg.agentPreset ?? undefined) !== (cfg.agentPreset ?? undefined))
    ) {
      log.info('race', 'role config changed during spawn; skipping session assignment', {
        raceId: g.id,
        role,
        sessionId: id,
      });
      return id;
    }
    const existingAfterSpawn = g.sessions[role];
    if (existingAfterSpawn && (this.host.isSessionAlive?.(existingAfterSpawn) ?? true)) {
      return existingAfterSpawn;
    }
    this.commitTransition(g, { type: 'role.sessionAssigned', role, sessionId: id }, { generation: myGen });
    return id;
  }

  /** 瞬时错误自动重试（用户主动中止/打断/剔除不重试 —— 对被剔者重发
   *  prompt 是灾难）；连续失败才上浮 race.error 交给用户。
   *  retryText 非空时重试改发它而不是原指令 —— 断点续跑（引擎高频的
   *  "Agent execution terminated" 模型侧瞬时错是主要受众）：会话上下文
   *  还在引擎侧，发「继续」让模型接着断点干，比重发整段指令从头再跑省
   *  token 且不丢已完成的半段产物。续跑便宜且幂等 → 给 2 次续跑机会
   *  （共 3 次尝试，递增退避）；无 retryText 保持旧行为（重发原文 1 次）。
   *  attachments 随完整指令首发；若确定未送达则随原任务重发。引擎已接收后的
   *  续跑回合已有原图，不再重复夹带。 */
  private runTurnWithRetry(
    g: RaceGroup,
    role: RaceRole,
    sessionId: string,
    text: string,
    cfg: RaceRoleConfig,
    retryText?: string,
    attachments?: string[],
    echoMessageId?: string,
    onDispatched?: () => void,
  ): Promise<string> {
    return this.roleRunner.executeRoleTurn({
      group: g,
      role,
      sessionId,
      text,
      cfg,
      retryText,
      attachments,
      echoMessageId,
      retryOnTransient: true,
      onDispatched,
    });
  }

  /** 兼容测试与内部单次回合执行委托：全量生命周期托管在 RoleTurnRunner。 */
  private runTurn(
    g: RaceGroup,
    sessionId: string,
    text: string,
    cfg: RaceRoleConfig,
    attachments?: string[],
    echoMessageId?: string,
  ): Promise<string> {
    const role = RACE_RUNTIME_ROLES.find((r) => g.sessions[r] === sessionId);
    if (!role) throw roleSessionLostError('auditor');
    return this.roleRunner.executeRoleTurn({
      group: g,
      role,
      sessionId,
      text,
      cfg,
      attachments,
      echoMessageId,
      retryOnTransient: false,
    });
  }

  /** kimi/dsh 的只读角色需要提示词护栏（kimi 没有只读沙箱；dsh minimal
   *  虽只剩受沙箱约束的持久 shell，但赛马泳道没有审批操作区、以 auto 自动批准
   *  跑，靠 READONLY_GUARD 兑底）。注意 dsh 的只读角色自 2026-09-30 起**已放开可选**
   *  （不再有 UI 层 Builder-only 前置闸），护栏是它们唯一的只读约束来源。 */
  /** 判据单一真源即 `readOnlyMode`：不进 plan 的引擎（kimi/dsh/omp）
   *  必须挂提示词护栏 —— 漏一处 = 只读角色既不进 plan 也不挂护栏（无任何只读约束）。 */
  private needsGuard(role: RaceRole, cfg: RaceRoleConfig): boolean {
    return role !== 'builder' && readOnlyMode(cfg.engine).planMode === false;
  }

  private setRolePreparing(g: RaceGroup, role: RaceRole, preparing: boolean): void {
    this.commitTransition(g, { type: 'role.setPreparing', role, preparing }, { persist: false });
  }

  private setStage(g: RaceGroup, stage: RaceStage): void {
    // done 是**硬终态**：赛马一旦收官，任何在途阶段链都不许把它推回工作阶段
    // （否则「用户中止」会被在途回合翻案成「已交付」，见 cancel() 注释）。
    // 这是不变量守卫，不是入口约定 —— 入口门卫挡不住已经在跑的链。
    // 将来若要支持「未交付后重开」，走显式 reopen()（清 outcome 再进工作阶段），
    // 不要放开这道闸。
    if (g.stage === 'done' && stage !== 'done' && stage !== 'config') {
      log.warn('race', 'stage transition refused: race already finished', {
        raceId: g.id,
        from: g.stage,
        to: stage,
        outcome: g.outcome,
      });
      return;
    }
    this.settleStageTimer(g); // 先结转上一阶段的 AI 用时增量
    log.info('race', 'stage transition', { raceId: g.id, from: g.stage, to: stage, repairRound: g.repairRound });
    // 跨阶段时旧阶段的在飞窗口作废（本进程内不该有；防御阶段被外部推走时
    // 留下永不合拢的窗，让计时虚增）。开新阶段时没有 AI 在跑 → stageAt 为空，
    // 计时由随后开窗的角色回合起表（窗口/忙区间清理口径见 tracker.beginStage）。
    this.tracker.beginStage(g);
    // buildingStartedFor 仅在 building 内区分首次/续跑；阶段变更及 Stage 落库交纯 reducer 统一迁移。
    this.commitTransition(g, { type: 'stage.set', stage });
  }

  // ------------------------------------------------------ stats bookkeeping

  /** 开一个角色回合运行窗（回合真正发出前调用）。返回关窗句柄。
   *  计时口径（只算 AI 在跑的时间）与并集语义的唯一实现在 tracker.openTurn。 */
  private openTurnWindow(g: RaceGroup): () => void {
    return this.tracker.openTurn(g);
  }

  /** 开一个角色级回合用时窗（与阶段墙钟并集解耦，独立累计单角色用时）。 */
  private openRoleTurnWindow(g: RaceGroup, sessionId: string): () => void {
    return this.tracker.openRoleTurn(g, sessionId);
  }

  /** 结转当前阶段的 AI 用时增量进 stats（阶段切换/收尾时调用）。 */
  private settleStageTimer(g: RaceGroup): void {
    this.tracker.settleStage(g);
  }

  /** 角色回合 token/费用记账（归属阶段/approx/缓存 clamp 口径见 tracker.recordUsage）。 */
  private recordUsage(
    g: RaceGroup,
    usage?: UsageInfo,
    costUsd?: number,
    stage?: RaceWorkStage,
    ...rest: [costPartial?: boolean]
  ): void {
    this.tracker.recordUsage(g, usage, costUsd, stage, rest[0]);
  }

  private touch(g: RaceGroup): void {
    g.updatedAt = this.nowMs();
    this.host.persist(this.list());
  }

  /** Wrap an async stage chain; surface failures as a race error event.
   *
   *  `lane` = 本链是**单选手补跑链**（retryRacer / retryRacerIfMissing），不是阶段链。
   *  主阶段链仍活着时（其余选手回合在跑），补跑失败只属于该选手：
   *  不得摘 `chainActive`（主链还会自己收尾 —— 摘掉会让 resume 守卫失效，对在跑
   *  选手双发 prompt 撞自动发送门），也不得落 `interrupted`/`error`（整场并未失败，
   *  「赛马失败」横幅是误报；该选手泳道自身已呈停止态）。主链收尾时若该选手
   *  仍缺产物会按原口径抛错；被剔除则照常推进。2026-10-04 用户报障：选手 C
   *  补跑失败 → 剔除后仍挂「赛马失败」，点继续又对 A/B 双发被拦。 */
  private async safe(raceId: string, fn: () => Promise<void>, lane?: RacerRole): Promise<void> {
    const myGen = this.generationOf(raceId);
    try {
      await fn();
    } catch (err) {
      handleRaceChainFailure(this.roleHost, raceId, err, lane, myGen);
    }
  }
}
