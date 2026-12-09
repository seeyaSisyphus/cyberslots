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
import { useChatStore } from '../../store/chatStore';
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
  anchorScopeRef?: RefObject<HTMLElement | null>;
  fallbackAnchorRef?: RefObject<HTMLElement | null>;
  onUpdate: (linkId: string, patch: Partial<SessionLinkDraftItem>) => void;
  onRemove: (linkId: string) => void;
  onNavigateTarget?: (targetSessionId: string) => void;
  /** Live outline loader (defaults to window.cyberslots?.sessionLinkOutline) */
  loadOutline?: (targetSessionId: string, hostSessionId: string) => Promise<SessionLinkOutlineResponse>;
  /** Source session outline loader when attach-source-context picks specific turns */
  loadSourceOutline?: (hostSessionId: string) => Promise<SessionLinkOutlineResponse>;
}

async function defaultLoadOutline(
  hostSessionId: string,
  targetSessionId: string,
): Promise<SessionLinkOutlineResponse> {
  const outline = window.cyberslots?.sessionLinkOutline;
  if (!outline) throw new Error('sessionLinkOutline is unavailable');
  return outline({ hostSessionId, targetSessionId });
}

async function defaultLoadSourceOutline(hostSessionId: string): Promise<SessionLinkOutlineResponse> {
  const sourceOutline = window.cyberslots?.sessionLinkSourceOutline;
  if (!sourceOutline) throw new Error('sessionLinkSourceOutline is unavailable');
  return sourceOutline({ hostSessionId });
}

