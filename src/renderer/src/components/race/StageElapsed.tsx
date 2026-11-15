import { useEffect, useState } from 'react';
import { fmtElapsed } from '@shared/format';
import { stageAccumulatedMs, type RaceGroup, type RaceWorkStage } from '@shared/race';

/** 桌面赛马卡片复用每秒刷新节拍（停表时不建定时器）。 */
export function useRaceNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}

function formatClockColon(totalMs: number): string {
  const s = Math.floor(Math.max(0, totalMs) / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * 阶段级累计 AI 用时展示（mm:ss / h:mm:ss）：
 * 累加已落账 `stats[stage].durationMs` + 在飞实时窗 `now - race.stageAt`，
 * 仅在当前阶段正好等于 `stage` 时叠加在飞窗。
 */
export function StageElapsed({
  race,
  stage,
}: {
  race: RaceGroup;
  stage: RaceWorkStage;
}): JSX.Element | null {
  const isCurrent = race.stage === stage;
  const ticking = isCurrent && !race.interrupted && race.stageAt != null;
  const now = useRaceNow(ticking);
  const accumulated = stageAccumulatedMs(race.stats, stage);
  const live = isCurrent && !race.interrupted && race.stageAt != null ? Math.max(0, now - race.stageAt) : 0;
  const totalMs = accumulated + live;
  if (totalMs <= 0) return null;
  return (
    <span className="font-mono text-[10.5px] font-normal tabular-nums text-ink-faint">
      {formatClockColon(totalMs)}
    </span>
  );
}

/** 从固定起点（或已结束区间）计时的紧凑标签（用于 AI 初审等待卡 / 修复回环每轮耗时）。 */
export function SpanElapsed({
  startedAt,
  endedAt,
  prefix = '· ',
  className = 'font-mono text-[11px] tabular-nums text-ink-faint',
}: {
  startedAt: number | undefined;
  endedAt?: number;
  prefix?: string;
  className?: string;
}): JSX.Element | null {
  const ticking = startedAt != null && endedAt == null;
  const now = useRaceNow(ticking);
  if (startedAt == null) return null;
  const end = endedAt ?? now;
  const ms = Math.max(0, end - startedAt);
  return (
    <span className={className}>
      {prefix}
      {fmtElapsed(ms)}
    </span>
  );
}
