/**
 * raceViewModel — 赛马跨端只读权威投影（RaceViewModel）与界面动作表（单一真源）。
 *
 * 设计目标：
 *  1. 主进程按当前 `RaceGroup` + `SessionQueryPort` + 时钟与防抖序列构建 `RaceViewModel`，
 *     桌面渲染层（raceStore）与手机 PWA（remoteStore）仅做单调快照消费与视图呈现；
 *  2. `status` 与 `backgroundPending` 严格正交（契约 569/339）：后台挂起时 `memberStatus`
 *     恒为 `'running'` 并保持 `backgroundPending: true`；`failed`（初审降级）保持 `'stopped'`；
 *  3. `resolveRaceSurfaceActions` 纯表收敛 `topbar / banner / laneHeader / stageBody / pill`
 *     跨端显隐与让位语义，同时完整保留平台既有刻意差异（契约 94/271/516/74）。
 *
 * 依赖纪律（R2 / D1）：只依赖 `@shared/*` 类型与纯函数，绝不引入 electron / react /
 * zustand / DOM / 主进程模块。
 */

import type { RaceHandoverReceipt } from './raceContext';
import { raceAvailableCommands, raceCommandAllowed, type RaceCommand } from './raceMachine';
import { isRaceRoleLiveBusy, raceMemberStatus, type RaceMemberStatus } from './raceMemberStatus';
import {
  AUDITOR_ROLES,
  RACE_ROLES,
  RACE_RUNTIME_ROLES,
  RACER_ROLES,
  activeAuditorRoles,
  allTuneableRoles,
  isAuditorRole,
  isTerminalStage,
  isWorkStage,
  preJudgeFailed,
  raceAwaitingDecision,
  raceCircuitNodeIndex,
  raceCwdGroupId,
  raceFlowSpec,
  raceHasPendingRevision,
  raceOutcome,
  raceResumeDirectly,
  raceTerminalNeedsAttention,
  resolveRaceCircuitProgress,
  resolveRaceWorkflowMode,
  stageAccumulatedMs,
  strategyTargetRacerOnly,
  tuneRolePhase,
  tuneableRolesForStage,
  type AuditorRole,
  type RaceAdoptStrategy,
  type RaceArtifacts,
  type RaceAuditRoleBinding,
  type RaceAuditSlotFault,
  type RaceBuilderChangeSummary,
  type RaceContinuationRef,
  type RaceGroup,
  type RaceOutcome,
  type RacePendingSteer,
  type RacePreJudgeMode,
  type RaceRepairRound,
  type RaceRole,
  type RaceStage,
  type RaceStats,
  type RaceWorkflowMode,
  type RacerRole,
  type TuneRolePhase,
} from './race';
import type { RaceSubAuditResult, RaceSubAuditSummary } from './raceAuditRoles';
import { raceNoticeSignature } from './raceNotice';
import {
  racePitRolesForStage,
  raceStageRank,
  resolveTerminalRoleState,
  type RaceTerminalRoleState,
} from './raceRoleState';
import {
  preJudgeModeAutoFinalizes,
  preJudgeModeHasRole,
  preJudgeModeSpec,
  raceCommandConfirmMode,
} from './raceSpec';
import { racesForSession } from './raceSelect';
import { countSeedEntries } from './raceSeed';

export type { RaceTerminalRoleState };
import { repairReviewRound } from './raceTranscript';
import { deriveRacePill, type RacePillActionKind, type RacePillKind } from './raceView';
import type { EngineId, SessionStatus } from './types';

export type RaceSurfacePlatform = 'desktop' | 'mobile';

/** 单调有序快照信封头（主进程生成；客户端严格按 `(producerEpoch, seq)` 单调应用）。 */
export interface RaceViewEnvelopeHead {
  /** 主进程生产代际；主进程重启或重建投影器时递增，客户端发现新代际即重锚。 */
  producerEpoch: number;
  /** 本场赛马内的严格递增序列号（1, 2, 3...）。 */
  seq: number;
  /** 来自 `raceReducer` 持久状态的单调版本号。 */
  revision: number;
}

/** 阶段级权威时钟状态。 */
export interface RaceViewStageClock {
  /** 当前是否有活跃 AI 在跑（未打断且无错误且处于工作环节）。 */
  running: boolean;
  /** 当前忙区间的墙钟起点（ms epoch）；停表时缺省。 */
  startedAt?: number;
  /** 主进程采样时刻本阶段已累计的总耗时（ms = 历史已落账 + 当前在飞）。 */
  elapsedMs: number;
  /** 跨端单调时钟身份键（`raceId:stage`）；切环节即换键重锚。 */
  clockId: string;
}

/** 投影角色配置（不含主进程私有/路径明细；可按需要宽化 `TEngine`）。 */
export interface RaceViewRoleConfig<TEngine extends string = EngineId> {
  engine: TEngine;
  modelId?: string;
  effort?: string;
  agentPreset?: string;
  /** builder 会话一旦建立即锁定 dsh preset。 */
  presetLocked?: boolean;
}

/** 角色实时只读视图（兼容 `RemoteRaceRoleView` 全部字段 + 权威动作/状态位）。 */
export interface RaceRoleViewModel {
  role: RaceRole;
  /** 权威成员 4 态：`'running' | 'finished' | 'stopped' | 'waiting'`。
   *  `backgroundPending` 下仍为 `'running'`；`failed`（初审降级）保持 `'stopped'`。 */
  memberStatus: RaceMemberStatus;
  /** 底层会话原始状态（如 `'error' | 'idle' | 'running' | 'closed'`）；无会话时缺省。 */
  status?: SessionStatus;
  /** 正交后台挂起标记（契约 569/339）：UI 据此维持星轨与停表保护。 */
  backgroundPending?: boolean;
  /** 角色已切入阶段但尚未向引擎发出 prompt（pre-flight 准备态）。 */
  preparing?: boolean;
  /** 最新活动一行摘要（在飞工具自带 `…`，已排除 turn_end 与宿主继承消息）。 */
  activity?: string;
  /** 当前实际阶段产物已落盘或整场已入终态（done）。 */
  finished: boolean;
  /** `stage === 'done'` 下的三态细分：正常交付/已产生产物 vs 建过会话停摆 vs 未上场跳过。 */
  terminalRoleState?: RaceTerminalRoleState;
  /** 当前实际阶段是否属于工作角色。 */
  active: boolean;
  /** 以失败降级收场（目前仅 AI 初审失败），UI 显示停止而非冲线/等待。 */
  failed?: boolean;
  /** 该选手是否已被剔除。 */
  eliminated?: boolean;
  /** 该选手是否为当前 `designate` 模式下赛前指定的采纳目标选手。 */
  isDesignatedTarget?: boolean;
  /** 该角色是否已创建底层会话。 */
  hasSession: boolean;
  /** preset 是否因会话已创建而锁定。 */
  presetLocked: boolean;
  /** claude 别名展平后的模型展示名（无自定义映射时回落 modelId）。 */
  displayModelLabel?: string;
  /** 历史回合累计 token。 */
  inputTokens?: number;
  outputTokens?: number;
  /** 主进程算价累计费用（仅终态或真定格打断后计算；未匹配费率时缺省）。 */
  costUsd?: number;
  /** 费用为下限（存在未匹配费率回合）。 */
  costPartial?: boolean;
  /** 上下文交接回执。 */
  contextHandover?: RaceHandoverReceipt;
  /** 角色当前在飞回合起点（主进程 `roleAt[role]`）。 */
  turnStartedAt?: number;
  /** 角色当前在飞回合已流逝时长（ms）。 */
  turnElapsedMs?: number;
  /** 跨端单调时钟身份键。 */
  turnClockId?: string;
  /** 角色在当前工作阶段累计 AI 用时（ms = 已落账 + 当前在飞）。 */
  stageRoleDurationMs?: number;
  /** 进程内瞬态（不落盘）：待引擎读取、本轮后追加或未读取已退回的补充指令。 */
  pendingSteers?: RacePendingSteer[];
  /** 当前角色引擎/会话是否支持原生回合内 steer（用于双端介入坞默认模式与按钮文案映射）。 */
  steerNative?: boolean;
  /** 仅 `builder` 在执行/修复/审计/未交付终态附带的前任文件改动摘要（用于换执行者交接 vs 回退控件）。 */
  builderChangeSummary?: RaceBuilderChangeSummary;
  /** 当轮审计槽位已产出结果摘要或故障信息（多路审计屏障期间逐槽位更新）。 */
  auditSubResult?: {
    passed: boolean;
    issueCount: number;
    issuesTruncated?: boolean;
    hasBody: boolean;
    fault?: RaceAuditSlotFault;
  };
  /** 权威角色级动作许可（客户端不再自写判断）。 */
  canStop: boolean;
  canRetry: boolean;
  canTune: boolean;
  canEliminate: boolean;
  /** 多路审计槽位重试与故障永久移除许可（方案 A：严禁删除有效 FAIL）。 */
  canRetryAuditor?: boolean;
  canEliminateAuditor?: boolean;
}

