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
import { fmtCost, fmtDurationPadded, fmtTokens } from '@shared/format';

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
  // 走针只在「本阶段有 AI 在跑」时启动：stageAt 由主进程按角色回合运行窗
  // 维护（等用户决策/批注/审核期间为空 → 停表，与 stats 用时同口径）。
  const ticking = race.stage !== 'done' && !race.interrupted && race.stageAt != null;
  const now = useNow(ticking);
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
          {t('raceStatsTotalTime')} {fmtDurationPadded(total.durationMs)} · {t('raceStatsTotalToken')} {fmtTokens(total.inputTokens + total.outputTokens)}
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
                    {ticking && <BrandSpinner size={10} />}
                    {/* 无 AI 在跑（等人工/故障待处理）时显示「已暂停」而不是
                        「进行中」—— 停表却报运行中会让人以为 AI 还在干活。 */}
                    <span>
                      {liveElapsed > 0
                        ? fmtDurationPadded(s.durationMs + liveElapsed)
                        : ticking
                          ? t('raceLaneRunning')
                          : t('raceStatsPaused')}
                    </span>
                  </span>
                ) : (
                  fmtDurationPadded(s.durationMs)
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
