/**
 * ArtifactsPreview — 裁判阶段的干净产物预览：每位选手一张单卡，
 * 卡头用轻量分段切换「方案文档 / 反驳·辩护」，替代全过程原文流
 * （思考/工具噪音太多）与旧版双折叠盒叠罗汉。数据来自 RaceViewModel.bodies?.artifacts
 * （主进程权威投影下发）。
 */

import { Download, Maximize2 } from 'lucide-react';
import { useState } from 'react';

import type { RacerRole } from '@shared/race';
import type { RaceConfirmMode } from '@shared/raceSpec';
import { resolveRaceSurfaceActions, type RaceViewModel } from '@shared/raceViewModel';
import type { EngineId } from '@shared/types';
import { raceRoleKey, useT } from '../../i18n';
import { downloadMarkdown } from '../../planDoc';
import { useRaceStore } from '../../store/raceStore';
import ArtifactZoom, { formatRaceRoleSubtitle } from './ArtifactZoom';
import EliminateButton from './EliminateButton';
import MdLink from '../MdLink';
import { MdRender } from '../MdRender';
import { Tip } from '../Tip';
import { useEngineModelLabel } from '../../hooks/useEngineCatalogs';
import { IconButton } from '../IconButton';

export default function ArtifactsPreview({
  race,
  fill = false,
  compact = false,
}: {
  race: RaceViewModel;
  fill?: boolean;
  compact?: boolean;
}): JSX.Element {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const eliminateRacer = useRaceStore((s) => s.eliminateRacer);
  const surface = resolveRaceSurfaceActions(race, { platform: 'desktop' });
  const art = race.bodies?.artifacts ?? {};
  // 参赛选手（2–3 位，剔除者退场）动态排列；徽章统一品牌金、靠字母区分。
  const racers = [
    { role: 'racerA' as const, letter: 'A', plan: art.planA, rebuttal: art.rebuttalA },
    { role: 'racerB' as const, letter: 'B', plan: art.planB, rebuttal: art.rebuttalB },
    { role: 'racerC' as const, letter: 'C', plan: art.planC, rebuttal: art.rebuttalC },
  ].filter((r) => !!race.roles[r.role] && !race.eliminated.includes(r.role));
  // 读完方案觉得某位实在不行 → 选策略前就地剔除（由主进程 roleViews.canEliminate 裁决）；紧凑对照态只读不展示剔除。
  return (
    <div
      className={`${
        compact
          ? 'flex w-full gap-3'
          : `mx-auto flex w-full ${racers.length > 2 ? 'max-w-[1720px] gap-5' : 'max-w-[1320px] gap-6'}`
      } ${fill ? 'h-full min-h-0' : compact ? '' : 'mb-4'}`}
    >
      {racers.map((r) => {
        const cfg = race.roles[r.role]!;
        const roleView = race.roleViews[r.role];
        const canEliminate = !compact && Boolean(roleView?.canEliminate);
        return (
          <div key={r.role} className={`flex min-w-0 flex-1 ${fill ? 'min-h-0' : ''}`}>
            <RacerArtifact
              letter={r.letter}
              plan={r.plan}
              rebuttal={r.rebuttal}
              engine={cfg.engine}
              engineLabel={formatRaceRoleSubtitle(cfg, modelLabel, t('raceDefaultModel'), roleView?.displayModelLabel) ?? ''}
              onEliminate={
                canEliminate ? () => void eliminateRacer(r.role as RacerRole) : undefined
              }
              eliminateLabel={t(raceRoleKey(r.role))}
              eliminateDesignatedTarget={Boolean(roleView?.isDesignatedTarget)}
              eliminateConfirmMode={surface.stageBody.eliminateConfirmMode}
              eliminateResetKey={`${race.id}:${r.role}`}
              fill={fill}
            />
          </div>
        );
      })}
    </div>
  );
}

