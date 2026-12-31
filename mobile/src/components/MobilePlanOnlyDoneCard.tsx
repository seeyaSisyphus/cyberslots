/**
 * MobilePlanOnlyDoneCard — 手机端 `plan_only` 只读完赛页三出口卡片（与桌面 PlanOnlyDoneSection 同构）。
 *
 * 三出口（v12 / UI 公理 D2 禁 Box-in-Box）：
 *  - 1 个主 CTA：Exit ①「交回主对话实施」（遇宿主忙内联展开冷静接管确认条）；
 *  - 1 行无边框次级按钮：Exit ②「带回主对话讨论」+ Exit ③「转执行并审修」。
 */

import { ArrowRight, Hammer, MessageSquarePlus } from 'lucide-react';

import { raceArtifactCacheKey } from '@shared/raceArtifactCacheKey';
import { buildRaceCloneSource, hasActiveHostRace } from '@shared/raceM3Ui';
import type { RaceViewModel } from '@shared/raceViewModel';
import { useRaceHostRelayController } from '@shared-ui/hooks/useRaceHostRelayController';
import { useT } from '../i18n';
import { client, useRemoteStore } from '../store/remoteStore';
import { useRaceBattleReportStore } from '../store/raceBattleReportStore';
import { BrandSpinner } from './BrandSpinner';
import MobileBattleReportThumbnail from './MobileBattleReportThumbnail';
import type { RemoteRaceArtifact, RemoteRaceArtifactKind } from '../rpc/protocol';

