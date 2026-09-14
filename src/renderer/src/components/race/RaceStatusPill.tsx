/**
 * RaceStatusPill — 输入框上方的赛马状态横条（TopRails 同款，比输入框小一点）。
 * 默认收起显示状态摘要，点击原地平滑展开成员态势网格，无需弹出浮窗。
 *
 * 与 RaceToggle 的关系：RaceToggle 仍是工具栏里的常驻入口；本组件只在
 * 「当前会话有未完成赛马」时额外提供阶段级态势与成员网格下钻。
 * 数据源/状态判定复用 RacePitWall 的纯函数，保证赛马页内外同一口径。
 */

import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, ChevronRight } from 'lucide-react';

import type { RaceGroup, RaceRole } from '@shared/race';
import { raceAwaitingDecision } from '@shared/race';
import type { SessionMeta, SessionStatus, UnifiedMessage } from '@shared/types';

import { raceRoleKey, raceStageKey, useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { CollapsibleGroup } from '../CollapsibleGroup';
import { EngineIcon } from '../EngineIcon';
import { RaceHorse } from '../RaceHorse';
import { Tip } from '../Tip';
import { fmtElapsed } from '@shared/format';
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

  // 赛马切换/结束/会话切换时收回展开状态。
  useEffect(() => {
    setOpen(false);
  }, [race?.id, sessionId]);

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

  const goRace = (): void => {
    openRace(race.id);
  };

  return (
    <div className="border-b border-line bg-bg-panel">
      <div className="flex items-center gap-2 px-3 py-1.5 text-[12px]">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left transition hover:opacity-90"
        >
          <ChevronRight
            size={12}
            className={`shrink-0 text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`}
          />
          <span className="grid h-4 w-4 shrink-0 place-items-center rounded bg-accent-soft text-accent">
            <RaceHorse size={11} />
          </span>
          <span className={`race-pit-dot shrink-0 ${TONE_DOT_CLASS[tone]}`} />
          <span className="shrink-0 font-medium text-ink">{title}</span>
          <Tip content={race.prompt} side="bottom">
            <span className="min-w-0 max-w-[200px] truncate text-ink-soft">
              {race.prompt}
            </span>
          </Tip>
          {/* 成员微缩 chip 列表 */}
          <span className="hidden sm:flex min-w-0 shrink items-center gap-1">
            {memberRows.map((m) => (
              <span
                key={m.role}
                className={`flex h-4 shrink-0 items-center gap-1 rounded border border-line bg-bg-input px-1 text-[9.5px] leading-none ${
                  m.status === 'finished' || m.status === 'done'
                    ? 'text-accent'
                    : m.status === 'stopped'
                      ? 'text-warn'
                      : 'text-ink-soft'
                }`}
              >
                <MiniChipDot status={m.status} />
                {t(raceRoleKey(m.role)).slice(-1)}
              </span>
            ))}
          </span>
          <span className="min-w-0 flex-1" />
          {elapsed != null && (
            <span className="shrink-0 font-mono text-[11px] leading-[19px] tabular-nums text-ink-faint">
              {elapsed}
            </span>
          )}
        </button>

        {/* 右侧动作按钮 */}
        {shortActionKey ? (
          <button
            type="button"
            onClick={goRace}
            className="h-5 shrink-0 rounded bg-accent px-2 text-[10.5px] font-semibold text-white transition hover:opacity-90 active:scale-95"
          >
            {t(shortActionKey)}
          </button>
        ) : (
          <Tip content={t(actionKey)} side="bottom">
            <button
              type="button"
              onClick={goRace}
              aria-label={t(actionKey)}
              className="grid h-5 w-5 shrink-0 place-items-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-accent"
            >
              <ArrowUpRight size={13} />
            </button>
          </Tip>
        )}
      </div>

      {/* 原地展开区 */}
      <CollapsibleGroup expanded={open}>
        <div className="border-t border-line/40 px-3 pb-2 pt-1">
          <div className="space-y-1">
            {memberRows.map((m) => {
              const cfg = roleConfigOf(race, m.role);
              return (
                <div
                  key={m.role}
                  onClick={goRace}
                  className="flex items-center gap-2 rounded-md px-2 py-1 text-ui transition hover:bg-bg-hover cursor-pointer"
                >
                  <MiniChipDot status={m.status} />
                  <span
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border border-line bg-bg-input text-[10px] font-bold ${
                      m.status === 'finished' || m.status === 'done'
                        ? 'text-accent'
                        : m.status === 'stopped'
                          ? 'text-warn'
                          : 'text-ink-soft'
                    }`}
                  >
                    {t(raceRoleKey(m.role)).slice(-1)}
                  </span>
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
                    {m.status === 'finished' || m.status === 'done'
                      ? t('raceLaneFinished')
                      : m.status === 'running'
                        ? t('raceLaneRunning')
                        : m.status === 'stopped'
                          ? t('raceLaneStopped')
                          : t('racePitWaiting')}
                  </span>
                  <Tip content={m.activity ?? ''} side="bottom">
                    <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint">
                      {m.activity ?? ''}
                    </span>
                  </Tip>
                </div>
              );
            })}
          </div>
        </div>
      </CollapsibleGroup>
    </div>
  );
}
