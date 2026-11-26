/**
 * RaceM3Controls — 桌面端 M3 赛马交互控件组件集：
 *  - ReopenRoundStepper / ReopenActionBar（§4.1b 未交付追加续修 / 换执行者续修）
 *  - CwdWriteConflictStrip（§4.3B 同工作区并发写盘轻量确认）
 *  - BuilderHandoverBar（§4.2 换执行者改动保留交接 vs 清空回退）
 *  - MidRacePreJudgeBar（§4.3C 赛中总控切换 AI 初审策略）
 *  - HostRaceLockBanner（§4.3A 宿主 Composer 锁定条 + 跳转执行者介入 / 临时解锁）
 *  - ComposerRaceHistoryMenu（§4.4 宿主赛马历史下拉列表 + 复用配置重赛）
 */

import { useState, type ReactNode } from 'react';
import { AlertTriangle, ArrowRight, CopyPlus, Lock, Minus, Plus, RotateCcw, Unlock } from 'lucide-react';

import {
  DEFAULT_REOPEN_ADD_ROUNDS,
  RACER_ROLES,
  REOPEN_MAX_ROUNDS,
  REOPEN_MIN_ROUNDS,
  type RaceAdoptStrategy,
  type RacePreJudgeMode,
  type RaceRole,
  type RaceStage,
  type RaceSteerableRole,
} from '@shared/race';
import { RACE_PRE_JUDGE_MODES } from '@shared/raceSettings';
import type { RaceViewModel } from '@shared/raceViewModel';
import {
  availableDesignateStrategies,
  buildRaceCloneSource,
  isRaceCwdConflictError,
  resolveRaceHistoryOutcomeKey,
  stepReopenRounds,
  type BuilderHandoverMode,
  type RaceBuilderSwapRollbackState,
  type RaceCloneSource,
} from '@shared/raceM3Ui';
import { BrandSpinner } from '../brand';
import { RaceHorse } from '../RaceHorse';
import { DropdownItem } from '../composer/ComposerBars';
import { Tip } from '../Tip';
import { adoptStrategyLabel, raceStageKey, useT } from '../../i18n';
import { useRaceStore } from '../../store/raceStore';
import { showToast } from '../../store/toastStore';

export function CwdWriteConflictStrip({
  busy = false,
  onWait,
  onProceed,
}: {
  busy?: boolean;
  onWait: () => void;
  onProceed: () => void;
}): JSX.Element {
  const t = useT();
  return (
    <div
      data-testid="race-cwd-conflict-strip"
      className="mt-2 rounded-xl border border-warn/40 bg-warn/10 px-3 py-2.5 text-[12px]"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warn" />
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-ink">{t('raceCwdConflictTitle')}</div>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-soft">{t('raceCwdConflictDesc')}</p>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={onWait}
          className="rounded-lg border border-line bg-bg-input px-2.5 py-1 text-[11.5px] font-medium text-ink transition hover:bg-bg-hover disabled:opacity-40"
        >
          {t('raceCwdConflictWait')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onProceed}
          className="rounded-lg bg-warn px-2.5 py-1 text-[11.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
        >
          {t('raceCwdConflictProceed')}
        </button>
      </div>
    </div>
  );
}

export function ReopenRoundStepper({
  rounds,
  onChange,
  disabled = false,
}: {
  rounds: number;
  onChange: (rounds: number) => void;
  disabled?: boolean;
}): JSX.Element {
  const t = useT();
  return (
    <div className="inline-flex items-center gap-1 rounded-lg border border-line bg-bg-input px-1.5 py-0.5">
      <button
        type="button"
        disabled={disabled || rounds <= REOPEN_MIN_ROUNDS}
        aria-label={`${t('raceReopenStepperLabel')} -`}
        onClick={() => onChange(stepReopenRounds(rounds, -1))}
        className="flex h-5 w-5 items-center justify-center rounded text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
      >
        <Minus size={11} />
      </button>
      <span
        data-testid="race-reopen-rounds-value"
        className="min-w-5 text-center font-mono text-[11.5px] font-semibold text-ink"
      >
        {rounds}
      </span>
      <button
        type="button"
        disabled={disabled || rounds >= REOPEN_MAX_ROUNDS}
        aria-label={`${t('raceReopenStepperLabel')} +`}
        onClick={() => onChange(stepReopenRounds(rounds, 1))}
        className="flex h-5 w-5 items-center justify-center rounded text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
      >
        <Plus size={11} />
      </button>
    </div>
  );
}

