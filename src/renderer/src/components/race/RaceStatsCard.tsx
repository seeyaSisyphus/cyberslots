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

import type { RaceGroup } from '@shared/race';
import { formatRaceStatsCost, resolveRaceStats, stageAccumulatedMs } from '@shared/race';
import { raceStageKey, useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { BrandSpinner } from '../brand';
import { fmtDurationPadded, fmtTokens } from '@shared/format';
import { useRaceNow } from './StageElapsed';


export default function RaceStatsCard({ race }: { race: RaceGroup }): JSX.Element | null {
  const t = useT();
  const currency = useChatStore((s) => s.settings?.displayCurrency ?? 'usd');
  const cnyRate = useChatStore((s) => s.settings?.cnyRate ?? 7.2);
  const hasRacerC = Boolean(race.roles?.racerC);
  // 走针只在「本阶段有 AI 在跑」时启动：stageAt 由主进程按角色回合运行窗
  // 维护（等用户决策/批注/审核期间为空 → 停表，与 stats 用时同口径）。
  const ticking = race.stage !== 'done' && !race.interrupted && race.stageAt != null;
  const now = useRaceNow(ticking);
  const currentStageElapsedMs =
    race.stage !== 'done'
      ? stageAccumulatedMs(race.stats, race.stage) +
        (race.stageAt != null ? Math.max(0, now - race.stageAt) : 0)
      : 0;
  const resolved = resolveRaceStats(race, currentStageElapsedMs);
  if (!resolved) return null;
  const { rows, total, liveStage } = resolved;
  const anySettled = rows.some((r) => r.settled);

  return (
    <div className="shrink-0 rounded-2xl border border-line bg-bg-panel p-4">
      <div className="mb-2 flex items-baseline gap-3 text-[13px] font-semibold text-ink">
        {t('raceStatsTitle')}
        <span className="font-mono text-[11px] font-normal text-ink-soft">
          {t('raceStatsTotalTime')} {fmtDurationPadded(total.durationMs)}
          {anySettled && (
            <>
              {' '}
              · {t('raceStatsTotalToken')} {fmtTokens(total.inputTokens + total.outputTokens)}
              {t('punctParenOpen')}↑{fmtTokens(total.inputTokens)} / ↓{fmtTokens(total.outputTokens)}{t('punctParenClose')}· {t('raceStatsCost')}{' '}
              {formatRaceStatsCost(total.costUsd, resolved.costPartial, currency, cnyRate)}
            </>
          )}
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
          {rows.map(({ stage, stats: s, settled, durationMs }) => (
            <tr key={stage} className="border-t border-line/60">
              <td className="py-1 font-sans text-ink">{t(raceStageKey(stage, hasRacerC))}</td>
              <td className="py-1 text-right">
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
                          : t('raceLaneRunning')}
                    </span>
                  </span>
                ) : (
                  fmtDurationPadded(durationMs)
                )}
              </td>
              <td className="py-1 text-right">{settled ? fmtTokens(s.inputTokens + s.outputTokens) : '—'}</td>
              <td className="py-1 text-right">{settled ? fmtTokens(s.inputTokens) : '—'}</td>
              <td className="py-1 text-right">{settled ? fmtTokens(s.cachedTokens ?? 0) : '—'}</td>
              <td className="py-1 text-right">{settled ? fmtTokens(s.inputTokens - (s.cachedTokens ?? 0)) : '—'}</td>
              <td className="py-1 text-right">{settled ? fmtTokens(s.outputTokens) : '—'}</td>
              <td className="py-1 text-right tabular-nums">{settled ? formatRaceStatsCost(s.costUsd, s.costPartial, currency, cnyRate) : '—'}</td>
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
