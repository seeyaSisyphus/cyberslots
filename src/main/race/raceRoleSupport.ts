import { ENGINE_LABELS, LEGACY_ENGINE_ID_OMP_RPC } from '@shared/types';
import type {
  RaceGroup,
  RaceRole,
  RaceRoleConfig,
  RaceRoleConfigs,
  RacerRole,
} from '@shared/race';
import { RACE_ROLES, RACER_ROLES } from '@shared/race';
import { raceCommandAllowed } from '@shared/raceMachine';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import { log } from '../log/logger';
import { automatedPromptBlockedDisplayText } from '../infra/automatedPromptGuard';
import {
  AUDIT_STALL_FLAG,
  REJECT_ALL_FLAG,
  USER_STOP_FLAG,
  classifyChainFailure,
  isNotDeliveredError,
  shouldRetryTurnError,
} from './raceChainError';
import type { RaceSessionHost } from './RaceOrchestrator';
import { L } from '../i18n';

export interface RaceRoleSupportHost {
  readonly groups: Map<string, RaceGroup>;
  readonly host: RaceSessionHost;
  readonly pendingTurns: Map<string, () => void>;
  readonly retryWaits: Map<string, (userStopped?: boolean) => void>;
  readonly resuming: Set<string>;
  readonly retrying: Set<string>;
  readonly chainActive: Set<string>;
  readonly gen: Map<string, number>;
  touch(g: RaceGroup): void;
  planKeyOf(r: RacerRole): 'planA' | 'planB' | 'planC';
  rebutKeyOf(r: RacerRole): 'rebuttalA' | 'rebuttalB' | 'rebuttalC';
  clearInterrupted(g: RaceGroup): void;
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
  runRevise(g: RaceGroup, annotation: string): Promise<void>;
  resume(raceId: string): void;
  runTurn(
    g: RaceGroup,
    sessionId: string,
    text: string,
    cfg: RaceRoleConfig,
    attachments?: string[],
    echoMessageId?: string,
  ): Promise<string>;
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

/** 重试前调整角色配置（选手 A/B/C、裁判、执行者、审计）。 */
export function applyRaceUpdateRole(ctx: RaceRoleSupportHost, raceId: string, role: RaceRole, cfg: RaceRoleConfig): void {
  const g = ctx.groups.get(raceId);
  if (!g || !raceCommandAllowed(g, { type: 'updateRole', role }).ok) return;
  cfg = normalizeRaceRoleConfig(role, cfg);
  const prevCfg = g.roles[role];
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
  ctx.retryWaits.get(prevSession ?? '')?.();
  const wasRunning = prevSession ? (ctx.pendingTurns.has(prevSession) || ctx.retryWaits.has(prevSession)) : false;
  const racerStage = g.stage === 'planning' || g.stage === 'rebuttal';
  g.roles = { ...g.roles, [racer]: cfg };
  if (respawn && !racerStage) delete g.sessions[racer];
  const art = { ...g.artifacts };
  if (g.stage === 'planning') {
    delete art[ctx.planKeyOf(racer)];
    delete art[ctx.rebutKeyOf(racer)];
  } else if (g.stage === 'rebuttal') {
    delete art[ctx.rebutKeyOf(racer)];
  }
  g.artifacts = art;
  ctx.touch(g);
  ctx.host.emit(g.id, { type: 'race.artifacts', artifacts: art });
  if (!respawn && wasRunning) return;
  if (racerStage) applyRaceRetryRacer(ctx, raceId, racer);
}

function applyRaceUpdateJudge(ctx: RaceRoleSupportHost, g: RaceGroup, cfg: RaceRoleConfig): void {
  const prev = g.roles.judge;
  if (prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
  const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
  g.roles = { ...g.roles, judge: cfg };
  const judgeId = g.sessions.judge;
  const running = judgeId ? (ctx.pendingTurns.has(judgeId) || ctx.retryWaits.has(judgeId)) : false;
  if (respawn && judgeId) {
    ctx.host.cancelTurn(judgeId);
    ctx.pendingTurns.get(judgeId)?.();
    ctx.pendingTurns.delete(judgeId);
    ctx.retryWaits.get(judgeId)?.();
    delete g.sessions.judge;
  }
  ctx.touch(g);
  if (g.stage !== 'judging') return;
  if (!respawn && running) return;
  if (g.adopt && !g.finalPlan) {
    void ctx.safe(g.id, () => ctx.runFuse(g));
  } else if (g.finalPlan && g.annotations.length >= g.finalPlanVersion) {
    void ctx.safe(g.id, () => ctx.runRevise(g, g.annotations[g.annotations.length - 1]!));
  }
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
  g.roles = { ...g.roles, builder: cfg };
  ctx.touch(g);
  if (g.stage !== 'building' && g.stage !== 'repairing') return;
  const builderId = g.sessions.builder;
  const running = builderId ? (ctx.pendingTurns.has(builderId) || ctx.retryWaits.has(builderId)) : false;
  if (!respawn && running) return;
  if (ctx.resuming.has(g.id)) return;
  if (Object.entries(g.sessions).some(([r, sid]) => r !== 'builder' && !!sid && ctx.pendingTurns.has(sid))) return;
  if (respawn && builderId) {
    ctx.host.cancelTurn(builderId);
    ctx.pendingTurns.get(builderId)?.();
    ctx.pendingTurns.delete(builderId);
    ctx.retryWaits.get(builderId)?.();
    delete g.sessions.builder;
  }
  ctx.resume(g.id);
}

function applyRaceUpdateAuditor(ctx: RaceRoleSupportHost, g: RaceGroup, cfg: RaceRoleConfig): void {
  const prev = g.roles.auditor;
  if (prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
  const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
  g.roles = { ...g.roles, auditor: cfg };
  ctx.touch(g);
  if (g.stage !== 'auditing' && g.stage !== 'repairing') return;
  const auditorId = g.sessions.auditor;
  const running = auditorId ? (ctx.pendingTurns.has(auditorId) || ctx.retryWaits.has(auditorId)) : false;
  if (!respawn && running) return;
  if (ctx.resuming.has(g.id)) return;
  if (Object.entries(g.sessions).some(([r, sid]) => r !== 'auditor' && !!sid && ctx.pendingTurns.has(sid))) {
    if (respawn && !running && auditorId) {
      delete g.sessions.auditor;
      ctx.touch(g);
    }
    return;
  }
  if (respawn && auditorId) {
    ctx.host.cancelTurn(auditorId);
    ctx.pendingTurns.get(auditorId)?.();
    ctx.pendingTurns.delete(auditorId);
    ctx.retryWaits.get(auditorId)?.();
    delete g.sessions.auditor;
  }
  ctx.resume(g.id);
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
  const tag = `${raceId}:${racer}`;
  if (ctx.retrying.has(tag)) return;
  ctx.retrying.add(tag);
  const old = g.sessions[racer];
  if (old) {
    ctx.host.cancelTurn(old);
    ctx.pendingTurns.get(old)?.();
    ctx.pendingTurns.delete(old);
    ctx.retryWaits.get(old)?.();
    delete g.sessions[racer];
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
    .finally(() => ctx.retrying.delete(tag));
}

export async function applyRaceSendSteering(
  ctx: RaceRoleSupportHost,
  raceId: string,
  sessionId: string,
  text: string,
  attachments: string[] = [],
): Promise<{ delivery: 'steered' }> {
  const g = ctx.groups.get(raceId);
  if (!g) throw new Error('race_not_found');
  const role =
    g.stage === 'building' || g.stage === 'repairing'
      ? 'builder'
      : g.stage === 'auditing'
        ? 'auditor'
        : undefined;
  if (!role || g.interrupted || g.sessions[role] !== sessionId || !ctx.pendingTurns.has(sessionId)) {
    throw new Error('race_not_steerable');
  }
  if (!text.trim() && attachments.length === 0) throw new Error('race_empty_steering');
  const accepted = await ctx.host.steer?.(sessionId, text.trim(), attachments);
  if (!accepted) throw new Error('race_steer_unsupported');
  log.info('race', 'steering delivered', { raceId, sessionId, chars: text.length, attachments: attachments.length });
  return { delivery: 'steered' };
}

function waitRaceRetry(
  retryWaits: Map<string, (userStopped?: boolean) => void>,
  sessionId: string,
  delayMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      retryWaits.delete(sessionId);
      resolve();
    }, delayMs);
    retryWaits.set(sessionId, (userStopped = false) => {
      clearTimeout(timer);
      retryWaits.delete(sessionId);
      reject(new Error(userStopped ? L('已手动停止该角色回合', 'Role turn stopped manually') + USER_STOP_FLAG : 'superseded'));
    });
  });
}

