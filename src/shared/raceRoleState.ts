/**
 * raceRoleState — 赛马「角色态势」纯逻辑（双端单一真源）。
 *
 * 背景：这些判据历史上在桌面 `RacePitWall` / `RaceStatusPill` / `RaceView` 与
 * 主进程远程投影 `raceProjection` 各写一份，已经分叉过：
 *  - done 阶段「是否冲线」桌面恒 true，投影要求「该角色有会话」—— 没上场的
 *    角色在手机端 lane 卡显示「等待中」，桌面显示冲线；
 *  - 在飞工具的活动摘要桌面补「…」，投影不补 —— 同一条 `⚙ Read` 两端两种样子；
 *  - 阶段序号两处各持一份 STAGE_ORDER，且都**缺 repairing**，`indexOf` 得到 -1，
 *    回看「执行」而实际已进修复回环时 Builder 被误判成未冲线。
 * 收成单源后，口径只在本文件定义一次（契约 202 禁止半迁移）。
 *
 * 依赖纪律：只依赖 `@shared` 类型与纯工具，不得 import electron / SessionManager /
 * 具体引擎适配器 —— 本文件同时被主进程投影与渲染层打包。
 */

import type { RaceGroup, RaceRole, RaceRoleConfig, RaceRoleConfigs, RaceStage, RacerRole } from './race';
import { RACER_ROLES, preJudgeFailed, raceHasPendingRevision, raceOutcome } from './race';
import type { RaceMemberStatus } from './raceMemberStatus';
import { preJudgeModeHasRole } from './raceSpec';
import { truncateOneLine } from './text';
import type { UnifiedMessage } from './types';

/**
 * 角色工作态判定所需的最小结构子集（`Pick` 自 RaceGroup）。
 * 刻意不接收整个 RaceGroup：调用方（主进程投影 / 渲染层 / 单测）只需给出
 * 参与判定的字段，避免把「赛马全量对象」变成这个纯逻辑模块的隐式依赖。
 */
export type RaceRoleActiveLike = Pick<
  RaceGroup,
  'eliminated' | 'preJudgeMode' | 'preJudgeSettled' | 'preJudgeRecommendation' | 'adopt' | 'finalPlan'
> &
  Partial<Pick<RaceGroup, 'revisionPending' | 'annotations' | 'finalPlanVersion'>>;

/** 冲线判定所需的最小结构子集（done 阶段恒 true，故不需要 sessions；
 *  初审降级例外只读 preJudgeSettled / preJudgeRecommendation）。 */
export type RaceRoleFinishedLike = Pick<
  RaceGroup,
  'artifacts' | 'finalPlan' | 'preJudgeSettled' | 'preJudgeRecommendation' | 'adopt' | 'audit'
> &
  Partial<Pick<RaceGroup, 'revisionPending' | 'annotations' | 'finalPlanVersion'>>;

function judgeRevisionPending(
  g: Partial<Pick<RaceGroup, 'finalPlan' | 'revisionPending' | 'annotations' | 'finalPlanVersion'>>,
): boolean {
  if (!g.finalPlan) return false;
  if (g.annotations !== undefined && g.annotations.length === 0) return false;
  if (g.revisionPending !== undefined) return g.revisionPending;
  if (g.annotations === undefined || g.finalPlanVersion === undefined) return false;
  return raceHasPendingRevision({
    finalPlan: g.finalPlan,
    annotations: g.annotations,
    finalPlanVersion: g.finalPlanVersion,
    revisionPending: g.revisionPending,
  });
}

/** 本环节角色集合所需的最小结构子集。 */
export type RacePitRolesLike = Pick<RaceGroup, 'roles' | 'eliminated' | 'preJudgeMode'>;

/**
 * 阶段线性序号（**必须含 repairing**）。
 *
 * 不要改用 `@shared/race` 的 `RACE_STAGE_ORDER`：那份表刻意只有线性主链
 *（config → planning → rebuttal → judging → building → auditing → done），
 * 修复回环是分支，`indexOf('repairing')` 会得到 -1，把「修复中」判成早于
 * building。本表是**含分支**的全序，供「是否已越过某阶段」的判据使用。
 */
