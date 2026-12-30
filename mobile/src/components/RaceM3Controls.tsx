/**
 * RaceM3Controls — 手机端 M3 赛马交互控件集：
 *  - MobileCwdConflictNotice（§4.3B 同工作区并发写盘确认条）
 *  - MobileReopenRoundStepper（§4.1b 追加续修轮数步进器 1..10）
 *  - MobileBuilderHandoverBar（§4.2 换执行者交接 vs 清空回退 + CollapsibleGroup 文件清单 ≤ 6）
 *  - MobileMidRacePreJudgeBar（§4.3C 总控档 AI 初审策略切换条）
 *  - MobileHostRaceLockBanner（§4.3A 宿主 Composer 锁定条）
 *  - MobileRaceMenuRows（§4.4 + 菜单宿主赛马列表 + 克隆按钮 + 单活跃守卫）
 */

import { useState } from 'react';
import { AlertTriangle, ArrowUpRight, CopyPlus, Lock, Minus, Plus } from 'lucide-react';

import {
  REOPEN_MAX_ROUNDS,
  REOPEN_MIN_ROUNDS,
  type RaceAdoptStrategy,
  type RacePreJudgeMode,
  type RaceRole,
} from '@shared/race';
import { RACE_PRE_JUDGE_MODES } from '@shared/raceSettings';
import type { RaceViewModel } from '@shared/raceViewModel';
import {
  availableDesignateStrategies,
  buildRaceCloneSource,
  resolveRaceHistoryOutcomeKey,
  stepReopenRounds,
  type BuilderHandoverMode,
  type RaceBuilderSwapRollbackState,
  type RaceCloneSource,
} from '@shared/raceM3Ui';
import { haptics } from '../services/haptics';
import { useT } from '../i18n';
import { CollapsibleGroup } from './HomeCreateSheets';
import { RaceHorse } from './RaceHorse';
import { Segmented } from './Segmented';
import { MobileSelect, type SelectOption } from './SelectSheet';

const MOBILE_PRE_JUDGE_KEY: Record<RacePreJudgeMode, 'raceFirePreJudgeOff' | 'raceFirePreJudgeSuggest' | 'raceFirePreJudgeAuto' | 'raceFirePreJudgeDesignate'> = {
  off: 'raceFirePreJudgeOff',
  suggest: 'raceFirePreJudgeSuggest',
  auto: 'raceFirePreJudgeAuto',
  designate: 'raceFirePreJudgeDesignate',
};

const MOBILE_ADOPT_KEY: Record<
  RaceAdoptStrategy,
  | 'raceAdoptAdoptA'
  | 'raceAdoptAdoptB'
  | 'raceAdoptAdoptC'
  | 'raceAdoptAdoptSource'
  | 'raceAdoptPreferA'
  | 'raceAdoptPreferB'
  | 'raceAdoptPreferC'
  | 'raceAdoptPreferSource'
> = {
  adoptA: 'raceAdoptAdoptA',
  adoptB: 'raceAdoptAdoptB',
  adoptC: 'raceAdoptAdoptC',
  adoptSource: 'raceAdoptAdoptSource',
  preferA: 'raceAdoptPreferA',
  preferB: 'raceAdoptPreferB',
  preferC: 'raceAdoptPreferC',
  preferSource: 'raceAdoptPreferSource',
};

export function MobileCwdConflictNotice({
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
      data-testid="mobile-race-cwd-conflict"
      className="mt-2 rounded-xl px-3 py-2.5 text-[11.5px]"
      style={{
        border: '1px solid color-mix(in srgb, var(--warn) 40%, transparent)',
        background: 'color-mix(in srgb, var(--warn) 10%, var(--bg-panel))',
      }}
    >
      <div className="flex items-start gap-1.5">
        <AlertTriangle size={13} className="mt-0.5 shrink-0" style={{ color: 'var(--warn)' }} />
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-ink">{t('raceCwdConflictTitle')}</div>
          <p className="mt-0.5 leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
            {t('raceCwdConflictDesc')}
          </p>
        </div>
      </div>
      <div className="mt-2 flex flex-col gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={onWait}
          className="flex h-8 w-full items-center justify-center rounded-lg px-2.5 text-[11.5px] font-medium transition active:scale-[0.98] disabled:opacity-40"
          style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
        >
          {t('raceCwdConflictWait')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onProceed}
          className="flex h-8 w-full items-center justify-center rounded-lg px-2.5 text-[11.5px] font-semibold text-white transition active:scale-[0.98] disabled:opacity-40"
          style={{ background: 'var(--warn)' }}
        >
          {t('raceCwdConflictProceed')}
        </button>
      </div>
    </div>
  );
}

