/**
 * MobileRaceStatusPill — 手机端输入卡上方的赛马状态横条（贴在输入框上方，比输入框小一点）。
 * 默认收起显示状态摘要，点击原地平滑展开成员态势网格，无需弹出抽屉。
 *
 * 数据源 = 桌面 race.list 投影（remoteStore.races）。手机端每 5s 静默
 * 轮询一次（P0，后续 race.updated 推送到达后改为事件驱动 + 兜底轮询）。
 */

import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ArrowLeft, ChevronRight, Eye, MessageSquarePlus } from 'lucide-react';
import { useT } from '../i18n';
import { useMonotonicElapsed } from '../hooks/useMonotonicElapsed';
import { useRemoteStore } from '../store/remoteStore';
import { persistRaceRailDismissed, useRaceRailDismissed } from '../store/raceRailDismiss';
import { RailChevron, RailIconSlot, RailRow, RailRowButton, RailShell } from './RailRow';
import { SwipeRail } from './SwipeRail';
import { BrandSpinner } from './BrandSpinner';
import RaceArtifactSheet from './RaceArtifactSheet';
import type { OpenLocalFile } from './MobileMdLink';
import { haptics } from '../services/haptics';
import type { MobileMsgKey } from '../i18n/types';
import type {
  RemoteRaceArtifactKind,
  RemoteRaceGroup,
  RemoteRaceRole,
  RemoteRaceRoleView,
  RemoteRaceStage,
} from '../rpc/protocol';
import { fmtElapsedClock } from '@shared/format';
import { isTerminalStage, raceResumeDirectly, raceTerminalNeedsAttention, stageAccumulatedMs as stageElapsedMs } from '@shared/race';
import { raceNoticeSignature, resolveVisibleRaceNotice } from '@shared/raceNotice';
import { raceMemberStatus, type RaceMemberStatus } from '@shared/raceMemberStatus';
import type { RaceRoleDisplayStatus } from '@shared/raceRoleState';
import { deriveRacePill, type RacePillFacts, type RacePillKind } from '@shared/raceView';
import { toSelectionArtifactKind } from '@shared/selectionChips';
import type { RaceArtifactSelection } from '@shared/types';
import { rpcErrorMessage } from '../rpc/errors';
export type MobileRaceTone = 'running' | 'attention' | 'error' | 'done';

export interface MobileRaceArtifactEntry {
  kind: RemoteRaceArtifactKind;
  title: string;
  roleLabel?: string;
  icon: string;
}

/** 移动端赛马完赛产物清单提取（与桌面端 getRaceArtifactEntries 同构）。 */
export function getMobileRaceArtifactEntries(
  race: RemoteRaceGroup,
  t: (key: MobileMsgKey, params?: Record<string, string | number>) => string,
): MobileRaceArtifactEntry[] {
  const entries: MobileRaceArtifactEntry[] = [];
  if (race.hasFinalPlan || (race.finalPlanVersion ?? 0) > 0) {
    entries.push({
      kind: 'finalPlan',
      title: `${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`,
      roleLabel: t('raceRoleJudge'),
      icon: '📋',
    });
  }
  if (race.artifacts?.planA) {
    entries.push({
      kind: 'planA',
      title: t('raceArtifactPlan', { letter: 'A' }),
      roleLabel: race.roles.racerA ? `${race.roles.racerA.engine}` : undefined,
      icon: '🏎️',
    });
  }
  if (race.artifacts?.planB) {
    entries.push({
      kind: 'planB',
      title: t('raceArtifactPlan', { letter: 'B' }),
      roleLabel: race.roles.racerB ? `${race.roles.racerB.engine}` : undefined,
      icon: '🏎️',
    });
  }
  if (race.artifacts?.planC && race.roles?.racerC) {
    entries.push({
      kind: 'planC',
      title: t('raceArtifactPlan', { letter: 'C' }),
      roleLabel: `${race.roles.racerC.engine}`,
      icon: '🏎️',
    });
  }
  if (race.artifacts?.rebuttalA) {
    entries.push({
      kind: 'rebuttalA',
      title: t('raceArtifactRebuttal', { letter: 'A' }),
      roleLabel: t('raceRoleRacerA'),
      icon: '⚔️',
    });
  }
  if (race.artifacts?.rebuttalB) {
    entries.push({
      kind: 'rebuttalB',
      title: t('raceArtifactRebuttal', { letter: 'B' }),
      roleLabel: t('raceRoleRacerB'),
      icon: '⚔️',
    });
  }
  if (race.artifacts?.rebuttalC && race.roles?.racerC) {
    entries.push({
      kind: 'rebuttalC',
      title: t('raceArtifactRebuttal', { letter: 'C' }),
      roleLabel: t('raceRoleRacerC'),
      icon: '⚔️',
    });
  }
  // 准入与抽屉 Tab 同口径（hasBody || issues）：仅有 audit 壳而无正文无 issues 时
  // 不出行 —— 否则点「查看」进抽屉找不到对应 Tab（死行）。
  if (race.audit?.hasBody || race.audit?.issues?.length) {
    entries.push({
      kind: 'audit',
      title: t('raceStageAuditing'),
      roleLabel: race.audit.passed ? t('raceResultAuditPassed') : t('raceResultAuditFailed'),
      icon: '🛡️',
    });
  }
  if (race.preJudgeRecommendation) {
    entries.push({
      kind: 'preJudgeDetail',
      title: t('racePreJudgeDetail'),
      roleLabel: race.preJudgeRecommendation.summary,
      icon: '⚖️',
    });
  }
  return entries;
}