/** 顶部横幅语义投影（错误 / 中断可恢复 / 反悔等）。 */
export interface RaceBannerViewModel {
  kind: 'none' | 'error' | 'halted' | 'restarted';
  /** 即使当前优先展示错误横幅，底层仍存在可接管展示的中断/可调停横幅。 */
  haltedAvailable: boolean;
  message?: string;
  canResumeDirectly: boolean;
  canRevokeAdopt: boolean;
  tuneableRoles: RaceRole[];
}

/** Pill 状态条权威语义（含跨端一致事实与 `roleError` 标记）。 */
export interface RacePillViewModel {
  kind: RacePillKind;
  action: RacePillActionKind;
  shortAction?: RacePillActionKind;
  roleError: boolean;
}

/** 仅桌面本机 IPC 下发的完整 markdown/批注正文；远程中继一律省略。 */
export interface RaceViewBodies {
  artifacts?: RaceArtifacts;
  finalPlan?: string;
  annotations?: string[];
  auditBody?: string;
  /** 桌面本机按槽位直读的当轮/终轮子审计正文与明细。 */
  auditSubAudits?: RaceSubAuditResult[];
  /** 桌面本机按需直读的 `pendingSubAudits` 各槽位正文。 */
  pendingSubAuditBodies?: Partial<Record<AuditorRole, string>>;
  preJudgeDetail?: string;
  contextSeed?: string;
  /** 审辩原稿或 `build_audit` 冻结输入方案（仅桌面本机按需直读，远程经 `race.artifact` 拉取）。 */
  sourcePlan?: string;
  /** designate 模式下赛前评语正文（仅桌面本机克隆配置用，远程投影不随列表外发）。 */
  designateComment?: string;
}

/** 赛马主只读视图模型（桌面与手机共用唯一结构源）。 */
export interface RaceViewModel<TEngine extends string = EngineId> {
  head: RaceViewEnvelopeHead;
  id: string;
  /** 赛马工作流模式（4 档互斥，缺省回落 `'full'`）。 */
  mode?: RaceWorkflowMode;
  prompt: string;
  /** 是否存在审辩原稿 / 冻结输入方案（正文桌面在 `bodies.sourcePlan`，远程经 `race.artifact` 拉取）。 */
  hasSourcePlan?: boolean;
  /** 审辩原稿 / 输入方案字符数（纯数字元信息）。 */
  sourcePlanChars?: number;
  /** 从 `plan_only` 定稿页转入 `build_audit` 的血缘信息。 */
  continuation?: RaceContinuationRef;
  /** `audit_repair` 复跑期间工作区持续外部变更时的注记标记。 */
  auditWorkspaceMoved?: boolean;
  /** 仅桌面本机投影附带工作目录；远程投影省略。 */
  cwd?: string;
  /** 无路径同工作区分组键（由 `raceCwdGroupId(cwd)` 派生，跨端同源用于发令/冲突检测）。 */
  cwdGroupId?: string;
  /** 仅桌面侧栏过滤所需工作区名；远程投影省略。 */
  workspace?: string;
  parentSessionId?: string;
  stage: RaceStage;
  /** 电路进度已到达最远节点下标（`resolveRaceCircuitProgress.reachedIdx`）。 */
  circuitRank: number;
  /** 电路进度当前活跃节点下标（`resolveRaceCircuitProgress.activeIdx`）。 */
  circuitActiveRank?: number;
  fillRank: number;
  stageClock: RaceViewStageClock;
  /** 兼容既有字段：与 `stageClock` 同源。 */
  stageAt?: number;
  stageElapsedMs?: number;
  stageClockId?: string;
  interrupted?: boolean;
  /** 是否正在异步回退前任执行者改动（期间封禁调参/停角色/放行/续跑，防并发写盘冲突）。 */
  revertingBuilder?: boolean;
  error?: string;
  outcomeKind?: RaceOutcome;
  decisionReason?: import('./race').RaceDecisionReason;
  unaudited?: boolean;
  delivered?: boolean;
  /** 是否处于真实无人阻塞运行态（用于双端首页/侧栏/总控台运行指示）。 */
  running: boolean;
  /** 终局需人工处理（修复预算耗尽未交付）。 */
  needsAttention: boolean;
  /** 被打断且可一键续跑。 */
  canResumeDirectly: boolean;
  /** judging 且等待人工选采纳策略（不含 AI 初审运行态；auto 模式若仍在评审按需让位）。 */
  awaitingDecision: boolean;
  /** judging 且已有最终方案等待定稿。 */
  awaitingFinalize: boolean;
  /** AI 初审是否正在运行中。 */
  preJudgeReviewing: boolean;
  preJudgeMode?: RacePreJudgeMode;
  designateStrategy?: RaceAdoptStrategy;
  designateFallbackReason?: 'eliminated';
  preJudgeRecommendation?: {
    strategy: RaceAdoptStrategy;
    summary: string;
    hasDetail: boolean;
  };
  adoptStrategy?: RaceAdoptStrategy;
  adoptComment?: string;
  lastAnnotation?: string;
  annotationsCount: number;
  artifacts: Partial<Record<'planA' | 'planB' | 'planC' | 'rebuttalA' | 'rebuttalB' | 'rebuttalC', boolean>>;
  hasContextSeed?: boolean;
  contextSeedCount?: number;
  inputRoute?: import('./race').RaceInputRoute;
  promptDerived?: boolean;
  hasStagedContext?: boolean;
  stagedTurnCount?: number;
  hasLaunchSupplement?: boolean;
  hasStagedBundle?: boolean;
  finalPlanVersion: number;
  hasFinalPlan: boolean;
  audit?: {
    passed: boolean;
    issues: string[];
    issuesTruncated?: boolean;
    hasBody: boolean;
    subAudits?: RaceSubAuditSummary[];
  };
  auditOverridden?: boolean;
  /** 冻结的各审计槽位角色绑定（独立于 roles，供 UI 展示角色名）。 */
  auditRoleBindings?: Partial<Record<AuditorRole, RaceAuditRoleBinding>>;
  /** 已永久移除的故障审计槽位列表。 */
  eliminatedAuditors?: AuditorRole[];
  /** 当前审计轮次持久化故障账本。 */
  auditSlotFaults?: Partial<Record<AuditorRole, RaceAuditSlotFault>>;
  /** 当前审计轮次已完成有效裁决的槽位数 / 在场未移除活跃槽位数。 */
  auditSettledCount?: number;
  auditActiveCount?: number;
  repairRound: number;
  maxRepairRounds: number;
  repairHistory?: RaceRepairRound[];
  /** 可点击回看的最近一轮已结束修复轮次号（`@shared/raceTranscript#repairReviewRound`）。 */
  repairReviewRound?: number;
  roles: Partial<Record<RaceRole, RaceViewRoleConfig<TEngine>>>;
  sessions: Partial<Record<RaceRole, string>>;
  eliminated: RaceRole[];
  /** 当前赛马实际配置的角色有序列表（不含未启用的 racerC，含 preJudge 若启用）。 */
  availableRoles: RaceRole[];
  /** 当前实际阶段在赛场态势条上场的所有角色。 */
  pitRoles: RaceRole[];
  roleViews: Partial<Record<RaceRole, RaceRoleViewModel>>;
  availableCommands: RaceCommand['type'][];
  banner: RaceBannerViewModel;
  pill: RacePillViewModel;
  noticeSignature: string;
  stats?: RaceStats;
  modelLabels?: Record<string, string>;
  /** 桌面本机按需直读的正文负载（远程投影禁止下发）。 */
  bodies?: RaceViewBodies;
  createdAt: number;
  updatedAt: number;
  activeAt?: number;
}

