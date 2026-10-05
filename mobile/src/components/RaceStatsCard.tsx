/**
 * RaceStatsCard — 手机端赛马统计卡（与桌面 race/RaceStatsCard 同数据源 race.stats）：
 *  总计行（总用时 / ↑下行 token / 估算费用）+ 逐阶段明细行。
 *  口径：kimi 会话无真实 token 上报不计入（与「用量」页同口径）；
 *  费用为官方名义价折算 USD 的估算值，未匹配费率的回合不计入；
 *  展示币种随 settings.displayCurrency / cnyRate 折算（与用量页同口径）；
 *  时长 / token / 费用格式化消费 @shared/format 真源，端内不再自持副本。
 */
import { useEffect, useState } from 'react';
import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import type { RemoteRaceGroup, RemoteRaceStageStats } from '../rpc/protocol';
import { fmtCost, fmtDurationPadded, fmtTokens } from '@shared/format';

const ORDER = ['planning', 'rebuttal', 'judging', 'building', 'auditing', 'repairing'] as const;

const STAGE_KEY: Record<(typeof ORDER)[number], MobileMsgKey> = {
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
};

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

export default function RaceStatsCard({ race }: { race: RemoteRaceGroup }): JSX.Element | null {
  const t = useT();
  const settings = useRemoteStore((s) => s.settings);
  const currency = (settings?.displayCurrency ?? 'usd') as 'usd' | 'cny';
  const cnyRate = settings?.cnyRate ?? 7.2;
  // 走针只在「本阶段有 AI 在跑」时启动（stageAt 为空 = 等人工/无在飞回合）。
  const ticking = race.stage !== 'done' && !race.interrupted && race.stageAt != null;
  const now = useNow(ticking);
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
                {ticking && <BrandSpinner size={10} />}
                {/* 无 AI 在跑（等人工/故障待处理）时显示「已暂停」而不是
                    「进行中」—— 停表却报运行中会让人以为 AI 还在干活。 */}
                <span>
                  {liveElapsed > 0
                    ? fmtDurationPadded(s.durationMs + liveElapsed)
                    : ticking
                      ? t('racePillRunningShort')
                      : t('raceStatsPaused')}
                </span>
              </span>
            ) : (
              <span className="text-right font-mono text-[10.5px] tabular-nums text-ink-faint whitespace-nowrap">
                {fmtDurationPadded(s.durationMs)}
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
          {fmtDurationPadded(total.durationMs)}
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