/** 产物类别 → 对应赛马角色映射（RaceStatusPill 与 RacePage 抽屉共用）。 */
export function artifactRoleOf(kind: RemoteRaceArtifactKind): RemoteRaceRole {
  switch (kind) {
    case 'planA':
    case 'rebuttalA':
      return 'racerA';
    case 'planB':
    case 'rebuttalB':
      return 'racerB';
    case 'planC':
    case 'rebuttalC':
      return 'racerC';
    case 'finalPlan':
      return 'judge';
    case 'audit':
      return 'auditor';
    case 'preJudgeDetail':
      return 'preJudge';
  }
}

/** 构造赛马产物引用选区（RaceStatusPill 与 RacePage 共用同一标签口径）。 */
export function buildMobileRaceArtifactSelection(
  race: RemoteRaceGroup,
  kind: RemoteRaceArtifactKind,
  text: string,
  t: (key: MobileMsgKey, params?: Record<string, string | number>) => string,
  fallbackTitle?: string,
): RaceArtifactSelection {
  const entry = getMobileRaceArtifactEntries(race, t).find((a) => a.kind === kind);
  return {
    id: `race-sel-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: 'race_artifact',
    raceId: race.id,
    artifactKind: toSelectionArtifactKind(kind),
    title: fallbackTitle || entry?.title || kind,
    ...(entry?.roleLabel ? { roleLabel: entry.roleLabel } : {}),
    text,
  };
}

/**
 * 审计正文的本地摘要兜底（正文经 race.artifact 拉取；主进程只回正文本身，
 * 空正文归一为空串 → 客户端必须自备摘要，否则 issues-only 审计会显示空态）。
 * 手机端 locale 由设备决定，服务端无从合成用户可见文案，故摘要在客户端生成。
 * RacePage 产物抽屉与 Rail 产物抽屉共用同一份（防两处漂移）。
 */
export function auditSummaryFallback(
  audit: { passed: boolean; issues: readonly string[] } | undefined,
  t: (key: MobileMsgKey, params?: Record<string, string | number>) => string,
): string | undefined {
  if (!audit) return undefined;
  if (audit.issues.length > 0) {
    return `## ${t('raceAuditSummaryFailedTitle')}\n\n### ${t('raceAuditSummaryIssues')}\n\n${audit.issues.map((it) => '- ' + it).join('\n')}`;
  }
  if (audit.passed) return `## ${t('raceAuditSummaryPassedTitle')}\n\n✓ ${t('raceAuditSummaryPassedBody')}`;
  return `## ${t('raceAuditSummaryFailedTitle')}\n\n${t('raceAuditSummaryNoIssues')}`;
}

export function findSessionRole(race: RemoteRaceGroup | undefined, sessionId: string): RemoteRaceRole | undefined {
  if (!race) return undefined;
  for (const [role, sid] of Object.entries(race.sessions)) {
    if (sid === sessionId) return role as RemoteRaceRole;
  }
  return undefined;
}

export function activeMobileRace(races: readonly RemoteRaceGroup[] | undefined, sessionId: string): RemoteRaceGroup | undefined {
  const list = (races ?? []).filter((r) => r.parentSessionId === sessionId || Object.values(r.sessions).includes(sessionId));
  if (!list.length) return undefined;

  // 1. 优先取未完成赛马（运行中/待决策/被打断等）
  const uncompleted = list.filter((r) => !isTerminalStage(r.stage) && r.stage !== 'config').sort((a, b) => b.updatedAt - a.updatedAt);
  if (uncompleted.length > 0) return uncompleted[0];

  // 2. 若当前会话本身是角色会话，即便已完成也返回（角色会话需要回跳赛马与宿主）
  const asRole = list.find((r) => Object.values(r.sessions).includes(sessionId));
  if (asRole) return asRole;

  // 3. 若最近一场赛马是「需要人工决策」的终态（修复预算耗尽未交付），依然保留
  //    展示供回看排查。判据必须走 raceTerminalNeedsAttention（契约 250）：
  //    用户中止（aborted）同样是 delivered === false，裸判据会把「自己停的」
  //    误报成「需要处理」，点进去却没有任何动作。
  const needsAttention = list
    .filter((r) => raceTerminalNeedsAttention(r))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (needsAttention.length > 0) return needsAttention[0];

  // 4. 赛马完成后：宿主会话保留最近一场已产出最终方案的赛马，作为「最终方案」栏目展示供用户查看
  const doneWithPlan = list
    .filter((r) => isTerminalStage(r.stage) && (r.hasFinalPlan || (r.finalPlanVersion ?? 0) > 0))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (doneWithPlan.length > 0) return doneWithPlan[0];

  return undefined;
}

