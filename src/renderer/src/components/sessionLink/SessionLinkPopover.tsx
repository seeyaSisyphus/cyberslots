import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ArrowUpRight, Trash2 } from 'lucide-react';

import type {
  SessionLinkDraftItem,
  SessionLinkOutlineResponse,
  SessionLinkReadScope,
  SessionLinkTurnOutlineItem,
} from '@shared/sessionLink';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { useT } from '../../i18n';
import { BrandSpinner } from '../brand';
import { CollapsibleGroup } from '../CollapsibleGroup';
import { EngineIcon } from '../EngineIcon';
import PopoverSurface from '../PopoverSurface';
import { Segmented, Toggle } from '../SettingsPrimitives';
import { Tip } from '../Tip';

export interface SessionLinkPopoverProps {
  hostSessionId: string;
  item: SessionLinkDraftItem | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  fallbackAnchorRef?: RefObject<HTMLElement | null>;
  onUpdate: (linkId: string, patch: Partial<SessionLinkDraftItem>) => void;
  onRemove: (linkId: string) => void;
  onNavigateTarget?: (targetSessionId: string) => void;
  /** Live outline loader (defaults to window.cyberslots?.sessionLinkOutline) */
  loadOutline?: (targetSessionId: string, hostSessionId: string) => Promise<SessionLinkOutlineResponse>;
}

async function defaultLoadOutline(
  hostSessionId: string,
  targetSessionId: string,
): Promise<SessionLinkOutlineResponse> {
  const outline = window.cyberslots?.sessionLinkOutline;
  if (!outline) throw new Error('sessionLinkOutline is unavailable');
  return outline({ hostSessionId, targetSessionId });
}

