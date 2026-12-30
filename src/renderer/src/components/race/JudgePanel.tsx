/**
 * JudgePanel — 裁判台，两道人工关口：
 *   ④a 采纳决策：4 选 1（采纳A/采纳B/以A为准结合B/以B为准结合A）+ 可选评语；
 *   ④b 裁判按策略出最终方案（等待期直播裁判会话输出流，不黑盒）；
 *   ④c 批注 → 裁判修订（v+1）→ 定稿交给 Builder。
 */

import { Check, ChevronDown, Maximize2, PenLine, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { BrandHero } from '../brand';

import { resolveRaceWorkflowMode, type RaceAdoptStrategy } from '@shared/race';
import { RACE_FLOW_SPECS } from '@shared/raceFlow';
import { availableDesignateStrategies, isRaceCwdConflictError } from '@shared/raceM3Ui';
import {
  RACE_CONFIRM_ARMED_TIMEOUT_MS,
  preJudgeModeAutoFinalizes,
  preJudgeModeSpec,
} from '@shared/raceSpec';
import { resolveRaceSurfaceActions, type RaceViewModel, type RaceViewRoleConfig } from '@shared/raceViewModel';
import { sliceInheritedHistory } from '@shared/raceContext';
import type { EngineId } from '@shared/types';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { adoptStrategyLabel, useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { showToast } from '../../store/toastStore';
import { CwdWriteConflictStrip } from './RaceM3Controls';
import { ENGINE_LABELS } from '../EngineIcon';
import { useEngineModelLabel } from '../../hooks/useEngineCatalogs';
import { CollapsibleGroup } from '../CollapsibleGroup';
import ArtifactZoom, { formatRaceRoleSubtitle } from './ArtifactZoom';
import ArtifactsPreview from './ArtifactsPreview';
import { LaneZoom } from './LaneZoom';
import RaceLane from './RaceLane';
import { SpanElapsed } from './StageElapsed';
import MdLink from '../MdLink';
import { MdRender } from '../MdRender';
import { Tip } from '../Tip';
import RaceStopButton from './RaceStopButton';
import TuneEntryButton from './TuneEntryButton';

export default function JudgePanel({
  race,
  readOnly = false,
  awaitingHighlight = false,
}: {
  race: RaceViewModel;
  readOnly?: boolean;
  awaitingHighlight?: boolean;
}): JSX.Element {
  const t = useT();
  const revokeAdopt = useRaceStore((s) => s.revokeAdopt);
  const stopRole = useRaceStore((s) => s.stopRole);
  const surface = resolveRaceSurfaceActions(race, { platform: 'desktop' });
  // 裁判回合可手动中止（中止后走错误横幅的「↻ 重试当前阶段」重跑）。
  const stopJudge = race.sessions.judge
    ? (): void => void stopRole('judge')
    : undefined;
  // 回看态（从电路回点裁判节点）：裁判环节已完成，最终方案只读展示，
  // 不提供采纳/批注/定稿等任何可变操作。
  if (readOnly) {
    return (
      <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col">
        {/* 前序参考条（含初审意见与选手方案入口）在无最终方案时同样必须可达。 */}
        <JudgingContextStrip race={race} />
        {race.hasFinalPlan ? (
          <ReviewStep race={race} readOnly />
        ) : (
          <div className="shrink-0 rounded-2xl border border-line bg-bg-panel p-5 text-center text-[12px] text-ink-faint">
            {t('raceJudgeNoFinal')}
          </div>
        )}
      </div>
    );
  }
  if (!race.adoptStrategy) return <AdoptStep race={race} awaitingHighlight={awaitingHighlight} />;
  if (!race.hasFinalPlan)
    return (
      <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col">
        {/* 裁判出方案窗口：前序选手方案与初审意见收拢在顶部参考条，全高空间让给裁判泳道。 */}
        <JudgingContextStrip race={race} />
        <Working
          race={race}
          onStop={stopJudge}
          onRevoke={surface.banner.showRevokeAdopt ? () => void revokeAdopt() : undefined}
        />
      </div>
    );
  return (
    <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col">
      <JudgingContextStrip race={race} />
      <ReviewStep race={race} stopJudge={stopJudge} awaitingHighlight={awaitingHighlight} />
    </div>
  );
}

/** ④a 采纳决策：先由你定方向；对各方方案不满意可回退重跑双规划。
 *  策略集按在场选手动态生成（剔除者退场：剔 B 后剩 A+C → 只列 A/C 策略）。
 *  AI 初审模式（suggest/auto）下：进入时先显示"AI 评审中"等待态，
 *  推荐产出后显示 banner（结论一行 + 展开/采纳/忽略；详情弹窗由 banner 自持）。 */
function AdoptStep({ race, awaitingHighlight = false }: { race: RaceViewModel; awaitingHighlight?: boolean }): JSX.Element {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const adopt = useRaceStore((s) => s.adopt);
  const openTune = useRaceStore((s) => s.openTune);
  const restartPlanning = useRaceStore((s) => s.restartPlanning);
  const stopRole = useRaceStore((s) => s.stopRole);
  const stoppingPreJudge = useRaceStore((s) => Boolean(s.stoppingRoles[`${race.id}:preJudge`]));
  const surface = resolveRaceSurfaceActions(race, { platform: 'desktop' });
  const restartConfirm = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode: surface.stageBody.restartPlanningConfirmMode,
    resetKey: `${race.id}:${race.stage}:${race.finalPlanVersion}:${race.preJudgeReviewing}`,
    onConfirm: () => restartPlanning(),
  });
  const isPreJudging = race.preJudgeReviewing;
  const [strategy, setStrategy] = useState<RaceAdoptStrategy | null>(null);
  const [comment, setComment] = useState('');

  const preJudge = race.preJudgeRecommendation;
  // AI 初审推荐到达时自动选中推荐策略（用户可改）。
  useEffect(() => {
    if (preJudge && !strategy) setStrategy(preJudge.strategy);
  }, [preJudge, strategy]);

  // AI 初审评审中：显示等待态 + 3 行滚动区播放最新 streaming 输出（可观测性）。
  const preJudgeActive = race.preJudgeReviewing;
  const preJudgeSessionId = race.sessions?.preJudge;
  const preJudgeTurnStart = useChatStore((s) =>
    preJudgeSessionId ? s.ui[preJudgeSessionId]?.turnStartedAt : undefined,
  );
  const preJudgeSince = !race.interrupted
    ? (race.roleViews.preJudge?.turnStartedAt ?? preJudgeTurnStart ?? race.stageAt)
    : undefined;
  const preJudgeMeta = useChatStore((s) => s.sessions.find((m) => m.id === preJudgeSessionId));
  const preJudgeMessages = useChatStore((s) =>
    preJudgeSessionId ? s.ui[preJudgeSessionId]?.messages : undefined,
  );
  // 提取最新的文本内容（text/thinking kind），拼成单个字符串供 3 行滚动区渲染。
  const preJudgePreview = useMemo(() => {
    if (!preJudgeMessages || !preJudgeMeta) return '';
    const visible = sliceInheritedHistory(preJudgeMessages, preJudgeMeta.forkSeedCount);
    let tail = '';
    for (let i = visible.length - 1; i >= 0; i--) {
      const m = visible[i];
      if (!m) continue;
      if (m.kind === 'text' && m.text) { tail = m.text; break; }
      if (m.kind === 'thinking' && m.text) { tail = m.text; break; }
    }
    return tail;
  }, [preJudgeMessages, preJudgeMeta]);
  const preJudgeScrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = preJudgeScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [preJudgePreview]);
  if (preJudgeActive && isPreJudging) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col items-center gap-3 rounded-2xl border border-line bg-bg-panel py-6">
        <BrandHero size={48} />
        <span className="flex items-center gap-1.5 text-[12.5px] text-ink-soft">
          <span>{t('racePreJudgeReviewing')}</span>
          <SpanElapsed startedAt={preJudgeSince} className="font-mono text-[11.5px] tabular-nums text-ink-faint" />
        </span>
        {/* 固定 3 行（48px）预览槽位：初审流式正文每拍长度不同，卡片高度严禁
            跟着伸缩（2026-10-27 用户报障「内容变多变少引起高度跳变」）。空正文
            时槽位照常占位、只清空内容，卡片高度恒定。 */}
        <div
          ref={preJudgeScrollRef}
          data-testid="race-prejudge-preview"
          aria-live="polite"
          className="h-12 w-full max-w-lg overflow-y-auto px-4 font-mono text-[11px] leading-4 text-ink-faint"
        >
          {preJudgePreview && <p className="whitespace-pre-wrap break-all">{preJudgePreview}</p>}
        </div>
        {/* 初审评审中同样可调整角色（本环节可调集合 = 选手 + 裁判）：入口不能
            只活在决策/评审关口，否则这段分钟级等待期看起来「没有入口」。 */}
        <div className="flex flex-wrap items-center justify-center gap-2">
          {!race.interrupted && <TuneEntryButton onClick={() => openTune()} compact />}
          {surface.laneHeader.preJudge?.showStop && (
            <RaceStopButton
              title={t('raceStopPreJudgeTitle')}
              idleLabel={t('raceCancel')}
              busy={stoppingPreJudge}
              resetKey={preJudgeSessionId ?? race.id}
              onConfirm={() => void stopRole('preJudge')}
            />
          )}
        </div>
      </div>
    );
  }

  const strategies = availableDesignateStrategies(
    Boolean(race.roles.racerC),
    race.eliminated,
    race.hasSourcePlan,
  );
  const judge = race.roles.judge;
  // auto 模式下 banner 为只读（不可采纳/忽略，AI 已自动采纳）。
  const isAutoMode = preJudgeModeAutoFinalizes(race.preJudgeMode);
  return (
    <div
      data-race-awaiting-target="decision"
      className={`mx-auto min-h-0 w-full max-w-3xl overflow-y-auto rounded-2xl border border-line bg-bg-panel p-5${
        awaitingHighlight ? ' race-awaiting-flash' : ''
      }`}
    >
      {race.designateFallbackReason === 'eliminated' && (
        <div className="mb-3 truncate rounded-xl bg-bg-input px-3 py-2 text-[12px] text-ink-soft">
          {t('raceDesignateEliminatedFallback')}
        </div>
      )}
      <div className="mb-1 flex items-baseline gap-2 text-[14px] font-semibold">
        {t('raceAdoptTitle')}
        {judge && (
          <span className="font-mono text-[10.5px] font-normal text-ink-faint">
            {t('raceJudgePrefix')}{ENGINE_LABELS[judge.engine]} · {modelLabel(judge.engine, judge.modelId, race.roleViews.judge?.displayModelLabel) || t('raceDefaultModel')}
            {judge.effort ? ` · ${judge.effort}` : ''}
          </span>
        )}
      </div>
      <div className="mb-4 text-[12px] text-ink-faint">
        {t('raceAdoptDesc')}
      </div>

      {/* AI 初审意见横幅（结论一行 + 详情 / 采纳 / 忽略；详情弹窗自持）。
          auto 模式下为只读过场（AI 已自动采纳，banner 仅展示推荐 + 查看理由）。 */}
      {preJudge && (
        <PreJudgeBanner
          preJudge={preJudge}
          detail={race.bodies?.preJudgeDetail}
          roleConfig={race.roles.preJudge ?? race.roles.judge}
          projectedModelLabel={(race.roles.preJudge ? race.roleViews.preJudge : race.roleViews.judge)?.displayModelLabel}
          actions={!isAutoMode}
        />
      )}

      <div className={`mb-3 grid gap-2 ${strategies.length > 4 ? 'grid-cols-3' : 'grid-cols-2'}`}>
        {strategies.map((st) => (
          <button
            key={st}
            onClick={() => setStrategy(st)}
            className={`rounded-xl border px-3 py-2.5 text-[12.5px] transition ${strategy === st
              ? 'border-accent bg-accent-soft font-semibold text-accent'
              : 'border-line bg-bg-input text-ink-soft hover:bg-bg-hover hover:text-ink'
              }`}
          >
            {adoptStrategyLabel(t, st)}
          </button>
        ))}
      </div>
      <textarea
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        placeholder={t('raceAdoptCommentPlaceholder')}
        className="mb-3 min-h-16 w-full resize-y rounded-xl border border-line bg-bg-input px-3 py-2 text-[12.5px] text-ink outline-none transition placeholder:text-ink-faint focus:border-accent"
      />
      <div className="flex items-center justify-between">
        <div className="flex gap-2">
          {/* 打断态让位给 RaceView 顶部的打断横幅 ⚙（否则同一弹窗双入口；
              手机端 RaceDecisionCard 打断即 null，双端须同构）。judging 等人工态
              interrupted=false，不影响健康态本入口。 */}
          {!race.interrupted && (
            <TuneEntryButton onClick={() => openTune()} variant="action" tipKey="raceTuneAllTitle" />
          )}
          <Tip content={restartConfirm.armed ? t('raceRestartPlanningArmedTitle') : t('raceRestartPlanningTitle')}>
            <button
              onClick={() => restartConfirm.trigger()}
              className={`rounded-xl border px-3 py-2 text-[12px] transition ${
                restartConfirm.armed
                  ? 'border-err bg-err/10 font-medium text-err'
                  : 'border-line bg-bg-input text-ink-soft hover:border-warn hover:text-warn'
              }`}
            >
              {restartConfirm.armed ? t('raceRestartPlanningArmed') : t('raceRestartPlanning')}
            </button>
          </Tip>
        </div>
        <button
          disabled={!strategy}
          onClick={() => strategy && void adopt(strategy, comment.trim() || undefined)}
          className="rounded-xl bg-accent px-5 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-30"
        >
          {t('raceSubmitDecision')}
        </button>
      </div>
    </div>
  );
}