function RacerArtifact({
  letter,
  plan,
  rebuttal,
  engine,
  engineLabel,
  onEliminate,
  eliminateLabel,
  eliminateDesignatedTarget,
  eliminateConfirmMode,
  eliminateResetKey,
  fill = false,
}: {
  letter: string;
  plan?: string;
  rebuttal?: string;
  engine?: EngineId;
  engineLabel: string;
  onEliminate?: () => void;
  eliminateLabel?: string;
  eliminateDesignatedTarget?: boolean;
  eliminateConfirmMode?: RaceConfirmMode;
  eliminateResetKey?: string | number;
  /** 锁滞布局：卡片正文区占满弹性高度内滚（替代固定 max-h）。 */
  fill?: boolean;
}): JSX.Element {
  const t = useT();
  const [tab, setTab] = useState<'plan' | 'rebuttal'>('plan');
  /** 放大查看中的产物（null = 未放大）。 */
  const [zoom, setZoom] = useState<'plan' | 'rebuttal' | null>(null);
  const activeText = tab === 'plan' ? plan : rebuttal;

  return (
    <div className={`flex min-w-0 flex-1 flex-col gap-2 ${fill ? 'min-h-0' : ''}`}>
      {/* 头部：选手标识 + 引擎/模型（双行同构于 RaceLane：模型名独占第二行完整宽度） */}
      <div className="flex shrink-0 flex-col gap-0.5 px-1">
        <div className="flex items-center gap-2">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-accent bg-bg-input text-[11px] font-bold text-accent">
            {letter}
          </span>
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">{t('raceRacerLetter', { letter })}</span>
          {onEliminate && (
            <EliminateButton
              label={eliminateLabel ?? t('raceRacerLetter', { letter })}
              isDesignatedTarget={eliminateDesignatedTarget}
              confirmMode={eliminateConfirmMode}
              resetKey={eliminateResetKey}
              onConfirm={onEliminate}
            />
          )}
        </div>
        {engineLabel && (
          <Tip content={engineLabel} side="bottom" align="start" onlyOverflow>
            <div className="w-fit max-w-full truncate pl-8 font-mono text-[10.5px] text-ink-faint">{engineLabel}</div>
          </Tip>
        )}
      </div>

      {/* 单卡分段视图：卡头切换「方案文档 / 反驳·辩护」，正文统一内滚 */}
      <div className={`flex flex-col overflow-hidden rounded-xl border border-line bg-bg-panel ${fill ? 'min-h-0 flex-1' : ''}`}>
        <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-2.5 py-1.5">
          <div className="flex min-w-0 items-center gap-0.5 rounded-lg bg-bg-input p-0.5">
            <button
              type="button"
              onClick={() => setTab('plan')}
              className={`rounded-md px-2 py-0.5 text-[11.5px] transition ${
                tab === 'plan'
                  ? 'bg-bg-active font-medium text-ink'
                  : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
              }`}
            >
              {t('racePlanDoc')}
            </button>
            <button
              type="button"
              onClick={() => setTab('rebuttal')}
              className={`rounded-md px-2 py-0.5 text-[11.5px] transition ${
                tab === 'rebuttal'
                  ? 'bg-bg-active font-medium text-ink'
                  : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
              }`}
            >
              {t('raceRebuttalTab')}
            </button>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            {/* 顺序约定：放大永远贴最右，下载居其左 */}
            {tab === 'plan' && plan && (
              <IconButton
                bare
                label={t('raceDownloadMd')}
                onClick={() => downloadMarkdown(t('raceRacerPlanFile', { letter }), plan)}
                className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <Download size={12} />
              </IconButton>
            )}
            {activeText && (
              <IconButton
                bare
                label={t('raceZoom')}
                onClick={() => setZoom(tab)}
                className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <Maximize2 size={12} />
              </IconButton>
            )}
          </div>
        </div>
        <div className={`overflow-y-auto px-3.5 py-2.5 ${fill ? 'min-h-0 flex-1' : 'max-h-[44vh]'}`}>
          {activeText ? (
            <MdRender text={activeText} className="md-body text-[12.5px]" a={MdLink} />
          ) : (
            <div className="py-4 text-center text-[12px] text-ink-faint">{t('raceNotYet')}</div>
          )}
        </div>
      </div>

      {/* 放大查看：标题标明归属，避免多栏对比时看串 */}
      {zoom === 'plan' && plan && (
        <ArtifactZoom
          title={t('raceZoomPlanTitle', { letter })}
          engine={engine}
          subtitle={engineLabel || undefined}
          text={plan}
          onClose={() => setZoom(null)}
        />
      )}
      {zoom === 'rebuttal' && rebuttal && (
        <ArtifactZoom
          title={t('raceZoomRebuttalTitle', { letter })}
          engine={engine}
          subtitle={engineLabel || undefined}
          text={rebuttal}
          onClose={() => setZoom(null)}
        />
      )}
    </div>
  );
}
