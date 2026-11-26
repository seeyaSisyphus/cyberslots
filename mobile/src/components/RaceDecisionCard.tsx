/**
 * RaceDecisionCard — 手机端赛马裁判决策闭环（与桌面 JudgePanel 同语义）：
 *  - preJudgeReviewing：AI 初审评审中等待卡；
 *  - awaitingDecision：策略 N 选 1（按在场选手动态生成）+ 可选评语 → race.adopt；
 *  - 已采纳待出稿窗口：裁判出方案中提示；
 *  - awaitingFinalize：最终方案（race.artifact 拉取，随版本重拉）+ 批注修订循环 + 定稿执行。
 * 产物正文的全屏查看统一交给 RacePage 的 RaceArtifactSheet（onViewArtifact）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Maximize2, PenLine, RefreshCw, RotateCcw, SlidersHorizontal, Undo2, X } from 'lucide-react';

import { RACE_CONFIRM_ARMED_TIMEOUT_MS } from '@shared/raceSpec';
import { resolveRaceSurfaceActions, type RaceViewModel } from '@shared/raceViewModel';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { MdShell } from './MdBody';
import { MobileCwdConflictNotice } from './RaceM3Controls';
import type { RemoteRaceAdoptStrategy, RemoteRaceArtifactKind } from '../rpc/protocol';

const STRATEGY_KEY: Record<RemoteRaceAdoptStrategy, MobileMsgKey> = {
  adoptA: 'raceAdoptAdoptA',
  adoptB: 'raceAdoptAdoptB',
  adoptC: 'raceAdoptAdoptC',
  preferA: 'raceAdoptPreferA',
  preferB: 'raceAdoptPreferB',
  preferC: 'raceAdoptPreferC',
};

const RACER_LETTERS = [
  { role: 'racerA', letter: 'A' },
  { role: 'racerB', letter: 'B' },
  { role: 'racerC', letter: 'C' },
] as const;

/** AI 初审意见横幅（结论一行 + 详情 + 可选采纳/忽略）。
 *
 *  为什么抽成组件（2026-09-30 用户报障「回看看不到初审意见」）：此前它内联在
 *  「采纳决策」分支里 —— 一旦采纳（suggest 点采纳 / auto 自动采纳 / designate
 *  预决策），初审意见就整块消失，评审关口、产物区都没有它的入口，手机端更是
 *  连阶段回看都没有。初审意见是产出物而非一次性提示。
 *
 *  `onAccept` / `onDismiss` 不传 = 只读（评审/回看关口：采纳已发生，重放这两个
 *  动作无意义）。详情正文走 `race.artifact kind='preJudgeDetail'` 由父级打开。 */
