/**
 * RaceStatusPill — 输入框上方的赛马状态横条（TopRails 同款，比输入框小一点）。
 *
 * 交互分流（桌面端兼顾大热区进入与成员态原地预览）：
 * - 未完赛 / 需处理态：主行点击直接进入赛马视图（不显示左侧 > 箭头，也不再用 20px ↗ 小图标）；
 *   右侧 `[A][B][C]` 成员芯片组本身是可点按钮，点击原地展开/折叠成员态势网格；
 * - 正常完赛且有最终方案：主行（含标题后 > 箭头）点击原地展开产物清单，并在展开区底部
 *   提供通栏「打开赛马视图」入口。
 *
 * 与 RaceToggle 的关系：RaceToggle 仍是工具栏里的常驻入口；本组件只在
 * 「当前会话有未完成赛马 / 需处理 / 已交付最终方案」时提供阶段态势与快捷入口。
 * 数据源/状态判定走主进程下发的 `RaceViewModel` + `@shared/raceViewModel#resolveRaceSurfaceActions`
 * + `@shared/raceRoleState#resolveRaceRoleDisplayStatus`（与手机端、赛马页同一真源），
 * 桌面 pill 仅做只读视图投影与事件派发。
 */

import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Eye, MessageSquarePlus } from 'lucide-react';

import type { RacePillActionKind, RacePillKind } from '@shared/raceView';
import {
  activeAuditorRoles,
  currentAuditReportRound,
  isAuditorRole,
  resolveAuditRoleLabels,
} from '@shared/raceAuditRoles';
import { resolveRaceRoleDisplayStatus, type RaceRoleDisplayStatus } from '@shared/raceRoleState';
import {
  activeRaceViewModelForSession,
  isRaceViewModelDismissed,
  raceHasDoneDeliverable,
  raceViewModelsForSession,
  resolveRaceStageElapsedMs,
  resolveRaceSurfaceActions,
  type RaceViewModel,
  type RaceViewRoleConfig,
} from '@shared/raceViewModel';
import type { EngineId, RaceArtifactSelection } from '@shared/types';

import { useEngineCatalogs, useEngineModelLabel } from '../../hooks/useEngineCatalogs';
import { useRailExpanded } from '../../hooks/useRailExpanded';
import { raceDisplayStatusKey, raceRoleKey, raceRoleShortKey, raceStageKey, useT, type MsgKey, type TParams } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { persistRaceRailDismissed, useRaceRailDismissed } from '../../store/raceRailDismiss';
import { useRaceStore } from '../../store/raceStore';
import { BrandSpinner } from '../brand';
import { CollapsibleGroup } from '../CollapsibleGroup';
import { EngineIcon } from '../EngineIcon';
import { RaceHorse } from '../RaceHorse';
import { RailHeaderRow, RailLeadIcon, RailRow } from '../railRow';
import { Tip } from '../Tip';
import { fmtElapsed } from '@shared/format';
import ArtifactZoom, { formatRaceRoleSubtitle } from './ArtifactZoom';
import type { RaceChipStatus } from './RacePitWall';
export type RacePillTone = 'running' | 'attention' | 'error' | 'done';

/** 与 RaceToggle 同口径：属于当前会话（宿主或任一角色会话）的赛马。 */
export function racesForComposer(races: readonly RaceViewModel[], sessionId: string): RaceViewModel[] {
  return raceViewModelsForSession(races, sessionId);
}

/** 取最近一场「未完成且已越过 config」的赛马（优先运行中，其次待处理/完赛带方案）。 */
export function activeComposerRace(races: readonly RaceViewModel[], sessionId: string): RaceViewModel | undefined {
  return activeRaceViewModelForSession(races, sessionId, { includeDeliveredWithPlan: true });
}

/**
 * 桌面端 Composer 上方赛马行条可见性 + 隐藏签名（单一真源）：
 * `Composer.TopRails` 用它判槽位空壳，`RaceStatusPill` 用它渲染并提交隐藏签名。
 */
export function useComposerRaceRail(sessionId: string): { race: RaceViewModel; signature: string } | null {
  const races = useRaceStore((s) => s.races);
  const dismissed = useRaceRailDismissed(sessionId);
  return useMemo(() => {
    const active = activeComposerRace(Object.values(races), sessionId);
    if (!active) return null;
    if (isRaceViewModelDismissed(active, dismissed)) return null;
    return { race: active, signature: active.noticeSignature };
  }, [races, dismissed, sessionId]);
}

