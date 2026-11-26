import { ENGINE_LABELS, LEGACY_ENGINE_ID_OMP_RPC, type SteerCancelResult } from '@shared/types';
import { capabilityOf } from '@shared/engineCapabilities';
import {
  RACE_ROLES,
  RACER_ROLES,
  raceHasPendingRevision,
  type RaceGroup,
  type RaceRole,
  type RaceRoleConfig,
  type RaceRoleConfigs,
  type RaceRoleHandoffNote,
  type RaceSendSteeringOptions,
  type RaceSteerableRole,
  type RaceSteeringDelivery,
  type RaceUpdateRoleOptions,
  type RacerRole,
} from '@shared/race';
import { raceCommandAllowed, type RaceRuntimeState, type RaceTransition, type RaceTransitionResult } from '@shared/raceReducer';
import { raceRoleActive, raceRoleConfigOf, raceRoleFinished } from '@shared/raceRoleState';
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

/** 收集本场历任执行者会话 ID（按先后顺序去重，供改动摘要与干净回退共用）。 */
export function collectBuilderSessionIds(g: RaceGroup): string[] {
  const ids: string[] = [];
  for (const sid of g.builderSessions ?? []) {
    if (sid && !ids.includes(sid)) ids.push(sid);
  }
  if (g.sessions.builder && !ids.includes(g.sessions.builder)) {
    ids.push(g.sessions.builder);
  }
  return ids;
}

/** 丢弃前任改动失败时的统一用户可理解报错。 */
export function cleanRollbackFailedError(): Error {
  return new Error(
    L(
      '无法干净回退前任执行者改动（存在冲突或缺少影子快照），已暂停续修以避免混杂修改；请在宿主变更面板处置，或改选「保留改动续修」。',
      'Could not cleanly revert previous builder changes (conflict or missing shadow baseline); paused to avoid mixed edits. Resolve in Host Changes or choose keep & continue.',
    ),
  );
}

/** 同代同阶段角色会话在无新接管链时失效/被外部删除的统一可恢复报错（收敛为 interrupted，杜绝僵尸停摆）。 */
export function roleSessionLostError(role: RaceRole): Error {
  return new Error(
    L(
      `角色会话（${role}）已变更或失效，请重试当前阶段`,
      `Role session (${role}) changed or became unavailable — retry the current stage`,
    ),
  );
}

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
    opts?: { persist?: boolean; emit?: boolean; generation?: number },
  ): RaceTransitionResult;
  runtimeOf(raceId: string): RaceRuntimeState;
  isRoleSessionBusy(sessionId: string | undefined): boolean;
  isRoleSpawning(raceId: string, role: RaceRole): boolean;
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
    expectedGen?: number,
  ): Promise<void>;
  advanceIfChainDead(g: RaceGroup): void;
  safe(raceId: string, fn: () => Promise<void>, lane?: RacerRole): Promise<void>;
  runFuse(g: RaceGroup): Promise<void>;
  runPreJudge(g: RaceGroup): Promise<void>;
  runRevise(g: RaceGroup, annotation: string): Promise<void>;
  resume(raceId: string, opts?: { forceTakeover?: boolean }): void;
  requestInterruptTakeover(raceId: string, role: RaceSteerableRole, sessionId: string): void;
  clearInterruptTakeover(raceId: string, role: RaceSteerableRole): void;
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

/** 契约 518 单一真源：归一化更新后的角色配置，并按会话锁定与换引擎规则收敛 builder.agentPreset。 */
export function resolveUpdatedRaceRoleConfig(
  role: RaceRole,
  incoming: RaceRoleConfig,
  prev: RaceRoleConfig | undefined,
  hasSession: boolean,
): RaceRoleConfig {
  const normalized = normalizeRaceRoleConfig(role, incoming);
  if (!prev) {
    return {
      ...normalized,
      agentPreset: sanitizeRaceRoleAgentPreset(role, normalized.engine, normalized.agentPreset),
    };
  }
  const engineSwitched = normalized.engine !== prev.engine;
  const locked = role === 'builder' && hasSession && !engineSwitched;
  const mergedPreset =
    role === 'builder'
      ? locked
        ? sanitizeRaceRoleAgentPreset(role, normalized.engine, prev.agentPreset)
        : sanitizeRaceRoleAgentPreset(
            role,
            normalized.engine,
            normalized.agentPreset ?? (engineSwitched ? undefined : prev.agentPreset),
          )
      : undefined;
  return { ...normalized, agentPreset: mergedPreset };
}

