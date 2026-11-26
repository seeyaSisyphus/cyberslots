import { raceCommandAllowed } from '@shared/raceMachine';
import {
  type RaceCreateRequest,
  type RaceGroup,
  type RacePreJudgeMode,
  type RaceReopenOptions,
  type RaceRepairRound,
  type RaceRole,
  type RaceRoleConfig,
  type RaceSetPreJudgeModeOptions,
  type RaceAdoptStrategy,
  sameCwdWriteConflicts,
  strategyTargetRacer,
  validateDesignateStrategy,
} from '@shared/race';
import { raceRoleConfigOf } from '@shared/raceRoleState';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import { preJudgeModeHasRole } from '@shared/raceSpec';
import type { RaceRuntimeState, RaceTransition, RaceTransitionResult } from '@shared/raceReducer';
import { log } from '../log/logger';
import type { RaceSessionHost } from './RaceOrchestrator';
import { continueBuildPrompt, repairPrompt, type BuilderHandoffContext } from './racePrompts';
import {
  cleanRollbackFailedError,
  clipTailText,
  collectBuilderSessionIds,
  normalizeRaceRoleConfig,
  resolveUpdatedRaceRoleConfig,
} from './raceRoleSupport';
import type { RoleTurnRunner } from './RoleTurnRunner';

export interface RaceReopenSupportHost {
  readonly groups: Map<string, RaceGroup>;
  readonly host: RaceSessionHost;
  readonly roleRunner: RoleTurnRunner;
  runtimeOf(raceId: string): RaceRuntimeState;
  isRoleSessionBusy?: (sessionId: string | undefined) => boolean;
  clearInterrupted?: (g: RaceGroup, emitStage?: boolean, persist?: boolean) => boolean;
  commitTransition(
    g: RaceGroup,
    transition: RaceTransition,
    opts?: { persist?: boolean; emit?: boolean; generation?: number; forceTouch?: boolean },
  ): RaceTransitionResult;
  adoptStrategy(raceId: string, strategy: RaceAdoptStrategy, comment?: string): void;
  resume(raceId: string, opts?: { forceTakeover?: boolean }): void;
  safe(raceId: string, fn: () => Promise<void>): Promise<void>;
  runPreJudge(g: RaceGroup): Promise<void>;
  runRepair(g: RaceGroup, trigger: NonNullable<RaceGroup['audit']>): Promise<void>;
  runAuditing(g: RaceGroup): Promise<void>;
}

/** 当前工作区是否存在另一场正在写盘或审计（且未停摆）的赛马。 */
export function hasSameCwdWriteConflict(
  groups: Map<string, RaceGroup>,
  raceId: string,
  cwd: string,
): boolean {
  return sameCwdWriteConflicts([...groups.values()], cwd, raceId).length > 0;
}

