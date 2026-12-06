/**
 * raceJudgingSupport — 裁判预热（`runJudging`）与 AI 初审（`runPreJudge` / `ensurePreJudgeSession`）执行支撑。
 *
 * 与 `RaceOrchestrator.ts` 保持单向依赖（仅 `import type` 引用 `RaceSessionHost`），严禁产生值级环依赖。
 */

import {
  resolveRoleMode,
  type RaceAdoptStrategy,
  type RaceGroup,
  type RaceRole,
  type RaceRoleConfig,
  type RaceStage,
  type RacerRole,
} from '@shared/race';
import { preJudgeModeHasRole } from '@shared/raceSpec';
import type { RaceTransition, RaceTransitionResult } from '@shared/raceReducer';
import { log } from '../log/logger';
import { L } from '../i18n';
import { isSupersededError } from './raceChainError';
import { roleSessionLostError } from './raceRoleSupport';
import {
  continuePrompt,
  finalPlanProblems,
  judgeFusePrompt,
  judgePlanFixPrompt,
  judgeRevisePrompt,
  parsePreJudgeRecommendation,
  preJudgePrompt,
  roleSessionTitle,
  taskWithRaceContext,
  withGuard,
} from './racePrompts';
import type { RaceSessionHost } from './RaceOrchestrator';

export interface RaceJudgingSupportHost {
  readonly host: RaceSessionHost;
  generationOf(raceId: string): number;
  stale(g: RaceGroup, gen: number): boolean;
  setStage(g: RaceGroup, stage: RaceStage): void;
  setRolePreparing(g: RaceGroup, role: RaceRole, preparing: boolean): void;
  isRoleSessionBusy(sessionId: string | undefined): boolean;
  ensureRole(g: RaceGroup, role: Exclude<RaceRole, 'preJudge'>): Promise<string>;
  spawnSingleFlight(spawnKey: string, spec: Parameters<RaceSessionHost['spawn']>[0]): Promise<string>;
  adoptStrategy(raceId: string, strategy: RaceAdoptStrategy, comment?: string): void;
  finalize(raceId: string): void;
  hasSameCwdWriteConflict(g: RaceGroup): boolean;
  racersOf(g: RaceGroup): RacerRole[];
  racerLetter(r: RacerRole): string;
  planKeyOf(r: RacerRole): 'planA' | 'planB' | 'planC';
  rebutKeyOf(r: RacerRole): 'rebuttalA' | 'rebuttalB' | 'rebuttalC';
  needsGuard(role: RaceRole, cfg: RaceRoleConfig): boolean;
  commitTransition(
    g: RaceGroup,
    transition: RaceTransition,
    opts?: { persist?: boolean; emit?: boolean; generation?: number; forceTouch?: boolean },
  ): RaceTransitionResult;
  runTurnWithRetry(
    g: RaceGroup,
    role: RaceRole,
    sessionId: string,
    text: string,
    cfg: RaceRoleConfig,
    retryText?: string,
  ): Promise<string>;
}

export function preJudgeConfigOf(g: RaceGroup): { configRole: 'preJudge' | 'judge'; cfg: RaceRoleConfig } {
  const configRole = g.roles.preJudge ? 'preJudge' : 'judge';
  const cfg = g.roles[configRole];
  if (!cfg) throw new Error(L('裁判角色未配置', 'Judge role not configured'));
  return { configRole, cfg };
}