export default function MobilePlanOnlyDoneCard({
  race,
  hostAvailable,
  onQuoteFinalPlan,
}: {
  race: RaceViewModel<string>;
  hostAvailable: boolean;
  onQuoteFinalPlan: (text: string, title: string, kind: RemoteRaceArtifactKind) => void;
}): JSX.Element | null {
  const t = useT();
  const allRaces = useRemoteStore((s) => s.races);
  const raceViewModels = useRemoteStore((s) => s.raceViewModels);
  const handoffRaceToHost = useRemoteStore((s) => s.handoffRaceToHost);
  const setRaceFireClone = useRemoteStore((s) => s.setRaceFireClone);
  const setRaceFirePrefill = useRemoteStore((s) => s.setRaceFirePrefill);
  const showToast = useRemoteStore((s) => s.showToast);
  const openBattleReport = useRaceBattleReportStore((s) => s.open);

  const hasDeliverablePlan = Boolean(race.hasFinalPlan && race.delivered);
  const hostActive = hasActiveHostRace(
    Object.values(raceViewModels ?? {}).length > 0
      ? Object.values(raceViewModels ?? {})
      : Array.isArray(allRaces)
        ? allRaces
        : [],
    race.parentSessionId,
    race.id,
  );

  const fetchFinalPlan = async (): Promise<string> => {
    const cached = useRemoteStore.getState().raceArtifacts[raceArtifactCacheKey(race.id, 'finalPlan')];
    if (cached?.trim()) return cached;
    try {
      const res = await client.call<RemoteRaceArtifact>(
        'race.artifact',
        { raceId: race.id, kind: 'finalPlan' },
        30_000,
      );
      return res.text ?? '';
    } catch {
      return '';
    }
  };

  const relay = useRaceHostRelayController({
    raceId: race.id,
    finalPlanVersion: race.finalPlanVersion,
    canRelay: hasDeliverablePlan && hostAvailable,
    onHandoff: (req) => handoffRaceToHost(req),
    onHandoffSuccess: (res) => {
      showToast(t('raceExitHandoffSuccess'));
      location.hash = `session/${res.hostSessionId}`;
    },
    onHandoffFailure: (res) => {
      showToast(t('raceExitHandoffFailed', { reason: res.error || res.reason }));
    },
    onQuoteToChat: async () => {
      const text = await fetchFinalPlan();
      if (!text.trim()) return;
      onQuoteFinalPlan(text, t('raceFinalPlanTitle'), 'finalPlan');
    },
    onPrepareContinuePlan: fetchFinalPlan,
    onContinueBuildAudit: (payload) => {
      if (!race.parentSessionId) return;
      setRaceFireClone(buildRaceCloneSource(race));
      setRaceFirePrefill({
        parentSessionId: race.parentSessionId,
        mode: payload.mode,
        sourcePlan: payload.sourcePlan,
        continuation: payload.continuation,
        continuationRequestId: payload.continuationRequestId,
      });
      location.hash = `session/${race.parentSessionId}`;
    },
  });

  if (!hasDeliverablePlan) return null;

  return (
    <div
      data-testid="mobile-plan-only-done-exits"
      className="mb-3 rounded-2xl border px-3.5 py-3"
      style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
    >
      <div className="mb-2.5 flex items-center justify-between gap-2.5">
        <div className="min-w-0 flex-1 text-[11.5px] leading-relaxed text-ink-soft">{t('raceDonePlanFinalized')}</div>
        <MobileBattleReportThumbnail
          race={race}
          compact
          onOpen={() => openBattleReport(race.id)}
        />
      </div>
      {hostAvailable && (
        <>
          <button
            type="button"
            data-testid="mobile-race-exit-handoff-host"
            disabled={relay.busy}
            onClick={() => void relay.triggerHandoff()}
            className="flex h-9 w-full items-center justify-center gap-1.5 rounded-xl text-[13px] font-semibold text-white transition active:scale-[0.99] disabled:opacity-40"
            style={{ background: 'var(--accent)' }}
          >
            {relay.busy ? <BrandSpinner size={13} color="#fff" /> : <ArrowRight size={14} />}
            <span>{relay.busy ? t('raceExitHandoffHostBusy') : t('raceExitHandoffHost')}</span>
          </button>

          {relay.phase === 'confirm_takeover' && (
            <div
              data-testid="mobile-race-exit-takeover-confirm"
              className="mt-2.5 rounded-xl px-3 py-2.5 text-[11.5px]"
              style={{ background: 'color-mix(in srgb, var(--warn) 12%, var(--bg-panel))' }}
            >
              <div className="font-semibold" style={{ color: 'var(--warn)' }}>
                {t('raceExitHandoffTakeoverTitle')}
              </div>
              <p className="mt-0.5 leading-relaxed text-ink-soft">{t('raceExitHandoffTakeoverDesc')}</p>
              <div className="mt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={relay.busy}
                  onClick={relay.cancelTakeover}
                  className="rounded-lg px-2.5 py-1 text-[11.5px] text-ink-soft active:bg-bg-hover"
                >
                  {t('cancel')}
                </button>
                <button
                  type="button"
                  disabled={relay.busy}
                  onClick={() => void relay.triggerHandoff({ confirmTakeover: true })}
                  className="rounded-lg px-3 py-1 text-[11.5px] font-semibold text-white active:scale-95 disabled:opacity-40"
                  style={{ background: 'var(--warn)' }}
                >
                  {t('raceExitHandoffTakeoverConfirm')}
                </button>
              </div>
            </div>
          )}

          {/* 次级出口：无边框幽灵按钮行（遵循 D2） */}
          <div className="mt-2 flex items-center justify-center gap-2">
            <button
              type="button"
              data-testid="mobile-race-exit-quote-discuss"
              disabled={relay.quoting}
              onClick={() => void relay.triggerQuoteToChat()}
              className="flex h-8 items-center justify-center gap-1 rounded-lg px-2.5 text-[11.5px] text-ink-soft transition active:scale-[0.98] active:bg-bg-hover disabled:opacity-40"
            >
              <MessageSquarePlus size={12} />
              <span>{t('raceExitQuoteDiscuss')}</span>
            </button>
            <span className="select-none text-[11px]" style={{ color: 'var(--line)' }} aria-hidden>·</span>
            <button
              type="button"
              data-testid="mobile-race-exit-continue-build"
              disabled={hostActive || relay.continuing}
              onClick={() => void relay.triggerContinueBuildAudit()}
              className="flex h-8 items-center justify-center gap-1 rounded-lg px-2.5 text-[11.5px] text-ink-soft transition active:scale-[0.98] active:bg-bg-hover disabled:opacity-40"
            >
              <Hammer size={12} />
              <span>{t('raceExitContinueBuildAudit')}</span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}