export interface ResolveRaceSurfaceOptions {
  platform: RaceSurfacePlatform;
  /** 是否已在当前视图手动关闭顶栏错误横幅（让中断可恢复横幅接管）。 */
  errorDismissed?: boolean;
}

export interface RaceTopbarSurfaceActions {
  canStopRace: boolean;
  canTuneOverall: boolean;
  showResume: boolean;
  canRestartPlanning: boolean;
}

export type RaceBannerErrorKind = 'generic' | 'builder_rejected_all';

export interface RaceBannerSurfaceActions {
  /** 是否展示错误横幅（`!!vm.error && !errorDismissed`）。 */
  showError: boolean;
  /** 横幅错误语义分流：普通故障红框 vs 执行者拒绝全部审计意见的暖色人工裁决卡。 */
  errorKind?: RaceBannerErrorKind;
  /** 人工放行是否已提升到顶部介入卡（为 true 时下方审计卡应隐藏重复按钮，关闭横幅后自动回显）。 */
  showOverride: boolean;
  /** 是否展示打断恢复横幅（让位于错误横幅直至用户手动关闭错误横幅）。 */
  showHalted: boolean;
  showRevokeAdopt: boolean;
  showResume: boolean;
  showTuneStage: boolean;
  openTuneViaModal: boolean;
  tuneableRoles: RaceRole[];
}

export interface RaceLaneHeaderSurfaceActions {
  showStop: boolean;
  showRetry: boolean;
  showTune: boolean;
  showEliminate: boolean;
  showSteer: boolean;
}

export type RaceOverrideBlockedReason = 'builder_running' | 'builder_preparing';

export interface RaceStageBodySurfaceActions {
  primaryStage: RaceStage;
  /** 契约 271 平台不对称：手机 `auditing` 阶段由 AuditCard 让位，桌面嵌入审计泳道。 */
  auditCardMode: 'hidden' | 'embedded-lane' | 'verdict';
  canAdopt: boolean;
  canRevise: boolean;
  canFinalize: boolean;
  canRevokeAdopt: boolean;
  canRestartPlanning: boolean;
  canRerunJudge: boolean;
  canOverrideAudit: boolean;
  /** 修复回环中执行者正在活跃修复或准备启动时暂锁人工放行，须先停止修复后再交付。 */
  overrideBlockedReason?: RaceOverrideBlockedReason;
  canReopen: boolean;
  canSetPreJudgeMode: boolean;
  canAcceptPreJudge: boolean;
  canDismissPreJudge: boolean;
  /** 破坏性操作确认模式（由 RACE_COMMAND_SPECS 统一收敛：双端均为 3s 武装确认）。 */
  restartPlanningConfirmMode: 'direct' | 'two-step-3s';
  abortConfirmMode: 'direct' | 'two-step-3s';
  overrideConfirmMode: 'direct' | 'two-step-3s';
  eliminateConfirmMode: 'direct' | 'two-step-3s';
  eliminateAuditorConfirmMode: 'direct' | 'two-step-3s';
  canSetAuditorRoster: boolean;
}

export interface RacePillSurfaceActions {
  visible: boolean;
  kind: RacePillKind;
  primaryAction: RacePillActionKind;
  shortAction?: RacePillActionKind;
  /** 契约 94 平台刻意差异：手机错误态下独立「继续」按钮仍可点；桌面单槽让位给「去处理」。 */
  showIndependentResume: boolean;
}

export interface RaceSurfaceActions {
  topbar: RaceTopbarSurfaceActions;
  banner: RaceBannerSurfaceActions;
  laneHeader: Partial<Record<RaceRole, RaceLaneHeaderSurfaceActions>>;
  stageBody: RaceStageBodySurfaceActions;
  pill: RacePillSurfaceActions;
}

const ROLE_ORDER: readonly RaceRole[] = [...RACE_RUNTIME_ROLES];

const BUILDER_REJECTED_ALL_ERROR_RE = /执行者拒绝全部审计意见|Builder rejected all audit issues/i;

/** 判断当前错误是否仍为 `builder-rejected-all` 人工裁决态（严格绑定当前 error 文案，防止换执行者后网络报错误套）。 */
export function isBuilderRejectedAllState(
  vm: Pick<RaceViewModel<string>, 'stage' | 'error' | 'audit' | 'delivered'>,
): boolean {
  return (
    vm.stage === 'repairing' &&
    !vm.delivered &&
    Boolean(vm.audit && !vm.audit.passed) &&
    Boolean(vm.error && BUILDER_REJECTED_ALL_ERROR_RE.test(vm.error))
  );
}

