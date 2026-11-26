/**
 * raceM3Ui — M3 赛马 UX 共享纯派生与状态判定工具（双端零分叉、无平台依赖）。
 *
 * 收口范围：
 *  - §4.2 换执行者改动清单判定与回退资格（resolveBuilderSwapRollbackState）
 *  - §4.3A 宿主对话并发写锁键与生效判定（resolveEffectiveHostRaceLock / hasActiveHostRace）
 *  - §4.3B 同工作区冲突错误识别（isRaceCwdConflictError / isRaceHostConflictError）
 *  - §4.4 宿主历史赛马拆分与配置克隆载荷构造（partitionHostRaces / buildRaceCloneSource）
 */

import {
  DEFAULT_REOPEN_ADD_ROUNDS,
  availableDesignateStrategies,
  clampReopenRounds,
  isDesignateStrategyValid,
  normalizeDesignateStrategy,
  raceCwdGroupId,
  resolveHostRaceLock,
  sameCwdActiveRaces,
  sameCwdWriteConflicts,
  sanitizeRaceMaxRepairRounds,
  strategyTargetRacer,
  validateDesignateStrategy,
  type DesignateStrategyValidationContext,
  type DesignateStrategyValidationResult,
  type RaceAdoptStrategy,
  type RaceCwdConflictTarget,
  type RaceHostLockInfo,
  type RaceMaxRepairRounds,
  type RacePreJudgeMode,
  type RaceRole,
  type RaceRoleConfig,
  type RaceStage,
  type RaceUpdateRoleOptions,
} from './race';
import type { RaceViewBodies, RaceViewModel } from './raceViewModel';

export {
  availableDesignateStrategies,
  isDesignateStrategyValid,
  normalizeDesignateStrategy,
  raceCwdGroupId,
  sameCwdActiveRaces,
  sameCwdWriteConflicts,
  strategyTargetRacer,
  validateDesignateStrategy,
  type DesignateStrategyValidationContext,
  type DesignateStrategyValidationResult,
  type RaceCwdConflictTarget,
};

export type BuilderHandoverMode = 'keep' | 'revert';

export interface RaceCloneSource {
  raceId: string;
  prompt: string;
  cwd?: string;
  cwdGroupId?: string;
  parentSessionId?: string;
  roles: Partial<Record<RaceRole, RaceRoleConfig>>;
  includeC: boolean;
  preJudgeMode: RacePreJudgeMode;
  designateStrategy?: RaceAdoptStrategy;
  designateComment?: string;
  maxRepairRounds: RaceMaxRepairRounds;
}

export interface RaceBuilderSwapRollbackState {
  visible: boolean;
  fileCount: number;
  canRollback: boolean;
  unavailableReason?: string;
  files: string[];
}

export interface EffectiveHostRaceLock {
  lock: RaceHostLockInfo;
  lockKey: string;
  locked: boolean;
}

export function raceHostLockKey(lock: Pick<RaceHostLockInfo, 'raceId' | 'stage'>): string {
  return `${lock.raceId}:${lock.stage}`;
}

export function resolveEffectiveHostRaceLock(
  races: ReadonlyArray<Pick<RaceViewModel<string>, 'id' | 'parentSessionId' | 'stage' | 'interrupted' | 'updatedAt'>>,
  sessionId: string | undefined,
  unlockedKeys: Readonly<Record<string, boolean | undefined>>,
): EffectiveHostRaceLock | null {
  if (!sessionId) return null;
  const hostRaces = races
    .filter((r) => r.parentSessionId === sessionId && r.stage !== 'done')
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  for (const race of hostRaces) {
    const lock = resolveHostRaceLock(race);
    if (!lock) continue;
    const lockKey = raceHostLockKey(lock);
    return {
      lock,
      lockKey,
      locked: unlockedKeys[lockKey] !== true,
    };
  }
  return null;
}

export function hasActiveHostRace(
  races: ReadonlyArray<Pick<RaceViewModel<string>, 'id' | 'parentSessionId' | 'stage'>>,
  sessionId: string | undefined,
  excludeRaceId?: string,
): boolean {
  if (!sessionId) return false;
  return races.some(
    (r) =>
      r.id !== excludeRaceId &&
      r.parentSessionId === sessionId &&
      r.stage !== 'done' &&
      r.stage !== 'config',
  );
}

export function partitionHostRaces<
  T extends Pick<RaceViewModel<string>, 'id' | 'parentSessionId' | 'stage' | 'updatedAt'>,
>(races: readonly T[], sessionId: string | undefined): { unfinished: T[]; finished: T[] } {
  if (!sessionId) return { unfinished: [], finished: [] };
  const owned = races
    .filter((r) => r.parentSessionId === sessionId && r.stage !== 'config')
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return {
    unfinished: owned.filter((r) => r.stage !== 'done'),
    finished: owned.filter((r) => r.stage === 'done'),
  };
}

export function buildRaceCloneSource<TEngine extends string = string>(
  race: Pick<
    RaceViewModel<TEngine>,
    'id' | 'prompt' | 'cwd' | 'cwdGroupId' | 'parentSessionId' | 'roles' | 'preJudgeMode' | 'designateStrategy' | 'maxRepairRounds'
  > & { bodies?: Pick<RaceViewBodies, 'designateComment'> },
): RaceCloneSource {
  const roles: Partial<Record<RaceRole, RaceRoleConfig>> = {};
  for (const [role, cfg] of Object.entries(race.roles) as Array<[RaceRole, RaceRoleConfig | undefined]>) {
    if (!cfg) continue;
    roles[role] = {
      engine: cfg.engine,
      modelId: cfg.modelId,
      ...(cfg.effort ? { effort: cfg.effort } : {}),
      ...(cfg.agentPreset ? { agentPreset: cfg.agentPreset } : {}),
    };
  }
  const cwdGroupId = race.cwdGroupId ?? raceCwdGroupId(race.cwd);
  const designateComment = race.bodies?.designateComment?.trim() ? race.bodies.designateComment : undefined;
  return {
    raceId: race.id,
    prompt: race.prompt,
    cwd: race.cwd,
    ...(cwdGroupId ? { cwdGroupId } : {}),
    parentSessionId: race.parentSessionId,
    roles,
    includeC: Boolean(race.roles.racerC),
    preJudgeMode: race.preJudgeMode ?? 'off',
    designateStrategy: race.designateStrategy,
    ...(designateComment !== undefined ? { designateComment } : {}),
    maxRepairRounds: sanitizeRaceMaxRepairRounds(race.maxRepairRounds),
  };
}

