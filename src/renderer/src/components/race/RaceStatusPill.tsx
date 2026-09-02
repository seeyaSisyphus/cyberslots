/**
 * RaceStatusPill — 输入卡上方的赛马状态浮层（绝对定位，不参与文档流）。
 * 出现/展开/消失都不改变输入框位置；只覆盖输入卡上方的消息区（磨砂半透明）。
 *
 * 与 RaceToggle 的关系：RaceToggle 仍是工具栏里的常驻入口；本组件只在
 * 「当前会话有未完成赛马」时额外提供阶段级态势与成员网格下钻。
 * 数据源/状态判定复用 RacePitWall 的纯函数，保证赛马页内外同一口径。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight } from 'lucide-react';

import type { RaceGroup, RaceRole } from '@shared/race';
import { raceAwaitingDecision } from '@shared/race';
import type { SessionMeta, SessionStatus, UnifiedMessage } from '@shared/types';

import { raceRoleKey, raceStageKey, useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { EngineIcon } from '../EngineIcon';
import { RaceHorse } from '../RaceHorse';
import { Tip } from '../Tip';
import { fmtElapsed } from '../MessageList';
import {
  latestChipActivity,
  pitRolesForStage,
  raceRoleActive,
  raceRoleFinished,
  roleConfigOf,
  type RaceChipStatus,
} from './RacePitWall';

export type RacePillTone = 'running' | 'attention' | 'error';

/** 与 RaceToggle 同口径：属于当前会话（宿主或任一角色会话）的赛马。 */
export function racesForComposer(races: readonly RaceGroup[], sessionId: string): RaceGroup[] {
  return races
    .filter((r) => r.parentSessionId === sessionId || Object.values(r.sessions).includes(sessionId))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 取最近一场「未完成且已越过 config」的赛马；没有则 undefined。 */
export function activeComposerRace(races: readonly RaceGroup[], sessionId: string): RaceGroup | undefined {
  return racesForComposer(races, sessionId).find((r) => r.stage !== 'done' && r.stage !== 'config');
}

/** pill 色调：error > 待人工（中断/待决策/待定稿） > 运行中。 */
export function pillToneForRace(race: RaceGroup, error: string | undefined): RacePillTone {
  if (error) return 'error';
  if (race.interrupted) return 'attention';
  if (race.stage === 'judging') {
    if (raceAwaitingDecision(race)) return 'attention';
    if (race.finalPlan && !race.delivered) return 'attention';
  }
  return 'running';
}

export type RacePillTitleKey =
  | 'raceStatusRunning'
  | 'raceStatusDecision'
  | 'raceStatusFinalize'
  | 'raceStatusInterrupted'
  | 'raceStatusError';

/** 标题键选择（纯函数，供单测）。 */
export function pillTitleKeyForRace(race: RaceGroup, error: string | undefined): RacePillTitleKey {
  if (error) return 'raceStatusError';
  if (race.interrupted) return 'raceStatusInterrupted';
  if (race.stage === 'judging') {
    if (raceAwaitingDecision(race)) return 'raceStatusDecision';
    if (race.finalPlan && !race.delivered) return 'raceStatusFinalize';
  }
  return 'raceStatusRunning';
}

export type RacePillActionKey =
  | 'raceStatusActionDecision'
  | 'raceStatusActionFinalize'
  | 'raceStatusActionResume'
  | 'raceStatusActionError'
  | 'raceStatusActionOpen';

/** 右侧 icon-only 按钮的 tooltip 文案键。 */
export function pillActionKeyForRace(race: RaceGroup, tone: RacePillTone): RacePillActionKey {
  if (tone === 'error') return 'raceStatusActionError';
  if (race.interrupted) return 'raceStatusActionResume';
  if (race.stage === 'judging') {
    if (raceAwaitingDecision(race)) return 'raceStatusActionDecision';
    if (race.finalPlan && !race.delivered) return 'raceStatusActionFinalize';
  }
  return 'raceStatusActionOpen';
}

export type RacePillShortActionKey =
  | 'raceStatusGoDecision'
  | 'raceStatusGoFinalize'
  | 'raceStatusGoResume'
  | 'raceStatusGoError';

/** 非运行态右侧文字按钮的短文案键。 */
export function pillShortActionKeyForRace(race: RaceGroup, tone: RacePillTone): RacePillShortActionKey | undefined {
  if (tone === 'error') return 'raceStatusGoError';
  if (race.interrupted) return 'raceStatusGoResume';
  if (race.stage === 'judging') {
    if (raceAwaitingDecision(race)) return 'raceStatusGoDecision';
    if (race.finalPlan && !race.delivered) return 'raceStatusGoFinalize';
  }
  return undefined;
}

const BUSY_STATUSES: ReadonlySet<SessionStatus> = new Set(['starting', 'running', 'awaiting']);

/** 成员 chip / 弹层行的状态：与 RacePitWall 同一判定口径。 */
export function pillMemberStatus(
  race: RaceGroup,
  role: RaceRole,
  meta: SessionMeta | undefined,
  sessionId: string | undefined,
): RaceChipStatus {
  const finished = raceRoleFinished(race, role, race.stage, race.stage);
  if (finished) return 'finished';
  const active = raceRoleActive(race, role, race.stage);
  if (!active) return 'waiting';
  if (!sessionId) return 'waiting';
  if (race.interrupted) return 'stopped';
  if (meta === undefined || BUSY_STATUSES.has(meta.status)) return 'running';
  return 'stopped';
}

/** pill 活动行：当前阶段角色中，最新一条非 turn_end 消息的摘要。 */
export function pillActivityForRace(
  race: RaceGroup,
  roles: RaceRole[],
  ui: Record<string, { messages?: UnifiedMessage[] } | undefined>,
): string | null {
  let bestAt = -1;
  let best: string | null = null;
  for (const role of roles) {
    const sessionId = race.sessions[role];
    if (!sessionId) continue;
    const messages = ui[sessionId]?.messages;
    if (!messages?.length) continue;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m && (m.kind === 'user' || m.kind === 'text' || m.kind === 'thinking' || m.kind === 'tool_call')) {
        if (m.createdAt > bestAt) {
          bestAt = m.createdAt;
          best = latestChipActivity(messages);
        }
        break;
      }
    }
  }
  return best;
}

