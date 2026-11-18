/**
 * RacePitWall — 赛马态势条（见同类 swarm visualizer 的 frosted
 * member chips 形态）：赛程电路 HUD 下方的一行「全员状态芯片」。
 *
 * 与泳道的关系：RaceLane 是角色级全文直播；本组件是阶段级态势缩略。
 * 芯片只读渲染（状态点 + 引擎 + 最新活动），点击选手芯片只触发泳道
 * 放大（onFocusRacer），任何中止/重试/剔除操作仍留在 RaceLane 原位，
 * 不在此复制操作语义。
 *
 * 态势判据（工作态 / 冲线 / 本环节角色集合 / 最新活动 / 角色配置）已下沉
 * `@shared/raceRoleState` —— 与主进程远程投影 `raceProjection` 同一真源。
 * 本文件只保留组件与芯片状态编排；既有导出名继续转发共享实现（禁止再抄回端内）。
 */

import { useEffect, useState } from 'react';

import type { RaceGroup, RaceRole, RaceStage, RacerRole } from '@shared/race';
import { preJudgeFailed, stageAccumulatedMs } from '@shared/race';
import {
  isRaceRoleBackgroundPending,
  isRaceRoleLiveBusy,
  raceMemberStatus,
  type RaceMemberStatus,
} from '@shared/raceMemberStatus';
import {
  preJudgeVisible,
  raceLatestActivity,
  racePitRolesForStage,
  raceRoleActive,
  raceRoleConfigOf,
  raceRoleFinished,
  resolveRaceRoleDisplayStatus,
  type RaceRoleDisplayStatus,
} from '@shared/raceRoleState';
import type { UnifiedMessage } from '@shared/types';
import { sliceInheritedHistory } from '@shared/raceContext';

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

/** 既有导出名转发（RaceStatusPill / RaceView / 单测的历史导入点）：实现只有
 *  `@shared/raceRoleState` 那一份，端内不得再写第二遍（契约 202 禁止半迁移）。
 *  无消费者的别名转发（latestChipActivity / pitRolesForStage / roleConfigOf）
 *  已删：留着等于给同一实现多挂三个假入口。 */
export {
  preJudgeVisible,
  raceLatestActivity,
  racePitRolesForStage,
  raceRoleActive,
  raceRoleConfigOf,
  raceRoleFinished,
  resolveRaceRoleDisplayStatus,
  type RaceRoleDisplayStatus,
};

export type RaceChipStatus = 'running' | 'finished' | 'stopped' | 'waiting' | 'done';