export function resolveBuilderSwapRollbackState<TEngine extends string = string>(
  race: Pick<RaceViewModel<TEngine>, 'stage' | 'roles' | 'roleViews'> & {
    sessions?: RaceViewModel<TEngine>['sessions'];
    surfaceCanReopen: boolean;
  },
  tunedRoles: readonly RaceRole[],
  nextBuilderDraft: { engine: string; modelId: string } | undefined,
  baselineBuilder?: { engine: string; modelId?: string },
): RaceBuilderSwapRollbackState {
  const empty: RaceBuilderSwapRollbackState = { visible: false, fileCount: 0, canRollback: false, files: [] };
  if (!(tunedRoles as readonly string[]).includes('builder')) return empty;
  const validStage = race.stage === 'building' || race.stage === 'repairing' || race.surfaceCanReopen;
  if (!validStage || !nextBuilderDraft) return empty;
  const prev = baselineBuilder ?? race.roles.builder;
  if (!prev) return empty;
  const respawn =
    prev.engine !== nextBuilderDraft.engine || (prev.modelId ?? '').trim() !== nextBuilderDraft.modelId.trim();
  const hasBuilderSession =
    race.sessions !== undefined
      ? Boolean(race.sessions.builder)
      : (race.roleViews.builder?.hasSession ?? true);
  // P1-6: 若前次换执行者/reopen 回滚失败，sessions.builder 已被清掉但 roles.builder 已落新模型；
  // 再次打开调校弹窗未切第 3 模型时，只要仍有前任未回滚改动且无活跃 builder 会话，仍须展示交接/回滚重试栏。
  if (!respawn && hasBuilderSession) return empty;
  const summary = race.roleViews.builder?.builderChangeSummary;
  if (!summary || summary.fileCount <= 0) return empty;
  return {
    visible: true,
    fileCount: summary.fileCount,
    canRollback: summary.canRollback,
    unavailableReason: summary.unavailableReason,
    files: summary.files ?? [],
  };
}

export type RaceHistoryOutcomeKey =
  | 'raceResultDeliveredOverride'
  | 'raceResultDelivered'
  | 'raceResultNotDelivered'
  | 'raceResultAborted';

/** 历史赛马列表行终局标签键（双端共享，区分已交付/人工放行/未交付/已中止）。 */
export function resolveRaceHistoryOutcomeKey(
  race: Pick<RaceViewModel<string>, 'outcomeKind' | 'delivered' | 'auditOverridden'>,
): RaceHistoryOutcomeKey {
  if (race.outcomeKind === 'aborted') return 'raceResultAborted';
  if (race.delivered || race.outcomeKind === 'delivered') {
    return race.auditOverridden ? 'raceResultDeliveredOverride' : 'raceResultDelivered';
  }
  return 'raceResultNotDelivered';
}

export function stepReopenRounds(current: number, delta: -1 | 1): number {
  return clampReopenRounds(current + delta, DEFAULT_REOPEN_ADD_ROUNDS);
}

export function isRaceCwdConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return msg.includes('race_cwd_write_conflict');
}

export function isRaceHostConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return msg.includes('race_host_active_conflict');
}

export function isRaceInvalidStateError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return msg.includes('race_invalid_state');
}

export interface RaceBatchRoleSaveStep {
  role: RaceRole;
  opts?: RaceUpdateRoleOptions;
}

/**
 * 构造同批多角色保存计划（双端 RoleTuneDialog / RaceTuneSheet 共用，R8）：
 * 当包含 `builder`（且勾选清空回退，或在 `building`/`repairing` 与其他角色同存）时，
 * 将 `builder` 置于末尾、前置角色挂 `deferResume: true`，既避免先发 `builder` 触发
 * `revertingBuilder` 锁把后续 `auditor` 拒成 `race_invalid_state`，又避免先发 `auditor`
 * 抢先 `resume` 拉起审计导致随后的 `builder` 回退避让落空。
 */
export function orderRolesForBatchSave(
  roles: readonly RaceRole[],
  opts: { stage: RaceStage; revertBuilderChanges: boolean },
): RaceBatchRoleSaveStep[] {
  const deferBeforeBuilder =
    roles.includes('builder') &&
    roles.length > 1 &&
    (opts.revertBuilderChanges || opts.stage === 'building' || opts.stage === 'repairing');
  const ordered = deferBeforeBuilder
    ? [...roles.filter((r) => r !== 'builder'), 'builder' as RaceRole]
    : [...roles];
  return ordered.map((role) => {
    if (role === 'builder') {
      return opts.revertBuilderChanges ? { role, opts: { revertBuilderChanges: true } } : { role };
    }
    return deferBeforeBuilder ? { role, opts: { deferResume: true } } : { role };
  });
}

export function isStageEligibleForBuilderSwap(stage: RaceStage, canReopen: boolean): boolean {
  return stage === 'building' || stage === 'repairing' || canReopen;
}