/** 纯表决策：根据权威 `RaceViewModel` 与平台/本地暂态计算各区域动作与让位关系。 */
export function resolveRaceSurfaceActions<TEngine extends string>(
  vm: RaceViewModel<TEngine>,
  options: ResolveRaceSurfaceOptions,
): RaceSurfaceActions {
  const { platform, errorDismissed = false } = options;
  const cmds = new Set(vm.availableCommands);
  const done = isTerminalStage(vm.stage);
  const showError = Boolean(vm.error && !errorDismissed);
  const isBuilderRejectedAll = showError && isBuilderRejectedAllState(vm);
  const showOverrideInBanner = isBuilderRejectedAll && cmds.has('overrideAudit');
  const showHalted = (vm.banner.kind === 'halted' || vm.banner.haltedAvailable) && !showError;

  const laneHeader: Partial<Record<RaceRole, RaceLaneHeaderSurfaceActions>> = {};
  for (const role of ROLE_ORDER) {
    const rv = vm.roleViews[role];
    if (!rv) continue;
    const isSteerableRole =
      (role === 'builder' && (vm.stage === 'building' || vm.stage === 'repairing')) ||
      (isAuditorRole(role) && vm.stage === 'auditing' && !rv.eliminated);
    const isRacer = (RACER_ROLES as readonly string[]).includes(role);
    const isAud = isAuditorRole(role);
    const showRetry = isRacer
      ? rv.canRetry && (rv.memberStatus === 'stopped' || rv.status === 'error')
      : isAud
        ? Boolean(
            rv.canRetryAuditor &&
              !rv.eliminated &&
              !liveRetryHidden(rv) &&
              (rv.memberStatus === 'stopped' || rv.status === 'error' || Boolean(vm.auditSlotFaults?.[role])),
          )
        : platform === 'mobile' && !done && rv.memberStatus === 'stopped';
    laneHeader[role] = {
      showStop: rv.canStop,
      showRetry,
      showTune: rv.canTune,
      showEliminate: isAud ? Boolean(rv.canEliminateAuditor) : rv.canEliminate,
      showSteer:
        isSteerableRole &&
        !vm.interrupted &&
        rv.hasSession &&
        (rv.memberStatus === 'running' || Boolean(rv.backgroundPending)),
    };
  }

  let auditCardMode: RaceStageBodySurfaceActions['auditCardMode'] = 'hidden';
  if (vm.stage === 'auditing') {
    auditCardMode = platform === 'mobile' ? 'hidden' : 'embedded-lane';
  } else if (vm.stage === 'repairing' || vm.audit || vm.auditOverridden) {
    auditCardMode = 'verdict';
  }

  // 契约 94：桌面端角色会话 error 仍仅以编排错误/中断/决策口径决定 pill（不因单个在飞回合子误停覆盖主色）；
  // 移动端因无桌面全泳道错误态可见性，`roleError` 升为 error 档，且额外保留独立可点的 `继续` 按钮。
  const pillFacts =
    platform === 'mobile'
      ? vm.pill
      : deriveRacePill({
          stage: vm.stage,
          error: vm.error,
          interrupted: vm.interrupted,
          awaitingDecision: vm.awaitingDecision,
          awaitingFinalize: vm.awaitingFinalize,
          terminalNeedsAttention: vm.needsAttention,
          hasFinalPlan: vm.hasFinalPlan,
          delivered: vm.delivered,
        });

  const pillVisible = vm.stage !== 'config' && (!done || vm.needsAttention);
  const builderRv = vm.roleViews.builder;
  const overrideBlockedReason: RaceOverrideBlockedReason | undefined =
    cmds.has('overrideAudit') && vm.stage === 'repairing'
      ? builderRv?.preparing
        ? 'builder_preparing'
        : builderRv?.memberStatus === 'running'
          ? 'builder_running'
          : undefined
      : undefined;

  return {
    topbar: {
      canStopRace: cmds.has('cancel'),
      canTuneOverall: !done && !vm.revertingBuilder,
      showResume: vm.canResumeDirectly,
      canRestartPlanning: cmds.has('restartPlanning'),
    },
    banner: {
      showError,
      ...(showError ? { errorKind: isBuilderRejectedAll ? 'builder_rejected_all' : 'generic' } : {}),
      showOverride: showOverrideInBanner,
      showHalted,
      showRevokeAdopt: vm.banner.canRevokeAdopt,
      showResume: vm.banner.canResumeDirectly,
      showTuneStage: vm.banner.tuneableRoles.length > 0 && Boolean(vm.interrupted || vm.error),
      openTuneViaModal: platform === 'desktop',
      tuneableRoles: vm.banner.tuneableRoles,
    },
    laneHeader,
    stageBody: {
      primaryStage: vm.stage,
      auditCardMode,
      canAdopt: cmds.has('adopt'),
      canRevise: cmds.has('revise'),
      canFinalize: cmds.has('finalize'),
      canRevokeAdopt: cmds.has('revokeAdopt'),
      canRestartPlanning: cmds.has('restartPlanning'),
      canRerunJudge: cmds.has('rerunJudge'),
      canOverrideAudit: cmds.has('overrideAudit'),
      ...(overrideBlockedReason ? { overrideBlockedReason } : {}),
      canReopen: cmds.has('reopen'),
      canSetPreJudgeMode: cmds.has('setPreJudgeMode'),
      canAcceptPreJudge: cmds.has('acceptPreJudge'),
      canDismissPreJudge: cmds.has('dismissPreJudge'),
      restartPlanningConfirmMode: raceCommandConfirmMode('restartPlanning', platform),
      abortConfirmMode: raceCommandConfirmMode('cancel', platform),
      overrideConfirmMode: raceCommandConfirmMode('overrideAudit', platform),
      eliminateConfirmMode: raceCommandConfirmMode('eliminateRacer', platform),
      eliminateAuditorConfirmMode: raceCommandConfirmMode('eliminateAuditor', platform),
      canSetAuditorRoster: cmds.has('setAuditorRoster'),
    },
    pill: {
      visible: pillVisible,
      kind: pillFacts.kind,
      primaryAction: pillFacts.action,
      shortAction: pillFacts.shortAction,
      showIndependentResume: platform === 'mobile' && vm.canResumeDirectly,
    },
  };
}

/** 属于某宿主/角色会话的全部 `RaceViewModel`（按 `updatedAt` 降序）。 */
export function raceViewModelsForSession<T extends Pick<RaceViewModel<string>, 'parentSessionId' | 'sessions' | 'updatedAt'>>(
  vms: readonly T[],
  sessionId: string,
): T[] {
  return racesForSession(vms, sessionId);
}

/** 终局赛马是否存在可展示的完赛交付内容（方案或审计结论；非 aborted 终局）。双端 RaceStatusPill 与 activeRaceViewModelForSession 共用。 */
export function raceHasDoneDeliverable(
  vm: Pick<RaceViewModel<string>, 'hasFinalPlan'> &
    Partial<Pick<RaceViewModel<string>, 'outcomeKind' | 'audit'>>,
): boolean {
  if (vm.outcomeKind === 'aborted') return false;
  return vm.hasFinalPlan || Boolean(vm.audit && (vm.audit.hasBody || vm.audit.issues.length > 0));
}

/** 某宿主/角色会话当前应浮现在输入框上方的唯一活跃赛马（跳过 config / 普通 done，保留 needsAttention 与完赛交付）。 */
export function activeRaceViewModelForSession<
  T extends Pick<
    RaceViewModel<string>,
    'id' | 'parentSessionId' | 'sessions' | 'updatedAt' | 'stage' | 'needsAttention' | 'hasFinalPlan'
  > &
    Partial<Pick<RaceViewModel<string>, 'outcomeKind' | 'audit'>>,
>(
  vms: readonly T[],
  sessionId: string,
  opts?: { includeDeliveredWithPlan?: boolean; includeRoleSession?: boolean },
): T | undefined {
  const mine = racesForSession(vms, sessionId);
  const unfinished = mine.find((r) => r.stage !== 'config' && r.stage !== 'done');
  if (unfinished) return unfinished;
  if (opts?.includeRoleSession) {
    const asRole = mine.find((r) => Object.values(r.sessions).includes(sessionId));
    if (asRole) return asRole;
  }
  const needsAttention = mine.find((r) => r.stage === 'done' && r.needsAttention);
  if (needsAttention) return needsAttention;
  if (opts?.includeDeliveredWithPlan) {
    return mine.find((r) => r.stage === 'done' && raceHasDoneDeliverable(r));
  }
  return undefined;
}

/** 在赛马视图的 `sessions` 映射中反查某会话担任的角色（未担任则 undefined）。 */
export function findSessionRaceRole(
  vm: Pick<RaceViewModel<string>, 'sessions'> | undefined,
  sessionId: string,
): RaceRole | undefined {
  if (!vm) return undefined;
  for (const [role, sid] of Object.entries(vm.sessions)) {
    if (sid === sessionId) return role as RaceRole;
  }
  return undefined;
}

/** 从采纳策略反查被采纳选手角色（`adoptA`/`preferA` → `'racerA'`；`'source'` 显式映射为 `null`）。 */
export function resolveRaceAdoptRacer(
  vm: Pick<RaceViewModel<string>, 'adoptStrategy'> | undefined,
): RacerRole | null {
  return strategyTargetRacerOnly(vm?.adoptStrategy);
}

/** 手机/桌面首页排序优先级（待决策 3 > 异常/待处理/打断 2 > 运行中 1）。 */
export function raceViewModelPriorityScore(
  vm: Pick<RaceViewModel<string>, 'awaitingDecision' | 'awaitingFinalize' | 'error' | 'needsAttention' | 'interrupted'>,
): number {
  if (vm.awaitingDecision || vm.awaitingFinalize) return 3;
  if (vm.error || vm.needsAttention || vm.interrupted) return 2;
  return 1;
}

