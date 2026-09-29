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
import { raceAwaitingDecision, raceTerminalNeedsAttention } from '@shared/race';
import type { SessionMeta, SessionStatus, UnifiedMessage } from '@shared/types';

import { raceRoleKey, raceStageKey, useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { BrandSpinner } from '../brand';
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
  return mine.find((r) => raceTerminalNeedsAttention(r));
}

/** pill 色调：error > 待人工（中断/待决策/待定稿/终态未交付） > 运行中。 */
export function pillToneForRace(race: RaceGroup, error: string | undefined): RacePillTone {
  if (error) return 'error';
  // 终态未交付（修复预算耗尽）需要人决策 → 与中断同档「待处理」。
  if (raceTerminalNeedsAttention(race)) return 'attention';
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
  | 'raceStatusUndelivered'
  | 'raceStatusError';

/** 标题键选择（纯函数，供单测）。 */
export function pillTitleKeyForRace(race: RaceGroup, error: string | undefined): RacePillTitleKey {
  if (error) return 'raceStatusError';
  // 终态未交付：必须与「已结束」区分（旧实现用一句 raceDoneEnded 吞掉了它）。
  if (raceTerminalNeedsAttention(race)) return 'raceStatusUndelivered';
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
  | 'raceStatusActionRelease'
  | 'raceStatusActionError'
  | 'raceStatusActionOpen';

/** 右侧 icon-only 按钮的 tooltip 文案键。 */
export function pillActionKeyForRace(race: RaceGroup, tone: RacePillTone): RacePillActionKey {
  if (tone === 'error') return 'raceStatusActionError';
  if (raceTerminalNeedsAttention(race)) return 'raceStatusActionRelease';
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
  | 'raceStatusGoRelease'
  | 'raceStatusGoError';

/** 非运行态右侧文字按钮的短文案键。 */
export function pillShortActionKeyForRace(race: RaceGroup, tone: RacePillTone): RacePillShortActionKey | undefined {
  if (tone === 'error') return 'raceStatusGoError';
  if (raceTerminalNeedsAttention(race)) return 'raceStatusGoRelease';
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

/** 整场赛马状态指示器：进行中用 loading 图标，打断/错误用状态圆点，杜绝与未读金点混淆。 */
function PillToneIcon({ tone }: { tone: RacePillTone }): JSX.Element {
  if (tone === 'running') {
    return <BrandSpinner size={12} />;
  }
  if (tone === 'error') {
    return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-err" />;
  }
  return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />;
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

/** 成员状态指示器：进行中用 loading 图标，已完成/冲线用冲线旗图标，停止与等待用圆点。 */
function PillStatusIcon({ status, mode }: { status: RaceChipStatus; mode: 'mini' | 'row' }): JSX.Element {
  if (status === 'running') {
    return <BrandSpinner size={mode === 'mini' ? 11 : 12} />;
  }
  if (status === 'finished' || status === 'done') {
    return <FinishFlag size={mode === 'mini' ? 10 : 12} className="text-accent" />;
  }
  if (status === 'stopped') {
    return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />;
  }
  return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-line" />;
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
      ? t(titleKey, { stage: t(raceStageKey(race.stage, Boolean(race.roles?.racerC))) })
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
          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
            <PillToneIcon tone={tone} />
          </span>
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
                <PillStatusIcon status={m.status} mode="mini" />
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
                  <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                    <PillStatusIcon status={m.status} mode="row" />
                  </span>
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
