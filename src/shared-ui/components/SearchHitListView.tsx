/**
 * SearchHitListView — 跨端会话搜索卡片内部的命中明细列表（标题命中 + 正文命中）。
 *
 * 由 `@shared/searchModel.shouldRenderSearchHitChildren` 驱动可见性：
 *  - `titles` 模式返回 `null`（消除单层平铺下的重复标题行）
 *  - `messages` 模式只渲染正文命中行（无正文命中则返回 `null`）
 *  - `all` 模式保留既定结构（标题命中行 + 正文命中行）
 */

import { FileText, Sparkles, User } from 'lucide-react';

import { shouldRenderSearchHitChildren, type SearchFilterMode } from '@shared/searchModel';
import { HighlightText } from './HighlightText';

export interface SearchHitItemLike {
  readonly sessionId: string;
  readonly messageId?: string;
  readonly kind: 'title' | 'content';
  readonly snippet: string;
  readonly msgKind?: string;
}

export interface SearchHitButtonProps {
  readonly selected?: boolean;
  readonly 'data-hit-index'?: number;
  readonly onMouseEnter?: () => void;
  readonly trailingHint?: string;
  readonly className?: string;
}

export interface SearchHitListViewLabels {
  readonly titleMatch: string;
  readonly senderUser: string;
  readonly senderAssistant: string;
  readonly openHint?: string;
  readonly jumpHint?: string;
}

export type SearchHitListVariant = 'desktop' | 'compact' | 'mobile';

export interface SearchHitListViewProps<THit extends SearchHitItemLike = SearchHitItemLike> {
  readonly sessionId: string;
  readonly titleText?: string;
  readonly titleHit?: THit;
  readonly contentHits: readonly THit[];
  readonly query: string;
  readonly filterMode: SearchFilterMode;
  readonly onSelectTitle?: () => void;
  readonly onSelectContent?: (hit: THit, index: number) => void;
  readonly getTitleButtonProps?: () => SearchHitButtonProps;
  readonly getContentButtonProps?: (hit: THit, index: number) => SearchHitButtonProps;
  readonly labels: SearchHitListViewLabels;
  readonly variant?: SearchHitListVariant;
  readonly showTitleIcon?: boolean;
  readonly showTrailingHints?: boolean;
  readonly className?: string;
}