export function SessionLinkPopover({
  hostSessionId,
  item,
  open,
  onOpenChange,
  anchorScopeRef,
  fallbackAnchorRef,
  onUpdate,
  onRemove,
  onNavigateTarget,
  loadOutline,
  loadSourceOutline,
}: SessionLinkPopoverProps): JSX.Element | null {
  const t = useT();
  const { menuOpen, leaving } = useMenuAnimation(open);
  const dismiss = useCallback(() => onOpenChange(false), [onOpenChange]);
  const cachedAnchorRef = useRef<HTMLElement | null>(null);
  const popoverContentRef = useRef<HTMLDivElement | null>(null);
  const [, setAnchorRevision] = useState(0);
  const [outline, setOutline] = useState<SessionLinkOutlineResponse | null>(null);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [outlineError, setOutlineError] = useState<string | null>(null);
  const linkId = item?.id;
  const targetSessionId = item?.targetSessionId;
  const liveArchived = useChatStore((s) => {
    if (!targetSessionId) return undefined;
    const m = s.sessions.find((x) => x.id === targetSessionId);
    return m ? Boolean(m.archived) : undefined;
  });
  const effectiveArchived = liveArchived !== undefined ? liveArchived : Boolean(item?.archived);
  const mode = item?.mode;
  const readScope = item?.readScope;
  const includeSourceContext = Boolean(item?.includeSourceContext);
  const isReadTurnsMode = mode === 'read' && readScope === 'turns';
  const isSourceTurnsMode = mode === 'dispatch' && includeSourceContext && readScope === 'turns';

  useEscClose(open, dismiss);

  const resolveAnchor = useCallback((): HTMLElement | null => {
    if (linkId) {
      if (anchorScopeRef) {
        const scoped = anchorScopeRef.current?.querySelector<HTMLElement>(`[data-link-id="${linkId}"]`);
        if (scoped?.isConnected) return scoped;
      } else {
        const globalMatch = document.querySelector<HTMLElement>(`[data-link-id="${linkId}"]`);
        if (globalMatch?.isConnected) return globalMatch;
      }
    }
    const fallback = fallbackAnchorRef?.current ?? null;
    return fallback?.isConnected ? fallback : null;
  }, [linkId, anchorScopeRef, fallbackAnchorRef]);

  const resolveStateRef = useRef({ menuOpen, linkId, resolveAnchor, anchorScopeRef });
  resolveStateRef.current = { menuOpen, linkId, resolveAnchor, anchorScopeRef };

  const syncAnchorNow = useCallback((): HTMLElement | null => {
    const {
      menuOpen: isOpen,
      linkId: currentLinkId,
      resolveAnchor: resolve,
      anchorScopeRef: scopeRef,
    } = resolveStateRef.current;
    if (!isOpen || !currentLinkId || typeof document === 'undefined') {
      cachedAnchorRef.current = null;
      return null;
    }
    const cached = cachedAnchorRef.current;
    const scopeEl = scopeRef?.current ?? null;
    // 只有命中当前 linkId、仍挂载在 DOM 且位于作用域内的节点才可直接复用；
    // 若先前落到 fallback（无 data-link-id）或胶囊被重建拆离，立即重新查找真实胶囊。
    const hasExactConnectedMatch =
      Boolean(cached) &&
      cached!.isConnected &&
      cached!.dataset.linkId === currentLinkId &&
      (!scopeRef || Boolean(scopeEl && cached && scopeEl.contains(cached)));
    if (hasExactConnectedMatch) {
      return cached;
    }
    const resolved = resolve();
    cachedAnchorRef.current = resolved;
    return resolved;
  }, []);

  const anchorRefObject = useRef<{ readonly current: HTMLElement | null } | null>(null);
  if (!anchorRefObject.current) {
    anchorRefObject.current = {
      get current() {
        return syncAnchorNow();
      },
    };
  }
  const anchorRef = anchorRefObject.current;

  useLayoutEffect(() => {
    if (!menuOpen || !linkId) {
      cachedAnchorRef.current = null;
      return;
    }
    const prev = cachedAnchorRef.current;
    const next = syncAnchorNow();
    if (prev !== next) {
      setAnchorRevision((value) => value + 1);
    }
    window.dispatchEvent(new Event('resize'));

    const observeTarget = anchorScopeRef?.current ?? (typeof document !== 'undefined' ? document.body : null);
    if (typeof MutationObserver === 'undefined' || !observeTarget) {
      return;
    }
    const observer = new MutationObserver(() => {
      const current = cachedAnchorRef.current;
      if (current && current.isConnected && current.dataset.linkId === linkId) {
        return;
      }
      const rebound = syncAnchorNow();
      if (rebound !== current) {
        window.dispatchEvent(new Event('resize'));
      }
    });
    observer.observe(observeTarget, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-link-id'],
    });
    return () => {
      observer.disconnect();
    };
  }, [menuOpen, linkId, anchorScopeRef, resolveAnchor, syncAnchorNow]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: PointerEvent): void => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      const popEl = popoverContentRef.current;
      if (popEl?.contains(target)) return;
      const anchorEl = resolveAnchor();
      if (anchorEl?.contains(target)) return;
      dismiss();
    };
    document.addEventListener('pointerdown', onDocDown, true);
    return () => document.removeEventListener('pointerdown', onDocDown, true);
  }, [open, resolveAnchor, dismiss]);

  useEffect(() => {
    if (!open || (!isReadTurnsMode && !isSourceTurnsMode)) return;
    if (isReadTurnsMode && !targetSessionId) return;
    let active = true;
    setOutline(null);
    setOutlineError(null);
    setOutlineLoading(true);
    const request = isSourceTurnsMode
      ? loadSourceOutline
        ? loadSourceOutline(hostSessionId)
        : defaultLoadSourceOutline(hostSessionId)
      : loadOutline
        ? loadOutline(targetSessionId!, hostSessionId)
        : defaultLoadOutline(hostSessionId, targetSessionId!);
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
  }, [open, isReadTurnsMode, isSourceTurnsMode, hostSessionId, targetSessionId, loadOutline, loadSourceOutline]);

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

  const renderScopePicker = (emptyHintText: string): JSX.Element => (
    <div>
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
            <div className="px-2 py-2 text-[11px] text-ink-faint">{emptyHintText}</div>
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
  );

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
            {item.crossWorkspace || effectiveArchived ? (
              <div className="mt-1 flex flex-wrap gap-1">
                {item.crossWorkspace ? (
                  <span className="rounded-md bg-info/10 px-1.5 py-0.5 text-[9.5px] text-info">
                    {t('sessionLinkCrossWorkspaceBadge')}
                  </span>
                ) : null}
                {effectiveArchived ? (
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
                label: effectiveArchived
                  ? `${t('sessionLinkModeDispatch')} (${t('sessionLinkArchivedBadge')})`
                  : t('sessionLinkModeDispatchLabel'),
              },
            ]}
            onChange={(id) => {
              if (id !== 'read' && id !== 'dispatch') return;
              if (id === 'dispatch' && effectiveArchived) return;
              if (id !== item.mode) onUpdate(item.id, { mode: id, archived: effectiveArchived });
            }}
          />
        </div>
        {effectiveArchived ? (
          <div className="mt-1 px-0.5 text-[10px] leading-normal text-ink-faint">
            {t('sessionLinkDropDispatchArchivedHint')}
          </div>
        ) : null}

        {item.mode === 'read' ? (
          <div className="mt-2">{renderScopePicker(t('sessionLinkTurnsEmpty'))}</div>
        ) : (
          <div className="mt-2 space-y-2">
            <div className="flex items-start justify-between gap-3 rounded-xl bg-bg-input/60 px-2.5 py-2">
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

            <div className="rounded-xl bg-bg-input/60 px-2.5 py-2">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[11.5px] font-medium leading-normal text-ink">{t('sessionLinkIncludeSourceToggle')}</div>
                  <div className="mt-0.5 text-[10px] leading-normal text-ink-faint">{t('sessionLinkIncludeSourceHint')}</div>
                </div>
                <Toggle
                  checked={Boolean(item.includeSourceContext)}
                  onChange={(next) => onUpdate(item.id, { includeSourceContext: next })}
                  ariaLabel={t('sessionLinkIncludeSourceToggle')}
                />
              </div>
              <CollapsibleGroup expanded={Boolean(item.includeSourceContext)}>
                <div className="mt-2 border-t border-line/40 pt-2">
                  {renderScopePicker(t('sessionLinkIncludeSourceEmptyHint'))}
                </div>
              </CollapsibleGroup>
            </div>
          </div>
        )}
      </div>
    </PopoverSurface>
  );
}