/**
 * 手机端会话赛马行条可见性（单一真源）：
 * `SessionPage` 的 `railSlots`（空壳守卫 / separator）与 `MobileRaceStatusPill` 共用，
 * 被手动隐藏（签名匹配 `raceRailDismissed[sessionId]`）后同步退避；
 * 换代 / 阶段推进 / 状态变化 / `updatedAt` 推进后自动复活。
 */
export function resolveVisibleMobileRace(
  races: readonly RemoteRaceGroup[] | undefined,
  sessionId: string,
  dismissed: string | undefined,
): RemoteRaceGroup | null {
  return resolveVisibleRaceNotice(activeMobileRace(races, sessionId), dismissed);
}

/** 订阅 store 中当前会话可见的赛马行条对象（已折入手动隐藏记忆）。 */
export function useVisibleMobileRace(sessionId: string): RemoteRaceGroup | null {
  const races = useRemoteStore((s) => s.races ?? EMPTY_RACES);
  const dismissed = useRaceRailDismissed(sessionId);
  return useMemo(() => resolveVisibleMobileRace(races, sessionId, dismissed), [races, sessionId, dismissed]);
}

/** 手机端色档：共享层只统一「是什么状态」，颜色档位保留各端现有设计 ——
 *  手机把「终态未交付」归 error（桌面归 attention）。 */
const MOBILE_TONE_BY_KIND: Record<RacePillKind, MobileRaceTone> = {
  running: 'running',
  decision: 'attention',
  finalize: 'attention',
  interrupted: 'attention',
  // 终态未交付：只有「修复预算耗尽」才是 error 档（需要人决策）；用户中止是
  // 自己停的 → done 档（由共享层的 kind 区分，旧实现用裸 `!delivered` 把两者混为一谈）。
  undelivered: 'error',
  error: 'error',
  done: 'done',
};

/** 手机投影 → 共享判定所需的最小事实（`awaiting*` 直接取投影字段，与桌面同口径）。 */
function mobileRacePillFacts(race: RemoteRaceGroup): RacePillFacts {
  return {
    stage: race.stage,
    error: race.error,
    roleError: Object.values(race.roleViews).some((v) => v?.status === 'error'),
    interrupted: race.interrupted,
    awaitingDecision: race.awaitingDecision,
    awaitingFinalize: race.awaitingFinalize,
    terminalNeedsAttention: raceTerminalNeedsAttention(race),
    hasFinalPlan: race.hasFinalPlan,
    delivered: race.delivered,
  };
}

export function mobileRaceTone(race: RemoteRaceGroup): MobileRaceTone {
  return MOBILE_TONE_BY_KIND[deriveRacePill(mobileRacePillFacts(race)).kind];
}

export type MobileRaceTitleKey =
  | 'racePillRunning'
  | 'racePillDecision'
  | 'racePillFinalize'
  | 'racePillInterrupted'
  | 'racePillError'
  | 'racePillUndelivered'
  | 'racePillDone';

const MOBILE_TITLE_KEY_BY_KIND: Record<RacePillKind, MobileRaceTitleKey> = {
  running: 'racePillRunning',
  decision: 'racePillDecision',
  finalize: 'racePillFinalize',
  interrupted: 'racePillInterrupted',
  error: 'racePillError',
  undelivered: 'racePillUndelivered',
  done: 'racePillDone',
};

export function mobileRaceTitleKey(race: RemoteRaceGroup): MobileRaceTitleKey {
  return MOBILE_TITLE_KEY_BY_KIND[deriveRacePill(mobileRacePillFacts(race)).kind];
}

export function mobileRaceRolesForStage(race: RemoteRaceGroup, stage: RemoteRaceStage): RemoteRaceRole[] {
  const has = (r: RemoteRaceRole): boolean => !!race.roles[r];
  if (stage === 'planning' || stage === 'rebuttal') {
    return (['racerA', 'racerB', 'racerC'] as RemoteRaceRole[]).filter(
      (r) => has(r) && !race.eliminated?.includes(r),
    );
  }
    if (stage === 'judging') return (['preJudge', 'judge'] as RemoteRaceRole[]).filter(has);
  if (stage === 'building') return ['builder'];
  if (stage === 'auditing' || stage === 'repairing') return ['builder', 'auditor'];
  if (isTerminalStage(stage)) return (['racerA', 'racerB', 'racerC', 'judge', 'builder', 'auditor'] as RemoteRaceRole[]).filter(has);
  return [];
}

/** 成员状态圆点：stopped 琥珀 / waiting 线色。
 *  （已冲线 finished 与进行中 running 严禁使用黄色状态圆点，彻底杜绝与应用内未读金点混淆）。 */