/** 首页赛马列表同口径排序比较器。 */
export function compareRaceViewModelPriority(
  a: Pick<RaceViewModel<string>, 'awaitingDecision' | 'awaitingFinalize' | 'error' | 'needsAttention' | 'interrupted' | 'updatedAt'>,
  b: Pick<RaceViewModel<string>, 'awaitingDecision' | 'awaitingFinalize' | 'error' | 'needsAttention' | 'interrupted' | 'updatedAt'>,
): number {
  const diff = raceViewModelPriorityScore(b) - raceViewModelPriorityScore(a);
  if (diff !== 0) return diff;
  return b.updatedAt - a.updatedAt;
}

/** 按宿主的赛马通知签名过滤可见性（与 `@shared/raceNotice` 同源）。 */
export function isRaceViewModelDismissed(
  vm: Pick<RaceViewModel<string>, 'noticeSignature'>,
  dismissedSignature: string | undefined,
): boolean {
  return Boolean(dismissedSignature && dismissedSignature === vm.noticeSignature);
}

/** 宿主名下的赛马徽标（侧栏 / 手机首页卡）是否因当前活跃 rail 已被同端隐藏而应一并收起。 */
export function isHostRaceBadgeDismissed<
  T extends Pick<
    RaceViewModel<string>,
    'id' | 'parentSessionId' | 'sessions' | 'updatedAt' | 'stage' | 'needsAttention' | 'hasFinalPlan' | 'noticeSignature'
  >,
>(
  races: readonly T[] | Readonly<Record<string, T>> | undefined,
  sessionId: string,
  dismissedSignature: string | undefined,
  latestRaceId?: string | null,
): boolean {
  if (!dismissedSignature || !races) return false;
  const list: readonly T[] = Array.isArray(races)
    ? (races as readonly T[])
    : Object.values(races as Readonly<Record<string, T>>);
  const railTarget = activeRaceViewModelForSession(list, sessionId, { includeDeliveredWithPlan: true });
  const target =
    railTarget ?? (latestRaceId ? list.find((r) => r.id === latestRaceId && r.parentSessionId === sessionId) : undefined);
  return target ? isRaceViewModelDismissed(target, dismissedSignature) : false;
}

/** 宿主会话是否已被归档（`@shared/race#raceHostArchived` 的视图模型同构版本）。 */
export function isRaceViewModelHostArchived(
  vm: Pick<RaceViewModel<string>, 'parentSessionId'>,
  archivedSessionIds: ReadonlySet<string>,
): boolean {
  return vm.parentSessionId != null && archivedSessionIds.has(vm.parentSessionId);
}

/** 赛马是否处于「进行中且未被打断」状态（宿主归档拦截、侧栏进行中指示、ChatView 同口径）。 */
export function isRaceViewModelActive(vm: Pick<RaceViewModel<string>, 'stage' | 'interrupted'>): boolean {
  return vm.stage !== 'done' && vm.stage !== 'config' && !vm.interrupted;
}

/** 历史环节回看与现场通用：取该角色在 `viewStage` 视角下的展示成员状态。 */
export function roleStatusForStageView(
  vm: Pick<RaceViewModel<string>, 'stage' | 'fillRank' | 'roleViews' | 'sessions'>,
  role: RaceRole,
  viewStage: RaceStage,
): RaceMemberStatus | 'done' {
  if (viewStage === 'done' || vm.stage === 'done') return 'done';
  if (viewStage === vm.stage) {
    return vm.roleViews[role]?.memberStatus ?? (vm.sessions[role] ? 'stopped' : 'waiting');
  }
  const passed = vm.fillRank > raceStageRank(viewStage);
  if (passed && vm.sessions[role]) return 'finished';
  return vm.roleViews[role]?.memberStatus ?? (vm.sessions[role] ? 'stopped' : 'waiting');
}

/** 顶栏错误横幅的本地关闭签名：错误文案或赛马进展更新时自动失效。 */
export function raceErrorDismissSignature(vm: Pick<RaceViewModel<string>, 'error' | 'updatedAt'> | undefined): string | undefined {
  return vm?.error ? `${vm.error}|${vm.updatedAt}` : undefined;
}

/** 计算某个工作阶段累计 AI 用时（结合权威 `stageClock` 与已结算 `stats`）。 */
export function resolveRaceStageElapsedMs(
  vm: Pick<RaceViewModel<string>, 'stage' | 'stats' | 'stageClock'>,
  stage: RaceStage,
  now: number,
): number {
  const settled = isWorkStage(stage) ? stageAccumulatedMs(vm.stats, stage) : 0;
  if (stage !== vm.stage) return settled;
  if (vm.stageClock.running) {
    if (vm.stageClock.startedAt != null) {
      return settled + Math.max(0, now - vm.stageClock.startedAt);
    }
    return vm.stageClock.elapsedMs;
  }
  return Math.max(vm.stageClock.elapsedMs, settled);
}

/** 角色调校弹窗/抽屉的可调角色列表（环节快捷 vs 顶栏全角色总控，可选预聚焦单角色）。 */
export function resolveTuneDialogRoles(
  vm: Pick<
    RaceViewModel<string>,
    'stage' | 'eliminated' | 'eliminatedAuditors' | 'roles' | 'banner' | 'preJudgeMode' | 'revertingBuilder'
  > & {
    mode?: RaceWorkflowMode;
    canReopen?: boolean;
  },
  overall: boolean,
  focusRole?: RaceRole,
): RaceRole[] {
  if (vm.revertingBuilder) return [];
  if (vm.stage === 'done' && vm.canReopen && !overall && (!focusRole || focusRole === 'builder')) {
    return vm.roles.builder ? ['builder'] : [];
  }
  const preJudgeOff = vm.preJudgeMode === 'off' || vm.preJudgeMode === 'designate';
  const candidates = overall
    ? allTuneableRoles(vm.stage, vm.eliminated, vm.roles, vm.eliminatedAuditors, vm.mode)
    : vm.banner.tuneableRoles;
  const allowed = candidates.filter((r) => {
    if (r === 'preJudge') {
      return !preJudgeOff && Boolean(vm.roles.preJudge ?? vm.roles.judge);
    }
    return Boolean(vm.roles[r]);
  });
  return focusRole && allowed.includes(focusRole) ? [focusRole] : allowed;
}

/** 总控调校面板中单角色的阶段归属标签。 */
export function resolveTuneDialogRolePhase(
  vm: Pick<RaceViewModel<string>, 'stage'>,
  role: RaceRole,
): TuneRolePhase {
  return tuneRolePhase(role, vm.stage);
}

/** 态势条指定回看/现场环节下的角色集合（现场直读 `vm.pitRoles`，回看按 `viewStage` 计算）。 */
export function pitRolesForStageView(
  vm: Pick<RaceViewModel<string>, 'stage' | 'pitRoles' | 'roles' | 'eliminated' | 'preJudgeMode'> & {
    mode?: RaceWorkflowMode;
    sessions?: RaceViewModel<string>['sessions'];
    eliminatedAuditors?: AuditorRole[];
  },
  viewStage: RaceStage,
): RaceRole[] {
  if (viewStage === vm.stage) return [...vm.pitRoles];
  const roles = racePitRolesForStage(
    {
      mode: vm.mode,
      roles: vm.roles as RaceGroup['roles'],
      eliminated: vm.eliminated.filter((r): r is RacerRole => (RACER_ROLES as readonly string[]).includes(r)),
      eliminatedAuditors: vm.eliminatedAuditors,
      preJudgeMode: vm.preJudgeMode,
      sessions: vm.sessions,
    },
    viewStage,
  );
  return vm.preJudgeMode === 'designate' ? roles.filter((r) => r !== 'preJudge') : roles;
}

