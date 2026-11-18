/**
 * ArtifactsPreview — 裁判阶段的干净产物预览：各选手的 plan 文档（markdown
 * 渲染）+ 各自的「⚔ 反驳 / 🤝 吸纳 / 🛡 辩护」，替代全过程原文流（思考/
 * 工具噪音太多）。数据来自 RaceViewModel.bodies?.artifacts（主进程权威投影下发）。
 */

import { ChevronRight, Download, Maximize2 } from 'lucide-react';
import { useState } from 'react';

import type { RacerRole } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import { raceRoleKey, useT } from '../../i18n';
import { downloadMarkdown } from '../../planDoc';
import { useRaceStore } from '../../store/raceStore';
import ArtifactZoom from './ArtifactZoom';
import EliminateButton from './EliminateButton';
import MdLink from '../MdLink';
import { MdRender } from '../MdRender';
import { Tip } from '../Tip';
import { useEngineModelLabel } from '../../hooks/useEngineCatalogs';
import { IconButton } from '../IconButton';

export default function ArtifactsPreview({ race, fill = false }: { race: RaceViewModel; fill?: boolean }): JSX.Element {
  const t = useT();
  const modelLabel = useEngineModelLabel();
  const eliminateRacer = useRaceStore((s) => s.eliminateRacer);
  const art = race.bodies?.artifacts ?? {};
  // 参赛选手（2–3 位，剔除者退场）动态排列；徽章统一品牌金、靠字母区分。
  const racers = [
    { role: 'racerA' as const, letter: 'A', tone: 'a' as const, plan: art.planA, rebuttal: art.rebuttalA },
    { role: 'racerB' as const, letter: 'B', tone: 'b' as const, plan: art.planB, rebuttal: art.rebuttalB },
    { role: 'racerC' as const, letter: 'C', tone: 'c' as const, plan: art.planC, rebuttal: art.rebuttalC },
  ].filter((r) => !!race.roles[r.role] && !race.eliminated.includes(r.role));
  // 读完方案觉得某位实在不行 → 选策略前就地剔除（由主进程 roleViews.canEliminate 裁决）。
  return (
    <div
      className={`mx-auto flex w-full ${racers.length > 2 ? 'max-w-[1720px] gap-5' : 'max-w-[1320px] gap-6'} ${fill ? 'h-full min-h-0' : 'mb-4'
        }`}
    >
      {racers.map((r) => {
        const cfg = race.roles[r.role]!;
        const canEliminate = Boolean(race.roleViews[r.role]?.canEliminate);
        return (
          <div key={r.role} className={`flex min-w-0 flex-1 ${fill ? 'min-h-0' : ''}`}>
            <RacerArtifact
              letter={r.letter}
              tone={r.tone}
              plan={r.plan}
              rebuttal={r.rebuttal}
              engineLabel={`${cfg.engine} · ${modelLabel(cfg.engine, cfg.modelId) || t('raceDefaultModel')}`}
              onEliminate={
                canEliminate ? () => void eliminateRacer(r.role as RacerRole) : undefined
              }
              eliminateLabel={t(raceRoleKey(r.role))}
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
  tone,
  plan,
  rebuttal,
  engineLabel,
  onEliminate,
  eliminateLabel,
  fill = false,
}: {
  letter: string;
  tone: 'a' | 'b' | 'c';
  plan?: string;
  rebuttal?: string;
  engineLabel: string;
  onEliminate?: () => void;
  eliminateLabel?: string;
  /** 锁滞布局：方案文档区占满弹性高度内滚（替代固定 max-h）。 */
  fill?: boolean;
}): JSX.Element {
  const t = useT();
  const [planOpen, setPlanOpen] = useState(true);
  const [rebutOpen, setRebutOpen] = useState(false);
  /** 放大查看中的产物（null = 未放大）。 */
  const [zoom, setZoom] = useState<'plan' | 'rebuttal' | null>(null);
  // 选手徽章三档统一品牌金，靠字母区分；C 不再用中性灰（AB 金 C 灰，用户视角像
  // 渲染残缺）。勿改回 warn —— warn 是警示琥珀，会让 B 从品牌金里跳出来；
  // tone 仍留在 props 里供调用方标注 A/B/C，但已不参与取色（三档同色）。
  const toneText = 'text-accent';
  const toneBorder = 'border-accent';

  return (
    <div className={`flex min-w-0 flex-1 flex-col gap-2 ${fill ? 'min-h-0' : ''}`}>
      {/* 头部：选手标识 + 引擎/模型（双行同构于 RaceLane：模型名独占第二行完整宽度） */}
      <div className="flex shrink-0 flex-col gap-0.5 px-1">
        <div className="flex items-center gap-2">
          <span
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border bg-bg-input text-[11px] font-bold ${toneText} ${toneBorder}`}
          >
            {letter}
          </span>
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">{t('raceRacerLetter', { letter })}</span>
          {onEliminate && <EliminateButton label={eliminateLabel ?? t('raceRacerLetter', { letter })} onConfirm={onEliminate} />}
        </div>
        {engineLabel && (
          <Tip content={engineLabel} side="bottom" align="start" onlyOverflow>
            <div className="w-fit max-w-full truncate pl-8 font-mono text-[10.5px] text-ink-faint">{engineLabel}</div>
          </Tip>
        )}
      </div>

      {/* 📋 Plan 文档（markdown 预览，可下载）：fill 下占满弹性高度；
          min-h-9 兜底——空间紧张时标题栏不被反驳区挤没（溢出即重叠） */}
      <div className={`rounded-xl border border-line bg-bg-panel ${fill && planOpen ? 'flex min-h-9 flex-1 flex-col' : ''}`}>
        <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-3 py-1.5">
          <button
            onClick={() => setPlanOpen(!planOpen)}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-[12px] font-medium text-ink transition hover:text-accent"
          >
            <ChevronRight size={12} className={`shrink-0 transition-transform ${planOpen ? 'rotate-90' : ''}`} />
            {t('racePlanDoc')}
          </button>
          {plan && (
            <>
              {/* 顺序约定：放大永远贴最右（与反驳行、最终方案卡一致），下载居其左 */}
              <IconButton
                bare
                label={t('raceDownloadMd')}
                onClick={() => downloadMarkdown(t('raceRacerPlanFile', { letter }), plan)}
                className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <Download size={12} />
              </IconButton>
              <IconButton
                bare
                label={t('raceZoom')}
                onClick={() => setZoom('plan')}
                className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <Maximize2 size={12} />
              </IconButton>
            </>
          )}
        </div>
        {planOpen && (
          <div className={`overflow-y-auto px-3.5 py-2.5 ${fill ? 'min-h-0 flex-1' : 'max-h-[44vh]'}`}>
            {plan ? (
              <MdRender text={plan} className="md-body text-[12.5px]" a={MdLink} />
            ) : (
              <div className="py-4 text-center text-[12px] text-ink-faint">{t('raceNotYet')}</div>
            )}
          </div>
        )}
      </div>

      {/* ⚔ 反驳 / 🤝 吸纳 / 🛡 辩护（同一回合产物，默认收起）。
          fill 下展开时是可压缩弹性区（内容内滚，36vh 仅为上限），
          空间紧张时自身收缩让位 —— 不再把上方「方案文档」标题栏挤出重叠。 */}
      <div className={`rounded-xl border border-line bg-bg-panel ${fill && rebutOpen ? 'flex max-h-[36vh] min-h-9 flex-col' : ''}`}>
        <div className="flex shrink-0 items-center gap-1.5 px-3 py-1.5">
          <button
            onClick={() => setRebutOpen(!rebutOpen)}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-[12px] font-medium text-ink transition hover:text-accent"
          >
            <ChevronRight size={12} className={`shrink-0 transition-transform ${rebutOpen ? 'rotate-90' : ''}`} />
            {t('raceRebuttalTitle')}
          </button>
          {rebuttal && (
            <IconButton
              bare
              label={t('raceZoom')}
              onClick={() => setZoom('rebuttal')}
              className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <Maximize2 size={12} />
            </IconButton>
          )}
        </div>
        {rebutOpen && (
          <div className={`overflow-y-auto border-t border-line px-3.5 py-2.5 ${fill ? 'min-h-0 flex-1' : 'max-h-[36vh]'}`}>
            {rebuttal ? (
              <MdRender text={rebuttal} className="md-body text-[12.5px]" a={MdLink} />
            ) : (
              <div className="py-4 text-center text-[12px] text-ink-faint">{t('raceNotYet')}</div>
            )}
          </div>
        )}
      </div>

      {/* 放大查看：标题标明归属，避免多栏对比时看串 */}
      {zoom === 'plan' && plan && (
        <ArtifactZoom title={t('raceZoomPlanTitle', { letter })} text={plan} onClose={() => setZoom(null)} />
      )}
      {zoom === 'rebuttal' && rebuttal && (
        <ArtifactZoom title={t('raceZoomRebuttalTitle', { letter })} text={rebuttal} onClose={() => setZoom(null)} />
      )}
    </div>
  );
}
