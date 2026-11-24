/**
 * HomeRaceNoticeCard — 移动端首页顶部活跃/待处理赛马卡片。
 *
 * 视觉原则（契约 71 / 105 / 149 / 165）：
 *  · 中性底板融入整页灰白/深曜石卡片体系，杜绝整块黄底抢占会话列表视觉重心；
 *  · 仅通过中性图标圆片上的行星引力星轨（PlanetOrbit）与语义化微标/细边框表达状态；
 *  · 1 场时单行直达；>=2 场时默认收起为聚合头，点击原地展开限高列表（行首状态槽与头部圆片同轴对齐）。
 */
import { useState, type CSSProperties } from 'react';
import { ArrowUpRight, ChevronDown } from 'lucide-react';

import type { RaceViewModel } from '@shared/raceViewModel';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { stageLabelForRace } from '../pages/homeHelpers';
import { BrandSpinner } from './BrandSpinner';
import { CollapsibleGroup } from './HomeCreateSheets';
import { HomeRaceBatchResumeChip, HomeRaceResumeChip } from './HomeRaceResumeChip';
import { PlanetOrbit } from './PlanetOrbit';
import { SwipeRail } from './SwipeRail';

type HomeRaceCardTone = 'running' | 'decision' | 'error' | 'interrupted';
type RaceDotTone = 'awaiting' | 'error' | 'interrupted' | null;

function cardChromeStyle(tone: HomeRaceCardTone): CSSProperties {
  if (tone === 'error') {
    return {
      background: 'color-mix(in srgb, var(--err) 4%, var(--bg-panel))',
      border: '1px solid color-mix(in srgb, var(--err) 32%, var(--line))',
      boxShadow: '0 1px 3px color-mix(in srgb, var(--err) 6%, transparent)',
    };
  }
  if (tone === 'decision') {
    return {
      background: 'color-mix(in srgb, var(--bg-panel) 82%, var(--bg))',
      border: '1px solid color-mix(in srgb, var(--warn) 34%, var(--line))',
      boxShadow: '0 1px 3px color-mix(in srgb, var(--warn) 7%, transparent)',
    };
  }
  if (tone === 'interrupted') {
    return {
      background: 'color-mix(in srgb, var(--bg-panel) 82%, var(--bg))',
      border: '1px solid color-mix(in srgb, var(--warn) 28%, var(--line))',
      boxShadow: '0 1px 2px color-mix(in srgb, var(--ink) 4%, transparent)',
    };
  }
  return {
    background: 'color-mix(in srgb, var(--bg-panel) 82%, var(--bg))',
    border: '1px solid color-mix(in srgb, var(--line) 80%, transparent)',
    boxShadow: '0 1px 2px color-mix(in srgb, var(--ink) 4%, transparent)',
  };
}

function stageLabelClass(race: RaceViewModel<string>): string {
  if (race.error || race.needsAttention) return 'font-semibold text-err';
  if (race.awaitingDecision || race.awaitingFinalize) return 'font-semibold text-warn';
  if (race.interrupted) return 'font-medium text-warn';
  return 'font-medium text-ink-soft';
}

function RaceStageArrow({ race, size }: { race: RaceViewModel<string>; size: number }): JSX.Element {
  const isNeutral =
    !race.error &&
    !race.needsAttention &&
    !race.awaitingDecision &&
    !race.awaitingFinalize &&
    !race.interrupted;
  return (
    <ArrowUpRight
      size={size}
      className={isNeutral ? 'text-ink-faint' : 'opacity-75'}
    />
  );
}

