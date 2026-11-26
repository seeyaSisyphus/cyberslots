/**
 * raceSpec — 赛马命令元数据 / 确认策略 / AI 初审模式 / 产物规格 / 动作簇顺序的单一真源（纯数据 + 纯函数，零平台依赖）。
 *
 * 将散落在各端 UI / RPC / 状态机的命令风险等级、二次确认模式（统一双端 3s 武装确认）、
 * AI 初审模式语义、产物词汇与按钮顺序契约收敛为声明式规格表，供共享层与双端共用。
 */
import type { IPC } from './ipc';
import type { RacePreJudgeMode, RaceRole } from './race';
import type { RaceCommandType } from './raceMachine';
import type { RemoteRaceArtifactKind } from './remote';

export type RaceConfirmMode = 'direct' | 'two-step-3s';
export type RaceCommandCategory = 'decision' | 'stage' | 'role' | 'lifecycle';
export type RaceCommandDestructiveLevel = 'none' | 'medium' | 'high';
export type RaceSurfacePlatform = 'desktop' | 'mobile';

/** 武装确认（3s 两步就地确认）默认超时（ms）。 */
export const RACE_CONFIRM_ARMED_TIMEOUT_MS = 3000 as const;

export interface RaceCommandSpec {
  type: RaceCommandType;
  category: RaceCommandCategory;
  destructive: RaceCommandDestructiveLevel;
  roleScoped: boolean;
  confirmMode: Readonly<Record<RaceSurfacePlatform, RaceConfirmMode>>;
  ipcKey: keyof typeof IPC;
  ipcChannel: (typeof IPC)[keyof typeof IPC];
  rpcMethod: `race.${string}`;
  appServiceMethod: string;
}