/** §4.1b：从「修复预算耗尽未交付 (undelivered)」显式追加轮数重进 repairing。 */
export function applyRaceReopen(
  ctx: RaceReopenSupportHost,
  raceId: string,
  opts: RaceReopenOptions = {},
): void {
  const g = ctx.groups.get(raceId);
  if (!g || !raceCommandAllowed(g, { type: 'reopen' }).ok) return;
  if (!opts.forceConcurrentWrite && hasSameCwdWriteConflict(ctx.groups, raceId, g.cwd)) {
    throw new Error('race_cwd_write_conflict');
  }

  let nextBuilderConfig: RaceRoleConfig | undefined;
  let respawn = false;
  if (opts.builderConfig) {
    const prev = g.roles.builder;
    const resolved = resolveUpdatedRaceRoleConfig('builder', opts.builderConfig, prev, Boolean(g.sessions.builder));
    const presetChanged = (prev.agentPreset ?? undefined) !== (resolved.agentPreset ?? undefined);
    const changed =
      prev.engine !== resolved.engine ||
      prev.modelId !== resolved.modelId ||
      prev.effort !== resolved.effort ||
      presetChanged;
    if (changed) {
      nextBuilderConfig = resolved;
      respawn = prev.engine !== resolved.engine || prev.modelId !== resolved.modelId || presetChanged;
    }
  }

  const revertChanges = Boolean(opts.revertBuilderChanges);
  const priorBuilderIds = revertChanges ? collectBuilderSessionIds(g) : [];
  const prevBuilderId = g.sessions.builder;
  const retireBuilderSession = Boolean(respawn || revertChanges);
  const willAsyncRevert = Boolean(revertChanges && priorBuilderIds.length > 0 && ctx.host.revertBuilderSessions);

  const res = ctx.commitTransition(g, {
    type: 'repair.reopen',
    addRounds: opts.addRounds,
    ...(nextBuilderConfig ? { builderConfig: nextBuilderConfig } : {}),
    ...(retireBuilderSession ? { retireBuilderSession: true } : {}),
    ...(revertChanges ? { revertBuilderChanges: true } : {}),
    ...(willAsyncRevert ? { revertingBuilder: true } : {}),
  });
  if (!res.changed) return;

  if (!revertChanges && respawn && prevBuilderId) {
    ctx.commitTransition(g, {
      type: 'role.recordHandoff',
      handoff: {
        reason: 'stopped',
        fromSessionId: prevBuilderId,
        stage: 'repairing',
        repairRound: g.repairRound,
      },
    });
  }

  log.info('race', 'undelivered race reopened', {
    raceId: g.id,
    addRounds: opts.addRounds,
    maxRepairRounds: g.maxRepairRounds,
    swapBuilder: Boolean(nextBuilderConfig),
    revertChanges,
  });

  const gen = ctx.runtimeOf(g.id).generation;
  void ctx.safe(g.id, async () => {
    if (willAsyncRevert && ctx.host.revertBuilderSessions) {
      let revertedOk = false;
      try {
        const revertRes = await ctx.host.revertBuilderSessions(g.parentSessionId, priorBuilderIds, g.cwd);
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
    }
    if (ctx.runtimeOf(g.id).generation !== gen || g.stage === 'done') return;
    if (g.audit && !g.audit.passed) {
      await ctx.runRepair(g, g.audit);
    } else {
      await ctx.runAuditing(g);
    }
  });
}

function normalizePreJudgeConfig(cfg: RaceRoleConfig): RaceRoleConfig {
  const normalized = normalizeRaceRoleConfig('preJudge', cfg);
  const preset = sanitizeRaceRoleAgentPreset('preJudge', normalized.engine, normalized.agentPreset);
  const effort = typeof normalized.effort === 'string' && normalized.effort.trim() ? normalized.effort.trim().slice(0, 64) : undefined;
  return {
    engine: normalized.engine,
    modelId: typeof normalized.modelId === 'string' ? normalized.modelId.trim().slice(0, 200) : '',
    ...(effort ? { effort } : {}),
    ...(preset ? { agentPreset: preset } : {}),
  };
}

/** §4.3C：赛中切换 AI 初审模式（planning / rebuttal / 未采纳 judging 允许）。 */
export function applyRaceSetPreJudgeMode(
  ctx: RaceReopenSupportHost,
  raceId: string,
  opts: RaceSetPreJudgeModeOptions,
): void {
  const g = ctx.groups.get(raceId);
  if (!g || !raceCommandAllowed(g, { type: 'setPreJudgeMode' }).ok) return;
  if (opts.mode === 'designate') {
    if (!opts.designateStrategy) {
      throw new Error('race_invalid_state');
    }
    const target = strategyTargetRacer(opts.designateStrategy);
    if (target && (!g.roles[target] || g.eliminated?.includes(target))) {
      throw new Error('race_invalid_state');
    }
  }

  const prevMode: RacePreJudgeMode = g.preJudgeMode ?? 'off';
  const hasPreJudge = preJudgeModeHasRole(opts.mode);
  const leavingPreJudge = !hasPreJudge && preJudgeModeHasRole(prevMode);
  const preJudgeConfig =
    hasPreJudge && opts.preJudgeConfig ? normalizePreJudgeConfig(opts.preJudgeConfig) : undefined;
  const prevCfg = raceRoleConfigOf(g.roles, 'preJudge');
  const preJudgeRespawn = Boolean(
    preJudgeConfig &&
      (!prevCfg ||
        prevCfg.engine !== preJudgeConfig.engine ||
        (prevCfg.modelId ?? '') !== (preJudgeConfig.modelId ?? '')),
  );
  const preJudgeSessionId = g.sessions.preJudge;
  const preJudgeBusy = Boolean(
    preJudgeSessionId &&
      (ctx.isRoleSessionBusy ? ctx.isRoleSessionBusy(preJudgeSessionId) : ctx.roleRunner.isSessionBusy(preJudgeSessionId)),
  );
  // 区分「真实在途初审协程」与「已降级/手动停止但旧会话仍在异步退场」：后者不得阻断新切入的 suggest/auto 起跑。
  const preJudgeLoopActive =
    !g.preJudgeSettled &&
    (Boolean(g.preparingRoles?.includes('preJudge')) ||
      Boolean(preJudgeSessionId && ctx.roleRunner.isRoleTurnSettling(g.id, 'preJudge', preJudgeSessionId)));
  const shouldRetireStaleBusy =
    !leavingPreJudge &&
    !preJudgeRespawn &&
    !preJudgeLoopActive &&
    Boolean(preJudgeSessionId) &&
    preJudgeBusy &&
    g.stage === 'judging' &&
    !g.adopt &&
    !g.preJudgeRecommendation;

  if (leavingPreJudge && preJudgeSessionId) {
    ctx.roleRunner.abortRoleTurn(g.id, 'preJudge', 'supersede');
  } else if ((preJudgeRespawn || shouldRetireStaleBusy) && preJudgeSessionId) {
    ctx.roleRunner.abortRoleTurn(g.id, 'preJudge', 'retire-session');
  }

  const res = ctx.commitTransition(g, {
    type: 'preJudge.setMode',
    mode: opts.mode,
    ...(preJudgeConfig ? { preJudgeConfig } : {}),
    ...(opts.mode === 'designate'
      ? { designateStrategy: opts.designateStrategy, designateComment: opts.designateComment }
      : {}),
  });
  if (!res.changed) return;

  log.info('race', 'pre-judge mode updated mid-race', {
    raceId: g.id,
    stage: g.stage,
    from: prevMode,
    to: opts.mode,
    hasPreJudgeConfig: Boolean(preJudgeConfig),
  });

  if (g.stage !== 'judging' || g.adopt) return;
  if (opts.mode === 'off') {
    ctx.clearInterrupted?.(g, true);
    return;
  }
  if (opts.mode === 'designate' && opts.designateStrategy) {
    ctx.host.emit(g.id, { type: 'race.preJudgeAutoAdopted', strategy: opts.designateStrategy });
    ctx.adoptStrategy(g.id, opts.designateStrategy, opts.designateComment);
    return;
  }
  if (opts.mode === 'auto' && g.preJudgeRecommendation) {
    ctx.host.emit(g.id, { type: 'race.preJudgeAutoAdopted', strategy: g.preJudgeRecommendation.strategy });
    ctx.adoptStrategy(g.id, g.preJudgeRecommendation.strategy);
    return;
  }
  if (opts.mode === 'suggest' && g.preJudgeRecommendation) {
    ctx.clearInterrupted?.(g, true);
    return;
  }
  if ((opts.mode === 'suggest' || opts.mode === 'auto') && !g.preJudgeRecommendation) {
    if (preJudgeLoopActive && !preJudgeRespawn) return;
    ctx.clearInterrupted?.(g, true);
    void ctx.safe(g.id, () => ctx.runPreJudge(g));
  }
}

/** 校验并归一化换执行者时的配置字段，供 roleTune 与单元测试复用。 */
export function isSameRaceRoleConfig(a: RaceRoleConfig, b: RaceRoleConfig): boolean {
  return (
    a.engine === b.engine &&
    a.modelId === b.modelId &&
    a.effort === b.effort &&
    (a.agentPreset ?? undefined) === (b.agentPreset ?? undefined)
  );
}

/** 确保合法的 PreJudge 角色配置（仅供类型完整性校验）。 */
export function isRoleValidForReopen(role: RaceRole): boolean {
  return role === 'builder';
}

/** 建场前置校验：同宿主活跃冲突 + designateStrategy 合法性。 */
export function validateRaceCreatePreconditions(
  groups: ReadonlyMap<string, RaceGroup>,
  req: RaceCreateRequest,
): void {
  if (req.parentSessionId) {
    for (const existing of groups.values()) {
      if (existing.parentSessionId === req.parentSessionId && existing.stage !== 'done') {
        throw new Error('race_host_active_conflict');
      }
    }
  }
  const designateCheck = validateDesignateStrategy(
    req.preJudgeMode ?? 'off',
    req.designateStrategy,
    { hasRacerC: Boolean(req.roles?.racerC) },
  );
  if (!designateCheck.ok) {
    throw new Error('invalid_params: designateStrategy');
  }
}

/** 汇总历任 builder 的改动摘要（单会话直走 changesDigest；多会话优先 changesDigestMany）。 */
export async function builderChangesDigest(
  host: Pick<RaceSessionHost, 'changesDigest' | 'changesDigestMany'>,
  g: RaceGroup,
  excludeSessionId?: string,
): Promise<string> {
  const ids = collectBuilderSessionIds(g).filter((sid) => sid !== excludeSessionId);
  if (ids.length === 0) return '';
  if (ids.length === 1) return host.changesDigest(ids[0]!);
  if (host.changesDigestMany) return host.changesDigestMany(ids);
  const parts = (await Promise.all(ids.map((sid) => host.changesDigest(sid))))
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.join('\n');
}

/** 收集新 Builder 上场时的交接上下文（cleanRedo / 仅有用户指令 / 脏交接）。 */
export async function collectBuilderHandoffContext(
  host: RaceSessionHost,
  g: RaceGroup,
  builderId: string,
  stage: 'building' | 'repairing',
  myGen: number,
  stale: (g: RaceGroup, gen: number) => boolean,
): Promise<BuilderHandoffContext | undefined> {
  const userNotes = g.stageNotes?.builder?.map((n) => n.text).filter(Boolean);
  if (g.cleanRedo) {
    return {
      cleanRedo: true,
      ...(userNotes?.length ? { userNotes } : {}),
    };
  }
  const priorIds = collectBuilderSessionIds(g).filter((sid) => sid !== builderId);
  const note = g.builderHandoff?.stage === stage ? g.builderHandoff : undefined;
  if (!priorIds.length && !note && !userNotes?.length) return undefined;
  if (!priorIds.length && !note) {
    return { userNotes };
  }
  let changesDigest: string | undefined;
  if (priorIds.length) {
    try {
      const digest = await builderChangesDigest(host, g, builderId);
      if (digest.trim()) changesDigest = digest;
    } catch (err) {
      log.warn('race', 'failed to collect prior builder changes digest for handoff', { raceId: g.id, builderId, stage }, err);
    }
    if (stale(g, myGen)) return undefined;
  }
  let lastProgress = note?.lastProgress;
  if (!lastProgress && priorIds.length) {
    try {
      lastProgress = clipTailText(host.transcript(priorIds[priorIds.length - 1]!), 1500);
    } catch {
      lastProgress = undefined;
    }
  }
  return {
    reason: note?.reason,
    ...(priorIds.length ? { hasPriorBuilder: true } : {}),
    changesDigest,
    errorSummary: note?.errorSummary,
    lastProgress,
    userNotes,
  };
}

/** 构造修复回合发给执行者的提示词与方案投递标记。 */
export async function prepareRepairTurnPrompt(
  deps: { host: RaceSessionHost; stale: (g: RaceGroup, gen: number) => boolean },
  g: RaceGroup,
  entry: RaceRepairRound,
  builderId: string,
  resuming: boolean,
  myGen: number,
): Promise<{ stale: boolean; needsPlanHandoff: boolean; promptText: string }> {
  const finalPlan = g.finalPlan?.trim() ? g.finalPlan : undefined;
  const cleanRedo = Boolean(g.cleanRedo);
  const needsPlanHandoff = !resuming && !g.builderPlanSessions?.includes(builderId) && Boolean(finalPlan);
  const handoff =
    needsPlanHandoff || cleanRedo
      ? await collectBuilderHandoffContext(deps.host, g, builderId, 'repairing', myGen, deps.stale)
      : undefined;
  if (deps.stale(g, myGen)) {
    return { stale: true, needsPlanHandoff: false, promptText: '' };
  }
  const promptText = resuming
    ? continueBuildPrompt()
    : repairPrompt(entry.trigger.issues, {
        ...(cleanRedo ? { cleanRedo: true } : {}),
        ...(needsPlanHandoff
          ? { finalPlan, ...(cleanRedo ? {} : { changesDigest: handoff?.changesDigest }), handoff }
          : cleanRedo && handoff
            ? { handoff }
            : {}),
        ...(entry.trigger.body?.trim() ? { auditBody: entry.trigger.body } : {}),
      });
  return { stale: false, needsPlanHandoff, promptText };
}

/** 恢复时读取或补全尚未收笔的修复轮次；已收笔或已有 outcome 返回 undefined。 */
export function openRepairRoundForResume(
  ctx: Pick<RaceReopenSupportHost, 'commitTransition'>,
  g: RaceGroup,
  startedAt: number,
): RaceRepairRound | undefined {
  const hist = g.repairHistory;
  const last = hist?.[hist.length - 1];
  if (last) {
    if (last.outcome || (last.decision !== 'reject_all' && (Boolean(last.decision) || last.endedAt !== undefined))) {
      return undefined;
    }
    return last;
  }
  const res = ctx.commitTransition(g, { type: 'repair.ensureRoundFromAudit', startedAt });
  if (!res.changed) return undefined;
  return g.repairHistory?.[0];
}