export async function runRaceTurnWithRetry(
  ctx: RaceRoleSupportHost,
  g: RaceGroup,
  sessionId: string,
  text: string,
  cfg: RaceRoleConfig,
  retryText?: string,
  attachments?: string[],
  echoMessageId?: string,
): Promise<string> {
  const maxAttempts = retryText ? 3 : 2;
  const generation = ctx.gen.get(g.id) ?? 0;
  let redeliverOriginal = false;
  for (let attempt = 1; ; attempt++) {
    try {
      const original = attempt === 1 || redeliverOriginal;
      return await ctx.runTurn(g, sessionId, original ? text : (retryText ?? text), cfg, original ? attachments : undefined, attempt === 1 ? echoMessageId : undefined);
    } catch (err) {
      if (!shouldRetryTurnError(err)) throw err;
      if (attempt >= maxAttempts) throw err;
      redeliverOriginal = isNotDeliveredError(err);
      try {
        await waitRaceRetry(ctx.retryWaits, sessionId, 1500 * attempt);
      } catch (waitErr) {
        if (g.stage === 'done' || (ctx.gen.get(g.id) ?? 0) !== generation) throw new Error('superseded');
        throw waitErr;
      }
      if (g.stage === 'done' || (ctx.gen.get(g.id) ?? 0) !== generation) throw new Error('superseded');
    }
  }
}

