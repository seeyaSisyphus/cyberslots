/**
 * Race domain model — the engine-agnostic language for the "大模型赛马"
 * (competitive planning) workflow, shared between main (orchestrator),
 * preload bridge, and renderer (race view/store).
 *
 * A `RaceGroup` is an orchestration layer that OWNS several ordinary engine
 * sessions, one per role. Each role can be configured with its own engine /
 * model / thinking-effort. Only the Builder role writes to disk; every other
 * role runs read-only, so concurrent role sessions never collide.
 *
 * This file is dependency-free (types + pure helpers only) so both processes
 * can import it without pulling in Electron/engine code.
 */

import type { EffortSwitchEffect } from './effortSwitchEffect';
import { engineManifest } from './engines';
import { fmtCost } from './format';
import type { EngineId, PermissionMode } from './types';
import { capabilityOf, engineSupportsAgentPreset } from './engineCapabilities';
import type { RaceContextRecipe } from './raceContext';
import {
  AUDITOR_ROLES,
  RACE_RUNTIME_ROLES,
  STEERABLE_ROLES,
  activeAuditorRoles,
  configuredAuditorRoles,
  isAuditorRole,
  isSteerableRole,
  type AuditorRole,
  type RaceAuditRoleBinding,
  type RaceAuditSlotFault,
  type RacePendingSubAudit,
  type RaceSubAuditResult,
  type SteerableRole,
} from './raceAuditRoles';

import {
  RACE_FLOW_SPECS,
  RACE_WORKFLOW_MODES,
  isRaceWorkflowMode,
  isRoleParticipatingInMode,
  participatingRoles,
  raceCircuitNodeIndex,
  raceFlowSpec,
  raceHoldsWriteLock,
  raceHostLockKey,
  resolveRaceCircuitProgress,
  resolveRaceWorkflowMode,
  type ParticipatingRolesLike,
  type RaceAuditEvidenceKind,
  type RaceAuditStatus,
  type RaceCircuitProgress,
  type RaceDeliveryKind,
  type RaceFinalizeTarget,
  type RaceFlowLoopEdge,
  type RaceFlowSpec,
  type RaceWorkflowMode,
  type RaceWriteLockLike,
} from './raceFlow';

export {
  AUDITOR_ROLES,
  RACE_FLOW_SPECS,
  RACE_RUNTIME_ROLES,
  RACE_WORKFLOW_MODES,
  STEERABLE_ROLES,
  activeAuditorRoles,
  configuredAuditorRoles,
  isAuditorRole,
  isRaceWorkflowMode,
  isRoleParticipatingInMode,
  isSteerableRole,
  participatingRoles,
  raceCircuitNodeIndex,
  raceFlowSpec,
  raceHoldsWriteLock,
  raceHostLockKey,
  resolveRaceCircuitProgress,
  resolveRaceWorkflowMode,
  type AuditorRole,
  type ParticipatingRolesLike,
  type RaceAuditEvidenceKind,
  type RaceAuditRoleBinding,
  type RaceAuditSlotFault,
  type RaceAuditStatus,
  type RaceCircuitProgress,
  type RaceDeliveryKind,
  type RaceFinalizeTarget,
  type RaceFlowLoopEdge,
  type RaceFlowSpec,
  type RacePendingSubAudit,
  type RaceSubAuditResult,
  type RaceWorkflowMode,
  type RaceWriteLockLike,
};

// ------------------------------------------------------------------ roles

/** The participants of a race（racerC 为可选第三选手；auditor2/auditor3 为可选并行只读审计槽位）.
 *  preJudge 为编排器内部临时角色（AI 初审），复用 judge 配置但拥有独立会话，
 *  不计入 RACE_ROLES（配置 UI 不展示），仅用于 sessions/preJudgeRecommendation。 */
export type RaceRole = 'racerA' | 'racerB' | 'racerC' | 'judge' | 'builder' | 'auditor' | 'auditor2' | 'auditor3' | 'preJudge';

/** 允许在运行中人工追加补充指令（steer 通道）的角色子集（契约 422）。 */
export type RaceSteerableRole = SteerableRole;

/** 赛马运行中人工介入投递模式：
 * - `'steer'`：原生回合内实时插话（需引擎支持 steer，不支持时明确报错，契约 422）
 * - `'after_turn'`：编排器托管「本轮结束后追加执行」（全引擎统一支持；本轮收口前先同会话补跑一轮）
 * - `'interrupt'`：立即中止当前步并在同会话带着新指令原地续跑（不进入停摆态）
 */
export type RaceInterventionMode = 'steer' | 'after_turn' | 'interrupt';

export type RaceSteeringDelivery = 'steered' | 'queued_after_turn' | 'interrupted_and_sent';

export interface RaceSendSteeringOptions {
  clientId?: string;
  replaceSteerId?: string;
  /** 缺省 `'steer'` 以严格兼容既有原生 steer 语义。 */
  mode?: RaceInterventionMode;
  /** 仅当 `mode === 'interrupt'` 时可选：直接将已排队的某条 `queued_after_turn` 指令提速为立即打断执行。 */
  promoteSteerId?: string;
}

export type RacePendingSteerStatus = 'accepted' | 'queued_after_turn' | 'returned';

export type RacePendingSteerReturnReason = 'user' | 'engine' | 'stage-changed' | 'halted';

/** 赛马泳道待引擎读取、待本轮结束后追加或未读取已退回的补充指令（进程内瞬态，不落盘）。 */
export interface RacePendingSteer {
  id: string;
  sessionId: string;
  text: string;
  attachmentCount: number;
  /** 仅桌面本机投影附带；远程投影一律省略本机路径。 */
  attachments?: string[];
  createdAt: number;
  /** 退回冻结时记录或在投影中估算；accepted / queued_after_turn 态以 now - createdAt 计算。 */
  elapsedMs?: number;
  status: RacePendingSteerStatus;
  /** 投递通道模式（缺省按 `'steer'` 兼容旧投影）。 */
  mode?: RaceInterventionMode;
  returnReason?: RacePendingSteerReturnReason;
  confirmable: boolean;
  cancellable: boolean;
}

/** 判定某赛马角色当前引擎/会话是否支持原生回合内 steer（运行时能力位优先，缺省回落静态能力矩阵）。 */
export function raceRoleSupportsNativeSteer(
  engine: EngineId | undefined,
  runtimeSteerCap?: boolean,
): boolean {
  if (runtimeSteerCap !== undefined) return runtimeSteerCap;
  if (!engine) return true;
  return capabilityOf(engine, 'steer')?.state !== 'unsupported';
}

const NATIVE_STEER_INTERVENTION_MODES: readonly RaceInterventionMode[] = ['steer', 'after_turn', 'interrupt'];
const QUEUED_ONLY_INTERVENTION_MODES: readonly RaceInterventionMode[] = ['after_turn', 'interrupt'];

/** 赛马介入坞可用模式列表（契约 422）：支持原生 steer 开放三档，否则开放两档；首项为默认档位。 */
export function raceInterventionModes(steerNative: boolean): readonly RaceInterventionMode[] {
  return steerNative ? NATIVE_STEER_INTERVENTION_MODES : QUEUED_ONLY_INTERVENTION_MODES;
}

/** 赛马介入坞默认投递模式（支持原生 steer 时默认 `'steer'`，否则 `'after_turn'`）。 */
export function defaultRaceInterventionMode(steerNative: boolean): RaceInterventionMode {
  return steerNative ? 'steer' : 'after_turn';
}

/** 将介入模式裁剪到当前引擎支持的可用集合内（不合法时回落默认档位）。 */
export function clampRaceInterventionMode(
  mode: RaceInterventionMode | undefined,
  steerNative: boolean,
): RaceInterventionMode {
  const allowed = raceInterventionModes(steerNative);
  return mode && allowed.includes(mode) ? mode : defaultRaceInterventionMode(steerNative);
}

/** 角色中途/失败/中止换人时的轻量结构化交接事实（不转发前任全量聊天，避免噪声与跑偏锚定）。 */
export interface RaceRoleHandoffNote {
  reason: 'mid-turn' | 'failed' | 'stopped';
  fromSessionId: string;
  errorSummary?: string;
  lastProgress?: string;
  stage: 'building' | 'repairing' | 'auditing';
  repairRound?: number;
}

export interface RaceStageNote {
  id: string;
  text: string;
}

export const RACE_ROLES: readonly RaceRole[] = ['racerA', 'racerB', 'racerC', 'judge', 'builder', 'auditor'] as const;

export const RACE_MAX_REPAIR_OPTIONS = [2, 3, 4, 5, 6, 7, 8, 9, 10] as const;
export type RaceMaxRepairRounds = (typeof RACE_MAX_REPAIR_OPTIONS)[number];
export const DEFAULT_MAX_REPAIR_ROUNDS: RaceMaxRepairRounds = 5;

export function sanitizeRaceMaxRepairRounds(
  raw: unknown,
  fallback: RaceMaxRepairRounds = DEFAULT_MAX_REPAIR_ROUNDS,
): RaceMaxRepairRounds {
  return typeof raw === 'number' && (RACE_MAX_REPAIR_OPTIONS as readonly number[]).includes(raw)
    ? (raw as RaceMaxRepairRounds)
    : fallback;
}

export const REOPEN_MIN_ROUNDS = 1;
export const REOPEN_MAX_ROUNDS = 10;
export const DEFAULT_REOPEN_ADD_ROUNDS = 2;

export function clampReopenRounds(raw: number | undefined, fallback = DEFAULT_REOPEN_ADD_ROUNDS): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : fallback;
  return Math.max(REOPEN_MIN_ROUNDS, Math.min(REOPEN_MAX_ROUNDS, n));
}

/** 当前/历任执行者相对于本场工作区基线的文件改动摘要（用于换执行者 UI 判定，契约 §4.2）。 */
export interface RaceBuilderChangeSummary {
  fileCount: number;
  canRollback: boolean;
  unavailableReason?: string;
  files?: string[];
}

export interface RaceBuilderRevertResult {
  reverted: boolean;
  reason?: string;
  revertedFiles?: string[];
  /** 回退因三方合并冲突整体回滚时，冲突文件相对/绝对路径清单（供 UI 明确告知用户）。 */
  conflictFiles?: string[];
}

export interface RaceUpdateRoleOptions {
  /** 仅 building/repairing/reopen 换 builder 时有意义：true = 清空前任改动（保留用户未交集手动改动）；缺省 false = 保留改动并结构化交接。 */
  revertBuilderChanges?: boolean;
  /** 同批多角色保存时的前置调用：仅落盘配置并按需退役空闲会话，暂不抢先拉起阶段链（由同批最后一个角色更新统一接管重跑）。 */
  deferResume?: boolean;
  /** 仅审计槽位有意义：同时更新冻结的审计角色人设绑定（变更时按 respawn 退役旧会话重跑该路）。 */
  auditRoleBinding?: RaceAuditRoleBinding;
}

export interface RaceUpdateRoleResult {
  /** 在飞角色仅改思考深度时，实际下发给会话的生效时机（hot / next-turn）。 */
  effortEffect?: EffortSwitchEffect;
  /** 本次保存唤醒并中止了选手退避重试（wokeRetryWait），实际已触发重跑而非不打断。 */
  effortRerun?: boolean;
  /** 目标角色尚处于 spawn/preparing 窗口（无会话可热切），新档位将在本回合发出时直接生效。 */
  effortPendingStart?: boolean;
}