const RACE_STAGE_RANK: Record<RaceStage, number> = {
  config: 0,
  planning: 1,
  rebuttal: 2,
  judging: 3,
  building: 4,
  auditing: 5,
  repairing: 6,
  done: 7,
};

/** 阶段序号（含 repairing；done 最大）。 */
export function raceStageRank(stage: RaceStage): number {
  return RACE_STAGE_RANK[stage];
}

/**
 * 赛程电路 HUD 的**进度秩**（双端唯一口径）：该阶段在六个电路节点
 * （planning → rebuttal → judging → building → auditing → done）中的位置，
 * 用于「节点是否已到达 / 是否已点亮 / 回看是否可点」。
 *
 * - `repairing` = `auditing` 的秩（4）：修复回环意味着审计已经跑过并判了 FAIL，
 *   回环不另占一格；审计节点仍算「已到达」（桌面 `RaceCircuit` 原有口径，
 *   修复期间执行节点才是 current，审计节点用回环色而非 ✓）。
 * - `config` = -1：配置态不属于电路节点，任何节点都还没到达。
 *
 * 不要拿 `raceStageRank` 顶替：那是「是否已越过某阶段」的全序（repairing 在
 * auditing **之后** = 6，服务角色冲线判定），与 HUD 节点位置是两个问题。
 * 也不要再用 `RACE_STAGE_ORDER.indexOf(...)` 端内各写一份 —— 那份表缺
 * repairing，三处私有副本曾因此对 repairing 给出三种不同答案。
 */
const RACE_CIRCUIT_RANK: Record<RaceStage, number> = {
  config: -1,
  planning: 0,
  rebuttal: 1,
  judging: 2,
  building: 3,
  auditing: 4,
  repairing: 4,
  done: 5,
};

/** 赛程电路 HUD 进度秩（repairing 视作 auditing 段；config 为 -1）。 */
export function raceCircuitRank(stage: RaceStage): number {
  return RACE_CIRCUIT_RANK[stage];
}

/** preJudge 是编排器内部临时角色：只有显式开启 AI 初审模式（suggest / auto）时才上态势条；
 *  off 与 designate（预置采纳策略、跳过 AI 初审）均不上态势条。
 *  （`RacePitWall` 与远程投影曾各抄一份，现统一从这里取，禁止再端内重写。） */
export function preJudgeVisible(g: Pick<RaceGroup, 'preJudgeMode'>): boolean {
  return preJudgeModeHasRole(g.preJudgeMode);
}

/**
 * 角色在当前实际阶段是否「应处于工作态」。等待中的角色（如选手完赛、
 * 裁判尚未发车）返回 false，芯片显示等待而不是错误地显示已停止。
 */
export function raceRoleActive(g: RaceRoleActiveLike, role: RaceRole, stage: RaceStage): boolean {
  if (stage === 'planning' || stage === 'rebuttal') {
    return (RACER_ROLES as readonly RaceRole[]).includes(role) && !g.eliminated?.includes(role as RacerRole);
  }
  if (stage === 'judging') {
    if (role === 'preJudge') {
      return preJudgeVisible(g) && !g.preJudgeSettled && !g.preJudgeRecommendation && !g.adopt;
    }
    if (role === 'judge') return !!g.adopt && (!g.finalPlan || judgeRevisionPending(g));
    return false;
  }
  if (stage === 'building') return role === 'builder';
  if (stage === 'auditing') return role === 'auditor';
  // 修复回环期间实际跑回合的只有 builder；auditor 虽同列于态势区（racePitRolesForStage），
  // 但处于等待执行者修完后复审的状态（active=false → 机械态 waiting → 展示态 pending_reaudit「待复审」）。
  // 若置 true，在 finished=false 且复用首轮空闲会话（status='idle'）时会被 raceMemberStatus
  // 误判为 stopped（「已停止」）。角色调参准入由独立的 tuneableRolesForStage / tuneRolePhase 负责。
  if (stage === 'repairing') return role === 'builder';
  return false;
}