function PreJudgeBanner({
  preJudge,
  onDetail,
  onAccept,
  onDismiss,
  busy = false,
}: {
  preJudge: { strategy: RemoteRaceAdoptStrategy; summary?: string };
  onDetail: () => void;
  onAccept?: () => void;
  onDismiss?: () => void;
  busy?: boolean;
}): JSX.Element {
  const t = useT();
  const stripStyle = { background: 'color-mix(in srgb, var(--accent) 10%, var(--bg-panel))' };
  const summaryNode = (
    <>
      <span className="shrink-0 select-none text-[12px]" aria-hidden>⚡</span>
      <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--ink-soft)' }}>
        <span className="font-medium" style={{ color: 'var(--ink)' }}>{t('racePreJudgeRec')}{t('punctColon')}</span>
        {t(STRATEGY_KEY[preJudge.strategy])}
        {preJudge.summary ? <span style={{ color: 'var(--ink-faint)' }}> · {preJudge.summary}</span> : null}
      </span>
      <ChevronRight size={13} className="shrink-0" style={{ color: 'var(--ink-faint)' }} aria-hidden />
    </>
  );

  // 只读态（定稿评审 / 出方案等待）：无框软底条，整条可点查看初审详情（契约 2 / 49 / 356）。
  if (!onAccept && !onDismiss) {
    return (
      <button
        type="button"
        onClick={onDetail}
        aria-label={t('racePreJudgeDetail')}
        className="flex w-full items-center gap-1.5 rounded-xl px-3 py-2 text-left text-[11.5px] transition active:scale-[0.99]"
        style={stripStyle}
      >
        {summaryNode}
      </button>
    );
  }

  return (
    <div className="flex items-center gap-1.5 rounded-xl px-3 py-2 text-[11.5px]" style={stripStyle}>
      <button
        type="button"
        onClick={onDetail}
        aria-label={t('racePreJudgeDetail')}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left transition active:opacity-75"
      >
        {summaryNode}
      </button>
      {onAccept && (
        <button
          type="button"
          disabled={busy}
          onClick={onAccept}
          className="shrink-0 rounded-lg px-2.5 py-1 text-[10.5px] font-semibold text-white transition active:scale-95 disabled:opacity-40"
          style={{ background: 'var(--accent)' }}
        >
          {t('racePreJudgeAccept')}
        </button>
      )}
      {onDismiss && (
        <button
          type="button"
          disabled={busy}
          onClick={onDismiss}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition active:scale-90 disabled:opacity-40"
          style={{ color: 'var(--ink-faint)' }}
          aria-label={t('close')}
        >
          <X size={12} />
        </button>
      )}
    </div>
  );
}

