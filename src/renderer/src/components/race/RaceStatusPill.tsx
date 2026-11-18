/**
 * RaceStatusPill — 输入框上方的赛马状态横条（TopRails 同款，比输入框小一点）。
 *
 * 交互分流（桌面端兼顾大热区进入与成员态原地预览）：
 * - 未完赛 / 需处理态：主行（含尾标 >）点击直接进入赛马视图（不再用 20px ↗ 小图标）；
 *   右侧 `[A][B][C]` 成员芯片组本身是可点按钮，点击原地展开/折叠成员态势网格；
 * - 正常完赛且有最终方案：主行（含尾标 >）点击原地展开产物清单，并在展开区底部
 *   提供通栏「打开赛马视图」入口。
 *
 * 与 RaceToggle 的关系：RaceToggle 仍是工具栏里的常驻入口；本组件只在
 * 「当前会话有未完成赛马 / 需处理 / 已交付最终方案」时提供阶段态势与快捷入口。
 * 数据源/状态判定复用 `@shared/raceRoleState` 的纯函数（与赛马页、主进程远程
 * 投影同一真源），保证赛马页内外同一口径。
 */

import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Eye, MessageSquarePlus } from 'lucide-react';

import type { RaceGroup, RaceRole } from '@shared/race';
import { preJudgeFailed, raceAwaitingDecision, raceResumeDirectly, raceTerminalNeedsAttention, stageAccumulatedMs as stageElapsedMs } from '@shared/race';
import { isRaceRoleBackgroundPending, raceMemberStatus } from '@shared/raceMemberStatus';
import {
  raceLatestActivity,
  racePitRolesForStage,
  raceRoleActive,
  raceRoleConfigOf,
  raceRoleFinished,
  resolveRaceRoleDisplayStatus,
  type RaceRoleDisplayStatus,
} from '@shared/raceRoleState';
import { racesForSession } from '@shared/raceSelect';
import { raceNoticeSignature, resolveVisibleRaceNotice } from '@shared/raceNotice';
import { deriveRacePill, type RacePillActionKind, type RacePillFacts, type RacePillKind } from '@shared/raceView';
import type { RaceArtifactSelection, SessionMeta, UnifiedMessage } from '@shared/types';
import { sliceInheritedHistory } from '@shared/raceContext';

import { raceDisplayStatusKey, raceRoleKey, raceRoleShortKey, raceStageKey, useT, type MsgKey, type TParams } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { persistRaceRailDismissed, useRaceRailDismissed } from '../../store/raceRailDismiss';
import { useRaceStore } from '../../store/raceStore';
import { BrandSpinner } from '../brand';
import { CollapsibleGroup } from '../CollapsibleGroup';
import { EngineIcon } from '../EngineIcon';
import { RaceHorse } from '../RaceHorse';
import { RailHeaderRow, RailLeadIcon, RailRow, RailTrail } from '../railRow';
import { Tip } from '../Tip';
import { fmtElapsed } from '@shared/format';
import ArtifactZoom from './ArtifactZoom';
import type { RaceChipStatus } from './RacePitWall';
export type RacePillTone = 'running' | 'attention' | 'error' | 'done';

/** 与 RaceToggle 同口径：属于当前会话（宿主或任一角色会话）的赛马。
 *  判据已收口到 `@shared/raceSelect`（手机端 SessionPage 同源），本地名保留给既有调用方。 */
export function racesForComposer(races: readonly RaceGroup[], sessionId: string): RaceGroup[] {
  return racesForSession(races, sessionId);
}

/** 取最近一场「未完成且已越过 config」的赛马；没有则 undefined。
 *
 *  未完成优先；**没有未完成的则回落到「需要人工处理的终态」**（修复预算耗尽
 *  未交付）—— 否则这类场次在对话页完全消失（事故：桌面 pill 静默、手机却提示
 *  「需要处理」，同一事实两端结论相反）。判据走 {@link raceOutcome} 单一真源，
 *  用户中止（aborted）不在此列（是自己停的，无需动作）。 */