/**
 * 该角色在 `stage` 阶段的产物是否已落盘。
 * `actualStage` = 编排器真实阶段；回看已结束阶段时（如回看执行、
 * 实际已进入审计）需要用它判断 Builder 是否已真正冲线。
 *
 * **done 阶段恒 true（桌面口径）**：赛后回看是「收束摘要」，所有角色都已结束
 * —— 个别角色没有会话只说明它没上场，不该显示「等待中」。投影此前要求
 * 「有会话才算冲线」，与桌面相反（契约 250 的同类分叉）。
 *
 * **唯一例外：preJudge 降级收场不算冲线**（恢复旧投影语义）。初审被看门狗
 * 中断/解析失败时 `preJudgeSettled` 与成功收场共用同一个收场标记，单看 done
 * 会让「失败降级」在赛后摘要里挂上冲线旗；失败态必须留在停止态（由
 * `raceMemberStatus` 的 `failed` 位承接）。
 */
export function raceRoleFinished(
  g: RaceRoleFinishedLike,
  role: RaceRole,
  stage: RaceStage,
  actualStage: RaceStage = stage,
): boolean {
  // 必须排在 `stage === 'done'` 之前：done 的恒真不能把初审降级洗成冲线。
  if (role === 'preJudge' && preJudgeFailed(g)) return false;
  if (stage === 'done') return true;
  const art = g.artifacts ?? {};
  switch (role) {
    case 'racerA':
      return stage === 'planning' ? !!art.planA : stage === 'rebuttal' ? !!art.rebuttalA : false;
    case 'racerB':
      return stage === 'planning' ? !!art.planB : stage === 'rebuttal' ? !!art.rebuttalB : false;
    case 'racerC':
      return stage === 'planning' ? !!art.planC : stage === 'rebuttal' ? !!art.rebuttalC : false;
    case 'judge':
      return !!g.finalPlan && (actualStage !== 'judging' || !judgeRevisionPending(g));
    case 'preJudge':
      // 降级收场（失败）不算冲线，芯片走停止态（见 RacePitChip.status）。
      return !preJudgeFailed(g) && (g.preJudgeSettled === true || !!g.preJudgeRecommendation || !!g.adopt);
    case 'builder': {
      // 修复回环里 Builder 重新上场，live repairing 时不能算已冲线；
      // 但回看「执行」环节而实际已到 repairing/done 时，执行段确已完成
      //（`raceStageRank` 含 repairing，故这里能正确越过 building）。
      if (stage === 'repairing' && actualStage === 'repairing') return false;
      return actualStage === 'done' || raceStageRank(actualStage) > raceStageRank('building');
    }
    case 'auditor': {
      // 编排器处于 auditing（首次或修复后重审）或 repairing（上轮未通过、等修完复审）期间，
      // 审计闭环尚未收束（g.audit 只是最近一轮已出炉的历史报告快照），绝不算冲线；
      // 一旦本轮产出有效通过或修复配额耗尽，编排器在同一同步帧内即切入 done。
      if (actualStage === 'auditing' || actualStage === 'repairing') return false;
      return actualStage === 'done' || !!g.audit;
    }
    default:
      return false;
  }
}

export type RaceTerminalRoleState = 'finished' | 'stopped' | 'skipped';

export type RaceTerminalRoleStateLike = Pick<RaceGroup, 'stage' | 'sessions'> &
  Partial<
    Pick<
      RaceGroup,
      | 'outcome'
      | 'delivered'
      | 'auditOverridden'
      | 'audit'
      | 'repairRound'
      | 'maxRepairRounds'
      | 'artifacts'
      | 'adopt'
      | 'finalPlan'
      | 'preJudgeMode'
      | 'preJudgeRecommendation'
      | 'preJudgeSettled'
      | 'eliminated'
      | 'stats'
      | 'repairHistory'
    >
  >;