/** AI 初审意见横幅（结论一行 + 详情 + 可选采纳/忽略）。
 *
 *  为什么抽成组件（2026-09-30 用户报障「回看看不到初审意见」）：此前它内联在
 *  `AdoptStep` 里，而 `AdoptStep` 只在「未采纳」窗口渲染 —— 一旦采纳（suggest
 *  点采纳 / auto 自动采纳 / designate 预决策），初审意见就随 AdoptStep 一起
 *  从评审关口（`ReviewStep`）与只读回看里整体消失，产物区也没有它的入口。
 *  初审意见是产出物而非一次性提示，必须在「决策关口 + 评审关口 + 回看」都可达。
 *
 *  `actions` 缺省 true（决策关口可采纳/忽略）；评审与回看关口传 false —— 那时
 *  采纳已发生，重放这两个动作无意义（忽略会把回看时的展示也抹掉）。
 *
 *  详情弹窗（ArtifactZoom）由本组件自持：调用方无需各自维护 zoom 状态，
 *  少一处就能少一处漏接线。 */
function PreJudgeBanner({
  preJudge,
  detail,
  roleConfig,
  projectedModelLabel,
  actions = false,
}: {
  preJudge: NonNullable<RaceViewModel['preJudgeRecommendation']>;
  detail?: string;
  roleConfig?: RaceViewRoleConfig;
  projectedModelLabel?: string;
  actions?: boolean;
}): JSX.Element {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const acceptPreJudge = useRaceStore((s) => s.acceptPreJudge);
  const dismissPreJudge = useRaceStore((s) => s.dismissPreJudge);
  const [zoom, setZoom] = useState(false);
  return (
    <>
      <div className="mb-3 flex shrink-0 items-center gap-2 rounded-xl border border-accent/30 bg-accent-soft/50 px-3 py-2 text-[12px]">
        <span className="shrink-0 text-[13px]">⚡</span>
        <span className="min-w-0 flex-1 truncate text-ink-soft">
          <span className="font-medium text-ink">{t('racePreJudgeRecommend')}{t('punctColon')}</span>
          {adoptStrategyLabel(t, preJudge.strategy)}
          {preJudge.summary && <span className="text-ink-faint"> · {preJudge.summary}</span>}
        </span>
        <Tip content={t('racePreJudgeExpandTitle')}>
        <button
          onClick={() => setZoom(true)}
          className="shrink-0 rounded-lg border border-line bg-bg-input px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          {t('racePreJudgeExpand')}
        </button>
        </Tip>
        {actions && (
          <>
            <button
              onClick={() => void acceptPreJudge()}
              className="shrink-0 rounded-lg bg-accent px-2.5 py-0.5 text-[11px] font-semibold text-white transition hover:opacity-90"
            >
              {t('racePreJudgeAccept')}
            </button>
            <Tip content={t('racePreJudgeDismissTitle')}>
            <button
              onClick={() => void dismissPreJudge()}
              className="shrink-0 rounded-lg p-0.5 text-ink-faint transition hover:text-ink"
            >
              <X size={12} />
            </button>
            </Tip>
          </>
        )}
      </div>
      {zoom && (
        <ArtifactZoom
          title={t('racePreJudgeDetailTitle')}
          engine={roleConfig?.engine}
          subtitle={formatRaceRoleSubtitle(roleConfig, modelLabel, t('raceDefaultModel'), projectedModelLabel)}
          text={detail || preJudge.summary}
          onClose={() => setZoom(false)}
        />
      )}
    </>
  );
}

