/**
 * SearchSessionCardView — 跨端会话搜索结果分组/单行卡片视图（唯一实现）。
 *
 * 两种形态由 `filterMode` 与 `@shared/searchModel` 驱动：
 *  1. `titles` 模式：单层平铺圆角行按钮（无折叠箭头、无匹配数角标、无子命中列表），
 *     可选 `trailingSlot`（桌面端 `CornerDownLeft`）或外侧 `leadingSlot` / `trailingActionsSlot`。
 *  2. `all` / `messages` 模式：大圆角分组卡片容器，头部主按钮仅在 `isSearchGroupFoldable`
 *     为真时作为折叠开关（附 `aria-expanded`）；绝不在头部右侧渲染 `↵ Expand/Collapse/Open` 文字。
 */

import { ChevronDown, ChevronRight } from 'lucide-react';
import type { ReactElement, ReactNode } from 'react';

import {
  isSearchGroupFoldable,
  shouldRenderSearchHitChildren,
  type SearchFilterMode,
} from '@shared/searchModel';
import { HighlightText } from './HighlightText';

export type SearchSessionCardVariant = 'desktop' | 'compact' | 'mobile';

export interface SearchSessionCardViewLabels {
  readonly expandMatches: string;
  readonly collapseMatches: string;
  readonly openConversation: string;
  readonly matchesCount: (count: number) => string;
  readonly colon: string;
}

export interface SearchSessionCardHeaderButtonProps {
  readonly 'data-hit-index'?: number;
  readonly onMouseEnter?: () => void;
  readonly className?: string;
}

export interface SearchSessionCardHeaderWrapContext {
  readonly foldable: boolean;
  readonly collapsed: boolean;
  readonly actionLabel: string;
}

export interface SearchSessionCardViewProps {
  readonly sessionId: string;
  readonly title: string;
  readonly engine?: string;
  readonly query: string;
  readonly filterMode: SearchFilterMode;
  readonly totalMatches: number;
  readonly contentHitsCount: number;
  readonly hasTitleHit?: boolean;
  readonly collapsed?: boolean;
  readonly selected?: boolean;
  readonly onToggleCollapse?: () => void;
  readonly onOpenSession: () => void;
  readonly onHeaderClick?: () => void;
  readonly renderEngineIcon?: (engine: string) => ReactNode;
  readonly engineSlot?: ReactNode;
  readonly inlineMetaSlot?: ReactNode;
  readonly timeText?: string;
  readonly leadingSlot?: ReactNode;
  readonly trailingSlot?: ReactNode;
  readonly trailingActionsSlot?: ReactNode;
  readonly headerButtonProps?: SearchSessionCardHeaderButtonProps;
  readonly wrapHeader?: (
    button: ReactElement,
    context: SearchSessionCardHeaderWrapContext,
  ) => ReactNode;
  readonly labels: SearchSessionCardViewLabels;
  readonly variant?: SearchSessionCardVariant;
  readonly dataSessionId?: string;
  readonly className?: string;
  readonly children?: ReactNode;
}

const NON_EMPTY_CONTENT_STUB = [{ sessionId: '' }] as const;
const EMPTY_CONTENT_STUB = [] as const;

