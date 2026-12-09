import { Fragment } from 'react';

import type { SessionLinkCandidate, SessionLinkMode } from '@shared/sessionLink';
import { useT } from '../../i18n';
import { BrandSpinner } from '../brand';
import { EngineIcon } from '../EngineIcon';
import { Tip } from '../Tip';

export interface AtSessionMenuProps {
  query: string;
  items: SessionLinkCandidate[];
  active: number;
  loading: boolean;
  onActiveChange: (index: number) => void;
  onPick: (candidate: SessionLinkCandidate, mode: SessionLinkMode) => void;
  inside?: boolean;
  compact?: boolean;
}

function shortPath(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : cwd;
}

export function AtSessionMenu({
  query,
  items,
  active,
  loading,
  onActiveChange,
  onPick,
  inside = false,
  compact = false,
}: AtSessionMenuProps): JSX.Element {
  const t = useT();
  const hasWorkspaceGroups = items.some((item) => item.sameWorkspace) && items.some((item) => !item.sameWorkspace);

  return (
    <div className={`absolute z-30 overflow-hidden rounded-sheet border border-line/70 bg-bg-input shadow-lg ${inside ? 'bottom-12 left-3 right-3' : 'bottom-full left-0 right-0 mb-2'}`}>
      <div className="flex items-center gap-2 border-b border-line px-3 py-1.5 text-[10.5px] text-ink-faint">
        <span className="font-mono text-accent">@@{query || '*'}</span>
        <span className="min-w-0 flex-1 truncate">{t('sessionLinkMenuTitle')}</span>
      </div>
      <div className={`no-scrollbar overflow-y-auto py-1 ${compact ? 'max-h-44' : 'max-h-64'}`}>
        {loading && items.length === 0 ? (
          <div className="flex items-center justify-center gap-2 px-3 py-4 text-[11px] text-ink-faint">
            <BrandSpinner size={12} color="var(--accent)" />
            <span>{t('loading')}</span>
          </div>
        ) : items.length === 0 ? (
          <div className="px-3 py-3 text-[11px] text-ink-faint">
            {query ? t('sessionLinkNoMatches') : t('sessionLinkEmptyCandidates')}
          </div>
        ) : (
          items.map((item, i) => {
            const showGroupLabel = hasWorkspaceGroups && (
              i === 0 || Boolean(items[i - 1]?.sameWorkspace) !== Boolean(item.sameWorkspace)
            );
            return (
              <Fragment key={item.sessionId}>
                {showGroupLabel ? (
                  <div className="px-3 pb-0.5 pt-1.5 text-[10px] font-medium text-ink-faint">
                    {item.sameWorkspace ? t('sessionLinkSameWorkspace') : t('sessionLinkOtherWorkspace')}
                  </div>
                ) : null}
                <div
                  data-idx={i}
                  onMouseEnter={() => onActiveChange(i)}
                  className={`group flex w-full items-center transition ${i === active ? 'bg-bg-hover' : 'hover:bg-bg-hover/60'}`}
                >
                  <button
                    type="button"
                    onClick={() => onPick(item, 'read')}
                    className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-1.5 text-left"
                  >
                    <span className="shrink-0 self-center text-ink-faint">
                      <EngineIcon engine={item.engine} size={14} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate text-ui text-ink">{item.title}</span>
                        {item.archived ? (
                          <span className="shrink-0 rounded-md bg-bg-active px-1 py-0.5 text-[9px] text-ink-faint">
                            {t('sessionLinkArchivedBadge')}
                          </span>
                        ) : null}
                        {!item.sameWorkspace ? (
                          <span className="shrink-0 rounded-md bg-info/10 px-1 py-0.5 text-[9px] text-info">
                            {t('sessionLinkCrossWorkspaceBadge')}
                          </span>
                        ) : null}
                      </span>
                      <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[10px] text-ink-faint">
                        {item.cwd ? (
                          <>
                            <Tip content={item.cwd} delay={500} onlyOverflow>
                              <span className="block min-w-0 max-w-[180px] truncate">{shortPath(item.cwd)}</span>
                            </Tip>
                            <span aria-hidden="true">·</span>
                          </>
                        ) : null}
                        <span className="shrink-0">{t('sessionLinkTurnCount', { n: item.turnCount })}</span>
                      </span>
                    </span>
                  </button>
                  <div className={`shrink-0 items-center gap-1 pr-2 ${i === active ? 'flex' : 'hidden group-hover:flex'}`}>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onPick(item, 'read');
                      }}
                      className="whitespace-nowrap rounded-md bg-bg-panel px-1.5 py-0.5 text-[10px] text-info transition hover:bg-bg-active active:scale-[0.98]"
                    >
                      📖 {t('sessionLinkModeRead')}
                    </button>
                    <button
                      type="button"
                      disabled={item.archived}
                      onClick={(e) => {
                        e.stopPropagation();
                        onPick(item, 'dispatch');
                      }}
                      className="whitespace-nowrap rounded-md bg-bg-panel px-1.5 py-0.5 text-[10px] text-accent transition hover:bg-bg-active active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      ⚡ {t('sessionLinkModeDispatch')}
                    </button>
                  </div>
                </div>
              </Fragment>
            );
          })
        )}
      </div>
      <div className="border-t border-line px-3 py-1 text-[10.5px] text-ink-faint">{t('sessionLinkMenuHint')}</div>
    </div>
  );
}