export function mobileMemberDotStyle(status: 'stopped' | 'waiting'): CSSProperties {
  return {
    width: 7,
    height: 7,
    borderRadius: 99,
    flexShrink: 0,
    background: status === 'stopped' ? 'var(--warn)' : 'var(--line)',
  };
}

/** 成员状态：判定链收口到 `@shared/raceMemberStatus`（与桌面 `pillMemberStatus`
 *  同源）。`failed`（AI 初审降级）先于 `!active` 判 → 停止态而非等待态。
 *  `interrupted` = 整场被应用重启打断：在飞成员必须收敛为停止态，否则手机端
 *  会一直显示「运行中」（桌面 rail 早已按同一判据停表，此处补齐投影入参）。 */
export function mobileMemberStatus(
  view: RemoteRaceRoleView | undefined,
  hasSession: boolean,
  interrupted?: boolean,
): RaceMemberStatus {
  return raceMemberStatus({
    finished: view?.finished ?? false,
    failed: view?.failed,
    active: view?.active ?? false,
    hasSession,
    status: view?.status,
    backgroundPending: view?.backgroundPending,
    preparing: view?.preparing,
    interrupted,
  });
}

const MOBILE_DISPLAY_STATUS_KEYS: Record<RaceRoleDisplayStatus, MobileMsgKey> = {
  running: 'racePillRunningShort',
  repairing: 'raceRoleRepairing',
  reauditing: 'raceRoleReauditing',
  pending_review: 'raceRolePendingReview',
  pending_reaudit: 'raceRolePendingReaudit',
  waiting: 'racePillWaiting',
  stopped: 'racePillStopped',
  finished: 'racePillFinished',
};

/** 手机端角色展示文案（RacePage / RaceLaneSheet 共用单一真源，契约 202）。 */
export function mobileRoleDisplayText(
  t: (key: MobileMsgKey) => string,
  displayStatus: RaceRoleDisplayStatus,
): string {
  const text = t(MOBILE_DISPLAY_STATUS_KEYS[displayStatus]);
  return displayStatus === 'finished' ? `${text} 🏁` : text;
}

/** 首页会话卡的赛马状态提示（与桌面侧栏 RowIndicator 同口径）：
 *  宿主会话有赛马在进行 → 'running'；等待采纳决策/定稿 → 'awaiting'（优先于 running）；
 *  被打断 / 已完成 / 配置中 → null（不占状态位）。 */
export function mobileRaceHintForSession(
  races: readonly RemoteRaceGroup[] | undefined,
  sessionId: string,
): 'awaiting' | 'running' | null {
  let running = false;
  for (const r of races ?? []) {
    if (r.parentSessionId !== sessionId) continue;
    if (isTerminalStage(r.stage) || r.stage === 'config') continue;
    if (r.awaitingDecision || r.awaitingFinalize) return 'awaiting';
    if (!r.interrupted) running = true;
  }
  return running ? 'running' : null;
}

/** 赛马对宿主会话的排序信号（首页列表排序期消费）。 */
export interface RaceSortSignal {
  /** 梯队提示：与卡片状态图标 / 桌面 RowIndicator 同口径（mobileRaceHintForSession）。 */
  hint: 'running' | 'awaiting' | null;
  /** 赛马最近活动时刻 = max(名下各赛马 activeAt ?? updatedAt)；无数据时 0。 */
  activeAt: number;
}

/**
 * 宿主 id -> 排序信号。手机端 session.list 按 `isRemoteVisible` 滤掉赛马角色会话，
 * 家族时间戳冒泡缺「角色会话 -> 宿主」这条边（桌面靠 linkRaceRoleFamilies 的真实
 * parentId 挂接）—— 本函数用投影字段合成等价信号，让赛马在跑的宿主在「最近活跃」
 * 排序里被顶起、在「进行中优先」里进对应梯队。
 * hint 判定复用 mobileRaceHintForSession，与卡片状态图标严格同源。
 */
export function raceHostSignals(
  races: readonly RemoteRaceGroup[] | undefined,
): Map<string, RaceSortSignal> {
  const list = races ?? [];
  const hosts = new Set<string>();
  for (const r of list) if (r.parentSessionId) hosts.add(r.parentSessionId);
  const map = new Map<string, RaceSortSignal>();
  for (const hostId of hosts) {
    let activeAt = 0;
    for (const r of list) {
      if (r.parentSessionId !== hostId) continue;
      activeAt = Math.max(activeAt, r.activeAt ?? r.updatedAt);
    }
    map.set(hostId, { hint: mobileRaceHintForSession(list, hostId), activeAt });
  }
  return map;
}

const STAGE_KEY: Record<RemoteRaceStage, MobileMsgKey> = {
  config: 'raceStageConfig',
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
  done: 'raceStageDone',
};

