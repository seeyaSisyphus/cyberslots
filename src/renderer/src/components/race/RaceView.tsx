/**
 * RaceView — 赛马全屏视图：顶栏（返回/任务/阶段/中止）+ 赛程电路 HUD +
 * 按阶段切换主区（双泳道竞速 / 裁判台 / Builder+审计 / 完成）。
 * 收敛后角色会话仍是普通 session，可在侧栏继续使用（毕业机制）。
 */

import { ArrowLeft, ArrowUpRight, CircleAlert, CopyPlus, ListChecks, Maximize2, MessageCircle, OctagonX, RotateCcw, Share2, SlidersHorizontal, X } from 'lucide-react';
import { Tip } from '../Tip';
import { LayerScopeProvider } from '../../layers/LayerScope';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { BrandHero, BrandSpinner } from '../brand';
import { RaceHorse } from '../RaceHorse';

import type { EngineId } from '@shared/types';
import type { RaceStage, RacerRole } from '@shared/race';
import { formatAuditIssueCount, hasAuditBody, RACER_ROLES, resolveRaceWorkflowMode } from '@shared/race';
import { canExportRaceBattleReport } from '@shared/raceBattleReport';
import { RACE_FLOW_SPECS } from '@shared/raceFlow';
import { activeAuditorRoles, resolveAuditRoleLabels, type AuditorRole } from '@shared/raceAuditRoles';
import { RACE_CONFIRM_ARMED_TIMEOUT_MS } from '@shared/raceSpec';
import { resolveRaceRoleDisplayStatus } from '@shared/raceRoleState';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { useRaceAuditOverrideController } from '@shared-ui/hooks/useRaceAuditOverrideController';
import {
  raceDisplayStatusKey,
  raceRoleKey,
  raceRoleShortKey,
  raceStageKey,
  useT,
  type MsgKey,
  type TParams,
} from '../../i18n';
import { countSeedEntries } from '@shared/raceSeed';
import { useChatStore } from '../../store/chatStore';
import { useEngineCatalogs, useEngineModelLabel } from '../../hooks/useEngineCatalogs';
import { useRaceStore } from '../../store/raceStore';
import { ENGINE_LABELS } from '../EngineIcon';
import MdLink from '../MdLink';
import { MdRender } from '../MdRender';
import ArtifactZoom, { type ArtifactZoomTab } from './ArtifactZoom';
import ArtifactsPreview from './ArtifactsPreview';
import AuditLanes from './AuditLanes';
import { RaceAuditVoteSummary } from './RaceAuditVoteSummary';
import JudgePanel from './JudgePanel';
import RaceCircuit from './RaceCircuit';
import RaceLane from './RaceLane';
import { CwdWriteConflictStrip, ReopenActionBar } from './RaceM3Controls';
import RaceSteerRail from './RaceSteerRail';
import { buildRaceCloneSource, hasActiveHostRace, isRaceCwdConflictError } from '@shared/raceM3Ui';
import PlanOnlyDoneSection from './PlanOnlyDoneSection';
import {
  raceErrorDismissSignature,
  resolveRaceCircuitAwaitingKind,
  resolveRaceSurfaceActions,
  roleStatusForStageView,
  summarizeRaceSteerBadges,
  type RaceCircuitAwaitingKind,
  type RaceViewModel,
} from '@shared/raceViewModel';
import RaceStatsCard from './RaceStatsCard';
import BattleReportThumbnail from './BattleReportThumbnail';
import { LaneZoom } from './LaneZoom';
import RoleTuneDialog from './RoleTuneDialog';

export { LaneZoom };
import { SpanElapsed, StageElapsed } from './StageElapsed';
import RaceStopButton from './RaceStopButton';
import TuneEntryButton from './TuneEntryButton';
import { useEscClose } from '../../hooks/useEscClose';

/** 角色副标题 = 「引擎 · 模型 · 思考档」。模型位走 useEngineModelLabel —— claude
 *  别名槽位被第三方网关转接时显示实际模型名，不把 sonnet 这类槽位名当模型名。 */
function roleSubtitle(
  t: (key: MsgKey, params?: TParams) => string,
  race: RaceViewModel,
  role: RacerRole | 'builder' | AuditorRole,
  modelLabel: (engine: EngineId | undefined, modelId: string | undefined, projectedLabel?: string) => string,
): string {
  const cfg = race.roles[role];
  if (!cfg) return '';
  const model = modelLabel(cfg.engine, cfg.modelId, race.roleViews[role]?.displayModelLabel) || t('raceDefaultModel');
  return `${ENGINE_LABELS[cfg.engine]} · ${model}${cfg.effort ? ` · ${cfg.effort}` : ''}`;
}

/** 阶段飘字图标（与赛程电路 HUD 节点图标同谱系）。 */
const STAGE_TOAST_ICONS: Record<RaceStage, string> = {
  config: '⚙',
  planning: '⚑',
  rebuttal: '⚔',
  judging: '⚖',
  building: '🔨',
  auditing: '🛡',
  repairing: '⟲',
  done: '🏁',
};

/** 阶段切换飘字：底部居中 snackbar（不压顶部电路 HUD / 打断横幅），
 *  上浮停留淡出后由 raceStore 自动清掉；key=seq 保证连续切阶段时
 *  动画重新播放。居中靠外层 flex，动画 transform 只挂内层（不互相覆盖）。 */
function StageToast({ raceId }: { raceId: string }): JSX.Element | null {
  const t = useT();
  const flash = useRaceStore((s) => s.stageFlash);
  const race = useRaceStore((s) => s.races[raceId]);
  const hasRacerC = Boolean(race?.roles?.racerC);
  if (!flash || flash.raceId !== raceId) return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-10 z-30 flex justify-center">
      <div
        key={flash.seq}
        className="race-stage-toast flex items-center gap-2 rounded-full border border-accent bg-bg-panel px-5 py-2 text-[13.5px] font-semibold text-accent shadow-lg shadow-accent/25"
      >
        {flash.stage === 'done'
          ? t('raceToastDone')
          : `${STAGE_TOAST_ICONS[flash.stage]} ${t('raceToastEnter', { stage: t(raceStageKey(flash.stage, hasRacerC)) })}`}
      </div>
    </div>
  );
}

