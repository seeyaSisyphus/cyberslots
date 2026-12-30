/**
 * RacePitWall — 赛马态势条（见同类 swarm visualizer 的 frosted
 * member chips 形态）：赛程电路 HUD 下方的一行「全员状态芯片」。
 *
 * 与泳道的关系：RaceLane 是角色级全文直播；本组件是阶段级态势缩略。
 * 芯片只读渲染（状态点 + 引擎 + 最新活动），点击选手芯片只触发泳道
 * 放大（onFocusRacer），任何中止/重试/剔除操作仍留在 RaceLane 原位，
 * 不在此复制操作语义。
 *
 * 态势判据（工作态 / 冲线 / 本环节角色集合 / 最新活动 / 角色配置）走主进程下发的
 * `RaceViewModel` + `@shared/raceViewModel` 纯表选择器 —— 与手机端完全同源，
 * 组件层只做只读视图渲染。
 */

import { useEffect } from 'react';

import { isWorkStage, stageAccumulatedMs, type RaceRole, type RaceStage, type RacerRole } from '@shared/race';
import { resolveRaceRoleDisplayStatus } from '@shared/raceRoleState';
import {
  pitRolesForStageView,
  resolveRaceStageElapsedMs,
  roleStatusForStageView,
  type RaceTerminalRoleState,
  type RaceViewModel,
} from '@shared/raceViewModel';