export function SessionLinkPopover({
  hostSessionId,
  item,
  open,
  onOpenChange,
  fallbackAnchorRef,
  onUpdate,
  onRemove,
  onNavigateTarget,
  loadOutline,
}: SessionLinkPopoverProps): JSX.Element | null {
  const t = useT();
  const { menuOpen, leaving } = useMenuAnimation(open);
  const dismiss = useCallback(() => onOpenChange(false), [onOpenChange]);
  const anchorRef = useRef<HTMLElement | null>(null);
  const popoverContentRef = useRef<HTMLDivElement | null>(null);
  const [, setAnchorRevision] = useState(0);
  const [outline, setOutline] = useState<SessionLinkOutlineResponse | null>(null);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [outlineError, setOutlineError] = useState<string | null>(null);
  const linkId = item?.id;
  const targetSessionId = item?.targetSessionId;
  const mode = item?.mode;
  const readScope = item?.readScope;

  useEscClose(open, dismiss);

  useLayoutEffect(() => {
    if (!menuOpen || !linkId) {
      anchorRef.current = null;
      return;
    }
    anchorRef.current = document.querySelector<HTMLElement>(`[data-link-id="${linkId}"]`)
      ?? fallbackAnchorRef?.current
      ?? null;
    setAnchorRevision((value) => value + 1);
    window.dispatchEvent(new Event('resize'));
  }, [menuOpen, linkId, fallbackAnchorRef]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: PointerEvent): void => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      const popEl = popoverContentRef.current;
      if (popEl?.contains(target)) return;
      const anchorEl = (linkId
        ? document.querySelector<HTMLElement>(`[data-link-id="${linkId}"]`)
        : null) ?? fallbackAnchorRef?.current;
      if (anchorEl?.contains(target)) return;
      dismiss();
    };
    document.addEventListener('pointerdown', onDocDown, true);
    return () => document.removeEventListener('pointerdown', onDocDown, true);
  }, [open, linkId, fallbackAnchorRef, dismiss]);

  useEffect(() => {
    if (!open || mode !== 'read' || readScope !== 'turns' || !targetSessionId) return;
    let active = true;
    setOutline(null);
    setOutlineError(null);
    setOutlineLoading(true);
    const request = loadOutline
      ? loadOutline(targetSessionId, hostSessionId)
      : defaultLoadOutline(hostSessionId, targetSessionId);
    void request
      .then((response) => {
        if (active) setOutline(response);
      })
      .catch((error: unknown) => {
        if (active) setOutlineError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (active) setOutlineLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, mode, readScope, hostSessionId, targetSessionId, loadOutline]);

  if (!item) return null;

  const scopeOptions: Array<{ id: SessionLinkReadScope; label: string }> = [
    { id: 'last_turn', label: t('sessionLinkScopeLastTurn') },
    { id: 'recent_3', label: t('sessionLinkScopeRecent3') },
    { id: 'recent_6', label: t('sessionLinkScopeRecent6') },
    { id: 'full_summary', label: t('sessionLinkScopeFullSummary') },
    { id: 'turns', label: t('sessionLinkScopeTurns') },
  ];
  const targetTitle = item.targetTitle || item.targetSessionId;

  const toggleTurn = (turn: SessionLinkTurnOutlineItem): void => {
    const selected = new Set(item.turnIds ?? []);
    if (selected.has(turn.id)) selected.delete(turn.id);
    else selected.add(turn.id);
    const selectedTurns = (outline?.turns ?? []).filter((entry) => selected.has(entry.id));
    onUpdate(item.id, {
      readScope: 'turns',
      turnIds: selectedTurns.map((entry) => entry.id),
      turnIndices: selectedTurns.map((entry) => entry.turnIndex),
    });
  };

  return (
    <PopoverSurface
      open={menuOpen}
      leaving={leaving}
      anchorRef={anchorRef}
      align="top-start"
      gap={8}
      z="z-40"
      backdropZ="z-30"
      fitViewport
      source="composer.sessionLink"
    >
      <div
        ref={popoverContentRef}
        className="max-h-[min(560px,var(--popover-avail-h,70vh))] w-[340px] max-w-[calc(100vw-24px)] overflow-y-auto overscroll-contain scroll-quiet rounded-2xl border border-line/70 bg-bg-panel p-2.5 shadow-xl text-ink"
      >
        <div className="flex items-start gap-2 px-0.5">
          {item.targetEngine ? (
            <span className="mt-0.5 shrink-0 self-center text-ink-faint">
              <EngineIcon engine={item.targetEngine} size={15} />
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            <Tip content={targetTitle} delay={500} onlyOverflow>
              <span className="block truncate text-[12.5px] font-medium leading-[18px] text-ink">{targetTitle}</span>
            </Tip>
            {item.crossWorkspace || item.archived ? (
              <div className="mt-1 flex flex-wrap gap-1">
                {item.crossWorkspace ? (
                  <span className="rounded-md bg-info/10 px-1.5 py-0.5 text-[9.5px] text-info">
                    {t('sessionLinkCrossWorkspaceBadge')}
                  </span>
                ) : null}
                {item.archived ? (
                  <span className="rounded-md bg-bg-active px-1.5 py-0.5 text-[9.5px] text-ink-faint">
                    {t('sessionLinkArchivedBadge')}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {onNavigateTarget ? (
              <Tip content={t('sessionLinkOpenTarget')}>
                <button
                  type="button"
                  aria-label={t('sessionLinkOpenTarget')}
                  onClick={() => {
                    onNavigateTarget(item.targetSessionId);
                    dismiss();
                  }}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                >
                  <ArrowUpRight size={14} />
                </button>
              </Tip>
            ) : null}
            <Tip content={t('sessionLinkRemoveChip')}>
              <button
                type="button"
                aria-label={t('sessionLinkRemoveChip')}
                onClick={() => {
                  onRemove(item.id);
                  dismiss();
                }}
                className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-err active:scale-95"
              >
                <Trash2 size={14} />
              </button>
            </Tip>
          </div>
        </div>

        <div className="no-scrollbar mt-2 overflow-x-auto">
          <Segmented
            small
            value={item.mode}
            options={[
              { id: 'read', label: t('sessionLinkModeReadLabel') },
              {
                id: 'dispatch',
                label: item.archived
                  ? `${t('sessionLinkModeDispatch')} (${t('sessionLinkArchivedBadge')})`
                  : t('sessionLinkModeDispatchLabel'),
              },
            ]}
            onChange={(id) => {
              if (id !== 'read' && id !== 'dispatch') return;
              if (id === 'dispatch' && item.archived) return;
              if (id !== item.mode) onUpdate(item.id, { mode: id });
            }}
          />
        </div>
        {item.archived ? (
          <div className="mt-1 px-0.5 text-[10px] leading-normal text-ink-faint">
            {t('sessionLinkDropDispatchArchivedHint')}
          </div>
        ) : null}

        {item.mode === 'read' ? (
          <div className="mt-2">
            <div className="flex flex-wrap gap-1">
              {scopeOptions.map((scope) => (
                <button
                  key={scope.id}
                  type="button"
                  aria-pressed={item.readScope === scope.id}
                  onClick={() => onUpdate(item.id, { readScope: scope.id })}
                  className={`rounded-lg px-2 py-1 text-[10.5px] transition active:scale-[0.98] ${item.readScope === scope.id ? 'bg-accent-soft font-medium text-accent' : 'text-ink-faint hover:bg-bg-hover hover:text-ink-soft'}`}
                >
                  {scope.label}
                </button>
              ))}
            </div>
            <CollapsibleGroup expanded={item.readScope === 'turns'}>
              <div className="mt-1.5 border-t border-line/50 pt-1.5">
                <div className="px-1 pb-1 text-[10.5px] text-ink-faint">{t('sessionLinkSelectTurns')}</div>
                {outlineLoading ? (
                  <div className="flex items-center justify-center gap-2 px-3 py-4 text-[11px] text-ink-faint">
                    <BrandSpinner size={12} />
                    <span>{t('sessionLinkTurnsLoading')}</span>
                  </div>
                ) : outlineError ? (
                  <div className="px-2 py-2 text-[11px] leading-normal text-err">{outlineError}</div>
                ) : !outline || outline.turns.length === 0 ? (
                  <div className="px-2 py-2 text-[11px] text-ink-faint">{t('sessionLinkTurnsEmpty')}</div>
                ) : (
                  <div className="max-h-44 overflow-y-auto overscroll-contain scroll-quiet">
                    {outline.turns.map((turn) => (
                      <label
                        key={turn.id}
                        className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-[11px] text-ink-soft transition hover:bg-bg-hover"
                      >
                        <input
                          type="checkbox"
                          checked={item.turnIds?.includes(turn.id) ?? false}
                          onChange={() => toggleTurn(turn)}
                          className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                        />
                        <span className="min-w-0 flex-1 truncate">
                          #{turn.turnIndex + 1} · {turn.question || turn.heading || '...'}
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </CollapsibleGroup>
          </div>
        ) : (
          <div className="mt-2 flex items-start justify-between gap-3 rounded-xl bg-bg-input/60 px-2.5 py-2">
            <div className="min-w-0 flex-1">
              <div className="text-[11.5px] font-medium leading-normal text-ink">{t('sessionLinkAwaitReturnToggle')}</div>
              <div className="mt-0.5 text-[10px] leading-normal text-ink-faint">{t('sessionLinkAwaitReturnHint')}</div>
            </div>
            <Toggle
              checked={Boolean(item.awaitReturn)}
              onChange={(next) => onUpdate(item.id, { awaitReturn: next })}
              ariaLabel={t('sessionLinkAwaitReturnToggle')}
            />
          </div>
        )}
      </div>
    </PopoverSurface>
  );
}