function RaceHorseDisc({
  running,
  dotTone,
}: {
  running: boolean;
  dotTone: RaceDotTone;
}): JSX.Element {
  return (
    <span
      className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
        running ? 'ring-1 ring-accent/35' : ''
      }`}
      style={{ background: 'var(--bg-hover)' }}
      aria-hidden
    >
      <span className="text-[14px] leading-none select-none">🏇</span>
      {running ? (
        <PlanetOrbit targetSize={28} />
      ) : dotTone === 'awaiting' ? (
        <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-accent ring-2 ring-bg-panel animate-pulse" />
      ) : dotTone === 'error' ? (
        <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-err ring-2 ring-bg-panel" />
      ) : dotTone === 'interrupted' ? (
        <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-warn ring-2 ring-bg-panel" />
      ) : null}
    </span>
  );
}

export interface HomeRaceNoticeCardProps {
  races: readonly RaceViewModel<string>[];
  dismissingMulti: boolean;
  onDismissMulti: () => void | boolean | Promise<boolean>;
  onUndoDismissMulti: () => void;
  dismissingSingle: boolean;
  onDismissSingle: () => void | boolean | Promise<boolean>;
  onUndoDismissSingle: () => void;
}

export function HomeRaceNoticeCard({
  races,
  dismissingMulti,
  onDismissMulti,
  onUndoDismissMulti,
  dismissingSingle,
  onDismissSingle,
  onUndoDismissSingle,
}: HomeRaceNoticeCardProps): JSX.Element | null {
  const t = useT();
  const [racesExpanded, setRacesExpanded] = useState(false);

  if (races.length === 0) return null;

  if (races.length > 1) {
    let runningCount = 0;
    let awaitingCount = 0;
    let failedCount = 0;
    let interruptedCount = 0;
    const resumableRaceIds: string[] = [];
    for (const r of races) {
      if (r.error || r.needsAttention) failedCount += 1;
      else if (r.interrupted) interruptedCount += 1;
      if (r.canResumeDirectly) resumableRaceIds.push(r.id);
      if (r.awaitingDecision || r.awaitingFinalize) awaitingCount += 1;
      if (r.running) runningCount += 1;
    }

    const cardTone: HomeRaceCardTone =
      awaitingCount > 0
        ? 'decision'
        : failedCount > 0
          ? 'error'
          : interruptedCount > 0
            ? 'interrupted'
            : 'running';

    const dotTone: RaceDotTone =
      awaitingCount > 0
        ? 'awaiting'
        : failedCount > 0
          ? 'error'
          : interruptedCount > 0
            ? 'interrupted'
            : null;

    return (
      <SwipeRail
        onDismiss={onDismissMulti}
        onUndoDismiss={onUndoDismissMulti}
        dismissToastText={t('raceNoticeDismissToast')}
        dismissing={dismissingMulti}
        className="rounded-[18px]"
        style={cardChromeStyle(cardTone)}
      >
        <div className="flex w-full flex-col">
          {/* 卡片头部（点击切换展开/收起；有可直接恢复赛马时右侧并列批量恢复胶囊） */}
          <div className="flex w-full items-center gap-2 pr-3">
            <button
              type="button"
              onClick={() => {
                haptics.impact('light');
                setRacesExpanded(!racesExpanded);
              }}
              className="flex min-w-0 flex-1 items-center justify-between gap-2.5 py-2.5 pl-3 text-left transition active:opacity-75"
              aria-expanded={racesExpanded}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <RaceHorseDisc running={runningCount > 0} dotTone={dotTone} />

                {/* 头部标题与徽标：待决策（琥珀，最高优先）> 失败（红）> 打断（琥珀） */}
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="truncate text-[13px] font-semibold text-ink">
                    {t('raceHomeMultiTitle', { n: races.length })}
                  </span>
                  {awaitingCount > 0 && (
                    <span className="shrink-0 rounded-md bg-warn/15 px-1.5 py-0.5 text-[10.5px] font-medium text-warn animate-pulse">
                      {t('raceHomeMultiDecision', { n: awaitingCount })}
                    </span>
                  )}
                  {awaitingCount === 0 && failedCount > 0 && (
                    <span className="shrink-0 rounded-md bg-err/10 px-1.5 py-0.5 text-[10.5px] font-medium text-err">
                      {t('raceHomeMultiAttention', { n: failedCount })}
                    </span>
                  )}
                  {awaitingCount === 0 && failedCount === 0 && interruptedCount > 0 && (
                    <span className="shrink-0 rounded-md bg-warn/15 px-1.5 py-0.5 text-[10.5px] font-medium text-warn">
                      {t('raceHomeMultiAttention', { n: interruptedCount })}
                    </span>
                  )}
                </div>
              </div>

              {/* 右侧展开/收起指示 */}
              <span className="flex shrink-0 items-center gap-0.5 text-[11.5px] font-medium text-ink-faint">
                <span>{racesExpanded ? t('raceHomeCollapse') : t('raceHomeExpand')}</span>
                <ChevronDown
                  size={13}
                  className={`transition-transform duration-200 ${racesExpanded ? 'rotate-180' : ''}`}
                />
              </span>
            </button>
            <HomeRaceBatchResumeChip raceIds={resumableRaceIds} />
          </div>

          {/* 展开列表：CollapsibleGroup 0fr↔1fr 平滑动画，限高内滚兼顾 SwipeRail 320px 离场上限 */}
          <CollapsibleGroup open={racesExpanded}>
            <div
              className="mx-3 border-t"
              style={{ borderColor: 'color-mix(in srgb, var(--line) 40%, transparent)' }}
            />
            <div className="no-scrollbar max-h-[232px] space-y-0.5 overflow-y-auto overscroll-contain px-1.5 py-1.5">
              {races.map((r) => {
                const isBusy = r.running;
                const label = stageLabelForRace(r, t);
                return (
                  <div key={r.id} className="flex w-full items-center gap-1.5">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        haptics.impact('light');
                        location.hash = `#race/${r.id}`;
                      }}
                      className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-xl px-1.5 py-2 text-left transition active:bg-bg-hover/70"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        {/* 单项状态指示：28px 宽与上方赛马圆片垂直中轴绝对对齐 */}
                        <span className="flex h-5 w-7 shrink-0 items-center justify-center">
                          {isBusy ? (
                            <BrandSpinner size={12} color="var(--accent)" />
                          ) : r.awaitingDecision || r.awaitingFinalize ? (
                            <span className="h-2 w-2 rounded-full bg-accent animate-pulse" />
                          ) : r.error || r.needsAttention ? (
                            <span className="h-2 w-2 rounded-full bg-err" />
                          ) : r.interrupted ? (
                            <span className="h-2 w-2 rounded-full bg-warn" />
                          ) : (
                            <span className="h-1.5 w-1.5 rounded-full bg-line" />
                          )}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">
                          {r.prompt}
                        </span>
                      </div>
                      <span className={`flex shrink-0 items-center gap-0.5 text-[11.5px] ${stageLabelClass(r)}`}>
                        <span>{label}</span>
                        <RaceStageArrow race={r} size={11.5} />
                      </span>
                    </button>
                    {r.canResumeDirectly && (
                      <div className="pr-1.5 shrink-0">
                        <HomeRaceResumeChip raceId={r.id} />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </CollapsibleGroup>
        </div>
      </SwipeRail>
    );
  }

  const race = races[0]!;
  const raceBusy = race.running;
  const stageLabel = stageLabelForRace(race, t);
  const singleTone: HomeRaceCardTone =
    race.error || race.needsAttention
      ? 'error'
      : race.awaitingDecision || race.awaitingFinalize
        ? 'decision'
        : race.interrupted
          ? 'interrupted'
          : 'running';

  const singleDotTone: RaceDotTone =
    race.error || race.needsAttention
      ? 'error'
      : race.interrupted
        ? 'interrupted'
        : race.awaitingDecision || race.awaitingFinalize
          ? 'awaiting'
          : null;

  const mainBtn = (
    <button
      type="button"
      onClick={() => {
        haptics.impact('light');
        location.hash = `#race/${race.id}`;
      }}
      className={
        race.canResumeDirectly
          ? 'flex min-w-0 flex-1 items-center justify-between gap-2 text-left transition active:opacity-75'
          : 'flex w-full items-center justify-between gap-2.5 px-3 py-2.5 text-left transition active:opacity-75'
      }
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <RaceHorseDisc running={raceBusy} dotTone={singleDotTone} />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">
          {race.prompt}
        </span>
      </div>

      <span className={`flex shrink-0 items-center gap-0.5 text-[11.5px] ${stageLabelClass(race)}`}>
        <span>{stageLabel}</span>
        <RaceStageArrow race={race} size={12} />
      </span>
    </button>
  );

  return (
    <SwipeRail
      onDismiss={onDismissSingle}
      onUndoDismiss={onUndoDismissSingle}
      dismissToastText={t('raceNoticeDismissToast')}
      dismissing={dismissingSingle}
      className="rounded-[18px]"
      style={cardChromeStyle(singleTone)}
    >
      {race.canResumeDirectly ? (
        <div className="flex w-full items-center gap-2 px-3 py-2.5">
          {mainBtn}
          <HomeRaceResumeChip raceId={race.id} />
        </div>
      ) : (
        mainBtn
      )}
    </SwipeRail>
  );
}
