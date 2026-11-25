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

import { AUTOMATED_PROMPT_BLOCKED } from '@shared/types';
import type { EngineEventEnvelope, EngineId, PermissionMode, SteerCancelResult, UsageInfo } from '@shared/types';
import type {
  RaceAdoptStrategy,
  RaceArtifacts,
  RaceAuditResult,
  RaceCreateRequest,
  RaceEvent,
  RaceGroup,
  RaceOutcome,
  RacePendingSteer,
  RacePendingSteerReturnReason,
  RaceRepairDecision,
  RaceRepairRound,
  RaceRole,
  RaceRoleConfig,
  RaceSendSteeringOptions,
  RaceStage,
  RaceSteerableRole,
  RaceSteeringDelivery,
  RaceWorkStage,
  RacerRole,
} from '@shared/race';
import { RACE_ROLES, RACER_ROLES, raceOutcome, readOnlyMode, resolveRoleMode } from '@shared/race';
import {
  applyRaceTransition,
  createInitialRaceRuntimeState,
  raceCommandAllowed,
  type RaceRuntimeState,
  type RaceTransition,
  type RaceTransitionResult,
} from '@shared/raceReducer';
import { log } from '../log/logger';
import { isNotDeliveredError, RaceControlError } from './raceChainError';
import { RoleTurnRunner, type RoleTurnLiveState } from './RoleTurnRunner';
import {
  applyRaceCancelSteering,
  applyRaceDismissSteering,
  applyRaceRetryRacer,
  applyRaceSendSteering,
  applyRaceUpdateRole,
  clipTailText,
  handleRaceChainFailure,
  normalizeRaceCreateRoles,
  type RaceRoleSupportHost,
} from './raceRoleSupport';
import {
  auditPrompt,
  builderPrompt,
  continuePrompt,
  continueBuildPrompt,
  finalPlanProblems,
  followUpTurnPrompt,
  judgeFusePrompt,
  judgePlanFixPrompt,
  judgeRevisePrompt,
  parseAuditVerdict,
  parsePreJudgeRecommendation,
  parseRepairDecision,
  planPrompt,
  preJudgePrompt,
  rebuttalPrompt,
  repairPrompt,
  roleSessionTitle,
  taskWithRaceContext,
  withGuard,
  type BuilderHandoffContext,
} from './racePrompts';
import { RaceStatsTracker } from './raceStatsTracker';
import { L } from '../i18n';

/** Session spawn spec handed to the host. */
export interface RaceSpawnSpec {
  role: RaceRole;
  engine: EngineId;
  cwd: string;
  modelId: string;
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
  /** Inject into a role's active turn. False means the adapter did not accept the steer. */
  steer?(sessionId: string, text: string, attachments?: string[], messageId?: string): Promise<boolean>;
  /** 撤回一条已受理但尚未被引擎消费的 steer。 */
  cancelSteer?(sessionId: string, messageId: string): Promise<SteerCancelResult>;
  /** 查询会话 steer 确认/撤回能力（confirmable / cancellable）。 */
  steerCapabilities?(sessionId: string): { confirmable: boolean; cancellable: boolean } | undefined;
  /** 查询消息库中是否已落入指定 id 的用户回显气泡。 */
  hasMessageEcho?(sessionId: string, messageId: string): boolean;
  /** 会话是否仍存活（未被删除/归档）。ensureRole 用它避免复用死 id：
   *  角色会话被外部删除后（桌面归档页/未来入口），缓存的 g.sessions[role]
   *  会指向一个不存在的会话，prompt 抛 unknown session → 阶段永久报错循环。 */
  isSessionAlive?(sessionId: string): boolean;
  /** 会话当前是否仍在引擎侧忙碌（含在飞回合与后台挂起等 drain）：用于兜底
   *  识别已与 RoleTurnRunner 解耦的在飞回合，防止 stopRole/cancel 漏停。 */
  isSessionBusy?(sessionId: string): boolean;
  isForegroundBusy?(sessionId: string): boolean;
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
  /** Subscribe to one turn completion on a session; returns unsubscribe.
   *  usage 为本次交卷所含全部内部回合的 token 用量累计（可缺省，cachedInputTokens
   *  为其中命中 provider 缓存的上行子集）；quotaExhausted 标记本次失败是否
   *  坐实为额度耗尽（引擎在 turn.ended 前完成核实）。costUsd 为本次交卷的
   *  估算费用合计（USD，官方名义价；未匹配费率的回合不计，undefined = 无数据）。 */
  onTurnEnded(sessionId: string, cb: (stopReason: string, usage?: UsageInfo, quotaExhausted?: boolean, costUsd?: number, costPartial?: boolean) => void, expectedCommandId?: string): () => void;
  /** Push a race-level event to the renderer. */
  emit(raceId: string, event: RaceEvent): void;
  /** Persist the current set of race groups. */
  persist(groups: RaceGroup[]): void;
}

/** Transient per-race artifacts — superseded: 产物现在直接落在
 *  RaceGroup.artifacts（持久化 + race.artifacts 事件推送裁判预览）。 */

const DEFAULT_MAX_REPAIR = 5;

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

/** 单轮审计的尝试上限（含首次）：审计员未产出可执行裁决时整体重审一次，
 *  仍不可执行才停等人工。重审不消耗 repairRound —— 空转的应该是审计员
 *  而不是修复配额。 */