export function activeComposerRace(races: readonly RaceGroup[], sessionId: string): RaceGroup | undefined {
  const mine = racesForComposer(races, sessionId);
  const unfinished = mine.find((r) => r.stage !== 'done' && r.stage !== 'config');
  if (unfinished) return unfinished;
  const needsAttention = mine.find((r) => raceTerminalNeedsAttention(r));
  if (needsAttention) return needsAttention;
  // 完赛且有方案：保留在 TopRails 供审阅最终方案、查看各环节产物与引用（与移动端同构）
  return mine.find((r) => r.stage === 'done' && (r.finalPlan || (r.finalPlanVersion ?? 0) > 0));
}

/**
 * 桌面端 Composer 上方赛马行条可见性 + 隐藏签名（单一真源）：
 * `Composer.TopRails` 用它判槽位空壳，`RaceStatusPill` 用它渲染并提交隐藏签名。
 * 错误档以实时 `errors[race.id]` 为准（不读重启可能残留的 `race.error`）。
 */
export function useComposerRaceRail(sessionId: string): { race: RaceGroup; signature: string } | null {
  const races = useRaceStore((s) => s.races);
  const errors = useRaceStore((s) => s.errors);
  const dismissed = useRaceRailDismissed(sessionId);
  return useMemo(() => {
    const active = activeComposerRace(Object.values(races), sessionId);
    if (!active) return null;
    const signal = { ...active, error: errors[active.id] };
    if (resolveVisibleRaceNotice(signal, dismissed) === null) return null;
    return { race: active, signature: raceNoticeSignature(signal) };
  }, [races, errors, dismissed, sessionId]);
}

/** pill 色调：error > 待人工（中断/待决策/待定稿/终态未交付） > 运行中。
 *  「是什么状态」由 `@shared/raceView` 单一真源判定（手机端同源）；本端只保留
 *  「状态 → 色档」这一层 —— 桌面把终态未交付与中断同列 attention，手机端归 error。 */
const PILL_TONE_BY_KIND: Record<RacePillKind, RacePillTone> = {
  running: 'running',
  decision: 'attention',
  finalize: 'attention',
  interrupted: 'attention',
  undelivered: 'attention',
  error: 'error',
  done: 'done',
};

/** 桌面赛马 → 共享判定所需的最小事实（`awaitingFinalize` 与远程投影同口径：
 *  judging + 已有 finalPlan + 未交付；`terminalNeedsAttention` 走契约 250 真源）。 */
function racePillFacts(race: RaceGroup, error: string | undefined): RacePillFacts {
  const hasFinalPlan = Boolean(race.finalPlan);
  return {
    stage: race.stage,
    error,
    interrupted: race.interrupted,
    awaitingDecision: raceAwaitingDecision(race),
    awaitingFinalize: hasFinalPlan && !race.delivered,
    terminalNeedsAttention: raceTerminalNeedsAttention(race),
    hasFinalPlan,
    delivered: race.delivered,
  };
}

