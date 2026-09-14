/**
 * RaceStatsCard — 手机端赛马统计卡（与桌面 race/RaceStatsCard 同数据源 race.stats）：
 *  总计行（总用时 / ↑下行 token / 估算费用）+ 逐阶段明细行。
 *  口径：kimi 会话无真实 token 上报不计入（与「用量」页同口径）；
 *  费用为官方名义价折算 USD 的估算值，未匹配费率的回合不计入；
 *  展示币种随 settings.displayCurrency / cnyRate 折算（与用量页同口径）。
 */
import { useEffect, useState } from 'react';
import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import type { RemoteRaceGroup, RemoteRaceStageStats } from '../rpc/protocol';
import { fmtTokens } from '@shared/formatTokens';

const ORDER = ['planning', 'rebuttal', 'judging', 'building', 'auditing', 'repairing'] as const;

const STAGE_KEY: Record<(typeof ORDER)[number], MobileMsgKey> = {
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
};

/** 毫秒 → 人话时长（1h 02m / 4m 32s / 45s），与桌面同口径。 */
function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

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


/** 估算费用格式：与 SessionUsageSheet / UsageStatsTab 同款（CNY 显示时按汇率折算）。 */
function fmtCost(usd: number, currency: 'usd' | 'cny' = 'usd', rate = 7.2): string {
  if (!Number.isFinite(usd) || usd <= 0) return currency === 'cny' ? '¥0' : '$0';
  const v = currency === 'cny' ? usd * rate : usd;
  const sym = currency === 'cny' ? '¥' : '$';
  const eps = currency === 'cny' ? 0.07 : 0.01;
  if (v >= 1000) return `${sym}${Math.round(v).toLocaleString('en-US')}`;
  if (v >= eps) return `${sym}${v.toFixed(2)}`;
  return `<${sym}${eps.toFixed(2)}`;
}

export default function RaceStatsCard({ race }: { race: RemoteRaceGroup }): JSX.Element | null {
  const t = useT();
  const settings = useRemoteStore((s) => s.settings);
  const currency = (settings?.displayCurrency ?? 'usd') as 'usd' | 'cny';
  const cnyRate = settings?.cnyRate ?? 7.2;
  const isLive = race.stage !== 'done' && !race.interrupted;
  const now = useNow(isLive);
  const stats = race.stats;
  if (!stats) return null;
  const rows = ORDER.flatMap((stage) => {
    const s = stats[stage];
    return s ? [[stage, s] as const] : [];
  });
  if (rows.length === 0) return null;
  const liveStage = race.stage !== 'done' ? race.stage : null;
  const liveElapsed = liveStage && race.stageAt != null ? Math.max(0, now - race.stageAt) : 0;

  const total = rows.reduce<RemoteRaceStageStats>(
    (acc, [stage, s]) => {
      const isCur = stage === liveStage;
      const stageDuration = isCur ? s.durationMs + liveElapsed : s.durationMs;
      return {
        durationMs: acc.durationMs + stageDuration,
        inputTokens: acc.inputTokens + s.inputTokens,
        outputTokens: acc.outputTokens + s.outputTokens,
        costUsd: (acc.costUsd ?? 0) + (s.costUsd ?? 0),
      };
    },
    { durationMs: 0, inputTokens: 0, outputTokens: 0 },
  );
  const hasRacerC = Boolean(race.roles.racerC);

  return (
    <div className="mb-3 rounded-2xl px-3.5 py-3" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
      <div className="mb-2 text-[12.5px] font-semibold text-ink" style={{ color: 'var(--ink)' }}>
        {t('raceStatsTitle')}
      </div>

      {/* 结构化表头：用时、上行、下行、费用垂直贯通 */}
      <div className="grid grid-cols-[1fr_56px_52px_52px_44px] items-center gap-x-1.5 pb-1 text-[9.5px] text-ink-faint select-none whitespace-nowrap">
        <span className="truncate">{t('raceStatsColStage')}</span>
        <span className="text-right font-mono whitespace-nowrap">{t('raceStatsColTime')}</span>
        <span className="text-right font-mono whitespace-nowrap">↑ {t('raceStatsUp')}</span>
        <span className="text-right font-mono whitespace-nowrap">↓ {t('raceStatsDown')}</span>
        <span className="text-right font-mono whitespace-nowrap">{t('raceStatsCost')}</span>
      </div>
      {/* 逐阶段明细行 */}
      <div className="space-y-1.5 border-t py-2" style={{ borderColor: 'var(--line)' }}>
        {rows.map(([stage, s]) => (
          <div
            key={stage}
            className="grid grid-cols-[1fr_56px_52px_52px_44px] items-center gap-x-1.5 text-[11px]"
          >
            <span className="truncate font-medium text-ink" style={{ color: 'var(--ink)' }}>
              {stage === 'planning' && hasRacerC ? t('raceStagePlanningThree') : t(STAGE_KEY[stage])}
            </span>
            {stage === liveStage ? (
              <span className="flex items-center justify-end gap-1 font-mono text-[10.5px] tabular-nums text-accent whitespace-nowrap">
                {isLive && <BrandSpinner size={10} />}
                <span>{liveElapsed > 0 ? fmtDuration(s.durationMs + liveElapsed) : t('racePillRunningShort')}</span>
              </span>
            ) : (
              <span className="text-right font-mono text-[10.5px] tabular-nums text-ink-faint whitespace-nowrap">
                {fmtDuration(s.durationMs)}
              </span>
            )}
            <span className="text-right font-mono text-[10.5px] tabular-nums text-ink-soft whitespace-nowrap">
              {fmtTokens(s.inputTokens)}
            </span>
            <span className="text-right font-mono text-[10.5px] tabular-nums text-ink-soft whitespace-nowrap">
              {fmtTokens(s.outputTokens)}
            </span>
            <span className="text-right font-mono text-[10.5px] tabular-nums text-ink-faint whitespace-nowrap">
              {fmtCost(s.costUsd ?? 0, currency, cnyRate)}
            </span>
          </div>
        ))}
      </div>

      {/* 总计行：加顶边线与加粗高亮对齐 */}
      <div
        className="grid grid-cols-[1fr_56px_52px_52px_44px] items-center gap-x-1.5 border-t pt-2 text-[11px] font-semibold"
        style={{ borderColor: 'var(--line)' }}
      >
        <span className="truncate text-ink" style={{ color: 'var(--ink)' }}>
          {t('raceStatsTotal')}
        </span>
        <span className="text-right font-mono text-[11px] tabular-nums text-ink whitespace-nowrap">
          {fmtDuration(total.durationMs)}
        </span>
        <span className="text-right font-mono text-[11px] tabular-nums text-accent whitespace-nowrap">
          {fmtTokens(total.inputTokens)}
        </span>
        <span className="text-right font-mono text-[11px] tabular-nums text-accent whitespace-nowrap">
          {fmtTokens(total.outputTokens)}
        </span>
        <span className="text-right font-mono text-[11px] tabular-nums text-accent whitespace-nowrap">
          {fmtCost(total.costUsd ?? 0, currency, cnyRate)}
        </span>
      </div>
    </div>
  );
}