export interface RaceReopenOptions {
  /** 本次追加修复轮数（1..10），缺省 2。 */
  addRounds?: number;
  /** 可选同步更换执行者配置。 */
  builderConfig?: RaceRoleConfig;
  /** 更换执行者时是否回退前任改动。 */
  revertBuilderChanges?: boolean;
}

export interface RaceFinalizeOptions {}

export interface RaceSetPreJudgeModeOptions {
  mode: RacePreJudgeMode;
  designateStrategy?: RaceAdoptStrategy;
  designateComment?: string;
  /** 切入 `suggest` / `auto` 时可选原子更新 `roles.preJudge`，避免先调 `updateRole('preJudge')` 被旧状态 `off`/`designate` 拦截（P0-1）。 */
  preJudgeConfig?: RaceRoleConfig;
}

/** 选手角色子集（A/B 必选，C 可选）。 */
export const RACER_ROLES = ['racerA', 'racerB', 'racerC'] as const;
export type RacerRole = (typeof RACER_ROLES)[number];

/** Per-role engine/model/effort selection — satisfies "自定义各角色". */
export interface RaceRoleConfig {
  engine: EngineId;
  modelId: string;
  /** Reasoning effort (codex/opencode); undefined = engine default. */
  effort?: string;
  /**
   * Permission mode override. Omitted → resolved by role:
   * builder gets a writable mode, everyone else read-only.
   * （旧数据里的 'plan' 字符串由 resolveRoleMode 兼容翻译为 planMode:true。）
   */
  permissionMode?: PermissionMode;
  /** 计划模式覆盖（与 permissionMode 正交）；缺省按角色解析。 */
  planMode?: boolean;
  /** dsh agent preset 覆盖。**选手/裁判/审计恒 'standard'**（硬编码在
   *  `resolveRoleMode`，UI 不给控件 —— 只读角色需要 standard 的完整工具面）；
   *  **builder 由用户在赛马配置里选**（minimal/standard）。非 dsh 引擎忽略。
   *  发令后不可改（dsh 侧 preset 会话级锁定）。 */
  agentPreset?: string;
}

export interface RaceRoleConfigs {
  racerA: RaceRoleConfig;
  racerB: RaceRoleConfig;
  /** 第三选手（可选）。 */
  racerC?: RaceRoleConfig;
  judge: RaceRoleConfig;
  builder: RaceRoleConfig;
  auditor: RaceRoleConfig;
  /** 第 2 路只读审计槽位（可选）。 */
  auditor2?: RaceRoleConfig;
  /** 第 3 路只读审计槽位（可选）。 */
  auditor3?: RaceRoleConfig;
  /** AI 初审角色配置（可选；未配置时 fallback 到 judge 配置兼容旧数据）。 */
  preJudge?: RaceRoleConfig;
}

// ----------------------------------------------------------------- stages

/**
 * Linear happy-path stages plus the `repairing` branch. Transitions are
 * driven by engine turn-completion events and explicit user actions
 * (annotate / revise / finalize); see RaceOrchestrator.
 */
export type RaceStage =
  | 'config' // configuring roles, not started
  | 'planning' // racerA ∥ racerB plan in parallel (read-only)
  | 'rebuttal' // cross-critique + symmetric defense, plans frozen
  | 'judging' // judge fuses both into ONE final plan; annotate/revise loop
  | 'building' // builder executes the finalized plan (writes)
  | 'auditing' // independent auditor reviews the diff
  | 'repairing' // audit failed → builder repairs (bounded loop)
  | 'done';

export const RACE_STAGE_ORDER: readonly RaceStage[] = [
  'config',
  'planning',
  'rebuttal',
  'judging',
  'building',
  'auditing',
  'done',
] as const;

/** Human labels (zh) for the circuit HUD / stage tag. */
export const RACE_STAGE_LABELS: Record<RaceStage, string> = {
  config: '配置',
  planning: '双规划',
  rebuttal: '交叉反驳',
  judging: '裁判融合',
  building: '执行',
  auditing: '独立审计',
  repairing: '修复回环',
  done: '完成',
};

export const RACE_ROLE_LABELS: Record<RaceRole, string> = {
  racerA: '选手 A',
  racerB: '选手 B',
  racerC: '选手 C',
  judge: '裁判',
  builder: '执行者',
  auditor: '审计',
  auditor2: '审计 2',
  auditor3: '审计 3',
  preJudge: '初审',
};

/** Terminal stages carry no further engine work. */
export function isTerminalStage(stage: RaceStage): boolean {
  return stage === 'done';
}

/**
 * 「调整角色」弹窗的可调集合 —— **按当前环节过滤的单一真源**（契约 94）。
 *
 * 与编排器 `updateRole` 的可处理角色、`raceProjection.roleActive` 的环节归属
 * **同源同口径**：每个阶段只列**本环节相关**的角色，既避免弹窗出现与本环节
 * 无关的行，也让「审计停摆 → 可调整/更换审计角色后重试」这类文案承诺真正可
 * 兑现。此前双端弹窗各自硬编码只列 A/B/C + 裁判，审计/执行环节没有对应行，
 * 文案成了空头支票（2026-10-04 用户报障）。
 *
 * - 双规划 / 交叉反驳 → 参赛选手（已剔除的不列）
 * - 裁判融合 → 参赛选手 + 裁判（选手用于「↩ 重跑规划」前置调整）
 * - 执行 → 执行者
 * - 独立审计 → 审计
 * - 修复回环 → 执行者 + 审计（修复中可预置审计员，停摆时换审计员解卡）
 * `judging` 里同时列出参赛选手（供「重跑规划」前置调整）与 `preJudge`（AI 初审开启且存在配置时由视图层过滤保留）。
 */
export function tuneableRolesForStage(
  stage: RaceStage,
  eliminated?: readonly RaceRole[],
  roles?: Partial<Record<RaceRole, unknown>>,
  eliminatedAuditors?: readonly AuditorRole[],
  mode?: RaceWorkflowMode,
): RaceRole[] {
  const racers = RACER_ROLES.filter((r) => !eliminated?.includes(r));
  const auditors: RaceRole[] = roles
    ? activeAuditorRoles({ roles, eliminatedAuditors })
    : ['auditor'];
  let list: RaceRole[];
  switch (stage) {
    case 'planning':
    case 'rebuttal':
      list = [...racers];
      break;
    case 'judging':
      list = [...racers, 'preJudge', 'judge'];
      break;
    case 'building':
      list = ['builder'];
      break;
    case 'auditing':
      list = auditors;
      break;
    case 'repairing':
      list = ['builder', ...auditors];
      break;
    default:
      return [];
  }
  return list.filter((r) => isRoleParticipatingInMode(r, mode));
}

/**
 * 「调整角色」**总控**入口的可调集合 —— 不按当前环节过滤，允许**提前**配置
 * 后续环节的角色（契约 350 的全局档）。
 *
 * 为什么需要它：`tuneableRolesForStage` 按环节过滤是给**环节内快捷入口**用的
 *（角色卡 ⚙ / 泳道头 / 停摆横幅），它导致用户在「规划」阶段改不了执行者 ——
 * 只能等比赛真的跑到执行环节，或者先撞停一次。而编排器 `updateRole` 本来就在
 * 非对应环节「只落配置」（`updateBuilder` / `updateAuditor` / `updateJudge`
 * 都有 `if (stage !== 'x' && stage !== 'repairing') return;` 的纯落盘分支），
 * 提前配置是**天然支持**的能力，前端无权把它锁死。
 *
 * 顺序与界面呈现一致：选手 A/B/C（已剔除的不列）→ 初审（启用且非 off/designate 时由视图层保留）→ 裁判 → 执行者 → 审计。
 *
 * `done` 返回空集：`raceCommandAllowed` 对 `updateRole` 的门是 NOT_DONE，
 * 赛马终结后再列角色只会让用户点了没反应。
 */
export function allTuneableRoles(
  stage: RaceStage,
  eliminated?: readonly RaceRole[],
  roles?: Partial<Record<RaceRole, unknown>>,
  eliminatedAuditors?: readonly AuditorRole[],
  mode?: RaceWorkflowMode,
): RaceRole[] {
  if (stage === 'done') return [];
  const racers = RACER_ROLES.filter((r) => !eliminated?.includes(r));
  const auditors: RaceRole[] = roles
    ? activeAuditorRoles({ roles, eliminatedAuditors })
    : ['auditor'];
  return ([...racers, 'preJudge', 'judge', 'builder', ...auditors] as RaceRole[]).filter((r) =>
    isRoleParticipatingInMode(r, mode),
  );
}

/** 角色相对当前环节的位置（仅用于界面标注「当前环节 / 待执行 / 已过」）。 */
export type TuneRolePhase = 'current' | 'upcoming' | 'past';

/** 每个角色**实际工作**的环节（repairing 是执行者与审计的共同回环）。 */
const ROLE_WORK_STAGES: Record<RaceRole, readonly RaceStage[]> = {
  racerA: ['planning', 'rebuttal'],
  racerB: ['planning', 'rebuttal'],
  racerC: ['planning', 'rebuttal'],
  judge: ['judging'],
  builder: ['building', 'repairing'],
  auditor: ['auditing', 'repairing'],
  auditor2: ['auditing', 'repairing'],
  auditor3: ['auditing', 'repairing'],
  preJudge: ['judging'],
};

/** 环节线性序（repairing 视作 auditing 位；只用于「前后」比较）。 */
const TUNE_PHASE_RANK: Record<RaceStage, number> = {
  config: 0,
  planning: 1,
  rebuttal: 2,
  judging: 3,
  building: 4,
  auditing: 5,
  repairing: 5,
  done: 6,
};

/**
 * 角色在本场赛马中的环节归属：`current` = 本环节实际在工作（改它保存即重跑
 * 该步）；`upcoming` = 后续环节角色（只落配置，进入该环节时生效）；
 * `past` = 已过环节（改动只对后续「重跑规划 / 修复回环」生效）。
 *
 * 不用 `tuneableRolesForStage` 判 current：那张表在 judging 里也列出选手
 *（供「重跑规划」前置调整），但选手此时已收笔，标成「当前环节」会误导。
 */
export function tuneRolePhase(role: RaceRole, stage: RaceStage): TuneRolePhase {
  const works = ROLE_WORK_STAGES[role];
  if (works.includes(stage)) return 'current';
  const first = Math.min(...works.map((s) => TUNE_PHASE_RANK[s]));
  return first > TUNE_PHASE_RANK[stage] ? 'upcoming' : 'past';
}