export default function RaceView({ raceId }: { raceId: string }): JSX.Element {
  const t = useT();
  const race = useRaceStore((s) => s.races[raceId]);
  const raceEngines = useMemo(
    () => [...new Set(Object.values(race?.roles ?? {}).map((r) => r?.engine).filter((e): e is EngineId => Boolean(e)))],
    [race?.roles],
  );
  // 按需懒加载本场参赛引擎的模型目录（DSH/OMP 等），确保重启直开赛马视图也能展示目录别名。
  useEngineCatalogs(raceEngines.length > 0, raceEngines);
  const allRaces = useRaceStore((s) => s.races);
  const hasRacerC = Boolean(race?.roles?.racerC);
  const dismissedSig = useRaceStore((s) => s.errorDismissed[raceId]);
  const closeRace = useRaceStore((s) => s.closeRace);
  const openSetup = useRaceStore((s) => s.openSetup);
  const selectSession = useChatStore((s) => s.selectSession);
  const cancelRace = useRaceStore((s) => s.cancelRace);
  const cancellingRace = useRaceStore((s) => !!s.cancelling[raceId]);
  const resumeRace = useRaceStore((s) => s.resumeRace);
  const openTune = useRaceStore((s) => s.openTune);
  const openTuneOverall = useRaceStore((s) => s.openTuneOverall);
  const dismissError = useRaceStore((s) => s.dismissError);
  const errorDismissed = race ? Boolean(dismissedSig && dismissedSig === raceErrorDismissSignature(race)) : false;
  const surface = race ? resolveRaceSurfaceActions(race, { platform: 'desktop', errorDismissed }) : undefined;
  const abortConfirm = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode: surface?.stageBody.abortConfirmMode,
    resetKey: race ? `${race.id}:${race.stage}` : raceId,
    disabled: !surface?.topbar.canStopRace,
    busy: cancellingRace,
    onConfirm: () => cancelRace(),
  });
  // 摘录回看（只读）：本场发令时确认过的用户要求，赛后仍可复现前提。
  const [seedOpen, setSeedOpen] = useState(false);
  const [stagedContextOpen, setStagedContextOpen] = useState(false);
  const [stagedContextBody, setStagedContextBody] = useState<string>('');
  const [stagedContextError, setStagedContextError] = useState<string>('');
  const stagedFetchRaceIdRef = useRef<string>('');
  const openBattleReport = useRaceStore((s) => s.openBattleReport);
  useEffect(() => {
    stagedFetchRaceIdRef.current = raceId;
    setStagedContextOpen(false);
    setStagedContextBody('');
    setStagedContextError('');
  }, [raceId]);
  const [resumeConflictOpen, setResumeConflictOpen] = useState(false);
  const [resuming, setResuming] = useState(false);
  const handleResume = async (forceConcurrentWrite = false): Promise<void> => {
    if (resuming) return;
    setResuming(true);
    try {
      await resumeRace(forceConcurrentWrite ? { forceConcurrentWrite: true } : undefined);
      setResumeConflictOpen(false);
    } catch (err) {
      if (isRaceCwdConflictError(err)) {
        setResumeConflictOpen(true);
      }
    } finally {
      setResuming(false);
    }
  };

  // Esc = 顶栏「返回」：回赛马宿主对话（与按钮同一路径）。
  const goBack = (): void => {
    const pid = useRaceStore.getState().races[raceId]?.parentSessionId;
    if (pid && useChatStore.getState().sessions.some((m) => m.id === pid)) {
      // 返回对话是显式退出赛马页，不清除/不恢复该会话的赛马停留态。
      selectSession(pid, { restoreRace: false });
    } else {
      const activeSessionId = useChatStore.getState().activeSessionId;
      if (activeSessionId) useRaceStore.getState().setRaceView(activeSessionId, undefined);
      closeRace();
    }
  };
  useEscClose(true, goBack);

  // 回看态：用户从电路点入某个已到达的阶段，或点回环支线看某一轮修复。
  // view 仅影响本视图展示（只读），不碰 race.stage——执行由主进程编排器跑，
  // 与"看哪个阶段"彻底解耦，回看绝不打断执行。
  // repairRound 只在 stage='repairing' 时有意义（缺省 = 最新一轮）。
  // ⚠️ hook 必须位于下方 if (!race) 早期 return 之前——race 被移除/
  // 数据未到时走 return 分支会少渲染 hook，触发 "Rendered fewer hooks
  // than expected"。
  const [view, setView] = useState<{ stage: RaceStage; repairRound?: number } | null>(null);
  const pickStage = useCallback((stage: RaceStage) => setView({ stage }), []);
  // 实际阶段推进到"恰好等于正在回看的阶段"时自动归位，不抽掉用户。
  // 回环是唯一例外：轮次也算「位置」，看完第 1 轮而实际已在第 2 轮时应
  // 保持回看（否则多轮对比刚点开就被拽回现场）。
  useEffect(() => {
    if (!race || !view) return;
    if (view.stage !== race.stage) return;
    if (view.stage !== 'repairing') {
      setView(null);
      return;
    }
    if ((view.repairRound ?? race.repairRound) === race.repairRound) setView(null);
  }, [race, view]);

  // 回环支线点击 → 看哪一轮（规则见 `@shared/raceViewModel#RaceViewModel.repairReviewRound`）。
  const pickRepairLoop = useCallback(() => {
    const round = useRaceStore.getState().races[raceId]?.repairReviewRound;
    if (round !== undefined) setView({ stage: 'repairing', repairRound: round });
  }, [raceId]);

  // 态势条选手芯片 → 放大对应泳道。只在竞速阶段可用；阶段切换/回看
  // 后自动收起，避免 overlay 落在已不存在的双泳道上。
  const [zoomRacer, setZoomRacer] = useState<RacerRole | null>(null);
  useEffect(() => {
    if (race && race.stage !== 'planning' && race.stage !== 'rebuttal') setZoomRacer(null);
  }, [race, race?.stage]);

  const rootRef = useRef<HTMLDivElement>(null);
  const awaitingKind = race ? resolveRaceCircuitAwaitingKind(race) : undefined;
  const [awaitingFocus, setAwaitingFocus] = useState<{ kind: RaceCircuitAwaitingKind; seq: number } | null>(null);
  const focusAwaiting = useCallback((kind: RaceCircuitAwaitingKind) => {
    setView(null);
    setAwaitingFocus((prev) => ({ kind, seq: (prev?.seq ?? 0) + 1 }));
  }, []);
  useEffect(() => {
    setAwaitingFocus(null);
  }, [raceId, awaitingKind]);
  useEffect(() => {
    if (!awaitingFocus) return;
    const target = rootRef.current?.querySelector<HTMLElement>(`[data-race-awaiting-target="${awaitingFocus.kind}"]`);
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    const timer = window.setTimeout(() => setAwaitingFocus(null), 950);
    return () => window.clearTimeout(timer);
  }, [awaitingFocus]);

  if (!race || !surface) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-[13px] text-ink-faint">
        <BrandHero size={56} />
        {t('raceLoading')}
      </div>
    );
  }

  const stage = race.stage;
  const contextSeed = race.bodies?.contextSeed;
  // 回看目标阶段与「是否在看回环支线」：回环无独立节点，故用单独一位表达，
  // 否则「看第 1 轮修复」会被电路当成「看执行节点」（两者 stage 同为 building）。
  const shown = view?.stage ?? stage;
  const reviewRepair = view?.stage === 'repairing';
  // 回看中的那一轮（缺省 = 最新一轮）；只在看回环时有意义。
  const viewRepairRound = reviewRepair
    ? (view?.repairRound ?? race.repairRound)
    : 0;
  // 回环支线的可点性：有可回看的轮次才传 onPickRepair。
  const repairReviewTarget = race.repairReviewRound;
  // 判「是否在回看」用位置（阶段 + 轮次）而不是只看阶段：看完第 1 轮而实际
  // 已进第 2 轮时仍是回看（内容确实是历史的）。
  const reviewing =
    view !== null &&
    (view.stage !== stage || (reviewRepair && viewRepairRound !== race.repairRound));
  // 回环是否已收场（回看弧线标注结局用）。**只在 done 才算收场** —— 修复后
  // 的重审（stage='auditing' 且 repairRound>0）时循环仍在跑，此时 race.audit
  // 是「打回本轮的那份 FAIL」，标成「未通过」会把进行中的回环误报成已失败。
  const repairEnd: 'passed' | 'failed' | undefined =
    race.repairRound > 0 && stage === 'done' ? (race.audit?.passed ? 'passed' : 'failed') : undefined;
  const racing = stage === 'planning' || stage === 'rebuttal';
  const buildish = stage === 'building' || stage === 'auditing' || stage === 'repairing' || stage === 'done';

  return (
    <LayerScopeProvider scope="window">
    <div ref={rootRef} data-testid="race-view" className="view-enter relative flex h-full min-h-0 flex-col">
      <StageToast raceId={raceId} />
      {/* 顶栏 */}
      <div className="flex shrink-0 items-center gap-3 px-5 py-2.5">
        <button
          onClick={goBack}
          className="flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          <ArrowLeft size={13} /> {t('raceBack')}
        </button>
        <Tip content={race.prompt}>
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[13px] font-semibold text-ink">
            <RaceHorse size={16} className="shrink-0" />
            <span className="min-w-0 truncate">{race.prompt}</span>
          </span>
        </Tip>
        <span className="rounded-full border border-line bg-accent-soft px-3 py-1 text-[11px] text-accent">
          {t(raceStageKey(stage, hasRacerC))}
        </span>
        {contextSeed && (
          <Tip content={t('raceSeedReadbackHint')} side="bottom">
            <button
              onClick={() => setSeedOpen((v) => !v)}
              className="flex shrink-0 items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <ListChecks size={12} />
              {t('raceSeedReadback', { n: countSeedEntries(contextSeed) })}
            </button>
          </Tip>
        )}
        {!contextSeed && race.hasStagedContext && (
          <Tip content={t('raceSeedReadbackHint')} side="bottom">
            <button
              aria-expanded={stagedContextOpen}
              aria-controls="race-staged-context-panel"
              onClick={() => {
                const next = !stagedContextOpen;
                setStagedContextOpen(next);
                if (next && !stagedContextBody) {
                  const targetRaceId = race.id;
                  stagedFetchRaceIdRef.current = targetRaceId;
                  setStagedContextError('');
                  void window.cyberslots.raceArtifact({ raceId: targetRaceId, kind: 'stagedContext' }).then((res) => {
                    if (stagedFetchRaceIdRef.current !== targetRaceId) return;
                    setStagedContextBody(res.text ?? '');
                  }).catch((err) => {
                    if (stagedFetchRaceIdRef.current !== targetRaceId) return;
                    setStagedContextError(err instanceof Error ? err.message : String(err));
                  });
                }
              }}
              className="flex shrink-0 items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <ListChecks size={12} />
              {t('raceStagedContextTab')}
            </button>
          </Tip>
        )}
        {/* 整场总控（契约 350 全局档）：全角色一次可调，允许提前配置后续环节；
            与手机端顶栏同位置（中止左侧）。环节内快捷入口（角色卡 ⚙ / 泳道头 /
            停摆横幅）保留，二者不重复：总控是全集，快捷入口是聚焦单个角色。 */}
        {canExportRaceBattleReport(race) && (
          <Tip content={t('raceBattleReportTip')} side="bottom">
            <button
              type="button"
              data-testid="race-topbar-battle-report-btn"
              onClick={() => openBattleReport(race.id)}
              className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border px-2.5 py-1 text-[12px] transition ${
                stage === 'done'
                  ? 'border-accent/35 bg-accent-soft font-medium text-accent hover:border-accent/60 hover:opacity-90'
                  : 'border-line bg-bg-input text-ink-soft hover:bg-bg-hover hover:text-ink'
              }`}
            >
              <Share2 size={12} />
              <span>{t('raceBattleReportBtn')}</span>
            </button>
          </Tip>
        )}
        {stage === 'done' && (() => {
          const hostBusy = hasActiveHostRace(Object.values(allRaces), race.parentSessionId, race.id);
          return (
            <Tip content={hostBusy ? t('raceHostActiveNoNewTip') : t('raceCloneConfigTip')} side="bottom">
              <button
                type="button"
                disabled={hostBusy}
                onClick={() => {
                  if (hostBusy) return;
                  if (race.parentSessionId && useChatStore.getState().sessions.some((s) => s.id === race.parentSessionId)) {
                    selectSession(race.parentSessionId, { restoreRace: false });
                  }
                  openSetup(buildRaceCloneSource(race));
                }}
                className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line bg-bg-input px-2.5 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
              >
                <CopyPlus size={12} />
                <span>{t('raceCloneReuseAction')}</span>
              </button>
            </Tip>
          );
        })()}
        {surface.topbar.canTuneOverall && (
          <Tip content={t('raceTuneGlobalTitle')} side="bottom">
            <button
              onClick={openTuneOverall}
              aria-label={t('raceTuneAdjustGlobal')}
              className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 text-[12px] text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
            >
              <SlidersHorizontal size={13} />
              <span>{t('raceTuneGlobalShort')}</span>
            </button>
          </Tip>
        )}
        {surface.topbar.canStopRace && (
          <Tip
            content={
              cancellingRace
                ? t('stopping')
                : abortConfirm.armed
                  ? t('raceCancelArmedTitle')
                  : t('raceCancelTitle')
            }
            side="bottom"
          >
            <button
              disabled={cancellingRace}
              onClick={() => abortConfirm.trigger()}
              className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-[12px] transition disabled:opacity-40 ${
                abortConfirm.armed
                  ? 'border-err bg-err/10 font-medium text-err'
                  : 'border-transparent text-ink-faint hover:bg-bg-hover hover:text-err'
              }`}
            >
              {cancellingRace ? <BrandSpinner size={12} color="var(--accent)" /> : <OctagonX size={13} />}{' '}
              {abortConfirm.armed ? t('raceCancelArmed') : t('raceCancel')}
            </button>
          </Tip>
        )}
      </div>

      {/* 摘录回看（只读）：发令后不可改，赛后复现"当初带了什么"的唯一入口 */}
      {seedOpen && contextSeed && (
        <div className="shrink-0 border-b border-line bg-bg-panel/50 px-5 py-2">
          <div className="mb-1 text-[11px] text-ink-faint">{t('raceSeedReadbackTitle')}</div>
          <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-all font-mono text-[11.5px] leading-relaxed text-ink-soft">
            {contextSeed}
          </pre>
        </div>
      )}
      {stagedContextOpen && race.hasStagedContext && (stagedContextBody || stagedContextError) && (
        <div id="race-staged-context-panel" className="shrink-0 border-b border-line bg-bg-panel/50 px-5 py-2">
          <div className="mb-1 text-[11px] text-ink-faint">{t('raceStagedContextTab')}</div>
          {stagedContextError ? (
            <div className="text-[11.5px] text-err">{stagedContextError}</div>
          ) : (
            <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-all font-mono text-[11.5px] leading-relaxed text-ink-soft">
              {stagedContextBody}
            </pre>
          )}
        </div>
      )}

      <RaceCircuit
        mode={race.mode}
        stage={stage}
        repairRound={race.repairRound}
        repairEnd={repairEnd}
        // 只在真回看时传 viewing/viewingRepair：否则「当前节点」也会被画上
        // 回看环（active 与 viewIdx 同为 done 时尤其明显 —— 有环无回看）。
        viewing={reviewing ? shown : undefined}
        viewingRepair={reviewing && reviewRepair}
        hasRacerC={hasRacerC}
        hasError={Boolean(race.error)}
        interrupted={race.interrupted}
        awaitingKind={awaitingKind}
        steerBadges={summarizeRaceSteerBadges(race)}
        onPick={pickStage}
        onPickRepair={repairReviewTarget === undefined ? undefined : pickRepairLoop}
        onFocusAwaiting={focusAwaiting}
      />

        {reviewing && (
        <div className="mx-6 mb-2 flex items-center gap-3 rounded-lg border border-line bg-bg-input px-3 py-2 text-[12px]">
          <span className="flex-1 text-ink-soft">
            {t('raceReviewingBanner', {
              stage: reviewRepair
                ? `${t('raceRepairLoopStage')} · ${t('raceRepairRoundPick', { n: viewRepairRound })}`
                : t(raceStageKey(shown, hasRacerC)),
            })}
          </span>
          <button
            onClick={() => setView(null)}
            className="shrink-0 rounded-lg border border-line px-3 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            {t('raceBackToCurrent', { stage: t(raceStageKey(stage, hasRacerC)) })}
          </button>
        </div>
      )}

      {surface.banner.showHalted && (
        <div className="mx-6 mb-2 flex items-center gap-3 rounded-lg border border-warn bg-bg-input px-3 py-2 text-[12px]">
          <span className="min-w-0 flex-1 text-warn">
            {/* 只有「真·应用重启」（无 error）才用重启文案；用户手动停止 / 审计
                停摆等失败收尾（race.error 存在）一律中性表达，不再谎报重启。 */}
            {t(race.error ? 'raceHaltedBanner' : 'raceInterruptedBanner', {
              stage: t(raceStageKey(stage, hasRacerC)),
            })}
          </span>
          {surface.banner.showTuneStage && (
            <TuneEntryButton onClick={() => openTune()} variant="banner" tipKey="raceTuneRacersTitle" />
          )}
          <button
            disabled={resuming}
            onClick={() => void handleResume(false)}
            className="shrink-0 rounded-lg bg-accent px-3 py-1 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
          >
            {t('raceResume')}
          </button>
        </div>
      )}

      {resumeConflictOpen && (
        <div className="mx-6 mb-2">
          <CwdWriteConflictStrip
            busy={resuming}
            onWait={() => setResumeConflictOpen(false)}
            onProceed={() => void handleResume(true)}
          />
        </div>
      )}

      {surface.banner.showError && (
        surface.banner.errorKind === 'builder_rejected_all' ? (
          <BuilderRejectedBanner
            race={race}
            surface={surface}
            resuming={resuming}
            onRetry={() => void handleResume(false)}
            onTune={() => openTune()}
            onDismiss={dismissError}
          />
        ) : (
        <div className="mx-6 mb-2 flex items-center gap-3 rounded-lg border border-err bg-bg-input px-3 py-2 text-[12px]">
          <CircleAlert size={13} className="shrink-0 text-err" />
          <span className="min-w-0 flex-1 text-err">{race.error}</span>
          {stage !== 'done' && (
            <>
              {/* 裁判出方案前被中止/报错 → 可反悔回选策略关口（而非按原策略重跑） */}
              {surface.banner.showRevokeAdopt && (
                <Tip content={t('raceRevokeTitle')}>
                  <button
                    onClick={() => void useRaceStore.getState().revokeAdopt()}
                    className="shrink-0 rounded-lg border border-line px-3 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                  >
                    {t('raceReselectStrategy')}
                  </button>
                </Tip>
              )}
              {surface.banner.showTuneStage && (
                <TuneEntryButton onClick={() => openTune()} variant="banner" tipKey="raceTuneRacersTitle" />
              )}
              <button
                disabled={resuming}
                onClick={() => void handleResume(false)}
                className="shrink-0 rounded-lg bg-accent px-3 py-1 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
              >
                {t('raceRetryStage')}
              </button>
            </>
          )}
          {/* 手动关闭横幅：仅隐藏提示（已知悉/想先看泳道），阶段重试
              入口仍在各泳道「重试」按钮上。 */}
          <Tip content={t('raceDismissError')}>
            <button
              onClick={dismissError}
              className="shrink-0 rounded-lg p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <X size={13} />
            </button>
          </Tip>
        </div>
        )
      )}

      {/* 全阶段整页锁滞（无总体滚动条），滚动区按信息主体划分：
          竞速 = 泳道内滚；裁判 = 产物预览弹性内滚 + 裁判台固定下部；
          执行 = 执行泳道内滚 + 审计/操作区固定。 */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-6 pb-6">
        {reviewing ? (
          reviewRepair ? (
            <RepairRoundView
              race={race}
              round={viewRepairRound}
              onPickRound={(n) => setView({ stage: 'repairing', repairRound: n })}
            />
          ) : (
            <ReviewStageView race={race} stage={shown} />
          )
        ) : (
          <>
            {racing && <DualLanes race={race} running fill zoomRole={zoomRacer} onZoomRole={setZoomRacer} />}

            {stage === 'judging' && (
              race.adoptStrategy ? (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <JudgePanel race={race} awaitingHighlight={awaitingFocus?.kind === 'finalize'} />
                </div>
              ) : (
                <>
                  {/* 未采纳：冻结产物干净预览 —— 占上部弹性空间，每栏各自内滚 */}
                  <div className="min-h-0 flex-1 overflow-hidden">
                    <ArtifactsPreview race={race} fill />
                  </div>
                  {/* 裁判台固定下部，始终可见；不给容器级滚动条 —— 评审态
                      头/尾固定、方案内容区内滚（JudgePanel 内部分区滚动） */}
                  <div className="flex max-h-[56vh] min-h-0 shrink-0 flex-col overflow-hidden pt-3">
                    <JudgePanel race={race} awaitingHighlight={awaitingFocus?.kind === 'decision'} />
                  </div>
                </>
              )
            )}

            {buildish &&
              (stage === 'done' && RACE_FLOW_SPECS[resolveRaceWorkflowMode(race.mode)].finalizeAs === 'done_plan' ? (
                <PlanOnlyDoneSection race={race} onOpenBattleReport={() => openBattleReport(race.id)} />
              ) : (
                <BuilderSection
                  race={race}
                  awaitingHighlight={awaitingFocus?.kind === 'undelivered'}
                  hideOverride={surface.banner.showOverride}
                  onOpenBattleReport={() => openBattleReport(race.id)}
                />
              ))}
          </>
        )}
      </div>

      <RoleTuneDialog />
    </div>
    </LayerScopeProvider>
  );
}