/** 进入裁判环节：预热裁判会话，随后按 preJudgeMode 推进 designate 自动采纳或 AI 初审。 */
export async function runRaceJudging(ctx: RaceJudgingSupportHost, g: RaceGroup): Promise<void> {
  ctx.commitTransition(g, { type: 'runtime.setChainActive', active: false }, { persist: false, emit: false });
  ctx.setStage(g, 'judging');
  const myGen = ctx.generationOf(g.id);
  const prewarmCfg = g.roles.judge;
  // 只预热裁判会话，不出方案 —— 等用户先选定采纳策略（adoptStrategy），
  // 再按策略 + 评语产出最终方案；之后进入批注/修订循环直到定稿。
  // 预热为尽力而为：失败不得阻断选策略/初审或反杀已切入 runFuse / 已换配新裁判的流程；
  // 真正出方案时由 runFuse -> ensureJudgeForTurn 兜底建会话并按需显式报错。
  try {
    await ctx.ensureRole(g, 'judge');
  } catch (err) {
    const curJudge = g.roles.judge;
    const cfgChanged =
      curJudge.engine !== prewarmCfg.engine || (curJudge.modelId ?? '') !== (prewarmCfg.modelId ?? '');
    log.warn(
      'race',
      'judge session pre-warm failed; continuing judging stage',
      {
        raceId: g.id,
        stale: ctx.stale(g, myGen),
        stage: g.stage,
        adopted: Boolean(g.adopt),
        cfgChanged,
      },
      err,
    );
    if (ctx.stale(g, myGen) || g.stage !== 'judging' || g.adopt) return;
  }
  if (ctx.stale(g, myGen) || g.stage !== 'judging') return;

  // designate 模式：赛前已预置采纳策略，跳过 AI 初审和人工选择，直接走裁判出方案。
  if (g.preJudgeMode === 'designate' && g.designateStrategy && !g.adopt) {
    log.info('race', 'designate mode: auto-adopting preset strategy', {
      raceId: g.id,
      strategy: g.designateStrategy,
    });
    // 必须 emit：渲染层据此乐观设置 adopt 切出 4 选 1 界面（adoptStrategy 本身不广播）。
    ctx.host.emit(g.id, { type: 'race.preJudgeAutoAdopted', strategy: g.designateStrategy });
    ctx.adoptStrategy(g.id, g.designateStrategy, g.designateComment);
    return;
  }

  // AI 初审：在用户选策略前由 AI 评审并给出推荐（suggest/auto 模式）。
  // 失败/降级不阻塞 —— 纯人工 4 选 1 始终可用。
  if (
    (g.preJudgeMode === 'suggest' || g.preJudgeMode === 'auto') &&
    !g.preJudgeRecommendation &&
    !g.preJudgeSettled &&
    !g.adopt &&
    !g.preparingRoles?.includes('preJudge') &&
    !ctx.isRoleSessionBusy(g.sessions.preJudge)
  ) {
    await runRacePreJudge(ctx, g);
  }
}

