/**
 * PlanOnlyDoneSection — 桌面端 `plan_only` 只读完赛页（方案正文 + 3 出口 + 赛后统计）。
 *
 * 视觉约束（UI 公理 D2 / v12）：
 *  - 1 个主 CTA：Exit ①「交回主对话实施」（宿主忙时内联展开冷静接管确认条，绝不静默强杀）；
 *  - 1 行无边框次级按钮（禁 Box-in-Box）：Exit ②「引用到当前对话」+ Exit ③「转执行并审修」。
 */

import { useState } from 'react';
import { ArrowRight, Hammer, Maximize2, MessageSquarePlus } from 'lucide-react';

import { buildRaceCloneSource, hasActiveHostRace } from '@shared/raceM3Ui';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { SessionMeta } from '@shared/types';
import { useRaceHostRelayController } from '@shared-ui/hooks/useRaceHostRelayController';
import { adoptStrategyLabel, useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { showToast } from '../../store/toastStore';
import { BrandSpinner } from '../brand';
import MdLink from '../MdLink';
import { MdRender } from '../MdRender';
import { Tip } from '../Tip';
import ArtifactZoom from './ArtifactZoom';
import BattleReportThumbnail from './BattleReportThumbnail';
import RaceStatsCard from './RaceStatsCard';

function isSameOrDescendantSession(
  sessions: readonly Pick<SessionMeta, 'id' | 'parentId'>[],
  sessionId: string,
  ancestorSessionId: string,
): boolean {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const visited = new Set<string>();
  let currentId: string | undefined = sessionId;
  while (currentId && !visited.has(currentId)) {
    if (currentId === ancestorSessionId) return true;
    visited.add(currentId);
    currentId = byId.get(currentId)?.parentId;
  }
  return false;
}

export default function PlanOnlyDoneSection({
  race,
  onOpenBattleReport,
}: {
  race: RaceViewModel;
  onOpenBattleReport?: () => void;
}): JSX.Element {
  const t = useT();
  const [zoomed, setZoomed] = useState(false);
  const allRaces = useRaceStore((s) => s.races);
  const handoffToHost = useRaceStore((s) => s.handoffToHost);
  const fetchRaceArtifact = useRaceStore((s) => s.fetchRaceArtifact);
  const openSetup = useRaceStore((s) => s.openSetup);
  const selectSession = useChatStore((s) => s.selectSession);
  const addSelection = useChatStore((s) => s.addSelection);
  const sessions = useChatStore((s) => s.sessions);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const hostMeta = useChatStore((s) =>
    race.parentSessionId ? s.sessions.find((m) => m.id === race.parentSessionId) : undefined,
  );

  const quoteTargetSessionId =
    activeSessionId && race.parentSessionId && isSameOrDescendantSession(sessions, activeSessionId, race.parentSessionId)
      ? activeSessionId
      : race.parentSessionId;
  const finalPlanText = race.bodies?.finalPlan ?? '';
  const hasDeliverablePlan = Boolean(race.hasFinalPlan && race.delivered);
  const hostAvailable = Boolean(race.parentSessionId && hostMeta && !hostMeta.archived && !hostMeta.locked);
  const hostActive = hasActiveHostRace(Object.values(allRaces), race.parentSessionId, race.id);

  const relay = useRaceHostRelayController({
    raceId: race.id,
    finalPlanVersion: race.finalPlanVersion,
    canRelay: hasDeliverablePlan && hostAvailable,
    onHandoff: (req) => handoffToHost(req),
    onHandoffSuccess: (res) => {
      showToast({ message: t('raceExitHandoffSuccess'), kind: 'success' });
      selectSession(res.hostSessionId, { restoreRace: false });
    },
    onHandoffFailure: (res) => {
      showToast({
        message: t('raceExitHandoffFailed', { reason: res.error || res.reason }),
        kind: 'warn',
      });
    },
    onQuoteToChat: async () => {
      if (!quoteTargetSessionId) return;
      const body = finalPlanText || (await fetchRaceArtifact({ raceId: race.id, kind: 'finalPlan' }).catch(() => ''));
      if (!body.trim()) return;
      addSelection(quoteTargetSessionId, {
        id: crypto.randomUUID(),
        kind: 'race_artifact',
        raceId: race.id,
        artifactKind: 'finalPlan',
        title: `${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`,
        roleLabel: t('raceRoleJudge'),
        text: body,
      });
      showToast({ message: t('raceQuotedToChat'), kind: 'info' });
      selectSession(quoteTargetSessionId, { restoreRace: false });
    },
    onPrepareContinuePlan: async () => {
      if (finalPlanText.trim()) return finalPlanText;
      return fetchRaceArtifact({ raceId: race.id, kind: 'finalPlan' }).catch(() => '');
    },
    onContinueBuildAudit: (payload) => {
      if (race.parentSessionId && hostMeta) {
        selectSession(race.parentSessionId, { restoreRace: false });
      }
      openSetup(buildRaceCloneSource(race), {
        mode: payload.mode,
        sourcePlan: payload.sourcePlan,
        continuation: payload.continuation,
        continuationRequestId: payload.continuationRequestId,
      });
    },
  });

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-3">
      {hasDeliverablePlan ? (
        <div className="flex min-h-0 flex-1 flex-col rounded-2xl border border-line bg-bg-panel p-5 overflow-hidden">
          <div className="mb-2 flex shrink-0 items-center gap-2">
            <span className="text-[14px] font-semibold text-ink">{t('raceFinalPlan')}</span>
            {race.finalPlanVersion > 0 && (
              <span className="rounded-md border border-line px-1.5 py-0.5 font-mono text-[10.5px] text-ink-faint">
                v{race.finalPlanVersion}
              </span>
            )}
            {race.adoptStrategy && (
              <span className="text-[11px] text-ink-faint">
                {t('raceStrategyLabel', { strategy: adoptStrategyLabel(t, race.adoptStrategy) })}
              </span>
            )}
            {finalPlanText && (
              <Tip content={t('raceZoom')}>
                <button
                  type="button"
                  onClick={() => setZoomed(true)}
                  className="ml-auto rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <Maximize2 size={13} />
                </button>
              </Tip>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {finalPlanText ? (
              <MdRender text={finalPlanText} className="md-body text-[13px]" a={MdLink} />
            ) : (
              <div className="py-6 text-center text-[12px] text-ink-faint">{t('raceJudgeNoFinal')}</div>
            )}
          </div>
        </div>
      ) : (
        <div className="flex shrink-0 items-center justify-between gap-4 rounded-2xl border border-line bg-bg-panel px-4 py-3 text-[13px] text-ink">
          <div className="min-w-0 flex-1">
            {t('raceDoneEnded')}
            <span className="ml-1 text-[12px] text-ink-faint">{t('raceDoneKept')}</span>
          </div>
          {onOpenBattleReport && <BattleReportThumbnail race={race} onOpen={onOpenBattleReport} compact />}
        </div>
      )}

      {hasDeliverablePlan && (
        <div
          data-testid="plan-only-done-exits"
          className="shrink-0 rounded-2xl border border-line bg-bg-panel p-4"
        >
          <div className="mb-3 flex items-center justify-between gap-3">
            <span className="min-w-0 flex-1 text-[12.5px] text-ink-soft">{t('raceDonePlanFinalized')}</span>
            {onOpenBattleReport && <BattleReportThumbnail race={race} onOpen={onOpenBattleReport} compact />}
          </div>
          {hostAvailable && (
            <>
              <button
                type="button"
                data-testid="race-exit-handoff-host"
                disabled={relay.busy}
                onClick={() => void relay.triggerHandoff()}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-[13px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
              >
                {relay.busy ? <BrandSpinner size={13} color="#fff" /> : <ArrowRight size={14} />}
                <span>{relay.busy ? t('raceExitHandoffHostBusy') : t('raceExitHandoffHost')}</span>
              </button>

              {relay.phase === 'confirm_takeover' && (
                <div
                  data-testid="race-exit-takeover-confirm"
                  className="mt-2.5 rounded-xl bg-warn/10 px-3.5 py-2.5 text-[12px]"
                >
                  <div className="font-semibold text-warn">{t('raceExitHandoffTakeoverTitle')}</div>
                  <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-soft">
                    {t('raceExitHandoffTakeoverDesc')}
                  </p>
                  <div className="mt-2 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={relay.busy}
                      onClick={relay.cancelTakeover}
                      className="rounded-lg px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('cancel')}
                    </button>
                    <button
                      type="button"
                      disabled={relay.busy}
                      onClick={() => void relay.triggerHandoff({ confirmTakeover: true })}
                      className="rounded-lg bg-warn px-3 py-1 text-[11.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
                    >
                      {t('raceExitHandoffTakeoverConfirm')}
                    </button>
                  </div>
                </div>
              )}

              {/* 次级出口：无边框幽灵行（遵循 D2 禁 Box-in-Box） */}
              <div className="mt-2 flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  data-testid="race-exit-quote-discuss"
                  disabled={relay.quoting}
                  onClick={() => void relay.triggerQuoteToChat()}
                  className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
                >
                  <MessageSquarePlus size={13} />
                  <span>{t(quoteTargetSessionId === race.parentSessionId ? 'raceExitQuoteDiscuss' : 'raceQuoteToChat')}</span>
                </button>
                <span className="select-none text-ink-faint/40" aria-hidden>·</span>
                <Tip content={hostActive ? t('raceHostActiveNoNewTip') : undefined} disabled={!hostActive}>
                  <button
                    type="button"
                    data-testid="race-exit-continue-build"
                    disabled={hostActive || relay.continuing}
                    onClick={() => void relay.triggerContinueBuildAudit()}
                    className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Hammer size={13} />
                    <span>{t('raceExitContinueBuildAudit')}</span>
                  </button>
                </Tip>
              </div>
            </>
          )}
        </div>
      )}

      {/* 完赛卡已内嵌迷你海报预览入口，统计卡不再重复渲染导出战报按钮 */}
      <RaceStatsCard race={race} />
      {zoomed && finalPlanText && (
        <ArtifactZoom
          title={t('raceJudgePlanTitle', { v: race.finalPlanVersion })}
          text={finalPlanText}
          onClose={() => setZoomed(false)}
        />
      )}
    </div>
  );
}