/** 根据底层角色会话 id 在赛马视图清单中查找所属赛马与角色只读视图。 */
export function findRaceRoleViewBySession<T extends Pick<RaceViewModel<string>, 'sessions' | 'roleViews' | 'interrupted'>>(
  vms: readonly T[],
  sessionId: string,
): { vm: T; role: RaceRole; roleView: RaceRoleViewModel | undefined } | undefined {
  for (const vm of vms) {
    for (const role of ROLE_ORDER) {
      if (vm.sessions[role] === sessionId) {
        return { vm, role, roleView: vm.roleViews[role] };
      }
    }
  }
  return undefined;
}

/** 计算单角色泳道累计用时（不重复叠加已包含于 `stageRoleDurationMs` 的在飞增量）。 */
export function resolveRoleLaneElapsedMs(
  rv: Pick<RaceRoleViewModel, 'turnStartedAt' | 'turnElapsedMs' | 'stageRoleDurationMs'> | undefined,
  now: number,
): number | undefined {
  if (!rv) return undefined;
  if (rv.turnStartedAt !== undefined) {
    const settled = Math.max(0, (rv.stageRoleDurationMs ?? 0) - (rv.turnElapsedMs ?? 0));
    return settled + Math.max(0, now - rv.turnStartedAt);
  }
  return rv.stageRoleDurationMs;
}

function liveRetryHidden(rv: RaceRoleViewModel): boolean {
  return rv.memberStatus === 'running' || Boolean(rv.backgroundPending) || Boolean(rv.preparing);
}

/** 计算多路审计是否存在「其余健康槽位已收口、仅剩故障槽位卡住屏障」需人工介入态势。 */
export function auditBarrierNeedsAttention(
  g: Pick<RaceGroup, 'stage' | 'roles' | 'eliminatedAuditors' | 'pendingSubAudits' | 'auditSlotFaults'>,
): boolean {
  if (g.stage !== 'auditing') return false;
  const active = activeAuditorRoles(g);
  if (active.length === 0) return false;
  let hasFault = false;
  for (const role of active) {
    const settled = Boolean(g.pendingSubAudits?.[role]);
    const faulted = !settled && Boolean(g.auditSlotFaults?.[role]);
    if (faulted) {
      hasFault = true;
      continue;
    }
    if (!settled) return false;
  }
  return hasFault;
}

/** 根据 `RaceGroup` 与静态字段计算 `RaceViewModel` 共享不变骨架（供主进程与纯函数单测复用）。 */
export function computeRaceViewStaticMeta(g: RaceGroup): {
  mode: RaceWorkflowMode;
  cwdGroupId?: string;
  circuitRank: number;
  circuitActiveRank: number;
  fillRank: number;
  outcomeKind: RaceOutcome | undefined;
  decisionReason?: import('./race').RaceDecisionReason;
  unaudited?: boolean;
  needsAttention: boolean;
  canResumeDirectly: boolean;
  awaitingDecision: boolean;
  awaitingFinalize: boolean;
  preJudgeReviewing: boolean;
  designateStrategy?: RaceAdoptStrategy;
  designateFallbackReason?: 'eliminated';
  hasFinalPlan: boolean;
  hasSourcePlan?: boolean;
  sourcePlanChars?: number;
  repairReviewRound: number | undefined;
  noticeSignature: string;
  availableCommands: RaceCommand['type'][];
  banner: RaceBannerViewModel;
  pitRoles: RaceRole[];
  availableRoles: RaceRole[];
  artifacts: RaceViewModel['artifacts'];
  hasContextSeed?: boolean;
  contextSeedCount?: number;
  inputRoute?: import('./race').RaceInputRoute;
  promptDerived?: boolean;
  hasStagedContext?: boolean;
  stagedTurnCount?: number;
  hasLaunchSupplement?: boolean;
  hasStagedBundle?: boolean;
  auditRoleBindings?: Partial<Record<AuditorRole, RaceAuditRoleBinding>>;
  eliminatedAuditors?: AuditorRole[];
  auditSlotFaults?: Partial<Record<AuditorRole, RaceAuditSlotFault>>;
  auditSettledCount?: number;
  auditActiveCount?: number;
} {
  const mode = resolveRaceWorkflowMode(g.mode);
  const spec = raceFlowSpec(mode);
  const progress = resolveRaceCircuitProgress(mode, g.stage, g.repairRound);
  const art = g.artifacts ?? {};
  const availableCommands = raceAvailableCommands(g);
  const canRevokeAdopt =
    g.stage === 'judging' &&
    Boolean(g.adopt) &&
    !g.finalPlan &&
    !preJudgeModeAutoFinalizes(g.preJudgeMode) &&
    availableCommands.includes('revokeAdopt');
  const canResumeDirectly = raceResumeDirectly(g);
  const tuneableRoles = (
    isTerminalStage(g.stage) ? [] : tuneableRolesForStage(g.stage, g.eliminated, g.roles, g.eliminatedAuditors, mode)
  ).filter((role) => raceCommandAllowed(g, { type: 'updateRole', role }).ok);
  const haltedAvailable = Boolean(g.interrupted && !isTerminalStage(g.stage));
  let bannerKind: RaceBannerViewModel['kind'] = 'none';
  if (g.error) {
    bannerKind = 'error';
  } else if (haltedAvailable) {
    bannerKind = 'halted';
  } else if (canRevokeAdopt) {
    bannerKind = 'restarted';
  }

  const availableRoles: RaceRole[] = [];
  for (const role of RACE_ROLES) {
    if (g.roles[role]) availableRoles.push(role);
  }
  for (const role of AUDITOR_ROLES) {
    if (role !== 'auditor' && g.roles[role] && !availableRoles.includes(role)) {
      availableRoles.push(role);
    }
  }
  if (spec.participatesInPlanning && (g.roles.preJudge || g.sessions.preJudge || preJudgeModeHasRole(g.preJudgeMode))) {
    if (!availableRoles.includes('preJudge')) availableRoles.push('preJudge');
  }

  const activeAuditors = spec.participatesInAuditing ? activeAuditorRoles(g) : [];
  const settledAuditors = activeAuditors.filter((r) => Boolean(g.pendingSubAudits?.[r])).length;
  const auditAttention = spec.participatesInAuditing && auditBarrierNeedsAttention(g);

  const rawPitRoles = racePitRolesForStage(g, g.stage);
  const pitRoles = g.preJudgeMode === 'designate' ? rawPitRoles.filter((r) => r !== 'preJudge') : rawPitRoles;
  const rawDesignatedTarget = g.preJudgeMode === 'designate' ? strategyTargetRacerOnly(g.designateStrategy) : null;
  const designateClearedByElimination = Boolean(
    rawDesignatedTarget && g.eliminated?.includes(rawDesignatedTarget),
  );
  const designateStrategy =
    g.preJudgeMode === 'designate' && g.designateStrategy && !designateClearedByElimination
      ? g.designateStrategy
      : undefined;

  const designateFallbackReason =
    g.designateFallbackReason ?? (designateClearedByElimination ? 'eliminated' : undefined);
  const trimmedContextSeed = g.contextSeed?.trim();
  const hasContextSeed = Boolean(trimmedContextSeed);
  const contextSeedCount = trimmedContextSeed ? countSeedEntries(trimmedContextSeed) : undefined;
  const trimmedSourcePlan = g.planSubject?.trim();
  const hasSourcePlan = Boolean(trimmedSourcePlan);
  const sourcePlanChars = trimmedSourcePlan ? trimmedSourcePlan.length : undefined;
  const cwdGroupId = raceCwdGroupId(g.cwd);

  return {
    mode,
    ...(cwdGroupId ? { cwdGroupId } : {}),
    circuitRank: progress.reachedIdx,
    circuitActiveRank: progress.activeIdx,
    fillRank: raceStageRank(g.stage),
    outcomeKind: raceOutcome(g),
    ...(g.decisionReason ? { decisionReason: g.decisionReason } : {}),
    ...(g.unaudited ? { unaudited: true } : {}),
    needsAttention: raceTerminalNeedsAttention(g) || auditAttention,
    canResumeDirectly,
    awaitingDecision: raceAwaitingDecision(g),
    awaitingFinalize: g.stage === 'judging' && Boolean(g.finalPlan) && !g.delivered && !raceHasPendingRevision(g),
    preJudgeReviewing:
      g.stage === 'judging' &&
      preJudgeModeSpec(g.preJudgeMode).showsInPreJudgeReviewing &&
      !g.preJudgeSettled &&
      !g.preJudgeRecommendation &&
      !g.adopt,
    ...(designateStrategy ? { designateStrategy } : {}),
    ...(designateFallbackReason ? { designateFallbackReason } : {}),
    hasFinalPlan: Boolean(g.finalPlan),
    ...(hasSourcePlan ? { hasSourcePlan: true, sourcePlanChars } : {}),
    repairReviewRound: repairReviewRound(g),
    noticeSignature: raceNoticeSignature(g),
    availableCommands,
    banner: {
      kind: bannerKind,
      haltedAvailable,
      message: g.error,
      canResumeDirectly,
      canRevokeAdopt,
      tuneableRoles,
    },
    pitRoles,
    availableRoles,
    artifacts: {
      planA: Boolean(art.planA),
      planB: Boolean(art.planB),
      planC: Boolean(art.planC),
      rebuttalA: Boolean(art.rebuttalA),
      rebuttalB: Boolean(art.rebuttalB),
      rebuttalC: Boolean(art.rebuttalC),
    },
    ...(hasContextSeed ? { hasContextSeed: true } : {}),
    ...(contextSeedCount !== undefined ? { contextSeedCount } : {}),
    ...(g.inputRoute ? { inputRoute: g.inputRoute } : {}),
    ...(g.promptDerived ? { promptDerived: true } : {}),
    ...(g.stagedBundleRef && g.stagedContextHash ? { hasStagedContext: true } : {}),
    ...(g.stagedTurnCount !== undefined ? { stagedTurnCount: g.stagedTurnCount } : {}),
    ...(g.hasLaunchSupplement ? { hasLaunchSupplement: true } : {}),
    ...(g.stagedBundleRef ? { hasStagedBundle: true } : {}),
    ...(g.auditRoleBindings && Object.keys(g.auditRoleBindings).length > 0
      ? { auditRoleBindings: g.auditRoleBindings }
      : {}),
    ...(g.eliminatedAuditors?.length ? { eliminatedAuditors: [...g.eliminatedAuditors] } : {}),
    ...(g.auditSlotFaults && Object.keys(g.auditSlotFaults).length > 0 ? { auditSlotFaults: g.auditSlotFaults } : {}),
    ...(activeAuditors.length > 0 ? { auditActiveCount: activeAuditors.length, auditSettledCount: settledAuditors } : {}),
  };
}