function racerProducedTerminalArtifact(
  g: RaceTerminalRoleStateLike,
  role: RacerRole,
  hasSession: boolean,
): boolean {
  const art = g.artifacts ?? {};
  const suffix = role === 'racerA' ? 'A' : role === 'racerB' ? 'B' : 'C';
  const plan = art[`plan${suffix}`];
  const rebuttal = art[`rebuttal${suffix}`];
  if (g.eliminated?.includes(role)) {
    return Boolean(rebuttal || plan);
  }
  const pastRebuttal = Boolean(
    g.adopt ||
      g.finalPlan ||
      g.preJudgeRecommendation ||
      g.preJudgeSettled ||
      g.sessions.judge ||
      g.sessions.preJudge ||
      g.sessions.builder ||
      g.sessions.auditor ||
      g.stats?.judging ||
      g.stats?.building ||
      g.stats?.auditing,
  );
  if (pastRebuttal) {
    if (art.rebuttalA || art.rebuttalB || art.rebuttalC) {
      return Boolean(rebuttal);
    }
    return hasSession || Boolean(rebuttal || plan);
  }
  const rebuttalStarted = Boolean(
    art.rebuttalA || art.rebuttalB || art.rebuttalC || g.stats?.rebuttal,
  );
  return rebuttalStarted ? Boolean(rebuttal) : Boolean(plan);
}

/**
 * 终局（`stage === 'done'`）角色三态拆解：
 *  - `finished`：正常交付或角色已产出当前所在阶段合法产物；
 *  - `stopped`：异常终止/未交付，且角色建过会话却未产出阶段产物；
 *  - `skipped`：异常终止/未交付，且角色尚未创建会话也未产出阶段产物。
 * 非 `done` 阶段返回 `undefined`。
 */
export function resolveTerminalRoleState(
  g: RaceTerminalRoleStateLike,
  role: RaceRole,
  hasSession?: boolean,
): RaceTerminalRoleState | undefined {
  if (g.stage !== 'done') return undefined;
  const sessionPresent = hasSession ?? Boolean(g.sessions[role]);
  const outcome = raceOutcome({
    stage: g.stage,
    outcome: g.outcome,
    delivered: g.delivered,
    auditOverridden: g.auditOverridden,
    audit: g.audit,
    repairRound: g.repairRound ?? 0,
    maxRepairRounds: g.maxRepairRounds ?? 0,
  });

  if (outcome === 'delivered' || outcome === 'overridden') {
    if (role === 'preJudge' && preJudgeFailed(g)) {
      return sessionPresent ? 'stopped' : 'skipped';
    }
    return 'finished';
  }

  const lastRepair = g.repairHistory?.length ? g.repairHistory[g.repairHistory.length - 1] : undefined;
  let produced = false;
  switch (role) {
    case 'racerA':
    case 'racerB':
    case 'racerC':
      produced = racerProducedTerminalArtifact(g, role, sessionPresent);
      break;
    case 'preJudge':
      produced = !preJudgeFailed(g) && Boolean(g.preJudgeSettled || g.preJudgeRecommendation || g.adopt);
      break;
    case 'judge':
      produced = Boolean(g.finalPlan);
      break;
    case 'builder': {
      const midRepair = Boolean(lastRepair && lastRepair.endedAt === undefined && !lastRepair.outcome);
      if (outcome === 'undelivered') {
        produced = sessionPresent && !midRepair;
      } else {
        const auditingStarted = Boolean(
          g.audit ||
            g.sessions.auditor ||
            g.stats?.auditing ||
            (g.repairRound ?? 0) > 0 ||
            (g.repairHistory?.length ?? 0) > 0,
        );
        produced = auditingStarted && !midRepair;
      }
      break;
    }
    case 'auditor':
      produced = lastRepair ? Boolean(lastRepair.outcome) : Boolean(g.audit);
      break;
  }

  if (produced) return 'finished';
  return sessionPresent ? 'stopped' : 'skipped';
}

/**
 * 当前（或正在回看的）阶段该把哪些角色放上态势条。
 * done = 全体收束摘要；config = 尚未发令，无芯片。
 */
export function racePitRolesForStage(g: RacePitRolesLike, stage: RaceStage): RaceRole[] {
  if (stage === 'config') return [];
  if (stage === 'planning' || stage === 'rebuttal') {
    return RACER_ROLES.filter((r) => !!g.roles[r] && !g.eliminated?.includes(r));
  }
  if (stage === 'judging') {
    return [...(preJudgeVisible(g) ? (['preJudge'] as RaceRole[]) : []), 'judge'];
  }
  if (stage === 'building') return ['builder'];
  if (stage === 'auditing' || stage === 'repairing') return ['builder', 'auditor'];
  if (stage === 'done') {
    return [...RACER_ROLES.filter((r) => !!g.roles[r]), 'judge', 'builder', 'auditor'];
  }
  return [];
}