export function MobileReopenRoundStepper({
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
    <div
      className="inline-flex shrink-0 items-center gap-1 rounded-xl px-1 py-0.5"
      style={{ background: 'var(--bg-input)' }}
    >
      <button
        type="button"
        disabled={disabled || rounds <= REOPEN_MIN_ROUNDS}
        aria-label={`${t('raceReopenStepperLabel')} -`}
        onClick={() => {
          haptics.impact('light');
          onChange(stepReopenRounds(rounds, -1));
        }}
        className="flex h-6 w-6 items-center justify-center rounded-lg text-ink-soft transition active:scale-90 disabled:opacity-30"
      >
        <Minus size={12} />
      </button>
      <span
        data-testid="mobile-reopen-rounds-value"
        className="min-w-5 text-center font-mono text-[12px] font-semibold text-ink"
      >
        {rounds}
      </span>
      <button
        type="button"
        disabled={disabled || rounds >= REOPEN_MAX_ROUNDS}
        aria-label={`${t('raceReopenStepperLabel')} +`}
        onClick={() => {
          haptics.impact('light');
          onChange(stepReopenRounds(rounds, 1));
        }}
        className="flex h-6 w-6 items-center justify-center rounded-lg text-ink-soft transition active:scale-90 disabled:opacity-30"
      >
        <Plus size={12} />
      </button>
    </div>
  );
}

export function MobileBuilderHandoverBar({
  state,
  mode,
  onModeChange,
  disabled = false,
}: {
  state: RaceBuilderSwapRollbackState;
  mode: BuilderHandoverMode;
  onModeChange: (mode: BuilderHandoverMode) => void;
  disabled?: boolean;
}): JSX.Element | null {
  const t = useT();
  const [filesOpen, setFilesOpen] = useState(false);
  if (!state.visible) return null;
  const cappedFiles = state.files.slice(0, 6);
  const moreCount = Math.max(0, state.fileCount - cappedFiles.length);
  return (
    <div
      data-testid="mobile-race-builder-handover"
      className="mt-3 rounded-2xl bg-bg-panel/75 px-3 py-2.5 text-[11.5px]"
    >
      <div className="font-medium text-ink">{t('raceSwapHandoverTitle', { n: state.fileCount })}</div>
      <div className="mt-2 grid grid-cols-2 gap-1.5">
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            if (disabled) return;
            haptics.impact('light');
            onModeChange('keep');
          }}
          className="rounded-xl px-2 py-1.5 text-left text-[11px] transition active:scale-[0.98] disabled:opacity-45"
          style={
            mode === 'keep'
              ? { background: 'var(--accent-soft)', color: 'var(--accent)', fontWeight: 600 }
              : { background: 'var(--bg-input)', color: 'var(--ink-soft)' }
          }
        >
          {t('raceSwapKeepChanges')}
        </button>
        <button
          type="button"
          disabled={disabled || !state.canRollback}
          onClick={() => {
            if (disabled || !state.canRollback) return;
            haptics.impact('light');
            onModeChange('revert');
          }}
          className="rounded-xl px-2 py-1.5 text-left text-[11px] transition active:scale-[0.98] disabled:opacity-45"
          style={
            mode === 'revert'
              ? { background: 'color-mix(in srgb, var(--warn) 14%, var(--bg-panel))', color: 'var(--warn)', fontWeight: 600 }
              : { background: 'var(--bg-input)', color: 'var(--ink-soft)' }
          }
        >
          {t('raceSwapRevertChanges')}
        </button>
      </div>
      <p className="mt-1.5 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
        {!state.canRollback && state.unavailableReason ? state.unavailableReason : t('raceSwapRevertHint')}
      </p>
      {cappedFiles.length > 0 && (
        <div className="mt-1.5">
          <button
            type="button"
            onClick={() => setFilesOpen((v) => !v)}
            className="text-[11px] font-medium"
            style={{ color: 'var(--ink-soft)' }}
          >
            {t('raceSwapFilesToggle', { n: state.fileCount })} {filesOpen ? '▾' : '▸'}
          </button>
          <CollapsibleGroup open={filesOpen}>
            <div className="mt-1 flex flex-wrap gap-1 font-mono text-[10px]" style={{ color: 'var(--ink-soft)' }}>
              {cappedFiles.map((f) => (
                <span key={f} className="rounded px-1.5 py-0.5" style={{ background: 'var(--bg-input)' }}>
                  {f}
                </span>
              ))}
              {moreCount > 0 && <span className="self-center">{t('raceSwapMoreFiles', { n: moreCount })}</span>}
            </div>
          </CollapsibleGroup>
        </div>
      )}
    </div>
  );
}