export default function RaceDecisionCard({
  race,
  onViewArtifact,
  onTune,
}: {
  race: RaceViewModel<string>;
  onViewArtifact: (kind: RemoteRaceArtifactKind, title: string) => void;
  onTune: () => void;
}): JSX.Element | null {
  const t = useT();
  const adoptRace = useRemoteStore((s) => s.adoptRace);
  const reviseRace = useRemoteStore((s) => s.reviseRace);
  const finalizeRace = useRemoteStore((s) => s.finalizeRace);
  const acceptPreJudge = useRemoteStore((s) => s.acceptPreJudge);
  const dismissPreJudge = useRemoteStore((s) => s.dismissPreJudge);
  const revokeRaceAdopt = useRemoteStore((s) => s.revokeRaceAdopt);
  const restartRacePlanning = useRemoteStore((s) => s.restartRacePlanning);
  const rerunRaceJudge = useRemoteStore((s) => s.rerunRaceJudge);
  const loadRaceArtifact = useRemoteStore((s) => s.loadRaceArtifact);
  const showToast = useRemoteStore((s) => s.showToast);
  const planText = useRemoteStore((s) => s.raceArtifacts[`${race.id}:finalPlan`]);

  const [strategy, setStrategy] = useState<RemoteRaceAdoptStrategy | null>(null);
  const [comment, setComment] = useState('');
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [pendingRevise, setPendingRevise] = useState(false);
  const reviseSawRunningRef = useRef(false);
  const latestVersionRef = useRef(race.finalPlanVersion);
  latestVersionRef.current = race.finalPlanVersion;
  const [restartBusy, setRestartBusy] = useState(false);
  const [seenVersion, setSeenVersion] = useState(race.finalPlanVersion);
  const [finalizeConflict, setFinalizeConflict] = useState(false);
  useEffect(() => {
    setFinalizeConflict(false);
  }, [race.id, race.finalPlanVersion]);

  const planScrollRef = useRef<HTMLDivElement | null>(null);
  const [planHasMoreDown, setPlanHasMoreDown] = useState(false);

  const syncPlanScrollFade = useCallback((): void => {
    const el = planScrollRef.current;
    if (!el) {
      setPlanHasMoreDown(false);
      return;
    }
    setPlanHasMoreDown(el.scrollHeight - el.clientHeight - el.scrollTop > 4);
  }, []);

  // AI 初审推荐到达时自动选中推荐策略（用户可改；与桌面 AdoptStep 同行为）。
  const preJudgeStrategy = race.preJudgeRecommendation?.strategy;
  useEffect(() => {
    if (preJudgeStrategy && !strategy) setStrategy(preJudgeStrategy);
  }, [preJudgeStrategy, strategy]);

  // 定稿评审卡：按版本拉取/重拉最终方案正文（含修订中/修订失败保留旧版态，不因 awaitingFinalize=false 漏拉）。
  const showPlanCard = race.stage === 'judging' && race.hasFinalPlan;
  useEffect(() => {
    if (showPlanCard) void loadRaceArtifact(race.id, 'finalPlan');
  }, [race.id, showPlanCard, race.finalPlanVersion, loadRaceArtifact]);
  useEffect(() => {
    if (!showPlanCard || !planText) {
      setPlanHasMoreDown(false);
      return;
    }
    syncPlanScrollFade();
    const el = planScrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => syncPlanScrollFade());
    ro.observe(el);
    return () => ro.disconnect();
  }, [showPlanCard, planText, race.finalPlanVersion, syncPlanScrollFade]);

  // 修订等待态解除：版本号前进（新方案到达）/ 裁判出错 / 赛马被打断。
  // 重新出方案不走本地等待标记：旧方案在主进程即时作废（finalPlan 清空、
  // 版本进位），RPC 回传的投影已回到「裁判出方案」工作窗（awaitingFinalize
  // = false），本评审卡整体卸载、裁判执行过程由裁判角色卡承载。
  const judgeStatus = race.roleViews.judge?.status;
  const judgeMemberStatus = race.roleViews.judge?.memberStatus;
  useEffect(() => {
    if (race.finalPlanVersion !== seenVersion) {
      setSeenVersion(race.finalPlanVersion);
      reviseSawRunningRef.current = false;
      setPendingRevise(false);
    }
  }, [race.finalPlanVersion, seenVersion]);
  useEffect(() => {
    if (pendingRevise && judgeMemberStatus === 'running') {
      reviseSawRunningRef.current = true;
    }
  }, [pendingRevise, judgeMemberStatus]);
  useEffect(() => {
    if (!pendingRevise) return;
    if (
      judgeStatus === 'error' ||
      race.interrupted ||
      Boolean(race.error) ||
      (reviseSawRunningRef.current && (judgeMemberStatus === 'stopped' || judgeMemberStatus === 'finished'))
    ) {
      reviseSawRunningRef.current = false;
      setPendingRevise(false);
    }
  }, [pendingRevise, judgeStatus, judgeMemberStatus, race.interrupted, race.error]);

  const surface = resolveRaceSurfaceActions(race, { platform: 'mobile' });

  const submitRestartPlanning = async (): Promise<void> => {
    if (restartBusy) return;
    setRestartBusy(true);
    const ok = await restartRacePlanning(race.id);
    setRestartBusy(false);
    if (!ok) showToast(t('raceDecisionError'));
  };

  const { armed: restartArmed, trigger: triggerRestart } = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode: surface.stageBody.restartPlanningConfirmMode,
    resetKey: `${race.id}:${race.stage}:${race.interrupted ? 1 : 0}`,
    disabled: sending || !surface.stageBody.canRestartPlanning,
    busy: restartBusy,
    onConfirm: submitRestartPlanning,
  });

  if (race.stage !== 'judging' || race.interrupted) return null;
  // AI 初审评审中**不再另起顶部等待卡**（2026-10-27 用户裁决）：执行过程统一由
  // `裁决与实施` 区的 preJudge 角色卡承载（实时活动行 + 点开 RaceLaneSheet 完整流），
  // 决策卡只负责「需要人拍板」的关口，避免同屏两张卡播同一会话。
  if (race.preJudgeReviewing) return null;

  // ④a 采纳决策
  if (surface.stageBody.canAdopt) {
    const letters = RACER_LETTERS.filter((r) => !!race.roles[r.role] && !race.eliminated.includes(r.role)).map((r) => r.letter);
    const strategies: RemoteRaceAdoptStrategy[] = [
      ...letters.map((l) => `adopt${l}` as RemoteRaceAdoptStrategy),
      ...letters.map((l) => `prefer${l}` as RemoteRaceAdoptStrategy),
    ];
    const submitAdopt = async (): Promise<void> => {
      if (!strategy || sending) return;
      setSending(true);
      const ok = await adoptRace(race.id, strategy, comment.trim() || undefined);
      setSending(false);
      if (!ok) showToast(t('raceDecisionError'));
    };
    const submitAcceptPreJudge = async (): Promise<void> => {
      if (sending) return;
      setSending(true);
      const ok = await acceptPreJudge(race.id);
      setSending(false);
      if (!ok) showToast(t('raceDecisionError'));
    };
    const submitDismissPreJudge = async (): Promise<void> => {
      if (sending) return;
      setSending(true);
      const ok = await dismissPreJudge(race.id);
      setSending(false);
      if (!ok) showToast(t('raceDecisionError'));
    };
    const preJudge = race.preJudgeRecommendation;
    return (
      <>
        {/* AI 初审推荐外提至卡片上方（与桌面 AdoptStep 同构，去卡内套框） */}
        {preJudge && (
          <div className="mb-2">
            <PreJudgeBanner
              preJudge={preJudge}
              onDetail={() => onViewArtifact('preJudgeDetail', t('racePreJudgeDetail'))}
              onAccept={() => void submitAcceptPreJudge()}
              onDismiss={() => void submitDismissPreJudge()}
              busy={sending}
            />
          </div>
        )}
        <div className="mb-3 rounded-2xl px-3.5 py-3" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
          {race.designateFallbackReason === 'eliminated' && (
            <div
              className="mb-2.5 truncate rounded-xl bg-bg-input px-2.5 py-1.5 text-[11px] leading-snug text-ink-soft"
              title={t('raceDesignateFallbackEliminated')}
            >
              {t('raceDesignateFallbackEliminated')}
            </div>
          )}
          <div className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>{t('raceDecisionTitle')}</div>
          <div className="mt-0.5 text-[11px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>{t('raceDecisionDesc')}</div>

          <div className="mt-2.5 grid grid-cols-2 gap-1.5">
            {strategies.map((st) => {
              const selected = strategy === st;
              return (
                <button
                  key={st}
                  type="button"
                  onClick={() => setStrategy(st)}
                  className={`rounded-xl px-2.5 py-2 text-[12px] transition ${selected ? 'font-semibold' : ''}`}
                  style={{
                    border: `1px solid ${selected ? 'color-mix(in srgb, var(--accent) 45%, transparent)' : 'transparent'}`,
                    background: selected
                      ? 'color-mix(in srgb, var(--accent) 12%, var(--bg-panel))'
                      : 'color-mix(in srgb, var(--bg-hover) 80%, var(--bg-panel))',
                    color: selected ? 'var(--accent)' : 'var(--ink-soft)',
                  }}
                >
                  {t(STRATEGY_KEY[st])}
                </button>
              );
            })}
          </div>
          <textarea
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            rows={2}
            placeholder={t('raceDecisionCommentPh')}
            className="no-scrollbar mt-2.5 w-full resize-none rounded-xl px-3 py-2 text-[12.5px] leading-snug outline-none transition placeholder:text-ink-faint focus:ring-1 focus:ring-accent/40"
            style={{ background: 'color-mix(in srgb, var(--bg-hover) 80%, var(--bg-panel))', color: 'var(--ink)' }}
          />
          <button
            type="button"
            disabled={!strategy || sending}
            onClick={() => void submitAdopt()}
            className="mt-2.5 flex h-9 w-full items-center justify-center gap-1.5 rounded-xl text-[13px] font-semibold text-white transition active:scale-[0.99] disabled:opacity-40"
            style={{ background: 'var(--accent)' }}
          >
            {sending && <BrandSpinner size={13} color="#fff" />}
            {t('raceDecisionSubmit')}
          </button>

          {/* 次级操作：无边框幽灵按钮行（契约 14 / 94） */}
          <div className="mt-1.5 flex items-center justify-center gap-2">
            {surface.stageBody.canRestartPlanning && (
              <>
                <button
                  type="button"
                  disabled={sending || restartBusy}
                  onClick={() => triggerRestart()}
                  className="flex h-8 items-center justify-center gap-1 rounded-lg px-2.5 text-[11.5px] font-medium transition active:scale-[0.98] active:bg-bg-hover disabled:opacity-40"
                  style={
                    restartArmed
                      ? { background: 'var(--err)', color: '#fff' }
                      : { color: 'var(--warn)' }
                  }
                >
                  {restartBusy ? <BrandSpinner size={12} color={restartArmed ? '#fff' : undefined} /> : <RotateCcw size={12} />}
                  {restartArmed ? t('raceRestartPlanningArmed') : t('raceRestartPlanning')}
                </button>
                <span className="select-none text-[11px]" style={{ color: 'var(--line)' }} aria-hidden>·</span>
              </>
            )}
            <button
              type="button"
              disabled={sending}
              onClick={onTune}
              className="flex h-8 items-center justify-center gap-1 rounded-lg px-2.5 text-[11.5px] transition active:scale-[0.98] active:bg-bg-hover disabled:opacity-40"
              style={{ color: 'var(--ink-faint)' }}
            >
              <SlidersHorizontal size={12} /> {t('raceTuneAdjust')}
            </button>
          </div>
        </div>
      </>
    );
  }

  // ④c 方案评审：批注修订循环 + 定稿
  if (surface.stageBody.canFinalize || surface.stageBody.canRevise) {
    const submitRevise = async (): Promise<void> => {
      const annotation = note.trim();
      if (!annotation || sending) return;
      const versionBefore = race.finalPlanVersion;
      setSending(true);
      const ok = await reviseRace(race.id, annotation);
      setSending(false);
      if (!ok) {
        showToast(t('raceDecisionError'));
        return;
      }
      setNote('');
      const latest = useRemoteStore.getState().raceViewModels?.[race.id];
      const alreadySettled =
        latestVersionRef.current !== versionBefore ||
        Boolean(
          latest &&
            (latest.finalPlanVersion !== versionBefore ||
              latest.interrupted ||
              Boolean(latest.error) ||
              latest.roleViews.judge?.status === 'error' ||
              latest.roleViews.judge?.memberStatus === 'finished'),
        );
      reviseSawRunningRef.current = latest?.roleViews.judge?.memberStatus === 'running';
      if (!alreadySettled) {
        setPendingRevise(true);
      }
    };
    const submitFinalize = async (forceConcurrentWrite = false): Promise<void> => {
      if (sending) return;
      setSending(true);
      const ok = forceConcurrentWrite
        ? await finalizeRace(race.id, { forceConcurrentWrite: true })
        : await finalizeRace(race.id);
      setSending(false);
      if (ok) {
        setFinalizeConflict(false);
      } else {
        const conflict = useRemoteStore.getState().raceLastCwdConflict;
        if (conflict?.raceId === race.id && conflict.action === 'finalize') {
          setFinalizeConflict(true);
        } else {
          showToast(t('raceDecisionError'));
        }
      }
    };
    // 重新出方案：按既定策略白纸重出（旧方案主进程即时作废、新方案 v+1 落盘）。
    const submitRerunJudge = async (): Promise<void> => {
      if (sending) return;
      setSending(true);
      const ok = await rerunRaceJudge(race.id);
      setSending(false);
      if (!ok) {
        showToast(t('raceDecisionError'));
      }
    };
    const hasNote = note.trim().length > 0;
    const planMaskStyle = planHasMoreDown
      ? {
          WebkitMaskImage: 'linear-gradient(to bottom, #000 calc(100% - 28px), transparent 100%)',
          maskImage: 'linear-gradient(to bottom, #000 calc(100% - 28px), transparent 100%)',
        }
      : undefined;
    return (
      <>
        {/* AI 初审意见（只读）外提至方案卡上方（与桌面 JudgePanel 同构，契约 281）：
            独立无框软底条，整条点按打开初审详情，不再在方案卡内套边框盒。 */}
        {race.preJudgeRecommendation && (
          <div className="mb-2">
            <PreJudgeBanner
              preJudge={race.preJudgeRecommendation}
              onDetail={() => onViewArtifact('preJudgeDetail', t('racePreJudgeDetail'))}
            />
          </div>
        )}
        <div className="mb-3 rounded-2xl px-3.5 py-3" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
          <div className="flex items-baseline gap-1.5">
            <span className="shrink-0 text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>{t('raceFinalPlanTitle')}</span>
            <span
              className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px]"
              style={{ background: 'var(--bg-hover)', color: 'var(--ink-soft)' }}
            >
              v{race.finalPlanVersion}
            </span>
            {race.adoptStrategy && (
              <span className="min-w-0 flex-1 truncate text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                {t('raceStrategyLabel', { strategy: t(STRATEGY_KEY[race.adoptStrategy]) })}
              </span>
            )}
            <button
              type="button"
              onClick={() => onViewArtifact('finalPlan', t('raceFinalPlanTitle'))}
              className="ml-auto flex h-7 w-7 shrink-0 self-center items-center justify-center rounded-lg transition active:scale-90 active:bg-bg-hover"
              style={{ color: 'var(--ink-faint)' }}
              aria-label={t('raceFinalPlanTitle')}
            >
              <Maximize2 size={13} />
            </button>
          </div>

          <div
            ref={planScrollRef}
            onScroll={syncPlanScrollFade}
            className="no-scrollbar mt-2.5 max-h-60 overflow-y-auto overscroll-contain"
            style={planMaskStyle}
          >
            {planText ? (
              // 走唯一渲染壳（归一在壳内），直接平铺在卡片底色上（去白底嵌套框，契约 2 / 53 / 66）。
              <MdShell text={planText} className="md-body text-[12.5px] leading-relaxed" />
            ) : (
              <div className="flex justify-center py-4">
                <BrandSpinner size={16} color="var(--accent)" />
              </div>
            )}
          </div>

          {race.lastAnnotation && !pendingRevise && (
            <div
              className="mt-2.5 border-l-2 pl-2.5 text-[11.5px] leading-relaxed"
              style={{ borderColor: 'var(--warn)', color: 'var(--ink-soft)' }}
            >
              {race.lastAnnotation}
            </div>
          )}

          {pendingRevise ? (
            <div className="mt-2.5 flex items-center justify-center gap-1.5 py-1 text-[12px]" style={{ color: 'var(--ink-soft)' }}>
              <BrandSpinner size={13} color="var(--accent)" /> {t('raceRevising')}
            </div>
          ) : (
            <>
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                rows={2}
                placeholder={t('raceAnnotatePh')}
                className="no-scrollbar mt-3 w-full resize-none rounded-xl px-3 py-2 text-[12.5px] leading-snug outline-none transition placeholder:text-ink-faint focus:ring-1 focus:ring-accent/40"
                style={{ background: 'color-mix(in srgb, var(--bg-hover) 80%, var(--bg-panel))', color: 'var(--ink)' }}
              />
              {/* 主按钮单槽态切换：有批注文字 → 提交批注修订；空输入 → 定稿并执行 */}
              <button
                type="button"
                disabled={sending}
                onClick={() => void (hasNote ? submitRevise() : submitFinalize(false))}
                className="mt-2.5 flex h-9 w-full items-center justify-center gap-1.5 rounded-xl text-[13px] font-semibold text-white transition active:scale-[0.99] disabled:opacity-40"
                style={{ background: 'var(--accent)' }}
              >
                {sending ? (
                  <BrandSpinner size={13} color="#fff" />
                ) : hasNote ? (
                  <PenLine size={13} />
                ) : (
                  <Check size={14} />
                )}
                {hasNote ? t('raceReviseSubmit') : t('raceFinalizeSubmit')}
              </button>
              {finalizeConflict && (
                <MobileCwdConflictNotice
                  busy={sending}
                  onWait={() => setFinalizeConflict(false)}
                  onProceed={() => void submitFinalize(true)}
                />
              )}
              {/* 次级操作：无边框幽灵按钮行（契约 14 / 94 / 352） */}
              <div className="mt-1.5 flex items-center justify-center gap-2">
                {surface.stageBody.canRerunJudge && (
                  <>
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => void submitRerunJudge()}
                      className="flex h-8 items-center justify-center gap-1 rounded-lg px-2.5 text-[11.5px] transition active:scale-[0.98] active:bg-bg-hover disabled:opacity-40"
                      style={{ color: 'var(--ink-faint)' }}
                    >
                      <RefreshCw size={12} /> {t('raceRerunJudge')}
                    </button>
                    <span className="select-none text-[11px]" style={{ color: 'var(--line)' }} aria-hidden>·</span>
                  </>
                )}
                <button
                  type="button"
                  disabled={sending}
                  onClick={onTune}
                  className="flex h-8 items-center justify-center gap-1 rounded-lg px-2.5 text-[11.5px] transition active:scale-[0.98] active:bg-bg-hover disabled:opacity-40"
                  style={{ color: 'var(--ink-faint)' }}
                >
                  <SlidersHorizontal size={12} /> {t('raceTuneAdjust')}
                </button>
              </div>
            </>
          )}
        </div>
      </>
    );
  }

  // 已采纳待出稿窗口（裁判回合进行中）：执行过程由 `裁判` 角色卡承载（不重播流式输出），
  // 保留初审意见横幅，并在非 auto/designate 模式下提供单行「重选策略」反悔出口。
  if (race.adoptStrategy && !race.hasFinalPlan) {
    const canRevoke = surface.stageBody.canRevokeAdopt;
    if (!race.preJudgeRecommendation && !canRevoke) return null;
    const submitRevokeAdopt = async (): Promise<void> => {
      if (sending) return;
      setSending(true);
      const ok = await revokeRaceAdopt(race.id);
      setSending(false);
      if (!ok) showToast(t('raceDecisionError'));
    };
    return (
      <>
        {race.preJudgeRecommendation && (
          <div className="mb-2">
            <PreJudgeBanner
              preJudge={race.preJudgeRecommendation}
              onDetail={() => onViewArtifact('preJudgeDetail', t('racePreJudgeDetail'))}
            />
          </div>
        )}
        {canRevoke && (
          <div
            className="mb-3 flex items-center justify-between gap-2 rounded-2xl px-3.5 py-2 text-[12px]"
            style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}
          >
            <span className="min-w-0 truncate" style={{ color: 'var(--ink-soft)' }}>
              {t('raceStrategyLabel', { strategy: t(STRATEGY_KEY[race.adoptStrategy]) })}
            </span>
            <button
              type="button"
              disabled={sending}
              onClick={() => void submitRevokeAdopt()}
              className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-medium transition active:scale-95 active:bg-bg-hover disabled:opacity-40"
              style={{ color: 'var(--ink-soft)' }}
            >
              {sending ? <BrandSpinner size={12} color="var(--accent)" /> : <Undo2 size={12} />}
              {t('raceRevokeAdopt')}
            </button>
          </div>
        )}
      </>
    );
  }
  return null;
}