/** pill 色调：error > 待人工（中断/待决策/待定稿/终态未交付） > 运行中。 */
const PILL_TONE_BY_KIND: Record<RacePillKind, RacePillTone> = {
  running: 'running',
  decision: 'attention',
  finalize: 'attention',
  interrupted: 'attention',
  undelivered: 'attention',
  error: 'error',
  done: 'done',
};

export function pillToneForRace(race: RaceViewModel): RacePillTone {
  return PILL_TONE_BY_KIND[resolveRaceSurfaceActions(race, { platform: 'desktop' }).pill.kind];
}

export type RacePillTitleKey =
  | 'raceStatusRunning'
  | 'raceStatusDecision'
  | 'raceStatusFinalize'
  | 'raceStatusInterrupted'
  | 'raceStatusUndelivered'
  | 'raceStatusError'
  | 'raceStatusDone';

const PILL_TITLE_KEY_BY_KIND: Record<RacePillKind, RacePillTitleKey> = {
  running: 'raceStatusRunning',
  decision: 'raceStatusDecision',
  finalize: 'raceStatusFinalize',
  interrupted: 'raceStatusInterrupted',
  // 终态未交付：必须与「已结束」区分（旧实现用一句 raceDoneEnded 吞掉了它）。
  undelivered: 'raceStatusUndelivered',
  error: 'raceStatusError',
  done: 'raceStatusDone',
};

/** 标题键选择（纯函数，供单测）。 */
export function pillTitleKeyForRace(race: RaceViewModel): RacePillTitleKey {
  return PILL_TITLE_KEY_BY_KIND[resolveRaceSurfaceActions(race, { platform: 'desktop' }).pill.kind];
}

export type RacePillActionKey =
  | 'raceStatusActionDecision'
  | 'raceStatusActionFinalize'
  | 'raceStatusActionResume'
  | 'raceStatusActionRelease'
  | 'raceStatusActionError'
  | 'raceStatusActionOpen';

const PILL_ACTION_KEY_BY_ACTION: Record<RacePillActionKind, RacePillActionKey> = {
  decision: 'raceStatusActionDecision',
  finalize: 'raceStatusActionFinalize',
  resume: 'raceStatusActionResume',
  release: 'raceStatusActionRelease',
  error: 'raceStatusActionError',
  open: 'raceStatusActionOpen',
};

/** 右侧 icon-only 按钮的 tooltip 文案键。 */
export function pillActionKeyForRace(race: RaceViewModel): RacePillActionKey {
  return PILL_ACTION_KEY_BY_ACTION[resolveRaceSurfaceActions(race, { platform: 'desktop' }).pill.primaryAction];
}

export type RacePillShortActionKey =
  | 'raceStatusGoDecision'
  | 'raceStatusGoFinalize'
  | 'raceStatusGoResume'
  | 'raceStatusGoRelease'
  | 'raceStatusGoError';

const PILL_SHORT_ACTION_KEY_BY_ACTION: Record<RacePillActionKind, RacePillShortActionKey | undefined> = {
  decision: 'raceStatusGoDecision',
  finalize: 'raceStatusGoFinalize',
  resume: 'raceStatusGoResume',
  release: 'raceStatusGoRelease',
  error: 'raceStatusGoError',
  open: undefined,
};

export function pillShortActionKeyForRace(race: RaceViewModel): RacePillShortActionKey | undefined {
  const shortAction = resolveRaceSurfaceActions(race, { platform: 'desktop' }).pill.shortAction;
  return shortAction ? PILL_SHORT_ACTION_KEY_BY_ACTION[shortAction] : undefined;
}

/** 整场赛马状态指示器：进行中用 loading 图标，打断/错误用状态圆点，完赛用绿色冲线点/旗标。 */
function PillToneIcon({ tone }: { tone: RacePillTone }): JSX.Element {
  if (tone === 'running') {
    return <BrandSpinner size={12} />;
  }
  if (tone === 'done') {
    return <FinishFlag size={12} className="text-ok" />;
  }
  if (tone === 'error') {
    return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-err" />;
  }
  return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />;
}