/**
 * 终局性质 —— 一场赛马**为什么**结束。与 `stage`（跑到哪一步）正交：
 * `stage === 'done'` 只说明「不再有引擎工作」，说不出「是交付了、被人放行了、
 * 还是修复预算烧完了」。
 *
 * 为什么必须单列一个字段而不能从 `delivered` 推：`finish()` 的四个调用点里，
 * 「用户主动中止」（`cancel()`）与「修复预算耗尽」的产物**逐字段相同**
 *（`delivered:false` + 最近一次 FAIL 的 `audit` + `repairRound === max`）——
 * 前者用户自己停的、不需要任何动作，后者需要人工决策。`cancel()` 无门卫，
 * 可以在最后一轮修复/审计进行中被调用，这个窗口是分钟级的真实窗口。
 * 靠既有字段无论怎么派生都会把「中止」误判成「待处理」。
 *
 * 双端（桌面 RaceGroup / 手机 RemoteRaceGroup）共用同一枚举，判定一律走
 * {@link raceOutcome}，禁止各自手写 `stage !== 'done'` 之类的谓词 ——
 * 桌面 `activeComposerRace` 与手机 `HomePage` 曾因此对同一场赛马得出相反结论
 * （桌面静默、手机显示「需要处理」）。
 */
export type RaceOutcome = 'delivered' | 'overridden' | 'undelivered' | 'aborted';

/** 统一终局等待人工裁决原因（仅在 `outcome === 'undelivered'` 时携带，双端同源投影，不新增 RaceStage）。 */
export type RaceDecisionReason =
  | 'auditors_exhausted'
  | 'external_target_unverified'
  | 'accept_partial';

/** 主进程私有：单个工作区外目标快照（raw 路径与哈希严禁进入远端投影）。 */
export interface RaceExternalTargetEntry {
  path: string;
  exists: boolean;
  kind: 'missing' | 'file' | 'dir' | 'symlink' | 'other';
  size?: number;
  mtimeMs?: number;
  sha256?: string;
  status: 'ok' | 'unverifiable';
}

/** 主进程私有：建场/执行前捕获的外部目标基线（仅驻留主进程 `RaceGroup`）。 */
export interface RaceExternalTargetBaseline {
  capturedAt: number;
  targets: RaceExternalTargetEntry[];
  ambiguous?: boolean;
  hasProjectPathMention?: boolean;
}

/** `raceOutcome` 的最小结构子集（不把任一端协议类型带进本模块）。 */
export interface RaceOutcomeLike {
  stage: string;
  /** 是否已作为成果交付。 */
  delivered?: boolean;
  /** 审计未通过但用户人工放行。 */
  auditOverridden?: boolean;
  /** 终局性质（新数据）；缺省 = 旧持久化数据，按 {@link raceOutcome} 的回落分支派生。 */
  outcome?: RaceOutcome;
  /** 最近一次审计结论（判「修复预算耗尽」用）。 */
  audit?: { passed: boolean };
  repairRound?: number;
  maxRepairRounds?: number;
}

/**
 * 终局性质判定（**跨端唯一真源**）。未终结返回 undefined。
 *
 * 优先读持久化的 `outcome`；缺失（旧盘数据 / 旧版桌面投影）时按现有字段回落
 * —— 这个回落是**永久设施**而非临时脚手架：旧 races.json 会长期存在，且跨版本
 * 中继（新手机连旧桌面）的投影里就是没有 outcome。
 *
 * 回落分支的已知误差：在「最后一轮修复/审计进行中」被用户中止的场次会被判成
 * `undelivered`（多一次「待处理」提示）。该窗口无法用现有字段区分，代价有界
 * （用户可关闭提示），故接受。
 */
export function raceOutcome(g: RaceOutcomeLike): RaceOutcome | undefined {
  if (g.outcome) return g.outcome;
  if (g.stage !== 'done') return undefined;
  if (g.delivered) return g.auditOverridden ? 'overridden' : 'delivered';
  // 修复预算耗尽：审计未通过且已用满轮次（`finish(g, false)` 只在 `:1065` 这一条
  // 路径上带着「已用满」的现场）。其余未交付（用户中止 / 宿主被删收敛）→ aborted。
  const exhausted =
    g.audit != null &&
    !g.audit.passed &&
    typeof g.repairRound === 'number' &&
    typeof g.maxRepairRounds === 'number' &&
    g.repairRound >= g.maxRepairRounds;
  return exhausted ? 'undelivered' : 'aborted';
}

/** 终局是否「需要人工决策」—— 只有修复预算耗尽未交付这一类。 */
export function raceTerminalNeedsAttention(g: RaceOutcomeLike): boolean {
  return raceOutcome(g) === 'undelivered';
}

/** 是否已终结（含收敛/中止）—— 语义等价 `isTerminalStage(g.stage)`，但吃最小结构。 */
export function raceIsOver(g: RaceOutcomeLike): boolean {
  return g.stage === 'done';
}

export interface RaceUserWaitFacts {
  stage: RaceStage;
  adopt?: unknown;
  finalPlan?: string;
  annotations: readonly unknown[];
  finalPlanVersion: number;
  revisionPending?: boolean;
  preJudgeMode?: string;
  preJudgeRecommendation?: unknown;
  preJudgeSettled?: boolean;
}

/** 裁判是否存在尚未产出新版方案的待修订批注（显式 `revisionPending` 优先，缺省兼容旧落盘数据按长度推导）。 */
export function raceHasPendingRevision(
  g: Pick<RaceUserWaitFacts, 'finalPlan' | 'annotations' | 'finalPlanVersion' | 'revisionPending'>,
): boolean {
  if (!g.finalPlan || g.annotations.length === 0) return false;
  if (g.revisionPending !== undefined) return g.revisionPending;
  return g.annotations.length >= g.finalPlanVersion;
}

/** judging 的纯人工等待态：重启可以原样恢复，不属于退出会打断的 AI 工作。 */
export function raceWaitingForUser(g: RaceUserWaitFacts): boolean {
  const preJudgeInflight =
    g.stage === 'judging' &&
    !!g.preJudgeMode &&
    g.preJudgeMode !== 'off' &&
    g.preJudgeMode !== 'designate' &&
    !g.adopt &&
    !g.preJudgeRecommendation &&
    !g.preJudgeSettled;
  return g.stage === 'judging' && !preJudgeInflight && (!g.adopt || (!!g.finalPlan && !raceHasPendingRevision(g)));
}

/**
 * 「一键继续」可直达判定（**跨端唯一真源**）：赛马被应用重启/回合异常打断，
 * 且停在可重跑的工作阶段 → `race.resume` 重跑当前阶段**不需要任何额外输入**，
 * 故可脱离赛马页就地触发（不像「去决策 / 去定稿」必须先有选策略、批注的 UI，
 * 也不像「放行」要看过审计正文 —— 契约 250）。
 *
 * **刻意不看 `error`**：重启恢复（`RaceManager.loadPersisted`）只置 `interrupted`
 * 而不清上一轮残留的 `error`，此时桌面端 errors 映射为空、手机端 `race.error`
 * 仍在 —— 若在此读 error，同一场赛马两端会得出相反结论（正是契约 250 记的那种
 * 分裂）。error 只影响**文案档位**（桌面「去处理」优先），不影响「能否一键继续」。
 * 但调用方手里往往是**带 error 的完整投影**，故入参显式收下该字段（收了不用，
 * 语义上写明「不参与判定」）—— 否则 `{ ...race }` 这类展开传参会因多余属性报错。
 *
 * 桌面 `RaceStatusPill` 与手机 `MobileRaceStatusPill` **都**消费本函数 —— 各自
 * 手写 `interrupted === true` 之类的判据必然分裂（契约 250 的教训）。
 */
export function raceResumeDirectly(g: RaceOutcomeLike & { interrupted?: boolean; error?: string; revertingBuilder?: boolean }): boolean {
  if (g.stage === 'done' || g.stage === 'config') return false;
  if (g.revertingBuilder) return false;
  if (raceTerminalNeedsAttention(g)) return false;
  return g.interrupted === true;
}

/**
 * 宿主对话已归档 → 赛马视为一并收纳：不进总控台泳道/待办列，
 * 也不计入角标。赛马寄生于宿主对话（侧栏无独立入口），归档宿主
 * 即用户对整条任务线「收起」的表达；还原宿主后赛马自动回来。
 * 无宿主的赛马（总控台直接发起）不受影响。
 */
export function raceHostArchived(g: RaceGroup, archivedSessionIds: ReadonlySet<string>): boolean {
  return g.parentSessionId != null && archivedSessionIds.has(g.parentSessionId);
}

/**
 * 赛马正在进行（占用引擎回合或等用户决策/批注，未被打断）——
 * 宿主对话归档拦截用：被打断的赛马已停摆，允许归档宿主一并收纳。
 */
export function isRaceActive(g: RaceGroup): boolean {
  return g.stage !== 'done' && g.stage !== 'config' && !g.interrupted;
}

export const RACE_WRITE_LOCK_STAGES: readonly RaceStage[] = ['building', 'repairing', 'auditing'] as const;
export type RaceWriteLockStage = 'building' | 'repairing' | 'auditing';

export function isWriteLockStage(stage: RaceStage): stage is RaceWriteLockStage {
  return stage === 'building' || stage === 'repairing' || stage === 'auditing';
}

export function canChangePreJudgeMode(g: Pick<RaceGroup, 'stage' | 'adopt'>): boolean {
  return g.stage === 'planning' || g.stage === 'rebuttal' || (g.stage === 'judging' && !g.adopt);
}

function stripExtendedRaceCwdPrefix(raw: string): string {
  const prefix = raw.startsWith('\\\\?\\') ? '\\\\?\\' : raw.startsWith('//?/') ? '//?/' : undefined;
  if (!prefix) return raw;
  const rest = raw.slice(prefix.length);
  if (/^UNC[\\/]/i.test(rest)) return `//${rest.slice(4)}`;
  if (/^[A-Za-z]:[\\/]/.test(rest)) return rest;
  return raw;
}

/** 跨进程纯字符串工作区路径归一化，用于同工作区赛马并发检测（不依赖 Node path，与 pathKeyOf Windows 全路径大小写口径对齐）。 */
export function normalizeRaceCwd(cwd: string): string {
  const raw = stripExtendedRaceCwdPrefix(cwd.trim());
  if (!raw) return '';
  const isDrive = /^[A-Za-z]:[\\/]/.test(raw);
  const isUnc = /^(?:\\\\|\/\/[^/])/.test(raw);
  if (isDrive || isUnc) {
    const forward = raw.replace(/\\/g, '/');
    const unified = isUnc ? `//${forward.slice(2).replace(/\/+/g, '/')}` : forward.replace(/\/+/g, '/');
    if (isDrive && /^[A-Za-z]:\/$/.test(unified)) {
      return unified.toLowerCase();
    }
    const trimmed = unified.length > 2 && unified.endsWith('/') ? unified.slice(0, -1) : unified;
    return trimmed.toLowerCase();
  }
  const unified = raw.replace(/\/+/g, '/');
  if (unified === '/') return '/';
  return unified.endsWith('/') ? unified.slice(0, -1) : unified;
}

/**
 * 确定性无路径同工作区分组键（64-bit 双哈希，不泄露任何本地目录路径片段）。
 * 远程投影（`includeBodies: false`）剥离 `cwd` 后仅下发本键，供移动端检测同目录运行中赛马（P0-3）。
 */