export function ReopenActionBar({
  raceId,
  onSwapBuilder,
  trailing,
}: {
  raceId: string;
  onSwapBuilder: (rounds: number) => void;
  trailing?: ReactNode;
}): JSX.Element {
  const t = useT();
  const reopen = useRaceStore((s) => s.reopen);
  const [rounds, setRounds] = useState(DEFAULT_REOPEN_ADD_ROUNDS);
  const [submitting, setSubmitting] = useState(false);
  const [conflictOpen, setConflictOpen] = useState(false);

  const submitReopen = async (forceConcurrentWrite = false): Promise<void> => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await reopen(raceId, {
        addRounds: rounds,
        ...(forceConcurrentWrite ? { forceConcurrentWrite: true } : {}),
      });
      setConflictOpen(false);
    } catch (err) {
      if (isRaceCwdConflictError(err)) {
        setConflictOpen(true);
      } else {
        showToast({ message: err instanceof Error ? err.message : t('raceReopenError') });
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex w-full flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11.5px] text-ink-soft">{t('raceReopenStepperLabel')}</span>
        <ReopenRoundStepper rounds={rounds} onChange={setRounds} disabled={submitting} />
        <button
          type="button"
          disabled={submitting}
          onClick={() => void submitReopen(false)}
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
        >
          {submitting ? <BrandSpinner size={12} color="#fff" /> : <RotateCcw size={12} />}
          {t('raceReopenResumeBtn', { n: rounds })}
        </button>
        <button
          type="button"
          disabled={submitting}
          onClick={() => onSwapBuilder(rounds)}
          className="rounded-lg border border-line bg-bg-input px-2.5 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
        >
          {t('raceReopenSwapBuilderBtn')}
        </button>
        {trailing}
      </div>
      {conflictOpen && (
        <CwdWriteConflictStrip
          busy={submitting}
          onWait={() => setConflictOpen(false)}
          onProceed={() => void submitReopen(true)}
        />
      )}
    </div>
  );
}

export function BuilderHandoverBar({
  state,
  mode,
  onModeChange,
}: {
  state: RaceBuilderSwapRollbackState;
  mode: BuilderHandoverMode;
  onModeChange: (mode: BuilderHandoverMode) => void;
}): JSX.Element | null {
  const t = useT();
  if (!state.visible) return null;
  const shownFiles = state.files.slice(0, 5);
  const restCount = Math.max(0, state.fileCount - shownFiles.length);
  return (
    <div
      data-testid="race-builder-handover-bar"
      className="mt-3 rounded-xl border border-line bg-bg-panel/70 px-3 py-2.5 text-[12px]"
    >
      <div className="font-semibold text-ink">{t('raceSwapHandoverTitle', { n: state.fileCount })}</div>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => onModeChange('keep')}
          className={`rounded-lg border px-2.5 py-1.5 text-left text-[11.5px] transition ${
            mode === 'keep'
              ? 'border-accent bg-accent-soft font-semibold text-accent'
              : 'border-line bg-bg-input text-ink-soft hover:bg-bg-hover hover:text-ink'
          }`}
        >
          {t('raceSwapKeepChanges')}
        </button>
        <button
          type="button"
          disabled={!state.canRollback}
          title={!state.canRollback ? state.unavailableReason : t('raceSwapRevertHint')}
          onClick={() => onModeChange('revert')}
          className={`rounded-lg border px-2.5 py-1.5 text-left text-[11.5px] transition disabled:cursor-not-allowed disabled:opacity-45 ${
            mode === 'revert'
              ? 'border-warn bg-warn/10 font-semibold text-warn'
              : 'border-line bg-bg-input text-ink-soft hover:bg-bg-hover hover:text-ink'
          }`}
        >
          {t('raceSwapRevertChanges')}
        </button>
      </div>
      <p className="mt-1.5 text-[11px] text-ink-faint">
        {!state.canRollback && state.unavailableReason ? state.unavailableReason : t('raceSwapRevertHint')}
      </p>
      {shownFiles.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1.5 font-mono text-[10.5px] text-ink-soft">
          {shownFiles.map((f) => (
            <span key={f} className="rounded bg-bg-input px-1.5 py-0.5">
              {f}
            </span>
          ))}
          {restCount > 0 && <span className="self-center text-ink-faint">{t('raceSwapMoreFiles', { n: restCount })}</span>}
        </div>
      )}
    </div>
  );
}

export function MidRacePreJudgeBar({
  mode,
  designateStrategy,
  designateComment,
  hasRacerC,
  eliminated,
  onModeChange,
  onStrategyChange,
  onCommentChange,
}: {
  mode: RacePreJudgeMode;
  designateStrategy?: RaceAdoptStrategy;
  designateComment: string;
  hasRacerC: boolean;
  eliminated?: readonly RaceRole[];
  onModeChange: (mode: RacePreJudgeMode) => void;
  onStrategyChange: (strategy: RaceAdoptStrategy) => void;
  onCommentChange: (comment: string) => void;
}): JSX.Element {
  const t = useT();
  const allowedStrategies = availableDesignateStrategies(hasRacerC, eliminated);
  return (
    <div
      data-testid="race-mid-prejudge-bar"
      className="mb-3 rounded-xl border border-line bg-bg-panel/60 px-3 py-2.5 text-[12px]"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[11.5px] font-medium text-ink-soft">{t('raceMidPreJudgeLabel')}</span>
        <div className="flex rounded-lg border border-line bg-bg-input p-0.5">
          {RACE_PRE_JUDGE_MODES.map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => onModeChange(m)}
              className={`rounded-md px-2 py-0.5 text-[11px] transition ${
                mode === m ? 'bg-accent font-semibold text-white' : 'text-ink-soft hover:text-ink'
              }`}
            >
              {t(`racePreJudgeMode_${m}`)}
            </button>
          ))}
        </div>
      </div>
      {mode === 'designate' && (
        <div className="mt-2 space-y-1.5 border-t border-line/60 pt-2">
          <div className="flex flex-wrap gap-1.5">
            {allowedStrategies.map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => onStrategyChange(st)}
                className={`rounded-lg border px-2 py-1 text-[11px] transition ${
                  designateStrategy === st
                    ? 'border-accent bg-accent-soft font-semibold text-accent'
                    : 'border-line bg-bg-input text-ink-soft hover:text-ink'
                }`}
              >
                {adoptStrategyLabel(t, st)}
              </button>
            ))}
          </div>
          <input
            type="text"
            value={designateComment}
            onChange={(e) => onCommentChange(e.target.value)}
            placeholder={t('raceDesignateCommentPlaceholder')}
            className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1 text-[11.5px] text-ink outline-none placeholder:text-ink-faint focus:border-accent"
          />
        </div>
      )}
    </div>
  );
}