export function SearchSessionCardView({
  sessionId,
  title,
  engine,
  query,
  filterMode,
  totalMatches,
  contentHitsCount,
  hasTitleHit = false,
  collapsed = false,
  selected = false,
  onToggleCollapse,
  onOpenSession,
  onHeaderClick,
  renderEngineIcon,
  engineSlot,
  inlineMetaSlot,
  timeText,
  leadingSlot,
  trailingSlot,
  trailingActionsSlot,
  headerButtonProps,
  wrapHeader,
  labels,
  variant = 'desktop',
  dataSessionId,
  className = '',
  children,
}: SearchSessionCardViewProps): JSX.Element {
  const isMobile = variant === 'mobile';
  const isCompact = variant === 'compact';
  const hasSiblingSlots = Boolean(leadingSlot) || Boolean(trailingActionsSlot);
  const engineNode = engineSlot ?? (engine ? renderEngineIcon?.(engine) : null);

  const titleTextClass = isMobile
    ? 'min-w-0 flex-1 truncate text-[13px] font-semibold text-ink'
    : isCompact
      ? 'min-w-0 flex-1 truncate text-ui text-ink'
      : 'min-w-0 flex-1 truncate text-xs font-semibold text-ink';

  // 仅标题模式：单层平铺圆角行，无折叠箭头、无匹配数角标、无子命中列表
  if (filterMode === 'titles') {
    const ariaLabel = `${title}${labels.colon}${labels.openConversation}`;
    const flatSurfaceClass = isMobile
      ? selected
        ? 'bg-bg-hover'
        : 'bg-bg-panel/70 active:scale-[0.98] active:bg-bg-panel'
      : isCompact
        ? selected
          ? 'border border-transparent bg-bg-hover'
          : 'border border-transparent hover:bg-bg-hover'
        : selected
          ? 'border border-line/40 bg-bg-hover'
          : 'border border-line/40 bg-bg-panel/30 hover:bg-bg-hover/60';

    const flatPaddingClass = isMobile ? 'p-3.5' : isCompact ? 'px-3 py-2' : 'px-3.5 py-2.5';

    const flatButton = (
      <button
        type="button"
        data-hit-index={headerButtonProps?.['data-hit-index']}
        data-session-id={hasSiblingSlots ? undefined : dataSessionId}
        onClick={onHeaderClick ?? onOpenSession}
        onMouseEnter={headerButtonProps?.onMouseEnter}
        aria-label={ariaLabel}
        className={
          hasSiblingSlots
            ? `flex min-w-0 flex-1 items-center justify-between gap-2 text-left ${headerButtonProps?.className ?? ''}`.trim()
            : `group flex w-full items-center justify-between gap-2.5 rounded-2xl ${flatPaddingClass} text-left transition ${flatSurfaceClass} ${headerButtonProps?.className ?? ''} ${className}`.trim()
        }
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {engineNode}
          <span className={titleTextClass}>
            <HighlightText text={title} query={query} />
          </span>
          {inlineMetaSlot}
        </div>
        {(timeText || trailingSlot) && (
          <div className="flex shrink-0 flex-nowrap items-center gap-2 pl-2">
            {timeText ? (
              <span className="whitespace-nowrap text-[10.5px] tabular-nums text-ink-faint">{timeText}</span>
            ) : null}
            {trailingSlot}
          </div>
        )}
      </button>
    );

    const wrapped = wrapHeader
      ? wrapHeader(flatButton, { foldable: false, collapsed: false, actionLabel: labels.openConversation })
      : flatButton;

    if (!hasSiblingSlots) {
      return <>{wrapped}</>;
    }

    return (
      <div
        data-session-id={dataSessionId}
        className={`group flex w-full items-center gap-2.5 rounded-2xl ${flatPaddingClass} transition ${flatSurfaceClass} ${className}`.trim()}
      >
        {leadingSlot}
        {wrapped}
        {trailingActionsSlot}
      </div>
    );
  }

  // 全部 / 仅消息模式：大圆角分组卡片，头部无嵌套 button
  const groupProbe = {
    titleHit: hasTitleHit ? { sessionId } : undefined,
    contentHits: contentHitsCount > 0 ? NON_EMPTY_CONTENT_STUB : EMPTY_CONTENT_STUB,
  };
  const foldable = isSearchGroupFoldable(groupProbe, filterMode);
  const isCollapsed = foldable && collapsed;
  const showChildren = !isCollapsed && shouldRenderSearchHitChildren(groupProbe, filterMode);
  const actionLabel = foldable
    ? isCollapsed
      ? labels.expandMatches
      : labels.collapseMatches
    : labels.openConversation;
  const headerAriaLabel = `${title}${labels.colon}${actionLabel}`;

  const cardContainerClass = isMobile
    ? `rounded-2xl bg-bg-panel/70 p-3.5 space-y-2 transition ${className}`.trim()
    : isCompact
      ? `flex flex-col gap-1 rounded-2xl border border-line/40 bg-bg-panel/30 p-2 transition ${className}`.trim()
      : `flex flex-col gap-1.5 rounded-2xl border border-line/40 bg-bg-panel/30 p-2.5 transition ${className}`.trim();

  const headerBtnClass = isMobile
    ? `flex min-w-0 ${hasSiblingSlots ? 'flex-1' : 'w-full'} items-center justify-between text-left active:opacity-70 ${
        selected ? 'rounded-lg bg-bg-hover' : ''
      }`
    : isCompact
      ? `flex min-w-0 ${hasSiblingSlots ? 'flex-1' : 'w-full'} items-center justify-between rounded-lg px-1.5 py-1 text-left transition ${
          selected ? 'bg-bg-hover' : 'hover:bg-bg-hover'
        }`
      : `flex min-w-0 ${hasSiblingSlots ? 'flex-1' : 'w-full'} items-center justify-between rounded-lg px-1.5 py-1 text-left transition ${
          selected ? 'bg-bg-hover' : 'hover:bg-bg-hover/60'
        }`;

  const matchesBadgeClass = isMobile
    ? 'whitespace-nowrap rounded-md bg-bg/80 px-2 py-0.5 text-[10px] font-medium text-ink-soft'
    : 'whitespace-nowrap rounded-full bg-bg px-2 py-0.5 text-[10.5px] font-medium text-ink-soft';

  const headerButton = (
    <button
      type="button"
      data-hit-index={headerButtonProps?.['data-hit-index']}
      onClick={() => (onHeaderClick ? onHeaderClick() : foldable ? onToggleCollapse?.() : onOpenSession())}
      onMouseEnter={headerButtonProps?.onMouseEnter}
      aria-expanded={foldable ? !isCollapsed : undefined}
      aria-label={headerAriaLabel}
      className={`${headerBtnClass} ${headerButtonProps?.className ?? ''}`.trim()}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {foldable &&
          (isCollapsed ? (
            <ChevronRight size={14} className="shrink-0 self-center text-ink-faint transition-transform" />
          ) : (
            <ChevronDown size={14} className="shrink-0 self-center text-ink-faint transition-transform" />
          ))}
        {engineNode}
        <span className={titleTextClass}>
          <HighlightText text={title} query={query} />
        </span>
        {inlineMetaSlot}
      </div>

      <div className="flex shrink-0 flex-nowrap items-center gap-2 pl-2">
        {timeText ? (
          <span className="whitespace-nowrap text-[10.5px] tabular-nums text-ink-faint">{timeText}</span>
        ) : null}
        <span className={matchesBadgeClass}>{labels.matchesCount(totalMatches)}</span>
        {trailingSlot}
      </div>
    </button>
  );

  const wrappedHeader = wrapHeader
    ? wrapHeader(headerButton, { foldable, collapsed: isCollapsed, actionLabel })
    : headerButton;

  return (
    <div data-session-id={dataSessionId} className={cardContainerClass}>
      {hasSiblingSlots ? (
        <div className="group flex min-w-0 items-center gap-2">
          {leadingSlot}
          {wrappedHeader}
          {trailingActionsSlot}
        </div>
      ) : (
        wrappedHeader
      )}
      {showChildren ? children : null}
    </div>
  );
}