export function MobileMidRacePreJudgeBar({
  mode,
  designateStrategy,
  designateComment,
  hasRacerC,
  hasSourcePlan,
  eliminated,
  embedded = false,
  disabled = false,
  onModeChange,
  onStrategyChange,
  onCommentChange,
}: {
  mode: RacePreJudgeMode;
  designateStrategy?: RaceAdoptStrategy;
  designateComment: string;
  hasRacerC: boolean;
  hasSourcePlan?: boolean;
  eliminated?: readonly RaceRole[];
  embedded?: boolean;
  disabled?: boolean;
  onModeChange: (mode: RacePreJudgeMode) => void;
  onStrategyChange: (strategy: RaceAdoptStrategy) => void;
  onCommentChange: (comment: string) => void;
}): JSX.Element {
  const t = useT();
  const allowedStrategies = availableDesignateStrategies(hasRacerC, eliminated, hasSourcePlan);
  const strategyOptions: SelectOption<RaceAdoptStrategy>[] = [
    ...allowedStrategies
      .filter((st) => st.startsWith('prefer'))
      .map((st) => ({
        value: st,
        label: t(MOBILE_ADOPT_KEY[st]),
        group: t('raceAdoptGroupMerge'),
      })),
    ...allowedStrategies
      .filter((st) => !st.startsWith('prefer'))
      .map((st) => ({
        value: st,
        label: t(MOBILE_ADOPT_KEY[st]),
        group: t('raceAdoptGroupDirect'),
      })),
  ];
  const selectedStrategy =
    designateStrategy && allowedStrategies.includes(designateStrategy)
      ? designateStrategy
      : (allowedStrategies[0] ?? 'adoptA');
  return (
    <div
      data-testid="mobile-race-mid-prejudge"
      className={
        embedded
          ? 'space-y-2 px-3 py-2.5 text-[11.5px]'
          : 'mb-3 space-y-2 rounded-2xl bg-bg-panel/75 px-3 py-2.5 text-[11.5px]'
      }
    >
      <div className="flex items-center justify-between gap-2">
        <span className="shrink-0 text-[12px] text-ink-soft">
          {t('raceMidPreJudgeLabel')}
        </span>
        <Segmented
          size="sm"
          disabled={disabled}
          value={mode}
          options={RACE_PRE_JUDGE_MODES.map((m) => ({
            id: m,
            label: t(MOBILE_PRE_JUDGE_KEY[m]),
          }))}
          onChange={(id) => {
            if (disabled) return;
            haptics.impact('light');
            onModeChange(id as RacePreJudgeMode);
          }}
        />
      </div>
      {mode === 'designate' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 py-0.5">
            <span className="shrink-0 text-[12px] text-ink-soft">{t('raceFireDesignateStrategy')}</span>
            <MobileSelect<RaceAdoptStrategy>
              title={t('raceFireDesignateStrategy')}
              disabled={disabled}
              value={selectedStrategy}
              options={strategyOptions}
              onChange={(next) => {
                if (disabled) return;
                haptics.impact('light');
                onStrategyChange(next);
              }}
              textOverflow="fade"
              className="max-w-[200px] border-0 bg-transparent px-1 py-0.5 text-[12px] font-normal text-ink"
            />
          </div>
          <input
            type="text"
            disabled={disabled}
            value={designateComment}
            onChange={(e) => onCommentChange(e.target.value)}
            placeholder={t('raceFireDesignateCommentPlaceholder')}
            className="w-full rounded-xl bg-bg-input/65 px-3 py-2 text-[12px] text-ink outline-none transition placeholder:text-ink-faint focus:ring-1 focus:ring-accent/40 disabled:opacity-50"
          />
        </div>
      )}
    </div>
  );
}