export function raceCwdGroupId(cwd: string | undefined): string | undefined {
  const norm = normalizeRaceCwd(cwd ?? '');
  if (!norm) return undefined;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < norm.length; i++) {
    const ch = norm.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b);
  }
  h1 ^= h1 >>> 16;
  h2 ^= h2 >>> 16;
  return `cwd_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export interface RaceCwdConflictTarget {
  id: string;
  mode?: RaceWorkflowMode;
  stage: RaceStage;
  repairRound?: number;
  cwd?: string;
  cwdGroupId?: string;
  interrupted?: boolean;
  prompt?: string;
  updatedAt?: number;
  createdAt?: number;
}

function resolveCwdTarget(
  cwdOrTarget: string | { cwd?: string; cwdGroupId?: string },
): { cwdNorm: string; groupId?: string } {
  if (typeof cwdOrTarget === 'string') {
    const cwdNorm = normalizeRaceCwd(cwdOrTarget);
    return { cwdNorm, groupId: raceCwdGroupId(cwdNorm) };
  }
  const cwdNorm = normalizeRaceCwd(cwdOrTarget.cwd ?? '');
  const groupId = cwdOrTarget.cwdGroupId ?? raceCwdGroupId(cwdNorm);
  return { cwdNorm, groupId };
}

function matchesRaceCwdTarget(
  race: Pick<RaceCwdConflictTarget, 'cwd' | 'cwdGroupId'>,
  target: { cwdNorm: string; groupId?: string },
): boolean {
  const raceGroupId = race.cwdGroupId ?? raceCwdGroupId(race.cwd);
  if (target.groupId && raceGroupId) return raceGroupId === target.groupId;
  if (target.cwdNorm && race.cwd) return normalizeRaceCwd(race.cwd) === target.cwdNorm;
  return false;
}

/** 同工作区内任何未完结的赛马（用于赛前发令非阻断软提示；支持无 `cwd` 的远程 `cwdGroupId` 匹配）。 */
export function sameCwdActiveRaces<T extends RaceCwdConflictTarget>(
  races: readonly T[],
  cwdOrTarget: string | { cwd?: string; cwdGroupId?: string },
  excludeRaceId?: string,
): T[] {
  const target = resolveCwdTarget(cwdOrTarget);
  if (!target.cwdNorm && !target.groupId) return [];
  return races.filter((r) => r.id !== excludeRaceId && r.stage !== 'done' && matchesRaceCwdTarget(r, target));
}

export interface RaceHostLockInfo {
  locked: true;
  raceId: string;
  mode: RaceWorkflowMode;
  stage: RaceWriteLockStage;
  repairRound: number;
  targetRole: RaceSteerableRole;
}

/** Plan A 宿主对话写锁判定：统一消费 `raceHoldsWriteLock` 单一真源（`plan_only` 全程不锁、`audit_repair` 首轮审计不锁）。 */
export function resolveHostRaceLock(
  race: { id: string; mode?: RaceWorkflowMode; stage: RaceStage; repairRound?: number; interrupted?: boolean } | undefined,
): RaceHostLockInfo | null {
  if (!race || !raceHoldsWriteLock(race) || !isWriteLockStage(race.stage)) return null;
  return {
    locked: true,
    raceId: race.id,
    mode: resolveRaceWorkflowMode(race.mode),
    stage: race.stage,
    repairRound: race.repairRound ?? 0,
    targetRole: race.stage === 'auditing' ? 'auditor' : 'builder',
  };
}

/**
 * 赛马是否在等用户选采纳策略：judging 且未采纳，且不在 AI 初审评审中窗口。
 * 初审评审中 = preJudgeMode 开启 && 未收场（preJudgeSettled）&& 无推荐 —— 初审会话还在跑，
 * 此时侧栏问号 / 总控台待办卡 / 系统角标应继续按「进行中」表达，不得催决策。
 * 侧栏（问号 + 角标）、总控台（待办卡 + 泳道 chip）共 5 处依赖此判定保持一致，勿内联散写。
 */
export function raceAwaitingDecision(g: RaceGroup): boolean {
  if (g.stage !== 'judging' || g.adopt) return false;
  const preJudging =
    (g.preJudgeMode === 'suggest' || g.preJudgeMode === 'auto') && !g.preJudgeSettled && !g.preJudgeRecommendation;
  return !preJudging;
}

/**
 * AI 初审是否以**失败**收场（超时/中断/解析失败 → 降级纯人工）：已收场却无推荐。
 * 收场标记 `preJudgeSettled` 成功与降级共用，单看它会把失败的初审显示成「已冲线」
 * （2026-10-04 用户报障：初审 30 分钟无响应被看门狗中断，泳道却挂冲线旗）。
 * 桌面 RacePitWall 与远程投影 raceProjection 共用本判据，勿内联散写。
 */
export function preJudgeFailed(g: Pick<RaceGroup, 'preJudgeSettled' | 'preJudgeRecommendation'>): boolean {
  return g.preJudgeSettled === true && !g.preJudgeRecommendation;
}

/** 角色档位的三轴表达：审批轴（PermissionMode）× 计划开关（planMode）×
 *  dsh agent preset（agentPreset；非 dsh 恒 undefined）。 */
export interface RaceRoleMode {
  permissionMode: PermissionMode;
  planMode: boolean;
  /** dsh agent preset（仅 dsh 有值）：选手/裁判/审计恒 'standard'，builder 由
   *  cfg 决定（缺省 'standard'）。非 dsh 恒 undefined。 */
  agentPreset?: string;
}

/**
 * Read-only mode per engine, mirroring the sidechat convention:
 * codex/opencode/claude 用 planMode:true（只读沙箱/plan agent）；kimi 与
 * 部分引擎没有可用的只读沙箱 —— 赛马无人值守跑长链路，泳道又没有审批
 * 操作区：kimi 用 `default`（手动审批）会永久挂起（审批死锁）；agy headless
 * 不带 --dangerously-skip-permissions 时工具调用被软拒，选手连文件都读不了，
 * 只会产出一句「让我获取访问权限」就交卷。
 * 两者都强制 `auto` 自动批准，只读约束由 READONLY_GUARD 提示词护栏兑底。
 * claude 的 plan 是引擎级真只读沙箱（且适配器在 plan 下自动放行 can_use_tool
 * 的只读项，不会死锁），故与 codex 同走 planMode:true。
 * dsh 与 kimi 同组强制 `auto`：赛马无人值守跑长链路、泳道又没有审批操作区。
 * **注意 dsh 的只读约束性质与 claude 不同**：dsh 的 plan 态退出依赖
 * user-questions 审批（无人点即挂），赛马泳道无此 UI —— 故只读角色主动不进
 * plan（planMode:false，闸口 planModeSupported 不拦 standard）；且 dsh 会话的
 * 沙箱是 workspace-write（default/auto 映射同一 preset，见
 * DshAdapter.assertPermissionPreset）—— 即**只读仅靠
 * READONLY_GUARD 提示词护栏，无引擎强制**（与 kimi 同口径）。UI 层已放开只读角色
 * 选 dsh（2026-09-30，桌面 + 手机同步；模式附翼仍仅 Builder 渲染），此处按同口径
 * 兜底即可。
 *
 * **omp 与 kimi 同组**（用户裁决 ⑤：`PLAN_MODE_SUPPORT['omp'] = false`）：
 * 引擎级无 plan 通道，`planMode:true` 是命令未注册的死路径 —— 只读角色必须
 * 强制 `auto` + `planMode:false`，只读约束靠 READONLY_GUARD 护栏（与 kimi 同性质，
 * 无引擎强制）。配套：`RaceOrchestrator.needsGuard` 必须同时具名收 `omp`，
 * **两者同口径**（只加一处 = 只读角色既不进 plan 也不挂护栏）。
 *
 * 2026-09-25 修订：原注释的理由「minimal preset 的持久 shell 在只读沙箱下到不了
 * 就绪态（挂 300s）」已**不再适用**—— 选手/裁判/审计现固定走 standard preset
 *（非持久 tool-bash，见 resolveRoleMode）。
 */
export function readOnlyMode(engine: EngineId): RaceRoleMode {
  return engineManifest(engine)?.raceReadOnlyMode ?? { permissionMode: 'default', planMode: true };
}

/**
 * Resolve the effective mode (all three axes) for a role at spawn time.
 *
 * 三轴：审批（permissionMode）× 计划（planMode）× dsh preset（agentPreset）。
 * preset 轴与另两轴正交，故在**同一处合并**而非各 return 分支内重复
 *（原实现是 4 个独立 return，加第三轴时若逐个改易漏）。
 */
export function resolveRoleMode(role: RaceRole, cfg: RaceRoleConfig): RaceRoleMode {
  const base = resolveRoleBaseMode(role, cfg);
  return { ...base, agentPreset: resolveRoleAgentPreset(role, cfg) };
}

/** preset 轴解析（仅 dsh 有值）。
 *
 *  **选手/裁判/审计硬编码 'standard'** —— 只读角色需要 standard 的完整工具面
 *  （minimal 只有持久 shell，读文件都吃力）；**builder 由用户选**。
 *
 *  **白名单归一**：非 'minimal' 一律落 'standard'。理由：非法 preset id 会直达
 *  dsh `session/create` 报错，而赛马无人值守、spawn 失败即阶段错误（无人工介入
 *  路径）—— 宁可用错档也不能建不出会话。UI 只提供这两档。 */
function resolveRoleAgentPreset(role: RaceRole, cfg: RaceRoleConfig): string | undefined {
  // preset 轴**仅 dsh 有**：其余引擎（含 omp —— 它没有 plan 模式，
  // 同样没有 dsh 那种可选的 agent preset 轴）恒返回 undefined。
  if (!engineSupportsAgentPreset(cfg.engine)) return undefined;
  if (role !== 'builder') return 'standard';
  return cfg.agentPreset === 'minimal' ? 'minimal' : 'standard';
}

/** 审批 × 计划两轴（preset 轴见 {@link resolveRoleAgentPreset}）。 */
function resolveRoleBaseMode(role: RaceRole, cfg: RaceRoleConfig): Omit<RaceRoleMode, 'agentPreset'> {
  // 兼容旧配置：单枚举时代的 'plan' 字符串 = default 权限 + plan 开关。
  if ((cfg.permissionMode as string | undefined) === 'plan') {
    return { permissionMode: 'default', planMode: cfg.planMode ?? true };
  }
  if (cfg.permissionMode) return { permissionMode: cfg.permissionMode, planMode: cfg.planMode ?? false };
  // Only the builder writes; repairs reuse the builder session.
  if (role === 'builder') return { permissionMode: 'auto', planMode: cfg.planMode ?? false };
  return readOnlyMode(cfg.engine);
}

// ------------------------------------------------------------- race group

/** 裁判阶段的采纳策略 —— 由用户先选，裁判据此产出最终方案：
 *  adoptX = 采纳单方；preferX = 以某选手为准、融合其余选手优点；
 *  adoptSource / preferSource = 审辩已有方案（critique）时保留/以原方案为主轴。 */
export type RaceRacerAdoptStrategy = 'adoptA' | 'adoptB' | 'adoptC' | 'preferA' | 'preferB' | 'preferC';
export type RaceAdoptStrategy = RaceRacerAdoptStrategy | 'adoptSource' | 'preferSource';

/** 仅限选手维度的采纳策略（全局默认设置专用，不含原方案策略）。 */
export const RACE_RACER_ADOPT_STRATEGIES: readonly RaceRacerAdoptStrategy[] = [
  'adoptA',
  'adoptB',
  'adoptC',
  'preferA',
  'preferB',
  'preferC',
] as const;

export const RACE_ADOPT_STRATEGIES: readonly RaceAdoptStrategy[] = [
  ...RACE_RACER_ADOPT_STRATEGIES,
  'adoptSource',
  'preferSource',
] as const;

export const RACE_ADOPT_LABELS: Record<RaceAdoptStrategy, string> = {
  adoptA: '采纳 A',
  adoptB: '采纳 B',
  adoptC: '采纳 C',
  preferA: '以 A 为准，结合其余',
  preferB: '以 B 为准，结合其余',
  preferC: '以 C 为准，结合其余',
  adoptSource: '采纳原方案',
  preferSource: '以原方案为准，结合其余',
};

/** 策略展示名（兼容旧数据 aOverB/bOverA 与未知值）。 */
export function adoptLabel(strategy: string): string {
  if (strategy === 'aOverB') return RACE_ADOPT_LABELS.preferA;
  if (strategy === 'bOverA') return RACE_ADOPT_LABELS.preferB;
  return (RACE_ADOPT_LABELS as Record<string, string>)[strategy] ?? strategy;
}

/** 从采纳策略反查目标方（`'source'` | `'racerA'` | `'racerB'` | `'racerC'`，兼容旧 `aOverB`/`bOverA`；无效返回 null）。 */
export function strategyTargetRacer(strategy: string | undefined): 'source' | RacerRole | null {
  switch (strategy) {
    case 'adoptA':
    case 'preferA':
    case 'aOverB':
      return 'racerA';
    case 'adoptB':
    case 'preferB':
    case 'bOverA':
      return 'racerB';
    case 'adoptC':
    case 'preferC':
      return 'racerC';
    case 'adoptSource':
    case 'preferSource':
      return 'source';
    default:
      return null;
  }
}

/** 仅返回选手角色目标（`'source'` 显式映射为 `null`，供泳道高亮与剔除判定使用）。 */
export function strategyTargetRacerOnly(strategy: string | undefined): RacerRole | null {
  const target = strategyTargetRacer(strategy);
  return target && target !== 'source' ? target : null;
}

export interface DesignateStrategyValidationContext {
  hasRacerC?: boolean;
  hasSourcePlan?: boolean;
  roles?: Partial<Record<RaceRole, unknown>>;
  eliminated?: readonly RaceRole[];
}

/** 赛中/赛前可用采纳策略列表：剔除未启用 C 与已淘汰选手；仅 `hasSourcePlan` 为真时开放原方案策略。 */
export function availableDesignateStrategies(
  hasRacerC: boolean,
  eliminated?: readonly RaceRole[],
  hasSourcePlan = false,
): RaceAdoptStrategy[] {
  return RACE_ADOPT_STRATEGIES.filter((st) => {
    const target = strategyTargetRacer(st);
    if (target === 'source') return hasSourcePlan;
    if (!hasRacerC && st.endsWith('C')) return false;
    if (target && eliminated?.includes(target)) return false;
    return true;
  });
}

function validStrategiesForContext(opts: DesignateStrategyValidationContext): RaceAdoptStrategy[] {
  const hasRacerC = opts.roles ? Boolean(opts.roles.racerC) : Boolean(opts.hasRacerC);
  const candidates = availableDesignateStrategies(hasRacerC, opts.eliminated, Boolean(opts.hasSourcePlan));
  if (!opts.roles) return candidates;
  return candidates.filter((st) => {
    const target = strategyTargetRacer(st);
    if (target === 'source') return Boolean(opts.hasSourcePlan);
    return target !== null && Boolean(opts.roles![target]);
  });
}

/** 任意采纳命令（adopt / preJudge / designate）的统一策略有效性校验真源。 */
export function isAdoptStrategyValid(
  strategy: string | undefined,
  opts: DesignateStrategyValidationContext,
): strategy is RaceAdoptStrategy {
  return isDesignateStrategyValid(strategy, opts);
}

/** 判断指定策略对当前在场未剔除选手是否有效（P1-3）。 */
export function isDesignateStrategyValid(
  strategy: string | undefined,
  opts: DesignateStrategyValidationContext,
): strategy is RaceAdoptStrategy {
  if (!strategy) return false;
  return (validStrategiesForContext(opts) as readonly string[]).includes(strategy);
}

/** 将 `designateStrategy` 收敛到在场未剔除选手的合法策略（无效时回落到 fallback 或首个可用策略）。 */
export function normalizeDesignateStrategy(
  strategy: string | undefined,
  opts: DesignateStrategyValidationContext & { fallback?: RaceAdoptStrategy },
): RaceAdoptStrategy | undefined {
  const valid = validStrategiesForContext(opts);
  if (strategy && (valid as readonly string[]).includes(strategy)) {
    return strategy as RaceAdoptStrategy;
  }
  if (opts.fallback && valid.includes(opts.fallback)) {
    return opts.fallback;
  }
  return valid[0];
}

export type DesignateStrategyValidationResult =
  | { ok: true; strategy: RaceAdoptStrategy | undefined }
  | { ok: false; reason: 'missing_strategy' | 'invalid_strategy' | 'racer_inactive' };

/** 严格校验 `preJudgeMode === 'designate'` 下的策略与目标选手在场状态（供创建/RPC/编排器统一调用）。 */
export function validateDesignateStrategy(
  mode: RacePreJudgeMode | undefined,
  strategy: string | undefined,
  opts: DesignateStrategyValidationContext,
): DesignateStrategyValidationResult {
  if (mode !== 'designate') {
    return { ok: true, strategy: undefined };
  }
  if (!strategy) {
    return { ok: false, reason: 'missing_strategy' };
  }
  if (!(RACE_ADOPT_STRATEGIES as readonly string[]).includes(strategy)) {
    return { ok: false, reason: 'invalid_strategy' };
  }
  if (!isDesignateStrategyValid(strategy, opts)) {
    return { ok: false, reason: 'racer_inactive' };
  }
  return { ok: true, strategy: strategy as RaceAdoptStrategy };
}

/** 用户的采纳决策：策略 + 可选评语（作为裁判出方案的指导意见）。 */
export interface RaceAdoptDecision {
  strategy: RaceAdoptStrategy;
  comment?: string;
}

// ---------------------------------------------------------- AI 初审 (pre-judge)

/**
 * AI 初审模式 —— 在裁判选策略前是否由 AI 先评审各方方案并给出推荐。
 *  - off：纯人工 4 选 1（默认，现状不变）
 *  - suggest：AI 出推荐策略 + 理由，用户可一键采纳或自己改（半自动）
 *  - designate：赛前指定信任选手 + 采纳策略，选手完赛后自动按预置策略走裁判出方案 → 执行（零延迟，人工预决策）
 *  - auto：AI 推荐 → 自动采纳 → 跳过批注定稿 → 直接进 builder（端到端无人值守，审计兜底）
 */
export type RacePreJudgeMode = 'off' | 'suggest' | 'designate' | 'auto';

/** AI 初审的推荐结果：建议策略 + 展示用 markdown 详情（含理由与各选手点评）。 */
export interface RacePreJudgeRecommendation {
  /** AI 推荐的采纳策略。 */
  strategy: RaceAdoptStrategy;
  /** 一句话结论（banner 展示用，≤60 字）。 */
  summary: string;
  /** 完整 markdown 详情（弹窗展开用：推荐策略 / 推荐理由 / 各选手点评）。 */
  detail: string;
}

/** Audit outcome for the current build. */
export interface RaceAuditResult {
  passed: boolean;
  issues: string[];
  /** 审计报告中的顶层问题超过 MAX_AUDIT_ISSUES 上限被截断时置 true（用于双端展示 `100+` 与修复提示词提醒核对完整报告）。 */
  issuesTruncated?: boolean;
  /** Full markdown body from the auditor (for rich preview). */
  body?: string;
  /** 多路审计各槽位独立结论（单路兼容期缺省或长度 1；契约 483 空交付兜底置 undefined）。 */
  subAudits?: RaceSubAuditResult[];
}

/** 格式化未通过审计问题计数（超限时标 `+`，如 `100+`；双端共用单一真源）。 */
export function formatAuditIssueCount(audit: Pick<RaceAuditResult, 'issues' | 'issuesTruncated'>): string | number {
  return audit.issuesTruncated ? `${audit.issues.length}+` : audit.issues.length;
}

/** 防御性判断审计正文是否为非空字符串（兼容畸形落盘的 number/object/array，避免 `.trim()` 抛 TypeError）。 */
export function hasAuditBody(body: unknown): body is string {
  return typeof body === 'string' && body.trim().length > 0;
}

/** 执行者对一轮审计意见的表态（`REPAIR_DECISION` 裁决行解析结果）。
 *  undefined = 未输出裁决行（旧执行者）——按「接受并继续修复」处理，
 *  但 UI 要如实显示「未表态」而不是假装它同意了。 */
export type RaceRepairDecision = 'accept_all' | 'accept_partial' | 'reject_all';

/**
 * 一轮修复回环的完整台账（触发 → 执行者动作 → 结果），**逐轮持久化**。
 *
 * 为什么单列一张表而不是靠 `race.audit` + `repairRound` 推：修复回环是
 * **审计→执行的往复**，同一个 builder 会话里叠了 build 与 N 轮修复，事后
 * 只留最后一份 `audit` 时，用户既看不到「第 1 轮修了什么」，也不知道
 * 「本轮是被哪份报告打回来的」。台账把每轮的触发报告、执行者表态、该轮
 * 修复回合的消息锚点、以及重审结果钉在一起，回看才能逐轮切换。
 *
 * 轮次口径与 `RaceGroup.repairRound` 一致（1 基）：round n 的 trigger =
 * 第 n 次打回的那份 FAIL（n=1 时即初次审计），outcome = 该轮修完后的重审。
 */
export interface RaceRepairRound {
  /** 轮次序号（1 基，与 `RaceGroup.repairRound` 同口径）。 */
  round: number;
  /** 触发本轮修复的审计结论（该轮的 FAIL 报告：issues + 正文）。 */
  trigger: RaceAuditResult;
  /** 执行者在本轮修复回合的表态；undefined = 尚未收笔（live 或中断）。 */
  decision?: RaceRepairDecision;
  /** 本轮修复回合在 builder 会话里的**用户消息 id**（回看时切分该轮泳道
   *  区间用：从本条到下一轮的锚点之间即本轮修复的全部输出）。
   *  undefined = 未取得（旧数据 / 重试回显被替换）——回看退化为整条泳道。 */
  builderMessageId?: string;
  /** 本轮修复后重审的结论；undefined = 尚未产出（live 或中断）。 */
  outcome?: RaceAuditResult;
  /** 本轮修复回合的起止时刻（ms epoch；endedAt 缺省 = 仍在跑或被打断）。 */
  startedAt: number;
  endedAt?: number;
  /** 本轮的修复指令**已发给哪个 builder 会话**（同 `RaceGroup.buildingStartedFor`
   *  的回合级版本）：中断恢复据此发「从中断点继续」而不是重发整份问题清单；
   *  会话被换掉（重 spawn 空白会话）时 id 比对不上，自然退回整份清单。 */
  builderStartedFor?: string;
  /** 本轮修复指令已获引擎受理的 builder 会话 id（仅在 `onFirstDispatched` 写入，防崩溃误续跑漏发本轮问题）。 */
  builderAcceptedFor?: string;
  /** 旧版已向 `builderStartedFor` 发过残缺/截断审计清单后，在升级纠偏时补全了 `trigger.issues`：
   *  下一次同会话 `resume` 必须改发一次增量补遗提示词（保留已有改动并补齐遗漏项），送达后清除。 */
  triggerReconciledPending?: boolean;
  /** 执行者完成本轮修复时的简要回复摘录（≤4000 字），第 2+ 轮复审时仅发给上轮 FAIL 的审计槽位。 */
  builderReplySummary?: string;
}

// -------------------------------------------------------------- run stats

/** 有实际工作量的阶段（config/done 不计时不计量）。 */
export type RaceWorkStage = Exclude<RaceStage, 'config' | 'done'>;

/** 阶段是否计入统计（`RaceStats` 的键集合）—— 收窄类型用，让 `stats[stage]`
 *  在 TS 下可索引。跨端共用同一判据，严禁各端手写 `stage !== 'config'` 之类的
 *  谓词（两端各写一份必然分裂）。 */
export function isWorkStage(stage: RaceStage): stage is RaceWorkStage {
  return stage !== 'config' && stage !== 'done';
}

/** 取某阶段的**累计 AI 运行时间**（ms）。`config`/`done` 不计时 → 0。
 *  口径 = 该阶段内各 AI 运行窗的并集（窗口关闭时逐笔累加），**不含**人工等待/
 *  中断停机时段。这是「进行中用时」展示的单一真源：加上在飞窗的实时增量即为
 *  当前应显示值（见两端 RaceStatusPill 的走针）。 */
export function stageAccumulatedMs(stats: RaceStats | undefined, stage: RaceStage): number {
  if (!isWorkStage(stage)) return 0;
  return stats?.[stage]?.durationMs ?? 0;
}

/** 该角色在指定阶段内已结算落账的累计 AI 用时（ms）；旧持久化数据缺省返回 0。 */
export function roleStageAccumulatedMs(
  stats: RaceStats | undefined,
  stage: RaceStage,
  role: RaceRole,
): number {
  if (!isWorkStage(stage)) return 0;
  return stats?.[stage]?.roleDurations?.[role] ?? 0;
}


/** 统计卡的阶段展示顺序（repairing 排在 auditing 之后）。 */
export const RACE_WORK_STAGES: readonly RaceWorkStage[] = [
  'planning',
  'rebuttal',
  'judging',
  'building',
  'auditing',
  'repairing',
] as const;

/**
 * 单阶段累计统计：用时为**该阶段内 AI 角色回合在飞区间的并集**（重试/回炉/
 * 修复回环都累加，并发选手按并集不重复计）；**等人工的时间一律不计** ——
 * 用户选采纳策略、写批注、审核、处理故障态（执行者拒绝全部意见 / 审计未交卷
 * / 重试耗尽）期间没有在飞回合，计时停表。口径由编排器的回合运行窗实现
 * （见 RaceOrchestrator.openTurnWindow）。token 为该阶段各角色回合 usage 之和。
 * 注意：kimi code 会话无真实 token 上报（仅字符数估算），一律不参与
 * token 统计（与主进程用量统计口径一致），用时照常计入。
 */
export interface RaceStageStats {
  durationMs: number;
  /** 上行 token（含缓存命中部分，语义同 UsageInfo.inputTokens）。 */
  inputTokens: number;
  /** 下行 token。 */
  outputTokens: number;
  /** 命中 provider 缓存的上行子集（旧持久化数据缺省 = 未统计）。 */
  cachedTokens?: number;
  /** 估算费用（USD，官方名义价折算；未匹配费率的回合不计入，
   *  缺省 = 该阶段尚无费用数据）。 */
  costUsd?: number;
  /** 本阶段既有已计价回合、又含未匹配费率的非零 token 回合（费用仅代表下限）。 */
  costPartial?: boolean;
  /** 本阶段内各角色已落账的累计 AI 运行时长（ms）。 */
  roleDurations?: Partial<Record<RaceRole, number>>;
}

export type RaceStats = Partial<Record<RaceWorkStage, RaceStageStats>>;

export interface ResolvedRaceStatsRow {
  stage: RaceWorkStage;
  stats: RaceStageStats;
  /** 是否已有正式阶段统计落账；false = 首回合在飞合成占位行（token/费用尚未落账）。 */
  settled: boolean;
  /** 该阶段总耗时（ms）：已结算落账 + 当前在飞窗口实时增量。 */
  durationMs: number;
  isCurrent: boolean;
}

export interface ResolvedRaceStats {
  rows: ResolvedRaceStatsRow[];
  total: RaceStageStats;
  liveStage: RaceWorkStage | null;
  /** 存在至少一个正费用阶段，同时另有已落账非零 token 阶段缺费用（总计仅代表下限）。 */
  costPartial?: boolean;
}

/**
 * 赛马统计卡费用格式化（双端共用单一真源）：
 * - 费用未知或 0（未匹配费率 / 首回合未落账 / 历史 0 值残余）一律返回 `'—'`，绝不展示 `¥0` / `$0.00`；
 * - 部分阶段/回合未计价（`partial=true`）且未退化为极小额 `<...` 时，前缀 `'≥'` 标明仅报下限。
 */
export function formatRaceStatsCost(
  costUsd: number | undefined,
  partial: boolean | undefined,
  currency: 'usd' | 'cny',
  cnyRate: number,
): string {
  if (costUsd === undefined || !(costUsd > 0)) return '—';
  const text = fmtCost(costUsd, currency, cnyRate);
  return partial ? `≥${text}` : text;
}

/**
 * 赛马统计卡双端共享投影（桌面 / 手机同一份明细 + 总计真源）。
 * `currentStageElapsedMs` = 当前工作阶段总用时（已落账 + 当前在飞窗口）；
 * 当当前工作阶段已起表（`stageAt != null` 或 `currentStageElapsedMs > 0`），
 * 即便首回合尚未落账，也会合成一条 `settled: false` 的实时占位行以便即时展示用时。
 */
export function resolveRaceStats(
  race: { stage: RaceStage; stats?: RaceStats; stageAt?: number },
  currentStageElapsedMs = 0,
): ResolvedRaceStats | null {
  const stats = race.stats;
  const liveStage: RaceWorkStage | null = isWorkStage(race.stage) ? race.stage : null;
  const liveRunning = liveStage != null && (race.stageAt != null || currentStageElapsedMs > 0);
  const rows: ResolvedRaceStatsRow[] = [];

  for (const stage of RACE_WORK_STAGES) {
    const s = stats?.[stage];
    const isCurrent = stage === liveStage;
    if (s) {
      const durationMs = isCurrent ? Math.max(s.durationMs, currentStageElapsedMs) : s.durationMs;
      rows.push({ stage, stats: s, settled: true, durationMs, isCurrent });
    } else if (isCurrent && liveRunning) {
      rows.push({
        stage,
        stats: { durationMs: 0, inputTokens: 0, outputTokens: 0 },
        settled: false,
        durationMs: Math.max(0, currentStageElapsedMs),
        isCurrent: true,
      });
    }
  }

  if (rows.length === 0) return null;

  let durationMs = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let totalCostUsd = 0;
  let hasAnyPositiveCost = false;
  let anyRowPartial = false;
  let hasUnpricedTokens = false;

  for (const row of rows) {
    durationMs += row.durationMs;
    inputTokens += row.stats.inputTokens;
    outputTokens += row.stats.outputTokens;
    cachedTokens += row.stats.cachedTokens ?? 0;
    const rowCost = row.stats.costUsd;
    const rowPositive = rowCost !== undefined && rowCost > 0;
    if (rowPositive) {
      totalCostUsd += rowCost;
      hasAnyPositiveCost = true;
    }
    if (row.settled) {
      if (row.stats.costPartial) anyRowPartial = true;
      if (row.stats.inputTokens + row.stats.outputTokens > 0 && !rowPositive) {
        hasUnpricedTokens = true;
      }
    }
  }

  const total: RaceStageStats = {
    durationMs,
    inputTokens,
    outputTokens,
    cachedTokens,
    ...(hasAnyPositiveCost ? { costUsd: totalCostUsd } : {}),
  };
  const costPartial = hasAnyPositiveCost && (anyRowPartial || hasUnpricedTokens);

  return { rows, total, liveStage, ...(costPartial ? { costPartial: true } : {}) };
}

/**
 * 双方冻结产物：plan 文档与「攻击对方/自我辩驳」正文（裁判阶段干净
 * 预览用，不含思考/工具过程噪音）。规划、反驳回合结束时由编排器
 * 捕获并随 RaceGroup 持久化。
 */
export interface RaceArtifacts {
  planA?: string;
  planB?: string;
  planC?: string;
  rebuttalA?: string;
  rebuttalB?: string;
  rebuttalC?: string;
}

/**
 * A race group: the orchestration record. Role sessions are ordinary engine
 * sessions created lazily as stages progress; their app-level ids live in
 * `sessions`. Persisted alongside SessionMeta so a race can resume after
 * restart from its `stage`.
 */
export type RaceInputRoute = 'direct' | 'source-plan' | 'staged-context' | 'host-changes' | 'clone';

/** 冻结附件清单项（存相对文件名 `attFile`，数据目录迁移零 pathRebase）。 */
export interface RaceAttachmentManifestItem {
  id: string;
  index: number;
  kind: 'image' | 'document';
  source: 'inherited' | 'direct';
  sourceTurnId?: string;
  attFile: string;
  sha256: string;
}

/** 角色会话需求规格与附件投递账本（至少一次语义）。 */
export interface RaceRoleDeliveryRecord {
  sessionId: string;
  specHash: string;
  attachmentsDelivered: boolean;
}

export interface RaceContinuationRef {
  fromRaceId: string;
  fromPlanVersion?: number;
}

export interface RaceGroup {
  id: string;
  /** 赛马工作流模式（4 档互斥，缺省/历史数据按 `'full'` 解释）。 */
  mode?: RaceWorkflowMode;
  /** The shared task prompt both racers plan against. */
  prompt: string;
  /** 已有方案原稿（`plan_only` / `full` critique 审辩原稿，不与 `finalPlan` 混写）。 */
  planSubject?: string;
  /** 从 `plan_only` 定稿页转 `build_audit` 时的上游血缘。 */
  continuation?: RaceContinuationRef;
  /** `build_audit` 续接时 `finalPlan` 是否与上游赛马裁判 `finalPlan` 逐字一致（未手工改写）。 */
  judgeProducedPlan?: boolean;
  /** 转 `build_audit` 的幂等防重请求键。 */
  continuationRequestId?: string;
  /** `audit_repair` 重跑期间工作区仍持续外部变更时的注记标记。 */
  auditWorkspaceMoved?: boolean;
  /** 任务附件（绝对路径，图片为主）：随双选手规划回合发给引擎。
   *  持久化 —— 重试/重跑规划/重启续跑仍带得上原图。 */
  attachments?: string[];
  /** Working directory: builder writes here; other roles read-only. */
  cwd: string;
  roles: RaceRoleConfigs;
  stage: RaceStage;
  /** **当前阶段 AI 运行窗起点**（ms epoch）：有角色回合在飞时才有值，
   *  undefined = 没有 AI 在跑（等用户决策/批注/审核、阶段间隙、故障待处理、
   *  非工作阶段）。计时只认这个窗 —— 人工处理期间停表（见 RaceStageStats）。
   *  审计卡/态势条等「进行中用时」显示的数据源；重启后无在飞回合，恢复时清空。 */
  stageAt?: number;
  /** App-level session id per role (filled as the role's session is created). */
  sessions: Partial<Record<RaceRole, string>>;
  /** 用户的采纳决策；undefined = judging 阶段仍在等用户选策略。 */
  adopt?: RaceAdoptDecision;
  /** 双方冻结产物（plan 文档 + 反驳辩驳），裁判阶段预览用。 */
  artifacts?: RaceArtifacts;
  /** Judge's fused final plan (latest version); undefined until judging. */
  finalPlan?: string;
  /** Bumps each time the judge revises after a user annotation (starts at 1). */
  finalPlanVersion: number;
  /** User annotations fed back to the judge, in submission order. */
  annotations: string[];
  /** 是否有已提交但裁判尚未产出新版方案的待修订批注（true = 待修订/修订中；false = 当前版本已收敛；undefined = 历史数据回落长度推导）。 */
  revisionPending?: boolean;
  /** Latest audit outcome (set during auditing). */
  audit?: RaceAuditResult;
  /** 是否已作为成果交付（审计通过，或审计未通过但用户人工放行）。 */
  delivered?: boolean;
  /** 终局性质（见 {@link RaceOutcome}）：由 `finish()` 的调用方明确盖章 ——
   *  四类终局的产物在 `delivered` 上不可区分（中止与预算耗尽都是 false），
   *  故必须显式记录「为什么结束」。缺省 = 旧持久化数据，读取方一律走
   *  {@link raceOutcome} 的回落分支派生，不要直接读本字段。 */
  outcome?: RaceOutcome;
  /** 当 `outcome === 'undelivered'` 且需人工明确裁决时的原因枚举（双端投影复用既有 `undelivered` 入口）。 */
  decisionReason?: RaceDecisionReason;
  /** 本场天生未配置任何审计员（与「全部审计员失效/被剔除」区分）。 */
  unaudited?: boolean;
  /** 审计未通过但用户人工放行交付（overrideAudit）。UI/结果卡片据此显示
   *  「人工放行」而非普通「已交付」，避免把流程放行误读为审计通过/已实施。 */
  auditOverridden?: boolean;
  /** 宿主会话交付幂等回执键：`${raceId}:${finalPlanVersion}:${outcome}`（防重复落卡）。 */
  deliveredReceiptKey?: string;
  /** 各阶段累计用时/上下行 token（kimi 会话不计 token，见 RaceStageStats）。 */
  stats?: RaceStats;
  /** Repair loop counter and its bound (prevents infinite audit↔repair). */
  repairRound: number;
  maxRepairRounds: number;
  /** 逐轮修复台账（见 {@link RaceRepairRound}）：第 n 项的 round === n。
   *  只增不减；`repairRound` 仍是「已消耗几轮」的计数真源，本表是每轮的
   *  明细（触发报告 / 表态 / 消息锚点 / 重审结论），供回看逐轮切换。
   *  旧持久化数据缺省 = 无台账（回看退化为只看最终审计）。 */
  repairHistory?: RaceRepairRound[];
  /** 引擎回合被应用重启打断；由用户点「继续赛马」重跑当前阶段。
   *  judging 的纯等待态（等选策略/等批注定稿）不算打断，原样恢复。 */
  interrupted?: boolean;
  /** **已收到过整份最终方案的那个 builder 会话 id**（building 阶段的恢复判据）。
   *
   *  中断恢复据此选提示词：id 与当前 builder 会话一致 → 发「从中断点继续」
   *  （模型带着原会话上下文接着干）；不一致或为空 → 发整份【最终方案】。
   *
   *  存会话 id 而非布尔：**「已发出过」只对收到过方案的那个会话成立** ——
   *  会话被删后 `ensureRole` 会重 spawn 一个**空白**会话，此时发「继续」等于
   *  让模型接着干一件它没见过的活（手里没有方案）。用 id 比对即天然覆盖该
   *  情形，且不必再维护一个可能与之失配的布尔位。
   *
   *  作用域**仅限 building 阶段**：`setStage` 在切离 building 时清掉它，
   *  使「回炉重跑后再进 building」不会误判成「已开跑过」。
   *
   *  没有这个标记时只能无条件重发整份方案 —— 已在盘上做了一半的改动会被
   *  从头再做一遍（用户 2026-09-29 报障的实态）。 */
  buildingStartedFor?: string;
  /** 全模式：building 首轮方案已获引擎受理确认的 builder 会话 id（防 start→dispatch 之间崩溃误走 continueBuildPrompt）。 */
  buildingAcceptedFor?: string;
  /** 主进程私有：工作区外目标基线快照（严禁外发到远端投影）。 */
  externalTargetBaseline?: RaceExternalTargetBaseline;
  /** 已收到过当前【最终方案】正文的 builder 会话 id 列表（跨 building / repairing 持久保留）。
   *  用于区分「沿用原执行者（上下文已有方案，修复只发审计意见）」与「修复期切换的新执行者/空白会话
   *  （必须附带最终方案、已有改动摘要与接手说明，避免无方案盲修）」。仅在最终方案变更或回炉重赛时清空。 */
  builderPlanSessions?: string[];
  /** 本场赛马历任 builder 会话 id 列表（按上场先后追加、去重，含修复/审计期换配置退役的前任）。
   *  用于复审时跨任汇总 `changesDigest` 以及把历任执行者改动挂接到宿主变更面板，
   *  避免换执行者后复审只看到新会话而丢失前任在 building 阶段的主体改动。 */
  builderSessions?: string[];
  /** 执行者中途/失败/中止换人时捕获的轻量结构化交接笔记（下任消费或离场即清）。 */
  builderHandoff?: RaceRoleHandoffNote;
  /** 干净回滚重做标记（P1-2）：换执行者或 `reopen` 成功回退前任改动后置 true，
   *  直到新一任执行者完成本回合/离场或发生新的脏交接时清除；供提示词渲染干净重做指令。 */
  cleanRedo?: boolean;
  /** 当前阶段用户已投递/生效的补充约束（按角色分桶、有界），换人重跑时自动延续。 */
  stageNotes?: Partial<Record<RaceSteerableRole, RaceStageNote[]>>;
  /** 阶段执行失败/异常终止时记录的错误摘要；重试/恢复时清除。 */
  error?: string;
  /** Set when the race was started mid-conversation (forked context source). */
  parentSessionId?: string;
  /** 被剔除的选手（标记式，不删数据）：退出后续回合与裁判输入；
   *  会话/产物保留可查。仅三人及以上在场且裁判选策略前可剔，剩余 ≥2。 */
  eliminated?: RacerRole[];
  /** 各审计槽位冻结的人设绑定（独立于 `roles[slot]`，调模型不会冲掉提示词/角色名）。 */
  auditRoleBindings?: Partial<Record<AuditorRole, RaceAuditRoleBinding>>;
  /** 当前审计轮次已完成但尚未收口汇总的各槽位结果（绑定 digestHash，供重启续跑精确跳过已完成槽位）。 */
  pendingSubAudits?: Partial<Record<AuditorRole, RacePendingSubAudit>>;
  /** 本场赛马内被永久移除的故障审计槽位（仅允许无有效裁决的故障/停滞/中止槽位移除，且至少保留 1 路）。 */
  eliminatedAuditors?: AuditorRole[];
  /** 持久化单槽位故障账本（供 `raceCommandAllowed` 纯判定 `eliminateAuditor` 与滞留横幅）。 */
  auditSlotFaults?: Partial<Record<AuditorRole, RaceAuditSlotFault>>;
  /** 发起对话的压缩摘录（可选）：注入双选手规划回合作为背景资料。 */
  contextSeed?: string;
  /** conversation 的冻结历史快照；只存主进程引用，消息正文由专用存储承载。 */
  contextSnapshotId?: string;
  /** 发令需求入口路由（轻元数据，不含正文）。 */
  inputRoute?: RaceInputRoute;
  /** prompt 是否由系统按空框依据自动派生（为 true 时编排器硬禁读 g.prompt 作用户需求）。 */
  promptDerived?: boolean;
  /** 分阶段 sidecar bundle 引用（raceId 命名空间，绝不内联 24k/50k 大文本）。 */
  stagedBundleRef?: string;
  /** 通道 B 第三人称参考数据块短哈希。 */
  stagedContextHash?: string;
  /** 通道 B 收录的轮次数。 */
  stagedTurnCount?: number;
  /** 是否存在非空用户手写补充说明（正文存 sidecar bundle）。 */
  hasLaunchSupplement?: boolean;
  /** 用户手写补充说明短哈希。 */
  launchSupplementHash?: string;
  /** 冻结附件清单（相对路径，运行期经 RaceStagedContextStore 解析）。 */
  attachmentManifest?: RaceAttachmentManifestItem[];
  /** 各角色会话最近一次已确认受理的需求规格哈希与附件投递账本。 */
  roleDeliveredSpecs?: Partial<Record<RaceRole, RaceRoleDeliveryRecord>>;
  /** AI 初审模式（发令时选定，整场不变）；省略 = off（纯人工）。 */
  preJudgeMode?: RacePreJudgeMode;
  /** AI 初审推荐结果；undefined = 尚未产出或已被忽略/降级。
   *  auto 模式下产出后会立即自动采纳（写入 adopt），此字段仍保留供回看。 */
  preJudgeRecommendation?: RacePreJudgeRecommendation;
  /** AI 初审已收场（推荐产出或降级失败后置位；重跑初审时复位）。
   *  与 preJudgeMode 组合判断「评审中窗口」：mode 开启 && 未收场 && 无推荐 && 未采纳 = 初审仍在跑，
   *  此时不属于「等你决策」——侧栏问号 / 总控台待办 / 角标都应继续按进行中表达。 */
  preJudgeSettled?: boolean;
  /** designate 模式下用户预置的采纳策略；选手完赛后自动采纳，跳过 AI 初审和人工选择。 */
  designateStrategy?: RaceAdoptStrategy;
  /** designate 模式下的评语（指导裁判出方案）。 */
  designateComment?: string;
  /** designate 预设因目标选手被剔除而自动回退为人工裁决（off）的事实标记。 */
  designateFallbackReason?: 'eliminated';
  /** 运行时（不落盘）：主进程 `RaceManager.awaitingBgDrain` 正在等后台任务 drain 收尾的角色会话 id。 */
  bgDrainSessions?: string[];
  /** 运行时（不落盘）：当前阶段在飞角色回合的起点时间戳（ms epoch），由 `RaceStatsTracker` 唯一维护，
   *  覆盖整轮 `runTurn`（含引擎启动、`turn.ended(backgroundPending=true)` 后台挂起等 drain、
   *  接续子回合与防抖收口窗），关窗落账 `roleDurations` 时原子清除。 */
  roleAt?: Partial<Record<RaceRole, number>>;
  /** 主进程纯状态机 `raceReducer` 每次持久化业务迁移递增的单调版本号。 */
  revision?: number;
  /** 进程内瞬态：当前阶段已切入但尚未向引擎发出 prompt 的角色（如二审前置 changesDigest 窗口），
   *  用于避免复用上轮空闲会话时在派发前被误判为「已停止」或被并发 resume 双发。落盘时剔除。 */
  preparingRoles?: RaceRole[];
  /** 进程内瞬态（不落盘）：正在异步执行 `revertBuilderSessions` 回退前任执行者改动，
   *  阻断并发非 `forceTakeover` 的 `resume` 与重入（P0-4）。 */
  revertingBuilder?: boolean;
  /** 进程内瞬态（不落盘）：各可引导角色已受理但尚未被引擎读取（或未读取已退回）的补充指令。 */
  pendingSteers?: Partial<Record<RaceSteerableRole, RacePendingSteer[]>>;
  createdAt: number;
  updatedAt: number;
}

/** Sidebar/summary view of a race (no heavy fields). */
export interface RaceGroupMeta {
  id: string;
  prompt: string;
  stage: RaceStage;
  finalPlanVersion: number;
  createdAt: number;
  updatedAt: number;
}

export function toRaceGroupMeta(g: RaceGroup): RaceGroupMeta {
  return {
    id: g.id,
    prompt: g.prompt,
    stage: g.stage,
    finalPlanVersion: g.finalPlanVersion,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
  };
}

// --------------------------------------------------------------- requests

/** Create a new race from scratch (external IPC/RPC request — no client-supplied `id`). */
export interface RaceCreateRequest {
  /** 赛马工作流模式（缺省 `'full'`）。 */
  mode?: RaceWorkflowMode;
  /** `plan_only` critique 审辩原稿或 `build_audit` 冻结实施输入方案。 */
  sourcePlan?: string;
  /** 由 `plan_only` 只读定稿页转入 `build_audit` 的血缘信息。 */
  continuation?: RaceContinuationRef;
  /** 转 `build_audit` 幂等防重请求键（主进程 `requestId → raceId` 台账去重）。 */
  continuationRequestId?: string;
  /** `audit_repair` 空框且无勾选上下文时，用户显式确认「无需求，仅查通用缺陷」。 */
  auditGenericDefectOnly?: boolean;
  /** conversation 的快照引用，由 RaceManager 写入；消息正文在专用存储。 */
  contextSnapshotId?: string;
  /** 发令需求入口路由（外部/预处理共用可选标）。 */
  inputRoute?: RaceInputRoute;
  /** prompt 是否为系统派生展示标题。 */
  promptDerived?: boolean;
  /** 方案审辩原稿所属宿主消息 id（服务端权威剥离自引）。 */
  critiqueSourceMessageId?: string;
  /** 独立于 withContext 的继承附件轮次 id 列表。 */
  inheritedAttachmentTurnIds?: string[];
  /** 可选：限制继承历史图片张数（按最新出现去重保留最新 N 张，0 表示不带历史图；文档不受限）。 */
  inheritedImageLimit?: number;
  /** 克隆复跑完整 sidecar bundle 引用（主框手写补充仍经 `prompt` 运输）。 */
  cloneFromBundleRef?: string;
  prompt: string;
  /** 任务附件（绝对路径，图片/文档）：注入双选手规划回合或冻结至 manifest。 */
  attachments?: string[];
  cwd: string;
  roles: RaceRoleConfigs;
  /** When set, the race inherits this session's context as the racers' seed. */
  parentSessionId?: string;
  /** 发起对话的压缩摘录（可选，随 parentSessionId 一起传）。 */
  contextSeed?: string;
  /** 双端编辑器的选择配方；conversation 由主进程用完整消息库重建快照。 */
  contextRecipe?: RaceContextRecipe;
  /** Default 5; audit↔repair loop bound. */
  maxRepairRounds?: number;
  /** AI 初审模式；省略 = off（纯人工 4 选 1）。 */
  preJudgeMode?: RacePreJudgeMode;
  /** designate 模式下预置的采纳策略（如 'adoptA'/'preferB'）+ 可选评语。
   *  仅 preJudgeMode === 'designate' 时有效。 */
  designateStrategy?: RaceAdoptStrategy;
  /** designate 模式下的评语（指导裁判出方案）。 */
  designateComment?: string;
  /** 发令时冻结的各审计槽位角色绑定（缺省时由主进程按内置综合审计初始化）。 */
  auditRoleBindings?: Partial<Record<AuditorRole, RaceAuditRoleBinding>>;
}

/**
 * 主进程内部预处理建场请求（唯一预分配 `id` 来源，经 `race.allocateRaceId()` 分配）。
 * 仅供 `RaceControlAppService.create` → `RaceManager.create` → `RaceOrchestrator.create`
 * 与 `validateRaceCreatePreconditions` 之间流转，阻断外部 IPC/RPC 伪造任意 `raceId`。
 */
export interface PreparedRaceCreateRequest extends RaceCreateRequest {
  /** 主进程唯一预分配赛马 ID（与 sidecar `raceId` 与 `stagedBundleRef` 同源）。 */
  id?: string;
  stagedBundleRef?: string;
  stagedContextHash?: string;
  stagedTurnCount?: number;
  hasLaunchSupplement?: boolean;
  launchSupplementHash?: string;
  attachmentManifest?: RaceAttachmentManifestItem[];
  preparedHostChanges?: boolean;
}

// ----------------------------------------------------------------- events
// main → renderer race-level orchestration signals. Per-role token streams
// are NOT here — the renderer subscribes to each role session's normal
// engine events (chatStore) and renders them in the lanes.

export type RaceEvent =
  /** Stage machine advanced. `stageAt` = 当前阶段 AI 运行窗起点（无 AI 在跑 = undefined）。 */
  | { type: 'race.stage'; stage: RaceStage; stageAt?: number }
  /** 阶段计时窗起停（AI 开始/结束跑）：`stageAt` = 运行窗起点，undefined = 停表
   *  （等用户决策/批注/审核、阶段间隙、故障待处理）。
   *  **必须与 race.stage 分开**：阶段事件会触发阶段飘字与错误横幅清除，
   *  计时起停是高频的次要状态，不该有那些副作用。 */
  | { type: 'race.timer'; stageAt?: number }
  /** A role's engine session was created/assigned (lane can now subscribe). */
  | { type: 'race.role'; role: RaceRole; sessionId: string }
  | { type: 'race.eliminated'; role: RacerRole }
  /** 规划/反驳回合结束，冻结产物更新（裁判阶段预览用）。 */
  | { type: 'race.artifacts'; artifacts: RaceArtifacts }
  /** Judge produced/updated the fused final plan. */
  | { type: 'race.finalPlan'; version: number; text: string }
  /** Auditor returned a verdict. */
  | {
      type: 'race.audit';
      passed: boolean;
      issues: string[];
      issuesTruncated?: boolean;
      body?: string;
      subAudits?: RaceSubAuditResult[];
      repairRound: number;
    }
  /** 单个审计槽位本轮产出结果（多路审计屏障期间即时刷新）。 */
  | { type: 'race.auditSubRecorded'; role: AuditorRole; passed: boolean; repairRound: number }
  /** 单个审计槽位故障（不污染整场 race.error 横幅）。 */
  | { type: 'race.auditSlotFault'; role: AuditorRole; fault: RaceAuditSlotFault }
  /** 故障审计槽位被永久移除。 */
  | { type: 'race.auditorEliminated'; role: AuditorRole }
  /** 审计前编组变更（setAuditorRoster）。 */
  | { type: 'race.auditorRoster'; roles: AuditorRole[] }
  /** 修复回环台账更新（整表替换 —— 每轮修复起止/表态/重审都会改表，
   *  逐字段增量事件会让渲染层重复实现一遍合并规则，得不偿失）。 */
  | { type: 'race.repair'; repairHistory: RaceRepairRound[] }
  /** 阶段用时/token 统计更新（阶段收尾或角色回合记账时推送；伴随 `roleAt` 原子同步角色在飞表针）。 */
  | { type: 'race.stats'; stats: RaceStats; roleAt?: Partial<Record<RaceRole, number>> }
  /** 角色级计时窗起停（单角色开始/结束本阶段运行窗，不含阶段飘字副作用）。 */
  | { type: 'race.roleTimer'; roleAt?: Partial<Record<RaceRole, number>> }
  /** 角色回合前置准备状态变更（如二审 changesDigest 窗口，尚未发 prompt）。 */
  | { type: 'race.preparing'; preparingRoles?: RaceRole[] }
  /** 角色回合后台挂起等待 drain 状态变化（awaiting=true 时客户端应维持「运行中」）。 */
  | { type: 'race.bgDrain'; sessionId: string; awaiting: boolean }
  /** 可引导角色（builder/auditor）待送达/退回补充指令清单变化。 */
  | { type: 'race.steerPending'; role: RaceSteerableRole; items: RacePendingSteer[] }
  /** Recoverable orchestration error (a role failed, etc.). */
  | { type: 'race.error'; message: string; role?: RaceRole }
  /** Whole race finished (audit passed, repair budget exhausted, or user
   *  override). `overridden` = 审计未通过但用户人工放行交付。 */
  | { type: 'race.done'; delivered: boolean; overridden?: boolean }
  // ---- AI 初审（pre-judge）事件 ----
  /** AI 初审开始评审（UI 进入"AI 评审中"等待态）。 */
  | { type: 'race.preJudgeReviewing' }
  /** AI 初审推荐结果已产出（UI 显示 banner + 一键采纳）。 */
  | { type: 'race.preJudgeRecommendation'; recommendation: RacePreJudgeRecommendation }
  /** 全自动模式：AI 已自动采纳建议，即将进入方案生成（UI 显示只读过场）。 */
  | { type: 'race.preJudgeAutoAdopted'; strategy: RaceAdoptStrategy }
  /** AI 初审不可用（失败/超时/解析失败），降级为纯人工 4 选 1。 */
  | { type: 'race.preJudgeUnavailable'; reason: string }
  /** 全自动模式：裁判出方案后自动定稿，跳过批注环节直接进 builder。 */
  | { type: 'race.autoFinalized'; version: number }
  /** 角色会话状态/后台任务/活动摘要变化触发的节流视图同步（无字段级结构负载）。 */
  | { type: 'race.sync' };

export interface RaceEventEnvelope {
  raceId: string;
  event: RaceEvent;
  ts: number;
  /** 单调有序快照元信息（与 `viewModel.head` 同源；兼容旧测试可缺省）。 */
  producerEpoch?: number;
  seq?: number;
  revision?: number;
  /** 主进程权威只读视图模型（客户端直接按 `(producerEpoch, seq)` 单调覆盖消费）。 */
  viewModel?: import('./raceViewModel').RaceViewModel;
}
