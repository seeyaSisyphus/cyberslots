/**
 * RaceStatsCard — 手机端赛马统计卡（与桌面 race/RaceStatsCard 同数据源 race.stats）：
 *  总计行（总用时 / ↑下行 token / 估算费用）+ 逐阶段明细行。
 *  口径：kimi 会话无真实 token 上报不计入（与「用量」页同口径）；
 *  费用为官方名义价折算 USD 的估算值，未匹配费率的回合不计入；
 *  展示币种随 settings.displayCurrency / cnyRate 折算（与用量页同口径）；
 *  统计计算与格式化均复用 @shared/race（resolveRaceStats）与 @shared/format。
 */
import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { useMonotonicElapsed } from '../hooks/useMonotonicElapsed';
import { useRemoteStore } from '../store/remoteStore';
import { useRaceBattleReportStore } from '../store/raceBattleReportStore';
import { BrandSpinner } from './BrandSpinner';
import { FileText } from 'lucide-react';
import { fmtDurationPadded, fmtTokens } from '@shared/format';
import { canExportRaceBattleReport } from '@shared/raceBattleReport';
import { formatRaceStatsCost, resolveRaceStats, stageAccumulatedMs, type RaceWorkStage } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';

const STAGE_KEY: Record<RaceWorkStage, MobileMsgKey> = {
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
};

export default function RaceStatsCard({
  race,
  hideBattleReport = false,
}: {
  race: RaceViewModel<string>;
  /** 完赛横幅/定稿卡已展示迷你海报入口时置为 true，避免同屏双入口重复。 */
  hideBattleReport?: boolean;
}): JSX.Element | null {
  const t = useT();
  const settings = useRemoteStore((s) => s.settings);
  const openBattleReport = useRaceBattleReportStore((s) => s.open);
  const currency = (settings?.displayCurrency ?? 'usd') as 'usd' | 'cny';
  const cnyRate = settings?.cnyRate ?? 7.2;
  // 走针只在「本阶段有 AI 在跑」时启动（权威时钟由主进程预计算 stageClock）。
  const ticking = race.stageClock.running;
  const currentStageElapsedMs = useMonotonicElapsed({
    elapsedMs: race.stageClock.elapsedMs,
    clockId: race.stageClock.clockId,
    ticking,
    fallbackBaseMs: stageAccumulatedMs(race.stats, race.stage),
    fallbackSinceMs: race.stageAt,
  });
  const resolved = resolveRaceStats(race, currentStageElapsedMs);
  if (!resolved) return null;
  const { rows, total, liveStage } = resolved;
  const anySettled = rows.some((r) => r.settled);
  const hasRacerC = Boolean(race.roles.racerC);
  const canExportReport = !hideBattleReport && canExportRaceBattleReport(race);

  return (
    <div className="mb-3 rounded-2xl px-3.5 py-3" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[12.5px] font-semibold text-ink" style={{ color: 'var(--ink)' }}>
          {t('raceStatsTitle')}
        </span>
        {canExportReport && (
          <button
            type="button"
            data-testid="mobile-race-stats-battle-report-btn"
            onClick={() => openBattleReport(race.id)}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-accent transition active:scale-95 active:bg-bg-hover/70"
          >
            <FileText size={11} className="shrink-0" />
            <span className="whitespace-nowrap">{t('raceBattleReportBtn')}</span>
          </button>
        )}
      </div>

      {/* 结构化表头：用时、上行、下行、费用垂直贯通 */}
      <div className="grid grid-cols-[1fr_56px_52px_52px_56px] items-center gap-x-1.5 pb-1 text-[9.5px] text-ink-faint select-none whitespace-nowrap">
        <span className="truncate">{t('raceStatsColStage')}</span>
        <span className="text-right font-mono whitespace-nowrap">{t('raceStatsColTime')}</span>
        <span className="text-right font-mono whitespace-nowrap">↑ {t('raceStatsUp')}</span>
        <span className="text-right font-mono whitespace-nowrap">↓ {t('raceStatsDown')}</span>
        <span className="text-right font-mono whitespace-nowrap">{t('raceStatsCost')}</span>
      </div>
      {/* 逐阶段明细行 */}
      <div className="space-y-1.5 border-t py-2" style={{ borderColor: 'var(--line)' }}>
        {rows.map(({ stage, stats: s, settled, durationMs }) => (
          <div
            key={stage}
            className="grid grid-cols-[1fr_56px_52px_52px_56px] items-center gap-x-1.5 text-[11px]"
          >
            <span className="truncate font-medium text-ink" style={{ color: 'var(--ink)' }}>
              {stage === 'planning' && hasRacerC ? t('raceStagePlanningThree') : t(STAGE_KEY[stage])}
            </span>
            {stage === liveStage ? (
              <span className="flex items-center justify-end gap-1 font-mono text-[10.5px] tabular-nums text-accent whitespace-nowrap">
                {ticking && <BrandSpinner size={10} />}
                {/* 无 AI 在跑（等人工/故障待处理）时显示「已暂停」而不是
                    「进行中」—— 停表却报运行中会让人以为 AI 还在干活。 */}
                <span>
                  {!ticking
                    ? t('raceStatsPaused')
                    : durationMs > 0
                      ? fmtDurationPadded(durationMs)
                      : t('racePillRunningShort')}
                </span>
              </span>
            ) : (
              <span className="text-right font-mono text-[10.5px] tabular-nums text-ink-faint whitespace-nowrap">
                {fmtDurationPadded(durationMs)}
              </span>
            )}
            <span className="text-right font-mono text-[10.5px] tabular-nums text-ink-soft whitespace-nowrap">
              {settled ? fmtTokens(s.inputTokens) : '—'}
            </span>
            <span className="text-right font-mono text-[10.5px] tabular-nums text-ink-soft whitespace-nowrap">
              {settled ? fmtTokens(s.outputTokens) : '—'}
            </span>
            <span className="text-right font-mono text-[10.5px] tabular-nums text-ink-faint whitespace-nowrap">
              {settled ? formatRaceStatsCost(s.costUsd, s.costPartial, currency, cnyRate) : '—'}
            </span>
          </div>
        ))}
      </div>

      {/* 总计行：加顶边线与加粗高亮对齐 */}
      <div
        className="grid grid-cols-[1fr_56px_52px_52px_56px] items-center gap-x-1.5 border-t pt-2 text-[11px] font-semibold"
        style={{ borderColor: 'var(--line)' }}
      >
        <span className="truncate text-ink" style={{ color: 'var(--ink)' }}>
          {t('raceStatsTotal')}
        </span>
        <span className="text-right font-mono text-[11px] tabular-nums text-ink whitespace-nowrap">
          {fmtDurationPadded(total.durationMs)}
        </span>
        <span className="text-right font-mono text-[11px] tabular-nums text-accent whitespace-nowrap">
          {anySettled ? fmtTokens(total.inputTokens) : '—'}
        </span>
        <span className="text-right font-mono text-[11px] tabular-nums text-accent whitespace-nowrap">
          {anySettled ? fmtTokens(total.outputTokens) : '—'}
        </span>
        <span className="text-right font-mono text-[11px] tabular-nums text-accent whitespace-nowrap">
          {anySettled ? formatRaceStatsCost(total.costUsd, resolved.costPartial, currency, cnyRate) : '—'}
        </span>
      </div>
    </div>
  );
}