export function handleRaceChainFailure(
  ctx: RaceRoleSupportHost,
  raceId: string,
  err: unknown,
  lane?: RacerRole,
): void {
  if (lane && ctx.chainActive.has(raceId)) {
    log.warn('race', 'lane retry failed while stage chain alive', { raceId, role: lane }, err);
    return;
  }
  ctx.chainActive.delete(raceId);
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('superseded')) return;
  const kind = classifyChainFailure(err);
  if (kind === 'user-abort') {
    const text = message.replace(USER_STOP_FLAG, '').trim();
    log.warn('race', 'stage chain stopped by user', { raceId }, err);
    const g = ctx.groups.get(raceId);
    if (g) {
      g.error = text;
      g.interrupted = true;
      ctx.touch(g);
    }
    ctx.host.emit(raceId, { type: 'race.error', message: text });
    return;
  }
  if (kind === 'builder-rejected-all') {
    log.warn('race', 'repair stopped for manual review', { raceId }, err);
    ctx.host.emit(raceId, {
      type: 'race.error',
      message: message.replace(REJECT_ALL_FLAG, '').trim(),
    });
    return;
  }
  if (kind === 'audit-stalled') {
    const text = message.replace(AUDIT_STALL_FLAG, '').trim();
    log.warn('race', 'audit stalled for manual review', { raceId }, err);
    const g = ctx.groups.get(raceId);
    if (g) {
      g.error = text;
      g.interrupted = true;
      ctx.touch(g);
    }
    ctx.host.emit(raceId, { type: 'race.error', message: text });
    return;
  }
  log.error('race', 'stage chain failed', { raceId }, err);
  const g = ctx.groups.get(raceId);
  const blocked = kind === 'automated-blocked';
  if (g) {
    g.interrupted = true;
    g.error = blocked ? automatedPromptBlockedDisplayText(message) : message;
    ctx.touch(g);
  }
  ctx.host.emit(raceId, {
    type: 'race.error',
    message: blocked ? automatedPromptBlockedDisplayText(message) : message,
  });
}