/** 角色名 i18n key（RacePage / RaceLaneSheet 共用出口）。 */
export const MOBILE_ROLE_KEYS: Record<RemoteRaceRole, MobileMsgKey> = {
  racerA: 'raceRoleRacerA',
  racerB: 'raceRoleRacerB',
  racerC: 'raceRoleRacerC',
  judge: 'raceRoleJudge',
  builder: 'raceRoleBuilder',
  auditor: 'raceRoleAuditor',
  preJudge: 'raceRolePreJudge',
};

/** 角色徽标短名键（与桌面 `raceRoleShortKey` 同源同值）。**严禁 `t(MOBILE_ROLE_KEYS[r]).slice(-1)`**
 *  —— 中文全名取末字会得到「者」（执行者）/「计」（审计）这类无意义残字
 *  （2026-09-30 用户报障「『者』是啥，显示不全啊」）。 */
export const MOBILE_ROLE_SHORT_KEYS: Record<RemoteRaceRole, MobileMsgKey> = {
  racerA: 'raceRoleShortRacerA',
  racerB: 'raceRoleShortRacerB',
  racerC: 'raceRoleShortRacerC',
  judge: 'raceRoleShortJudge',
  builder: 'raceRoleShortBuilder',
  auditor: 'raceRoleShortAuditor',
  preJudge: 'raceRoleShortPreJudge',
};

const EMPTY_RACES: RemoteRaceGroup[] = [];

/** 赛马图标圆片（契约 49 纯净化：类别图标安静常驻，不叠公转星轨） */
function RaceHorseOrbitIcon({
  running: _running,
  tone,
  interrupted,
}: {
  running: boolean;
  tone: MobileRaceTone;
  interrupted?: boolean;
}): JSX.Element {
  return (
    <span className="relative flex h-6 w-6 shrink-0 items-center justify-center" aria-hidden>
      <span className="text-[12px] leading-none select-none">🏇</span>
      {tone === 'error' ? (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-err ring-1 ring-bg-panel" />
      ) : interrupted ? (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-warn ring-1 ring-bg-panel" />
      ) : tone === 'attention' ? (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-accent animate-pulse ring-1 ring-bg-panel" />
      ) : null}
    </span>
  );
}