export interface RaceArtifactEntry {
  kind: 'finalPlan' | 'sourcePlan' | 'planA' | 'planB' | 'planC' | 'rebuttalA' | 'rebuttalB' | 'rebuttalC' | 'preJudge' | 'audit';
  title: string;
  roleLabel?: string;
  text: string;
  icon: string;
}

/** 提取赛马当前所有已产出的各环节正文条目。 */
export function getRaceArtifactEntries(race: RaceViewModel, t: (key: MsgKey, params?: TParams) => string): RaceArtifactEntry[] {
  const entries: RaceArtifactEntry[] = [];
  const bodies = race.bodies;
  const art = bodies?.artifacts;
  if (bodies?.finalPlan) {
    entries.push({
      kind: 'finalPlan',
      title: `${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`,
      roleLabel: t('raceRoleJudge'),
      text: bodies.finalPlan,
      icon: '📋',
    });
  }
  if (bodies?.sourcePlan) {
    entries.push({
      kind: 'sourcePlan',
      title: t('raceArtifactSourcePlan'),
      text: bodies.sourcePlan,
      icon: '📄',
    });
  }
  if (art?.planA) {
    entries.push({
      kind: 'planA',
      title: t('raceZoomPlanTitle', { letter: 'A' }),
      roleLabel: race.roles.racerA ? `${race.roles.racerA.engine}` : undefined,
      text: art.planA,
      icon: '🏎️',
    });
  }
  if (art?.planB) {
    entries.push({
      kind: 'planB',
      title: t('raceZoomPlanTitle', { letter: 'B' }),
      roleLabel: race.roles.racerB ? `${race.roles.racerB.engine}` : undefined,
      text: art.planB,
      icon: '🏎️',
    });
  }
  if (art?.planC && race.roles?.racerC) {
    entries.push({
      kind: 'planC',
      title: t('raceZoomPlanTitle', { letter: 'C' }),
      roleLabel: `${race.roles.racerC.engine}`,
      text: art.planC,
      icon: '🏎️',
    });
  }
  if (art?.rebuttalA) {
    entries.push({
      kind: 'rebuttalA',
      title: t('raceZoomRebuttalTitle', { letter: 'A' }),
      roleLabel: t('raceRoleRacerA'),
      text: art.rebuttalA,
      icon: '⚔️',
    });
  }
  if (art?.rebuttalB) {
    entries.push({
      kind: 'rebuttalB',
      title: t('raceZoomRebuttalTitle', { letter: 'B' }),
      roleLabel: t('raceRoleRacerB'),
      text: art.rebuttalB,
      icon: '⚔️',
    });
  }
  // 三选手赛马的 C 位反驳（rebutKeyOf 产出 rebuttalC）：漏登会让 C 的反驳在
  // Rail 看不到、引用不了。守卫与 planC 同构（C 选手在场才有意义）。
  if (art?.rebuttalC && race.roles?.racerC) {
    entries.push({
      kind: 'rebuttalC',
      title: t('raceZoomRebuttalTitle', { letter: 'C' }),
      roleLabel: t('raceRoleRacerC'),
      text: art.rebuttalC,
      icon: '⚔️',
    });
  }
  if (race.audit && (bodies?.auditBody || race.audit.issues.length > 0)) {
    // 与上行准入同口径（||）：body 为空串时视为无正文，回落 issues 列表，
    // 防止空审计正文入列（?? 只处理 null/undefined，吞不掉 ''）。
    const auditText = bodies?.auditBody || race.audit.issues.map((i) => `- ${i}`).join('\n\n');
    entries.push({
      kind: 'audit',
      title: t('raceStageAuditing'),
      roleLabel: race.audit.passed ? t('raceResultAuditPassed') : t('raceResultAuditFailed'),
      text: auditText,
      icon: '🛡️',
    });
  }
  if (race.preJudgeRecommendation && (bodies?.preJudgeDetail || race.preJudgeRecommendation.summary)) {
    entries.push({
      kind: 'preJudge',
      title: t('racePreJudgeDetailTitle'),
      roleLabel: race.preJudgeRecommendation.summary,
      text: bodies?.preJudgeDetail || race.preJudgeRecommendation.summary,
      icon: '⚖️',
    });
  }
  return entries;
}