/** 执行者拒绝全部审计意见时的顶部暖色人工裁决卡：收齐理由摘要与三大决策（人工放行复用 3s 二段确认）。 */
function BuilderRejectedBanner({
  race,
  surface,
  resuming,
  onRetry,
  onTune,
  onDismiss,
}: {
  race: RaceViewModel;
  surface: ReturnType<typeof resolveRaceSurfaceActions>;
  resuming: boolean;
  onRetry: () => void;
  onTune: () => void;
  onDismiss: () => void;
}): JSX.Element {
  const t = useT();
  const overrideAudit = useRaceStore((s) => s.overrideAudit);
  const stopRole = useRaceStore((s) => s.stopRole);
  const overrideRejectNotice = useRaceStore((s) =>
    s.overrideRejectNotice?.raceId === race.id ? s.overrideRejectNotice : null,
  );
  const clearOverrideRejectNotice = useRaceStore((s) => s.clearOverrideRejectNotice);
  const builderStopping = useRaceStore((s) => Boolean(s.stoppingRoles[`${race.id}:builder`]));
  const overrideAllowed = surface.stageBody.canOverrideAudit;
  const overrideBlockedReason = surface.stageBody.overrideBlockedReason;
  const builderActions = surface.laneHeader.builder;
  const builderActivity = race.roleViews.builder?.activity?.trim();

  const overrideCtrl = useRaceAuditOverrideController({
    raceId: race.id,
    stage: race.stage,
    audit: race.audit,
    delivered: race.delivered,
    review: false,
    interrupted: race.interrupted,
    canOverrideAudit: overrideAllowed,
    overrideBlockedReason,
    overrideConfirmMode: surface.stageBody.overrideConfirmMode,
    resetKeyExtra: `${race.repairRound}:banner`,
    onConfirm: async () => {
      const targetRaceId = race.id;
      const ok = await overrideAudit();
      if (!ok) {
        const latest = useRaceStore.getState().races[targetRaceId];
        if (latest && resolveRaceSurfaceActions(latest, { platform: 'desktop' }).stageBody.overrideBlockedReason) {
          clearOverrideRejectNotice(targetRaceId);
          return 'blocked';
        }
        return 'error';
      }
      return 'ok';
    },
  });

  return (
    <div
      data-testid="desktop-builder-rejected-banner"
      className="mx-6 mb-2 flex flex-col gap-2 rounded-xl border border-warn/45 bg-warn/10 px-3.5 py-2.5 text-[12px]"
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <CircleAlert size={14} className="mt-0.5 shrink-0 text-warn" />
          <div className="min-w-0 flex-1">
            <div className="font-medium leading-snug text-warn">{t('raceBuilderRejectedTitle')}</div>
            <div className="mt-0.5 line-clamp-2 pb-0.5 text-[11.5px] leading-normal text-ink-soft">
              {builderActivity || t('raceBuilderRejectedHint')}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
          <button
            type="button"
            disabled={resuming}
            onClick={onRetry}
            className="shrink-0 rounded-lg px-2.5 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
          >
            {t('raceRetryStage')}
          </button>
          {surface.banner.showTuneStage && (
            <TuneEntryButton onClick={onTune} variant="banner" tipKey="raceTuneRacersTitle" />
          )}
          {surface.banner.showOverride && (
            overrideCtrl.isBlocked && overrideAllowed ? (
              <Tip content={t('raceOverrideBlockedTip')}>
                <button
                  type="button"
                  aria-disabled="true"
                  onClick={() => overrideCtrl.triggerOverride()}
                  className="shrink-0 rounded-lg border border-line bg-bg-input px-3 py-1 text-[12px] font-semibold text-ink-soft opacity-60 transition hover:opacity-85"
                >
                  {t('raceOverrideAudit')}
                </button>
              </Tip>
            ) : (
              <Tip content={overrideCtrl.armed ? t('raceOverrideAuditArmedTitle') : t('raceOverrideAuditTitle')}>
                <button
                  type="button"
                  disabled={!overrideAllowed}
                  onClick={() => overrideCtrl.triggerOverride()}
                  className={`shrink-0 rounded-lg px-3 py-1 text-[12px] font-semibold transition disabled:opacity-40 ${
                    overrideCtrl.armed
                      ? 'border border-err bg-err/10 text-err'
                      : 'bg-accent text-white hover:opacity-90'
                  }`}
                >
                  {overrideCtrl.armed ? t('raceOverrideAuditArmed') : t('raceOverrideAudit')}
                </button>
              </Tip>
            )
          )}
          <Tip content={t('raceDismissError')}>
            <button
              type="button"
              onClick={onDismiss}
              aria-label={t('close')}
              className="shrink-0 rounded-lg p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <X size={13} />
            </button>
          </Tip>
        </div>
      </div>
      {overrideCtrl.guardOpen && (
        <div
          data-testid="race-override-repair-guard"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warn/10 px-3 py-1.5 text-[11.5px] text-warn"
        >
          <span className="min-w-0 flex-1 leading-snug">
            {t(
              overrideBlockedReason === 'builder_preparing'
                ? 'raceOverrideBlockedPreparingHint'
                : 'raceOverrideBlockedRunningHint',
            )}
          </span>
          {overrideBlockedReason === 'builder_running' && builderActions?.showStop && (
            <RaceStopButton
              title={t('raceOverrideStopRepairTitle')}
              idleLabel={t('raceOverrideStopRepair')}
              busy={builderStopping}
              resetKey={race.sessions.builder ?? race.id}
              onConfirm={() => void stopRole('builder')}
            />
          )}
        </div>
      )}
      {!overrideCtrl.guardOpen && overrideRejectNotice && (
        <div
          data-testid="race-override-reject-notice"
          className={`rounded-lg px-3 py-1.5 text-[11.5px] leading-snug ${
            overrideRejectNotice.kind === 'blocked' ? 'bg-warn/10 text-warn' : 'bg-err/10 text-err'
          }`}
        >
          {t(
            overrideRejectNotice.kind === 'blocked'
              ? 'raceOverrideBlockedWorkspaceHint'
              : 'raceOverrideFailedHint',
          )}
        </div>
      )}
    </div>
  );
}