/** 重试前调整角色配置（选手 A/B/C、初审、裁判、执行者、审计）。 */
export function applyRaceUpdateRole(
  ctx: RaceRoleSupportHost,
  raceId: string,
  role: RaceRole,
  cfg: RaceRoleConfig,
  opts?: RaceUpdateRoleOptions,
): void {
  const g = ctx.groups.get(raceId);
  if (!g || !raceCommandAllowed(g, { type: 'updateRole', role }).ok) return;
  const prevCfg = raceRoleConfigOf(g.roles, role);
  cfg = resolveUpdatedRaceRoleConfig(role, cfg, prevCfg, role === 'builder' && Boolean(g.sessions.builder));
  if (role === 'preJudge') return applyRaceUpdatePreJudge(ctx, g, cfg);
  if (role === 'judge') return applyRaceUpdateJudge(ctx, g, cfg);
  if (role === 'builder') return applyRaceUpdateBuilder(ctx, g, cfg, opts);
  if (role === 'auditor') return applyRaceUpdateAuditor(ctx, g, cfg, opts);
  if (!(RACER_ROLES as readonly string[]).includes(role)) return;
  const racer = role as RacerRole;
  const prev = g.roles[racer];
  if (!prev || g.eliminated?.includes(racer)) return;
  if (prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
  const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
  const prevSession = g.sessions[racer];
  const racerStage = g.stage === 'planning' || g.stage === 'rebuttal';
  const wokeRetryWait = racerStage && ctx.roleRunner.wakeRetryWait(raceId, racer);
  const wasRunning = (prevSession ? ctx.isRoleSessionBusy(prevSession) : false) || ctx.isRoleSpawning(raceId, racer);
  if (respawn && !racerStage) ctx.roleRunner.abortRoleTurn(raceId, racer, 'retire-session');
  ctx.commitTransition(g, {
    type: 'role.updateConfig',
    role: racer,
    config: cfg,
    invalidateStageArtifacts: racerStage && (respawn || !wasRunning || wokeRetryWait),
    retireSession: respawn && !racerStage,
  });
  if (!respawn && wasRunning && !wokeRetryWait) return;
  if (racerStage) applyRaceRetryRacer(ctx, raceId, racer, { forceSupersede: respawn || wokeRetryWait });
}

function applyRaceUpdatePreJudge(ctx: RaceRoleSupportHost, g: RaceGroup, cfg: RaceRoleConfig): void {
  const prev = raceRoleConfigOf(g.roles, 'preJudge');
  if (prev && prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
  const respawn = !prev || prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
  const preJudgeId = g.sessions.preJudge;
  const running = Boolean(g.preparingRoles?.includes('preJudge')) || (preJudgeId ? ctx.isRoleSessionBusy(preJudgeId) : false);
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
  const running = Boolean(g.preparingRoles?.includes('judge')) || (judgeId ? ctx.isRoleSessionBusy(judgeId) : false);
  if (respawn && judgeId) {
    ctx.roleRunner.abortRoleTurn(g.id, 'judge', 'retire-session');
  }
  ctx.commitTransition(g, { type: 'role.updateConfig', role: 'judge', config: cfg, retireSession: respawn });
  if (g.stage !== 'judging') return;
  if (!respawn && running) return;
  if (g.adopt && !g.finalPlan) {
    ctx.clearInterrupted(g, true);
    void ctx.safe(g.id, () => ctx.runFuse(g));
  } else if (raceHasPendingRevision(g) && g.annotations.length > 0) {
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

function applyRaceUpdateBuilder(
  ctx: RaceRoleSupportHost,
  g: RaceGroup,
  cfg: RaceRoleConfig,
  opts?: RaceUpdateRoleOptions,
): void {
  const prev = g.roles.builder;
  const presetChanged = (prev.agentPreset ?? undefined) !== (cfg.agentPreset ?? undefined);
  const unchanged =
    prev.engine === cfg.engine &&
    prev.modelId === cfg.modelId &&
    prev.effort === cfg.effort &&
    !presetChanged;
  const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId || presetChanged;
  const revertChanges = Boolean(
    opts?.revertBuilderChanges &&
      (respawn || !g.sessions.builder) &&
      (g.stage === 'building' || g.stage === 'repairing'),
  );
  if (unchanged && !revertChanges) {
    return;
  }
  const prevError = g.error;
  const builderId = g.sessions.builder;
  const preparing = Boolean(g.preparingRoles?.includes('builder'));
  const sessionBusy = ctx.isRoleSessionBusy(builderId);
  const running = sessionBusy || preparing;
  const auditorBusy = ctx.isRoleSessionBusy(g.sessions.auditor) || Boolean(g.preparingRoles?.includes('auditor'));
  if (revertChanges) {
    const priorBuilderIds = collectBuilderSessionIds(g);
    // 仅避让同闭环配对角色（auditor）。
    if (auditorBusy) {
      ctx.commitTransition(g, { type: 'role.updateConfig', role: 'builder', config: cfg });
      if (!sessionBusy && builderId) {
        captureBuilderHandoff(ctx, g, builderId, false, prevError);
        ctx.roleRunner.abortRoleTurn(g.id, 'builder', 'retire-session', { cancelHost: false });
        ctx.touch(g);
      }
      return;
    }
    if (builderId) {
      ctx.roleRunner.abortRoleTurn(g.id, 'builder', 'retire-session');
    }
    const willAsyncRevert = Boolean(priorBuilderIds.length > 0 && ctx.host.revertBuilderSessions);
    if (!willAsyncRevert) {
      ctx.commitTransition(g, {
        type: 'role.updateConfig',
        role: 'builder',
        config: cfg,
        retireSession: true,
        clearBuilderProgress: true,
      });
      ctx.resume(g.id, { forceTakeover: true });
      return;
    }
    ctx.commitTransition(g, {
      type: 'role.updateConfig',
      role: 'builder',
      config: cfg,
      retireSession: true,
      revertingBuilder: true,
      ...(g.stage === 'repairing' && respawn ? { reopenUnfinishedRepair: true } : {}),
    });
    const gen = ctx.runtimeOf(g.id).generation;
    void ctx.safe(g.id, async () => {
      let revertedOk = false;
      try {
        const revertRes = await ctx.host.revertBuilderSessions!(g.parentSessionId, priorBuilderIds, g.cwd);
        const rt = ctx.runtimeOf(g.id);
        if (rt.generation !== gen || !rt.revertingBuilder || g.stage === 'done') return;
        if (!revertRes.reverted) {
          throw cleanRollbackFailedError();
        }
        revertedOk = true;
        ctx.commitTransition(g, {
          type: 'builder.setReverting',
          active: false,
          generation: gen,
          cleanRedo: true,
        });
      } catch (err) {
        const rt = ctx.runtimeOf(g.id);
        if (rt.generation !== gen || g.stage === 'done') return;
        if (rt.revertingBuilder) {
          ctx.commitTransition(g, {
            type: 'builder.setReverting',
            active: false,
            generation: gen,
          });
        }
        throw err;
      } finally {
        const rt = ctx.runtimeOf(g.id);
        if (!revertedOk && rt.generation === gen && rt.revertingBuilder) {
          ctx.commitTransition(g, {
            type: 'builder.setReverting',
            active: false,
            generation: gen,
          });
        }
      }
      if (ctx.runtimeOf(g.id).generation !== gen || (g.stage as string) === 'done') return;
      ctx.resume(g.id, { forceTakeover: true });
    });
    return;
  }
  const reopenUnfinishedRepair =
    g.stage === 'repairing' && !auditorBusy && (respawn || !running);
  ctx.commitTransition(g, {
    type: 'role.updateConfig',
    role: 'builder',
    config: cfg,
    ...(reopenUnfinishedRepair ? { reopenUnfinishedRepair: true } : {}),
  });
  if (g.stage !== 'building' && g.stage !== 'repairing') {
    // 审计期通过总控提前切换执行者引擎/模型：空闲旧会话须解绑，否则审计 FAIL 进入
    // repairing 时 ensureRole 会继续复用旧引擎会话（旧 id 已由 sessionUnlinked 记入 builderSessions）。
    if (g.stage === 'auditing' && respawn) {
      if (builderId && !sessionBusy) {
        ctx.roleRunner.abortRoleTurn(g.id, 'builder', 'retire-session', { cancelHost: false });
        ctx.touch(g);
      }
    }
    return;
  }
  if (!respawn && running) return;
  // 仅避让同闭环配对角色（auditor），不被前序历史角色残留态误伤。
  if (auditorBusy) {
    if (respawn && !sessionBusy && builderId) {
      captureBuilderHandoff(ctx, g, builderId, false, prevError);
      ctx.roleRunner.abortRoleTurn(g.id, 'builder', 'retire-session', { cancelHost: false });
      ctx.touch(g);
    }
    return;
  }
  if (respawn && builderId) {
    captureBuilderHandoff(ctx, g, builderId, sessionBusy, prevError);
    ctx.roleRunner.abortRoleTurn(g.id, 'builder', 'retire-session');
  }
  // 按代际接管当前阶段：即使当前阶段由先前的 resume() 链拉起（resuming=true），
  // 换引擎/模型后也必须立即以新代次接管执行，不再被旧链锁死。
  ctx.resume(g.id, { forceTakeover: true });
}

function applyRaceUpdateAuditor(
  ctx: RaceRoleSupportHost,
  g: RaceGroup,
  cfg: RaceRoleConfig,
  opts?: RaceUpdateRoleOptions,
): void {
  const prev = g.roles.auditor;
  if (prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
  const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
  ctx.commitTransition(g, { type: 'role.updateConfig', role: 'auditor', config: cfg });
  if (g.stage !== 'auditing' && g.stage !== 'repairing') return;
  const auditorId = g.sessions.auditor;
  const preparing = Boolean(g.preparingRoles?.includes('auditor'));
  const sessionBusy = ctx.isRoleSessionBusy(auditorId);
  const running = sessionBusy || preparing;
  // 仅在 repairing 阶段允许由同批紧随的 builder 更新接管重跑；若主进程已推进至 auditing，
  // 必须忽略 deferResume 并立刻热切审计员，防止旧审计员继续跑到交付或中断态停死。
  if (opts?.deferResume && g.stage === 'repairing') {
    if (respawn && !sessionBusy && auditorId) {
      ctx.roleRunner.abortRoleTurn(g.id, 'auditor', 'retire-session', { cancelHost: false });
      ctx.touch(g);
    }
    return;
  }
  if (!respawn && running) return;
  // 仅避让同闭环配对角色（builder，含其预检建会话窗口）。
  if (ctx.isRoleSessionBusy(g.sessions.builder) || Boolean(g.preparingRoles?.includes('builder'))) {
    if (respawn && !sessionBusy && auditorId) {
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

const racerRetryTokens = new WeakMap<Map<string, RaceGroup>, Map<string, number>>();

export function currentRacerRetryToken(groups: Map<string, RaceGroup>, raceId: string, racer: RacerRole): number {
  return racerRetryTokens.get(groups)?.get(`${raceId}:${racer}`) ?? 0;
}

export function nextRacerRetryToken(groups: Map<string, RaceGroup>, raceId: string, racer: RacerRole): number {
  let map = racerRetryTokens.get(groups);
  if (!map) {
    map = new Map<string, number>();
    racerRetryTokens.set(groups, map);
  }
  const slotKey = `${raceId}:${racer}`;
  const next = (map.get(slotKey) ?? 0) + 1;
  map.set(slotKey, next);
  return next;
}

export function isCurrentRacerRetryToken(
  groups: Map<string, RaceGroup>,
  raceId: string,
  racer: RacerRole,
  token: number,
): boolean {
  return currentRacerRetryToken(groups, raceId, racer) === token;
}

/** 单选手重试：只补跑该选手当前阶段回合。 */
export function applyRaceRetryRacer(
  ctx: RaceRoleSupportHost,
  raceId: string,
  role: RaceRole,
  opts?: { forceSupersede?: boolean },
): void {
  const g = ctx.groups.get(raceId);
  if (!g || !raceCommandAllowed(g, { type: 'retryRacer', role }).ok) return;
  if (!(RACER_ROLES as readonly string[]).includes(role)) return;
  const racer = role as RacerRole;
  if (!g.roles[racer] || g.eliminated?.includes(racer)) return;
  const expectedStage = g.stage;
  const key = expectedStage === 'planning' ? ctx.planKeyOf(racer) : ctx.rebutKeyOf(racer);
  if (g.artifacts?.[key]) return;
  if (!opts?.forceSupersede && ctx.runtimeOf(raceId).retryingRoles.includes(racer)) return;
  const myGen = ctx.runtimeOf(raceId).generation;
  const myToken = nextRacerRetryToken(ctx.groups, raceId, racer);
  ctx.commitTransition(g, { type: 'runtime.setRetrying', role: racer, active: true }, { persist: false, emit: false });
  if (g.sessions[racer]) {
    ctx.roleRunner.abortRoleTurn(raceId, racer, 'retire-session');
  }
  ctx.clearInterrupted(g);
  const stillOwner = (): boolean =>
    isCurrentRacerRetryToken(ctx.groups, raceId, racer, myToken) &&
    ctx.runtimeOf(raceId).generation === myGen &&
    g.stage === expectedStage &&
    !g.eliminated?.includes(racer);
  const clearRetrying = (): void => {
    const cur = ctx.groups.get(raceId);
    if (
      cur &&
      cur.stage === expectedStage &&
      isCurrentRacerRetryToken(ctx.groups, raceId, racer, myToken) &&
      ctx.runtimeOf(raceId).generation === myGen
    ) {
      ctx.commitTransition(cur, { type: 'runtime.setRetrying', role: racer, active: false }, { persist: false, emit: false });
    }
  };
  void ctx.safe(
    raceId,
    async () => {
      let shouldAdvance = false;
      try {
        let sessionId: string;
        try {
          sessionId = await ctx.ensureRole(g, racer);
        } catch (err) {
          if (!stillOwner()) return;
          throw err;
        }
        if (!stillOwner()) return;
        if (g.sessions[racer] !== sessionId) {
          throw roleSessionLostError(racer);
        }
        await ctx.runRacerTurn(
          g,
          racer,
          sessionId,
          key,
          ctx.racerStagePrompt(g, racer),
          expectedStage === 'planning' ? g.attachments : undefined,
          myGen,
        );
        if (!stillOwner()) return;
        if (!g.artifacts?.[key]) {
          throw roleSessionLostError(racer);
        }
        shouldAdvance = true;
      } finally {
        clearRetrying();
      }
      if (shouldAdvance && stillOwner()) {
        ctx.advanceIfChainDead(g);
      }
    },
    racer,
  );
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
  expectedGen?: number,
): void {
  const cur = ctx.groups.get(raceId);
  if (cur && expectedGen !== undefined && ctx.runtimeOf(raceId).generation !== expectedGen) {
    log.info('race', 'stale stage chain failure ignored', { raceId, role: lane, expectedGen });
    return;
  }
  if (lane && ctx.runtimeOf(raceId).chainActive) {
    log.warn('race', 'lane retry failed while stage chain alive', { raceId, role: lane }, err);
    return;
  }
  if (cur) {
    ctx.commitTransition(cur, { type: 'runtime.setChainActive', active: false }, { persist: false, emit: false });
  }
  const message = (err instanceof Error ? err.message : String(err)).trim();
  if (isSupersededError(err)) return;
  const commitOpts = expectedGen !== undefined ? { generation: expectedGen } : undefined;
  const kind = classifyChainFailure(err);
  if (kind === 'user-abort') {
    log.warn('race', 'stage chain stopped by user', { raceId }, err);
    const g = ctx.groups.get(raceId);
    if (g) {
      ctx.commitTransition(g, { type: 'halt.markInterrupted', message }, commitOpts);
    } else {
      ctx.host.emit(raceId, { type: 'race.error', message });
    }
    return;
  }
  if (kind === 'builder-rejected-all') {
    log.warn('race', 'repair stopped for manual review', { raceId }, err);
    const g = ctx.groups.get(raceId);
    if (g) {
      ctx.commitTransition(g, { type: 'halt.markInterrupted', message }, commitOpts);
    } else {
      ctx.host.emit(raceId, { type: 'race.error', message });
    }
    return;
  }
  if (kind === 'audit-stalled') {
    log.warn('race', 'audit stalled for manual review', { raceId }, err);
    const g = ctx.groups.get(raceId);
    if (g) {
      ctx.commitTransition(g, { type: 'halt.markInterrupted', message }, commitOpts);
    } else {
      ctx.host.emit(raceId, { type: 'race.error', message });
    }
    return;
  }
  log.error('race', 'stage chain failed', { raceId }, err);
  const g = ctx.groups.get(raceId);
  const errText = kind === 'automated-blocked' ? automatedPromptBlockedDisplayText(message) : message;
  if (g) {
    ctx.commitTransition(g, { type: 'halt.markInterrupted', message: errText }, commitOpts);
  } else {
    ctx.host.emit(raceId, { type: 'race.error', message: errText });
  }
}

/** 返回当前阶段处于未完赛工作态的角色清单（与双端 Stop 入口及 resume 实际驱动集合同源，避免非活跃/已冲线角色阻塞恢复）。 */
export function activeStageRolesOf(g: RaceGroup): RaceRole[] {
  const candidates: readonly RaceRole[] =
    g.stage === 'planning' || g.stage === 'rebuttal'
      ? RACER_ROLES.filter(
          (r) => Boolean(g.roles[r]) && !g.eliminated?.includes(r) && !raceRoleFinished(g, r, g.stage),
        )
      : g.stage === 'judging'
        ? ['judge', 'preJudge']
        : g.stage === 'building'
          ? ['builder']
          : g.stage === 'auditing'
            ? ['auditor']
            : g.stage === 'repairing'
              ? ['builder', 'auditor']
              : [];
  return candidates.filter((role) => raceRoleActive(g, role, g.stage));
}

/**
 * 单角色停止：只中止该角色当前回合，**不终止整场赛马**（与 `cancel` 严格区分）。
 * 仅对当前阶段活跃角色执行无 activeAttempt 的兜底落中断或初审回退，避免异步退场中的历史角色污染健康阶段。
 */
export function applyRaceStopRole(ctx: RaceRoleSupportHost, raceId: string, role: RaceRole): boolean {
  const g = ctx.groups.get(raceId);
  if (!g || !raceCommandAllowed(g, { type: 'stopRole', role }).ok) return false;
  if (role === 'builder' || role === 'auditor') {
    ctx.clearInterruptTakeover(raceId, role);
  }
  const res = ctx.roleRunner.abortRoleTurn(raceId, role, 'user-stop');
  if (!res.stopped) return false;
  if (!res.hadActiveAttempt && raceRoleActive(g, role, g.stage) && g.stage !== 'done') {
    if (role === 'preJudge') {
      if (!g.preJudgeSettled && !g.adopt) {
        ctx.commitTransition(g, {
          type: 'preJudge.fallback',
          reason: L('已手动停止 AI 初审', 'AI pre-judge stopped manually'),
        });
      }
    } else if (!g.interrupted && !ctx.runtimeOf(g.id).chainActive) {
      const text = L(
        '已手动停止该角色回合，可重试当前阶段（可先调整角色配置）',
        'Role turn stopped manually — retry the current stage (optionally adjust the role config first)',
      );
      ctx.commitTransition(g, { type: 'halt.markInterrupted', message: text });
    }
  }
  log.info('race', 'role turn stop requested', { raceId, role });
  return true;
}