/** 赛马全量命令元数据真源：覆盖 17 个 RaceCommandType 与双端 IPC / RPC / AppService 映射。 */
export const RACE_COMMAND_SPECS: Readonly<Record<RaceCommandType, RaceCommandSpec>> = {
  adopt: {
    type: 'adopt',
    category: 'decision',
    destructive: 'none',
    roleScoped: false,
    confirmMode: { desktop: 'direct', mobile: 'direct' },
    ipcKey: 'raceAdopt',
    ipcChannel: 'race:adopt',
    rpcMethod: 'race.adopt',
    appServiceMethod: 'adopt',
  },
  revise: {
    type: 'revise',
    category: 'decision',
    destructive: 'none',
    roleScoped: false,
    confirmMode: { desktop: 'direct', mobile: 'direct' },
    ipcKey: 'raceRevise',
    ipcChannel: 'race:revise',
    rpcMethod: 'race.revise',
    appServiceMethod: 'revise',
  },
  finalize: {
    type: 'finalize',
    category: 'decision',
    destructive: 'none',
    roleScoped: false,
    confirmMode: { desktop: 'direct', mobile: 'direct' },
    ipcKey: 'raceFinalize',
    ipcChannel: 'race:finalize',
    rpcMethod: 'race.finalize',
    appServiceMethod: 'finalize',
  },
  rerunJudge: {
    type: 'rerunJudge',
    category: 'stage',
    destructive: 'none',
    roleScoped: false,
    confirmMode: { desktop: 'direct', mobile: 'direct' },
    ipcKey: 'raceRerunJudge',
    ipcChannel: 'race:rerun-judge',
    rpcMethod: 'race.rerunJudge',
    appServiceMethod: 'rerunJudge',
  },
  revokeAdopt: {
    type: 'revokeAdopt',
    category: 'decision',
    destructive: 'none',
    roleScoped: false,
    confirmMode: { desktop: 'direct', mobile: 'direct' },
    ipcKey: 'raceRevokeAdopt',
    ipcChannel: 'race:revoke-adopt',
    rpcMethod: 'race.revokeAdopt',
    appServiceMethod: 'revokeAdopt',
  },
  acceptPreJudge: {
    type: 'acceptPreJudge',
    category: 'decision',
    destructive: 'none',
    roleScoped: false,
    confirmMode: { desktop: 'direct', mobile: 'direct' },
    ipcKey: 'raceAcceptPreJudge',
    ipcChannel: 'race:accept-pre-judge',
    rpcMethod: 'race.acceptPreJudge',
    appServiceMethod: 'acceptPreJudge',
  },
  dismissPreJudge: {
    type: 'dismissPreJudge',
    category: 'decision',
    destructive: 'none',
    roleScoped: false,
    confirmMode: { desktop: 'direct', mobile: 'direct' },
    ipcKey: 'raceDismissPreJudge',
    ipcChannel: 'race:dismiss-pre-judge',
    rpcMethod: 'race.dismissPreJudge',
    appServiceMethod: 'dismissPreJudge',
  },
  restartPlanning: {
    type: 'restartPlanning',
    category: 'stage',
    destructive: 'high',
    roleScoped: false,
    confirmMode: { desktop: 'two-step-3s', mobile: 'two-step-3s' },
    ipcKey: 'raceRestartPlanning',
    ipcChannel: 'race:restart-planning',
    rpcMethod: 'race.restartPlanning',
    appServiceMethod: 'restartPlanning',
  },
  eliminateRacer: {
    type: 'eliminateRacer',
    category: 'role',
    destructive: 'high',
    roleScoped: true,
    confirmMode: { desktop: 'two-step-3s', mobile: 'two-step-3s' },
    ipcKey: 'raceEliminate',
    ipcChannel: 'race:eliminate',
    rpcMethod: 'race.eliminateRacer',
    appServiceMethod: 'eliminateRacer',
  },
  retryRacer: {
    type: 'retryRacer',
    category: 'role',
    destructive: 'none',
    roleScoped: true,
    confirmMode: { desktop: 'direct', mobile: 'direct' },
    ipcKey: 'raceRetryRacer',
    ipcChannel: 'race:retry-racer',
    rpcMethod: 'race.retryRacer',
    appServiceMethod: 'retryRacer',
  },
  updateRole: {
    type: 'updateRole',
    category: 'role',
    destructive: 'none',
    roleScoped: true,
    confirmMode: { desktop: 'direct', mobile: 'direct' },
    ipcKey: 'raceUpdateRole',
    ipcChannel: 'race:update-role',
    rpcMethod: 'race.updateRole',
    appServiceMethod: 'updateRole',
  },
  stopRole: {
    type: 'stopRole',
    category: 'role',
    destructive: 'medium',
    roleScoped: true,
    confirmMode: { desktop: 'two-step-3s', mobile: 'two-step-3s' },
    ipcKey: 'raceStopRole',
    ipcChannel: 'race:stop-role',
    rpcMethod: 'race.stopRole',
    appServiceMethod: 'stopRole',
  },
  overrideAudit: {
    type: 'overrideAudit',
    category: 'decision',
    destructive: 'high',
    roleScoped: false,
    confirmMode: { desktop: 'two-step-3s', mobile: 'two-step-3s' },
    ipcKey: 'raceOverrideAudit',
    ipcChannel: 'race:override-audit',
    rpcMethod: 'race.overrideAudit',
    appServiceMethod: 'overrideAudit',
  },
  reopen: {
    type: 'reopen',
    category: 'stage',
    destructive: 'none',
    roleScoped: false,
    confirmMode: { desktop: 'direct', mobile: 'direct' },
    ipcKey: 'raceReopen',
    ipcChannel: 'race:reopen',
    rpcMethod: 'race.reopen',
    appServiceMethod: 'reopen',
  },
  setPreJudgeMode: {
    type: 'setPreJudgeMode',
    category: 'decision',
    destructive: 'none',
    roleScoped: false,
    confirmMode: { desktop: 'direct', mobile: 'direct' },
    ipcKey: 'raceSetPreJudgeMode',
    ipcChannel: 'race:set-pre-judge-mode',
    rpcMethod: 'race.setPreJudgeMode',
    appServiceMethod: 'setPreJudgeMode',
  },
  resume: {
    type: 'resume',
    category: 'lifecycle',
    destructive: 'none',
    roleScoped: false,
    confirmMode: { desktop: 'direct', mobile: 'direct' },
    ipcKey: 'raceResume',
    ipcChannel: 'race:resume',
    rpcMethod: 'race.resume',
    appServiceMethod: 'resume',
  },
  cancel: {
    type: 'cancel',
    category: 'lifecycle',
    destructive: 'high',
    roleScoped: false,
    confirmMode: { desktop: 'two-step-3s', mobile: 'two-step-3s' },
    ipcKey: 'raceCancel',
    ipcChannel: 'race:cancel',
    rpcMethod: 'race.stop',
    appServiceMethod: 'cancel',
  },
};