/** 最近一个回合的收尾原因（与 RaceLane 同口径，用于冲线宽限防闪烁）。 */
function lastStopReason(messages: readonly UnifiedMessage[] | undefined): string | undefined {
  if (!messages) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.kind === 'turn_end') return m.stopReason;
  }
  return undefined;
}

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
  race: RaceGroup;
  role: RaceRole;
  stage: RaceStage;
  live: boolean;
  onFocus?: () => void;
}): JSX.Element {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const sessionId = race.sessions[role];
  const meta = useChatStore((s) => (sessionId ? s.sessions.find((m) => m.id === sessionId) : undefined));
  const bgPending = useChatStore((s) => (sessionId ? s.ui[sessionId]?.bgPending : undefined));
  const bgTasks = useChatStore((s) => (sessionId ? s.ui[sessionId]?.backgroundTasks?.tasks : undefined));
  const messages = useChatStore((s) => (sessionId ? s.ui[sessionId]?.messages : undefined));
  const hydrated = useChatStore((s) => (sessionId ? s.ui[sessionId]?.hydrated : undefined));
  const hydrateSession = useChatStore((s) => s.hydrateSession);

  // 芯片是缩略视图，水合采用按需：挂载后拉一次历史（幂等），
  // 活动行/回合收尾原因才能跨重启显示。
  useEffect(() => {
    if (sessionId && !hydrated) hydrateSession(sessionId);
  }, [sessionId, hydrated, hydrateSession]);

  const finished = raceRoleFinished(race, role, stage, race.stage);
  const active = raceRoleActive(race, role, race.stage);
  const preparing = !race.interrupted && !!race.preparingRoles?.includes(role);
  const backgroundPending =
    !race.interrupted && isRaceRoleBackgroundPending(sessionId, race.bgDrainSessions, bgPending, bgTasks);
  // 与 RaceLane 一致：真实运行/待审批态即便 interrupted=true 也如实判忙；
  // 重启未水合/空闲态在 interrupted 时收敛为 stopped。
  const busy =
    live &&
    active &&
    !!sessionId &&
    isRaceRoleLiveBusy(meta?.status, backgroundPending, race.interrupted === true);
  const settling =
    live &&
    active &&
    !preparing &&
    !race.interrupted &&
    !finished &&
    !!sessionId &&
    !busy &&
    meta?.status === 'idle' &&
    lastStopReason(messages) !== 'cancelled';

  // 冲线宽限：与 RaceLane 同策略 —— 回合正常收笔与产物落盘是两条 IPC
  // 链路，前者先到会闪一帧「已停止」。宽限内继续按运行态展示。
  const [graceBusy, setGraceBusy] = useState(false);
  useEffect(() => {
    if (!settling) {
      setGraceBusy(false);
      return;
    }
    setGraceBusy(true);
    const timer = window.setTimeout(() => setGraceBusy(false), 2000);
    return () => window.clearTimeout(timer);
  }, [settling]);

  const failedPreJudge = role === 'preJudge' && preJudgeFailed(race);
  const baseLiveStatus = raceMemberStatus({
    finished,
    failed: failedPreJudge,
    active,
    hasSession: !!sessionId,
    status: meta?.status,
    backgroundPending,
    preparing,
    interrupted: race.interrupted,
  });
  const memberStatus: RaceMemberStatus = live
    ? baseLiveStatus === 'stopped' && graceBusy
      ? 'running'
      : baseLiveStatus
    : finished
      ? 'finished'
      : failedPreJudge
        ? 'stopped'
        : sessionId
          ? 'stopped'
          : 'waiting';
  const isDoneChip = stage === 'done' && !(role === 'preJudge' && preJudgeFailed(race));
  const status: RaceChipStatus = isDoneChip ? 'done' : memberStatus;
  const displayStatus = resolveRaceRoleDisplayStatus({
    role,
    stage: isDoneChip ? 'done' : race.stage,
    repairRound: race.repairRound,
    status: isDoneChip ? 'finished' : memberStatus,
  });
  const showFinishFlag = isDoneChip || displayStatus === 'finished';
  const dotClass = displayStatus === 'pending_review' ? STATUS_DOT_CLASS.waiting : STATUS_DOT_CLASS[status];

  const activity = meta ? raceLatestActivity(sliceInheritedHistory(messages ?? [], meta.forkSeedCount)) : null;
  const statusText = isDoneChip ? t('raceStageDone') : t(raceDisplayStatusKey(displayStatus));
  const roleLabel = t(raceRoleKey(role));
  const cfg = raceRoleConfigOf(race.roles, role);
  const model = cfg ? modelLabel(cfg.engine, cfg.modelId) || t('raceDefaultModel') : '';
  const title = `${roleLabel}${cfg ? ` · ${cfg.engine}/${model}` : ''} · ${statusText}${activity ? ` · ${activity}` : ''}`;

  const focusable = !!onFocus;
  return (
    <button
      type="button"
      aria-disabled={!focusable}
      onClick={focusable ? onFocus : undefined}
      title={title}
      className={`race-pit-chip ${focusable ? 'race-pit-chip--focusable' : 'cursor-default'}${status === 'running' ? ' race-pit-chip--running' : ''}`}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="flex h-3 w-3 shrink-0 items-center justify-center">
          {status === 'running' ? (
            <BrandSpinner size={11} />
          ) : showFinishFlag ? (
            <FinishFlag size={11} className="text-accent" />
          ) : (
            <span className={`race-pit-dot ${dotClass}`} />
          )}
        </span>
        <span className={`race-pit-badge ${showFinishFlag ? 'text-accent' : 'text-ink-soft'}`}>
          {t(raceRoleShortKey(role))}
        </span>
        {cfg && <EngineIcon engine={cfg.engine} size={12} className="shrink-0 text-ink-faint" />}
        <span className="shrink-0 text-[11.5px] font-semibold text-ink">{roleLabel}</span>
        <span className={`shrink-0 text-[10px] ${status === 'running' ? 'text-accent' : status === 'stopped' ? 'text-warn' : 'text-ink-faint'}`}>
          {statusText}
        </span>
      </span>
      <span className="race-pit-activity">{activity ?? (status === 'waiting' ? t('racePitNoActivity') : '')}</span>
    </button>
  );
}


/** 阶段计时：已落账累计 + 在飞窗实时增量（停表/回看保留累计值，不闪 0）。 */
function PitStageElapsed({
  accumulatedMs,
  since,
  live,
}: {
  accumulatedMs: number;
  since?: number;
  live: boolean;
}): JSX.Element | null {
  const now = useRaceNow(live && since != null);
  const totalMs = accumulatedMs + (since != null ? Math.max(0, now - since) : 0);
  if (totalMs <= 0) return null;
  return <span className="tabular-nums">{fmtElapsed(totalMs)}</span>;
}

/** 态势条右端 meta：当前阶段实时用时 + 已入账的阶段 token/费用。 */
function RacePitMeta({ race, stage, live }: { race: RaceGroup; stage: RaceStage; live: boolean }): JSX.Element | null {
  const t = useT();
  const stats = (stage === 'config' || stage === 'done' ? undefined : race.stats?.[stage]);
  const since = live && race.stage === stage ? race.stageAt : undefined;
  const accumulatedMs = stage === 'config' || stage === 'done' ? 0 : stageAccumulatedMs(race.stats, stage);
  if (stats === undefined && since == null && accumulatedMs <= 0) return null;
  return (
    <div className="race-pit-meta shrink-0">
      {(since != null || accumulatedMs > 0) && (
        <span className="flex items-center gap-1">
          <span className="text-ink-faint">{t('racePitStageElapsed')}</span>
          <PitStageElapsed accumulatedMs={accumulatedMs} since={since} live={live} />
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
 * live=false）；芯片状态永远按编排器真实 race.stage 判定工作态。
 */
export default function RacePitWall({
  race,
  stage,
  live,
  onFocusRacer,
}: {
  race: RaceGroup;
  stage: RaceStage;
  live: boolean;
  /** 提供时选手芯片可点击 → 放大该选手泳道（仅当前竞速阶段）。 */
  onFocusRacer?: (role: RacerRole) => void;
}): JSX.Element | null {
  const roles = racePitRolesForStage(race, stage);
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