export default function MobileRaceStatusPill({ sessionId, onOpenFile, separator = false }: {
  sessionId: string;
  /** 最终方案抽屉里的本地文件链接出口（宿主会话文件预览）；未传则链接不外跳、不动作。 */
  onOpenFile?: OpenLocalFile;
  /** 上方还有别的行条时补单向顶线（契约 443；与其它行条同源，由 RailStack 下发）。 */
  separator?: boolean;
}): JSX.Element | null {
  const t = useT();
  const refreshRaces = useRemoteStore((s) => s.refreshRaces);
  const resumeRace = useRemoteStore((s) => s.resumeRace);
  const showToast = useRemoteStore((s) => s.showToast);
  const [open, setOpen] = useState(false);
  const [viewArtifactKind, setViewArtifactKind] = useState<RemoteRaceArtifactKind | null>(null);

  const race = useVisibleMobileRace(sessionId);
  // 隐藏签名 = 关闭那一刻的赛马快照（阶段 / 状态 / updatedAt）；赛马推进后签名变化即自动复活。
  const signature = race ? raceNoticeSignature(race) : '';
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);
  const dismissing = dismissingSig !== null && dismissingSig === signature;
  const latestSigRef = useRef(signature);
  useEffect(() => {
    latestSigRef.current = signature;
  }, [signature]);
  const dismissTimerRef = useRef<number | null>(null);
  const dismissResolveRef = useRef<((ok: boolean) => void) | null>(null);
  useEffect(
    () => () => {
      if (dismissTimerRef.current !== null) {
        window.clearTimeout(dismissTimerRef.current);
        dismissTimerRef.current = null;
      }
      if (dismissResolveRef.current) {
        dismissResolveRef.current(false);
        dismissResolveRef.current = null;
      }
    },
    [],
  );
  // P0 轮询：5s 一次。race.updated 推送接入后改为事件驱动，轮询降为 30s 兜底。
  useEffect(() => {
    void refreshRaces(sessionId);
    // 隐藏期不轮询（同上）。
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void refreshRaces(sessionId);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [sessionId, refreshRaces]);

  useEffect(() => {
    // 换场（race.id 变化，含赛马消失 → undefined）：收起折叠区并关闭产物抽屉。
    // 残留的 viewArtifactKind 会把上一场的产物类别套在新赛马上（抽屉标题按新场
    // artifacts.find 取，类别可能不存在 → 空标题 + 空正文），且抽屉会无故弹开。
    setOpen(false);
    setViewArtifactKind(null);
  }, [race?.id]);

  const stageTicking = Boolean(race && !race.interrupted && race.stageAt != null && !isTerminalStage(race.stage));
  // 走针口径 = **本阶段累积的 AI 运行时间**（优先消费主进程 stageElapsedMs + stageClockId
  // 走契约 347 单调锚点外推；老桌面/单测夹具缺省 stageElapsedMs 时退回 stageAccumulatedMs + liveMs）。
  const elapsedMs = useMonotonicElapsed({
    elapsedMs: race?.stageElapsedMs,
    clockId: race?.stageClockId,
    ticking: stageTicking,
    fallbackBaseMs: race ? stageElapsedMs(race.stats, race.stage) : 0,
    fallbackSinceMs: race?.stageAt,
  });

  // 当前会话在赛马里的角色槽位：hook 必须在 early return 之前无条件执行（React Hook 规则）。
  const currentRole = useMemo(() => (race ? findSessionRole(race, sessionId) : null), [race, sessionId]);
  const isDonePlan = Boolean(race && isTerminalStage(race.stage) && (race.hasFinalPlan || (race.finalPlanVersion ?? 0) > 0));
  /**
   * 原地展开只对「正常完赛且已交付最终方案」开放（2026-11-15 用户裁决，契约 576）：
   * 未完赛（进行中 / 待决策 / 打断 / 报错）与「未交付终态」一律走**整行直达赛马页** ——
   * 这两种态原地展开只能看到各角色一行状态，既解决不了「选策略 / 定稿批注 / 重试当前阶段」，
   * 还得再点一次才能进赛马页。
   */
  const canExpandInline = Boolean(
    race && isDonePlan && !raceTerminalNeedsAttention(race) && !race.error,
  );
  useEffect(() => {
    if (!canExpandInline) setOpen(false);
  }, [canExpandInline]);
  const artifacts = useMemo(
    () => (race && canExpandInline ? getMobileRaceArtifactEntries(race, t) : []),
    [race, canExpandInline, t],
  );
  // 一键继续的在途态：同 hook 规则，必须在 `if (!race) return null` 之前声明。
  const [resuming, setResuming] = useState(false);

  if (!race) return null;

  const handleQuote = (text: string, title: string, quotedKind?: RemoteRaceArtifactKind) => {
    const k = quotedKind ?? viewArtifactKind ?? 'finalPlan';
    const sel = buildMobileRaceArtifactSelection(race, k, text, t, title);
    useRemoteStore.getState().addDraftSelection(sessionId, sel);
    showToast(t('raceQuotedToChat'));
  };

  const tone = mobileRaceTone(race);
  const stageLabel = currentRole
    ? t('raceRoleSessionBanner', { role: t(MOBILE_ROLE_KEYS[currentRole]) })
    : tone === 'error'
      // 判据与 mobileRaceTitleKey 同源（该函数此前只有单测在调，组件内是另
      // 一份手写内联链 —— 两份口径迟早分叉）。这里按 key 取文案，消掉重复。
      ? t(mobileRaceTitleKey(race))
      : race.interrupted
        ? t('racePillStopped')
        : race.awaitingDecision || race.awaitingFinalize
          ? t('raceStageJudging')
          : race.stage === 'planning'
            ? race.roles?.racerC
              ? t('raceStagePlanningThree')
              : t('raceStagePlanning')
            : race.stage === 'building' && race.repairRound
              ? t('raceStageRepairing')
              : isTerminalStage(race.stage)
                ? race.hasFinalPlan || (race.finalPlanVersion ?? 0) > 0
                  ? `${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`
                  : t('raceStageDone')
                : t(STAGE_KEY[race.stage] ?? 'raceStagePlanning');
  const elapsed = elapsedMs > 0 ? fmtElapsedClock(elapsedMs) : null;

  const handleOpenRace = (): void => {
    haptics.impact('light');
    location.hash = `race/${race.id}`;
  };

  const handleRowClick = (): void => {
    haptics.impact('light');
    setOpen((v) => !v);
  };

  const handleQuoteKind = (kind: RemoteRaceArtifactKind, itemTitle: string): void => {
    const key = `${race.id}:${kind}`;
    const cached = useRemoteStore.getState().raceArtifacts[key];
    if (cached) {
      handleQuote(cached, itemTitle, kind);
      return;
    }
    // 顺序铁律：缓存 → **先拉全文** → 失败才降级本地摘要。反序（先摘要）会让
    // 「引用」永远只拿到 issues 列表 / 一行 summary，审计报告全文与初审详情
    // 正文永远进不了草稿（引用本意就是全文）。
    void useRemoteStore.getState().loadRaceArtifact(race.id, kind).then((ok) => {
      const loaded = useRemoteStore.getState().raceArtifacts[key];
      if (ok && loaded) {
        handleQuote(loaded, itemTitle, kind);
        return;
      }
      // 拉取失败：退到本地已有摘要（audit → 与抽屉同源的摘要文档；preJudge →
      // summary），两者都没有才如实报失败。
      if (kind === 'audit') {
        const summary = auditSummaryFallback(race.audit, t);
        if (summary) {
          handleQuote(summary, itemTitle, kind);
          return;
        }
      }
      if (kind === 'preJudgeDetail' && race.preJudgeRecommendation?.summary) {
        handleQuote(race.preJudgeRecommendation.summary, itemTitle, kind);
        return;
      }
      showToast(t('raceArtifactLoadFailed'));
    });
  };
  const handleBackToHost = (): void => {
    haptics.impact('light');
    if (race.parentSessionId) location.hash = `session/${race.parentSessionId}`;
  };

  // 一键继续：被打断且停在可重跑阶段时就地 resume，不再需要进赛马页点第二次。
  // 判据走 @shared/race 单一真源（与桌面 RaceStatusPill 同口径）。
  //
  // 与桌面的一处**刻意不对称**（勿当 bug 修掉）：桌面在错误档（`errors[raceId]`
  // 有值）时把按钮让给「去处理」，因为那个按钮是**同一个**、文案必须与行为同档；
  // 手机端的「继续」是**独立新增**的按钮，文案恒为「继续」、行为恒为 resume，
  // 不存在标签/行为分叉。错误档在场时它仍然可用 —— `race.resume` 正是
  // RacePage 错误横幅上「重试当前阶段」的同一动作，隐藏它反而少一条恢复路径。
  const canResumeDirectly = raceResumeDirectly(race);
  const handleResume = (): void => {
    if (resuming) return;
    haptics.impact('light');
    setResuming(true);
    void resumeRace(race.id)
      .then(() => showToast(t('racePageResume')))
      .catch((err) => showToast(rpcErrorMessage(err, t('raceDecisionError'))))
      .finally(() => setResuming(false));
  };

  // 左滑隐藏：落库前复核签名（离场动画窗口内赛马有进展则不落库、不谎报「已隐藏」）。
  const handleDismiss = (): Promise<boolean> => {
    if (!signature || dismissing) return Promise.resolve(false);
    const clickedSig = signature;
    setOpen(false);
    setDismissingSig(clickedSig);
    if (dismissTimerRef.current !== null) window.clearTimeout(dismissTimerRef.current);
    if (dismissResolveRef.current) {
      dismissResolveRef.current(false);
      dismissResolveRef.current = null;
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    dismissResolveRef.current = resolve;
    dismissTimerRef.current = window.setTimeout(() => {
      dismissTimerRef.current = null;
      const settledResolve = dismissResolveRef.current;
      dismissResolveRef.current = null;
      const committed = latestSigRef.current === clickedSig;
      if (committed) persistRaceRailDismissed(sessionId, clickedSig);
      setDismissingSig(null);
      settledResolve?.(committed);
    }, 210);
    return promise;
  };

  // 撤销隐藏：清掉挂起的落库定时器并删键，行条立刻回来。
  const handleUndoDismiss = (): void => {
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    if (dismissResolveRef.current) {
      dismissResolveRef.current(false);
      dismissResolveRef.current = null;
    }
    persistRaceRailDismissed(sessionId, '');
    setDismissingSig(null);
  };

  return (
    <RailShell separator={separator}>
      <SwipeRail
        onDismiss={handleDismiss}
        onUndoDismiss={handleUndoDismiss}
        dismissToastText={t('raceRailDismissToast')}
        dismissing={dismissing}
        style={{ background: 'transparent' }}
      >
      <RailRow style={{ color: 'var(--ink-faint)' }}>
        <RailRowButton
          variant="bare"
          onClick={canExpandInline ? handleRowClick : handleOpenRace}
          expanded={canExpandInline ? open : undefined}
        >
          {/* 行首唯一 20px 图标槽（与其它行条同轴）：赛场马 + 外侧公转/状态点仍在槽内。 */}
          <RailIconSlot className="relative overflow-visible">
            <RaceHorseOrbitIcon
              running={tone === 'running' && !race.interrupted}
              tone={tone}
              interrupted={!!race.interrupted}
            />
          </RailIconSlot>

          {/* 任务标题优先展示：独占横向主要视口 */}
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
            {race.prompt}
          </span>

          {/* 右侧展示当前环节名或角色身份 */}
          <span
            className="shrink-0 text-[11px] font-medium"
            style={{
              color:
                tone === 'error'
                  ? 'var(--err)'
                  : race.interrupted
                    ? 'var(--warn)'
                    : tone === 'attention'
                      ? 'var(--accent)'
                      : 'var(--accent)',
            }}
          >
            {stageLabel}
          </span>

          {elapsed != null && (
            <span className="shrink-0 font-mono text-[10px] tabular-nums text-ink-faint">
              {elapsed}
            </span>
          )}
        </RailRowButton>
        {/* 角色会话支持一键返回发起该赛马的宿主对话 */}
        {currentRole && race.parentSessionId && (
          <button
            type="button"
            aria-label={t('racePillBackToHost')}
            onClick={handleBackToHost}
            className="flex h-5 items-center gap-0.5 shrink-0 px-1 rounded text-[10px] active:bg-bg-hover"
            style={{ color: 'var(--ink-faint)', border: '1px solid var(--line)' }}
          >
            <ArrowLeft size={11} />
            <span>{t('racePillBackToHost')}</span>
          </button>
        )}
        {/* 一键继续：被打断时就地 resume，不必进赛马页点第二次（与桌面横条同款）。
            其余状态仍走「查看赛马」进页面在环节上下文里操作。 */}
        {canResumeDirectly && (
          <button
            type="button"
            aria-label={t('racePageResume')}
            onClick={handleResume}
            disabled={resuming}
            className="flex h-5 shrink-0 items-center gap-1 rounded bg-accent px-2 text-[10.5px] font-semibold text-white transition active:scale-95 disabled:opacity-60"
          >
            {resuming && <BrandSpinner size={10} color="#fff" />}
            {t('racePageResume')}
          </button>
        )}
        {/* 尾标槽（20px、右缘 px-3）与行内主行为同源：未完赛整行（含尾标）直达赛马页，
            已完赛有最终方案保留原地展开。**删除原 13px `↗`（ArrowUpRight）小图标** ——
            它与尾标微箭头并排时两个箭头撞脸，且 20×20px 热区在手机上极难点中
            （2026-11-15 用户报障「从 rail 进入赛马要精准点击那个箭头小图标」，契约 576）。 */}
        <button
          type="button"
          tabIndex={-1}
          aria-hidden
          onClick={canExpandInline ? handleRowClick : handleOpenRace}
          className="flex shrink-0 items-center justify-center transition active:opacity-70"
        >
          <RailChevron expanded={canExpandInline && open} />
        </button>
      </RailRow>

      {/* 原地展开：仅「正常完赛且已交付最终方案」开放（未完赛整行直达赛马页，契约 576），
          使用 collapsible 机制 */}
      {canExpandInline && (
        <div className={`collapsible ${open ? 'open' : ''}`}>
          <div>
            <div className="space-y-1 px-3 pb-2 pt-1 border-t" style={{ borderColor: 'color-mix(in srgb, var(--line) 40%, transparent)' }}>
              <div className="space-y-1">
                {artifacts.map((a) => (
                  <div
                    key={a.kind}
                    className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] hover:bg-bg-hover transition"
                  >
                    <span className="text-[12px] leading-none shrink-0">{a.icon}</span>
                    <span className="shrink-0 font-medium text-ink max-w-[130px] truncate">{a.title}</span>
                    {a.roleLabel && (
                      <span
                        className="shrink-0 rounded px-1 py-0.2 text-[9px] text-ink-faint"
                        style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
                      >
                        {a.roleLabel}
                      </span>
                    )}
                    <span className="min-w-0 flex-1" />
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        haptics.impact('light');
                        setViewArtifactKind(a.kind);
                      }}
                      className="flex h-5 shrink-0 items-center gap-0.5 rounded px-1.5 text-[10px] text-ink-soft active:bg-bg-hover transition active:scale-95"
                      style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
                    >
                      <Eye size={10} />
                      <span>{t('raceArtifactView')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        haptics.impact('light');
                        handleQuoteKind(a.kind, a.title);
                      }}
                      className="flex h-5 shrink-0 items-center gap-0.5 rounded px-1.5 text-[10px] font-medium text-accent active:bg-accent/20 transition active:scale-95"
                      style={{ background: 'color-mix(in srgb, var(--accent) 12%, transparent)' }}
                    >
                      <MessageSquarePlus size={10} />
                      <span>{t('raceQuoteToChat')}</span>
                    </button>
                  </div>
                ))}
              </div>
              {/* 展开区底部保留「打开赛马视图」通栏入口：完赛态删除主行 `↗` 后，
                  仍需一处明确入口进赛马页（看完整赛程 / 审计 / 各选手产物）。 */}
              <button
                type="button"
                onClick={handleOpenRace}
                className="flex w-full items-center justify-between rounded-lg px-2 py-2 text-[11px] font-medium text-ink-soft transition active:opacity-70"
              >
                <span>{t('racePillOpen')}</span>
                <ChevronRight size={12} className="shrink-0 text-ink-faint" />
              </button>
            </div>
          </div>
        </div>
      )}
      </SwipeRail>

      {/* 产物正文查看抽屉：点击具体产物的查看时弹出（与原地展开同口径） */}
      {canExpandInline && (
        <RaceArtifactSheet
          race={race}
          raceId={race.id}
          kind={viewArtifactKind}
          title={
            viewArtifactKind
              ? artifacts.find((a) => a.kind === viewArtifactKind)?.title ?? ''
              : ''
          }
          fallbackText={
            viewArtifactKind === 'audit'
              ? auditSummaryFallback(race.audit, t)
              : viewArtifactKind === 'preJudgeDetail'
                ? race.preJudgeRecommendation?.summary
                : undefined
          }
          roleConfig={viewArtifactKind ? race.roles[artifactRoleOf(viewArtifactKind)] : undefined}
          onQuote={handleQuote}
          onClose={() => setViewArtifactKind(null)}
          onOpenFile={onOpenFile}
        />
      )}
    </RailShell>
  );
}