/** 竞速泳道：参赛选手（2–3 位）并排，中间细分道线。冲线 = 本阶段
 *  产物已落盘；已停止的选手就地 ↻ 单独重试（不等其它选手）；
 *  三人以上在场时可 ✂ 剔除。被剔选手不占泳道（不展示残留卡），
 *  会话与产物仍持久化保留。 */
function DualLanes({
  race,
  running,
  fill = false,
  zoomRole,
  onZoomRole,
}: {
  race: RaceViewModel;
  running: boolean;
  fill?: boolean;
  zoomRole: RacerRole | null;
  onZoomRole: (role: RacerRole | null) => void;
}): JSX.Element {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const retryRacer = useRaceStore((s) => s.retryRacer);
  const eliminateRacer = useRaceStore((s) => s.eliminateRacer);
  const stopRole = useRaceStore((s) => s.stopRole);
  const stoppingRoles = useRaceStore((s) => s.stoppingRoles);
  const openTune = useRaceStore((s) => s.openTune);
  const surface = resolveRaceSurfaceActions(race, { platform: 'desktop' });
  const racers = RACER_ROLES.filter((r) => !!race.roles[r] && !race.eliminated.includes(r));
  const lastZoomRoleRef = useRef<RacerRole | null>(null);
  if (zoomRole && racers.includes(zoomRole)) lastZoomRoleRef.current = zoomRole;
  const activeZoomRole = zoomRole && racers.includes(zoomRole) ? zoomRole : lastZoomRoleRef.current;
  const zoomOpen = Boolean(zoomRole && racers.includes(zoomRole));
  const zoomRoleInvalid = Boolean(zoomRole && !racers.includes(zoomRole));
  useEffect(() => {
    if (zoomRoleInvalid) onZoomRole(null);
  }, [zoomRoleInvalid, onZoomRole]);
  const finishedOf = (r: RacerRole): boolean => !running || Boolean(race.roleViews[r]?.finished);
  const toneOf = (r: RacerRole): 'a' | 'b' | 'c' => (r === 'racerA' ? 'a' : r === 'racerB' ? 'b' : 'c');
  return (
    <div
      className={`mx-auto flex w-full flex-col ${racers.length > 2 ? 'max-w-[1720px]' : 'max-w-[1320px]'} ${
        fill ? 'min-h-0 flex-1' : ''
      }`}
    >
      {/* 竞速期改选手走顶栏「整场总控」或各泳道自己的 ⚙：分组级再来一条
          第三个入口属重复（2026-10-28 用户裁决）。 */}
      <div className={`flex min-w-0 ${racers.length > 2 ? 'gap-5' : 'gap-6'} ${fill ? 'min-h-0 flex-1' : ''}`}>
        {racers.map((r) => {
        const id = race.sessions[r];
        const actions = surface.laneHeader[r];
        const roleView = race.roleViews[r];
        const terminalState = race.stage === 'done' ? roleView?.terminalRoleState : undefined;
        return (
          <div key={r} className={`flex min-w-0 flex-1 ${fill ? 'min-h-0' : ''}`}>
            <RaceLane
              title={t(raceRoleKey(r))}
              badge={t(raceRoleShortKey(r))}
              subtitle={roleSubtitle(t, race, r, modelLabel)}
              sessionId={id}
              tone={toneOf(r)}
              running={running}
              fill={fill}
              finished={finishedOf(r)}
              terminalState={terminalState}
              stopBusy={Boolean(stoppingRoles[`${race.id}:${r}`])}
              onStop={id ? () => void stopRole(r) : undefined}
              onRetry={() => void retryRacer(r)}
              onEliminate={actions?.showEliminate ? () => void eliminateRacer(r) : undefined}
              eliminateDesignatedTarget={Boolean(roleView?.isDesignatedTarget)}
              eliminateConfirmMode={surface.stageBody.eliminateConfirmMode}
              eliminateResetKey={`${race.id}:${r}`}
              onTune={actions?.showTune ? () => openTune(r) : undefined}
              onZoom={terminalState === 'skipped' ? undefined : () => onZoomRole(r)}
            />
          </div>
        );
      })}
      </div>
      {activeZoomRole && (
        <LaneZoom
          open={zoomOpen}
          title={t(raceRoleKey(activeZoomRole))}
          badge={t(raceRoleShortKey(activeZoomRole))}
          subtitle={roleSubtitle(t, race, activeZoomRole, modelLabel)}
          sessionId={race.sessions[activeZoomRole]}
          tone={toneOf(activeZoomRole)}
          running={running}
          finished={finishedOf(activeZoomRole)}
          terminalState={race.stage === 'done' ? race.roleViews[activeZoomRole]?.terminalRoleState : undefined}
          onClose={() => onZoomRole(null)}
        />
      )}
    </div>
  );
}

/** 回看某个已完成阶段的内容（均只读，不提供任何可变操作）：
 *  双规划/交叉反驳 → 产物干净预览（各选手方案 + 反驳）；
 *  裁判 → 最终方案只读；
 *  执行 → 执行泳道满屏（带 ⤢）；独立审计 → 审计卡全高正文。
 *  各阶段彻底分流 —— 此前共用 BuilderSection 导致回看内容一致。
 *  （修复回环不走这里，见 {@link RepairRoundView}。） */