/** 已采纳后顶部单行参考条：把选手方案芯片、AI 初审结论摘要、全文放大与内联双栏对比
 *  收拢进同一条 max-w-3xl 轻质中性栏，释放下方主区给裁判泳道或最终方案。 */
function JudgingContextStrip({ race }: { race: RaceViewModel }): JSX.Element | null {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const [compareOpen, setCompareOpen] = useState(false);
  const [preJudgeZoom, setPreJudgeZoom] = useState(false);
  const [zoomRacerPlan, setZoomRacerPlan] = useState<{
    title: string;
    engine?: EngineId;
    subtitle?: string;
    text: string;
  } | null>(null);

  const art = race.bodies?.artifacts ?? {};
  const sourcePlan = race.bodies?.sourcePlan;
  const racers = (
    [
      { role: 'racerA' as const, letter: 'A', plan: art.planA, rebuttal: art.rebuttalA },
      { role: 'racerB' as const, letter: 'B', plan: art.planB, rebuttal: art.rebuttalB },
      { role: 'racerC' as const, letter: 'C', plan: art.planC, rebuttal: art.rebuttalC },
    ] as const
  ).filter((r) => !!race.roles[r.role] && !race.eliminated.includes(r.role));
  const planChips = racers.filter((r): r is (typeof racers)[number] & { plan: string } => Boolean(r.plan));
  const hasAnyArtifact = Boolean(sourcePlan) || racers.some((r) => Boolean(r.plan || r.rebuttal));
  const preJudge = race.preJudgeRecommendation;
  const preJudgeDetail = race.bodies?.preJudgeDetail;
  const preJudgeRoleConfig = race.roles.preJudge ?? race.roles.judge;
  if (!hasAnyArtifact && !preJudge) return null;

  return (
    <>
      <div className="mb-3 flex shrink-0 items-center gap-2 rounded-xl border border-line bg-bg-panel px-3 py-2 text-[12px]">
        {!preJudge && (
          <span className="inline-flex h-6 shrink-0 items-center text-[11px] leading-none text-ink-faint">
            {t('raceRacerRefLabel')}
          </span>
        )}
        {(sourcePlan || planChips.length > 0) && (
          <div className="flex shrink-0 items-center gap-1">
            {sourcePlan && (
              <button
                key="sourcePlan"
                type="button"
                onClick={() => setZoomRacerPlan({ title: t('raceArtifactSourcePlan'), text: sourcePlan })}
                className="inline-flex h-6 shrink-0 items-center rounded-md border border-line bg-bg-input px-2 text-[11px] font-medium leading-none text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                {t('raceArtifactSourcePlan')}
              </button>
            )}
            {planChips.map((r) => {
              const cfg = race.roles[r.role];
              return (
                <button
                  key={r.role}
                  type="button"
                  onClick={() =>
                    setZoomRacerPlan({
                      title: t('raceZoomPlanTitle', { letter: r.letter }),
                      engine: cfg?.engine,
                      subtitle: formatRaceRoleSubtitle(cfg, modelLabel, t('raceDefaultModel'), race.roleViews[r.role]?.displayModelLabel),
                      text: r.plan,
                    })
                  }
                  className="inline-flex h-6 shrink-0 items-center rounded-md border border-line bg-bg-input px-2 text-[11px] font-medium leading-none text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  {t('raceRacerPlanChip', { letter: r.letter })}
                </button>
              );
            })}
          </div>
        )}
        {planChips.length > 0 && preJudge && <span className="h-3.5 w-px shrink-0 bg-line" aria-hidden />}
        {preJudge && (
          <span className="h-6 min-w-0 flex-1 truncate text-[12px] leading-6 text-ink-soft">
            <span className="mr-1 text-[12px]" aria-hidden>⚡</span>
            <span className="font-medium text-ink">{t('racePreJudgeRecommend')}{t('punctColon')}</span>
            {adoptStrategyLabel(t, preJudge.strategy)}
            {preJudge.summary && <span className="text-ink-faint"> · {preJudge.summary}</span>}
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {preJudge && (
            <Tip content={t('racePreJudgeExpandTitle')}>
              <button
                type="button"
                onClick={() => setPreJudgeZoom(true)}
                className="inline-flex h-6 shrink-0 items-center rounded-md border border-line bg-bg-input px-2 text-[11px] leading-none text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                {t('racePreJudgeExpand')}
              </button>
            </Tip>
          )}
          {hasAnyArtifact && (
            <button
              type="button"
              aria-expanded={compareOpen}
              onClick={() => setCompareOpen((v) => !v)}
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-line bg-bg-input px-2 text-[11px] leading-none text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <span>{t(compareOpen ? 'raceCompareToggleClose' : 'raceCompareToggleOpen')}</span>
              <ChevronDown size={12} className={`transition-transform ${compareOpen ? 'rotate-180' : ''}`} />
            </button>
          )}
        </div>
      </div>
      {hasAnyArtifact && (
        <div className="shrink-0" aria-hidden={!compareOpen}>
          <CollapsibleGroup expanded={compareOpen}>
            <div className="pb-3">
              <div className="flex h-[36vh] min-h-[200px] overflow-hidden">
                <ArtifactsPreview race={race} fill compact />
              </div>
            </div>
          </CollapsibleGroup>
        </div>
      )}
      {preJudgeZoom && preJudge && (
        <ArtifactZoom
          title={t('racePreJudgeDetailTitle')}
          engine={preJudgeRoleConfig?.engine}
          subtitle={formatRaceRoleSubtitle(
            preJudgeRoleConfig,
            modelLabel,
            t('raceDefaultModel'),
            (race.roles.preJudge ? race.roleViews.preJudge : race.roleViews.judge)?.displayModelLabel,
          )}
          text={preJudgeDetail || preJudge.summary}
          onClose={() => setPreJudgeZoom(false)}
        />
      )}
      {zoomRacerPlan && (
        <ArtifactZoom
          title={zoomRacerPlan.title}
          engine={zoomRacerPlan.engine}
          subtitle={zoomRacerPlan.subtitle}
          text={zoomRacerPlan.text}
          onClose={() => setZoomRacerPlan(null)}
        />
      )}
    </>
  );
}

/** ④c 方案评审：批注修订循环 + 定稿。 */
function ReviewStep({
  race,
  stopJudge,
  readOnly = false,
  awaitingHighlight = false,
}: {
  race: RaceViewModel;
  stopJudge?: () => void;
  readOnly?: boolean;
  awaitingHighlight?: boolean;
}): JSX.Element {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const revise = useRaceStore((s) => s.revise);
  const finalize = useRaceStore((s) => s.finalize);
  const openTune = useRaceStore((s) => s.openTune);
  const rerunJudge = useRaceStore((s) => s.rerunJudge);
  const [note, setNote] = useState('');
  const [finalizeConflict, setFinalizeConflict] = useState(false);
  const [finalizing, setFinalizing] = useState(false);

  const submitFinalize = async (forceConcurrentWrite = false): Promise<void> => {
    if (finalizing) return;
    setFinalizing(true);
    try {
      await finalize(forceConcurrentWrite ? { forceConcurrentWrite: true } : undefined);
      setFinalizeConflict(false);
    } catch (err) {
      if (isRaceCwdConflictError(err)) {
        setFinalizeConflict(true);
      } else {
        showToast({ message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      setFinalizing(false);
    }
  };
  // 提交批注（revise）后进入等待态，新版本号到达时解除；回合被中止/报错
  // （错误横幅出现）也要解除，否则永远卡在转圈态。重新出方案不走本地标记：
  // 旧方案在主进程即时作废（finalPlan 清空、版本进位），权威快照一到本组件
  // 整体切走（JudgePanel 裁判出方案 Working 窗口），导航重进也不丢状态。
  const [pending, setPending] = useState<'revise' | null>(null);
  const [seenVersion, setSeenVersion] = useState(race.finalPlanVersion);
  const [zoomed, setZoomed] = useState(false);
  const error = race.error;
  const finalPlanText = race.bodies?.finalPlan ?? '';
  const annotations = race.bodies?.annotations ?? [];
  useEffect(() => {
    if (race.finalPlanVersion !== seenVersion) {
      setSeenVersion(race.finalPlanVersion);
      setPending(null);
    }
  }, [race.finalPlanVersion, seenVersion]);
  useEffect(() => {
    if (error) setPending(null);
  }, [error]);

  if (pending) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {annotations.length > 0 && (
          <div className="mb-3 flex shrink-0 items-center justify-between gap-2 rounded-r-lg border-l-2 border-warn bg-bg-input px-3 py-2 text-[12px] text-ink-soft">
            <span className="min-w-0 truncate">
              {t('raceRecentAnnotation', { note: annotations[annotations.length - 1] ?? '' })}
            </span>
            {finalPlanText && (
              <button
                type="button"
                onClick={() => setZoomed(true)}
                className="shrink-0 rounded-md border border-line bg-bg-panel px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                {t('raceViewPrevPlan', { v: race.finalPlanVersion })}
              </button>
            )}
          </div>
        )}
        <Working race={race} revising onStop={stopJudge} />
        {zoomed && finalPlanText && (
          <ArtifactZoom
            title={t('raceJudgePlanTitle', { v: race.finalPlanVersion })}
            engine={race.roles.judge?.engine}
            subtitle={formatRaceRoleSubtitle(race.roles.judge, modelLabel, t('raceDefaultModel'), race.roleViews.judge?.displayModelLabel)}
            text={finalPlanText}
            onClose={() => setZoomed(false)}
          />
        )}
      </div>
    );
  }

  return (
    <div
      data-race-awaiting-target={readOnly ? undefined : 'finalize'}
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* 最终方案卡：header 固定，方案内容区内滚（占满剩余高度）。仅非修订窗口
          渲染：revise 期间由全高裁判泳道承担主视觉，保留「查看 vN」按需弹窗。 */}
      <div
        className={`flex min-h-0 flex-1 flex-col rounded-2xl border border-line bg-bg-panel p-5${
          awaitingHighlight ? ' race-awaiting-flash' : ''
        }`}
      >
        <div className="mb-2 flex shrink-0 items-center gap-2">
          <span className="text-[14px] font-semibold">{t('raceFinalPlan')}</span>
          <span className="rounded-md border border-line px-1.5 py-0.5 font-mono text-[10.5px] text-ink-faint">
            v{race.finalPlanVersion}
          </span>
          {race.adoptStrategy && (
            <span className="text-[11px] text-ink-faint">{t('raceStrategyLabel', { strategy: adoptStrategyLabel(t, race.adoptStrategy) })}</span>
          )}
          <Tip content={t('raceZoom')}>
          <button
            onClick={() => setZoomed(true)}
            className="ml-auto rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <Maximize2 size={13} />
          </button>
          </Tip>
        </div>
        {/* 与选手方案预览同款 markdown 渲染（md-body），不展示原文 */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <MdRender text={finalPlanText} className="md-body text-[13px]" a={MdLink} />
        </div>
      </div>

      {zoomed && finalPlanText && (
        <ArtifactZoom
          title={t('raceJudgePlanTitle', { v: race.finalPlanVersion })}
          engine={race.roles.judge?.engine}
          subtitle={formatRaceRoleSubtitle(race.roles.judge, modelLabel, t('raceDefaultModel'), race.roleViews.judge?.displayModelLabel)}
          text={finalPlanText}
          onClose={() => setZoomed(false)}
        />
      )}

      {(race.lastAnnotation || race.annotationsCount > 0) && (
        <div className="mt-3 shrink-0 rounded-r-lg border-l-2 border-warn bg-bg-input px-3 py-2 text-[12px] text-ink-soft">
          {t('raceRecentAnnotation', { note: race.lastAnnotation ?? '' })}
        </div>
      )}

      {readOnly ? null : (
        <div className="mt-4 shrink-0">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t('raceReviseCommentPlaceholder')}
            className="min-h-16 w-full resize-y rounded-xl border border-line bg-bg-input px-3 py-2 text-[12.5px] text-ink outline-none transition placeholder:text-ink-faint focus:border-accent"
          />
          <div className="mt-2 flex items-center gap-2">
            {/* 打断态让位给 RaceView 顶部打断横幅 ⚙（同 AdoptStep，避免双入口）。 */}
            {!race.interrupted && (
              <TuneEntryButton onClick={() => openTune()} variant="action" tipKey="raceTuneJudgeTitle" labelKey="raceTuneRoles" />
            )}
            {stopJudge && race.roleViews.judge?.canStop && (
              <RaceStopButton
                title={t('raceStopJudgeTitle')}
                idleLabel={t('raceCancel')}
                resetKey={race.id}
                onConfirm={stopJudge}
              />
            )}
            <Tip content={t('raceRerunJudgeTitle')}>
            <button
              onClick={() => void rerunJudge()}
              className="rounded-xl border border-line bg-bg-input px-3 py-2 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              {t('raceRerunJudge')}
            </button>
            </Tip>
            <div className="flex-1" />
            <button
              disabled={!note.trim()}
              onClick={() => {
                setPending('revise');
                void revise(note.trim());
                setNote('');
              }}
              className="flex items-center gap-1.5 rounded-xl border border-line bg-bg-input px-4 py-2 text-[12.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
            >
              <PenLine size={13} /> {t('raceReviseBtn')}
            </button>
            <button
              disabled={finalizing}
              onClick={() => void submitFinalize(false)}
              className="flex items-center gap-1.5 rounded-xl bg-accent px-5 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
            >
              <Check size={14} />{' '}
              {RACE_FLOW_SPECS[resolveRaceWorkflowMode(race.mode)].finalizeAs === 'done_plan'
                ? t('raceFinalizePlanOnly')
                : t('raceFinalize')}
            </button>
          </div>
          {finalizeConflict && (
            <CwdWriteConflictStrip
              busy={finalizing}
              onWait={() => setFinalizeConflict(false)}
              onProceed={() => void submitFinalize(true)}
            />
          )}
        </div>
      )}
    </div>
  );
}

/** 裁判工作中：直接由裁判泳道 RaceLane 承载实时输出流（采纳策略胶囊与
 *  重选/中止/调参/放大全量收归泳道头），消灭独立白卡与双重 loading。 */
function Working({
  race,
  revising = false,
  onStop,
  onRevoke,
}: {
  race: RaceViewModel;
  revising?: boolean;
  onStop?: () => void;
  onRevoke?: () => void;
}): JSX.Element {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const openTune = useRaceStore((s) => s.openTune);
  const [zoomLane, setZoomLane] = useState(false);
  const sessionId = race.sessions.judge;
  useEffect(() => {
    if (zoomLane && !sessionId) setZoomLane(false);
  }, [zoomLane, sessionId]);
  const cancelling = useRaceStore((s) => Boolean(s.stoppingRoles[`${race.id}:judge`]));
  const cfg = race.roles.judge;
  const subtitle = cfg
    ? `${ENGINE_LABELS[cfg.engine]} · ${modelLabel(cfg.engine, cfg.modelId, race.roleViews.judge?.displayModelLabel) || t('raceDefaultModel')}${cfg.effort ? ` · ${cfg.effort}` : ''}`
    : '';
  const strategyName = race.adoptStrategy ? adoptStrategyLabel(t, race.adoptStrategy) : '';
  const pjSpec = preJudgeModeSpec(race.preJudgeMode);
  const badgeText = revising
    ? t('raceJudgeRevisingBadge')
    : pjSpec.hasPreJudgeRole && pjSpec.autoAdopts
      ? t('raceJudgeAutoAdoptedBadge', { strategy: strategyName })
      : t('raceStrategyLabel', { strategy: strategyName });
  const headerTag = (
    <span className="inline-flex max-w-full items-center truncate rounded-md border border-line bg-bg-panel px-2 py-0.5 text-[11px] font-normal text-ink-soft">
      <span className="truncate">{badgeText}</span>
    </span>
  );
  const headerExtra = onRevoke ? (
    <Tip content={t('raceRevokeWorkingTitle')}>
      <button
        type="button"
        onClick={onRevoke}
        className="mr-0.5 flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
      >
        {t('raceReselectStrategy')}
      </button>
    </Tip>
  ) : undefined;

  if (!sessionId) {
    return (
      <div className="flex flex-col items-center gap-2.5 rounded-2xl border border-line bg-bg-panel py-8 text-[12px] text-ink-faint">
        <BrandHero size={48} />
        <div className="flex flex-wrap items-center justify-center gap-2">
          <span>{t('raceJudgeCreating')}</span>
          {headerTag}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {!race.interrupted && <TuneEntryButton onClick={() => openTune()} compact />}
          {onRevoke && (
            <Tip content={t('raceRevokeWorkingTitle')}>
              <button
                type="button"
                onClick={onRevoke}
                className="flex items-center gap-1 rounded-lg border border-line px-2.5 py-1 text-[12px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                {t('raceReselectStrategy')}
              </button>
            </Tip>
          )}
          {onStop && (
            <RaceStopButton
              title={t('raceStopJudgeTitle')}
              idleLabel={t('raceCancel')}
              busy={cancelling}
              resetKey={race.id}
              onConfirm={onStop}
            />
          )}
        </div>
      </div>
    );
  }

  const laneRunning = !race.interrupted || Boolean(race.roleViews.judge?.canStop);
  return (
    <>
      <RaceLane
        title={t('raceRoleJudge')}
        badge="⚖"
        subtitle={subtitle}
        sessionId={sessionId}
        tone="neutral"
        running={laneRunning}
        fill
        finished={false}
        headerTag={headerTag}
        headerExtra={headerExtra}
        stopBusy={cancelling}
        onStop={onStop}
        stopTitle={t('raceStopJudgeTitle')}
        onTune={race.interrupted ? undefined : () => openTune()}
        onZoom={() => setZoomLane(true)}
      />
      <LaneZoom
        open={zoomLane}
        title={t('raceRoleJudge')}
        badge="⚖"
        subtitle={subtitle}
        sessionId={sessionId}
        tone="neutral"
        running={laneRunning}
        finished={false}
        onClose={() => setZoomLane(false)}
      />
    </>
  );
}