/** 根据成员静态参数和底层会话状态推导主只读 `RaceRoleViewModel` 字段（主进程唯一消费入口）。 */
export function buildRaceRoleViewModelFields(params: {
  group: RaceGroup;
  role: RaceRole;
  sessionId: string | undefined;
  status: SessionStatus | undefined;
  backgroundPending: boolean;
  preparing?: boolean;
  settling?: boolean;
  activity: string | undefined;
  finished: boolean;
  active: boolean;
  displayModelLabel?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  costPartial?: boolean;
  contextHandover?: RaceHandoverReceipt;
  turnStartedAt?: number;
  turnElapsedMs?: number;
  turnClockId?: string;
  stageRoleDurationMs?: number;
  pendingSteers?: RacePendingSteer[];
  steerNative?: boolean;
  builderChangeSummary?: RaceBuilderChangeSummary;
}): RaceRoleViewModel {
  const { group: g, role, sessionId, status, backgroundPending } = params;
  const isAud = isAuditorRole(role);
  const slotFault = isAud ? g.auditSlotFaults?.[role] : undefined;
  const pendingSub = isAud ? g.pendingSubAudits?.[role] : undefined;
  const failed = (role === 'preJudge' && preJudgeFailed(g)) || (isAud && Boolean(slotFault) && !pendingSub);
  const isRacer = (RACER_ROLES as readonly string[]).includes(role);
  const eliminated =
    (isRacer && Boolean(g.eliminated?.includes(role as RacerRole))) ||
    (isAud && Boolean(g.eliminatedAuditors?.includes(role)));
  const isDesignatedTarget =
    isRacer &&
    !eliminated &&
    g.preJudgeMode === 'designate' &&
    strategyTargetRacerOnly(g.designateStrategy) === role;
  const hasSession = Boolean(sessionId);
  const settlingBusy = Boolean(params.settling) && !g.interrupted && status !== 'error' && status !== 'closed';
  const liveBusy = hasSession && (isRaceRoleLiveBusy(status, backgroundPending, g.interrupted) || settlingBusy);
  const memberStatus = raceMemberStatus({
    finished: params.finished,
    failed,
    active: params.active,
    hasSession,
    status,
    backgroundPending,
    preparing: params.preparing,
    settling: params.settling,
    interrupted: g.interrupted,
  });

  const canStop =
    !isTerminalStage(g.stage) &&
    !eliminated &&
    params.active &&
    hasSession &&
    liveBusy &&
    raceCommandAllowed(g, { type: 'stopRole', role }).ok;

  const canRetry =
    isRacer &&
    !eliminated &&
    !params.finished &&
    !liveBusy &&
    raceCommandAllowed(g, { type: 'retryRacer', role: role as RacerRole }).ok;

  const canRetryAuditor =
    isAud &&
    !eliminated &&
    !liveBusy &&
    raceCommandAllowed(g, { type: 'retryAuditor', role }).ok;

  const canEliminateAuditor =
    isAud &&
    !eliminated &&
    raceCommandAllowed(g, { type: 'eliminateAuditor', role }).ok;

  const canTune =
    !isTerminalStage(g.stage) &&
    !eliminated &&
    !g.interrupted &&
    tuneableRolesForStage(g.stage, g.eliminated, g.roles, g.eliminatedAuditors, g.mode).includes(role) &&
    raceCommandAllowed(g, { type: 'updateRole', role }).ok;

  const canEliminate =
    isRacer &&
    !eliminated &&
    raceCommandAllowed(g, { type: 'eliminateRacer', role: role as RacerRole }).ok;

  const terminalRoleState = resolveTerminalRoleState(g, role, hasSession);
  const auditSubResult = isAud
    ? pendingSub
      ? {
          passed: pendingSub.passed,
          issueCount: pendingSub.issues.length,
          ...(pendingSub.issuesTruncated ? { issuesTruncated: true } : {}),
          hasBody: Boolean(pendingSub.body?.trim()),
        }
      : slotFault
        ? {
            passed: false,
            issueCount: 0,
            hasBody: false,
            fault: slotFault,
          }
        : undefined
    : undefined;

  return {
    role,
    memberStatus,
    ...(status !== undefined ? { status } : {}),
    ...(backgroundPending ? { backgroundPending: true } : {}),
    ...(params.preparing ? { preparing: true } : {}),
    ...(params.activity !== undefined ? { activity: params.activity } : {}),
    finished: params.finished,
    ...(terminalRoleState !== undefined ? { terminalRoleState } : {}),
    active: params.active,
    ...(failed ? { failed: true } : {}),
    ...(eliminated ? { eliminated: true } : {}),
    ...(isDesignatedTarget ? { isDesignatedTarget: true } : {}),
    hasSession,
    presetLocked: role === 'builder' && Boolean(g.sessions.builder),
    ...(params.displayModelLabel !== undefined ? { displayModelLabel: params.displayModelLabel } : {}),
    ...(params.inputTokens !== undefined ? { inputTokens: params.inputTokens } : {}),
    ...(params.outputTokens !== undefined ? { outputTokens: params.outputTokens } : {}),
    ...(params.costUsd !== undefined ? { costUsd: params.costUsd } : {}),
    ...(params.costPartial ? { costPartial: true } : {}),
    ...(params.contextHandover !== undefined ? { contextHandover: params.contextHandover } : {}),
    ...(params.turnStartedAt !== undefined ? { turnStartedAt: params.turnStartedAt } : {}),
    ...(params.turnElapsedMs !== undefined ? { turnElapsedMs: params.turnElapsedMs } : {}),
    ...(params.turnClockId !== undefined ? { turnClockId: params.turnClockId } : {}),
    ...(params.stageRoleDurationMs !== undefined ? { stageRoleDurationMs: params.stageRoleDurationMs } : {}),
    ...(params.pendingSteers?.length ? { pendingSteers: params.pendingSteers } : {}),
    ...(params.steerNative !== undefined ? { steerNative: params.steerNative } : {}),
    ...(params.builderChangeSummary !== undefined ? { builderChangeSummary: params.builderChangeSummary } : {}),
    ...(auditSubResult ? { auditSubResult } : {}),
    canStop,
    canRetry,
    canTune,
    canEliminate,
    ...(isAud ? { canRetryAuditor, canEliminateAuditor } : {}),
  };
}

