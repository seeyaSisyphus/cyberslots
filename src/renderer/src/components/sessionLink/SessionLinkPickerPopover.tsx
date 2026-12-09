import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import { Link2, Search, X } from 'lucide-react';

import type { SessionLinkCandidate, SessionLinkDraftItem, SessionLinkMode } from '@shared/sessionLink';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { useT } from '../../i18n';
import PopoverSurface from '../PopoverSurface';
import { Tip } from '../Tip';
import {
  SessionLinkCandidateList,
  useSessionLinkCandidateSearch,
  useSessionLinkCandidateTree,
} from './AtSessionMenu';
import { SessionLinkModeIcon } from './SessionLinkModeIcon';

export interface SessionLinkTriggerButtonProps {
  buttonRef: RefObject<HTMLButtonElement>;
  active: boolean;
  count: number;
  open: boolean;
  disabled?: boolean;
  onClick: () => void;
}

/** 底栏内联触发钮（仅当用户将「关联对话」拖拽到底栏或从 `+` 菜单唤起时使用）。 */
export function SessionLinkTriggerButton({
  buttonRef,
  active,
  count,
  open,
  disabled = false,
  onClick,
}: SessionLinkTriggerButtonProps): JSX.Element {
  const t = useT();
  return (
    <Tip content={t('composerSettingsActionSessionLink')}>
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        aria-label={t('composerSettingsActionSessionLink')}
        aria-expanded={open}
        onClick={onClick}
        className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-ui transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 ${
          active ? 'bg-accent-soft font-medium text-accent' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
        }`}
      >
        <Link2 size={13} className="shrink-0" />
        {count > 1 ? <span className="text-[11px] leading-none tabular-nums">{count}</span> : null}
      </button>
    </Tip>
  );
}

export interface SessionLinkPickerPopoverProps {
  hostSessionId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchorRef: RefObject<HTMLButtonElement>;
  draftLinks: readonly SessionLinkDraftItem[];
  onPick: (candidate: SessionLinkCandidate, mode: SessionLinkMode) => void;
  onRemoveLink: (linkId: string) => void;
  onClearLinks: () => void;
}

export function SessionLinkPickerPopover({
  hostSessionId,
  open,
  onOpenChange,
  anchorRef,
  draftLinks,
  onPick,
  onRemoveLink,
  onClearLinks,
}: SessionLinkPickerPopoverProps): JSX.Element {
  const t = useT();
  const { menuOpen, leaving } = useMenuAnimation(open);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  const dismiss = useCallback(() => onOpenChange(false), [onOpenChange]);
  useEscClose(open, dismiss);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setActive(0);
    }
  }, [open]);

  const { items, loading } = useSessionLinkCandidateSearch(hostSessionId, open, open ? query : null);
  const candidateTree = useSessionLinkCandidateTree(hostSessionId, items, open);
  const visibleItems = candidateTree.flatCandidates;
  useEffect(() => setActive(0), [query]);

  const activeClamped = visibleItems.length > 0 ? Math.min(active, visibleItems.length - 1) : 0;
  const linkedModes = useMemo(() => {
    const map = new Map<string, SessionLinkMode>();
    for (const item of draftLinks) map.set(item.targetSessionId, item.mode);
    return map;
  }, [draftLinks]);

  const handlePick = (candidate: SessionLinkCandidate, mode: SessionLinkMode): void => {
    if (mode === 'dispatch' && candidate.archived) return;
    onPick(candidate, mode);
    dismiss();
  };

  return (
    <PopoverSurface
      open={menuOpen}
      leaving={leaving}
      anchorRef={anchorRef}
      align="top-start"
      gap={6}
      z="z-40"
      backdropZ="z-30"
      fitViewport
      onDismiss={dismiss}
      source="composer.sessionLink"
    >
      <div
        data-testid="session-link-picker-popover"
        className="flex w-[376px] max-w-[calc(100vw-24px)] max-h-[min(420px,calc(100vh-120px))] flex-col overflow-hidden rounded-[18px] border border-line/70 bg-bg-input shadow-xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 px-3.5 pt-2.5 pb-1.5">
          <span className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
            <Link2 size={13} className="shrink-0 text-accent" />
            <span>{t('sessionLinkPickerTitle')}</span>
          </span>
          {draftLinks.length > 0 ? (
            <button
              type="button"
              onClick={onClearLinks}
              className="text-[11px] text-ink-faint transition hover:text-ink"
            >
              {t('sessionLinkPickerClear')}
            </button>
          ) : null}
        </div>

        <div className="shrink-0 px-3 pb-2">
          <div className="flex items-center gap-2 rounded-lg border border-line bg-bg px-2.5 py-1">
            <Search size={12} className="shrink-0 text-ink-faint" />
            <input
              type="text"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  if (visibleItems.length > 0) {
                    setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : visibleItems.length - 1)) % visibleItems.length);
                  }
                } else if (e.key === 'Enter' && visibleItems.length > 0) {
                  e.preventDefault();
                  handlePick(visibleItems[activeClamped]!, 'read');
                } else if (e.key === 'Tab' && visibleItems.length > 0) {
                  const picked = visibleItems[activeClamped]!;
                  if (!picked.archived) {
                    e.preventDefault();
                    handlePick(picked, 'dispatch');
                  }
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  dismiss();
                }
              }}
              placeholder={t('sessionLinkPickerSearchPlaceholder')}
              aria-label={t('sessionLinkPickerSearchPlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-ui text-ink outline-none placeholder:text-ink-faint/70"
            />
            {query ? (
              <button
                type="button"
                aria-label={t('sessionLinkPickerClear')}
                onClick={() => setQuery('')}
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-ink-faint hover:text-ink"
              >
                <X size={11} />
              </button>
            ) : null}
          </div>
        </div>

        {draftLinks.length > 0 ? (
          <div className="shrink-0 border-t border-line/60 px-3 py-1.5">
            <div className="mb-1 text-[10px] font-medium text-ink-faint">
              {t('sessionLinkPickerActiveLabel', { n: draftLinks.length })}
            </div>
            <div className="flex flex-wrap gap-1">
              {draftLinks.map((link) => (
                <span
                  key={link.id}
                  className={`inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] ${
                    link.mode === 'dispatch' ? 'bg-accent-soft text-accent' : 'bg-info/10 text-info'
                  }`}
                >
                  <SessionLinkModeIcon mode={link.mode} size={11} />
                  <span className="min-w-0 truncate">{link.targetTitle || link.targetSessionId}</span>
                  <button
                    type="button"
                    aria-label={t('sessionLinkRemoveChip')}
                    onClick={() => onRemoveLink(link.id)}
                    className="shrink-0 rounded p-0.5 opacity-70 hover:opacity-100"
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
            </div>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 border-t border-line/60">
          <SessionLinkCandidateList
            hostSessionId={hostSessionId}
            query={query}
            items={items}
            tree={candidateTree}
            active={activeClamped}
            loading={loading}
            maxHeightClass="max-h-60"
            linkedModes={linkedModes}
            onActiveChange={setActive}
            onPick={handlePick}
          />
        </div>

        <div className="shrink-0 border-t border-line px-3 py-1 text-[10.5px] text-ink-faint">
          {t('sessionLinkPickerHint')}
        </div>
      </div>
    </PopoverSurface>
  );
}