export function MobileHostRaceLockBanner({ onUnlockOnce }: { onUnlockOnce: () => void }): JSX.Element {
  const t = useT();
  return (
    <div
      data-testid="mobile-host-race-lock-banner"
      className="mx-3 mt-2 flex items-center gap-1.5 text-[11px] leading-none"
    >
      <Lock size={12} className="shrink-0" style={{ color: 'var(--warn)' }} />
      <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--ink-soft)' }}>
        {t('raceHostLockBanner')}
      </span>
      <button
        type="button"
        onClick={() => {
          haptics.impact('light');
          onUnlockOnce();
        }}
        className="shrink-0 font-medium underline underline-offset-2 transition active:opacity-60"
        style={{ color: 'var(--accent)' }}
      >
        {t('raceHostLockUnlockOnce')}
      </button>
    </div>
  );
}

export function MobileRaceMenuRows({
  unfinishedRaceId,
  doneRaces,
  lastFinishedRaceId,
  onOpenRaceFire,
  onCloneRace,
  onClose,
}: {
  unfinishedRaceId: string | null;
  doneRaces?: RaceViewModel<string>[];
  lastFinishedRaceId: string | null;
  onOpenRaceFire: () => void;
  onCloneRace?: (clone: RaceCloneSource) => void;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const open = (hash: string): void => {
    haptics.impact('light');
    onClose();
    location.hash = hash;
  };
  const list = doneRaces ?? [];
  return (
    <>
      {unfinishedRaceId ? (
        <button
          onClick={() => open(`race/${unfinishedRaceId}`)}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
            <RaceHorse size={15} strokeWidth={1.5} className="text-accent" />
          </span>
          <span className="min-w-0 flex-1 truncate whitespace-nowrap font-medium text-ink">{t('raceHomeStripEnter')}</span>
          <ArrowUpRight size={13} className="shrink-0 text-ink-faint" />
        </button>
      ) : (
        <button
          onClick={() => {
            haptics.impact('light');
            onClose();
            onOpenRaceFire();
          }}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
            <RaceHorse size={15} strokeWidth={1.5} className="text-ink-soft" />
          </span>
          <span className="min-w-0 flex-1 truncate whitespace-nowrap text-ink">{t('raceMenuFireNew')}</span>
        </button>
      )}
      {list.length > 0 ? (
        <div className="max-h-56 overflow-y-auto">
          {list.map((r) => (
            <div key={r.id} className="flex items-center gap-1 rounded-xl pr-1 active:bg-bg-hover">
              <button
                type="button"
                onClick={() => open(`race/${r.id}`)}
                className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-ink-soft"
              >
                <RaceHorse size={13} strokeWidth={1.5} className="shrink-0 text-ink-faint" />
                <span className="min-w-0 flex-1 truncate">{r.prompt}</span>
                <span className="shrink-0 text-[10px]" style={{ color: 'var(--ink-faint)' }}>
                  {t(resolveRaceHistoryOutcomeKey(r))}
                </span>
              </button>
              {onCloneRace && (
                <button
                  type="button"
                  disabled={!!unfinishedRaceId}
                  aria-label={t('raceCloneConfigTip')}
                  title={unfinishedRaceId ? t('raceHostActiveNoNewTip') : t('raceCloneConfigTip')}
                  onClick={() => {
                    if (unfinishedRaceId) return;
                    haptics.impact('light');
                    onClose();
                    onCloneRace(buildRaceCloneSource(r));
                  }}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-faint transition active:scale-90 disabled:opacity-35"
                >
                  <CopyPlus size={13} />
                </button>
              )}
            </div>
          ))}
        </div>
      ) : !unfinishedRaceId && lastFinishedRaceId ? (
        <button
          onClick={() => open(`race/${lastFinishedRaceId}`)}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
            <ArrowUpRight size={14} className="text-ink-soft" />
          </span>
          <span className="min-w-0 flex-1 truncate whitespace-nowrap text-ink-soft">{t('raceMenuReviewLast')}</span>
        </button>
      ) : null}
    </>
  );
}
