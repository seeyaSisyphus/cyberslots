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
  raceHostLockKey,
  resolveHostRaceLock,
  resolveRaceWorkflowMode,
  sameCwdActiveRaces,
  sameCwdWriteConflicts,
  sanitizeRaceMaxRepairRounds,
  strategyTargetRacer,
  tuneRolePhase,
  validateDesignateStrategy,
  type DesignateStrategyValidationContext,
  type DesignateStrategyValidationResult,
  type RaceAdoptStrategy,
  type RaceAuditRoleBinding,
  type RaceCwdConflictTarget,
  type RaceHostLockInfo,
  type RaceMaxRepairRounds,
  type RacePreJudgeMode,
  type RaceRole,
  type RaceRoleConfig,
  type RaceStage,
  type RaceUpdateRoleOptions,
  type RaceWorkflowMode,
  type AuditorRole,
} from './race';
import type { EffortSwitchEffect } from './effortSwitchEffect';
import type { RaceViewBodies, RaceViewModel } from './raceViewModel';

export {
  availableDesignateStrategies,
  isDesignateStrategyValid,
  normalizeDesignateStrategy,
  raceCwdGroupId,
  raceHostLockKey,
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
  mode?: RaceWorkflowMode;
  prompt: string;
  /** 源赛马 prompt 是否为系统自动派生（为 true 时克隆回填主框置空）。 */
  promptDerived?: boolean;
  /** 源赛马不可变 sidecar bundle 引用（克隆复跑完整继承）。 */
  cloneFromBundleRef?: string;
  /** 源赛马 sidecar 是否含可供空框准入的文本载荷（stagedContextBlock 或 launchSupplement）。 */
  cloneHasTextBasis?: boolean;
  /** 仅克隆 `build_audit` 时保留实施冻结方案；`plan_only` / `full` 克隆一律剥离旧审辩原稿与血缘。 */
  sourcePlan?: string;
  cwd?: string;
  cwdGroupId?: string;
  parentSessionId?: string;
  roles: Partial<Record<RaceRole, RaceRoleConfig>>;
  includeC: boolean;
  /** 审计角色冻结绑定（复制时保留原场人设与提示词快照；运行期移除的故障槽位随 roles 保留自动恢复）。 */
  auditRoleBindings?: Partial<Record<AuditorRole, RaceAuditRoleBinding>>;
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

export function resolveEffectiveHostRaceLock(
  races: ReadonlyArray<
    Pick<RaceViewModel<string>, 'id' | 'parentSessionId' | 'stage' | 'interrupted' | 'updatedAt'> & {
      mode?: RaceWorkflowMode;
      repairRound?: number;
    }
  >,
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
    | 'id'
    | 'prompt'
    | 'cwd'
    | 'cwdGroupId'
    | 'parentSessionId'
    | 'roles'
    | 'preJudgeMode'
    | 'designateStrategy'
    | 'maxRepairRounds'
    | 'auditRoleBindings'
  > & {
    mode?: RaceWorkflowMode;
    promptDerived?: boolean;
    hasStagedContext?: boolean;
    hasLaunchSupplement?: boolean;
    hasStagedBundle?: boolean;
    bodies?: Pick<RaceViewBodies, 'designateComment' | 'finalPlan' | 'sourcePlan'>;
  },
  opts?: { sourcePlan?: string },
): RaceCloneSource {
  const mode = resolveRaceWorkflowMode(race.mode);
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
  const auditRoleBindings = race.auditRoleBindings
    ? (Object.fromEntries(
        Object.entries(race.auditRoleBindings)
          .filter(([, b]) => Boolean(b))
          .map(([slot, b]) => [slot, { ...b! }]),
      ) as Partial<Record<AuditorRole, RaceAuditRoleBinding>>)
    : undefined;
  // 仅 build_audit 克隆保留实施冻结方案；其余模式剥离旧血缘（sourcePlan/continuation/continuationRequestId）。
  const rawBuildPlan =
    mode === 'build_audit'
      ? (opts?.sourcePlan ?? race.bodies?.finalPlan ?? race.bodies?.sourcePlan)?.trim()
      : undefined;
  const hasTextBasis = Boolean(race.hasStagedContext || race.hasLaunchSupplement);
  const hasBundle = Boolean(race.hasStagedBundle || hasTextBasis);
  return {
    raceId: race.id,
    mode,
    prompt: race.promptDerived ? '' : race.prompt,
    ...(race.promptDerived ? { promptDerived: true } : {}),
    ...(hasBundle ? { cloneFromBundleRef: race.id } : {}),
    ...(hasTextBasis ? { cloneHasTextBasis: true } : {}),
    ...(rawBuildPlan ? { sourcePlan: rawBuildPlan } : {}),
    cwd: race.cwd,
    ...(cwdGroupId ? { cwdGroupId } : {}),
    parentSessionId: race.parentSessionId,
    roles,
    includeC: Boolean(race.roles.racerC),
    ...(auditRoleBindings && Object.keys(auditRoleBindings).length > 0 ? { auditRoleBindings } : {}),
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

export type RaceTuneSaveToastKind =
  | 'saved'
  | 'saved_effort_hot'
  | 'saved_effort_hot_partial'
  | 'saved_effort_next_turn';

export interface RaceTuneRoleConfigLike {
  engine: string;
  modelId?: string;
  effort?: string;
  agentPreset?: string;
}

export interface RaceTuneRoleChange {
  role: RaceRole;
  prev?: RaceTuneRoleConfigLike;
  next: RaceTuneRoleConfigLike;
  bindingChanged?: boolean;
}

/**
 * 判定「调整角色」保存成功后的提示口径（双端 RoleTuneDialog / RaceTuneSheet 共用）：
 * 仅当全部变更都是「只改思考深度」、没有其它会触发重跑/切换/退避唤醒的改动，且至少有一名
 * 已有会话的在飞角色实际下发了 `setEffort` 时，按真实回执分流：
 *   - 全部 `'hot'` 且无其余非在飞角色改动 → `'saved_effort_hot'`
 *   - 全部 `'hot'` 且同时改了后续/已过角色 → `'saved_effort_hot_partial'`（「运行中角色已热切，其余已保存」）
 *   - 其余 → `'saved_effort_next_turn'`（不打断当回合、下一回合生效）
 */
export function resolveRaceTuneSaveToast(
  race: Pick<RaceViewModel<string>, 'stage' | 'roleViews'>,
  changes: readonly RaceTuneRoleChange[],
  opts: {
    isReopenMode?: boolean;
    preJudgeDirty?: boolean;
    rosterChanged?: boolean;
    revertBuilderChanges?: boolean;
    effortEffects?: Partial<Record<RaceRole, EffortSwitchEffect>>;
    effortRerunRoles?: readonly RaceRole[];
    effortPendingStartRoles?: readonly RaceRole[];
  } = {},
): RaceTuneSaveToastKind {
  if (opts.isReopenMode || opts.preJudgeDirty || opts.rosterChanged || opts.revertBuilderChanges) {
    return 'saved';
  }
  if (changes.length === 0) return 'saved';
  const rerunSet = opts.effortRerunRoles?.length ? new Set(opts.effortRerunRoles) : null;
  const pendingStartSet = opts.effortPendingStartRoles?.length ? new Set(opts.effortPendingStartRoles) : null;
  const inFlightEffects: Array<EffortSwitchEffect | undefined> = [];
  let hasNonInFlightEffortOnly = false;
  for (const c of changes) {
    const prev = c.prev;
    if (!prev || c.bindingChanged || rerunSet?.has(c.role)) return 'saved';
    const engineChanged = c.next.engine !== prev.engine;
    const modelChanged = (c.next.modelId?.trim() ?? '') !== (prev.modelId?.trim() ?? '');
    const presetChanged =
      c.role === 'builder' &&
      (c.next.agentPreset || undefined) !== (prev.agentPreset || undefined);
    const effortChanged = (c.next.effort || undefined) !== (prev.effort || undefined);
    if (engineChanged || modelChanged || presetChanged) return 'saved';
    if (!effortChanged) continue;
    if (pendingStartSet?.has(c.role)) {
      hasNonInFlightEffortOnly = true;
      continue;
    }
    const rv = race.roleViews[c.role];
    const inFlight = Boolean(
      rv && (rv.memberStatus === 'running' || rv.backgroundPending || rv.preparing),
    );
    if (inFlight) {
      inFlightEffects.push(opts.effortEffects?.[c.role]);
    } else if (tuneRolePhase(c.role, race.stage) === 'current') {
      return 'saved';
    } else {
      hasNonInFlightEffortOnly = true;
    }
  }
  if (inFlightEffects.length === 0) return 'saved';
  if (inFlightEffects.every((e) => e === 'hot')) {
    return hasNonInFlightEffortOnly ? 'saved_effort_hot_partial' : 'saved_effort_hot';
  }
  return 'saved_effort_next_turn';
}

export type TuneStageLockKey = 'preJudge' | 'roster' | 'builderPreset';

export interface TuneStageAdvanceNotice {
  kind: 'preserved' | 'locked' | 'done' | 'done_readonly';
  stage: RaceStage;
  lockedKeys: TuneStageLockKey[];
}

/**
 * 弹窗/抽屉打开期间 `race.stage` 推进后的顶部提示判定（双端共用）：
 * - 同一阶段不提示；
 * - 进入 `'done'`：有未保存改动（含刚被锁定的改动）时提示无法保存，否则提示已切为只读；
 * - 非 `'done'` 且无未保存改动（且无新增锁定项）：静默刷新徽标，不打扰用户；
 * - 非 `'done'` 且有未保存改动：存在锁定项时点名列出，否则提示已保留修改。
 */
export function resolveTuneStageAdvanceNotice(input: {
  prevStage: RaceStage;
  nextStage: RaceStage;
  hasDirtyDrafts: boolean;
  lockedKeys?: readonly TuneStageLockKey[];
}): TuneStageAdvanceNotice | null {
  if (input.prevStage === input.nextStage) return null;
  if (input.nextStage === 'done') {
    return {
      kind: input.hasDirtyDrafts ? 'done' : 'done_readonly',
      stage: 'done',
      lockedKeys: [],
    };
  }
  const deduped: TuneStageLockKey[] = [];
  if (input.lockedKeys) {
    for (const k of input.lockedKeys) {
      if (!deduped.includes(k)) deduped.push(k);
    }
  }
  if (!input.hasDirtyDrafts && deduped.length === 0) return null;
  if (deduped.length > 0) {
    return { kind: 'locked', stage: input.nextStage, lockedKeys: deduped };
  }
  return { kind: 'preserved', stage: input.nextStage, lockedKeys: [] };
}
