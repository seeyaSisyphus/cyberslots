import { memo } from 'react';
import { FoldVertical } from 'lucide-react';
import { BrandSpinner } from './BrandSpinner';
import { useT } from '../i18n';
import { parseCompaction, isBareCompactionMarker } from '@shared/compaction';

interface CompactionCardProps {
  title?: string;
  status?: string;
  text?: string;
  className?: string;
}

export const CompactionCard = memo(function CompactionCard({
  title,
  status,
  text,
  className = '',
}: CompactionCardProps): JSX.Element | null {
  const t = useT();
  const raw = title || text || '';
  const parsed = parseCompaction(raw);
  // 纯标记（「已压缩上下文」）已由标题标签逐字呈现，兜底正文再铺一遍即双写。
  // 判定用**清洗后的** fallbackTitle（历史合并形态「正在压缩上下文…已压缩上下文」
  // 清洗完同样是纯标记）。
  const fallback = parsed && !isBareCompactionMarker(parsed.fallbackTitle) ? parsed.fallbackTitle : undefined;

  // 如果状态明确为进行中，或者解析出进行态且未标为已完成
  const inProgress = status === 'in_progress' || (status !== 'completed' && parsed?.status === 'in_progress');

  if (inProgress) {
    return (
      <div
        className={`flex w-full items-center justify-between gap-2 rounded-2xl border border-accent/25 bg-bg-panel/60 px-3.5 py-2.5 my-2 text-[12px] select-none shadow-[0_2px_12px_rgba(212,168,83,0.06)] ${className}`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <BrandSpinner size={13} color="var(--accent)" />
          <span className="activity-text font-medium leading-none" data-text={t('compacting')}>
            {t('compacting')}
          </span>
        </div>
      </div>
    );
  }

  const isAuto = parsed?.isAuto ?? /自动/.test(raw);
  const titleLabel = isAuto ? t('contextAutoCompacted') : t('contextCompacted');
  const hasMetrics = !!(parsed?.beforeTokens && parsed?.afterTokens);

  return (
    <div
      className={`rounded-2xl border border-[color-mix(in_srgb,var(--line)_35%,transparent)] bg-bg-panel/60 px-3.5 py-2.5 my-2 text-[12px] w-full select-none space-y-1.5 ${className}`}
    >
      {/* 首行：状态与核心收益，两端对齐，0 嵌套盒 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <FoldVertical size={13} className="shrink-0 text-ink-faint" />
          <span className="font-medium text-ink-soft truncate">{titleLabel}</span>
        </div>
        {parsed?.savedTokens && (
          <div className="flex items-baseline gap-1 font-mono tabular-nums text-[11.5px] text-ok font-medium shrink-0">
            <span>−{parsed.savedTokens}</span>
            {parsed.savedPct && <span className="text-[10px] opacity-90">({parsed.savedPct})</span>}
            <span className="text-[10px] font-sans opacity-90">{t('tokensSaved')}</span>
          </div>
        )}
      </div>

      {/* 次行：占用变化细节（前后对比），纯文本无嵌套小方盒，pl-[21px] 与首行文字贯通 */}
      {hasMetrics ? (
        <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 font-mono tabular-nums text-[11.5px] text-ink-faint pl-[21px]">
          <span>{parsed.beforeTokens}</span>
          {parsed.beforePct && <span className="text-[10px] text-ink-faint/80 font-sans">({parsed.beforePct})</span>}
          <span className="text-ink-faint/60">→</span>
          <span className="text-ink font-medium">{parsed.afterTokens}</span>
          {parsed.afterPct && <span className="text-[10px] text-ink-faint/80 font-sans">({parsed.afterPct})</span>}
        </div>
      ) : fallback ? (
        <div className="w-full min-w-0 max-h-40 overflow-y-auto overscroll-contain scroll-quiet whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-ink-faint pl-[21px]">
          {fallback}
        </div>
      ) : null}
    </div>
  );
});

export default CompactionCard;