/** 冲线旗（Checkered Finish Flag）图标：赛马冲线状态专用。 */
export function FinishFlag({ size = 12, className = '' }: { size?: number; className?: string }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`shrink-0 ${className}`}
    >
      <line x1="2.5" y1="1.5" x2="2.5" y2="14.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path
        d="M2.5 2 C5.5 1 8 3 13.5 2 V8.5 C8 9.5 5.5 7.5 2.5 8.5 Z"
        fill="currentColor"
        fillOpacity="0.2"
        stroke="currentColor"
        strokeWidth="1"
        strokeLinejoin="round"
      />
      <path d="M2.5 2 C4.5 1.5 6 2.2 8 2 V5.25 C6 5.45 4.5 4.75 2.5 5.25 Z" fill="currentColor" />
      <path d="M8 5.25 C10 5.45 11.5 4.75 13.5 5.25 V8.5 C11.5 8.7 10 8 8 8.5 Z" fill="currentColor" />
    </svg>
  );
}

/** 每秒走针；仅在 race 活跃时启动。 */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/** 成员状态指示器：进行中用**静态色点**，已完成/冲线用冲线旗图标，停止与等待用圆点。
 *
 *  **进行中严禁再用第二个 loading**（2026-09-30 用户报障「rail 行怎么两个 loading」）：
 *  本行左侧的 `PillToneIcon` 已经表达了「整场在跑」，成员 chip 再转一个圈就是同一
 *  事实的第二份动画（三选手竞速时更会变成 1+3 个）。成员位改用**静态 accent 点**
 *  表达「该成员进行中」—— 语义不丢（旁边还有「进行中」文字与实时活动行），动画
 *  只留一个。 */
function PillStatusIcon({
  status,
  displayStatus,
  terminalState,
  mode,
}: {
  status: RaceChipStatus;
  displayStatus?: RaceRoleDisplayStatus;
  terminalState?: import('@shared/raceViewModel').RaceTerminalRoleState;
  mode: 'mini' | 'row';
}): JSX.Element | null {
  if (terminalState === 'skipped') {
    return null;
  }
  if (terminalState === 'stopped') {
    return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />;
  }
  if (terminalState === 'finished') {
    return <FinishFlag size={mode === 'mini' ? 10 : 12} className="text-accent" />;
  }
  if (status === 'running') {
    return <span className={`shrink-0 rounded-full bg-accent ${mode === 'mini' ? 'h-1.5 w-1.5' : 'h-2 w-2'}`} />;
  }
  if (status === 'done' || (status === 'finished' && (displayStatus ?? 'finished') === 'finished')) {
    return <FinishFlag size={mode === 'mini' ? 10 : 12} className="text-accent" />;
  }
  if (status === 'stopped') {
    return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />;
  }
  return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-line" />;
}

/** 产物摘要行：压平空白后超 50 字才截断加省略号（短文本不挂假省略）。 */
function artifactSummaryPreview(text: string): string {
  const flat = text.replace(/\s+/g, ' ');
  return flat.length > 50 ? `${flat.slice(0, 50)}…` : flat;
}

/** 产物对应的角色配置与预投影展示名，用于放大弹窗头部展示引擎/模型/思考档。 */
function roleForArtifactKind(
  race: RaceViewModel,
  kind: RaceArtifactEntry['kind'],
): { cfg: RaceViewRoleConfig | undefined; displayModelLabel: string | undefined } {
  switch (kind) {
    case 'planA':
    case 'rebuttalA':
      return { cfg: race.roles.racerA, displayModelLabel: race.roleViews.racerA?.displayModelLabel };
    case 'planB':
    case 'rebuttalB':
      return { cfg: race.roles.racerB, displayModelLabel: race.roleViews.racerB?.displayModelLabel };
    case 'planC':
    case 'rebuttalC':
      return { cfg: race.roles.racerC, displayModelLabel: race.roleViews.racerC?.displayModelLabel };
    case 'finalPlan':
      return { cfg: race.roles.judge, displayModelLabel: race.roleViews.judge?.displayModelLabel };
    case 'preJudge': {
      const role = race.roles.preJudge ? 'preJudge' : 'judge';
      return { cfg: race.roles[role], displayModelLabel: race.roleViews[role]?.displayModelLabel };
    }
    case 'audit':
      return { cfg: race.roles.auditor, displayModelLabel: race.roleViews.auditor?.displayModelLabel };
    default:
      return { cfg: undefined, displayModelLabel: undefined };
  }
}

