import { ENGINE_LABELS, LEGACY_ENGINE_ID_OMP_RPC, type SteerCancelResult } from '@shared/types';
import { capabilityOf } from '@shared/engineCapabilities';
import {
  RACE_ROLES,
  RACER_ROLES,
  type RaceGroup,
  type RaceRole,
  type RaceRoleConfig,
  type RaceRoleConfigs,
  type RaceRoleHandoffNote,
  type RaceSendSteeringOptions,
  type RaceSteerableRole,
  type RaceSteeringDelivery,
  type RacerRole,
} from '@shared/race';
import { raceCommandAllowed, type RaceRuntimeState, type RaceTransition, type RaceTransitionResult } from '@shared/raceReducer';
import { raceRoleConfigOf } from '@shared/raceRoleState';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import { log } from '../log/logger';
import { automatedPromptBlockedDisplayText } from '../infra/automatedPromptGuard';
import {
  classifyChainFailure,
  isSupersededError,
} from './raceChainError';
import type { RoleTurnRunner } from './RoleTurnRunner';
import type { RaceSessionHost } from './RaceOrchestrator';
import { L } from '../i18n';

export interface RaceRoleSupportHost {
  readonly groups: Map<string, RaceGroup>;
  readonly host: RaceSessionHost;
  readonly roleRunner: RoleTurnRunner;
  nextId(): string;
  nowMs(): number;
  touch(g: RaceGroup): void;
  planKeyOf(r: RacerRole): 'planA' | 'planB' | 'planC';
  rebutKeyOf(r: RacerRole): 'rebuttalA' | 'rebuttalB' | 'rebuttalC';
  clearInterrupted(g: RaceGroup, emitStage?: boolean, persist?: boolean): boolean;
  commitTransition(
    g: RaceGroup,
    transition: RaceTransition,
    opts?: { persist?: boolean; emit?: boolean },
  ): RaceTransitionResult;
  runtimeOf(raceId: string): RaceRuntimeState;
  isRoleSessionBusy(sessionId: string | undefined): boolean;
  setRolePreparing(g: RaceGroup, role: RaceRole, active: boolean): void;
  ensureRole(g: RaceGroup, role: Exclude<RaceRole, 'preJudge'>): Promise<string>;
  racerStagePrompt(g: RaceGroup, r: RacerRole): string;
  runRacerTurn(
    g: RaceGroup,
    role: RacerRole,
    sessionId: string,
    key: 'planA' | 'planB' | 'planC' | 'rebuttalA' | 'rebuttalB' | 'rebuttalC',
    prompt: string,
    attachments?: string[],
  ): Promise<void>;
  advanceIfChainDead(g: RaceGroup): void;
  safe(raceId: string, fn: () => Promise<void>, lane?: RacerRole): Promise<void>;
  runFuse(g: RaceGroup): Promise<void>;
  runPreJudge(g: RaceGroup): Promise<void>;
  runRevise(g: RaceGroup, annotation: string): Promise<void>;
  resume(raceId: string, opts?: { forceTakeover?: boolean }): void;
  requestInterruptTakeover(raceId: string, role: RaceSteerableRole, sessionId: string): void;
  hasQueuedAfterTurn(raceId: string, role: RaceSteerableRole, sessionId: string, steerId?: string): boolean;
}

/** 单角色引擎归一/校验 —— 建场 / 载入 / 更新三条入口的**单一真源**：
 *  退役 id `omp-rpc` 归一为 `omp`；其余未知引擎显式拒绝（绝不猜、不静默跑错引擎）。 */
export function normalizeRaceRoleConfig(role: RaceRole, cfg: RaceRoleConfig): RaceRoleConfig {
  const engine = (cfg as { engine?: unknown }).engine;
  if (engine === LEGACY_ENGINE_ID_OMP_RPC) {
    log.warn('race', 'legacy omp-rpc engine normalized to omp', { role });
    return { ...cfg, engine: 'omp' };
  }
  if (typeof engine !== 'string' || !Object.hasOwn(ENGINE_LABELS, engine)) {
    throw new Error(
      L(`未知引擎: ${String(engine)}（角色 ${role}）`, `Unknown engine: ${String(engine)} (role ${role})`),
    );
  }
  return cfg;
}

