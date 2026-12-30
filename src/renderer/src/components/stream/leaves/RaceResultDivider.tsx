/**
 * RaceResultDivider — 赛马结果里程碑卡片（赛马完成后回流到宿主对话的时间线节点）。
 * 采用克制轻柔的提问同系底衬（bg-bg-hover/65 + 极淡描边），避免在长文流里混入正文。
 * 从 MessageItem.tsx 抽出至 stream/leaves/（设计 §3.5 宿主叶子）。
 *
 * 徽标两轴正交（v12）：
 *  - 模式轴（`deliveryKind === 'plan'`）唯一决定 `plan_only` 语义；
 *  - 审计轴（`auditStatus === 'not_run'`）仅抑制审计徽标并阻断人工放行推断；
 *  - 所有徽标裁决统一委托 `@shared/raceResultReport#resolveRaceResultCardBadges`。
 */

import { ArrowUpRight, Image as ImageIcon } from 'lucide-react';

import { deriveRaceResultHandoffDisplayState } from '@shared/domain/session';
import { resolveRaceResultCardBadges } from '@shared/raceResultReport';
import type { UnifiedMessage } from '@shared/types';
import { useT } from '../../../i18n';
import { useRaceStore } from '../../../store/raceStore';
import { RaceHorse } from '../../RaceHorse';

const PILL_BASE = 'inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-md px-1.5 text-[10.5px] leading-none';

export function RaceResultDivider({
  msg,
}: {
  msg: Extract<UnifiedMessage, { kind: 'user' | 'race_result' }>;
}): JSX.Element {
  const t = useT();
  const r = msg.raceResult!;
  const openRace = useRaceStore((s) => s.openRace);
  const openBattleReport = useRaceStore((s) => s.openBattleReport);
  const badges = resolveRaceResultCardBadges(r);
  const handoffDisplay = msg.kind === 'race_result' ? deriveRaceResultHandoffDisplayState(msg.handoff) : undefined;

  const titleText =
    badges.titleKind === 'plan_only'
      ? t('raceResultPlanOnly')
      : badges.titleKind === 'audit'
        ? t('raceResultAuditSummaryTitle')
        : t('raceResultTitle');

  const auditBadge =
    badges.auditBadgeKind === 'passed' ? (
      <span className={`${PILL_BASE} bg-ok/10 font-medium text-ok`}>
        {t('raceResultAuditPassed')}
      </span>
    ) : badges.auditBadgeKind === 'failed' ? (
      <span className={`${PILL_BASE} bg-warn/10 font-medium text-warn`}>
        {t('raceResultAuditFailed')}
      </span>
    ) : null;

  const deliveryBadge = (() => {
    switch (badges.deliveryBadgeKind) {
      case 'plan_finalized':
        return (
          <span className={`${PILL_BASE} bg-ok/10 font-medium text-ok`}>
            {t('raceResultPlanFinalized')}
          </span>
        );
      case 'plan_not_finalized':
        return (
          <span className={`${PILL_BASE} bg-err/10 font-medium text-err`}>
            {t('raceResultPlanNotFinalized')}
          </span>
        );
      case 'overridden':
        return (
          <span className={`${PILL_BASE} bg-warn/10 font-medium text-warn`}>
            {t('raceResultDeliveredOverride')}
          </span>
        );
      case 'delivered':
        return (
          <span className={`${PILL_BASE} bg-ok/10 font-medium text-ok`}>
            {t('raceResultDelivered')}
          </span>
        );
      case 'reopened':
        return (
          <span className={`${PILL_BASE} bg-warn/10 font-medium text-warn`}>
            {t('raceResultReopened')}
          </span>
        );
      case 'not_delivered':
      default:
        return (
          <span className={`${PILL_BASE} bg-err/10 font-medium text-err`}>
            {t('raceResultNotDelivered')}
          </span>
        );
    }
  })();

  const handoffLabel =
    handoffDisplay === 'pending'
      ? t('raceResultHandoffPending')
      : handoffDisplay === 'inline-consumed'
        ? t('raceResultHandoffInline')
        : handoffDisplay === 'consumed'
          ? t('raceResultHandoffConsumed')
          : null;

  return (
    <div
      data-race-result-card=""
      data-race-handoff-state={handoffDisplay}
      className="my-2 flex w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-1 rounded-2xl border border-line/40 bg-bg-hover/65 px-3.5 py-2 text-[11.5px] text-ink-faint select-none"
    >
      <span className="inline-flex h-5 shrink-0 items-center text-ink">
        <RaceHorse size={16} />
      </span>
      <span className="inline-flex h-5 shrink-0 items-center font-medium leading-none text-ink">{titleText}</span>
      {badges.showVersion && (
        <span className="inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-md bg-bg-active/70 px-1.5 font-mono text-[10px] leading-none text-ink-faint">
          v{r.version}
        </span>
      )}
      {auditBadge}
      {deliveryBadge}
      {r.repairRound > 0 && (
        <span className={`${PILL_BASE} bg-bg-input text-ink-faint`}>
          {t('raceResultRepairRound', { n: r.repairRound })}
        </span>
      )}
      {handoffLabel && (
        <span className={`${PILL_BASE} bg-bg-input text-ink-faint`}>
          {handoffLabel}
        </span>
      )}
      <button
        type="button"
        data-testid="race-result-battle-report-btn"
        onClick={() => openBattleReport(r.raceId)}
        className="ml-1 inline-flex h-5 shrink-0 items-center gap-0.5 whitespace-nowrap rounded-md px-1.5 text-[11px] leading-none text-accent transition hover:bg-accent-soft"
      >
        <ImageIcon size={11} className="shrink-0" />
        <span>{t('raceBattleReportResultBtn')}</span>
      </button>
      <button
        type="button"
        onClick={() => openRace(r.raceId)}
        className="inline-flex h-5 shrink-0 items-center gap-0.5 whitespace-nowrap rounded-md px-1.5 text-[11px] leading-none text-ink-soft transition hover:bg-bg-active/50 hover:text-accent"
      >
        <span>{t('raceResultViewFull')}</span>
        <ArrowUpRight size={11} className="shrink-0" />
      </button>
    </div>
  );
}