export type RaceConfirmSpecKey =
  | 'cancel'
  | 'stopRole'
  | 'eliminateRacer'
  | 'overrideAudit'
  | 'restartPlanning'
  | 'resume'
  | 'retryRacer';

export interface RaceDestructiveConfirmSpec {
  command: RaceConfirmSpecKey;
  confirmMode: RaceConfirmMode;
  timeoutMs: number;
}

/** 关键启停 / 破坏性动作确认策略：高/中风险双端统一 3s 武装确认，恢复与重试即时执行。 */
export const RACE_DESTRUCTIVE_CONFIRM_SPECS: Readonly<Record<RaceConfirmSpecKey, RaceDestructiveConfirmSpec>> = {
  cancel: { command: 'cancel', confirmMode: 'two-step-3s', timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS },
  stopRole: { command: 'stopRole', confirmMode: 'two-step-3s', timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS },
  eliminateRacer: { command: 'eliminateRacer', confirmMode: 'two-step-3s', timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS },
  overrideAudit: { command: 'overrideAudit', confirmMode: 'two-step-3s', timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS },
  restartPlanning: { command: 'restartPlanning', confirmMode: 'two-step-3s', timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS },
  resume: { command: 'resume', confirmMode: 'direct', timeoutMs: 0 },
  retryRacer: { command: 'retryRacer', confirmMode: 'direct', timeoutMs: 0 },
};

/** 查询指定命令在目标端上的确认模式（单一真源）。 */
export function raceCommandConfirmMode(
  command: RaceCommandType,
  platform: RaceSurfacePlatform,
): RaceConfirmMode {
  return RACE_COMMAND_SPECS[command].confirmMode[platform];
}

export interface RacePreJudgeModeSpec {
  mode: RacePreJudgeMode;
  /** 是否存在真实 preJudge 角色 / 会话（契约 688：仅 suggest / auto 为 true）。 */
  hasPreJudgeRole: boolean;
  /** 进入 judging 后是否自动推进 adopt。 */
  autoAdopts: boolean;
  /** 产出方案后是否自动定稿进入 building（禁止人工 revokeAdopt 回退）。 */
  autoFinalizes: boolean;
  /** 是否依赖用户赛前指定的 designateStrategy。 */
  usesDesignateStrategy: boolean;
  /** judging 阶段等待建议期间是否进入「AI 初审评审中」状态。 */
  showsInPreJudgeReviewing: boolean;
}

/** AI 初审四档模式单一规格表。 */
export const RACE_PRE_JUDGE_MODE_SPECS: Readonly<Record<RacePreJudgeMode, RacePreJudgeModeSpec>> = {
  off: {
    mode: 'off',
    hasPreJudgeRole: false,
    autoAdopts: false,
    autoFinalizes: false,
    usesDesignateStrategy: false,
    showsInPreJudgeReviewing: false,
  },
  suggest: {
    mode: 'suggest',
    hasPreJudgeRole: true,
    autoAdopts: false,
    autoFinalizes: false,
    usesDesignateStrategy: false,
    showsInPreJudgeReviewing: true,
  },
  auto: {
    mode: 'auto',
    hasPreJudgeRole: true,
    autoAdopts: true,
    autoFinalizes: true,
    usesDesignateStrategy: false,
    showsInPreJudgeReviewing: true,
  },
  designate: {
    mode: 'designate',
    hasPreJudgeRole: false,
    autoAdopts: true,
    autoFinalizes: true,
    usesDesignateStrategy: true,
    showsInPreJudgeReviewing: false,
  },
};

export function preJudgeModeSpec(mode: RacePreJudgeMode | undefined): RacePreJudgeModeSpec {
  return RACE_PRE_JUDGE_MODE_SPECS[mode ?? 'off'];
}

export function preJudgeModeHasRole(mode: RacePreJudgeMode | undefined): boolean {
  return preJudgeModeSpec(mode).hasPreJudgeRole;
}

