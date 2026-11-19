/**
 * CompactionCardView — 上下文压缩卡片跨端共享表现层（唯一实现）。
 *
 * 桌面端（`src/renderer/src/components/CompactionCard.tsx`）与移动端
 * （`mobile/src/components/CompactionCard.tsx`）都是 memo 适配器：只负责用本端
 * `useT()` 注入 6 条文案与端点自有的 `BrandSpinner`，并声明 `wrapMetrics`
 * 跨端排版分叉（移动端 true：指标行允许换行）。
 *
 * 分支顺序**逐字保留**（历史事故的不可变判据）：
 *   failed/canceled → in_progress → !parsed（空标题返回 null）→ completed。
 * 终态分支必须排在 in_progress 之前：终态卡标题往往仍是「正在压缩上下文…」，
 * 否则中断/重启留下的卡会被重新判成进行中并永远转圈。
 *
 * 样式统一为 class 形式：border-err/35、border-line/35、text-err —— 移动端旧实现
 * 的 inline color-mix 已移除（两端与 withAlpha 等价）。
 */

import { CircleAlert, FoldVertical } from 'lucide-react';
import type { ReactNode } from 'react';

import { parseCompaction, isBareCompactionMarker, isGenericCompactionLabel } from '@shared/compaction';

export interface CompactionCardViewLabels {
  failed: string;
  notCompacted: string;
  compacting: string;
  autoCompacted: string;
  compacted: string;
  tokensSaved: string;
  unknown?: string;
}

export interface CompactionCardViewProps {
  title?: string;
  status?: string;
  fallbackSettled?: boolean;
  text?: string;
  className?: string;
  /** 由调用端 `useT()` 注入的 6 条文案（共享层禁止依赖 i18n）。 */
  labels: CompactionCardViewLabels;
  /** 进行态指示器（桌面/移动各自实现，共享层不依赖品牌组件）。 */
  spinner: ReactNode;
  /** 移动端为 true：指标行用 flex-wrap；桌面端 false：单行 gap-1.5。 */
  wrapMetrics?: boolean;
}

