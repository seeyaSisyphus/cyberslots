/**
 * RaceStatsCard — 手机端赛马统计卡（与桌面 race/RaceStatsCard 同数据源 race.stats）：
 *  总计行（总用时 / ↑下行 token / 估算费用）+ 逐阶段明细行。
 *  口径：kimi 会话无真实 token 上报不计入（与「用量」页同口径）；
 *  费用为官方名义价折算 USD 的估算值，未匹配费率的回合不计入。
 */

import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import type { RemoteRaceGroup, RemoteRaceStageStats } from '../rpc/protocol';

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

/** token 数紧凑展示（1.2k / 3.4M）。 */
function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

/** USD 估算费用（<1 美分显示下限）。 */
function fmtCost(usd: number): string {
  if (usd <= 0) return '$0.00';
  if (usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

export default function RaceStatsCard({ race }: { race: RemoteRaceGroup }): JSX.Element | null {
  const t = useT();
  const stats = race.stats;
  if (!stats) return null;
  const rows = ORDER.flatMap((stage) => {
    const s = stats[stage];
    return s ? [[stage, s] as const] : [];
  });
  if (rows.length === 0) return null;
  const total = rows.reduce<RemoteRaceStageStats>(
    (acc, [, s]) => ({
      durationMs: acc.durationMs + s.durationMs,
      inputTokens: acc.inputTokens + s.inputTokens,
      outputTokens: acc.outputTokens + s.outputTokens,
      costUsd: (acc.costUsd ?? 0) + (s.costUsd ?? 0),
    }),
    { durationMs: 0, inputTokens: 0, outputTokens: 0 },
  );

  return (
    <div className="mb-3 rounded-2xl px-3 py-3" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
      <div className="text-[12.5px] font-semibold" style={{ color: 'var(--ink)' }}>
        {t('raceStatsTitle')}
      </div>
      <div className="mt-1 font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--ink-soft)' }}>
        {t('raceStatsTotal')} {fmtDuration(total.durationMs)} · ↑{fmtTokens(total.inputTokens)} ↓{fmtTokens(total.outputTokens)} ·{' '}
        {fmtCost(total.costUsd ?? 0)}
      </div>
      <div className="mt-1.5 space-y-1">
        {rows.map(([stage, s]) => (
          <div key={stage} className="flex items-baseline gap-2 text-[11px]">
            <span className="shrink-0" style={{ color: 'var(--ink)' }}>
              {t(STAGE_KEY[stage])}
            </span>
            <span className="min-w-0 flex-1" />
            <span className="shrink-0 font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
              {fmtDuration(s.durationMs)} · ↑{fmtTokens(s.inputTokens)} ↓{fmtTokens(s.outputTokens)} · {fmtCost(s.costUsd ?? 0)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