/** AI 初审失败/降级：记日志、emit 事件、不阻塞（回到纯人工 4 选 1）。 */
function fallBackRacePreJudge(ctx: RaceJudgingSupportHost, g: RaceGroup, reason: string, myGen?: number): void {
  ctx.commitTransition(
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

/** 确保 AI 初审会话存在（独立于裁判会话，避免上下文污染）。 */
export async function ensureRacePreJudgeSession(
  ctx: RaceJudgingSupportHost,
  g: RaceGroup,
  myGen = ctx.generationOf(g.id),
): Promise<string> {
  const existing = g.sessions.preJudge;
  // 存活校验（同 ensureRole）：缓存的 id 可能已被外部删除，复用会抛
  // `unknown session` 并让初审链永久报错。
  if (existing && (ctx.host.isSessionAlive?.(existing) ?? true)) return existing;
  if (existing) {
    log.warn('race', 'preJudge session gone; respawning', { raceId: g.id, sessionId: existing });
    ctx.commitTransition(g, { type: 'role.sessionUnlinked', role: 'preJudge', expectedSessionId: existing });
  }
  const startStage = g.stage;
  const startMode = g.preJudgeMode;
  const { cfg } = preJudgeConfigOf(g);
  const spawnKey = `${g.id}:preJudge:${cfg.engine}:${cfg.modelId ?? ''}`;
  const id = await ctx.spawnSingleFlight(spawnKey, {
    role: 'preJudge',
    engine: cfg.engine,
    cwd: g.cwd,
    modelId: cfg.modelId,
    ...(cfg.effort ? { effort: cfg.effort } : {}),
    ...resolveRoleMode('preJudge', cfg),
    title: roleSessionTitle('preJudge', g.prompt),
    raceId: g.id,
    // 家族挂接：角色会话是宿主对话的后代 —— 家族时间戳冒泡据此把
    // 赛马进行中的宿主行顶到「最近更新」前列。
    parentSessionId: g.parentSessionId,
  });
  if (
    ctx.stale(g, myGen) ||
    g.stage !== startStage ||
    g.adopt ||
    (preJudgeModeHasRole(startMode) && !preJudgeModeHasRole(g.preJudgeMode))
  ) {
    return id;
  }
  const curCfg = preJudgeConfigOf(g).cfg;
  if (curCfg.engine !== cfg.engine || (curCfg.modelId ?? '') !== (cfg.modelId ?? '')) {
    return id;
  }
  const existingAfterSpawn = g.sessions.preJudge;
  if (existingAfterSpawn && (ctx.host.isSessionAlive?.(existingAfterSpawn) ?? true)) {
    return existingAfterSpawn;
  }
  ctx.commitTransition(g, { type: 'role.sessionAssigned', role: 'preJudge', sessionId: id }, { generation: myGen });
  return id;
}

/**
 * ★ AI 初审 —— 在裁判选策略前，由 AI 评审各方方案并给出推荐策略 + 理由。
 * 独立于裁判会话（避免污染裁判上下文），优先用初审专属配置，旧数据回落裁判配置。
 */
export async function runRacePreJudge(ctx: RaceJudgingSupportHost, g: RaceGroup): Promise<void> {
  if (
    g.stage !== 'judging' ||
    g.preJudgeRecommendation ||
    g.adopt ||
    g.preparingRoles?.includes('preJudge') ||
    ctx.isRoleSessionBusy(g.sessions.preJudge)
  ) {
    return;
  }
  const myGen = ctx.generationOf(g.id);
  if (!ctx.commitTransition(g, { type: 'preJudge.reviewing' }).changed) return;
  const stillActivePreJudge = (): boolean =>
    !ctx.stale(g, myGen) && g.stage === 'judging' && preJudgeModeHasRole(g.preJudgeMode) && !g.adopt;
  const sessionGoneReason = (): string =>
    L(
      'AI 初审会话已变更或失效，已回退人工选择',
      'AI pre-judge session changed or became unavailable; falling back to manual selection',
    );
  let preparingSet = true;
  const clearPreparing = (): void => {
    if (!preparingSet) return;
    preparingSet = false;
    if (!ctx.stale(g, myGen)) ctx.setRolePreparing(g, 'preJudge', false);
  };
  ctx.setRolePreparing(g, 'preJudge', true);
  let sessionId: string | undefined;
  let out: string;
  try {
    const initialSpawnCfg = preJudgeConfigOf(g).cfg;
    sessionId = await ensureRacePreJudgeSession(ctx, g, myGen);
    if (!stillActivePreJudge()) return;
    if (g.sessions.preJudge !== sessionId) {
      // 无独立 roles.preJudge 回落 judge 时，建会话期间用户改配了 judge（不递增 generation）：
      // 按新 judge 配置补建一次，绝不静默返回留下 preJudgeSettled: false 死锁。
      const drifted =
        !g.sessions.preJudge &&
        !g.roles.preJudge &&
        (() => {
          const nextCfg = preJudgeConfigOf(g).cfg;
          return nextCfg.engine !== initialSpawnCfg.engine || (nextCfg.modelId ?? '') !== (initialSpawnCfg.modelId ?? '');
        })();
      if (drifted) {
        sessionId = await ensureRacePreJudgeSession(ctx, g, myGen);
        if (!stillActivePreJudge()) return;
      }
      if (g.sessions.preJudge !== sessionId) {
        fallBackRacePreJudge(ctx, g, sessionGoneReason(), myGen);
        return;
      }
    }
    // P2-1：在 ensureRacePreJudgeSession 之后重读最新配置，确保建会话期间仅调 effort 时本回合即刻生效。
    const { configRole, cfg } = preJudgeConfigOf(g);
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
    const racers = ctx.racersOf(g).map((r) => ({
      label: ctx.racerLetter(r),
      plan: art[ctx.planKeyOf(r)] ?? '',
      rebuttal: art[ctx.rebutKeyOf(r)] ?? '',
    }));
    const turnPromise = ctx.runTurnWithRetry(
      g,
      'preJudge',
      sessionId,
      withGuard(
        preJudgePrompt(taskWithRaceContext(g), racers, (g.eliminated ?? []).map((r) => ctx.racerLetter(r))),
        ctx.needsGuard('preJudge', cfg),
      ),
      cfg,
      continuePrompt(),
    );
    clearPreparing();
    out = await turnPromise;
  } catch (err) {
    if (!stillActivePreJudge()) {
      return;
    }
    const reason =
      sessionId !== undefined && g.sessions.preJudge !== sessionId
        ? sessionGoneReason()
        : err instanceof Error
          ? err.message
          : String(err);
    fallBackRacePreJudge(ctx, g, reason, myGen);
    return;
  } finally {
    clearPreparing();
  }
  if (!stillActivePreJudge()) {
    return;
  }
  if (g.sessions.preJudge !== sessionId) {
    fallBackRacePreJudge(ctx, g, sessionGoneReason(), myGen);
    return;
  }
  const parsed = parsePreJudgeRecommendation(
    out,
    ctx.racersOf(g).map((r) => ctx.racerLetter(r)),
  );
  if (!parsed) {
    fallBackRacePreJudge(ctx, g, L('AI 初审输出无法解析', 'AI pre-judge output unparseable'), myGen);
    return;
  }
  const recRes = ctx.commitTransition(g, { type: 'preJudge.recommend', recommendation: parsed }, { generation: myGen });
  if (!recRes.changed) return;
  // auto 模式：自动采纳 → runFuse → autoFinalize（链式推进）。
  if (g.preJudgeMode === 'auto') {
    ctx.host.emit(g.id, { type: 'race.preJudgeAutoAdopted', strategy: parsed.strategy });
    ctx.adoptStrategy(g.id, parsed.strategy);
  }
  // suggest 模式：等用户在 UI 上点"采纳"或自己改。
}

/** 裁判出方案/修订前确保会话就绪：需新建会话时同步挂 `preparingRoles('judge')`，避免异步 spawn 期间被仅调 effort 重复拉起。 */
async function ensureRaceJudgeForTurn(
  ctx: RaceJudgingSupportHost,
  g: RaceGroup,
  myGen: number,
): Promise<{ judgeId: string; clearPreparing: () => void }> {
  const needsSpawn = !g.sessions.judge || !(ctx.host.isSessionAlive?.(g.sessions.judge) ?? true);
  let preparingSet = false;
  const clearPreparing = (): void => {
    if (!preparingSet) return;
    preparingSet = false;
    if (!ctx.stale(g, myGen)) ctx.setRolePreparing(g, 'judge', false);
  };
  if (needsSpawn) {
    ctx.setRolePreparing(g, 'judge', true);
    preparingSet = true;
  }
  try {
    const judgeId = await ctx.ensureRole(g, 'judge');
    return { judgeId, clearPreparing };
  } catch (err) {
    clearPreparing();
    throw err;
  }
}

/** 裁判按已定策略出方案（adoptStrategy 与重启恢复共用）。 */
export async function runRaceFuse(ctx: RaceJudgingSupportHost, g: RaceGroup): Promise<void> {
  const adopt = g.adopt;
  if (!adopt) return;
  const myGen = ctx.generationOf(g.id);
  const aliveJudgeId =
    g.sessions.judge && (ctx.host.isSessionAlive?.(g.sessions.judge) ?? true) ? g.sessions.judge : undefined;
  let judgeId: string;
  let clearPreparing: () => void;
  if (aliveJudgeId) {
    judgeId = aliveJudgeId;
    clearPreparing = () => undefined;
  } else {
    ({ judgeId, clearPreparing } = await ensureRaceJudgeForTurn(ctx, g, myGen));
  }
  let plan: string;
  try {
    if (ctx.stale(g, myGen) || g.stage !== 'judging' || g.adopt !== adopt) return;
    if (g.sessions.judge !== judgeId) throw roleSessionLostError('judge');
    const cfg = g.roles.judge;
    const art = g.artifacts ?? {};
    const turnPromise = ctx.runTurnWithRetry(
      g,
      'judge',
      judgeId,
      withGuard(
        judgeFusePrompt(
          taskWithRaceContext(g),
          ctx.racersOf(g).map((r) => ({
            label: ctx.racerLetter(r),
            plan: art[ctx.planKeyOf(r)] ?? '',
            rebuttal: art[ctx.rebutKeyOf(r)] ?? '',
          })),
          adopt.strategy,
          adopt.comment,
          (g.eliminated ?? []).map((r) => ctx.racerLetter(r)),
        ),
        ctx.needsGuard('judge', cfg),
      ),
      cfg,
      continuePrompt(),
    );
    clearPreparing();
    try {
      plan = await turnPromise;
    } catch (err) {
      if (ctx.stale(g, myGen) || g.stage !== 'judging' || g.adopt !== adopt) return;
      if (isSupersededError(err) && g.sessions.judge !== judgeId) {
        throw roleSessionLostError('judge');
      }
      throw err;
    }
  } finally {
    clearPreparing();
  }
  if (ctx.stale(g, myGen) || g.stage !== 'judging' || g.adopt !== adopt) return;
  if (g.sessions.judge !== judgeId) throw roleSessionLostError('judge');
  // 完整性门槛：裁判把方案写成「状态声明/占位符」（如只写"已完成"或
  // 指向外部审批）时，自动重出一次；仍不合格则停等人工，不进 building。
  const cfg = g.roles.judge;
  const problems = finalPlanProblems(plan);
  if (problems.length) {
    let retried: string;
    try {
      retried = await ctx.runTurnWithRetry(
        g,
        'judge',
        judgeId,
        withGuard(judgePlanFixPrompt(plan, problems), ctx.needsGuard('judge', cfg)),
        cfg,
        continuePrompt(),
      );
    } catch (err) {
      if (ctx.stale(g, myGen) || g.stage !== 'judging' || g.adopt !== adopt) return;
      if (isSupersededError(err) && g.sessions.judge !== judgeId) {
        throw roleSessionLostError('judge');
      }
      throw err;
    }
    if (ctx.stale(g, myGen) || g.stage !== 'judging' || g.adopt !== adopt) return;
    if (g.sessions.judge !== judgeId) throw roleSessionLostError('judge');
    const stillProblems = finalPlanProblems(retried);
    if (stillProblems.length) {
      log.warn('race', 'judge produced non-auditable final plan', { raceId: g.id, problems: stillProblems });
      ctx.commitTransition(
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
  const res = ctx.commitTransition(g, { type: 'finalPlan.set', plan }, { generation: myGen });
  if (!res.changed) return;
  // 全自动 / 指定选手模式：跳过批注定稿，直接进 builder（审计兜底）。
  if (g.preJudgeMode === 'auto' || g.preJudgeMode === 'designate') {
    if (ctx.hasSameCwdWriteConflict(g)) {
      log.warn('race', 'auto finalize braked due to same-cwd write conflict', { raceId: g.id, cwd: g.cwd });
      ctx.commitTransition(
        g,
        {
          type: 'error.set',
          role: 'judge',
          message: L(
            '同工作区有另一场赛马正在实施或审计，已自动暂停于定稿环节以避免写盘冲突；请待其结束后点击确认实施。',
            'Another race in the same workspace is currently implementing or auditing; auto-start paused at judging to avoid write conflicts.',
          ),
        },
        { generation: myGen },
      );
      return;
    }
    ctx.host.emit(g.id, { type: 'race.autoFinalized', version: g.finalPlanVersion });
    ctx.finalize(g.id);
  }
}

/** 按批注修订方案（reviseJudge 与重启恢复共用）。 */
export async function runRaceRevise(ctx: RaceJudgingSupportHost, g: RaceGroup, annotation: string): Promise<void> {
  const myGen = ctx.generationOf(g.id);
  const aliveJudgeId =
    g.sessions.judge && (ctx.host.isSessionAlive?.(g.sessions.judge) ?? true) ? g.sessions.judge : undefined;
  let judgeId: string;
  let clearPreparing: () => void;
  if (aliveJudgeId) {
    judgeId = aliveJudgeId;
    clearPreparing = () => undefined;
  } else {
    ({ judgeId, clearPreparing } = await ensureRaceJudgeForTurn(ctx, g, myGen));
  }
  let plan: string;
  try {
    if (ctx.stale(g, myGen) || g.stage !== 'judging') return;
    if (g.sessions.judge !== judgeId) throw roleSessionLostError('judge');
    const cfg = g.roles.judge;
    const turnPromise = ctx.runTurnWithRetry(
      g,
      'judge',
      judgeId,
      withGuard(judgeRevisePrompt(g.finalPlan ?? '', annotation), ctx.needsGuard('judge', cfg)),
      cfg,
      continuePrompt(),
    );
    clearPreparing();
    try {
      plan = await turnPromise;
    } catch (err) {
      if (ctx.stale(g, myGen) || g.stage !== 'judging') return;
      if (isSupersededError(err) && g.sessions.judge !== judgeId) {
        throw roleSessionLostError('judge');
      }
      throw err;
    }
  } finally {
    clearPreparing();
  }
  if (ctx.stale(g, myGen) || g.stage !== 'judging') return;
  if (g.sessions.judge !== judgeId) throw roleSessionLostError('judge');
  // 修订后仍须可审计；不合格时保留上一版，不让坏方案覆盖好方案。
  const problems = finalPlanProblems(plan);
  if (problems.length) {
    log.warn('race', 'judge revision not auditable, keeping previous plan', { raceId: g.id, problems });
    ctx.commitTransition(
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
  ctx.commitTransition(g, { type: 'finalPlan.set', plan }, { generation: myGen });
}