export function preJudgeModeAutoFinalizes(mode: RacePreJudgeMode | undefined): boolean {
  return preJudgeModeSpec(mode).autoFinalizes;
}

export type RaceDesktopArtifactKind =
  | 'planA'
  | 'planB'
  | 'planC'
  | 'rebuttalA'
  | 'rebuttalB'
  | 'rebuttalC'
  | 'finalPlan'
  | 'audit'
  | 'preJudge'
  | 'contextSeed';

export type RaceArtifactPhase = 'config' | 'planning' | 'rebuttal' | 'judging' | 'auditing';

export interface RaceArtifactSpec {
  kind: RemoteRaceArtifactKind;
  desktopKind: RaceDesktopArtifactKind;
  phase: RaceArtifactPhase;
  role: RaceRole;
}

export const RACE_ARTIFACT_KIND_ORDER: readonly RemoteRaceArtifactKind[] = [
  'contextSeed',
  'planA',
  'planB',
  'planC',
  'rebuttalA',
  'rebuttalB',
  'rebuttalC',
  'preJudgeDetail',
  'finalPlan',
  'audit',
] as const;

/** 赛马产物跨端元数据真源：对齐远程 RemoteRaceArtifactKind 与桌面 artifactKind。 */
export const RACE_ARTIFACT_SPECS: Readonly<Record<RemoteRaceArtifactKind, RaceArtifactSpec>> = {
  contextSeed: { kind: 'contextSeed', desktopKind: 'contextSeed', phase: 'config', role: 'racerA' },
  planA: { kind: 'planA', desktopKind: 'planA', phase: 'planning', role: 'racerA' },
  planB: { kind: 'planB', desktopKind: 'planB', phase: 'planning', role: 'racerB' },
  planC: { kind: 'planC', desktopKind: 'planC', phase: 'planning', role: 'racerC' },
  rebuttalA: { kind: 'rebuttalA', desktopKind: 'rebuttalA', phase: 'rebuttal', role: 'racerA' },
  rebuttalB: { kind: 'rebuttalB', desktopKind: 'rebuttalB', phase: 'rebuttal', role: 'racerB' },
  rebuttalC: { kind: 'rebuttalC', desktopKind: 'rebuttalC', phase: 'rebuttal', role: 'racerC' },
  preJudgeDetail: { kind: 'preJudgeDetail', desktopKind: 'preJudge', phase: 'judging', role: 'preJudge' },
  finalPlan: { kind: 'finalPlan', desktopKind: 'finalPlan', phase: 'judging', role: 'judge' },
  audit: { kind: 'audit', desktopKind: 'audit', phase: 'auditing', role: 'auditor' },
};

export function raceArtifactSpec(kind: RemoteRaceArtifactKind): RaceArtifactSpec {
  return RACE_ARTIFACT_SPECS[kind];
}

export function desktopArtifactKindToRemote(kind: RaceDesktopArtifactKind): RemoteRaceArtifactKind {
  return kind === 'preJudge' ? 'preJudgeDetail' : kind;
}

export type RaceActionSlot =
  | 'steer'
  | 'auxiliary'
  | 'eliminate'
  | 'external'
  | 'tune'
  | 'stopOrRetry'
  | 'zoomOrClose';

/** 契约 687：赛马角色卡/抽屉动作按钮簇规范顺序（配置与辅助 → 启停控制 → 视图收口）。 */
export const RACE_ACTION_ORDER: readonly RaceActionSlot[] = [
  'steer',
  'auxiliary',
  'eliminate',
  'external',
  'tune',
  'stopOrRetry',
  'zoomOrClose',
] as const;

export const RACE_ACTION_GROUPS = {
  configAndAux: ['steer', 'auxiliary', 'eliminate', 'external', 'tune'] as const satisfies readonly RaceActionSlot[],
  lifecycle: ['stopOrRetry'] as const satisfies readonly RaceActionSlot[],
  viewClosure: ['zoomOrClose'] as const satisfies readonly RaceActionSlot[],
} as const;

export function raceActionSlotIndex(slot: RaceActionSlot): number {
  return RACE_ACTION_ORDER.indexOf(slot);
}
