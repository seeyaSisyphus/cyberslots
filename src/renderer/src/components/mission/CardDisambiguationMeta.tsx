import { ArrowLeftRight, CircleDot, GitFork } from 'lucide-react';

import { useT } from '../../i18n';
import { Tip } from '../Tip';
import { formatCardStartTime, type CardDisambiguation } from './cardDisambiguation';

export interface CardDisambiguationMetaProps {
  info: CardDisambiguation;
  lang: 'zh' | 'en';
  /** 上方无归属/分支行（如纯聊卡）时多留 4px 顶距，避开右上角 hover 悬浮操作胶囊。 */
  clearTopCapsule?: boolean;
}

/** 同名卡片区分行：无边框轻底衬分支徽标 + 引擎/模型 + 启动时间（单行定高，避免视觉叠框与图标语义撞车）。 */
export function CardDisambiguationMeta({
  info,
  lang,
  clearTopCapsule = false,
}: CardDisambiguationMetaProps): JSX.Element {
  const t = useT();
  const branchLabel =
    info.branchRole === 'parent'
      ? t('mcBranchParent')
      : info.branchRole === 'switched'
        ? t('mcBranchSwitched')
        : info.branchRole === 'fork'
          ? t('mcBranchFork')
          : undefined;
  const BranchIcon =
    info.branchRole === 'switched'
      ? ArrowLeftRight
      : info.branchRole === 'fork'
        ? GitFork
        : CircleDot;
  const engineAndModel = info.modelId ? `${info.engineLabel} · ${info.modelId}` : info.engineLabel;
  const startLabel =
    info.createdAt != null ? formatCardStartTime(info.createdAt, undefined, Boolean(info.showSeconds)) : undefined;
  const fullStartedAt =
    info.createdAt != null
      ? t('mcCardStartedAt', {
          time: new Date(info.createdAt).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US'),
        })
      : undefined;
  const tooltip = [branchLabel, engineAndModel, fullStartedAt].filter(Boolean).join(' · ');

  return (
    <div data-mc-disambig="" className={`${clearTopCapsule ? 'mt-2' : 'mt-1'} flex min-w-0`}>
      <Tip content={tooltip} side="bottom" align="start">
        <span className="flex w-fit max-w-full min-w-0 items-center gap-1.5 text-[10.5px] leading-4 text-ink-faint">
          {branchLabel && (
            <span className="inline-flex h-4 shrink-0 items-center gap-0.5 whitespace-nowrap rounded bg-bg-hover/80 px-1.5 text-[10px] leading-none text-ink-soft">
              <BranchIcon size={10} className="shrink-0" />
              {branchLabel}
            </span>
          )}
          <span className="min-w-0 truncate text-[10.5px] leading-4 text-ink-faint">{engineAndModel}</span>
          {startLabel && (
            <span className="shrink-0 whitespace-nowrap text-[10px] leading-4 tabular-nums text-ink-faint">
              {startLabel}
            </span>
          )}
        </span>
      </Tip>
    </div>
  );
}