export function CompactionCardView({
  title,
  status,
  fallbackSettled,
  text,
  className = '',
  labels,
  spinner,
  wrapMetrics = false,
}: CompactionCardViewProps): JSX.Element | null {
  const raw = title || text || '';
  const parsed = parseCompaction(raw);
  // 纯标记（「已压缩上下文」）已由标题标签逐字呈现，兜底正文再铺一遍即双写。
  // 判定用**清洗后的** fallbackTitle（历史合并形态「正在压缩上下文…已压缩上下文」
  // 清洗完同样是纯标记）。
  const fallback = parsed && !isBareCompactionMarker(parsed.fallbackTitle) ? parsed.fallbackTitle : undefined;
  /** 标题原文（裁剪空白）。既是失败卡的「原因行」来源，也是不可解析标题的唯一展示体。 */
  const trimmedRaw = raw.trim();

  // 压缩失败 / 未发生压缩（2026-09-30 事故）：压缩回合被上游拒收（400 超窗）时
  // 引擎不会发 compact_boundary，卡由适配器在**回合收尾**兜底下发
  // （ClaudeAdapter.finishTurn）——「没压成」绝不能落到下面「已压缩上下文」标签上。
  //
  // **必须排在「进行中」判定之前**：终态卡的标题往往仍是「正在压缩上下文…」
  // （中断/重启留下的卡由加载期收敛成 canceled，标题不改；dispose 路径也不会补
  // 完成帧），而下面那条 in_progress 判据是 `status !== 'completed' && parsed 是
  // 进行态` —— 它会把这些**终态**卡重新判成进行中，令本分支永不可达（审核实证）。
  if (status === 'failed' || status === 'canceled') {
    const failed = status === 'failed';
    const label = failed ? labels.failed : labels.notCompacted;
    // 原因行：适配器把引擎原文写进了 title（失败帧唯一的落库通道）。旧实现整个丢弃它，
    // 于是「Nothing to compact (session too small)」这类唯一可诊断的文案用户永远看不到。
    // 两类不铺：① 命中**通用标签集合**（zh+en 两份 + 各引擎短标题，单一真源
    //   isGenericCompactionLabel）—— 只比当前语言会在跨语言查看时双写；
    // ② 本身是**纯标记**（如中断留下的「正在压缩上下文…」）—— 不含诊断信息，只是噪声
    //   （且会让「终态卡不得复读进行态文案」的既有断言失效）。
    const detail =
      trimmedRaw && !isGenericCompactionLabel(trimmedRaw) && !isBareCompactionMarker(trimmedRaw)
        ? trimmedRaw
        : undefined;
    return (
      <div
        className={`w-full rounded-2xl border bg-bg-panel/60 px-3.5 py-2.5 my-2 text-[12px] select-none ${failed ? 'border-err/35' : 'border-line/35'} ${className}`}
      >
        <div className="flex items-center gap-2 min-w-0">
          {failed ? (
            <CircleAlert size={13} className="shrink-0 text-err" />
          ) : (
            <FoldVertical size={13} className="shrink-0 text-ink-faint" />
          )}
          <span className={`font-medium truncate ${failed ? 'text-err' : 'text-ink-soft'}`}>
            {label}
          </span>
        </div>
        {detail && (
          <div className="mt-1.5 w-full min-w-0 max-h-40 overflow-y-auto overscroll-contain scroll-quiet whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-ink-faint pl-[21px]">
            {detail}
          </div>
        )}
      </div>
    );
  }

  // 如果状态明确为进行中，或者解析出进行态且未标为已完成
  const inProgress = !fallbackSettled && (status === 'in_progress' || (status !== 'completed' && parsed?.status === 'in_progress'));

  if (fallbackSettled) {
    return (
      <div className={`flex w-full items-center gap-2 rounded-2xl border border-line/35 bg-bg-panel/60 px-3.5 py-2.5 my-2 text-[12px] select-none ${className}`}>
        <FoldVertical size={13} className="shrink-0 text-ink-faint" />
        <span className="font-medium text-ink-faint">{labels.unknown ?? labels.notCompacted}</span>
      </div>
    );
  }

  if (inProgress) {
    return (
      <div
        className={`flex w-full items-center justify-between gap-2 rounded-2xl border border-accent/25 bg-bg-panel/60 px-3.5 py-2.5 my-2 text-[12px] select-none shadow-[0_2px_12px_rgba(212,168,83,0.06)] ${className}`}
      >
        <div className="flex items-center gap-2 min-w-0">
          {spinner}
          <span className="activity-text font-medium leading-none" data-text={labels.compacting}>
            {labels.compacting}
          </span>
        </div>
      </div>
    );
  }

  const isAuto = parsed?.isAuto ?? /自动/.test(raw);
  const titleLabel = isAuto ? labels.autoCompacted : labels.compacted;
  const hasMetrics = !!(parsed?.beforeTokens && parsed?.afterTokens);

  // 标题**不是任何已知压缩形态**（parseCompaction 返回 null）⇒ 绝不冒认成功。
  // 旧实现无条件贴「已压缩上下文」标签、并把标题整个丢弃 —— 于是一张 `status:'completed'`
  // 的失败/异常回执（omp 实测：`Compaction failed: Nothing to compact (session too small)`）
  // 被伪装成一次成功压缩，且看不出压了多少（2026-10-03 事故）。
  // 这里如实铺出标题原文；空白标题退化为不渲染，杜绝只有边框的空壳。
  if (!parsed) {
    if (!trimmedRaw) return null;
    return (
      <div
        className={`w-full rounded-2xl border border-line/35 bg-bg-panel/60 px-3.5 py-2.5 my-2 text-[12px] select-none ${className}`}
      >
        <div className="flex items-start gap-2 min-w-0">
          <FoldVertical size={13} className="mt-0.5 shrink-0 text-ink-faint" />
          <div className="w-full min-w-0 max-h-40 overflow-y-auto overscroll-contain scroll-quiet whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-ink-soft">
            {trimmedRaw}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`w-full rounded-2xl border border-line/35 bg-bg-panel/60 px-3.5 py-2.5 my-2 text-[12px] select-none space-y-1.5 ${className}`}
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
            <span className="text-[10px] font-sans opacity-90">{labels.tokensSaved}</span>
          </div>
        )}
      </div>

      {/* 次行：占用变化细节（前后对比），纯文本无嵌套小方盒，pl-[21px] 与首行文字贯通 */}
      {hasMetrics ? (
        <div
          className={`${
            wrapMetrics ? 'flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5' : 'flex items-baseline gap-1.5'
          } font-mono tabular-nums text-[11.5px] text-ink-faint pl-[21px]`}
        >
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
}
