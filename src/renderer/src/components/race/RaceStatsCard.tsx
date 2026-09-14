/**
 * RaceStatsCard — 赛后统计卡：总用时 / 总上下行 token / 估算费用 +
 * 逐阶段明细（用时、↑上行、其中缓存、实际上行、↓下行、≈费用）。
 * 数据来自 RaceGroup.stats（主进程编排器按阶段累计并持久化）。
 *
 * 口径备注：kimi code 会话无真实 token 上报（仅字符数估算），一律
 * 不参与 token 统计（与「用量」页同口径）；用时照常计入。费用为官方
 * 名义价折算 USD 的估算值，未匹配费率的模型不计入；展示币种随
 * settings.displayCurrency / cnyRate 折算（与用量页同口径）。
 */

import { useEffect, useState } from 'react';
import type { RaceGroup, RaceStageStats } from '@shared/race';
import { raceStageKey, useT } from '../../i18n';
import { RACE_WORK_STAGES } from '@shared/race';
import { useChatStore } from '../../store/chatStore';
import { BrandSpinner } from '../brand';
import { fmtCost } from '../UsageQuota';
import { fmtTokens } from '@shared/formatTokens';

/** 毫秒 → 人话时长（1h 02m / 4m 32s / 45s）。 */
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



export default function RaceStatsCard({ race }: { race: RaceGroup }): JSX.Element | null {
  const t = useT();
  const currency = useChatStore((s) => s.settings?.displayCurrency ?? 'usd');
  const cnyRate = useChatStore((s) => s.settings?.cnyRate ?? 7.2);
  const hasRacerC = Boolean(race.roles?.racerC);
  const isLive = race.stage !== 'done' && !race.interrupted;
  const now = useNow(isLive);
  const stats = race.stats;
  if (!stats) return null;
  const rows = RACE_WORK_STAGES.flatMap((stage) => {
    const s = stats[stage];
    return s ? [[stage, s] as const] : [];
  });
  if (rows.length === 0) return null;
  const liveStage = race.stage !== 'done' ? race.stage : null;
  const liveElapsed = liveStage && race.stageAt != null ? Math.max(0, now - race.stageAt) : 0;

  const total = rows.reduce<RaceStageStats>(
    (acc, [stage, s]) => {
      const isCur = stage === liveStage;
      const stageDuration = isCur ? s.durationMs + liveElapsed : s.durationMs;
      return {
        durationMs: acc.durationMs + stageDuration,
        inputTokens: acc.inputTokens + s.inputTokens,
        outputTokens: acc.outputTokens + s.outputTokens,
        cachedTokens: (acc.cachedTokens ?? 0) + (s.cachedTokens ?? 0),
        costUsd: (acc.costUsd ?? 0) + (s.costUsd ?? 0),
      };
    },
    { durationMs: 0, inputTokens: 0, outputTokens: 0 },
  );

  return (
    <div className="shrink-0 rounded-2xl border border-line bg-bg-panel p-4">
      <div className="mb-2 flex items-baseline gap-3 text-[13px] font-semibold text-ink">
        {t('raceStatsTitle')}
        <span className="font-mono text-[11px] font-normal text-ink-soft">
          {t('raceStatsTotalTime')} {fmtDuration(total.durationMs)} · {t('raceStatsTotalToken')} {fmtTokens(total.inputTokens + total.outputTokens)}
          （↑{fmtTokens(total.inputTokens)} / ↓{fmtTokens(total.outputTokens)}）· {t('raceStatsCost')} {fmtCost(total.costUsd ?? 0, currency, cnyRate)}
        </span>
      </div>
      <table className="w-full text-[11.5px]">
        <thead>
          <tr className="text-left text-[10.5px] text-ink-faint">
            <th className="py-1 font-normal">{t('raceStatsColStage')}</th>
            <th className="py-1 text-right font-normal">{t('raceStatsColTime')}</th>
            <th className="py-1 text-right font-normal">Σ token</th>
            <th className="py-1 text-right font-normal">{t('raceStatsUp')}</th>
            <th className="py-1 text-right font-normal">{t('raceStatsCached')}</th>
            <th className="py-1 text-right font-normal">{t('raceStatsActualUp')}</th>
            <th className="py-1 text-right font-normal">{t('raceStatsDown')}</th>
            <th className="py-1 text-right font-normal">{t('raceStatsCost')}</th>
          </tr>
        </thead>
        <tbody className="font-mono text-ink-soft">
          {rows.map(([stage, s]) => (
            <tr key={stage} className="border-t border-line/60">
              <td className="py-1 font-sans text-ink">{t(raceStageKey(stage, hasRacerC))}</td>
              <td className="py-1 text-right">
                {stage === liveStage ? (
                  <span className="flex items-center justify-end gap-1 font-mono text-[10.5px] tabular-nums text-accent whitespace-nowrap">
                    {isLive && <BrandSpinner size={10} />}
                    <span>{liveElapsed > 0 ? fmtDuration(s.durationMs + liveElapsed) : t('raceLaneRunning')}</span>
                  </span>
                ) : (
                  fmtDuration(s.durationMs)
                )}
              </td>
              <td className="py-1 text-right">{fmtTokens(s.inputTokens + s.outputTokens)}</td>
              <td className="py-1 text-right">{fmtTokens(s.inputTokens)}</td>
              <td className="py-1 text-right">{fmtTokens(s.cachedTokens ?? 0)}</td>
              <td className="py-1 text-right">{fmtTokens(s.inputTokens - (s.cachedTokens ?? 0))}</td>
              <td className="py-1 text-right">{fmtTokens(s.outputTokens)}</td>
              <td className="py-1 text-right tabular-nums">{fmtCost(s.costUsd ?? 0, currency, cnyRate)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-2 text-[10.5px] text-ink-faint">
        {t('raceStatsNote')}
      </div>
    </div>
  );
}