const TONE_DOT_CLASS: Record<RacePillTone, string> = {
  running: 'race-pit-dot--running',
  attention: 'race-pit-dot--stopped',
  error: 'race-pit-dot--error',
};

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

/** 成员 chip 的小号状态点（复用 RacePitWall 的 dot class）。 */
function MiniChipDot({ status }: { status: RaceChipStatus }): JSX.Element {
  const cls =
    status === 'running'
      ? 'race-pit-dot race-pit-dot--running'
      : status === 'finished' || status === 'done'
        ? 'race-pit-dot race-pit-dot--finished'
        : status === 'stopped'
          ? 'race-pit-dot race-pit-dot--stopped'
          : 'race-pit-dot race-pit-dot--waiting';
  return <span className={cls} />;
}

export default function RaceStatusPill({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const races = useRaceStore((s) => s.races);
  const errors = useRaceStore((s) => s.errors);
  const openRace = useRaceStore((s) => s.openRace);
  const sessions = useChatStore((s) => s.sessions);
  const ui = useChatStore((s) => s.ui);

  const race = useMemo(
    () => activeComposerRace(Object.values(races), sessionId),
    [races, sessionId],
  );
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);

  // 赛马切换/结束/会话切换时收回成员网格，避免锚点失效。
  useEffect(() => {
    setOpen(false);
  }, [race?.id, sessionId]);

  // 成员网格打开时 Esc 关闭（与 Dropdown 同语义）。
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuOpen]);

  const now = useNow(race != null && !race.interrupted);

  if (!race) return null;

  const error = errors[race.id];
  const tone = pillToneForRace(race, error);
  const titleKey = pillTitleKeyForRace(race, error);
  const actionKey = pillActionKeyForRace(race, tone);
  const shortActionKey = pillShortActionKeyForRace(race, tone);
  const title =
    titleKey === 'raceStatusRunning' || titleKey === 'raceStatusInterrupted'
      ? t(titleKey, { stage: t(raceStageKey(race.stage)) })
      : t(titleKey);
  const roles = pitRolesForStage(race, race.stage);
  const activity = pillActivityForRace(race, roles, ui);
  const elapsed = race.stageAt != null ? fmtElapsed(Math.max(0, now - race.stageAt)) : null;

  const memberRows = roles.map((role) => {
    const roleSessionId = race.sessions[role];
    const meta = sessions.find((s) => s.id === roleSessionId);
    return {
      role,
      sessionId: roleSessionId,
      meta,
      status: pillMemberStatus(race, role, meta, roleSessionId),
      activity: latestChipActivity(roleSessionId ? ui[roleSessionId]?.messages : undefined),
    };
  });

  const anchorStyle = (): React.CSSProperties => {
    const r = anchorRef.current?.getBoundingClientRect();
    if (!r) return {};
    return {
      position: 'fixed',
      bottom: window.innerHeight - r.top + 4,
      right: Math.max(8, window.innerWidth - r.right),
    };
  };

  const goRace = (): void => {
    setOpen(false);
    openRace(race.id);
  };

  return (
    <div ref={anchorRef} className={`race-status-pill ${tone === 'attention' ? 'race-status-pill--attention' : tone === 'error' ? 'race-status-pill--error' : ''}`}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg text-left transition hover:bg-bg-hover/70"
      >
        <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-accent-soft text-accent">
          <RaceHorse size={15} />
        </span>
        <span className={`race-pit-dot shrink-0 ${TONE_DOT_CLASS[tone]}`} />
        <span className="min-w-0 shrink truncate text-[12px] font-semibold text-ink">{title}</span>
        <span className="flex min-w-0 shrink items-center gap-1 overflow-hidden">
          {memberRows.map((m) => (
            <span
              key={m.role}
              className={`flex h-5 shrink-0 items-center gap-1 rounded-md border border-line bg-bg-input px-1.5 text-[10px] ${m.status === 'finished' || m.status === 'done' ? 'text-accent' : m.status === 'stopped' ? 'text-warn' : 'text-ink-soft'}`}
            >
              <MiniChipDot status={m.status} />
              {t(raceRoleKey(m.role)).slice(-1)}
            </span>
          ))}
        </span>
        <span className="hidden min-w-0 flex-1 truncate text-[10.5px] text-ink-faint md:inline">{activity ?? ''}</span>
        {elapsed != null && <span className="shrink-0 text-[10.5px] tabular-nums text-ink-faint">{elapsed}</span>}
      </button>
      <Tip content={t(actionKey)}>
        {shortActionKey ? (
          <button
            type="button"
            onClick={goRace}
            className="h-6 shrink-0 rounded-md bg-accent px-2.5 text-[11px] font-semibold text-white transition hover:opacity-90"
          >
            {t(shortActionKey)}
          </button>
        ) : (
          <button
            type="button"
            onClick={goRace}
            aria-label={t(actionKey)}
            className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-accent"
          >
            <ArrowUpRight size={13} />
          </button>
        )}
      </Tip>

      {menuOpen &&
        createPortal(
          <>
            <div className={`fixed inset-0 z-30 ${leaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setOpen(false)} />
            <div
              style={anchorStyle()}
              className={`race-status-menu z-40 ${leaving ? 'pop-out pointer-events-none' : 'pop-in'}`}
              role="menu"
              aria-label={t('raceStatusMembers')}
            >
              <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
                <RaceHorse size={14} className="shrink-0 text-accent" />
                <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-ink">{race.prompt}</span>
                <span className="shrink-0 rounded-full border border-line bg-accent-soft px-2 py-0.5 text-[10.5px] text-accent">
                  {t(raceStageKey(race.stage))}
                </span>
                {elapsed != null && <span className="shrink-0 text-[10.5px] tabular-nums text-ink-faint">{elapsed}</span>}
                <Tip content={t('raceStatusActionOpen')}>
                  <button
                    type="button"
                    onClick={goRace}
                    aria-label={t('raceStatusActionOpen')}
                    className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-accent"
                  >
                    <ArrowUpRight size={13} />
                  </button>
                </Tip>
              </div>
              <div className="race-status-menu-list min-h-0 flex-1">
                {memberRows.map((m) => {
                  const cfg = roleConfigOf(race, m.role);
                  return (
                    <button
                      key={m.role}
                      type="button"
                      role="menuitem"
                      onClick={goRace}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left transition hover:bg-bg-hover"
                    >
                      <MiniChipDot status={m.status} />
                      <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-line bg-bg-input text-[10px] font-bold ${m.status === 'finished' || m.status === 'done' ? 'text-accent' : m.status === 'stopped' ? 'text-warn' : 'text-ink-soft'}`}>
                        {t(raceRoleKey(m.role)).slice(-1)}
                      </span>
                      {cfg && <EngineIcon engine={cfg.engine} size={12} className="shrink-0 text-ink-faint" />}
                      <span className="shrink-0 text-[12px] font-semibold text-ink">{t(raceRoleKey(m.role))}</span>
                      <span className={`shrink-0 text-[10px] ${m.status === 'running' ? 'text-accent' : m.status === 'stopped' ? 'text-warn' : 'text-ink-faint'}`}>
                        {m.status === 'finished' || m.status === 'done'
                          ? t('raceLaneFinished')
                          : m.status === 'running'
                            ? t('raceLaneRunning')
                            : m.status === 'stopped'
                              ? t('raceLaneStopped')
                              : t('racePitWaiting')}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint">{m.activity ?? ''}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </>,
          document.body,
        )}
    </div>
  );
}