import { raceDisplayStatusKey, raceRoleKey, raceRoleShortKey, useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { BrandSpinner } from '../brand';
import { EngineIcon } from '../EngineIcon';
import { FinishFlag } from './RaceStatusPill';
import { useRaceNow } from './StageElapsed';
import { useEngineModelLabel } from '../../hooks/useEngineCatalogs';
import { EdgeFade } from '../FadeScroll';
import { useEdgeFade } from '../../hooks/useEdgeFade';
import { fmtCost, fmtElapsed, fmtTokens } from '@shared/format';

export type RaceChipStatus = 'running' | 'finished' | 'stopped' | 'waiting' | 'done';

const STATUS_DOT_CLASS = {
  running: 'race-pit-dot--running',
  finished: 'race-pit-dot--finished',
  stopped: 'race-pit-dot--stopped',
  waiting: 'race-pit-dot--waiting',
  done: 'race-pit-dot--done',
} as const;

/** 单个角色芯片。每个角色一个组件实例，hooks 数量稳定。 */
function RacePitChip({
  race,
  role,
  stage,
  live,
  onFocus,
}: {
  race: RaceViewModel;
  role: RaceRole;
  stage: RaceStage;
  live: boolean;
  onFocus?: () => void;
}): JSX.Element {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const sessionId = race.sessions[role];
  const hydrated = useChatStore((s) => (sessionId ? s.ui[sessionId]?.hydrated : undefined));
  const hydrateSession = useChatStore((s) => s.hydrateSession);

  // 芯片是缩略视图，点击放大进入泳道时按需水合会话消息流（幂等）。
  useEffect(() => {
    if (sessionId && !hydrated) hydrateSession(sessionId);
  }, [sessionId, hydrated, hydrateSession]);

  const rv = race.roleViews[role];
  const rawStatus = roleStatusForStageView(race, role, stage);
  const status: RaceChipStatus =
    !live && stage !== race.stage
      ? rawStatus
      : !live && rawStatus === 'running'
        ? sessionId
          ? 'stopped'
          : 'waiting'
        : rawStatus;
  const terminalState: RaceTerminalRoleState | undefined =
    stage === 'done' ? (rv?.terminalRoleState ?? (rv?.failed ? 'stopped' : 'finished')) : undefined;
  const isSkipped = terminalState === 'skipped';
  const isTerminalStopped = terminalState === 'stopped';
  const isDoneChip = terminalState === 'finished';
  const displayStatus = resolveRaceRoleDisplayStatus({
    role,
    stage: isDoneChip ? 'done' : race.stage,
    repairRound: race.repairRound,
    status: isDoneChip ? 'finished' : isTerminalStopped ? 'stopped' : status === 'done' ? 'finished' : status,
  });
  const showFinishFlag = isDoneChip || (!terminalState && displayStatus === 'finished');
  const dotClass = isTerminalStopped
    ? STATUS_DOT_CLASS.stopped
    : displayStatus === 'pending_review'
      ? STATUS_DOT_CLASS.waiting
      : STATUS_DOT_CLASS[status];

  const activity = isSkipped ? null : (rv?.activity ?? null);
  const statusText = terminalState === 'finished'
    ? t('raceTerminalFinished')
    : terminalState === 'stopped'
      ? t('raceTerminalStopped')
      : terminalState === 'skipped'
        ? t('raceTerminalSkipped')
        : t(raceDisplayStatusKey(displayStatus));
  const roleLabel = t(raceRoleKey(role));
  const cfg = race.roles[role];
  const model = cfg ? modelLabel(cfg.engine, cfg.modelId, rv?.displayModelLabel) || t('raceDefaultModel') : '';
  const title = `${roleLabel}${cfg ? ` · ${cfg.engine}/${model}` : ''} · ${statusText}${activity ? ` · ${activity}` : ''}`;

  const focusable = !!onFocus && !isSkipped;
  const effectiveStatus = isTerminalStopped ? 'stopped' : status;
  return (
    <button
      type="button"
      disabled={isSkipped}
      aria-disabled={!focusable}
      onClick={focusable ? onFocus : undefined}
      title={title}
      className={`race-pit-chip ${focusable ? 'race-pit-chip--focusable' : 'cursor-default'}${!terminalState && effectiveStatus === 'running' ? ' race-pit-chip--running' : ''}${isSkipped ? ' opacity-55' : ''}`}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {!isSkipped && (
          <span className="flex h-3 w-3 shrink-0 items-center justify-center">
            {!terminalState && effectiveStatus === 'running' ? (
              <BrandSpinner size={11} />
            ) : showFinishFlag ? (
              <FinishFlag size={11} className="text-accent" />
            ) : (
              <span className={`race-pit-dot ${dotClass}`} />
            )}
          </span>
        )}
        <span className={`race-pit-badge ${showFinishFlag ? 'text-accent' : isSkipped ? 'text-ink-faint' : 'text-ink-soft'}`}>
          {t(raceRoleShortKey(role))}
        </span>
        {cfg && <EngineIcon engine={cfg.engine} size={12} className="shrink-0 text-ink-faint" />}
        <span className={`shrink-0 text-[11.5px] font-semibold ${isSkipped ? 'text-ink-faint' : 'text-ink'}`}>{roleLabel}</span>
        <span
          className={`shrink-0 text-[10px] ${
            !terminalState && effectiveStatus === 'running'
              ? 'text-accent'
              : effectiveStatus === 'stopped' || isTerminalStopped
                ? 'text-warn'
                : 'text-ink-faint'
          }`}
        >
          {statusText}
        </span>
      </span>
      <span className="race-pit-activity">{activity ?? (!terminalState && status === 'waiting' ? t('racePitNoActivity') : '')}</span>
    </button>
  );
}


/** 阶段计时：已落账累计 + 在飞窗实时增量（停表/回看保留累计值，不闪 0）。 */
function PitStageElapsed({
  race,
  stage,
  live,
}: {
  race: RaceViewModel;
  stage: RaceStage;
  live: boolean;
}): JSX.Element | null {
  const ticking = live && race.stage === stage && race.stageClock.running && race.stageClock.startedAt != null;
  const now = useRaceNow(ticking);
  const totalMs = live && race.stage === stage
    ? resolveRaceStageElapsedMs(race, stage, now)
    : isWorkStage(stage)
      ? stageAccumulatedMs(race.stats, stage)
      : 0;
  if (totalMs <= 0) return null;
  return <span className="tabular-nums">{fmtElapsed(totalMs)}</span>;
}

/** 态势条右端 meta：当前阶段实时用时 + 已入账的阶段 token/费用。 */
function RacePitMeta({ race, stage, live }: { race: RaceViewModel; stage: RaceStage; live: boolean }): JSX.Element | null {
  const t = useT();
  const work = isWorkStage(stage);
  const stats = work ? race.stats?.[stage] : undefined;
  const since =
    live && race.stage === stage && race.stageClock.running ? race.stageClock.startedAt : undefined;
  const accumulatedMs = work ? stageAccumulatedMs(race.stats, stage) : 0;
  if (stats === undefined && since == null && accumulatedMs <= 0) return null;
  return (
    <div className="race-pit-meta shrink-0">
      {(since != null || accumulatedMs > 0) && (
        <span className="flex items-center gap-1">
          <span className="text-ink-faint">{t('racePitStageElapsed')}</span>
          <PitStageElapsed race={race} stage={stage} live={live} />
        </span>
      )}
      {stats && (
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <span>↑ {fmtTokens(stats.inputTokens)}</span>
          <span>↓ {fmtTokens(stats.outputTokens)}</span>
          {(stats.cachedTokens ?? 0) > 0 && <span>{t('raceStatsCached')} {fmtTokens(stats.cachedTokens ?? 0)}</span>}
          {(stats.costUsd ?? 0) > 0 && <span>{t('raceStatsCost')} {fmtCost(stats.costUsd ?? 0)}</span>}
        </span>
      )}
    </div>
  );
}

/**
 * RacePitWall 主组件。`stage` = 正在展示的环节（回看时 = viewStage，
 * live=false）；芯片状态永远按主进程 `RaceViewModel` 权威态势呈现。
 */
export default function RacePitWall({
  race,
  stage,
  live,
  onFocusRacer,
}: {
  race: RaceViewModel;
  stage: RaceStage;
  live: boolean;
  /** 提供时选手芯片可点击 → 放大该选手泳道（仅当前竞速阶段）。 */
  onFocusRacer?: (role: RacerRole) => void;
}): JSX.Element | null {
  const roles = pitRolesForStageView(race, stage);
  const fade = useEdgeFade<HTMLDivElement>('x');
  if (roles.length === 0) return null;
  const isRacer = (role: RaceRole): role is RacerRole =>
    role === 'racerA' || role === 'racerB' || role === 'racerC';
  return (
    <div className="race-pit-wall">
      <div className="relative min-w-0 flex-1">
        <div ref={fade.ref} className="race-pit-chips">
          {roles.map((role) => (
            <RacePitChip
              key={role}
              race={race}
              role={role}
              stage={stage}
              live={live}
              onFocus={onFocusRacer && isRacer(role) && live ? () => onFocusRacer(role) : undefined}
            />
          ))}
        </div>
        <EdgeFade axis="x" from="canvas" start={fade.start} end={fade.end} />
      </div>
      <RacePitMeta race={race} stage={stage} live={live} />
    </div>
  );
}
