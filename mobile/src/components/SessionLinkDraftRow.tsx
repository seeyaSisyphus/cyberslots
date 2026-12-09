/**
 * SessionLinkDraftRow — 移动端输入框内的跨对话引用/委派胶囊草稿行（横向滚动，零负坐标）。
 *
 * 点击胶囊 → 打开 `SessionLinkEditSheet`（切换 读/派、范围或自选回合）；
 * 点击胶囊右侧 `×` → 就地移除。
 */

import { memo } from 'react';
import { BookOpen, X, Zap } from 'lucide-react';

import type { SessionLinkDraftItem, SessionLinkReadScope } from '@shared/sessionLink';
import { useT } from '../i18n';

function scopeBadgeLabel(
  scope: SessionLinkReadScope,
  turnsCount: number | undefined,
  t: ReturnType<typeof useT>,
): string {
  switch (scope) {
    case 'last_turn':
      return t('sessionLinkScopeShortLastTurn');
    case 'recent_6':
      return t('sessionLinkScopeShortRecent6');
    case 'full_summary':
      return t('sessionLinkScopeShortFull');
    case 'turns':
      return turnsCount && turnsCount > 0 ? t('sessionLinkScopeShortTurns', { n: turnsCount }) : t('sessionLinkScopeShortRecent3');
    case 'recent_3':
    default:
      return t('sessionLinkScopeShortRecent3');
  }
}

export interface SessionLinkDraftRowProps {
  items: readonly SessionLinkDraftItem[];
  onEdit: (item: SessionLinkDraftItem) => void;
  onRemove: (linkId: string) => void;
  hasAttachmentsAbove?: boolean;
}

export const SessionLinkDraftRow = memo(function SessionLinkDraftRow({
  items,
  onEdit,
  onRemove,
  hasAttachmentsAbove = false,
}: SessionLinkDraftRowProps): JSX.Element | null {
  const t = useT();
  if (items.length === 0) return null;

  return (
    <div
      data-sessionlink-draft-row=""
      className={`view-enter flex gap-1.5 overflow-x-auto px-3.5 pb-0.5 no-scrollbar ${hasAttachmentsAbove ? 'pt-1' : 'pt-2'}`}
    >
      {items.map((item) => {
        const isDispatch = item.mode === 'dispatch';
        const turnsCount = (item.turnIds?.length ?? 0) || (item.turnIndices?.length ?? 0);
        const scopeTag = !isDispatch ? scopeBadgeLabel(item.readScope, turnsCount, t) : undefined;
        return (
          <div
            key={item.id}
            data-link-id={item.id}
            className={`inline-flex shrink-0 items-center gap-1 rounded-lg border py-1 pl-2 pr-1 text-[11.5px] leading-none ${
              isDispatch
                ? 'border-accent/45 bg-accent/12 text-ink'
                : 'border-info/35 bg-info/10 text-ink'
            }`}
          >
            <button
              type="button"
              onClick={() => onEdit(item)}
              className="flex min-w-0 items-center gap-1 text-left transition active:opacity-70"
            >
              {isDispatch ? (
                <Zap size={11} className="shrink-0 text-accent" />
              ) : (
                <BookOpen size={11} className="shrink-0 text-info" />
              )}
              <span className="max-w-[140px] truncate font-medium">
                {item.targetTitle || item.targetSessionId}
              </span>
              {scopeTag && (
                <span className="shrink-0 text-[10px] text-ink-faint">{scopeTag}</span>
              )}
            </button>
            <button
              type="button"
              onClick={() => onRemove(item.id)}
              aria-label={t('sessionLinkRemoveChip')}
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover"
            >
              <X size={10} strokeWidth={2.5} />
            </button>
          </div>
        );
      })}
    </div>
  );
});