/** 新赛马角色引擎闸口。 */
export function normalizeRaceCreateRoles(roles: RaceRoleConfigs): RaceRoleConfigs {
  const out = { ...roles };
  const index = out as unknown as Record<string, RaceRoleConfig | undefined>;
  for (const role of [...RACE_ROLES, 'preJudge'] as RaceRole[]) {
    const cfg = index[role];
    if (!cfg) continue;
    index[role] = normalizeRaceRoleConfig(role, cfg);
  }
  return out;
}

/** 重试前调整角色配置（选手 A/B/C、初审、裁判、执行者、审计）。 */
export function applyRaceUpdateRole(ctx: RaceRoleSupportHost, raceId: string, role: RaceRole, cfg: RaceRoleConfig): void {
  const g = ctx.groups.get(raceId);
  if (!g || !raceCommandAllowed(g, { type: 'updateRole', role }).ok) return;
  cfg = normalizeRaceRoleConfig(role, cfg);
  const prevCfg = raceRoleConfigOf(g.roles, role);
  if (prevCfg) {
    const locked = role === 'builder' && !!g.sessions.builder;
    const engineSwitched = cfg.engine !== prevCfg.engine;
    const mergedPreset =
      role === 'builder'
        ? locked
          ? prevCfg.agentPreset
          : sanitizeRaceRoleAgentPreset(
              role,
              cfg.engine,
              cfg.agentPreset ?? (engineSwitched ? undefined : prevCfg.agentPreset),
            )
        : undefined;
    cfg = { ...cfg, agentPreset: mergedPreset };
  }
  if (role === 'preJudge') return applyRaceUpdatePreJudge(ctx, g, cfg);
  if (role === 'judge') return applyRaceUpdateJudge(ctx, g, cfg);
  if (role === 'builder') return applyRaceUpdateBuilder(ctx, g, cfg);
  if (role === 'auditor') return applyRaceUpdateAuditor(ctx, g, cfg);
  if (!(RACER_ROLES as readonly string[]).includes(role)) return;
  const racer = role as RacerRole;
  const prev = g.roles[racer];
  if (!prev || g.eliminated?.includes(racer)) return;
  if (prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
  const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
  const prevSession = g.sessions[racer];
  ctx.roleRunner.wakeRetryWait(raceId, racer);
  const wasRunning = prevSession ? ctx.isRoleSessionBusy(prevSession) : false;
  const racerStage = g.stage === 'planning' || g.stage === 'rebuttal';
  if (respawn && !racerStage) ctx.roleRunner.abortRoleTurn(raceId, racer, 'retire-session');
  ctx.commitTransition(g, {
    type: 'role.updateConfig',
    role: racer,
    config: cfg,
    invalidateStageArtifacts: racerStage,
    retireSession: respawn && !racerStage,
  });
  if (!respawn && wasRunning) return;
  if (racerStage) applyRaceRetryRacer(ctx, raceId, racer);
}

function applyRaceUpdatePreJudge(ctx: RaceRoleSupportHost, g: RaceGroup, cfg: RaceRoleConfig): void {
  const prev = raceRoleConfigOf(g.roles, 'preJudge');
  if (prev && prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
  const respawn = !prev || prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
  const preJudgeId = g.sessions.preJudge;
  const running = preJudgeId ? ctx.isRoleSessionBusy(preJudgeId) : false;
  const inPreJudgeWindow =
    g.stage === 'judging' &&
    !g.adopt &&
    Boolean(g.preJudgeMode && g.preJudgeMode !== 'off' && g.preJudgeMode !== 'designate');
  if (respawn && preJudgeId) {
    ctx.roleRunner.abortRoleTurn(g.id, 'preJudge', 'retire-session');
  }
  ctx.commitTransition(g, {
    type: 'role.updateConfig',
    role: 'preJudge',
    config: cfg,
    invalidateStageArtifacts: inPreJudgeWindow && (respawn || !running),
    retireSession: respawn,
  });
  if (!inPreJudgeWindow) return;
  if (!respawn && running) return;
  ctx.clearInterrupted(g, true);
  void ctx.safe(g.id, () => ctx.runPreJudge(g));
}

function applyRaceUpdateJudge(ctx: RaceRoleSupportHost, g: RaceGroup, cfg: RaceRoleConfig): void {
  const prev = g.roles.judge;
  if (prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
  const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
  const judgeId = g.sessions.judge;
  const running = judgeId ? ctx.isRoleSessionBusy(judgeId) : false;
  if (respawn && judgeId) {
    ctx.roleRunner.abortRoleTurn(g.id, 'judge', 'retire-session');
  }
  ctx.commitTransition(g, { type: 'role.updateConfig', role: 'judge', config: cfg, retireSession: respawn });
  if (g.stage !== 'judging') return;
  if (!respawn && running) return;
  if (g.adopt && !g.finalPlan) {
    ctx.clearInterrupted(g, true);
    void ctx.safe(g.id, () => ctx.runFuse(g));
  } else if (g.finalPlan && g.annotations.length >= g.finalPlanVersion) {
    ctx.clearInterrupted(g, true);
    void ctx.safe(g.id, () => ctx.runRevise(g, g.annotations[g.annotations.length - 1]!));
  }
}

const HANDOFF_PROGRESS_MAX = 1500;
const HANDOFF_ERROR_MAX = 500;

export function clipTailText(text: string | undefined, maxChars: number): string | undefined {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  return `…${trimmed.slice(-maxChars)}`;
}

function captureBuilderHandoff(
  ctx: RaceRoleSupportHost,
  g: RaceGroup,
  builderId: string,
  wasRunning: boolean,
  prevError: string | undefined,
): void {
  if (g.stage !== 'building' && g.stage !== 'repairing') return;
  const reason: RaceRoleHandoffNote['reason'] = wasRunning
    ? 'mid-turn'
    : prevError && /已手动停止|stopped manually/i.test(prevError)
      ? 'stopped'
      : prevError || g.interrupted
        ? 'failed'
        : 'mid-turn';
  let lastProgress: string | undefined;
  try {
    lastProgress = clipTailText(ctx.host.transcript(builderId), HANDOFF_PROGRESS_MAX);
  } catch {
    lastProgress = undefined;
  }
  const errorSummary = !wasRunning && prevError?.trim() ? prevError.trim().slice(0, HANDOFF_ERROR_MAX) : undefined;
  const handoff: RaceRoleHandoffNote = {
    reason,
    fromSessionId: builderId,
    ...(errorSummary ? { errorSummary } : {}),
    ...(lastProgress ? { lastProgress } : {}),
    stage: g.stage,
    ...(g.stage === 'repairing' ? { repairRound: g.repairRound } : {}),
  };
  ctx.commitTransition(g, { type: 'role.recordHandoff', handoff });
}

function applyRaceUpdateBuilder(ctx: RaceRoleSupportHost, g: RaceGroup, cfg: RaceRoleConfig): void {
  const prev = g.roles.builder;
  if (
    prev.engine === cfg.engine &&
    prev.modelId === cfg.modelId &&
    prev.effort === cfg.effort &&
    (prev.agentPreset ?? undefined) === (cfg.agentPreset ?? undefined)
  ) {
    return;
  }
  const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
  const prevError = g.error;
  ctx.commitTransition(g, { type: 'role.updateConfig', role: 'builder', config: cfg });
  if (g.stage !== 'building' && g.stage !== 'repairing') {
    // 审计期通过总控提前切换执行者引擎/模型：空闲旧会话须解绑，否则审计 FAIL 进入
    // repairing 时 ensureRole 会继续复用旧引擎会话（旧 id 已由 sessionUnlinked 记入 builderSessions）。
    if (g.stage === 'auditing' && respawn) {
      const builderId = g.sessions.builder;
      if (builderId && !ctx.isRoleSessionBusy(builderId)) {
        ctx.roleRunner.abortRoleTurn(g.id, 'builder', 'retire-session', { cancelHost: false });
        ctx.touch(g);
      }
    }
    return;
  }
  const builderId = g.sessions.builder;
  const running = ctx.isRoleSessionBusy(builderId);
  if (!respawn && running) return;
  // 仅避让同闭环配对角色（auditor），不被前序历史角色残留态误伤。
  if (ctx.isRoleSessionBusy(g.sessions.auditor)) {
    if (respawn && !running && builderId) {
      captureBuilderHandoff(ctx, g, builderId, false, prevError);
      ctx.roleRunner.abortRoleTurn(g.id, 'builder', 'retire-session', { cancelHost: false });
      ctx.touch(g);
    }
    return;
  }
  if (respawn && builderId) {
    captureBuilderHandoff(ctx, g, builderId, running, prevError);
    ctx.roleRunner.abortRoleTurn(g.id, 'builder', 'retire-session');
  }
  // 按代际接管当前阶段：即使当前阶段由先前的 resume() 链拉起（resuming=true），
  // 换引擎/模型后也必须立即以新代次接管执行，不再被旧链锁死。
  ctx.resume(g.id, { forceTakeover: true });
}

function applyRaceUpdateAuditor(ctx: RaceRoleSupportHost, g: RaceGroup, cfg: RaceRoleConfig): void {
  const prev = g.roles.auditor;
  if (prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
  const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
  ctx.commitTransition(g, { type: 'role.updateConfig', role: 'auditor', config: cfg });
  if (g.stage !== 'auditing' && g.stage !== 'repairing') return;
  const auditorId = g.sessions.auditor;
  const preparing = Boolean(g.preparingRoles?.includes('auditor'));
  const running = ctx.isRoleSessionBusy(auditorId) || preparing;
  if (!respawn && running) return;
  // 仅避让同闭环配对角色（builder）。
  if (ctx.isRoleSessionBusy(g.sessions.builder)) {
    if (respawn && !running && auditorId) {
      ctx.roleRunner.abortRoleTurn(g.id, 'auditor', 'retire-session', { cancelHost: false });
      ctx.touch(g);
    }
    return;
  }
  if (respawn && auditorId) {
    ctx.roleRunner.abortRoleTurn(g.id, 'auditor', 'retire-session');
  }
  if (preparing) {
    ctx.setRolePreparing(g, 'auditor', false);
  }
  ctx.resume(g.id, { forceTakeover: true });
}

/** 单选手重试：只补跑该选手当前阶段回合。 */
export function applyRaceRetryRacer(ctx: RaceRoleSupportHost, raceId: string, role: RaceRole): void {
  const g = ctx.groups.get(raceId);
  if (!g || !raceCommandAllowed(g, { type: 'retryRacer', role }).ok) return;
  if (!(RACER_ROLES as readonly string[]).includes(role)) return;
  const racer = role as RacerRole;
  if (!g.roles[racer] || g.eliminated?.includes(racer)) return;
  const key = g.stage === 'planning' ? ctx.planKeyOf(racer) : ctx.rebutKeyOf(racer);
  if (g.artifacts?.[key]) return;
  if (ctx.runtimeOf(raceId).retryingRoles.includes(racer)) return;
  ctx.commitTransition(g, { type: 'runtime.setRetrying', role: racer, active: true }, { persist: false, emit: false });
  if (g.sessions[racer]) {
    ctx.roleRunner.abortRoleTurn(raceId, racer, 'retire-session');
  }
  ctx.clearInterrupted(g);
  void ctx
    .safe(
      raceId,
      async () => {
        const sessionId = await ctx.ensureRole(g, racer);
        await ctx.runRacerTurn(g, racer, sessionId, key, ctx.racerStagePrompt(g, racer), g.stage === 'planning' ? g.attachments : undefined);
        ctx.advanceIfChainDead(g);
      },
      racer,
    )
    .finally(() => {
      const cur = ctx.groups.get(raceId);
      if (cur) ctx.commitTransition(cur, { type: 'runtime.setRetrying', role: racer, active: false }, { persist: false, emit: false });
    });
}

export async function applyRaceSendSteering(
  ctx: RaceRoleSupportHost,
  raceId: string,
  sessionId: string,
  text: string,
  attachments: string[] = [],
  opts?: RaceSendSteeringOptions,
): Promise<{ delivery: RaceSteeringDelivery }> {
  const g = ctx.groups.get(raceId);
  if (!g) throw new Error('race_not_found');
  const role: RaceSteerableRole | undefined =
    g.stage === 'building' || g.stage === 'repairing'
      ? 'builder'
      : g.stage === 'auditing'
        ? 'auditor'
        : undefined;
  if (!role || g.interrupted || g.sessions[role] !== sessionId || !ctx.roleRunner.hasPendingTurnForSession(raceId, role, sessionId)) {
    throw new Error('race_not_steerable');
  }
  const mode = opts?.mode ?? 'steer';
  const promoteSteerId = opts?.promoteSteerId?.trim() || undefined;
  if (mode === 'interrupt' && promoteSteerId) {
    if (!ctx.hasQueuedAfterTurn(raceId, role, sessionId, promoteSteerId)) {
      throw new Error('race_not_steerable');
    }
    ctx.requestInterruptTakeover(raceId, role, sessionId);
    ctx.roleRunner.abortRoleTurn(raceId, role, 'user-stop');
    log.info('race', 'queued intervention promoted to interrupt takeover', { raceId, sessionId, role, promoteSteerId });
    return { delivery: 'interrupted_and_sent' };
  }

  const trimmed = text.trim();
  if (!trimmed && attachments.length === 0) throw new Error('race_empty_steering');
  const messageId = opts?.clientId?.trim() || ctx.nextId();
  const replaceId = opts?.replaceSteerId?.trim() || undefined;

  if (mode === 'after_turn' || mode === 'interrupt') {
    ctx.commitTransition(
      g,
      {
        type: 'runtime.steerAccepted',
        role,
        replaceId,
        item: {
          id: messageId,
          sessionId,
          text: trimmed,
          attachmentCount: attachments.length,
          ...(attachments.length ? { attachments: [...attachments] } : {}),
          createdAt: ctx.nowMs(),
          status: 'queued_after_turn',
          mode,
          confirmable: true,
          cancellable: true,
        },
      },
      { persist: false },
    );
    if (mode === 'interrupt') {
      ctx.requestInterruptTakeover(raceId, role, sessionId);
      ctx.roleRunner.abortRoleTurn(raceId, role, 'user-stop');
      log.info('race', 'interrupt takeover requested', { raceId, sessionId, role, messageId, chars: trimmed.length, attachments: attachments.length });
      return { delivery: 'interrupted_and_sent' };
    }
    log.info('race', 'after-turn intervention queued', { raceId, sessionId, role, messageId, chars: trimmed.length, attachments: attachments.length });
    return { delivery: 'queued_after_turn' };
  }

  const accepted = await ctx.host.steer?.(sessionId, trimmed, attachments, messageId);
  if (!accepted) throw new Error('race_steer_unsupported');
  const alreadyEchoed = Boolean(ctx.host.hasMessageEcho?.(sessionId, messageId));
  if (!alreadyEchoed) {
    const caps = ctx.host.steerCapabilities?.(sessionId) ?? {
      confirmable: capabilityOf(g.roles[role]?.engine, 'steerAck')?.state === 'native',
      cancellable: false,
    };
    const stillActive =
      !g.interrupted &&
      g.sessions[role] === sessionId &&
      (role === 'builder' ? g.stage === 'building' || g.stage === 'repairing' : g.stage === 'auditing');
    ctx.commitTransition(
      g,
      {
        type: 'runtime.steerAccepted',
        role,
        replaceId,
        item: {
          id: messageId,
          sessionId,
          text: trimmed,
          attachmentCount: attachments.length,
          ...(attachments.length ? { attachments: [...attachments] } : {}),
          createdAt: ctx.nowMs(),
          mode: 'steer',
          ...(stillActive
            ? { status: 'accepted' as const }
            : { status: 'returned' as const, returnReason: g.interrupted ? ('halted' as const) : ('stage-changed' as const), elapsedMs: 0 }),
          confirmable: caps.confirmable,
          cancellable: caps.cancellable,
        },
      },
      { persist: false },
    );
  } else {
    if (trimmed) {
      ctx.commitTransition(g, { type: 'stageNotes.append', role, id: messageId, text: trimmed }, { persist: false });
    }
    if (replaceId) {
      ctx.commitTransition(g, { type: 'runtime.steerDismissed', role, steerId: replaceId }, { persist: false });
    }
  }
  log.info('race', 'steering delivered', { raceId, sessionId, messageId, chars: text.length, attachments: attachments.length });
  return { delivery: 'steered' };
}

export async function applyRaceCancelSteering(
  ctx: RaceRoleSupportHost,
  raceId: string,
  role: RaceSteerableRole,
  steerId: string,
): Promise<SteerCancelResult> {
  const g = ctx.groups.get(raceId);
  if (!g) return 'unknown';
  const item = g.pendingSteers?.[role]?.find((it) => it.id === steerId);
  if (!item) {
    const sid = g.sessions[role];
    if (sid && ctx.host.hasMessageEcho?.(sid, steerId)) return 'consumed';
    return 'unknown';
  }
  if (item.status === 'returned') return 'cancelled';
  if (item.status === 'queued_after_turn') {
    ctx.commitTransition(
      g,
      { type: 'runtime.steerReturned', sessionId: item.sessionId, messageId: steerId, reason: 'user' },
      { persist: false },
    );
    return 'cancelled';
  }
  if (!ctx.host.cancelSteer) return 'unsupported';
  const result = await ctx.host.cancelSteer(item.sessionId, steerId);
  if (result === 'cancelled') {
    ctx.commitTransition(
      g,
      { type: 'runtime.steerReturned', sessionId: item.sessionId, messageId: steerId, reason: 'user' },
      { persist: false },
    );
  }
  return result;
}

export function applyRaceDismissSteering(
  ctx: RaceRoleSupportHost,
  raceId: string,
  role: RaceSteerableRole,
  steerId: string,
): boolean {
  const g = ctx.groups.get(raceId);
  if (!g) return false;
  return ctx.commitTransition(g, { type: 'runtime.steerDismissed', role, steerId }, { persist: false }).runtimeChanged;
}

export function handleRaceChainFailure(
  ctx: RaceRoleSupportHost,
  raceId: string,
  err: unknown,
  lane?: RacerRole,
): void {
  if (lane && ctx.runtimeOf(raceId).chainActive) {
    log.warn('race', 'lane retry failed while stage chain alive', { raceId, role: lane }, err);
    return;
  }
  const cur = ctx.groups.get(raceId);
  if (cur) {
    ctx.commitTransition(cur, { type: 'runtime.setChainActive', active: false }, { persist: false, emit: false });
  }
  const message = (err instanceof Error ? err.message : String(err)).trim();
  if (isSupersededError(err)) return;
  const kind = classifyChainFailure(err);
  if (kind === 'user-abort') {
    log.warn('race', 'stage chain stopped by user', { raceId }, err);
    const g = ctx.groups.get(raceId);
    if (g) {
      ctx.commitTransition(g, { type: 'halt.markInterrupted', message });
    } else {
      ctx.host.emit(raceId, { type: 'race.error', message });
    }
    return;
  }
  if (kind === 'builder-rejected-all') {
    log.warn('race', 'repair stopped for manual review', { raceId }, err);
    const g = ctx.groups.get(raceId);
    if (g) {
      ctx.commitTransition(g, { type: 'halt.markInterrupted', message });
    } else {
      ctx.host.emit(raceId, { type: 'race.error', message });
    }
    return;
  }
  if (kind === 'audit-stalled') {
    log.warn('race', 'audit stalled for manual review', { raceId }, err);
    const g = ctx.groups.get(raceId);
    if (g) {
      ctx.commitTransition(g, { type: 'halt.markInterrupted', message });
    } else {
      ctx.host.emit(raceId, { type: 'race.error', message });
    }
    return;
  }
  log.error('race', 'stage chain failed', { raceId }, err);
  const g = ctx.groups.get(raceId);
  const errText = kind === 'automated-blocked' ? automatedPromptBlockedDisplayText(message) : message;
  if (g) {
    ctx.commitTransition(g, { type: 'halt.markInterrupted', message: errText });
  } else {
    ctx.host.emit(raceId, { type: 'race.error', message: errText });
  }
}
