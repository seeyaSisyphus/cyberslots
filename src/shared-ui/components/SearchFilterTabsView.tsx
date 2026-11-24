/**
 * SearchFilterTabsView — 跨端会话搜索分类筛选标签栏（All / Titles / Messages）。
 *
 * 桌面 `GlobalSearchDialog`（`desktop-bar`）、归档搜索框内嵌（`desktop-inline`）
 * 与手机 `SearchSheet`（`mobile`）的唯一实现；文案经 `labels` 注入（R7-P 纯净）。
 */

import { FileText, MessageSquare, SlidersHorizontal } from 'lucide-react';

import type { SearchFilterMode } from '@shared/searchModel';
import type { SessionSearchCounts } from '../hooks/useSessionSearchController';

export type SearchFilterTabsVariant = 'desktop-bar' | 'desktop-inline' | 'mobile';

export interface SearchFilterTabsLabels {
  readonly all: string;
  readonly titles: string;
  readonly messages: string;
  readonly tabHint?: string;
}

export interface SearchFilterTabsViewProps {
  readonly activeMode: SearchFilterMode;
  readonly counts: SessionSearchCounts;
  readonly showCounts: boolean;
  readonly onChange: (mode: SearchFilterMode) => void;
  readonly labels: SearchFilterTabsLabels;
  readonly variant?: SearchFilterTabsVariant;
  readonly className?: string;
}

const FILTER_MODES: readonly SearchFilterMode[] = ['all', 'titles', 'messages'];

function modeLabel(mode: SearchFilterMode, labels: SearchFilterTabsLabels): string {
  if (mode === 'titles') return labels.titles;
  if (mode === 'messages') return labels.messages;
  return labels.all;
}

function modeIcon(mode: SearchFilterMode, variant: SearchFilterTabsVariant): JSX.Element | null {
  if (variant === 'desktop-inline') return null;
  if (mode === 'titles') return <FileText size={12} className="shrink-0 self-center" />;
  if (mode === 'messages') return <MessageSquare size={12} className="shrink-0 self-center" />;
  return null;
}

export function SearchFilterTabsView({
  activeMode,
  counts,
  showCounts,
  onChange,
  labels,
  variant = 'desktop-bar',
  className = '',
}: SearchFilterTabsViewProps): JSX.Element {
  const isInline = variant === 'desktop-inline';
  const isMobile = variant === 'mobile';

  const containerClass = isInline
    ? `ml-0.5 flex shrink-0 items-center gap-0.5 border-l border-line/60 pl-1.5 ${className}`.trim()
    : isMobile
      ? `flex shrink-0 items-center gap-1.5 px-4 pb-2.5 pt-0.5 ${className}`.trim()
      : `flex shrink-0 items-center justify-between border-b border-line/40 bg-bg-panel/40 px-4 py-1.5 ${className}`.trim();

  const renderButtons = (): JSX.Element[] =>
    FILTER_MODES.map((mode) => {
      const active = activeMode === mode;
      const btnClass = isInline
        ? `flex shrink-0 items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium transition ${
            active ? 'bg-bg-active text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
          }`
        : isMobile
          ? `flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[12px] font-medium transition active:scale-[0.98] ${
              active ? 'bg-accent/15 text-accent shadow-sm' : 'bg-bg-panel/50 text-ink-soft'
            }`
          : `flex items-center gap-1.5 rounded-xl px-3 py-1 text-xs font-medium transition ${
              active ? 'bg-bg-active text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
            }`;

      const badgeClass = isInline
        ? 'rounded-md bg-bg-active px-1.5 text-[9.5px] tabular-nums text-ink-faint'
        : isMobile
          ? 'rounded-md bg-bg/80 px-2 py-0.5 text-[10px] tabular-nums text-ink-faint'
          : 'rounded-md bg-bg-active px-1.5 text-[10px] tabular-nums text-ink-faint';

      return (
        <button
          key={mode}
          type="button"
          onClick={() => onChange(mode)}
          className={btnClass}
        >
          {modeIcon(mode, variant)}
          <span>{modeLabel(mode, labels)}</span>
          {showCounts && <span className={badgeClass}>{counts[mode]}</span>}
        </button>
      );
    });

  if (variant === 'desktop-bar') {
    return (
      <div className={containerClass}>
        <div className="flex items-center gap-1">{renderButtons()}</div>
        {labels.tabHint ? (
          <div className="hidden items-center gap-1 text-[11px] text-ink-faint md:flex">
            <SlidersHorizontal size={11} className="self-center" />
            <span>{labels.tabHint}</span>
          </div>
        ) : null}
      </div>
    );
  }

  return <div className={containerClass}>{renderButtons()}</div>;
}