export type RaceSteerBadgeSummary = Partial<Record<'building' | 'repairing' | 'auditing', { count: number; returned: boolean }>>;

/** 汇总可引导环节（执行 / 修复 / 审计）的待送达与退回指令角标，供双端电路节点共用（R8）。 */
export function summarizeRaceSteerBadges(
  vm: Pick<RaceViewModel<string>, 'roleViews'> & { mode?: RaceWorkflowMode },
): RaceSteerBadgeSummary {
  const out: RaceSteerBadgeSummary = {};
  const builderSteers = vm.roleViews.builder?.pendingSteers;
  if (builderSteers?.length) {
    const anchor = raceFlowSpec(vm.mode).repairAnchorStage === 'repairing' ? 'repairing' : 'building';
    out[anchor] = {
      count: builderSteers.length,
      returned: builderSteers.some((s) => s.status === 'returned'),
    };
  }
  let auditCount = 0;
  let auditReturned = false;
  for (const role of AUDITOR_ROLES) {
    const steers = vm.roleViews[role]?.pendingSteers;
    if (steers?.length) {
      auditCount += steers.length;
      if (steers.some((s) => s.status === 'returned')) auditReturned = true;
    }
  }
  if (auditCount > 0) {
    out.auditing = {
      count: auditCount,
      returned: auditReturned,
    };
  }
  return out;
}

export type RaceCircuitAwaitingKind = 'decision' | 'finalize' | 'undelivered';

export type RaceCircuitNodeStatus =
  | 'done'
  | 'running'
  | 'awaiting'
  | 'error'
  | 'interrupted'
  | 'looping'
  | 'pending';

export interface RaceCircuitStatusInput {
  stage: RaceStage;
  error?: string;
  interrupted?: boolean;
  awaitingDecision?: boolean;
  awaitingFinalize?: boolean;
  needsAttention?: boolean;
}

export type RaceCircuitStepTarget = { stage: RaceStage; repairRound?: number };

export type RaceCircuitNodeAction =
  | { clickable: false }
  | { clickable: true; kind: 'review'; nextView: RaceCircuitStepTarget }
  | { clickable: true; kind: 'back-to-live'; nextView: null }
  | {
      clickable: true;
      kind: 'focus-awaiting';
      awaitingKind: RaceCircuitAwaitingKind;
      nextView: null;
    };

/** 解析当前赛马在顶部电路进度条上所处的「等待用户确认」关口类型（无人工阻塞时返回 undefined）。 */
export function resolveRaceCircuitAwaitingKind(
  vm: RaceCircuitStatusInput,
): RaceCircuitAwaitingKind | undefined {
  if (vm.stage === 'done') {
    return vm.needsAttention ? 'undelivered' : undefined;
  }
  if (vm.error || vm.interrupted) return undefined;
  if (vm.stage === 'judging') {
    if (vm.awaitingDecision) return 'decision';
    if (vm.awaitingFinalize) return 'finalize';
  }
  return undefined;
}

/** 推导电路进度条单个节点的语义状态（双端统一真源，按模式双值进度 `{ activeIdx, reachedIdx }` 统一推导）。 */
export function resolveRaceCircuitNodeStatus(params: {
  stage: RaceStage;
  nodeStage: RaceStage;
  mode?: RaceWorkflowMode;
  repairRound?: number;
  awaitingKind?: RaceCircuitAwaitingKind;
  hasError?: boolean;
  interrupted?: boolean;
}): RaceCircuitNodeStatus {
  const { stage, nodeStage, mode = 'full', repairRound = 0, awaitingKind, hasError, interrupted } = params;
  // 契约 822：修复预算耗尽未交付的终局末位节点须保持呼吸等待态，可点击定位到续修/放行卡片。
  if (stage === 'done') {
    if (nodeStage === 'done' && awaitingKind === 'undelivered') return 'awaiting';
    return 'done';
  }
  const nodeIdx = raceCircuitNodeIndex(nodeStage, mode);
  if (nodeIdx < 0) return 'pending';
  const { activeIdx, reachedIdx } = resolveRaceCircuitProgress(mode, stage, repairRound);
  if (activeIdx < 0) return 'pending';
  if (nodeIdx === activeIdx) {
    if (hasError) return 'error';
    if (interrupted) return 'interrupted';
    if (awaitingKind !== undefined) return 'awaiting';
    return 'running';
  }
  if (nodeIdx > activeIdx && nodeIdx <= reachedIdx) {
    return 'looping';
  }
  if (nodeIdx < activeIdx) return 'done';
  return 'pending';
}

/** 电路节点「可点性」与「点击目标」单一真源（process.md 规范）。 */
export function resolveRaceCircuitNodeAction(params: {
  stage: RaceStage;
  nodeStage: RaceStage;
  mode?: RaceWorkflowMode;
  repairRound?: number;
  nodeStatus: RaceCircuitNodeStatus;
  awaitingKind?: RaceCircuitAwaitingKind;
  reviewing: boolean;
  isViewingNode: boolean;
  allowTerminalDonePick?: boolean;
}): RaceCircuitNodeAction {
  const {
    stage,
    nodeStage,
    mode = 'full',
    repairRound = 0,
    nodeStatus,
    awaitingKind,
    reviewing,
    isViewingNode,
    allowTerminalDonePick = false,
  } = params;
  if (nodeStatus === 'awaiting' && awaitingKind) {
    return { clickable: true, kind: 'focus-awaiting', awaitingKind, nextView: null };
  }
  const nodeIdx = raceCircuitNodeIndex(nodeStage, mode);
  const { activeIdx, reachedIdx } = resolveRaceCircuitProgress(mode, stage, repairRound);
  const isCurrent = nodeIdx >= 0 && (stage === 'done' ? nodeStage === 'done' : nodeIdx === activeIdx);
  const isReached = nodeIdx >= 0 && (stage === 'done' || nodeIdx <= reachedIdx);
  if (reviewing) {
    if (isCurrent || isViewingNode) return { clickable: true, kind: 'back-to-live', nextView: null };
    if (isReached && nodeStatus !== 'looping') return { clickable: true, kind: 'review', nextView: { stage: nodeStage } };
    return { clickable: false };
  }
  if (allowTerminalDonePick && stage === 'done' && nodeStage === 'done') {
    return { clickable: true, kind: 'review', nextView: { stage: 'done' } };
  }
  if (isReached && !isCurrent && nodeStatus !== 'looping') {
    return { clickable: true, kind: 'review', nextView: { stage: nodeStage } };
  }
  return { clickable: false };
}