export function pillToneForRace(race: RaceGroup, error: string | undefined): RacePillTone {
  return PILL_TONE_BY_KIND[deriveRacePill(racePillFacts(race, error)).kind];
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
export function pillTitleKeyForRace(race: RaceGroup, error: string | undefined): RacePillTitleKey {
  return PILL_TITLE_KEY_BY_KIND[deriveRacePill(racePillFacts(race, error)).kind];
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

/** `tone === 'error'` 就是「error 事实在场」：action 函数签名只收 tone（既有契约），
 *  组件内 tone 恒由同一个 error 算出；`deriveRacePill` 只判 `error` 真值、不读内容，
 *  故用哨兵表达该事实（**不要**改读 `race.error` —— 重启恢复会残留旧错误，见契约 250）。 */
const PILL_TONE_ERROR_FACT = 'error';

/** 右侧 icon-only 按钮的 tooltip 文案键。 */
export function pillActionKeyForRace(race: RaceGroup, tone: RacePillTone): RacePillActionKey {
  const view = deriveRacePill(racePillFacts(race, tone === 'error' ? PILL_TONE_ERROR_FACT : undefined));
  return PILL_ACTION_KEY_BY_ACTION[view.action];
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

export function pillShortActionKeyForRace(race: RaceGroup, tone: RacePillTone): RacePillShortActionKey | undefined {
  const view = deriveRacePill(racePillFacts(race, tone === 'error' ? PILL_TONE_ERROR_FACT : undefined));
  return view.shortAction ? PILL_SHORT_ACTION_KEY_BY_ACTION[view.shortAction] : undefined;
}

/** 成员 chip / 弹层行的状态：与 RacePitWall 同一判定口径。
 *  判定链已收口到 `@shared/raceMemberStatus`（手机端同源）—— 桌面此前缺
 *  「初审降级 → 停止」分支，失败初审在 rail 里显示等待、泳道却显示已停止。 */
export function pillMemberStatus(
  race: RaceGroup,
  role: RaceRole,
  meta: SessionMeta | undefined,
  sessionId: string | undefined,
  backgroundPending = isRaceRoleBackgroundPending(sessionId, race.bgDrainSessions),
): RaceChipStatus {
  return raceMemberStatus({
    finished: raceRoleFinished(race, role, race.stage, race.stage),
    failed: role === 'preJudge' && preJudgeFailed(race),
    active: raceRoleActive(race, role, race.stage),
    hasSession: !!sessionId,
    status: meta?.status,
    backgroundPending,
    preparing: race.preparingRoles?.includes(role),
    interrupted: race.interrupted,
  });
}

function roleActivityMessages(
  ui: Record<string, { messages?: UnifiedMessage[] } | undefined>,
  sessions: readonly Pick<SessionMeta, 'id' | 'forkSeedCount'>[],
  sessionId: string,
): UnifiedMessage[] {
  const meta = sessions.find((m) => m.id === sessionId);
  return meta ? sliceInheritedHistory(ui[sessionId]?.messages ?? [], meta.forkSeedCount) : [];
}

/** pill 活动行：当前阶段角色中，最新一条非 turn_end 消息的摘要。 */
export function pillActivityForRace(
  race: RaceGroup,
  roles: RaceRole[],
  ui: Record<string, { messages?: UnifiedMessage[] } | undefined>,
  sessions: readonly Pick<SessionMeta, 'id' | 'forkSeedCount'>[] = [],
): string | null {
  let bestAt = -1;
  let best: string | null = null;
  for (const role of roles) {
    const sessionId = race.sessions[role];
    if (!sessionId) continue;
    const messages = roleActivityMessages(ui, sessions, sessionId);
    if (!messages.length) continue;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m && (m.kind === 'user' || m.kind === 'text' || m.kind === 'thinking' || m.kind === 'tool_call')) {
        if (m.createdAt > bestAt) {
          bestAt = m.createdAt;
          best = raceLatestActivity(messages);
        }
        break;
      }
    }
  }
  return best;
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
  kind: 'finalPlan' | 'planA' | 'planB' | 'planC' | 'rebuttalA' | 'rebuttalB' | 'rebuttalC' | 'preJudge' | 'audit';
  title: string;
  roleLabel?: string;
  text: string;
  icon: string;
}

/** 提取赛马当前所有已产出的各环节正文条目。 */
export function getRaceArtifactEntries(race: RaceGroup, t: (key: MsgKey, params?: TParams) => string): RaceArtifactEntry[] {
  const entries: RaceArtifactEntry[] = [];
  if (race.finalPlan) {
    entries.push({
      kind: 'finalPlan',
      title: `${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`,
      roleLabel: t('raceRoleJudge'),
      text: race.finalPlan,
      icon: '📋',
    });
  }
  if (race.artifacts?.planA) {
    entries.push({
      kind: 'planA',
      title: t('raceZoomPlanTitle', { letter: 'A' }),
      roleLabel: race.roles.racerA ? `${race.roles.racerA.engine}` : undefined,
      text: race.artifacts.planA,
      icon: '🏎️',
    });
  }
  if (race.artifacts?.planB) {
    entries.push({
      kind: 'planB',
      title: t('raceZoomPlanTitle', { letter: 'B' }),
      roleLabel: race.roles.racerB ? `${race.roles.racerB.engine}` : undefined,
      text: race.artifacts.planB,
      icon: '🏎️',
    });
  }
  if (race.artifacts?.planC && race.roles?.racerC) {
    entries.push({
      kind: 'planC',
      title: t('raceZoomPlanTitle', { letter: 'C' }),
      roleLabel: `${race.roles.racerC.engine}`,
      text: race.artifacts.planC,
      icon: '🏎️',
    });
  }
  if (race.artifacts?.rebuttalA) {
    entries.push({
      kind: 'rebuttalA',
      title: t('raceZoomRebuttalTitle', { letter: 'A' }),
      roleLabel: t('raceRoleRacerA'),
      text: race.artifacts.rebuttalA,
      icon: '⚔️',
    });
  }
  if (race.artifacts?.rebuttalB) {
    entries.push({
      kind: 'rebuttalB',
      title: t('raceZoomRebuttalTitle', { letter: 'B' }),
      roleLabel: t('raceRoleRacerB'),
      text: race.artifacts.rebuttalB,
      icon: '⚔️',
    });
  }
  // 三选手赛马的 C 位反驳（rebutKeyOf 产出 rebuttalC）：漏登会让 C 的反驳在
  // Rail 看不到、引用不了。守卫与 planC 同构（C 选手在场才有意义）。
  if (race.artifacts?.rebuttalC && race.roles?.racerC) {
    entries.push({
      kind: 'rebuttalC',
      title: t('raceZoomRebuttalTitle', { letter: 'C' }),
      roleLabel: t('raceRoleRacerC'),
      text: race.artifacts.rebuttalC,
      icon: '⚔️',
    });
  }
  if (race.audit?.body || race.audit?.issues?.length) {
    // 与上行准入同口径（||）：body 为空串时视为无正文，回落 issues 列表，
    // 防止空审计正文入列（?? 只处理 null/undefined，吞不掉 ''）。
    const auditText = race.audit.body || race.audit.issues.map((i) => `- ${i}`).join('\n\n');
    entries.push({
      kind: 'audit',
      title: t('raceStageAuditing'),
      roleLabel: race.audit.passed ? t('raceResultAuditPassed') : t('raceResultAuditFailed'),
      text: auditText,
      icon: '🛡️',
    });
  }
  if (race.preJudgeRecommendation?.detail || race.preJudgeRecommendation?.summary) {
    entries.push({
      kind: 'preJudge',
      title: t('racePreJudgeDetailTitle'),
      roleLabel: race.preJudgeRecommendation.summary,
      text: race.preJudgeRecommendation.detail || race.preJudgeRecommendation.summary,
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
  mode,
}: {
  status: RaceChipStatus;
  displayStatus?: RaceRoleDisplayStatus;
  mode: 'mini' | 'row';
}): JSX.Element {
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

export default function RaceStatusPill({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const visible = useComposerRaceRail(sessionId);
  const errors = useRaceStore((s) => s.errors);
  const openRace = useRaceStore((s) => s.openRace);
  const resumeRaceById = useRaceStore((s) => s.resumeRaceById);
  const sessions = useChatStore((s) => s.sessions);
  const ui = useChatStore((s) => s.ui);

  const race = visible?.race;
  const signature = visible?.signature ?? '';
  const [open, setOpen] = useState(false);
  // 「继续」在途态：按钮从「纯导航」变成「真动作」后，连点不再无害 —— 必须在
  // early return 之前声明（React Hook 规则），并与手机端同款禁用。
  const [resuming, setResuming] = useState(false);
  const [zoomedArtifact, setZoomedArtifact] = useState<RaceArtifactEntry | null>(null);
  const error = race ? errors[race.id] : undefined;
  const isDone = race?.stage === 'done';
  const isDonePlan = Boolean(race && isDone && (race.finalPlan || (race.finalPlanVersion ?? 0) > 0));
  // 原地整行展开仅保留给「正常完赛且已交付最终方案」；未完赛与需人工处理的终态一律整行直达赛马页。
  const canExpandInline = Boolean(race && isDonePlan && !raceTerminalNeedsAttention(race) && !error);
  const roles = race ? racePitRolesForStage(race, race.stage) : [];
  const canExpand = canExpandInline || Boolean(race && !isDone && roles.length > 0);
  const artifacts = useMemo(
    () => (race && canExpandInline ? getRaceArtifactEntries(race, t) : []),
    [race, canExpandInline, t],
  );
  useEffect(() => {
    setOpen(false);
  }, [race?.id, sessionId, canExpandInline]);
  useEffect(() => {
    if (!canExpand) setOpen(false);
  }, [canExpand]);

  // 走针只在有 AI 在跑时启动（stageAt 为空 = 等人工/无在飞回合 → 停表）。
  const now = useNow(race != null && !race.interrupted && race.stageAt != null);
  if (!race) return null;

  const tone = pillToneForRace(race, error);
  const titleKey = pillTitleKeyForRace(race, error);
  const shortActionKey = pillShortActionKeyForRace(race, tone);
  const title =
    // 仅正常完赛才以「最终方案 vN」作标题；未交付/中断/错误终态必须保留各自
    // 标题，否则被 vN 吞掉，用户看不到「未交付待处理」的事实。
    isDone && titleKey === 'raceStatusDone'
      ? `${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`
      : titleKey === 'raceStatusRunning' || titleKey === 'raceStatusInterrupted'
      ? t(titleKey, { stage: t(raceStageKey(race.stage, Boolean(race.roles?.racerC))) })
      : t(titleKey);
  // 走针口径 = **本阶段累积的 AI 运行时间**（不是「本次运行窗」）。
  // 2026-09-30 用户报障：「中断后继续的赛马，rail 里的时间就是继续后的时间，合理吗？」
  // 旧实现只显示 `now - stageAt`（当前这一段连续运行窗），而 `resume` 会清 stageAt
  // 让恢复后重新起表 → 中断前跑了 29 分钟、继续后 rail 从 0 开始，看着像时间丢了。
  // 正确口径 = 已结算的累计（`stats[stage].durationMs`，每段窗口关闭时逐笔累加）
  // + 在飞窗的实时增量。两者**不重叠**：窗口关闭时既已入账、stageAt 也已清空，
  // 故相加不会重复计数；人工等待/中断停机期间无在飞窗，自然停表（口径不变）。
  const stageAccumulatedMs = stageElapsedMs(race.stats, race.stage);
  const liveMs = race.stageAt != null ? Math.max(0, now - race.stageAt) : 0;
  const elapsedMs = stageAccumulatedMs + liveMs;
  const elapsed = elapsedMs > 0 ? fmtElapsed(elapsedMs) : null;

  const memberRows = roles.map((role) => {
    const roleSessionId = race.sessions[role];
    const meta = sessions.find((s) => s.id === roleSessionId);
    const roleUi = roleSessionId ? ui[roleSessionId] : undefined;
    const backgroundPending = isRaceRoleBackgroundPending(
      roleSessionId,
      race.bgDrainSessions,
      roleUi?.bgPending,
      roleUi?.backgroundTasks?.tasks,
    );
    const status = pillMemberStatus(race, role, meta, roleSessionId, backgroundPending);
    const displayStatus = resolveRaceRoleDisplayStatus({
      role,
      stage: race.stage,
      repairRound: race.repairRound,
      status: status === 'done' ? 'finished' : status,
    });
    return {
      role,
      sessionId: roleSessionId,
      meta,
      status,
      displayStatus,
      activity: roleSessionId ? raceLatestActivity(roleActivityMessages(ui, sessions, roleSessionId)) : null,
    };
  });
  const goRace = (): void => {
    openRace(race.id);
  };

  const handleQuoteArtifact = (entry: RaceArtifactEntry): void => {
    const sel: RaceArtifactSelection = {
      id: `race-sel-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: 'race_artifact',
      raceId: race.id,
      artifactKind: entry.kind,
      title: entry.title,
      roleLabel: entry.roleLabel,
      text: entry.text,
    };
    useChatStore.getState().addSelection(sessionId, sel);
  };
  // 「继续」是四个短按钮里**唯一**无需额外输入即可执行的动作（去决策要选策略、
  // 去定稿要批注、放行要看审计正文 —— 契约 250），故只有它就地调 resume 直达；
  // 其余仍是「开赛马页 → 在环节上下文里操作」（契约 94 的收归语义不变）。
  //
  // 两个判据必须**同时**成立：`raceResumeDirectly` 是跨端语义真源（与手机端同
  // 一口径），`shortActionKey` 是本次真实渲染的文案。只取前者的话，错误档在场时
  // 按钮写着「去处理」而点击却触发 resume —— 标签与行为分叉，正是契约 88 记的
  // 「看着能点却点不动」那类错位。两者不一致时一律回落导航（安全侧）。
  const canResumeDirectly = shortActionKey === 'raceStatusGoResume' && raceResumeDirectly(race);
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

  const hasMemberToggle = !isDone && memberRows.length > 0;
  const hasActions = hasMemberToggle || Boolean(shortActionKey);

  return (
    <div className="border-b border-line bg-bg-panel/60">
      {/* 五槽网格统一（契约 542）：左起始 **唯一** 16px 类别图标槽（赛场马 + 状态字形相邻），
          尾标槽在最右缘放动作 + 折叠箭头 —— 与待办/变更/后台任务/塔逐像素贯通。 */}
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
        onClick={canExpandInline ? () => setOpen((v) => !v) : goRace}
        expanded={canExpandInline ? open : undefined}
        actions={
          hasActions ? (
            /* 行内动作簇（恒在指标列左侧）：可点击成员芯片组（原地展开成员态势）+ 短操作 CTA。 */
            <>
              {hasMemberToggle && (
                <Tip content={t('raceStatusMembersToggle')} side="bottom">
                  <button
                    type="button"
                    onClick={() => setOpen((v) => !v)}
                    aria-expanded={open}
                    aria-label={t('raceStatusMembersToggle')}
                    data-race-members-toggle=""
                    className={`hidden h-5 min-w-0 shrink items-center gap-1 rounded px-1 transition sm:flex ${
                      open
                        ? 'bg-bg-hover text-ink'
                        : 'hover:bg-bg-hover/80 active:scale-[0.98]'
                    }`}
                  >
                    {memberRows.map((m) => (
                      <span
                        key={m.role}
                        className={`flex h-4 shrink-0 items-center gap-1 rounded border border-line bg-bg-input px-1 text-[9.5px] leading-none ${
                          m.status === 'done' || m.displayStatus === 'finished'
                            ? 'text-accent'
                            : m.status === 'stopped'
                              ? 'text-warn'
                              : 'text-ink-soft'
                        }`}
                      >
                        <PillStatusIcon status={m.status} displayStatus={m.displayStatus} mode="mini" />
                        {t(raceRoleShortKey(m.role))}
                      </span>
                    ))}
                    <svg
                      width="8"
                      height="5"
                      viewBox="0 0 8 5"
                      fill="none"
                      aria-hidden="true"
                      className={`ml-0.5 shrink-0 text-ink-faint transition-transform ${open ? 'rotate-180' : ''}`}
                    >
                      <path
                        d="M1 1L4 4L7 1"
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
            setOpen(false);
            persistRaceRailDismissed(sessionId, signature);
          },
        }}
      />

      {/* 原地展开区：完赛显示产物清单（含底部通栏赛马视图入口），未完赛由芯片组控制显示成员态势 */}
      <CollapsibleGroup expanded={canExpand && open}>
        <div className="border-t border-line/40 pb-2 pt-1.5">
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
                  <RailTrail />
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
                <RailTrail />
              </RailRow>
            </div>
          ) : (
            <div className="space-y-1">
              {memberRows.map((m) => {
                const cfg = raceRoleConfigOf(race.roles, m.role);
                return (
                  <RailRow key={m.role} as="button" onClick={goRace} className="rounded-md text-ui">
                    <RailLeadIcon>
                      <PillStatusIcon status={m.status} displayStatus={m.displayStatus} mode="row" />
                    </RailLeadIcon>
                    {cfg && <EngineIcon engine={cfg.engine} size={12} className="shrink-0 text-ink-faint" />}
                    <span className="shrink-0 text-[12px] font-semibold text-ink">
                      {t(raceRoleKey(m.role))}
                    </span>
                    <span
                      className={`shrink-0 text-[10px] ${
                        m.status === 'running'
                          ? 'text-accent font-medium'
                          : m.status === 'stopped'
                            ? 'text-warn'
                            : 'text-ink-faint'
                      }`}
                    >
                      {m.status === 'done' ? t('raceLaneFinished') : t(raceDisplayStatusKey(m.displayStatus))}
                    </span>
                    <span className="min-w-0 flex-1" />
                    {m.activity && (
                      <span className="hidden md:block max-w-[200px] truncate text-[10.5px] text-ink-faint">
                        {m.activity}
                      </span>
                    )}
                    <RailTrail />
                  </RailRow>
                );
              })}
            </div>
          )}
        </div>
      </CollapsibleGroup>

      {/* 产物只读放大弹窗 */}
      {zoomedArtifact && (
        <ArtifactZoom
          title={zoomedArtifact.title}
          text={zoomedArtifact.text}
          onQuote={() => handleQuoteArtifact(zoomedArtifact)}
          onClose={() => setZoomedArtifact(null)}
        />
      )}
    </div>
  );
}