const MAX_AUDIT_ATTEMPTS = 2;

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
  /** 正在等待「打断并原地带着新指令续跑」的角色槽位（`${raceId}:${role}` → sessionId）。 */
  private readonly interruptTakeovers = new Map<string, string>();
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
        transcript: (sid) => this.host.transcript(sid),
        onTurnEnded: (sid, cb, cmdId) => this.host.onTurnEnded(sid, cb, cmdId),
        isSessionBusy: (sid) => this.host.isSessionBusy?.(sid) ?? false,
        isForegroundBusy: (sid) => this.host.isForegroundBusy?.(sid) ?? this.host.isSessionBusy?.(sid) ?? false,
        adapterEpochOf: (sid) => this.host.adapterEpochOf?.(sid) ?? 0,
        commandIdForTurn: (sid, tid, ep) => this.host.commandIdForTurn?.(sid, tid, ep),
        subscribeDomainEvents: (listener) => this.host.subscribeDomainEvents?.(listener) ?? (() => undefined),
        onBgDrainChanged: (sid, awaiting, emitEvent) => this.host.onBgDrainChanged?.(sid, awaiting, emitEvent),
        openTurnWindow: (g) => this.openTurnWindow(g),
        openRoleTurnWindow: (g, sid) => this.openRoleTurnWindow(g, sid),
        recordUsage: (g, usage, costUsd, stage, costPartial) => this.recordUsage(g, usage, costUsd, stage, costPartial),
        currentGeneration: (raceId) => this.generationOf(raceId),
        isTerminal: (raceId) => this.groups.get(raceId)?.stage === 'done',
        resolveSessionId: (raceId, role) => this.groups.get(raceId)?.sessions[role],
        onRetireSession: (raceId, role, sessionId) => {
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
      isRoleSessionBusy: (sid) => this.isRoleSessionBusy(sid),
      setRolePreparing: (g, r, active) => this.setRolePreparing(g, r, active),
      ensureRole: (g, role) => this.ensureRole(g, role),
      racerStagePrompt: (g, r) => this.racerStagePrompt(g, r),
      runRacerTurn: (g, role, sessionId, key, prompt, attachments) =>
        this.runRacerTurn(g, role, sessionId, key, prompt, attachments),
      advanceIfChainDead: (g) => this.advanceIfChainDead(g),
      safe: (raceId, fn, lane) => this.safe(raceId, fn, lane),
      runFuse: (g) => this.runFuse(g),
      runPreJudge: (g) => this.runPreJudge(g),
      runRevise: (g, annotation) => this.runRevise(g, annotation),
      resume: (raceId, opts) => this.resume(raceId, opts),
      requestInterruptTakeover: (raceId, role, sessionId) => {
        this.interruptTakeovers.set(`${raceId}:${role}`, sessionId);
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
      if (res.runtime.pendingSteers.builder?.length) {
        nextSteers.builder = res.runtime.pendingSteers.builder.map((i) => ({ ...i }));
      }
      if (res.runtime.pendingSteers.auditor?.length) {
        nextSteers.auditor = res.runtime.pendingSteers.auditor.map((i) => ({ ...i }));
      }
      if (nextSteers.builder || nextSteers.auditor) g.pendingSteers = nextSteers;
      else delete g.pendingSteers;
    }
    if (res.changed) {
      syncPersistedRecord(g, res.record);
      if (opts.persist !== false) this.host.persist(this.list());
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

  /** Start a new race: create the record and kick off planning. */
  create(req: RaceCreateRequest): RaceGroup {
    const now = this.nowMs();
    const g: RaceGroup = {
      id: req.id ?? this.nextId(),
      prompt: req.prompt,
      attachments: req.attachments?.length ? req.attachments : undefined,
      cwd: req.cwd,
      roles: normalizeRaceCreateRoles(req.roles),
      stage: 'planning',
      sessions: {},
      finalPlanVersion: 1,
      annotations: [],
      repairRound: 0,
      maxRepairRounds: req.maxRepairRounds ?? DEFAULT_MAX_REPAIR,
      parentSessionId: req.parentSessionId,
      contextSeed: req.contextSeed,
      contextSnapshotId: req.contextSnapshotId,
      preJudgeMode: req.preJudgeMode ?? 'off',
      designateStrategy: req.designateStrategy,
      designateComment: req.designateComment,
      revision: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.groups.set(g.id, g);
    this.runtimes.set(g.id, createInitialRaceRuntimeState(g));
    this.touch(g);
    log.info('race', 'race created', {
      raceId: g.id,
      cwd: g.cwd,
      promptChars: g.prompt.length,
      attachments: g.attachments?.length ?? 0,
      roles: Object.fromEntries(Object.entries(g.roles).map(([r, c]) => [r, `${c.engine}${c.modelId ? ':' + c.modelId : ''}`])),
      efforts: Object.fromEntries(Object.entries(g.roles).map(([r, c]) => [r, c.effort || 'engine-current'])),
      maxRepairRounds: g.maxRepairRounds,
      parentSessionId: g.parentSessionId,
    });
    this.setStage(g, 'planning');
    void this.safe(g.id, () => this.runPlanning(g));
    return g;
  }

  /** 用户选定采纳策略（4 选 1 + 可选评语）→ 裁判据此产出最终方案 v1。 */
  adoptStrategy(raceId: string, strategy: RaceAdoptStrategy, comment?: string): void {
    const g = this.groups.get(raceId);
    const hadBanner = Boolean(g?.interrupted || g?.error);
    if (!g || !this.commitTransition(g, { type: 'adopt.set', strategy, comment }).changed) return;
    if (hadBanner) this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
    void this.safe(raceId, () => this.runFuse(g));
  }

  /** 裁判按已定策略出方案（adoptStrategy 与重启恢复共用）。 */
  private async runFuse(g: RaceGroup): Promise<void> {
    const adopt = g.adopt;
    if (!adopt) return;
    const myGen = this.generationOf(g.id);
    const judgeId = await this.ensureRole(g, 'judge');
    const cfg = g.roles.judge;
    const art = g.artifacts ?? {};
    let plan = await this.runTurnWithRetry(
      g,
      'judge',
      judgeId,
      withGuard(
        judgeFusePrompt(
          taskWithRaceContext(g),
          this.racersOf(g).map((r) => ({
            label: this.racerLetter(r),
            plan: art[this.planKeyOf(r)] ?? '',
            rebuttal: art[this.rebutKeyOf(r)] ?? '',
          })),
          adopt.strategy,
          adopt.comment,
          (g.eliminated ?? []).map((r) => this.racerLetter(r)),
        ),
        this.needsGuard('judge', cfg),
      ),
      cfg,
      continuePrompt(),
    );
    // 完整性门槛：裁判把方案写成「状态声明/占位符」（如只写"已完成"或
    // 指向外部审批）时，自动重出一次；仍不合格则停等人工，不进 building。
    const problems = finalPlanProblems(plan);
    if (problems.length) {
      const retried = await this.runTurnWithRetry(
        g,
        'judge',
        judgeId,
        withGuard(judgePlanFixPrompt(plan, problems), this.needsGuard('judge', cfg)),
        cfg,
        continuePrompt(),
      );
      const stillProblems = finalPlanProblems(retried);
      if (stillProblems.length) {
        log.warn('race', 'judge produced non-auditable final plan', { raceId: g.id, problems: stillProblems });
        this.commitTransition(
          g,
          {
            type: 'error.set',
            role: 'judge',
            message: L(
              `裁判产出的最终方案不可审计：${stillProblems.join('；')}。已停在裁判环节，请重跑裁判或提供方案原文。`,
              `Judge final plan is not auditable: ${stillProblems.join('; ')}. Stopped at judging; rerun the judge or provide the plan text.`,
            ),
          },
          { generation: myGen },
        );
        return;
      }
      plan = retried;
    }
    const res = this.commitTransition(g, { type: 'finalPlan.set', plan }, { generation: myGen });
    if (!res.changed) return;
    // 全自动 / 指定选手模式：跳过批注定稿，直接进 builder（审计兜底）。
    if (g.preJudgeMode === 'auto' || g.preJudgeMode === 'designate') {
      this.host.emit(g.id, { type: 'race.autoFinalized', version: g.finalPlanVersion });
      this.finalize(g.id);
    }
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
    if (hadBanner) this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
    void this.safe(g.id, () => this.runFuse(g));
  }

  /** Judge revision loop: apply a user annotation and re-fuse. */
  reviseJudge(raceId: string, annotation: string): void {
    const g = this.groups.get(raceId);
    const hadBanner = Boolean(g?.interrupted || g?.error);
    if (!g || !this.commitTransition(g, { type: 'annotation.push', annotation }).changed) return;
    if (hadBanner) this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
    void this.safe(raceId, () => this.runRevise(g, annotation));
  }

  /** 按批注修订方案（reviseJudge 与重启恢复共用）。 */
  private async runRevise(g: RaceGroup, annotation: string): Promise<void> {
    const myGen = this.generationOf(g.id);
    const judgeId = await this.ensureRole(g, 'judge');
    const cfg = g.roles.judge;
    const plan = await this.runTurnWithRetry(
      g,
      'judge',
      judgeId,
      withGuard(judgeRevisePrompt(g.finalPlan ?? '', annotation), this.needsGuard('judge', cfg)),
      cfg,
      continuePrompt(),
    );
    // 修订后仍须可审计；不合格时保留上一版，不让坏方案覆盖好方案。
    const problems = finalPlanProblems(plan);
    if (problems.length) {
      log.warn('race', 'judge revision not auditable, keeping previous plan', { raceId: g.id, problems });
      this.commitTransition(
        g,
        {
          type: 'error.set',
          role: 'judge',
          message: L(
            `裁判修订后的最终方案不可审计：${problems.join('；')}。已保留上一版，请重跑裁判或再次批注。`,
            `Revised final plan is not auditable: ${problems.join('; ')}. Previous version kept; rerun the judge or annotate again.`,
          ),
        },
        { generation: myGen },
      );
      return;
    }
    this.commitTransition(g, { type: 'finalPlan.set', plan }, { generation: myGen });
  }

  /** ④a 反悔：撤回采纳决策（仅裁判尚未出方案时）—— 叫停裁判进行中
   *  的回合，回到「选择采纳策略」关口重选；已出方案后不提供
   *  （那时用批注修订道义更顺）。 */
  revokeAdopt(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'revokeAdopt' }).ok) return;
    if (g.sessions.judge) {
      // 先同步唤醒（superseded 静默路径），后到的 cancelled 事件无人监听 → 不会误弹错误横幅。
      this.roleRunner.abortRoleTurn(raceId, 'judge', 'supersede');
    }
    this.commitTransition(g, { type: 'adopt.revoke' });
  }

  /** User approved the final plan → hand off to the Builder. */
  finalize(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'finalize' }).ok) return;
    // 入口再拦一次：防旧数据/被篡改的 race 携带占位方案直接进实施。
    const problems = finalPlanProblems(g.finalPlan);
    if (problems.length) {
      this.commitTransition(g, {
        type: 'error.set',
        role: 'judge',
        message: L(
          `最终方案不可审计，无法进入实施：${problems.join('；')}。请重跑裁判或先补充方案内容。`,
          `Final plan is not auditable, cannot proceed to implementation: ${problems.join('; ')}. Rerun the judge or complete the plan first.`,
        ),
      });
      return;
    }
    // 同步先切阶段：堵住双击/重复 IPC 导致的 Builder 双发 prompt。
    this.setStage(g, 'building');
    void this.safe(raceId, () => this.runBuilding(g));
  }

  /** 重试前调整角色配置（选手 A/B/C、初审、裁判、执行者、审计）；引擎/模型变更时
   *  弃用旧会话（保留为普通会话），重跑阶段时以新配置重建。 */
  updateRole(raceId: string, role: RaceRole, cfg: RaceRoleConfig): void {
    applyRaceUpdateRole(this.roleHost, raceId, role, cfg);
  }

  /** 单选手重试：只补跑该选手当前阶段回合（另一侧产物/进行中回合不受
   *  影响）；若补齐后双产物齐且阶段链已死，由此处代为推进下一阶段。 */
  retryRacer(raceId: string, role: RaceRole): void {
    applyRaceRetryRacer(this.roleHost, raceId, role);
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
      void this.runRebuttal(g);
    } else if (g.stage === 'rebuttal' && this.stageComplete(g, 'rebuttal')) {
      void this.runJudging(g);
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
    this.settleStageTimer(g);
    this.tracker.beginStage(g);
    if (!this.commitTransition(g, { type: 'planning.restart' }).changed) return;
    void this.safe(g.id, () => this.runPlanning(g));
  }

  /** 角色会话是否仍在飞（统一委托 RoleTurnRunner 持有判断）。 */
  private isRoleSessionBusy(sessionId: string | undefined): boolean {
    return this.roleRunner.isSessionBusy(sessionId);
  }

  /** 单角色停止：只中止该角色当前回合，**不终止整场赛马**（与 {@link cancel} 严格区分）。
   *
   *  委托 {@link RoleTurnRunner.abortRoleTurn}（`'user-stop'` 模式）：空闲 `bg-drain` 时
   *  仅摘挂起并结算 cancelled，绝不误发 `adapter.cancel`；若无 runner 在飞尝试但宿主仍忙，
   *  保底落手动停止横幅。 */
  stopRole(raceId: string, role: RaceRole): boolean {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'stopRole', role }).ok) return false;
    if (role === 'builder' || role === 'auditor') {
      this.interruptTakeovers.delete(`${raceId}:${role}`);
    }
    const res = this.roleRunner.abortRoleTurn(raceId, role, 'user-stop');
    if (!res.stopped) return false;
    if (!res.hadActiveAttempt && !g.interrupted && !this.runtimeOf(g.id).chainActive && g.stage !== 'done') {
      const text = L(
        '已手动停止该角色回合，可重试当前阶段（可先调整角色配置）',
        'Role turn stopped manually — retry the current stage (optionally adjust the role config first)',
      );
      this.commitTransition(g, { type: 'halt.markInterrupted', message: text });
    }
    log.info('race', 'role turn stop requested', { raceId, role });
    return true;
  }

  /** Abort a race (best-effort): mark done; role sessions are left intact. */
  cancel(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g) return;
    this.interruptTakeovers.delete(`${raceId}:builder`);
    this.interruptTakeovers.delete(`${raceId}:auditor`);
    this.commitTransition(g, { type: 'runtime.bumpGeneration' }, { persist: false, emit: false });
    this.roleRunner.abortRaceTurns(raceId, 'supersede', { cancelIfIdle: false });
    this.finish(g, 'aborted');
  }

  /** 某会话被删除时的编排器侧级联（由 RaceManager.onSessionDeleted 接线调用）。 */
  dropSession(sessionId: string): void {
    if (!sessionId) return;
    this.roleRunner.abortSessionTurns(sessionId);
    let dropped = 0;
    for (const g of this.groups.values()) {
      for (const role of [...RACE_ROLES, 'preJudge'] as const) {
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
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'overrideAudit' }).ok) return;
    const outcome = raceOutcome(g);
    for (const role of ['builder', 'auditor'] as const) {
      this.roleRunner.abortRoleTurn(raceId, role, 'supersede', { cancelIfIdle: false });
    }
    this.settleStageTimer(g);
    this.tracker.beginStage(g);
    log.info('race', 'audit overridden by user', { raceId, from: outcome ?? 'running' });
    this.commitTransition(g, { type: 'audit.override' });
  }

  private stale(g: RaceGroup, myGen: number): boolean {
    return g.stage === 'done' || this.generationOf(g.id) !== myGen;
  }

  private busyStageSession(g: RaceGroup): boolean {
    const map: Partial<Record<RaceStage, readonly (string | undefined)[]>> = {
      planning: this.racersOf(g).map((r) => g.sessions[r]),
      rebuttal: this.racersOf(g).map((r) => g.sessions[r]),
      judging: [g.sessions.judge, g.sessions.preJudge],
      building: [g.sessions.builder],
      auditing: [g.sessions.auditor],
      repairing: [g.sessions.builder, g.sessions.auditor],
    };
    return (map[g.stage] ?? []).some((sid) => Boolean(sid && this.isRoleSessionBusy(sid)));
  }

  /**
   * 重启后继续被打断的赛马：重跑当前阶段（复用已有角色会话，
   * ensureRuntime 会自动复活引擎进程）。judging 纯等待态无需重跑，
   * 仅重发事件让 UI 对齐。由用户手动触发，不自动（防重启风暴）。
   */
  resume(raceId: string, opts?: { forceTakeover?: boolean }): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'resume' }).ok) return;
    const forceTakeover = Boolean(opts?.forceTakeover);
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
    if (!forceTakeover && (this.runtimeOf(raceId).resuming || g.preparingRoles?.length)) {
      this.commitTransition(g, { type: 'resume.clearInterrupted', clearError: false });
      return;
    }
    // 链已脱离但当前阶段角色会话仍在引擎侧真实运行/等 drain：
    // 绝不清实时计时窗再撞 AUTOMATED_PROMPT_BLOCKED，而是保留 interrupted 并提示先停止该角色。
    if (!forceTakeover && this.busyStageSession(g)) {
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
    if (clearedBanner && (g.stage === 'planning' || g.stage === 'judging' || g.stage === 'repairing')) {
      // 不经 setStage() 进入的阶段恢复需复播 stage，确保桌面端清本地 errors 并触发远端同步。
      this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
    }
    void this.safe(raceId, async () => {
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
          if (g.finalPlan && g.annotations.length >= g.finalPlanVersion) {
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
          // 此时重跑执行者会白烧一轮：直接进重审。
          const entry = this.openRepairRound(g);
          if (entry) {
            const decision = await this.runRepairTurn(g, entry);
            if (this.stale(g, resumeGen)) return;
            if (decision.rejectedAll) this.stopForHuman(g);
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
  }

  // ------------------------------------------------------------- stages

  private async runPlanning(g: RaceGroup): Promise<void> {
    this.commitTransition(g, { type: 'runtime.setChainActive', active: true }, { persist: false, emit: false });
    // 开局统一预检（首个 prompt 发出前）：cache-only，失败/无锁直接起跑。
    const myGen = this.generationOf(g.id);
    const racers = this.racersOf(g);
    const ids = await Promise.all(racers.map((r) => this.ensureRole(g, r)));
    // 逐选手落盘：一方失败/被中止不影响其余产物，重试只补跑缺失方。
    const failures = await this.settleRacers(
      racers.map((r, i) => this.runRacerTurn(g, r, ids[i]!, this.planKeyOf(r), this.racerStagePrompt(g, r), g.attachments)),
    );
    // 重跑规划已开新代 → 本链是旧代尸变，静默退出（新链自行推进）。
    if (this.generationOf(g.id) !== myGen) return;
    // 泳道级重试可能已并行补齐产物 —— 产物齐就静默推进，不报旧错。
    if (!this.stageComplete(g, 'plan')) {
      // 缺产物的选手正被泳道级重试补跑 → 链让位退出（删存活标记，
      // 使重试收尾时接棒推进），不把上一回合的旧错抛成新横幅。
      const retryingRoles = this.runtimeOf(g.id).retryingRoles;
      const pendingRetry = this.racersOf(g).some(
        (r) => !g.artifacts?.[this.planKeyOf(r)] && retryingRoles.includes(r),
      );
      if (pendingRetry) {
        this.commitTransition(g, { type: 'runtime.setChainActive', active: false }, { persist: false, emit: false });
        return;
      }
      // 重试恰在两次检查的缝隙间完成 → 复查一次再决定抛错。
      if (this.stageComplete(g, 'plan')) {
        await this.runRebuttal(g);
        return;
      }
      const defaultErr = g.roles.racerC ? L('三规划未完成', 'Triple planning incomplete') : L('双规划未完成', 'Dual planning incomplete');
      throw new Error(failures.join('；') || defaultErr);
    }
    await this.runRebuttal(g);
  }

  private async runRebuttal(g: RaceGroup): Promise<void> {
    this.setStage(g, 'rebuttal');
    this.commitTransition(g, { type: 'runtime.setChainActive', active: true }, { persist: false, emit: false });
    const myGen = this.generationOf(g.id);
    const racers = this.racersOf(g);
    const ids = await Promise.all(racers.map((r) => this.ensureRole(g, r)));
    const failures = await this.settleRacers(
      racers.map((r, i) => this.runRacerTurn(g, r, ids[i]!, this.rebutKeyOf(r), this.racerStagePrompt(g, r))),
    );
    if (this.generationOf(g.id) !== myGen) return; // 旧代链静默退出
    if (!this.stageComplete(g, 'rebuttal')) {
      const retryingRoles = this.runtimeOf(g.id).retryingRoles;
      const pendingRetry = this.racersOf(g).some(
        (r) => !g.artifacts?.[this.rebutKeyOf(r)] && retryingRoles.includes(r),
      );
      if (pendingRetry) {
        this.commitTransition(g, { type: 'runtime.setChainActive', active: false }, { persist: false, emit: false });
        return;
      }
      if (this.stageComplete(g, 'rebuttal')) {
        await this.runJudging(g);
        return;
      }
      throw new Error(failures.join('；') || L('交叉反驳未完成', 'Cross-rebuttal incomplete'));
    }
    await this.runJudging(g);
  }

  /** 当前阶段下该选手的回合提示词（规划/反驳共用，含只读护栏）。 */
  private racerStagePrompt(g: RaceGroup, role: RacerRole): string {
    const art = g.artifacts ?? {};
    const cfg = g.roles[role]!;
    if (g.stage === 'rebuttal') {
      const own = art[this.planKeyOf(role)] ?? '';
      const opponents = this.racersOf(g)
        .filter((o) => o !== role)
        .map((o) => ({ label: this.racerLetter(o), plan: art[this.planKeyOf(o)] ?? '' }));
      return withGuard(rebuttalPrompt(own, opponents), this.needsGuard(role, cfg));
    }
    // 从对话中发起时可携带用户摘录 —— 仅作背景资料注入规划回合。
    // 分发面（选手/裁判/初审收，执行与审计不收）见 taskWithSeed 的契约说明。
    return withGuard(planPrompt(taskWithRaceContext(g)), this.needsGuard(role, cfg));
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
    // 阶段链活着 → 由它自己收尾（stageComplete 已按新参赛集判定）；
    // 链已死（错误横幅态）且剩余产物齐 → 代为推进，与泳道级重试同款。
    if (this.runtimeOf(g.id).chainActive) {
      // 链还活着：此前挂着的错误/打断横幅必然是被剔者（或其泳道重试）留下的旧账 ——
      // 剔除就是对它的处置，横幅继续挂着会表现为「剔除后仍提示赛马失败」。
      // 若剩余选手真有失败，链收尾时会重新抛出并落新横幅，不会丢失真实错误。
      this.clearInterrupted(g);
      return;
    }
    if (g.stage === 'planning' && this.stageComplete(g, 'plan')) {
      void this.safe(g.id, () => this.runRebuttal(g));
    } else if (g.stage === 'rebuttal' && this.stageComplete(g, 'rebuttal')) {
      void this.safe(g.id, () => this.runJudging(g));
    }
  }

  /** ✂ 剔除选手后的参赛下限检查由前端按钮可见性兼顾；此处为最终门禁。 */
  private async runRacerTurn(
    g: RaceGroup,
    role: RacerRole,
    sessionId: string,
    key: keyof RaceArtifacts,
    text: string,
    attachments?: string[],
  ): Promise<void> {
    if (g.artifacts?.[key]) return;
    const cfg = g.roles[role];
    if (!cfg) return;
    const myGen = this.generationOf(g.id);
    let out: string;
    try {
      // 自动重试发「继续」断点续跑而非重发整段指令：选手阶段提示词还在
      // 引擎会话里，模型侧瞬时错接着断点干即可。
      out = await this.runTurnWithRetry(g, role, sessionId, text, cfg, continuePrompt(), attachments);
    } catch (err) {
      // 回合进行中被剔除，或被主动打断（剔除唤醒/重跑规划叫停）
      // → 都是预期内，静默退场不上浮（新代链/推进者会接管）。
      const msg = err instanceof Error ? err.message : String(err);
      if (g.eliminated?.includes(role) || msg.includes('superseded')) return;
      throw err;
    }
    if (!out.trim()) {
      // 慢热引擎的收尾 flush 可能晚于交卷判定（turn.ended + 静默窗）——
      // 空产物先宽限复读再判异常，避免「只是慢」被误报成「未产出内容」。
      for (let recheck = 0; recheck < 2 && !out.trim(); recheck++) {
        await this.sleepMs(this.emptyTextRetryDelayMs);
        if (g.eliminated?.includes(role)) return; // 宽限期间被剔除 → 静默退场
        out = this.host.transcript(sessionId);
      }
      if (!out.trim()) {
        if (g.eliminated?.includes(role)) return;
        throw new Error(L(
          `${this.racerLabel(role)} 未产出内容（回合异常），可重试当前阶段（可先调整其引擎/模型）`,
          `${this.racerLabel(role)} produced no output (abnormal turn) — retry the current stage (optionally adjust its engine/model first)`,
        ));
      }
    }
    // 即使刚被剔除也照常落盘（数据只增不减）：racersOf 已不含它，
    // 产物不会进裁判输入，仅作历史可查。
    this.commitTransition(g, { type: 'racer.artifactStored', key, value: out }, { generation: myGen });
  }

  /** 等各方都收尾（健康选手不被其它选手的失败中断），返回失败信息。 */
  private async settleRacers(turns: Promise<void>[]): Promise<string[]> {
    const results = await Promise.allSettled(turns);
    return results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((f) => (f.reason instanceof Error ? f.reason.message : String(f.reason)));
  }

  // ------------------------------------------------- racer set helpers

  /** 本场参赛选手（A/B 必有；C 仅在发起时启用才存在；剔除者退场）。 */
  private racersOf(g: RaceGroup): RacerRole[] {
    return RACER_ROLES.filter((r) => !!g.roles[r] && !g.eliminated?.includes(r));
  }

  private planKeyOf(r: RacerRole): 'planA' | 'planB' | 'planC' {
    return r === 'racerA' ? 'planA' : r === 'racerB' ? 'planB' : 'planC';
  }

  private rebutKeyOf(r: RacerRole): 'rebuttalA' | 'rebuttalB' | 'rebuttalC' {
    return r === 'racerA' ? 'rebuttalA' : r === 'racerB' ? 'rebuttalB' : 'rebuttalC';
  }

  private racerLetter(r: RacerRole): string {
    return r === 'racerA' ? 'A' : r === 'racerB' ? 'B' : 'C';
  }

  private racerLabel(r: RacerRole): string {
    return L(`选手 ${this.racerLetter(r)}`, `Racer ${this.racerLetter(r)}`);
  }

  /** 本阶段产物是否已齐（所有参赛选手都落盘）。 */
  private stageComplete(g: RaceGroup, kind: 'plan' | 'rebuttal'): boolean {
    const art = g.artifacts ?? {};
    return this.racersOf(g).every((r) => !!art[kind === 'plan' ? this.planKeyOf(r) : this.rebutKeyOf(r)]);
  }

  private async runJudging(g: RaceGroup): Promise<void> {
    this.commitTransition(g, { type: 'runtime.setChainActive', active: false }, { persist: false, emit: false });
    this.setStage(g, 'judging');
    // 只预热裁判会话，不出方案 —— 等用户先选定采纳策略（adoptStrategy），
    // 再按策略 + 评语产出最终方案；之后进入批注/修订循环直到定稿。
    await this.ensureRole(g, 'judge');

    // designate 模式：赛前已预置采纳策略，跳过 AI 初审和人工选择，直接走裁判出方案。
    if (g.preJudgeMode === 'designate' && g.designateStrategy && !g.adopt) {
      log.info('race', 'designate mode: auto-adopting preset strategy', {
        raceId: g.id, strategy: g.designateStrategy,
      });
      // 必须 emit：渲染层据此乐观设置 adopt 切出 4 选 1 界面（adoptStrategy 本身不广播）。
      this.host.emit(g.id, { type: 'race.preJudgeAutoAdopted', strategy: g.designateStrategy });
      this.adoptStrategy(g.id, g.designateStrategy, g.designateComment);
      return;
    }

    // AI 初审：在用户选策略前由 AI 评审并给出推荐（suggest/auto 模式）。
    // 失败/降级不阻塞 —— 纯人工 4 选 1 始终可用。
    if ((g.preJudgeMode === 'suggest' || g.preJudgeMode === 'auto') && !g.preJudgeRecommendation && !g.adopt) {
      await this.runPreJudge(g);
    }
  }

  /**
   * ★ AI 初审 —— 在裁判选策略前，由 AI 评审各方方案并给出推荐策略 + 理由。
   *  独立于裁判会话（避免污染裁判上下文），优先用初审专属配置，旧数据回落裁判配置。
   *  - suggest 模式：产出推荐后 emit 事件，等用户一键采纳或自己改
   *  - auto 模式：产出推荐后自动采纳 → runFuse → autoFinalize
   *  失败/超时/解析失败 → emit preJudgeUnavailable 降级为纯人工，不阻塞。
   */
  private async runPreJudge(g: RaceGroup): Promise<void> {
    if (g.preJudgeRecommendation || g.adopt) return; // 已有推荐或已采纳 → 跳过
    const myGen = this.generationOf(g.id);
    if (!this.commitTransition(g, { type: 'preJudge.reviewing' }).changed) return;
    const { configRole, cfg } = this.preJudgeConfig(g);
    const sessionId = await this.ensurePreJudgeSession(g);
    log.info('race', 'pre-judge config resolved', {
      raceId: g.id,
      role: 'preJudge',
      configRole,
      sessionId,
      engine: cfg.engine,
      modelId: cfg.modelId || 'engine-default',
      effort: cfg.effort || 'engine-current',
    });
    const art = g.artifacts ?? {};
    const racers = this.racersOf(g).map((r) => ({
      label: this.racerLetter(r),
      plan: art[this.planKeyOf(r)] ?? '',
      rebuttal: art[this.rebutKeyOf(r)] ?? '',
    }));
    let out: string;
    try {
      out = await this.runTurnWithRetry(
        g,
        'preJudge',
        sessionId,
        withGuard(
          preJudgePrompt(taskWithRaceContext(g), racers, (g.eliminated ?? []).map((r) => this.racerLetter(r))),
          this.needsGuard('preJudge', cfg),
        ),
        cfg,
        continuePrompt(),
      );
    } catch (err) {
      this.fallBackFromPreJudge(g, err instanceof Error ? err.message : String(err), myGen);
      return;
    }
    const parsed = parsePreJudgeRecommendation(out);
    if (!parsed) {
      this.fallBackFromPreJudge(g, L('AI 初审输出无法解析', 'AI pre-judge output unparseable'), myGen);
      return;
    }
    const recRes = this.commitTransition(g, { type: 'preJudge.recommend', recommendation: parsed }, { generation: myGen });
    if (!recRes.changed) return;
    // auto 模式：自动采纳 → runFuse → autoFinalize（链式推进）。
    if (g.preJudgeMode === 'auto') {
      this.host.emit(g.id, { type: 'race.preJudgeAutoAdopted', strategy: parsed.strategy });
      this.adoptStrategy(g.id, parsed.strategy);
    }
    // suggest 模式：等用户在 UI 上点"采纳"或自己改。
  }

  /** AI 初审失败/降级：记日志、emit 事件、不阻塞（回到纯人工 4 选 1）。 */
  private fallBackFromPreJudge(g: RaceGroup, reason: string, myGen?: number): void {
    this.commitTransition(
      g,
      { type: 'preJudge.fallback', reason },
      myGen !== undefined ? { generation: myGen } : {},
    );
    log.warn('race', 'pre-judge unavailable, falling back to manual', {
      raceId: g.id,
      role: 'preJudge',
      sessionId: g.sessions.preJudge,
      reason,
    });
  }

  private preJudgeConfig(g: RaceGroup): { configRole: 'preJudge' | 'judge'; cfg: RaceRoleConfig } {
    const configRole = g.roles.preJudge ? 'preJudge' : 'judge';
    const cfg = g.roles[configRole];
    if (!cfg) throw new Error(L('裁判角色未配置', 'Judge role not configured'));
    return { configRole, cfg };
  }

  /** 确保 AI 初审会话存在（独立于裁判会话，避免上下文污染）。
   *  优先使用 preJudge 专属配置；旧数据无 preJudge 配置时 fallback 到 judge。 */
  private async ensurePreJudgeSession(g: RaceGroup): Promise<string> {
    const existing = g.sessions.preJudge;
    // 存活校验（同 ensureRole）：缓存的 id 可能已被外部删除，复用会抛
    // `unknown session` 并让初审链永久报错。
    if (existing && (this.host.isSessionAlive?.(existing) ?? true)) return existing;
    if (existing) {
      log.warn('race', 'preJudge session gone; respawning', { raceId: g.id, sessionId: existing });
      this.commitTransition(g, { type: 'role.sessionUnlinked', role: 'preJudge', expectedSessionId: existing });
    }
    const { cfg } = this.preJudgeConfig(g);
    const myGen = this.generationOf(g.id);
    const id = await this.host.spawn({
      role: 'preJudge',
      engine: cfg.engine,
      cwd: g.cwd,
      modelId: cfg.modelId,
      ...resolveRoleMode('preJudge', cfg),
      title: roleSessionTitle('preJudge', g.prompt),
      raceId: g.id,
      // 家族挂接：角色会话是宿主对话的后代 —— 家族时间戳冒泡据此把
      // 赛马进行中的宿主行顶到「最近更新」前列。
      parentSessionId: g.parentSessionId,
    });
    this.commitTransition(g, { type: 'role.sessionAssigned', role: 'preJudge', sessionId: id }, { generation: myGen });
    return id;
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
      if (
        !g.pendingSteers?.builder?.some((i) => i.sessionId === sessionId && i.id === messageId) &&
        !g.pendingSteers?.auditor?.some((i) => i.sessionId === sessionId && i.id === messageId)
      ) {
        continue;
      }
      this.commitTransition(g, { type: 'runtime.steerConsumed', sessionId, messageId }, { persist: false });
    }
  }

  onSteerReturned(sessionId: string, messageId: string, reason: RacePendingSteerReturnReason): void {
    if (!sessionId || !messageId) return;
    for (const g of this.groups.values()) {
      if (
        !g.pendingSteers?.builder?.some((i) => i.sessionId === sessionId && i.id === messageId && i.status === 'accepted') &&
        !g.pendingSteers?.auditor?.some((i) => i.sessionId === sessionId && i.id === messageId && i.status === 'accepted')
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
  private async runSteerableTurn(params: {
    g: RaceGroup;
    role: RaceSteerableRole;
    stage: 'building' | 'repairing' | 'auditing';
    sessionId: string;
    cfg: RaceRoleConfig;
    initialPrompt: string;
    retryPrompt: string;
    myGen: number;
    echoMessageId?: string;
    onFirstDispatchBlocked?: () => void;
  }): Promise<string> {
    const { g, role, stage, sessionId, cfg, retryPrompt, myGen } = params;
    let promptText = params.initialPrompt;
    let attachments: string[] | undefined;
    let echoId = params.echoMessageId;
    let isFirst = true;
    let activeQueued: RacePendingSteer[] | undefined;
    let lastOut = '';
    for (;;) {
      let interruptedForTakeover = false;
      try {
        lastOut = await this.runTurnWithRetry(g, role, sessionId, promptText, cfg, retryPrompt, attachments, echoId);
      } catch (err) {
        if (isFirst && err instanceof Error && err.message.includes(AUTOMATED_PROMPT_BLOCKED)) {
          params.onFirstDispatchBlocked?.();
        }
        if (
          activeQueued?.length &&
          (isNotDeliveredError(err) || (err instanceof Error && err.message.includes(AUTOMATED_PROMPT_BLOCKED)))
        ) {
          for (const item of activeQueued) {
            this.commitTransition(
              g,
              {
                type: 'runtime.steerAccepted',
                role,
                item: {
                  ...item,
                  status: 'returned',
                  returnReason: 'halted',
                  elapsedMs: Math.max(0, this.nowMs() - item.createdAt),
                },
              },
              { persist: false },
            );
          }
        }
        if (
          !this.stale(g, myGen) &&
          err instanceof RaceControlError &&
          err.kind === 'user-abort' &&
          this.consumeInterruptTakeover(g.id, role, sessionId)
        ) {
          interruptedForTakeover = true;
        } else {
          this.consumeInterruptTakeover(g.id, role, sessionId);
          throw err;
        }
      }
      isFirst = false;
      echoId = undefined;
      activeQueued = undefined;
      if (this.stale(g, myGen)) return lastOut;
      const hadInterrupt = interruptedForTakeover || this.consumeInterruptTakeover(g.id, role, sessionId);
      const queued = this.dequeueAfterTurnSteers(g, role, sessionId);
      if (queued.length === 0) {
        if (interruptedForTakeover) {
          throw new RaceControlError(
            'user-abort',
            L(
              '已手动停止该角色回合，可重试当前阶段（可先调整角色配置）',
              'Role turn stopped manually — retry the current stage (optionally adjust the role config first)',
            ),
          );
        }
        return lastOut;
      }
      activeQueued = queued;
      const followText = followUpTurnPrompt(role, stage, queued, { interrupted: hadInterrupt });
      promptText = role === 'auditor' ? withGuard(followText, this.needsGuard('auditor', cfg)) : followText;
      const mergedAtts = queued.flatMap((q) => q.attachments ?? []);
      attachments = mergedAtts.length ? mergedAtts : undefined;
    }
  }

  private async collectBuilderHandoff(
    g: RaceGroup,
    builderId: string,
    stage: 'building' | 'repairing',
    myGen: number,
  ): Promise<BuilderHandoffContext | undefined> {
    const priorIds = this.builderSessionIdsOf(g).filter((sid) => sid !== builderId);
    const note = g.builderHandoff?.stage === stage ? g.builderHandoff : undefined;
    const userNotes = g.stageNotes?.builder?.map((n) => n.text).filter(Boolean);
    if (!priorIds.length && !note && !userNotes?.length) return undefined;
    let changesDigest: string | undefined;
    if (priorIds.length) {
      try {
        const digest = await this.builderChangesDigest(g, builderId);
        if (digest.trim()) changesDigest = digest;
      } catch (err) {
        log.warn('race', 'failed to collect prior builder changes digest for handoff', { raceId: g.id, builderId, stage }, err);
      }
      if (this.stale(g, myGen)) return undefined;
    }
    let lastProgress = note?.lastProgress;
    if (!lastProgress && priorIds.length) {
      try {
        lastProgress = clipTailText(this.host.transcript(priorIds[priorIds.length - 1]!), 1500);
      } catch {
        lastProgress = undefined;
      }
    }
    return {
      reason: note?.reason,
      changesDigest,
      errorSummary: note?.errorSummary,
      lastProgress,
      userNotes,
    };
  }

  private async runBuilding(g: RaceGroup): Promise<void> {
    const myGen = this.generationOf(g.id);
    this.setStage(g, 'building');
    const builderId = await this.ensureRole(g, 'builder');
    if (this.stale(g, myGen)) return;
    const cfg = g.roles.builder;
    const resuming = g.buildingStartedFor === builderId;
    const handoff = resuming ? undefined : await this.collectBuilderHandoff(g, builderId, 'building', myGen);
    if (this.stale(g, myGen)) return;
    this.commitTransition(g, { type: 'building.markStarted', sessionId: builderId }, { generation: myGen });
    await this.runSteerableTurn({
      g,
      role: 'builder',
      stage: 'building',
      sessionId: builderId,
      cfg,
      initialPrompt: resuming ? continueBuildPrompt() : builderPrompt(g.finalPlan ?? '', handoff),
      retryPrompt: continueBuildPrompt(),
      myGen,
      onFirstDispatchBlocked: () => {
        if (!resuming) {
          this.commitTransition(g, { type: 'building.rollbackStarted', sessionId: builderId }, { persist: false, emit: false });
        }
      },
    });
    if (this.stale(g, myGen)) return;
    this.commitTransition(g, { type: 'role.consumeHandoff' }, { generation: myGen });
    await this.runAuditing(g);
  }

  /** 本场赛马历任 builder 会话 id（按上场先后去重，含修复/审计期换配置退役的前任）。 */
  private builderSessionIdsOf(g: RaceGroup): string[] {
    const ids: string[] = [];
    for (const sid of g.builderSessions ?? []) {
      if (sid && !ids.includes(sid)) ids.push(sid);
    }
    if (g.sessions.builder && !ids.includes(g.sessions.builder)) {
      ids.push(g.sessions.builder);
    }
    return ids;
  }

  /** 汇总历任 builder 的改动摘要（单会话直走 changesDigest 保持测试与性能同口径；多会话优先走 changesDigestMany）。 */
  private async builderChangesDigest(g: RaceGroup, excludeSessionId?: string): Promise<string> {
    const ids = this.builderSessionIdsOf(g).filter((sid) => sid !== excludeSessionId);
    if (ids.length === 0) return '';
    if (ids.length === 1) return this.host.changesDigest(ids[0]!);
    if (this.host.changesDigestMany) return this.host.changesDigestMany(ids);
    const parts = (await Promise.all(ids.map((sid) => this.host.changesDigest(sid))))
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.join('\n');
  }

  /** 跑一轮审计。`auditAttempt` 是本轮审计的尝试序号（含首次）：审计员未产出
   *  可执行裁决时**整体重审**（复用同一审计会话）而不是拿空条目去修复。
   *
   *  取舍：重审保留该会话已有的核查上下文（它可能已读完 diff、只差收尾），
   *  比重开白纸会话省一整轮「重新读代码」的成本；代价是上下文更满，二次收笔
   *  概率略高 —— 故上限只给 2 次，之后交人工并明示「可更换审计角色」。 */
  private async runAuditing(g: RaceGroup, auditAttempt = 1): Promise<void> {
    const myGen = this.generationOf(g.id);
    this.setStage(g, 'auditing');
    let digest = '';
    let auditorId = '';
    this.setRolePreparing(g, 'auditor', true);
    try {
      digest = await this.builderChangesDigest(g);
      if (this.stale(g, myGen)) return;
      if (!digest.trim()) {
        // 执行者用 shell 写文件没有 fileChange 事件，归属靠回合末影子快照扫描
        // （有耗时），先宽限一拍再取一次，避免把采集延迟误当成未实施。
        log.info('race', 'empty changes digest before audit; rechecking after a settle window', { raceId: g.id });
        await this.sleepMs(this.auditEmptyDiffRecheckMs);
        if (this.stale(g, myGen)) return;
        digest = await this.builderChangesDigest(g);
        if (this.stale(g, myGen)) return;
      }
      auditorId = await this.ensureRole(g, 'auditor');
      if (this.stale(g, myGen)) return;
    } finally {
      if (!this.stale(g, myGen)) this.setRolePreparing(g, 'auditor', false);
    }
    const cfg = g.roles.auditor;
    const auditorNotes = g.stageNotes?.auditor?.map((n) => n.text).filter(Boolean);
    const out = await this.runSteerableTurn({
      g,
      role: 'auditor',
      stage: 'auditing',
      sessionId: auditorId,
      cfg,
      initialPrompt: withGuard(
        auditPrompt(g.finalPlan ?? '', digest, auditorNotes?.length ? { userNotes: auditorNotes } : undefined),
        this.needsGuard('auditor', cfg),
      ),
      retryPrompt: continuePrompt(),
      myGen,
    });
    if (this.stale(g, myGen)) return;
    const parsedVerdict = parseAuditVerdict(out);
    const emptyDeliveryPass = parsedVerdict.passed && !digest.trim();
    if (emptyDeliveryPass) {
      log.warn('race', 'empty delivery audit pass rejected', { raceId: g.id, attempt: auditAttempt });
    }
    const verdict = emptyDeliveryPass
      ? {
          passed: false,
          issues: [L(
            '执行阶段未产生任何文件改动，不能认定最终方案已实施；请完成方案要求的改动，或明确说明无需改动的理由。',
            'The builder produced no file changes, so the final plan cannot be considered implemented. Complete the required changes or explain why no changes are necessary.',
          )],
          body: [
            L(
              '系统已驳回审计员的 PASS：执行阶段两次核对均无文件改动，不能认定最终方案已实施。',
              'The system rejected the auditor PASS: two checks found no file changes, so the final plan cannot be considered implemented.',
            ),
            parsedVerdict.body,
          ].filter(Boolean).join('\n\n'),
          hasVerdict: true,
        }
      : parsedVerdict;
    // 可执行性闸：passed，或 FAIL 且带编号条目。二者皆无 = 审计员没交卷
    // （正文中途收笔，无 VERDICT 行且无可修条目）——此时 passed=false 与
    // issues=[] 都是解析缺省值而非结论。旧实现直接把它当 FAIL 落盘并
    // runRepair([])，生成零条目修复指令烧掉一个修复配额（2026-08-19 事故：
    // 最后一轮配额被空转消耗，审计发现的真问题再无轮次可修）。
    const actionable = verdict.passed || verdict.issues.length > 0;
    if (!actionable) {
      const reason = verdict.hasVerdict
        ? L('审计员给出了 FAIL 但未列出任何必须修复的问题', 'Auditor returned FAIL without listing any must-fix issue')
        : L('审计员未输出裁决行（疑似中途收笔）', 'Auditor produced no VERDICT line (likely stopped mid-check)');
      log.warn('race', 'audit verdict not actionable', {
        raceId: g.id,
        attempt: auditAttempt,
        hasVerdict: verdict.hasVerdict,
        bodyChars: verdict.body.length,
      });
      if (auditAttempt < MAX_AUDIT_ATTEMPTS) {
        // 重审：不落 g.audit、不发 race.audit、不推进阶段、不消耗 repairRound。
        return this.runAuditing(g, auditAttempt + 1);
      }
      throw new RaceControlError(
        'audit-stalled',
        L(
          `${reason}，连续 ${auditAttempt} 次未产出可执行裁决，已停下等你处理（可调整/更换审计角色后点「重试当前阶段」）`,
          `${reason}; no actionable verdict after ${auditAttempt} attempts — stopped for manual review (adjust or replace the auditor role, then retry the current stage)`,
        ),
      );
    }
    // 显式挑字段：hasVerdict 是解析期元信息，不进持久化的审计结论（同时回填未收笔修复轮次重审结果）。
    const audit: RaceAuditResult = { passed: verdict.passed, issues: verdict.issues, body: verdict.body };
    const res = this.commitTransition(g, { type: 'audit.record', audit }, { generation: myGen });
    if (!res.changed) return;
    if (verdict.passed) return this.finish(g, 'delivered');
    if (g.repairRound >= g.maxRepairRounds) return this.finish(g, 'undelivered');
    await this.runRepair(g, audit);
  }

  /** 一轮修复回环：开台账 → 执行者表态修复 → 重审。
   *  `trigger` 是打回本轮的审计结论（存进台账，回看时作为「本轮为什么被退回」）。 */
  private async runRepair(g: RaceGroup, trigger: RaceAuditResult): Promise<void> {
    const myGen = this.generationOf(g.id);
    this.settleStageTimer(g);
    log.info('race', 'stage transition', { raceId: g.id, from: g.stage, to: 'repairing', repairRound: g.repairRound + 1 });
    this.tracker.beginStage(g);
    const openRes = this.commitTransition(
      g,
      { type: 'repair.openRound', trigger, startedAt: this.nowMs() },
      { generation: myGen },
    );
    if (!openRes.changed) return;
    const entry = g.repairHistory?.[g.repairHistory.length - 1];
    if (!entry) return;
    const decision = await this.runRepairTurn(g, entry, myGen);
    if (this.stale(g, myGen)) return;
    if (decision.rejectedAll) this.stopForHuman(g);
    await this.runAuditing(g);
  }

  /** 单独跑一轮 Builder 修复（不重复 +1 repairRound）：resume/换配置重试
   *  同一轮修复时使用；执行者必须表态，全部拒绝时由调用方停止回合。
   *  台账 entry 通过 reducer 不可变更新并即时外发。 */
  private async runRepairTurn(
    g: RaceGroup,
    entry: RaceRepairRound,
    myGen = this.generationOf(g.id),
  ): Promise<{ rejectedAll: boolean; decision?: RaceRepairDecision }> {
    const builderId = await this.ensureRole(g, 'builder');
    if (this.stale(g, myGen)) return { rejectedAll: false };
    const cfg = g.roles.builder;
    // 回显气泡 id 预生成并交给 host：回看据此把本轮修复切出来（只传首试，
    // 重试改发「↻ 已按相同指令重试」标记，不该复用同一 id —— 消息 id 在
    // 主进程按 put 折叠，同 id 二次到达会落成两条同 id 消息）。
    const echoId = this.nextId();
    // 与 building 同口径：本轮修复指令已发给**这个**会话（中断恢复）→ 发
    // 「从中断点继续」，而不是把整份问题清单再发一遍让执行者从头再修一遍。
    const round = entry.round;
    const triggerIssues = entry.trigger.issues;
    const resuming = entry.builderStartedFor === builderId && entry.decision !== 'reject_all';
    const finalPlan = g.finalPlan?.trim() ? g.finalPlan : undefined;
    // 修复期换了新执行者（或空白会话）时，该会话从未见过【最终方案】，必须附带方案、
    // 前任改动摘要、退场简报与用户补充约束；沿用原会话则跳过方案正文避免重复灌上下文。
    const needsPlanHandoff = !resuming && !g.builderPlanSessions?.includes(builderId) && Boolean(finalPlan);
    const handoff = needsPlanHandoff ? await this.collectBuilderHandoff(g, builderId, 'repairing', myGen) : undefined;
    if (this.stale(g, myGen)) return { rejectedAll: false };
    this.commitTransition(
      g,
      {
        type: 'repair.startTurn',
        round,
        builderMessageId: echoId,
        builderSessionId: builderId,
        ...(needsPlanHandoff ? { deliveredPlan: true } : {}),
      },
      { generation: myGen },
    );
    const promptText = resuming
      ? continueBuildPrompt()
      : repairPrompt(triggerIssues, {
          ...(needsPlanHandoff ? { finalPlan, changesDigest: handoff?.changesDigest, handoff } : {}),
          ...(entry.trigger.body?.trim() ? { auditBody: entry.trigger.body } : {}),
        });
    const out = await this.runSteerableTurn({
      g,
      role: 'builder',
      stage: 'repairing',
      sessionId: builderId,
      cfg,
      initialPrompt: promptText,
      retryPrompt: continueBuildPrompt(),
      myGen,
      echoMessageId: echoId,
      onFirstDispatchBlocked: () => {
        if (!resuming) {
          this.commitTransition(
            g,
            {
              type: 'repair.rollbackStart',
              round,
              builderSessionId: builderId,
              ...(needsPlanHandoff ? { rollbackPlan: true } : {}),
            },
            { persist: false, emit: false },
          );
        }
      },
    });
    if (this.stale(g, myGen)) return { rejectedAll: false };
    this.commitTransition(g, { type: 'role.consumeHandoff' }, { generation: myGen });
    const parsed = parseRepairDecision(out);
    this.commitTransition(
      g,
      { type: 'repair.finishTurn', round, decision: parsed.decision, endedAt: this.nowMs() },
      { generation: myGen },
    );
    return parsed;
  }

  /** 当前尚未收笔的修复轮次（恢复用）：有台账取末项，无台账按旧持久化数据
   *  现场补一条。返回 undefined = 修复回合已收笔（accept_all / accept_partial），只差重审，
   *  不该重跑执行者；若末项为 `reject_all`（前任拒绝改文件而停等人工），换执行者或重试时
   *  必须重跑本轮修复，不能跳过执行者直接重审。 */
  private openRepairRound(g: RaceGroup): RaceRepairRound | undefined {
    const hist = g.repairHistory;
    const last = hist?.[hist.length - 1];
    if (last) return last.decision && last.decision !== 'reject_all' ? undefined : last;
    const res = this.commitTransition(g, { type: 'repair.ensureRoundFromAudit', startedAt: this.nowMs() });
    if (!res.changed) return undefined;
    return g.repairHistory?.[0];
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
  private finish(g: RaceGroup, outcome: RaceOutcome): void {
    // done 是硬终态：仅允许「修复预算耗尽未交付 (undelivered) → 人工放行 (overridden)」这一次终态翻案，
    // 其余重复 cancel / 迟到 delivered 一律幂等跳过（防用户中止被迟到回调改写或连击 cancel 覆盖 delivered）。
    if (g.stage === 'done' && !(outcome === 'overridden' && g.outcome === 'undelivered')) return;
    this.settleStageTimer(g);
    this.tracker.beginStage(g);
    log.info('race', 'stage transition', { raceId: g.id, from: g.stage, to: 'done', repairRound: g.repairRound });
    const res = this.commitTransition(g, { type: 'finish', outcome }, { emit: false });
    // 修复预算耗尽收官时停掉已解耦但仍在跑的 builder/auditor（须在状态切入 done 之后、广播 race.done 清 bgDrain 之前执行）。
    if (outcome === 'undelivered') {
      for (const role of ['builder', 'auditor'] as const) {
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

  /** Spawn a role's session, record it, and announce to the renderer. */
  private async spawnRole(g: RaceGroup, role: Exclude<RaceRole, 'preJudge'>): Promise<string> {
    const cfg = g.roles[role];
    if (!cfg) throw new Error(L(`角色未配置：${role}`, `Role not configured: ${role}`));
    const myGen = this.generationOf(g.id);
    const id = await this.host.spawn({
      role,
      engine: cfg.engine,
      cwd: g.cwd,
      modelId: cfg.modelId,
      ...resolveRoleMode(role, cfg),
      title: roleSessionTitle(role, g.prompt),
      raceId: g.id,
      // 家族挂接（同 preJudge）：角色会话是宿主对话的后代。
      parentSessionId: g.parentSessionId,
    });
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
    const role = ([...RACE_ROLES, 'preJudge'] as const).find((r) => g.sessions[r] === sessionId) ?? 'builder';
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
    try {
      await fn();
    } catch (err) {
      handleRaceChainFailure(this.roleHost, raceId, err, lane);
    }
  }
}