function ReviewStageView({ race, stage }: { race: RaceViewModel; stage: RaceStage }): JSX.Element {
  if (stage === 'planning' || stage === 'rebuttal') {
    return (
      <div className="min-h-0 flex-1 overflow-hidden">
        <ArtifactsPreview race={race} fill />
      </div>
    );
  }
  if (stage === 'judging') {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <JudgePanel race={race} readOnly />
      </div>
    );
  }
  if (stage === 'building') {
    return <BuilderSection race={race} review hideAudit />;
  }
  return (
    <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col">
      <AuditCard race={race} review layout="full" />
    </div>
  );
}

/** 回看修复回环的某一轮（只读）：轮次选择条 + 该轮执行者泳道（按台账锚点
 *  切出的区间）+ 触发该轮的审计报告全文（带表态与重审结论）。
 *
 *  与 live 现场的差别只有「只读」：人工放行是「对当前」的动作，只留在现场
 *  审计卡上（`AuditCard` 的 review 分支不渲染放行按钮），回看不提供。
 *  台账缺失（升级前的存量赛马）时退化为只看最终审计，并如实说明。 */
export function RepairRoundView({
  race,
  round,
  onPickRound,
}: {
  race: RaceViewModel;
  round: number;
  onPickRound: (n: number) => void;
}): JSX.Element {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const [zoomed, setZoomed] = useState(false);
  const history = race.repairHistory ?? [];
  const entry = history.find((h) => h.round === round);
  // 触发本轮的审计报告：台账优先；无台账时只有「最新一轮」能退回 race.audit
  // （它就是最后一轮修复的触发报告），更早的轮次无据可查。
  const trigger = entry?.trigger ?? (round === race.repairRound ? race.audit : undefined);
  const decisionKey: MsgKey | undefined = entry?.decision
    ? ({
        accept_all: 'raceRepairDecisionAcceptAll',
        accept_partial: 'raceRepairDecisionAcceptPartial',
        reject_all: 'raceRepairDecisionRejectAll',
      } as const)[entry.decision]
    : entry
      ? 'raceRepairDecisionNone'
      : undefined;
  const subtitle = roleSubtitle(t, race, 'builder', modelLabel);
  const repairFinishedLabel = t(
    raceDisplayStatusKey(
      resolveRaceRoleDisplayStatus({
        role: 'builder',
        stage: race.stage,
        repairRound: race.repairRound,
        status: 'finished',
      }),
    ),
  );
  const showBuilderLane =
    Boolean(race.sessions.builder) || RACE_FLOW_SPECS[resolveRaceWorkflowMode(race.mode)].entryStage !== 'auditing';
  const builderLane = (
    <RaceLane
      title={t('raceRoleBuilder')}
      badge="🔨"
      subtitle={subtitle}
      sessionId={race.sessions.builder}
      tone="neutral"
      running={false}
      finished
      finishedLabel={repairFinishedLabel}
      fill
      panelShell={Boolean(trigger && showBuilderLane)}
      anchorMessageId={entry?.builderMessageId}
      onZoom={() => setZoomed(true)}
    />
  );
  const triggerAuditCard = trigger ? (
    <AuditCard
      race={
        entry?.trigger
          ? {
              ...race,
              audit: {
                passed: entry.trigger.passed,
                issues: entry.trigger.issues,
                ...(entry.trigger.issuesTruncated ? { issuesTruncated: true } : {}),
                hasBody: hasAuditBody(entry.trigger.body),
              },
              bodies: {
                ...race.bodies,
                auditBody: hasAuditBody(entry.trigger.body) ? entry.trigger.body : undefined,
              },
            }
          : race
      }
      review
      layout="full"
    />
  ) : null;
  return (
    <div
      className={`mx-auto flex min-h-0 w-full ${triggerAuditCard ? 'max-w-[1320px]' : 'max-w-3xl'} flex-1 flex-col gap-3`}
    >
      {/* 轮次选择条：只有一轮时退化为一行说明，不摆无意义的 pager */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 text-[12px] text-ink-soft">
        <span className="font-semibold text-ink">⟲ {t('raceRepairLoopStage')}</span>
        {history.length > 1 ? (
          <span className="flex items-center gap-1">
            {history.map((h) => (
              <button
                key={h.round}
                onClick={() => onPickRound(h.round)}
                className={`rounded-lg border px-2 py-0.5 text-[11.5px] transition ${
                  h.round === round
                    ? 'border-accent bg-accent-soft font-semibold text-accent'
                    : 'border-line text-ink-faint hover:bg-bg-hover hover:text-ink'
                }`}
              >
                {t('raceRepairRoundPick', { n: h.round })}
              </button>
            ))}
          </span>
        ) : (
          <span className="text-ink-faint">{t('raceRepairRoundPick', { n: round })}</span>
        )}
        {decisionKey && <span className="text-ink-faint">· {t(decisionKey)}</span>}
        {entry && !entry.endedAt && <span className="text-accent">· {t('raceRepairRoundRunning')}</span>}
        {entry && <SpanElapsed startedAt={entry.startedAt} endedAt={entry.endedAt} />}
      </div>
      {!entry && history.length === 0 && (
        <div className="shrink-0 text-[12px] text-ink-faint">{t('raceRepairNoHistory')}</div>
      )}
      {/* 触发报告存在且有执行者时左右并列（宽屏），各占满整高独立滚动；窄屏审计限高 50% 不挤压执行者。 */}
      {triggerAuditCard && showBuilderLane ? (
        <div
          data-race-split="repair-round"
          className="flex min-h-0 flex-1 flex-col gap-4 lg:flex-row lg:gap-6"
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">{builderLane}</div>
          <div className="flex min-h-0 min-w-0 flex-col max-lg:flex-none max-lg:max-h-[50%] lg:flex-1">
            {triggerAuditCard}
          </div>
        </div>
      ) : triggerAuditCard ? (
        <div className="flex min-h-0 flex-1 flex-col">{triggerAuditCard}</div>
      ) : (
        <div className="flex min-h-0 flex-1">{builderLane}</div>
      )}
      <LaneZoom
        open={zoomed}
        title={t('raceRoleBuilder')}
        badge="🔨"
        subtitle={subtitle}
        sessionId={race.sessions.builder}
        running={false}
        finished
        finishedLabel={repairFinishedLabel}
        onClose={() => setZoomed(false)}
      />
    </div>
  );
}

/** 打开 Builder 会话（先刷新会话列表 —— 角色会话由主进程创建，
 *  renderer 列表未必已收录）；selectSession 会自动退出赛马视图。 */
async function openBuilderSession(sessionId: string): Promise<void> {
  const sessions = await window.cyberslots.sessionList();
  useChatStore.setState({ sessions });
  useChatStore.getState().selectSession(sessionId);
}

/** 审计正文：完整 markdown 报告，缺省退化为 issue 列表。 */
function AuditBody({ audit, body }: { audit: NonNullable<RaceViewModel['audit']>; body?: string }): JSX.Element {
  if (body) {
    return (
      <MdRender text={body} className="md-body pr-1 text-[13px]" a={MdLink} />
    );
  }
  return (
    <ul className="space-y-1 text-[12px] text-ink-soft">
      {audit.issues.map((it, i) => (
        <li key={i}>· {it}</li>
      ))}
    </ul>
  );
}

/** 独立审计卡。layout 三态：
 *  dock = 现场（执行/审计进行中）底部停靠卡，上限内滚；
 *  done = 完成页 —— 通过退化为单行标识；未通过弹性占据剩余高度、正文卡内滚动；
 *  full = 回看「独立审计」主区全高，正文直接内滚。
 *  出结果后头部带 ⤢ 放大按钮 → ArtifactZoom 看全文（issues 兜底为 md 列表）。
 *  review=回看只读：无冲线放行按钮、无计时。 */
export function AuditCard({
  race,
  review = false,
  layout,
  awaitingHighlight = false,
  hideOverride = false,
}: {
  race: RaceViewModel;
  review?: boolean;
  layout: 'dock' | 'done' | 'full';
  awaitingHighlight?: boolean;
  /** 人工放行已提升至顶部介入卡时隐藏重复按钮；横幅关闭后自动回显。 */
  hideOverride?: boolean;
}): JSX.Element {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const overrideAudit = useRaceStore((s) => s.overrideAudit);
  const stopRole = useRaceStore((s) => s.stopRole);
  const overrideRejectNotice = useRaceStore((s) =>
    s.overrideRejectNotice?.raceId === race.id ? s.overrideRejectNotice : null,
  );
  const clearOverrideRejectNotice = useRaceStore((s) => s.clearOverrideRejectNotice);
  const builderStopping = useRaceStore((s) => Boolean(s.stoppingRoles[`${race.id}:builder`]));
  const openTune = useRaceStore((s) => s.openTune);
  const [zoomed, setZoomed] = useState(false);
  const [zoomInitialTabId, setZoomInitialTabId] = useState<string | undefined>(undefined);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const presets = useChatStore((s) => s.settings?.race?.auditRolePresets);
  // 现场实时泳道的放大弹层（LaneZoom）。与报告 ArtifactZoom 分开
  // 两份状态：两者渲染分支互斥（现场泳道 vs 已出报告），但同一卡片内并存。
  const [zoomedLane, setZoomedLane] = useState(false);
  // 审计卡头 💬 追加指令按钮的展开态（泳道 hideHeader，按钮挂卡头；输入框仍在泳道内嵌）。
  const [auditorSteeringOpen, setAuditorSteeringOpen] = useState(false);
  const audit = race.audit;
  const auditBody = race.bodies?.auditBody;
  const surface = resolveRaceSurfaceActions(race, { platform: 'desktop' });
  const overrideAllowed = surface.stageBody.canOverrideAudit;
  const overrideBlockedReason = surface.stageBody.overrideBlockedReason;
  const builderActions = surface.laneHeader.builder;
  const reopenAllowed = surface.stageBody.canReopen;
  useEffect(() => {
    if (race.stage === 'done' || race.delivered) clearOverrideRejectNotice(race.id);
  }, [clearOverrideRejectNotice, race.delivered, race.id, race.stage]);
  const overrideCtrl = useRaceAuditOverrideController({
    raceId: race.id,
    stage: race.stage,
    audit,
    delivered: race.delivered,
    review,
    interrupted: race.interrupted,
    canOverrideAudit: overrideAllowed,
    overrideBlockedReason,
    overrideConfirmMode: surface.stageBody.overrideConfirmMode,
    resetKeyExtra: race.repairRound,
    onConfirm: async () => {
      const targetRaceId = race.id;
      const ok = await overrideAudit();
      if (!ok) {
        const latest = useRaceStore.getState().races[targetRaceId];
        if (latest && resolveRaceSurfaceActions(latest, { platform: 'desktop' }).stageBody.overrideBlockedReason) {
          clearOverrideRejectNotice(targetRaceId);
          return 'blocked';
        }
        return 'error';
      }
      return 'ok';
    },
  });

  const auditorSessionId = race.sessions.auditor;
  const auditorRoleView = race.roleViews.auditor;
  const auditorTerminalState = !review && race.stage === 'done' ? auditorRoleView?.terminalRoleState : undefined;
  const auditorActions = surface.laneHeader.auditor;
  // 稳定身份：赛马流每拍重渲染，内联箭头会让 RaceLane 每次拿到新回调（钩子/记忆化
  // 依赖它的实现会跟着每拍失效）。依赖只取原子量，身份跨流式更新不变。
  const sendAuditorSteering = useCallback(
    (text: string, attachments?: string[], opts?: import('@shared/race').RaceSendSteeringOptions) =>
      window.cyberslots.raceSendSteering(race.id, auditorSessionId!, text, attachments, opts),
    [race.id, auditorSessionId],
  );
  const cancelAuditorSteering = useCallback(
    (steerId: string) => window.cyberslots.raceCancelSteering(race.id, 'auditor', steerId),
    [race.id],
  );
  const dismissAuditorSteering = useCallback(
    (steerId: string) => window.cyberslots.raceDismissSteering(race.id, 'auditor', steerId),
    [race.id],
  );
  const auditorPendingSteers = review ? undefined : auditorRoleView?.pendingSteers;
  const auditorSteerCount = auditorPendingSteers?.length ?? 0;
  const auditorSteerReturned = Boolean(auditorPendingSteers?.some((s) => s.status === 'returned'));
  const auditorCancelling = useRaceStore((s) => Boolean(s.stoppingRoles[`${race.id}:auditor`]));
  const auditorPreparing =
    !review && !race.interrupted && race.stage === 'auditing' && Boolean(race.roleViews.auditor?.preparing);
  const auditorRunning =
    !review &&
    race.stage === 'auditing' &&
    !!auditorSessionId &&
    (auditorRoleView?.memberStatus === 'running' || Boolean(auditorRoleView?.backgroundPending));
  const auditorBusy = auditorRunning;
  // 停摆/收笔即收起追加指令输入框：渲染期同步本地展开态（不放进 effect —— 反向调
  // 子层/父层回调都不合适，且 RaceLane 侧已按其自身 busy 收口）。不重置的话，卡头
  // 💬 在停摆前开到一半的输入框会在下次运行（如重试当前阶段）自动弹开。
  const [prevAuditorBusy, setPrevAuditorBusy] = useState(auditorBusy);
  if (prevAuditorBusy !== auditorBusy) {
    setPrevAuditorBusy(auditorBusy);
    if (!auditorBusy) setAuditorSteeringOpen(false);
  }
  // 非忙碌即「已停止」（含 idle 宽限后 / error / closed）：与 RaceLane 的落点一致，
  // 状态未知（undefined）由 auditorRunning 兜住，不会误报。
  const auditorStopped = !review && !auditorPreparing && race.stage === 'auditing' && !!auditorSessionId && !auditorBusy;

  // 放大按钮：有结果且（未通过 或 回看全高）时可用；通过的一行卡没东西可放大。
  // `review ||` 是必需的：回看时正文恒走 audit 分支（见下方 `!review &&` 现场门），
  // 故「重审进行中打开回环看旧报告」这一组合下 `race.stage === 'auditing'` 并不代表
  // 「正文是现场等待态」—— 不加这一项会让该窗口内的 ⤢ 无理由消失（正文其实可放大）。
  const zoomable = !!audit && (review || race.stage !== 'auditing') && (!audit.passed || layout === 'full');
  // 现场实时泳道的 ⤢：审计进行中（含等待会话建立前无会话窗口外的全窗口）可放大
  // 观看实时流。与报告 ⤢ 互斥（现场审计中 `zoomable` 恒 false）。
  const laneZoomable = !review && !auditorPreparing && race.stage === 'auditing' && !!auditorSessionId;
  const lastAuditorSessionIdRef = useRef<string | undefined>(auditorSessionId);
  if (auditorSessionId) lastAuditorSessionIdRef.current = auditorSessionId;
  const effectiveAuditorSessionId = auditorSessionId ?? lastAuditorSessionIdRef.current;
  useEffect(() => {
    if (zoomedLane && !laneZoomable) setZoomedLane(false);
  }, [zoomedLane, laneZoomable]);
  const shell =
    layout === 'full' || (layout === 'done' && !!audit && !audit.passed)
      ? 'flex min-h-0 flex-1 flex-col rounded-2xl border border-line bg-bg-panel p-4 overflow-hidden'
      : layout === 'dock'
        // 停靠卡的高度上限必须按**父容器**比例算，不能用 vh —— 现场布局里本卡上方
        // 还有赛程电路、继续赛马横幅、拦截横幅，父容器比视口矮得多。用 `max-h-[60vh]`
        // 时（60% 视口 ≈ 420px）在 1024×728 窗口下会吃掉整个容器，把执行者泳道压成
        // 一条标题（2026-09-29 实测：泳道只剩 ~110px，用户报「执行者都被压没了」）。
        // `shrink` 而非 `shrink-0`：容器再矮时让本卡先让位（正文区 overflow-y-auto
        // 自己滚），保证泳道那条 min-h 地板始终成立。
        // 挂载 `overflow-hidden` 杜绝子元素与滚动区撑破卡片圆角和底边。
        ? 'flex min-h-0 max-h-[50%] shrink flex-col rounded-2xl border border-line bg-bg-panel p-4 overflow-hidden'
        : 'flex shrink-0 flex-col rounded-2xl border border-line bg-bg-panel p-4 overflow-hidden';
  const isUndeliveredTarget = !review && layout === 'done' && (reopenAllowed || overrideAllowed);
  const activeAuditors = activeAuditorRoles(race);
  const auditLabels = resolveAuditRoleLabels(activeAuditors, race.auditRoleBindings, lang, presets);
  const singleRoleName =
    activeAuditors.length === 1 && race.auditRoleBindings?.auditor ? auditLabels.auditor : undefined;
  const subAudits = race.bodies?.auditSubAudits ?? audit?.subAudits;
  const isMultiAuditResult = Boolean(subAudits && subAudits.length > 1);
  const voteItems = isMultiAuditResult
    ? subAudits!.map((sub) => ({
        role: sub.role,
        label: sub.label || auditLabels[sub.role],
        passed: sub.passed,
        issueCount: sub.issues.length,
        faulted: Boolean(sub.fault),
      }))
    : [];
  const auditTabs: ArtifactZoomTab[] | undefined =
    isMultiAuditResult && audit
      ? [
          {
            id: 'summary',
            label: t('raceAuditTabSummary'),
            text: auditBody || audit.issues.map((i) => `- ${i}`).join('\n\n') || t('raceAuditNoBody'),
          },
          ...subAudits!.map((sub) => {
            const fullSub = race.bodies?.auditSubAudits?.find((x) => x.role === sub.role);
            return {
              id: sub.role,
              label: sub.label || auditLabels[sub.role],
              tone: (sub.fault ? 'fault' : sub.passed ? 'pass' : 'fail') as 'pass' | 'fail' | 'fault',
              text:
                fullSub?.body ||
                sub.fault?.message ||
                sub.issues.map((i) => `- ${i}`).join('\n\n') ||
                t('raceAuditNoBody'),
            };
          }),
        ]
      : undefined;
  const subtitle = roleSubtitle(t, race, 'auditor', modelLabel);
  const auditorRunningLabel = t(
    raceDisplayStatusKey(
      resolveRaceRoleDisplayStatus({
        role: 'auditor',
        stage: 'auditing',
        repairRound: race.repairRound,
        status: 'running',
      }),
    ),
  );
  return (
    <div
      data-race-awaiting-target={isUndeliveredTarget ? 'undelivered' : undefined}
      className={`${shell}${isUndeliveredTarget && awaitingHighlight ? ' race-awaiting-flash' : ''}`}
    >
      <div className="mb-2 flex h-6 shrink-0 items-center gap-2 text-[13px] font-semibold text-ink">
        <span className="shrink-0">🛡 {t('raceStageAuditing')}</span>
        {singleRoleName && (
          <span className="shrink-0 rounded bg-bg-input px-1.5 py-0.5 text-[10.5px] font-medium text-ink-soft">
            {singleRoleName}
          </span>
        )}
        <Tip content={subtitle}>
          {/* min-w-0 必需：flex 行内不设则 min-width:auto 阻止收缩，长型号名会把
              右侧状态簇（shrink-0）顶出卡片被 overflow-hidden 裁掉。 */}
          <span className="min-w-0 truncate font-mono text-[10.5px] font-normal text-ink-faint">{subtitle}</span>
        </Tip>
        <div className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[11px] text-ink-faint">
          {!review && race.stage === 'auditing' && (
            <>
              {auditorBusy ? (
                <>
                  <BrandSpinner size={11} color="var(--accent)" />
                  <span>{auditorRunningLabel}</span>
                  <StageElapsed race={race} stage="auditing" />
                </>
              ) : auditorStopped ? (
                <>
                  <span className="font-medium text-warn">{t('raceLaneStopped')}</span>
                  <StageElapsed race={race} stage="auditing" />
                </>
              ) : (
                <>
                  {auditorPreparing && (
                    <span>
                      {t(
                        raceDisplayStatusKey(
                          resolveRaceRoleDisplayStatus({
                            role: 'auditor',
                            stage: 'auditing',
                            repairRound: race.repairRound,
                            status: 'waiting',
                          }),
                        ),
                      )}
                    </span>
                  )}
                  <StageElapsed race={race} stage="auditing" />
                </>
              )}
            </>
          )}
          {/* 修复回环中：审计员等待执行者修完后复审 */}
          {!review && race.stage === 'repairing' && (
            <span>
              {t(
                raceDisplayStatusKey(
                  resolveRaceRoleDisplayStatus({
                    role: 'auditor',
                    stage: 'repairing',
                    repairRound: race.repairRound,
                    status: 'waiting',
                  }),
                ),
              )}
            </span>
          )}
          {!review && race.stage === 'done' && !audit && auditorTerminalState && (
            <span className={auditorTerminalState === 'stopped' ? 'font-medium text-warn' : 'text-ink-faint'}>
              {t(
                auditorTerminalState === 'stopped'
                  ? 'raceTerminalStopped'
                  : auditorTerminalState === 'skipped'
                    ? 'raceTerminalSkipped'
                    : 'raceTerminalFinished',
              )}
            </span>
          )}
          {/* 按钮顺序统一：辅助/配置（追加指令、调整角色）在前，启停控制（停止/重试）居后，放大视图收口最右。
              审计进行中 💬 人工补充指令入口（打断态下严禁开放 steer 入口，契约 422）。 */}
          {!review && race.stage === 'auditing' && auditorBusy && auditorActions?.showSteer && (
            <Tip content={t('raceQuickQuestion')}>
              <button
                onClick={() => setAuditorSteeringOpen((v) => !v)}
                aria-label={t('raceSteeringLabel')}
                aria-expanded={auditorSteeringOpen}
                className={`inline-flex items-center gap-1 rounded-md p-1 transition hover:bg-bg-hover hover:text-accent ${
                  auditorSteeringOpen ? 'text-accent' : 'text-ink-faint'
                }`}
              >
                <MessageCircle size={12} />
                {auditorSteerCount > 0 && (
                  <span
                    className={`rounded-full px-1 text-[9.5px] font-semibold leading-[14px] ${
                      auditorSteerReturned ? 'bg-warn/20 text-warn' : 'bg-accent-soft text-accent'
                    }`}
                  >
                    {auditorSteerCount}
                  </span>
                )}
              </button>
            </Tip>
          )}
          {/* 审计角色调整（审计/修复环节，健康运行中也可用）：保存即停旧回合、
              按新配置重跑审计 —— 审计员卡住/跑偏时不必等报错横幅。打断态由页面级
              横幅独占入口（契约 352），此处让位。 */}
          {!review && auditorActions?.showTune && (
            <TuneEntryButton onClick={() => openTune('auditor')} variant="icon" />
          )}
          {!review && race.stage === 'auditing' && auditorBusy && auditorSessionId && (
            <RaceStopButton
              title={t('raceStopAuditorTitle')}
              busy={auditorCancelling}
              resetKey={auditorSessionId}
              onConfirm={() => void stopRole('auditor')}
            />
          )}
          {!review && race.stage === 'auditing' && !auditorBusy && auditorStopped && (
            /* 重试必须走编排器的「重试当前阶段」：审计员停摆 = 整个阶段链已死
               （safe() 已落 interrupted/error，顶部横幅带同一入口）。直接给会话
               发「继续」是**假修复** —— 阶段链不会因此复活，审计产物也没人收。 */
            <Tip content={t('raceRetryStage')}>
              <button
                onClick={() => void useRaceStore.getState().resumeRaceById(race.id)}
                className="flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <RotateCcw size={10} /> {t('raceRetry')}
              </button>
            </Tip>
          )}
          {zoomable && (
            <Tip content={t('raceZoom')}>
              <button
                onClick={() => setZoomed(true)}
                className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <Maximize2 size={13} />
              </button>
            </Tip>
          )}
          {laneZoomable && (
            <Tip content={t('raceZoom')}>
              <button
                onClick={() => setZoomedLane(true)}
                className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <Maximize2 size={13} />
              </button>
            </Tip>
          )}
        </div>
      </div>
      {/* 审计**现场**分支必须带 `!review`：回看恒有 audit（两个回看调用点都传了
          `audit`），若让 stage 分支压过 audit 分支，回看期间「重审进行中」的组合
          （stage='auditing' 且会话已在跑）会渲染成**新一轮审计的实时泳道**而不是
          被回看的那份 trigger 报告 —— 且 `running={!review}=false` 还会让头部
          谎报「已冲线 🏁」。整个重审窗口（分钟级）trigger 报告无处可看。
          回看一律落到下面的 audit 分支。 */}
      {!review && race.stage === 'auditing' ? (
        race.sessions.auditor ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <RaceLane
              title={t('raceRoleAuditor')}
              badge={t(raceRoleShortKey('auditor'))}
              subtitle={subtitle}
              sessionId={race.sessions.auditor}
              tone="neutral"
              // 与上方 auditorRunning 同口径：真实在飞保持运行态，未水合/空闲在 interrupted 收敛。
              running={!review}
              finished={false}
              fill
              hideHeader
              borderless
              steeringOpen={auditorSteeringOpen}
              onSteeringOpenChange={setAuditorSteeringOpen}
              sendSteering={auditorActions?.showSteer ? sendAuditorSteering : undefined}
              steerNative={auditorRoleView?.steerNative}
              pendingSteers={auditorPendingSteers}
              onCancelSteering={cancelAuditorSteering}
              onDismissSteering={dismissAuditorSteering}
            />
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 py-3 text-[12px] text-ink-soft">
            {/* 面板横幅按规范用 BrandHero — 13px 三星在此场景退化成"横着动的三个点"，无品牌辨识度 */}
            <BrandHero size={48} />
            {t('raceAuditingBody')}
          </div>
        )
      ) : audit ? (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <div className={`text-[13px] font-semibold ${audit.passed ? 'text-accent' : 'text-err'}`}>
              {audit.passed ? t('raceAuditPassed') : t('raceAuditFailed', { n: formatAuditIssueCount(audit) })}
            </div>
            {voteItems.length > 1 && (
              <RaceAuditVoteSummary
                items={voteItems}
                compact
                onSelect={(role) => {
                  setZoomInitialTabId(role);
                  setZoomed(true);
                }}
              />
            )}
          </div>
          {race.auditWorkspaceMoved && (
            <div className="mt-1.5 rounded-lg bg-warn/10 px-2.5 py-1 text-[11px] text-warn">
              {t('raceAuditWorkspaceMovedNotice')}
            </div>
          )}
          {/* 正文：未通过一律展示（dock/done/full 都卡内滚动）；通过仅在回看全高时展示 */}
          {(!audit.passed || layout === 'full') && (
            <div className="mt-2 min-h-0 flex-1 overflow-y-auto">
              <AuditBody audit={audit} body={auditBody} />
            </div>
          )}
        </>
      ) : null}
      {!review && race.stage !== 'auditing' && (auditorPendingSteers?.length ?? 0) > 0 && (
        <RaceSteerRail
          borderless
          pendingSteers={auditorPendingSteers}
          onCancel={cancelAuditorSteering}
          onDismiss={dismissAuditorSteering}
        />
      )}
      {!review && ((!hideOverride && audit && !audit.passed && !race.delivered) || reopenAllowed) && (() => {
        const overrideBtn = !hideOverride && audit && !audit.passed && !race.delivered ? (
          overrideCtrl.isBlocked && overrideAllowed ? (
            <Tip content={t('raceOverrideBlockedTip')}>
              <button
                type="button"
                aria-disabled="true"
                onClick={() => overrideCtrl.triggerOverride()}
                className="shrink-0 rounded-lg border border-line bg-bg-input px-3 py-1 text-[12px] font-semibold text-ink-soft opacity-60 transition hover:opacity-85"
              >
                {t('raceOverrideAudit')}
              </button>
            </Tip>
          ) : (
            <Tip content={overrideCtrl.armed ? t('raceOverrideAuditArmedTitle') : t('raceOverrideAuditTitle')}>
              <button
                type="button"
                disabled={!overrideAllowed}
                onClick={() => overrideCtrl.triggerOverride()}
                className={`shrink-0 rounded-lg px-3 py-1 text-[12px] font-semibold transition disabled:opacity-40 ${
                  overrideCtrl.armed
                    ? 'border border-err bg-err/10 text-err'
                    : 'bg-accent text-white hover:opacity-90'
                }`}
              >
                {overrideCtrl.armed ? t('raceOverrideAuditArmed') : t('raceOverrideAudit')}
              </button>
            </Tip>
          )
        ) : null;
        return (
          <div className="mt-3 flex shrink-0 flex-col gap-2 border-t border-line pt-3">
            {overrideCtrl.guardOpen && (
              <div
                data-testid="race-override-repair-guard"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-warn/10 px-3 py-2 text-[11.5px] text-warn"
              >
                <span className="min-w-0 flex-1 leading-snug">
                  {t(
                    overrideBlockedReason === 'builder_preparing'
                      ? 'raceOverrideBlockedPreparingHint'
                      : 'raceOverrideBlockedRunningHint',
                  )}
                </span>
                {overrideBlockedReason === 'builder_running' && builderActions?.showStop && (
                  <RaceStopButton
                    title={t('raceOverrideStopRepairTitle')}
                    idleLabel={t('raceOverrideStopRepair')}
                    busy={builderStopping}
                    resetKey={race.sessions.builder ?? race.id}
                    onConfirm={() => void stopRole('builder')}
                  />
                )}
              </div>
            )}
            {!overrideCtrl.guardOpen && overrideRejectNotice && (
              <div
                data-testid="race-override-reject-notice"
                className={`rounded-xl px-3 py-2 text-[11.5px] leading-snug ${
                  overrideRejectNotice.kind === 'blocked'
                    ? 'bg-warn/10 text-warn'
                    : 'bg-err/10 text-err'
                }`}
              >
                {t(
                  overrideRejectNotice.kind === 'blocked'
                    ? 'raceOverrideBlockedWorkspaceHint'
                    : 'raceOverrideFailedHint',
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {reopenAllowed ? (
                <ReopenActionBar
                  raceId={race.id}
                  onSwapBuilder={(rounds) => openTune('builder', { reopenRounds: rounds })}
                  trailing={overrideBtn}
                />
              ) : (
                overrideBtn
              )}
            </div>
          </div>
        );
      })()}
      {zoomed && audit && (
        <ArtifactZoom
          title={t('raceStageAuditing')}
          text={auditBody ?? audit.issues.map((i) => `- ${i}`).join('\n\n')}
          tabs={auditTabs}
          initialTabId={zoomInitialTabId}
          onClose={() => {
            setZoomed(false);
            setZoomInitialTabId(undefined);
          }}
        />
      )}
      <LaneZoom
        open={zoomedLane && laneZoomable}
        title={t('raceRoleAuditor')}
        badge={t(raceRoleShortKey('auditor'))}
        subtitle={subtitle}
        sessionId={effectiveAuditorSessionId}
        tone="neutral"
        // 恒传 true + finished=false：RaceLane 的 `done = finished ?? !running`，
        // 避免把已停止误判为已冲线；真实运行/停止由会话 status 判定（与卡内泳道同口径）。
        running
        finished={false}
        runningLabel={auditorRunningLabel}
        onClose={() => setZoomedLane(false)}
      />
    </div>
  );
}

/** Builder 执行 + 独立审计 + 完成页。现场同屏出现执行泳道与审计卡（修复回环 / 单路审计）时，
 *  宽屏左右并列（各占满整高独立滚动，与双泳道 / 多路审计同构），窄屏自动上下平分。
 *  完成页保持锁滞、无页面滚动条：泳道与审计卡上下排列（审计通过退化为单行），横幅/统计贴底。
 *  review=回看只读：泳道不当作运行中，不重复展示完成横幅/统计；
 *  hideAudit=回看执行/修复阶段时只看泳道。 */
export function BuilderSection({
  race,
  review = false,
  hideAudit = false,
  awaitingHighlight = false,
  hideOverride = false,
  onOpenBattleReport,
}: {
  race: RaceViewModel;
  review?: boolean;
  hideAudit?: boolean;
  awaitingHighlight?: boolean;
  hideOverride?: boolean;
  onOpenBattleReport?: () => void;
}): JSX.Element {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const stopRole = useRaceStore((s) => s.stopRole);
  const builderStopping = useRaceStore((s) => Boolean(s.stoppingRoles[`${race.id}:builder`]));
  const openTune = useRaceStore((s) => s.openTune);
  const [builderSteeringOpen, setBuilderSteeringOpen] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const surface = resolveRaceSurfaceActions(race, { platform: 'desktop' });
  const builderActions = surface.laneHeader.builder;
  const building = !review && (race.stage === 'building' || race.stage === 'repairing');
  const builderTerminalState = race.stage === 'done' && !review ? race.roleViews.builder?.terminalRoleState : undefined;
  const builderSessionId = race.sessions.builder;
  // 稳定身份：赛马流每拍重渲染，内联箭头会让 RaceLane 每次拿到新回调（同 AuditCard）。
  const sendBuilderSteering = useCallback(
    (text: string, attachments?: string[], opts?: import('@shared/race').RaceSendSteeringOptions) =>
      window.cyberslots.raceSendSteering(race.id, builderSessionId!, text, attachments, opts),
    [race.id, builderSessionId],
  );
  const cancelBuilderSteering = useCallback(
    (steerId: string) => window.cyberslots.raceCancelSteering(race.id, 'builder', steerId),
    [race.id],
  );
  const dismissBuilderSteering = useCallback(
    (steerId: string) => window.cyberslots.raceDismissSteering(race.id, 'builder', steerId),
    [race.id],
  );
  // 冲线口径由主进程 roleViews.builder.finished 与 roleStatusForStageView 单一裁决。
  const builderFinished = review
    ? roleStatusForStageView(race, 'builder', 'building') === 'finished'
    : Boolean(race.roleViews.builder?.finished);
  const showTune = !review && Boolean(builderActions?.showTune);
  const builderRunningLabel = t(
    raceDisplayStatusKey(
      resolveRaceRoleDisplayStatus({
        role: 'builder',
        stage: race.stage,
        repairRound: race.repairRound,
        status: 'running',
      }),
    ),
  );
  const builderFinishedLabel = t(
    raceDisplayStatusKey(
      resolveRaceRoleDisplayStatus({
        role: 'builder',
        stage: race.stage,
        repairRound: race.repairRound,
        status: 'finished',
      }),
    ),
  );
  const openBuilderHeaderBtn = race.sessions.builder ? (
    <Tip content={t('raceOpenBuilder')}>
      <button
        type="button"
        onClick={() => void openBuilderSession(race.sessions.builder!)}
        aria-label={t('raceOpenBuilderLabel')}
        className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
      >
        <ArrowUpRight size={13} />
      </button>
    </Tip>
  ) : undefined;
  const showBuilderLane =
    Boolean(race.sessions.builder) || RACE_FLOW_SPECS[resolveRaceWorkflowMode(race.mode)].entryStage !== 'auditing';
  const showAudit = !hideAudit && Boolean(race.audit || race.stage === 'auditing');
  const lane = (
    <RaceLane
      title={t('raceRoleBuilder')}
      badge="🔨"
      subtitle={roleSubtitle(t, race, 'builder', modelLabel)}
      sessionId={race.sessions.builder}
      tone="neutral"
      running={building}
      finished={builderFinished}
      terminalState={builderTerminalState}
      runningLabel={builderRunningLabel}
      finishedLabel={builderFinishedLabel}
      fill
      panelShell={Boolean(showAudit && showBuilderLane && (review || race.stage !== 'done'))}
      headerExtra={openBuilderHeaderBtn}
      stopBusy={builderStopping}
      onStop={race.sessions.builder ? () => void stopRole('builder') : undefined}
      stopTitle={t('raceStopBuilderTitle')}
      onTune={showTune ? () => openTune('builder') : undefined}
      onZoom={builderTerminalState === 'skipped' ? undefined : () => setZoomed(true)}
      sendSteering={!review && builderActions?.showSteer ? sendBuilderSteering : undefined}
      steeringOpen={builderSteeringOpen}
      onSteeringOpenChange={setBuilderSteeringOpen}
      steerNative={race.roleViews.builder?.steerNative}
      pendingSteers={review ? undefined : race.roleViews.builder?.pendingSteers}
      onCancelSteering={cancelBuilderSteering}
      onDismissSteering={dismissBuilderSteering}
    />
  );
  const laneZoom = (
    <LaneZoom
      open={zoomed}
      title={t('raceRoleBuilder')}
      badge="🔨"
      subtitle={roleSubtitle(t, race, 'builder', modelLabel)}
      sessionId={race.sessions.builder}
      running={building}
      finished={builderFinished}
      terminalState={builderTerminalState}
      runningLabel={builderRunningLabel}
      finishedLabel={builderFinishedLabel}
      onClose={() => setZoomed(false)}
    />
  );

  if (race.stage === 'auditing' && !review && activeAuditorRoles(race).length > 1) {
    return <AuditLanes race={race} />;
  }

  if (race.stage === 'done' && !review) {
    // 完成页锁滞：无页面级滚动条 —— 泳道/审计平分剩余高度，横幅/统计贴底。
    return (
      <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-3">
        {showBuilderLane && <div className="flex min-h-0 flex-1">{lane}</div>}
        {race.audit && <AuditCard race={race} layout="done" awaitingHighlight={awaitingHighlight} hideOverride={hideOverride} />}
        <div className="flex shrink-0 items-center justify-between gap-4 rounded-2xl border border-line bg-bg-panel px-4 py-3 text-[13px] text-ink">
          <div className="min-w-0 flex-1">
            {race.outcomeKind === 'overridden' || race.auditOverridden || (race.delivered && !!race.audit && !race.audit.passed)
              ? t('raceDoneDeliveredOverride')
              : race.outcomeKind === 'delivered' || race.delivered
                ? t('raceDoneDelivered')
                : race.outcomeKind === 'undelivered'
                  // 修复预算耗尽：与「用户中止」必须分开说 —— 前者可放行/可回看，
                  // 后者是用户自己停的。旧实现用一句 raceDoneEnded 把两类都吞了。
                  ? t('raceDoneUndelivered')
                  : t('raceDoneEnded')}
            <span className="ml-1 text-[12px] text-ink-faint">{t('raceDoneKept')}</span>
          </div>
          {onOpenBattleReport && <BattleReportThumbnail race={race} onOpen={onOpenBattleReport} />}
        </div>
        <RaceStatsCard race={race} onOpenBattleReport={onOpenBattleReport} />
        {laneZoom}
      </div>
    );
  }

  if (showAudit) {
    if (!showBuilderLane) {
      return (
        <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-3">
          <AuditCard race={race} review={review} layout="full" hideOverride={hideOverride} />
        </div>
      );
    }
    return (
      <>
        <div
          data-race-split="builder-audit"
          className="mx-auto flex min-h-0 w-full max-w-[1320px] flex-1 flex-col gap-4 lg:flex-row lg:gap-6"
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">{lane}</div>
          <div className="flex min-h-0 min-w-0 flex-col max-lg:flex-none max-lg:max-h-[50%] lg:flex-1">
            <AuditCard race={race} review={review} layout="full" hideOverride={hideOverride} />
          </div>
        </div>
        {laneZoom}
      </>
    );
  }

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-3">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{lane}</div>
      {laneZoom}
    </div>
  );
}