export function HostRaceLockBanner({
  raceId,
  stage,
  targetRole,
  hasRacerC,
  onUnlockOnce,
}: {
  raceId: string;
  stage: RaceStage;
  targetRole: RaceSteerableRole;
  hasRacerC: boolean;
  onUnlockOnce: () => void;
}): JSX.Element {
  const t = useT();
  const openRaceIntervention = useRaceStore((s) => s.openRaceIntervention);
  const stageLabel = t(raceStageKey(stage, hasRacerC));
  return (
    <div
      data-testid="host-race-lock-banner"
      className="mx-3 mb-1.5 flex flex-wrap items-center gap-2 rounded-xl border border-warn/35 bg-warn/10 px-2.5 py-1.5 text-[11.5px]"
    >
      <Lock size={12} className="shrink-0 text-warn" />
      <span className="min-w-0 flex-1 text-ink-soft">{t('raceHostLockBanner', { stage: stageLabel })}</span>
      <button
        type="button"
        onClick={() => openRaceIntervention(raceId, targetRole)}
        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-accent px-2 py-0.5 text-[11px] font-semibold text-white transition hover:opacity-90"
      >
        <span>{targetRole === 'auditor' ? t('raceHostLockGoAuditor') : t('raceHostLockGoBuilder')}</span>
        <ArrowRight size={11} />
      </button>
      <button
        type="button"
        onClick={onUnlockOnce}
        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-line bg-bg-input px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
      >
        <Unlock size={10} />
        <span>{t('raceHostLockUnlockOnce')}</span>
      </button>
    </div>
  );
}

export function ComposerRaceHistoryMenu({
  unfinished,
  doneOnes,
  onOpenRace,
  onOpenSetup,
  onClose,
}: {
  unfinished: RaceViewModel[];
  doneOnes: RaceViewModel[];
  onOpenRace: (raceId: string) => void;
  onOpenSetup: (clone?: RaceCloneSource) => void;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const hasActive = unfinished.length > 0;
  return (
    <>
      <div className="px-3 pb-1 pt-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">
        {t('composerRaceMenu')}
      </div>
      {unfinished.map((r) => (
        <DropdownItem
          key={r.id}
          active
          onClick={() => {
            onClose();
            onOpenRace(r.id);
          }}
        >
          <span className="flex min-w-0 max-w-60 items-center gap-2">
            <RaceHorse size={12} className="shrink-0 text-accent" />
            <span className="min-w-0 flex-1 truncate">{r.prompt}</span>
            <span className="shrink-0 text-[10px] text-accent">
              {t(raceStageKey(r.stage, RACER_ROLES.length > 2 && Boolean(r.roles?.racerC)))}
            </span>
          </span>
        </DropdownItem>
      ))}
      <div className="max-h-60 overflow-y-auto">
        {doneOnes.map((r) => (
          <div key={r.id} className="flex items-center pr-1.5 hover:bg-bg-hover">
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenRace(r.id);
              }}
              className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-left text-ui text-ink"
            >
              <RaceHorse size={12} className="shrink-0 text-ink-faint" />
              <span className="min-w-0 max-w-44 flex-1 truncate">{r.prompt}</span>
              <span className="shrink-0 text-[10px] text-ink-faint">{t(resolveRaceHistoryOutcomeKey(r))}</span>
            </button>
            <Tip content={hasActive ? t('raceHostActiveNoNewTip') : t('raceCloneConfigTip')}>
              <button
                type="button"
                disabled={hasActive}
                aria-label={t('raceCloneConfigTip')}
                onClick={() => {
                  if (hasActive) return;
                  onClose();
                  onOpenSetup(buildRaceCloneSource(r));
                }}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-panel hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
              >
                <CopyPlus size={12} />
              </button>
            </Tip>
          </div>
        ))}
      </div>
      {!hasActive && (
        <DropdownItem
          active={false}
          onClick={() => {
            onClose();
            onOpenSetup();
          }}
        >
          {t('composerNewRace')}
        </DropdownItem>
      )}
    </>
  );
}