export function SearchHitListView<THit extends SearchHitItemLike = SearchHitItemLike>({
  sessionId,
  titleText,
  titleHit,
  contentHits,
  query,
  filterMode,
  onSelectTitle,
  onSelectContent,
  getTitleButtonProps,
  getContentButtonProps,
  labels,
  variant = 'desktop',
  showTitleIcon = false,
  showTrailingHints = false,
  className = '',
}: SearchHitListViewProps<THit>): JSX.Element | null {
  if (!shouldRenderSearchHitChildren({ titleHit, contentHits }, filterMode)) {
    return null;
  }

  const isMobile = variant === 'mobile';
  const isCompact = variant === 'compact';

  const containerClass = isMobile
    ? `space-y-1.5 pt-0.5 ${className}`.trim()
    : isCompact
      ? `pl-6 pr-1 mt-0.5 flex flex-col gap-1 ${className}`.trim()
      : `flex flex-col gap-1 ${className}`.trim();

  const titleExtra = filterMode !== 'messages' && titleHit ? getTitleButtonProps?.() : undefined;
  const resolvedTitle = titleText ?? titleHit?.snippet ?? '';
  const titleHint = titleExtra?.trailingHint ?? (showTrailingHints ? labels.openHint : undefined);

  const titleBtnClass = isMobile
    ? `flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left transition active:scale-[0.99] ${
        titleExtra?.selected ? 'bg-bg-hover' : 'bg-bg/80'
      }`
    : isCompact
      ? `flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left transition ${
          titleExtra?.selected ? 'bg-bg-hover' : 'hover:bg-bg-hover'
        }`
      : `group relative flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left transition ${
          titleExtra?.selected ? 'bg-bg-hover' : 'bg-bg/40 hover:bg-bg-hover/60'
        }`;

  return (
    <div className={containerClass}>
      {filterMode !== 'messages' && titleHit && (
        <button
          key={`hit-title-${sessionId}`}
          type="button"
          data-hit-index={titleExtra?.['data-hit-index']}
          onClick={onSelectTitle}
          onMouseEnter={titleExtra?.onMouseEnter}
          className={`${titleBtnClass} ${titleExtra?.className ?? ''}`.trim()}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="flex shrink-0 items-center gap-1 rounded-md bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
              {showTitleIcon && <FileText size={10} className="self-center" />}
              <span>{labels.titleMatch}</span>
            </span>
            <span
              className={`min-w-0 flex-1 truncate text-ink-soft ${isCompact ? 'text-[11.5px]' : 'text-xs'}`}
            >
              <HighlightText text={resolvedTitle} query={query} />
            </span>
          </div>
          {titleHint ? (
            <div className="flex shrink-0 items-center pl-2">
              <span
                className={`text-[11px] text-accent transition ${
                  titleExtra?.selected ? 'opacity-100' : 'opacity-0'
                }`}
              >
                ↵ {titleHint}
              </span>
            </div>
          ) : null}
        </button>
      )}

      {filterMode !== 'titles' &&
        contentHits.map((hit, idx) => {
          const extra = getContentButtonProps?.(hit, idx);
          const isUser = hit.msgKind === 'user';
          const hint = extra?.trailingHint ?? (showTrailingHints ? labels.jumpHint : undefined);

          const btnClass = isMobile
            ? `flex w-full flex-col gap-1 rounded-xl px-2.5 py-2 text-left transition active:scale-[0.99] ${
                extra?.selected ? 'bg-bg-hover' : 'bg-bg/80'
              }`
            : isCompact
              ? `flex min-w-0 flex-col gap-0.5 rounded-lg px-2 py-1 text-left transition ${
                  extra?.selected ? 'bg-bg-hover' : 'hover:bg-bg-hover'
                }`
              : `group relative flex w-full flex-col gap-1 rounded-xl px-2.5 py-2 text-left transition ${
                  extra?.selected ? 'bg-bg-hover' : 'bg-bg/40 hover:bg-bg-hover/60'
                }`;

          const roleBadgeTone = isUser
            ? 'bg-accent/15 text-accent'
            : isMobile
              ? 'bg-bg-panel text-ink-soft'
              : 'bg-bg-active text-ink-soft';

          return (
            <button
              key={`hit-content-${sessionId}-${hit.messageId ?? idx}`}
              type="button"
              data-hit-index={extra?.['data-hit-index']}
              onClick={() => onSelectContent?.(hit, idx)}
              onMouseEnter={extra?.onMouseEnter}
              className={`${btnClass} ${extra?.className ?? ''}`.trim()}
            >
              <div className="flex items-center justify-between">
                <span
                  className={`flex w-max max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${roleBadgeTone}`}
                >
                  {isUser ? (
                    <User size={10} className="shrink-0 self-center" />
                  ) : (
                    <Sparkles size={10} className="shrink-0 self-center" />
                  )}
                  <span className="truncate">{isUser ? labels.senderUser : labels.senderAssistant}</span>
                </span>
                {hint ? (
                  <span
                    className={`text-[11px] text-accent transition ${
                      extra?.selected ? 'opacity-100' : 'opacity-0'
                    }`}
                  >
                    ↵ {hint}
                  </span>
                ) : null}
              </div>

              <div
                className={
                  isCompact
                    ? 'line-clamp-2 pb-0.5 text-[11.5px] leading-normal text-ink-soft'
                    : 'line-clamp-2 text-xs leading-relaxed text-ink-soft'
                }
              >
                <HighlightText text={hit.snippet} query={query} />
              </div>
            </button>
          );
        })}
    </div>
  );
}