/**
 * 芯片/成员行可展示的最新活动摘要：优先工具调用，其次正文/思考，最后用户回声。
 *
 * **在飞工具补「…」**：pending / in_progress 的 tool_call 还没收笔，补省略号
 * 才能和「已完成」区分开（桌面历来如此，投影此前漏了，同一条在飞工具两端
 * 显示成两种样子）。无消息 / 空数组返回 null（远程投影再折成 undefined）。
 */
export function raceLatestActivity(messages: readonly UnifiedMessage[] | undefined): string | null {
  if (!messages || messages.length === 0) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.kind === 'tool_call') {
      const name = m.toolName ?? m.title;
      const running = m.status === 'pending' || m.status === 'in_progress';
      return `⚙ ${name}${running ? '…' : ''}`;
    }
    if (m.kind === 'text' && m.text.trim()) return truncateOneLine(m.text, 60);
    if (m.kind === 'thinking' && m.text.trim()) return `💭 ${truncateOneLine(m.text, 48)}`;
    if (m.kind === 'user' && m.text.trim()) return `↑ ${truncateOneLine(m.text, 48)}`;
  }
  return null;
}

/** 角色配置查表：preJudge 缺省复用 judge 配置（与编排器口径一致）。 */
export function raceRoleConfigOf(roles: RaceRoleConfigs, role: RaceRole): RaceRoleConfig | undefined {
  if (role === 'preJudge') return roles.preJudge ?? roles.judge;
  return roles[role];
}

/** 赛马角色展示态（双端单一真源，契约 202）。 */
export type RaceRoleDisplayStatus =
  | 'running'
  | 'repairing'
  | 'reauditing'
  | 'pending_review'
  | 'pending_reaudit'
  | 'waiting'
  | 'stopped'
  | 'finished';

export interface RaceRoleDisplayStatusInput {
  role: RaceRole;
  stage: RaceStage;
  repairRound?: number;
  status: RaceMemberStatus;
}

/**
 * 赛马角色展示态派生（方案 B：执行 ⇄ 审计闭环内去「🏁」化，细分回环专属文案）：
 * - running：修复回环中的执行者 → repairing（修复中）；repairRound > 0 重审中的审计员 → reauditing（复审中）；其余 → running（进行中）；
 * - waiting：修复回环中的审计员 → pending_reaudit（待复审）；其余 → waiting（等待中）；
 * - finished：处于 auditing / repairing 闭环未收束期间的执行者 → pending_review（待审阅，不挂 🏁）；其余 → finished（已冲线 🏁）；
 * - stopped：一律保持 stopped（已停止）。
 */
export function resolveRaceRoleDisplayStatus(input: RaceRoleDisplayStatusInput): RaceRoleDisplayStatus {
  const { role, stage, repairRound = 0, status } = input;
  if (status === 'stopped') return 'stopped';
  if (status === 'running') {
    if (role === 'builder' && stage === 'repairing') return 'repairing';
    if (role === 'auditor' && stage === 'auditing' && repairRound > 0) return 'reauditing';
    return 'running';
  }
  if (status === 'waiting') {
    if (role === 'auditor' && (stage === 'repairing' || (stage === 'auditing' && repairRound > 0))) {
      return 'pending_reaudit';
    }
    return 'waiting';
  }
  // status === 'finished'：闭环未收束（auditing / repairing）时，builder 仅是本轮已交卷待审阅，不挂冲线旗
  if (role === 'builder' && (stage === 'auditing' || stage === 'repairing')) {
    return 'pending_review';
  }
  return 'finished';
}

/**
 * 不可变维护 `preparingRoles`（当前阶段已切入但尚未向引擎发出 prompt 的角色列表）。
 * 无变化时返回原引用，空列表收敛为 `undefined`。
 */
export function updatePreparingRoles(
  prev: readonly RaceRole[] | undefined,
  role: RaceRole,
  preparing: boolean,
): RaceRole[] | undefined {
  const list = prev ?? [];
  const has = list.includes(role);
  if (preparing) return has ? (prev as RaceRole[]) : [...list, role];
  if (!has) return prev as RaceRole[] | undefined;
  const next = list.filter((r) => r !== role);
  return next.length > 0 ? next : undefined;
}