export default function RaceStatusPill({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const visible = useComposerRaceRail(sessionId);
  const openRace = useRaceStore((s) => s.openRace);
  const resumeRaceById = useRaceStore((s) => s.resumeRaceById);

  const race = visible?.race;
  const signature = visible?.signature ?? '';
  // 产物清单与成员态势是两块独立布尔（不同 section）；换场用 race.id 实例守卫，
  // 不继承上一场的展开态。
  // 「继续」在途态：按钮从「纯导航」变成「真动作」后，连点不再无害 —— 必须在
  // early return 之前声明（React Hook 规则），并与手机端同款禁用。
  const [resuming, setResuming] = useState(false);
  const [zoomedArtifact, setZoomedArtifact] = useState<RaceArtifactEntry | null>(null);
  const error = race?.error;
  const isDone = race?.stage === 'done';
  const isDoneDeliverable = Boolean(race && isDone && raceHasDoneDeliverable(race));
  // 原地整行展开仅保留给「正常完赛且有可展开产物（含最终方案或审修报告）」；未完赛与需人工处理的终态一律整行直达赛马页。
  const canExpandInline = Boolean(race && isDoneDeliverable && !race.needsAttention && !error);
  const roles = race?.pitRoles ?? [];
  const canExpand = canExpandInline || Boolean(race && (!isDone || !canExpandInline) && roles.length > 0);
  const { open, toggle } = useRailExpanded({
    sessionId,
    railId: 'race',
    section: canExpandInline ? 'artifacts' : 'members',
    instanceKey: race?.id,
    canExpand,
  });
  // 展开产物/打开放大弹窗时按需懒加载本场引擎目录（折叠态保持零拉取）。
  const raceEngines = useMemo(
    () => [...new Set(Object.values(race?.roles ?? {}).map((r) => r?.engine).filter((e): e is EngineId => Boolean(e)))],
    [race?.roles],
  );
  useEngineCatalogs(Boolean(race && (open || zoomedArtifact) && raceEngines.length > 0), raceEngines);
  const artifacts = useMemo(
    () => (race && canExpandInline ? getRaceArtifactEntries(race, t) : []),
    [race, canExpandInline, t],
  );

  // 走针只在权威 stageClock.running 时启动（等人工/无在飞回合停表）。
  const now = useNow(race != null && race.stageClock.running && race.stageClock.startedAt != null);
  if (!race) return null;

  const surface = resolveRaceSurfaceActions(race, { platform: 'desktop' });
  const tone = PILL_TONE_BY_KIND[surface.pill.kind];
  const titleKey = PILL_TITLE_KEY_BY_KIND[surface.pill.kind];
  const shortActionKey = surface.pill.shortAction ? PILL_SHORT_ACTION_KEY_BY_ACTION[surface.pill.shortAction] : undefined;
  const title =
    // 仅正常完赛才以「最终方案 vN」作标题；无方案的审修场次显示「赛马 · 已完成」避免拼出伪标题。
    isDone && titleKey === 'raceStatusDone'
      ? race.hasFinalPlan
        ? `${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`
        : t('raceStatusDone')
      : titleKey === 'raceStatusRunning' || titleKey === 'raceStatusInterrupted'
      ? t(titleKey, { stage: t(raceStageKey(race.stage, Boolean(race.roles?.racerC))) })
      : t(titleKey);
  const elapsedMs = resolveRaceStageElapsedMs(race, race.stage, now);
  const elapsed = elapsedMs > 0 ? fmtElapsed(elapsedMs) : null;

  const memberRows = race.pitRoles.map((role) => {
    const rv = race.roleViews[role];
    const terminalState = isDone ? rv?.terminalRoleState : undefined;
    const status = (rv?.memberStatus ?? (race.sessions[role] ? 'stopped' : 'waiting')) as RaceChipStatus;
    const displayStatus = resolveRaceRoleDisplayStatus({
      role,
      stage: race.stage,
      repairRound: race.repairRound,
      status: status === 'done' ? 'finished' : status,
    });
    return {
      role,
      status,
      displayStatus,
      terminalState,
      activity: terminalState === 'skipped' ? null : (rv?.activity ?? null),
    };
  });
  const lang = useChatStore.getState().settings?.language ?? 'zh';
  const presets = useChatStore.getState().settings?.race?.auditRolePresets;
  const activeAuditors = activeAuditorRoles(race);
  const auditLabels = resolveAuditRoleLabels(activeAuditors, race.auditRoleBindings, lang, presets);
  const multiAuditor = activeAuditors.length > 1;
  const auditorMemberRows = memberRows.filter((m) => isAuditorRole(m.role));
  const collapsedChips: Array<{
    key: string;
    label: string;
    status: RaceChipStatus;
    displayStatus: RaceRoleDisplayStatus;
    terminalState?: import('@shared/raceViewModel').RaceTerminalRoleState;
  }> = [];
  let pushedMultiAuditChip = false;
  for (const m of memberRows) {
    if (multiAuditor && isAuditorRole(m.role)) {
      if (pushedMultiAuditChip) continue;
      pushedMultiAuditChip = true;
      const total = race.auditActiveCount ?? activeAuditors.length;
      const settled = race.auditSettledCount ?? 0;
      const anyStopped = auditorMemberRows.some((x) => x.status === 'stopped' || x.terminalState === 'stopped');
      const allDone = total > 0 && settled >= total;
      const label =
        race.stage === 'auditing'
          ? t('raceAuditProgressChip', { m: settled, n: total })
          : t('raceAuditCountChip', { n: total });
      collapsedChips.push({
        key: 'auditors-collapsed',
        label,
        status: anyStopped ? 'stopped' : allDone ? 'done' : auditorMemberRows.some((x) => x.status === 'running') ? 'running' : 'waiting',
        displayStatus: allDone ? 'finished' : 'running',
      });
      continue;
    }
    collapsedChips.push({
      key: m.role,
      label: t(raceRoleShortKey(m.role)),
      status: m.status,
      displayStatus: m.displayStatus,
      terminalState: m.terminalState,
    });
  }
  const goRace = (): void => {
    openRace(race.id);
  };

  const handleQuoteArtifact = (entry: RaceArtifactEntry): void => {
    const sel: RaceArtifactSelection = {
      id: `race-sel-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: 'race_artifact',
      raceId: race.id,
      artifactKind: entry.kind,
      ...(entry.kind === 'audit' ? { round: currentAuditReportRound(race) } : {}),
      title: entry.title,
      roleLabel: entry.roleLabel,
      text: entry.text,
    };
    useChatStore.getState().addSelection(sessionId, sel);
  };
  const canResumeDirectly = shortActionKey === 'raceStatusGoResume' && surface.topbar.showResume;
  const handleShortAction = (): void => {
    if (canResumeDirectly) {
      // 在途早退：按钮 disabled={resuming} 只在下一帧生效，同一帧连点仍可能进来；
      // 不早退就会对同一场赛马重复发 resume（编排器虽幂等，但会多烧一次快照刷新）。
      if (resuming) return;
      setResuming(true);
      // 失败不额外弹提示：编排器 safe() 会 emit race.error，本横条读
      // errors[raceId] 自动降级为「需要处理」档（既有通道，不另起一套）。
      // 必须 catch：store 侧故意把拒绝抛出来（供调用方感知），这里若不接住
      // 就是一条未处理拒绝 —— 纯噪声，反馈已由 errors 横幅承担。
      void resumeRaceById(race.id)
        .catch(() => undefined)
        .finally(() => setResuming(false));
      return;
    }
    goRace();
  };

  const hasMemberToggle = (!isDone || !canExpandInline) && memberRows.length > 0;
  const hasActions = hasMemberToggle || Boolean(shortActionKey);

  return (
    <div className="border-b border-line bg-bg-panel/60">
      {/* 统一网格（设计 1）：左起始 **唯一** 16px 类别图标槽（赛场马 + 状态字形相邻），
          方向箭头紧跟标题/状态字形，动作与耗时贴右缘 R-12。 */}
      <RailHeaderRow
        icon={<RaceHorse size={13} />}
        iconTone="text-accent"
        title={title}
        badge={
          /* 整场状态字形紧贴标题（进行中转轮 / 完赛冲线旗 / 异常圆点）：类别图标不被 loading 覆盖。 */
          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
            <PillToneIcon tone={tone} />
          </span>
        }
        summary={
          <Tip content={race.prompt} side="bottom">
            <span className="min-w-0 max-w-[200px] truncate text-ink-soft">{race.prompt}</span>
          </Tip>
        }
        onClick={canExpandInline ? toggle : goRace}
        expanded={canExpandInline ? open : undefined}
        trail={canExpandInline ? 'chevron' : 'none'}
        actions={
          hasActions ? (
            /* 行内动作簇（恒在指标列左侧）：可点击成员芯片组（原地展开成员态势）+ 短操作 CTA。 */
            <>
              {hasMemberToggle && (
                <Tip content={t('raceStatusMembersToggle')} side="bottom">
                  <button
                    type="button"
                    onClick={toggle}
                    aria-expanded={open}
                    aria-label={t('raceStatusMembersToggle')}
                    data-race-members-toggle=""
                    className={`hidden h-5 min-w-0 shrink items-center gap-1 rounded px-1 transition sm:flex ${
                      open
                        ? 'bg-bg-hover text-ink'
                        : 'hover:bg-bg-hover/80 active:scale-[0.98]'
                    }`}
                  >
                    {collapsedChips.map((m) => (
                      <span
                        key={m.key}
                        className={`flex h-4 shrink-0 items-center gap-1 rounded border border-line bg-bg-input px-1 text-[9.5px] leading-none ${
                          m.terminalState === 'skipped'
                            ? 'text-ink-faint opacity-55'
                            : m.terminalState === 'stopped' || (!m.terminalState && m.status === 'stopped')
                              ? 'text-warn'
                              : m.terminalState === 'finished' || m.status === 'done' || m.displayStatus === 'finished'
                                ? 'text-accent'
                                : 'text-ink-soft'
                        }`}
                      >
                        <PillStatusIcon
                          status={m.status}
                          displayStatus={m.displayStatus}
                          terminalState={m.terminalState}
                          mode="mini"
                        />
                        {m.label}
                      </span>
                    ))}
                    <svg
                      width="8"
                      height="8"
                      viewBox="0 0 8 8"
                      fill="none"
                      aria-hidden="true"
                      className={`ml-0.5 shrink-0 text-ink-faint transition-transform ${open ? 'rotate-180' : ''}`}
                    >
                      <path
                        d="M1 2.5L4 5.5L7 2.5"
                        stroke="currentColor"
                        strokeWidth="1.25"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                </Tip>
              )}
              {shortActionKey && (
                <button
                  type="button"
                  onClick={handleShortAction}
                  disabled={resuming}
                  className="flex h-5 shrink-0 items-center gap-1 rounded bg-accent px-2 text-[10.5px] font-semibold text-white transition hover:opacity-90 active:scale-95 disabled:opacity-60"
                >
                  {resuming && <BrandSpinner size={10} color="#fff" />}
                  {t(shortActionKey)}
                </button>
              )}
            </>
          ) : undefined
        }
        metrics={elapsed ? <span className="text-[11px] text-ink-faint">{elapsed}</span> : undefined}
        dismiss={{
          label: t('raceRailDismissHint'),
          onClick: () => {
            persistRaceRailDismissed(sessionId, signature);
          },
        }}
      />

      {/* 原地展开区：完赛显示产物清单（含底部通栏赛马视图入口），未完赛由芯片组控制显示成员态势 */}
      <CollapsibleGroup expanded={open}>
        <div className={open ? 'border-t border-line/40 pb-2 pt-1.5' : 'pb-2 pt-1.5'}>
          {canExpandInline ? (
            <div className="space-y-1">
              {artifacts.map((a) => (
                <RailRow key={a.kind} className="rounded-md text-ui">
                  <RailLeadIcon>
                    <span className="text-[13px] leading-none">{a.icon}</span>
                  </RailLeadIcon>
                  <span className="shrink-0 text-[12px] font-medium text-ink">{a.title}</span>
                  {a.roleLabel && (
                    <span className="shrink-0 rounded border border-line bg-bg-input px-1.5 py-0.5 text-[9.5px] text-ink-faint">
                      {a.roleLabel}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint/70">
                    {artifactSummaryPreview(a.text)}
                  </span>
                  <button
                    type="button"
                    onClick={() => setZoomedArtifact(a)}
                    className="flex h-5 shrink-0 items-center gap-1 rounded border border-line bg-bg-input px-2 text-[10.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95"
                  >
                    <Eye size={11} />
                    <span>{t('raceArtifactView')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleQuoteArtifact(a)}
                    className="flex h-5 shrink-0 items-center gap-1 rounded bg-accent/10 px-2 text-[10.5px] font-medium text-accent transition hover:bg-accent/20 active:scale-95"
                  >
                    <MessageSquarePlus size={11} />
                    <span>{t('raceQuoteToChat')}</span>
                  </button>
                </RailRow>
              ))}
              <RailRow
                as="button"
                onClick={goRace}
                className="rounded-md text-ui text-ink-soft hover:text-ink"
              >
                <RailLeadIcon>
                  <ArrowUpRight size={12} className="text-ink-faint" />
                </RailLeadIcon>
                <span className="text-[12px] font-medium">{t('raceStatusActionOpen')}</span>
                <span className="min-w-0 flex-1" />
              </RailRow>
            </div>
          ) : (
            <div className="space-y-1">
              {memberRows.map((m) => {
                const cfg = race.roles[m.role];
                const isSkipped = m.terminalState === 'skipped';
                const rowStatusText =
                  m.terminalState === 'finished'
                    ? t('raceTerminalFinished')
                    : m.terminalState === 'stopped'
                      ? t('raceTerminalStopped')
                      : m.terminalState === 'skipped'
                        ? t('raceTerminalSkipped')
                        : m.status === 'done'
                          ? t('raceLaneFinished')
                          : t(raceDisplayStatusKey(m.displayStatus));
                const rowToneCls = isSkipped
                  ? 'text-ink-faint'
                  : m.terminalState === 'stopped' || (!m.terminalState && m.status === 'stopped')
                    ? 'text-warn'
                    : m.terminalState === 'finished'
                      ? 'text-accent'
                      : m.status === 'running'
                        ? 'text-accent font-medium'
                        : 'text-ink-faint';
                return (
                  <RailRow
                    key={m.role}
                    as={isSkipped ? 'div' : 'button'}
                    aria-disabled={isSkipped || undefined}
                    onClick={isSkipped ? undefined : goRace}
                    className={`rounded-md text-ui ${isSkipped ? 'cursor-default opacity-55' : ''}`}
                  >
                    <RailLeadIcon>
                      <PillStatusIcon
                        status={m.status}
                        displayStatus={m.displayStatus}
                        terminalState={m.terminalState}
                        mode="row"
                      />
                    </RailLeadIcon>
                    {cfg && <EngineIcon engine={cfg.engine} size={12} className="shrink-0 text-ink-faint" />}
                    <span className={`shrink-0 text-[12px] font-semibold ${isSkipped ? 'text-ink-faint' : 'text-ink'}`}>
                      {isAuditorRole(m.role) && race.auditRoleBindings?.[m.role]
                        ? auditLabels[m.role]
                        : t(raceRoleKey(m.role))}
                    </span>
                    <span className={`shrink-0 text-[10px] ${rowToneCls}`}>{rowStatusText}</span>
                    <span className="min-w-0 flex-1" />
                    {m.activity && (
                      <span className="hidden md:block max-w-[200px] truncate text-[10.5px] text-ink-faint">
                        {m.activity}
                      </span>
                    )}
                  </RailRow>
                );
              })}
            </div>
          )}
        </div>
      </CollapsibleGroup>

      {/* 产物只读放大弹窗 */}
      {zoomedArtifact && (() => {
        const { cfg, displayModelLabel } = roleForArtifactKind(race, zoomedArtifact.kind);
        return (
          <ArtifactZoom
            title={zoomedArtifact.title}
            engine={cfg?.engine}
            subtitle={formatRaceRoleSubtitle(cfg, modelLabel, t('raceDefaultModel'), displayModelLabel)}
            text={zoomedArtifact.text}
            onQuote={() => handleQuoteArtifact(zoomedArtifact)}
            onClose={() => setZoomedArtifact(null)}
          />
        );
      })()}
    </div>
  );
}
