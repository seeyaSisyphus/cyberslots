/**
 * MobileRaceStatusPill — 手机端输入卡上方的赛马状态横条（贴在输入框上方，比输入框小一点）。
 * 默认收起显示状态摘要；未完赛整行直达赛马页，正常完赛且已交付时才原地展开产物清单。
 *
 * 数据源 = 桌面 race.list 投影（remoteStore.races）。手机端每 5s 静默
 * 轮询一次（P0，后续 race.updated 推送到达后改为事件驱动 + 兜底轮询）。
 */

import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  ChevronDown,
  FileCheck2,
  FileCode2,
  FileText,
  MessageSquarePlus,
  Scale,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { useT } from '../i18n';
import { useAsyncRailDismiss } from '../hooks/useRailDismiss';
import { useRailExpanded } from '../hooks/useRailExpanded';
import { useMonotonicElapsed } from '../hooks/useMonotonicElapsed';
import { useRemoteStore } from '../store/remoteStore';
import { persistRaceRailDismissed, useRaceRailDismissed } from '../store/raceRailDismiss';
import { MOBILE_Z_CLASS } from '../layers/zIndex';
import { RailChevron, RailHeaderRow, RailShell } from './RailRow';
import { SwipeRail } from './SwipeRail';
import { BrandSpinner } from './BrandSpinner';
import { EngineIcon } from './EngineIcon';
import RaceArtifactSheet from './RaceArtifactSheet';
import type { OpenLocalFile } from './MobileMdLink';
import { haptics } from '../services/haptics';
import type { MobileMsgKey } from '../i18n/types';
import type { RemoteRaceArtifactKind } from '../rpc/protocol';
import { raceArtifactCacheKey } from '@shared/raceArtifactCacheKey';
import { fmtElapsedClock } from '@shared/format';
import { isTerminalStage, stageAccumulatedMs as stageElapsedMs, type RaceRole, type RaceStage } from '@shared/race';
import type { RaceRoleDisplayStatus } from '@shared/raceRoleState';
import { type RacePillKind } from '@shared/raceView';
import type { RaceTerminalRoleState } from '@shared/raceViewModel';
import {
  activeRaceViewModelForSession,
  findSessionRaceRole,
  isRaceViewModelDismissed,
  pitRolesForStageView,
  raceHasDoneDeliverable,
  resolveRaceSurfaceActions,
  type RaceViewModel,
} from '@shared/raceViewModel';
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
  race: RaceViewModel<string>,
  t: (key: MobileMsgKey, params?: Record<string, string | number>) => string,
): MobileRaceArtifactEntry[] {
  const entries: MobileRaceArtifactEntry[] = [];
  if (race.hasFinalPlan) {
    entries.push({
      kind: 'finalPlan',
      title: `${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`,
      roleLabel: t('raceRoleJudge'),
      icon: '📋',
    });
  }
  if (race.hasSourcePlan) {
    entries.push({
      kind: 'sourcePlan',
      title: t('raceArtifactSourcePlan'),
      icon: '📄',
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
  if (race.hasContextSeed) {
    entries.push({
      kind: 'contextSeed',
      title: race.contextSeedCount ? t('raceSeedReadback', { n: race.contextSeedCount }) : t('raceContextSeedTab'),
      icon: '📋',
    });
  }
  if (race.hasStagedContext) {
    entries.push({
      kind: 'stagedContext',
      title: t('raceStagedContextTab'),
      icon: '📋',
    });
  }
  return entries;
}

type MobileRailArtifactRow =
  | { type: 'single'; entry: MobileRaceArtifactEntry }
  | {
      type: 'racer';
      role: 'racerA' | 'racerB' | 'racerC';
      plan?: MobileRaceArtifactEntry;
      rebuttal?: MobileRaceArtifactEntry;
    };

/** 将移动端产物清单聚合成冷静单行：最终方案置顶，选手方案与反驳合为一行。 */
function groupMobileArtifactRows(entries: readonly MobileRaceArtifactEntry[]): MobileRailArtifactRow[] {
  const byKind = new Map<RemoteRaceArtifactKind, MobileRaceArtifactEntry>();
  for (const e of entries) byKind.set(e.kind, e);
  const rows: MobileRailArtifactRow[] = [];
  const finalPlan = byKind.get('finalPlan');
  if (finalPlan) rows.push({ type: 'single', entry: finalPlan });
  for (const [role, planKind, rebKind] of [
    ['racerA', 'planA', 'rebuttalA'],
    ['racerB', 'planB', 'rebuttalB'],
    ['racerC', 'planC', 'rebuttalC'],
  ] as const) {
    const plan = byKind.get(planKind);
    const rebuttal = byKind.get(rebKind);
    if (plan || rebuttal) rows.push({ type: 'racer', role, plan, rebuttal });
  }
  for (const kind of ['audit', 'preJudgeDetail', 'sourcePlan', 'contextSeed', 'stagedContext'] as const) {
    const entry = byKind.get(kind);
    if (entry) rows.push({ type: 'single', entry });
  }
  return rows;
}

/** 产物类别 → 对应赛马角色映射（RaceStatusPill 与 RacePage 抽屉共用；上下文摘录不归属单一角色）。 */
export function artifactRoleOf(kind: RemoteRaceArtifactKind): RaceRole | undefined {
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
    case 'sourcePlan':
    case 'contextSeed':
    case 'stagedContext':
      return undefined;
  }
}

/** 构造赛马产物引用选区（RaceStatusPill 与 RacePage 共用同一标签口径）。 */
export function buildMobileRaceArtifactSelection(
  race: RaceViewModel<string>,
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

export function findSessionRole(race: RaceViewModel<string> | undefined, sessionId: string): RaceRole | undefined {
  return findSessionRaceRole(race, sessionId);
}

export function activeMobileRace(races: readonly RaceViewModel<string>[] | undefined, sessionId: string): RaceViewModel<string> | undefined {
  return activeRaceViewModelForSession(races ?? [], sessionId, {
    includeRoleSession: true,
    includeDeliveredWithPlan: true,
  });
}

/**
 * 手机端会话赛马行条可见性（单一真源）：
 * `SessionPage` 的 `railSlots`（空壳守卫 / separator）与 `MobileRaceStatusPill` 共用，
 * 被手动隐藏（签名匹配 `raceRailDismissed[sessionId]`）后同步退避；
 * 换代 / 阶段推进 / 状态变化 / `updatedAt` 推进后自动复活。
 */
export function resolveVisibleMobileRace(
  races: readonly RaceViewModel<string>[] | undefined,
  sessionId: string,
  dismissed: string | undefined,
): RaceViewModel<string> | null {
  const race = activeMobileRace(races, sessionId);
  if (!race || isRaceViewModelDismissed(race, dismissed)) return null;
  return race;
}

const EMPTY_VIEW_MODELS: Record<string, RaceViewModel<string>> = {};

/** 订阅 store 中当前会话可见的赛马行条视图模型（已折入手动隐藏记忆）。 */
export function useVisibleMobileRace(sessionId: string): RaceViewModel<string> | null {
  const raceViewModels = useRemoteStore((s) => s.raceViewModels ?? EMPTY_VIEW_MODELS);
  const dismissed = useRaceRailDismissed(sessionId);
  return useMemo(
    () => resolveVisibleMobileRace(Object.values(raceViewModels), sessionId, dismissed),
    [raceViewModels, sessionId, dismissed],
  );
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

export function mobileRaceTone(race: RaceViewModel<string>): MobileRaceTone {
  return MOBILE_TONE_BY_KIND[resolveRaceSurfaceActions(race, { platform: 'mobile' }).pill.kind];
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

export function mobileRaceTitleKey(race: RaceViewModel<string>): MobileRaceTitleKey {
  return MOBILE_TITLE_KEY_BY_KIND[resolveRaceSurfaceActions(race, { platform: 'mobile' }).pill.kind];
}

export function mobileRaceRolesForStage(race: RaceViewModel<string>, stage: RaceStage): RaceRole[] {
  return pitRolesForStageView(race, stage);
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

const MOBILE_DISPLAY_STATUS_KEYS: Record<RaceRoleDisplayStatus, MobileMsgKey> = {
  running: 'racePillRunningShort',
  repairing: 'raceRoleRepairing',
  reauditing: 'raceRoleReauditing',
  pending_review: 'raceRolePendingReview',
  pending_reaudit: 'raceRolePendingReaudit',
  audit_settled: 'raceRoleAuditSettled',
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

const MOBILE_TERMINAL_STATUS_KEYS: Record<RaceTerminalRoleState, MobileMsgKey> = {
  finished: 'racePillFinished',
  stopped: 'raceRoleTerminalStopped',
  skipped: 'raceRoleTerminalSkipped',
  removed: 'raceRoleTerminalSkipped',
};

/** 终态阶段（done）三态展示文案（已冲线 / 已中止 / 未执行），消费 RaceRoleViewModel.terminalRoleState。 */
export function mobileTerminalRoleDisplayText(
  t: (key: MobileMsgKey) => string,
  terminalState: RaceTerminalRoleState,
): string {
  const text = t(MOBILE_TERMINAL_STATUS_KEYS[terminalState]);
  return terminalState === 'finished' ? `${text} 🏁` : text;
}
/** 首页会话卡的赛马状态提示与宿主排序信号：唯一真源 `@shared/sessionActivity`
 *  （契约 202）。本模块只保留原名重导出，旧调用点零破坏。 */
export {
  mobileRaceHintForSession,
  raceHostSignals,
} from '@shared/sessionActivity';
export type { RaceSortSignal } from '@shared/sessionActivity';

const STAGE_KEY: Record<RaceStage, MobileMsgKey> = {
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
export const MOBILE_ROLE_KEYS: Record<RaceRole, MobileMsgKey> = {
  racerA: 'raceRoleRacerA',
  racerB: 'raceRoleRacerB',
  racerC: 'raceRoleRacerC',
  judge: 'raceRoleJudge',
  builder: 'raceRoleBuilder',
  auditor: 'raceRoleAuditor',
  auditor2: 'raceRoleAuditor2',
  auditor3: 'raceRoleAuditor3',
  preJudge: 'raceRolePreJudge',
};

/** 角色徽标短名键（与桌面 `raceRoleShortKey` 同源同值）。**严禁 `t(MOBILE_ROLE_KEYS[r]).slice(-1)`**
 *  —— 中文全名取末字会得到「者」（执行者）/「计」（审计）这类无意义残字
 *  （2026-09-30 用户报障「『者』是啥，显示不全啊」）。 */
export const MOBILE_ROLE_SHORT_KEYS: Record<RaceRole, MobileMsgKey> = {
  racerA: 'raceRoleShortRacerA',
  racerB: 'raceRoleShortRacerB',
  racerC: 'raceRoleShortRacerC',
  judge: 'raceRoleShortJudge',
  builder: 'raceRoleShortBuilder',
  auditor: 'raceRoleShortAuditor',
  auditor2: 'raceRoleShortAuditor2',
  auditor3: 'raceRoleShortAuditor3',
  preJudge: 'raceRoleShortPreJudge',
};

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
    <span className="relative flex h-5 w-5 shrink-0 items-center justify-center" aria-hidden>
      <span className="text-[12px] leading-none select-none">🏇</span>
      {tone === 'error' ? (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-err ring-1 ring-bg-panel" />
      ) : interrupted ? (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-warn ring-1 ring-bg-panel" />
      ) : tone === 'attention' ? (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-accent ring-1 ring-bg-panel" />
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
  const [viewArtifactKind, setViewArtifactKind] = useState<RemoteRaceArtifactKind | null>(null);

  const race = useVisibleMobileRace(sessionId);
  // 隐藏签名 = 关闭那一刻的赛马快照（阶段 / 状态 / updatedAt）；赛马推进后签名变化即自动复活。
  const signature = race?.noticeSignature ?? '';
  // 离场态 / 落库复核 / 撤销 / 卸载与切会话清理全部收口到共享状态机。
  // 异步版：窗口内赛马有进展 / 撤销 / 卸载时 resolve(false)，SwipeRail 不谎报「已隐藏」。
  const {
    dismissing,
    handleDismiss,
    handleUndoDismiss,
  } = useAsyncRailDismiss({
    signature,
    resetKey: sessionId,
    onCommit: (committedKey) => persistRaceRailDismissed(sessionId, committedKey),
    onUndo: () => persistRaceRailDismissed(sessionId, ''),
  });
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
    // 换场（race.id 变化，含赛马消失 → undefined）：关闭产物抽屉。
    // 残留的 viewArtifactKind 会把上一场的产物类别套在新赛马上（抽屉标题按新场
    // artifacts.find 取，类别可能不存在 → 空标题 + 空正文），且抽屉会无故弹开。
    // 展开态由 useRailExpanded 的 raceId 实例键隔离，这里不写用户偏好。
    setViewArtifactKind(null);
  }, [race?.id]);

  const stageTicking = race?.stageClock.running ?? false;
  const elapsedMs = useMonotonicElapsed({
    elapsedMs: race?.stageClock.elapsedMs,
    clockId: race?.stageClock.clockId,
    ticking: stageTicking,
    fallbackBaseMs: race ? stageElapsedMs(race.stats, race.stage) : 0,
    fallbackSinceMs: race?.stageAt,
  });

  // 当前会话在赛马里的角色槽位：hook 必须在 early return 之前无条件执行（React Hook 规则）。
  const currentRole = useMemo(() => (race ? findSessionRole(race, sessionId) : null), [race, sessionId]);
  const isDoneDeliverable = Boolean(race && isTerminalStage(race.stage) && raceHasDoneDeliverable(race));
  const canExpandInline = Boolean(
    race && isDoneDeliverable && !race.needsAttention && !race.error,
  );
  // 展开态是用户交互偏好（默认收起），按赛马实例（race.id）隔离持久化；
  // 不可原地展开 / 离场只是临时抑制，不写偏好。
  const { open, toggle } = useRailExpanded({
    sessionId,
    railId: 'race',
    section: 'artifacts',
    instanceKey: race?.id,
    canExpand: canExpandInline,
    suppressed: dismissing,
  });
  const artifacts = useMemo(
    () => (race && canExpandInline ? getMobileRaceArtifactEntries(race, t) : []),
    [race, canExpandInline, t],
  );
  const artifactRows = useMemo(() => groupMobileArtifactRows(artifacts), [artifacts]);
  const [quoteMenu, setQuoteMenu] = useState<{
    role: 'racerA' | 'racerB' | 'racerC';
    plan: MobileRaceArtifactEntry;
    rebuttal: MobileRaceArtifactEntry;
    rect: DOMRect;
  } | null>(null);
  const quoteMenuRef = useRef<HTMLDivElement | null>(null);
  // 折叠态或切场后收起浮层菜单。
  useEffect(() => {
    if (!open) setQuoteMenu(null);
  }, [open, race?.id]);
  useEffect(() => {
    if (!quoteMenu) return;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Node | null;
      if (target && quoteMenuRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('[data-mobile-race-quote-trigger]')) return;
      setQuoteMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setQuoteMenu(null);
    };
    const close = (): void => setQuoteMenu(null);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [quoteMenu]);
  // 一键继续的在途态：同 hook 规则，必须在 `if (!race) return null` 之前声明。
  const [resuming, setResuming] = useState(false);

  if (!race) return null;

  const handleQuote = (text: string, title: string, quotedKind?: RemoteRaceArtifactKind) => {
    const k = quotedKind ?? viewArtifactKind ?? 'finalPlan';
    const sel = buildMobileRaceArtifactSelection(race, k, text, t, title);
    useRemoteStore.getState().addDraftSelection(sessionId, sel);
    showToast(t('raceQuotedToChat'));
  };

  const surface = resolveRaceSurfaceActions(race, { platform: 'mobile' });
  const tone = MOBILE_TONE_BY_KIND[surface.pill.kind];
  const titleKey = MOBILE_TITLE_KEY_BY_KIND[surface.pill.kind];
  const stageLabel = currentRole
    ? t('raceRoleSessionBanner', { role: t(MOBILE_ROLE_KEYS[currentRole]) })
    : tone === 'error'
      ? t(titleKey)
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
                ? race.hasFinalPlan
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
    toggle();
  };

  const handleQuoteKind = (kind: RemoteRaceArtifactKind, itemTitle: string): void => {
    const key = raceArtifactCacheKey(race.id, kind);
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

  // 一键继续：契约 94 平台刻意差异 —— 手机端错误态下独立「继续」按钮仍保留可点（surface.pill.showIndependentResume）。
  const canResumeDirectly = surface.pill.showIndependentResume;
  const handleResume = (): void => {
    if (resuming) return;
    haptics.impact('light');
    setResuming(true);
    void resumeRace(race.id)
      .then(() => showToast(t('racePageResume')))
      .catch((err) => showToast(rpcErrorMessage(err, t('raceDecisionError'))))
      .finally(() => setResuming(false));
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
      <RailHeaderRow
        icon={
          <RaceHorseOrbitIcon
            running={tone === 'running' && !race.interrupted}
            tone={tone}
            interrupted={!!race.interrupted}
          />
        }
        iconClassName="relative overflow-visible"
        title={race.prompt}
        titleClassName="min-w-0 flex-1 truncate text-[12px] text-ink"
        trailing={
          <>
            <span
              className="shrink-0 text-[11px] font-medium"
              style={{
                color:
                  tone === 'error'
                    ? 'var(--err)'
                    : race.interrupted
                      ? 'var(--warn)'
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
          </>
        }
        actions={
          (currentRole && race.parentSessionId) || canResumeDirectly ? (
            <>
              {currentRole && race.parentSessionId && (
                <button
                  type="button"
                  aria-label={t('racePillBackToHost')}
                  onClick={handleBackToHost}
                  className="flex h-5 shrink-0 items-center gap-0.5 rounded px-1 text-[10px] active:bg-bg-hover"
                  style={{ color: 'var(--ink-faint)', border: '1px solid var(--line)' }}
                >
                  <ArrowLeft size={11} />
                  <span>{t('racePillBackToHost')}</span>
                </button>
              )}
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
            </>
          ) : undefined
        }
        expanded={canExpandInline ? open : undefined}
        onClick={canExpandInline ? handleRowClick : handleOpenRace}
      />

      {/* 原地展开：仅「正常完赛且已交付最终方案」开放（未完赛整行直达赛马页，契约 576），
          使用 collapsible 机制 */}
      {canExpandInline && (
        <div className={`collapsible ${open ? 'open' : ''}`}>
          <div>
            <div className="space-y-0.5 px-2.5 pb-1.5 pt-1 border-t" style={{ borderColor: 'color-mix(in srgb, var(--line) 40%, transparent)' }}>
              <div className="space-y-0.5">
                {artifactRows.map((row) => {
                  if (row.type === 'racer') {
                    const cfg = race.roles[row.role];
                    const primary = row.plan ?? row.rebuttal!;
                    const hasBoth = Boolean(row.plan && row.rebuttal);
                    const menuOpen = quoteMenu?.role === row.role;
                    return (
                      <div
                        key={row.role}
                        data-mobile-race-artifact-row={row.role}
                        className="flex min-h-[32px] items-center gap-2 rounded-lg px-2 py-1 text-[11.5px]"
                      >
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            haptics.impact('light');
                            setViewArtifactKind(primary.kind);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left active:opacity-75"
                        >
                          <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                            {cfg ? (
                              <EngineIcon engine={cfg.engine} size={13} />
                            ) : (
                              <FileText size={13} className="text-ink-soft" />
                            )}
                          </span>
                          <span className="truncate font-medium text-ink">
                            {t(MOBILE_ROLE_KEYS[row.role])}
                          </span>
                        </button>
                        <div className="flex shrink-0 items-center gap-1">
                          <div className="flex shrink-0 items-center gap-0.5">
                            {row.plan && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  haptics.impact('light');
                                  setViewArtifactKind(row.plan!.kind);
                                }}
                                className="inline-flex h-6 items-center rounded px-1.5 text-[11px] text-ink-soft transition active:bg-bg-hover active:scale-95"
                              >
                                {t('raceArtifactPlanShort')}
                              </button>
                            )}
                            {row.rebuttal && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  haptics.impact('light');
                                  setViewArtifactKind(row.rebuttal!.kind);
                                }}
                                className="inline-flex h-6 items-center rounded px-1.5 text-[11px] text-ink-soft transition active:bg-bg-hover active:scale-95"
                              >
                                {t('raceArtifactRebuttalShort')}
                              </button>
                            )}
                          </div>
                          <div className="w-[54px] shrink-0">
                            {hasBoth ? (
                              <button
                                type="button"
                                data-mobile-race-quote-trigger={row.role}
                                aria-haspopup="menu"
                                aria-expanded={menuOpen}
                                aria-label={t('raceQuoteToChat')}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  haptics.impact('light');
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  setQuoteMenu((prev) =>
                                    prev?.role === row.role
                                      ? null
                                      : { role: row.role, plan: row.plan!, rebuttal: row.rebuttal!, rect },
                                  );
                                }}
                                className="inline-flex h-6 w-full items-center justify-center gap-0.5 rounded px-1.5 text-[11px] text-ink-soft transition active:bg-bg-hover active:scale-95"
                                style={menuOpen ? { background: 'var(--bg-hover)' } : undefined}
                              >
                                <span>{t('raceQuoteShort')}</span>
                                <ChevronDown size={11} className="shrink-0 opacity-75" />
                              </button>
                            ) : (
                              <button
                                type="button"
                                aria-label={t('raceQuoteToChat')}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  haptics.impact('light');
                                  handleQuoteKind(primary.kind, primary.title);
                                }}
                                className="inline-flex h-6 w-full items-center justify-center gap-1 rounded px-1.5 text-[11px] text-ink-soft transition active:bg-bg-hover active:scale-95"
                              >
                                <MessageSquarePlus size={11} className="shrink-0" />
                                <span>{t('raceQuoteShort')}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  }

                  const a = row.entry;
                  const isHero = a.kind === 'finalPlan';
                  const leadIcon =
                    a.kind === 'finalPlan' ? (
                      <FileCheck2 size={13} className="text-accent" />
                    ) : a.kind === 'audit' ? (
                      race.audit?.passed ? (
                        <ShieldCheck size={13} className="text-ok" />
                      ) : (
                        <ShieldAlert size={13} className="text-err" />
                      )
                    ) : a.kind === 'preJudgeDetail' ? (
                      <Scale size={13} className="text-ink-soft" />
                    ) : a.kind === 'sourcePlan' ? (
                      <FileCode2 size={13} className="text-ink-soft" />
                    ) : (
                      <FileText size={13} className="text-ink-soft" />
                    );
                  return (
                    <div
                      key={a.kind}
                      data-mobile-race-artifact-row={a.kind}
                      className="flex min-h-[32px] items-center gap-2 rounded-lg px-2 py-1 text-[11.5px]"
                      style={
                        isHero
                          ? { background: 'color-mix(in srgb, var(--accent) 7%, transparent)' }
                          : undefined
                      }
                    >
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          haptics.impact('light');
                          setViewArtifactKind(a.kind);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left active:opacity-75"
                      >
                        <span className="flex h-4 w-4 shrink-0 items-center justify-center">{leadIcon}</span>
                        <span className={`shrink-0 truncate text-ink ${isHero ? 'font-semibold' : 'font-medium'}`}>
                          {a.title}
                        </span>
                        {a.kind === 'finalPlan' && a.roleLabel && (
                          <span className="min-w-0 truncate text-[10.5px] text-ink-faint">{a.roleLabel}</span>
                        )}
                        {a.kind === 'audit' && race.audit && (
                          <span
                            className="min-w-0 truncate text-[10.5px]"
                            style={{ color: race.audit.passed ? 'var(--ok)' : 'var(--err)' }}
                          >
                            {race.audit.passed ? t('raceResultAuditPassed') : t('raceResultAuditFailed')}
                          </span>
                        )}
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            haptics.impact('light');
                            setViewArtifactKind(a.kind);
                          }}
                          className="inline-flex h-6 shrink-0 items-center rounded px-1.5 text-[11px] text-ink-soft transition active:bg-bg-hover active:scale-95"
                        >
                          {t('raceArtifactView')}
                        </button>
                        <div className="w-[54px] shrink-0">
                          <button
                            type="button"
                            aria-label={t('raceQuoteToChat')}
                            onClick={(e) => {
                              e.stopPropagation();
                              haptics.impact('light');
                              handleQuoteKind(a.kind, a.title);
                            }}
                            className={`inline-flex h-6 w-full items-center justify-center gap-1 rounded px-1.5 text-[11px] transition active:scale-95 ${
                              isHero ? 'font-medium text-accent' : 'text-ink-soft active:bg-bg-hover'
                            }`}
                            style={
                              isHero
                                ? { background: 'color-mix(in srgb, var(--accent) 12%, transparent)' }
                                : undefined
                            }
                          >
                            <MessageSquarePlus size={11} className="shrink-0" />
                            <span>{t('raceQuoteShort')}</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              {/* 展开区底部保留「打开赛马视图」通栏入口 */}
              <button
                type="button"
                onClick={handleOpenRace}
                className="flex w-full items-center justify-between rounded-lg px-2 py-2 text-[11px] font-medium text-ink-soft transition active:opacity-70"
              >
                <span>{t('racePillOpen')}</span>
                <RailChevron className="shrink-0 text-ink-faint" />
              </button>
            </div>
          </div>
        </div>
      )}
      </SwipeRail>

      {quoteMenu &&
        createPortal(
          <div
            ref={quoteMenuRef}
            role="menu"
            data-mobile-race-quote-menu={quoteMenu.role}
            className={`fixed ${MOBILE_Z_CLASS.highSheet} min-w-[116px] rounded-lg border border-line bg-bg p-1 shadow-lg`}
            style={{
              right: Math.max(8, window.innerWidth - quoteMenu.rect.right),
              ...(window.innerHeight - quoteMenu.rect.bottom < 88
                ? { bottom: window.innerHeight - quoteMenu.rect.top + 4 }
                : { top: quoteMenu.rect.bottom + 4 }),
            }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                haptics.impact('light');
                handleQuoteKind(quoteMenu.plan.kind, quoteMenu.plan.title);
                setQuoteMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[12px] text-ink-soft active:bg-bg-hover"
            >
              <MessageSquarePlus size={12} className="shrink-0 opacity-75" />
              <span>{t('raceQuotePlan')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                haptics.impact('light');
                handleQuoteKind(quoteMenu.rebuttal.kind, quoteMenu.rebuttal.title);
                setQuoteMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[12px] text-ink-soft active:bg-bg-hover"
            >
              <MessageSquarePlus size={12} className="shrink-0 opacity-75" />
              <span>{t('raceQuoteRebuttal')}</span>
            </button>
          </div>,
          document.body,
        )}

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
          roleConfig={(() => {
            const artRole = viewArtifactKind ? artifactRoleOf(viewArtifactKind) : undefined;
            return artRole ? race.roles[artRole] : undefined;
          })()}
          onQuote={handleQuote}
          onClose={() => setViewArtifactKind(null)}
          onOpenFile={onOpenFile}
        />
      )}
    </RailShell>
  );
}
