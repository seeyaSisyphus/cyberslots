/**
 * AtSessionSheet — 移动端 `@@` 对话引用/委派补全浮层及 `+` 菜单抽屉选择器（共享候选列表）。
 *
 * 手机端无拖拽，跨对话关联可由 `@@` 补全或 `+` 菜单「关联对话」触发：
 * - 行内展示目标会话 + 工作区/归档/轮次标签；
 * - 整行点选 = `📖 读`，右侧按钮可一键切 `⚡ 派`（已归档目标禁用派发）。
 */

import { useEffect, useMemo, useState, type MouseEvent } from 'react';
import { ChevronRight, Folder, Layers, Link2, MessageSquare, Search, X } from 'lucide-react';

import type { SessionLinkCandidate, SessionLinkDraftItem, SessionLinkMode } from '@shared/sessionLink';
import {
  prepareSessionLinkTreeMetas,
  promoteCurrentWorkspaceGroups,
  resolveCandidateFallbackFields,
} from '@shared/sessionLinkTree';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useSessionActivityMap } from '../hooks/useSessionActivity';
import { useT } from '../i18n';
import { groupSessionsByProject } from '../pages/projectGroups';
import type { RemoteWorkspaceEntry, SessionSummary } from '../rpc/protocol';
import { haptics } from '../services/haptics';
import { client, useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { EngineIcon } from './EngineIcon';
import { PlanetOrbit } from './PlanetOrbit';
import { SessionLinkModeIcon } from './SessionLinkModeIcon';
import {
  CompactBranchRail,
  CompactParentDownLine,
  arrangeSessions,
  computeMobileRailProps,
  filterCollapsedBranches,
  mergeSessionUniverse,
} from './sessionTree';
import { Sheet } from './Sheet';

const EMPTY_WORKSPACES: RemoteWorkspaceEntry[] = [];

export interface AtSessionSheetProps {
  sessionId: string;
  query: string | null;
  onPick: (candidate: SessionLinkCandidate, mode: SessionLinkMode) => void;
  onDismiss: () => void;
  inside?: boolean;
}

function useMobileSessionLinkCandidates(
  sessionId: string,
  query: string | null,
): { items: SessionLinkCandidate[]; showLoading: boolean } {
  const [itemsState, setItemsState] = useState<{ sessionId: string; items: SessionLinkCandidate[] }>({
    sessionId,
    items: [],
  });
  const [loading, setLoading] = useState(false);

  const open = query !== null;
  const items = open && itemsState.sessionId === sessionId ? itemsState.items : [];
  const showLoading = loading || (open && itemsState.sessionId !== sessionId);

  useEffect(() => {
    if (query === null) {
      setItemsState((prev) =>
        prev.sessionId === sessionId && prev.items.length === 0 ? prev : { sessionId, items: [] },
      );
      setLoading(false);
      return;
    }
    let live = true;
    setItemsState((prev) => (prev.sessionId === sessionId ? prev : { sessionId, items: [] }));
    setLoading(true);
    const delay = query.length > 0 ? 80 : 0;
    const timer = setTimeout(() => {
      void client
        .call<{ items?: SessionLinkCandidate[] } | SessionLinkCandidate[]>(
          'sessionLink.listCandidates',
          { hostSessionId: sessionId, query, includeArchived: false },
          15_000,
        )
        .then((res) => {
          if (!live) return;
          const list = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
          setItemsState({ sessionId, items: list.slice(0, 60) });
        })
        .catch(() => live && setItemsState({ sessionId, items: [] }))
        .finally(() => live && setLoading(false));
    }, delay);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [sessionId, query]);

  return { items, showLoading };
}

function MobileSessionLinkCandidateList({
  hostSessionId,
  query,
  items,
  showLoading,
  linkedModes,
  maxHeightClass = 'max-h-60',
  onPick,
}: {
  hostSessionId?: string;
  query: string;
  items: readonly SessionLinkCandidate[];
  showLoading: boolean;
  linkedModes?: ReadonlyMap<string, SessionLinkMode>;
  maxHeightClass?: string;
  onPick: (candidate: SessionLinkCandidate, mode: SessionLinkMode) => void;
}): JSX.Element {
  const t = useT();
  const sessions = useRemoteStore((s) => s.sessions);
  const archivedSessions = useRemoteStore((s) => s.archivedSessions);
  const rawWorkspaces = useRemoteStore((s) => s.settings?.workspaces);
  const workspaces = Array.isArray(rawWorkspaces) ? rawWorkspaces : EMPTY_WORKSPACES;
  const activityMap = useSessionActivityMap();
  const [collapsedBranches, setCollapsedBranches] = useState<Set<string>>(() => new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setCollapsedBranches(new Set());
    setCollapsedGroups(new Set());
  }, [hostSessionId]);

  const { groups, universe, candidateById } = useMemo(() => {
    const empty = {
      groups: [] as ReturnType<typeof promoteCurrentWorkspaceGroups<SessionSummary, ReturnType<typeof groupSessionsByProject<SessionSummary>>[number]>>,
      universe: [] as SessionSummary[],
      candidateById: new Map<string, SessionLinkCandidate>(),
    };
    if (items.length === 0) return empty;
    const fullStoreUniverse = mergeSessionUniverse(sessions, archivedSessions);
    const validWorkspaceIds = new Set(workspaces.map((w) => w.id));
    const prepared = prepareSessionLinkTreeMetas<SessionSummary>({
      candidates: items,
      storeSessions: fullStoreUniverse,
      toFallbackMeta: (c) => ({
        id: c.sessionId,
        engine: c.engine,
        title: c.title,
        ...resolveCandidateFallbackFields(c, validWorkspaceIds),
        status: c.running ? 'running' : 'idle',
        modelId: '',
        permissionMode: 'default',
        planMode: false,
        pinned: false,
        updatedAt: c.updatedAt || 0,
        createdAt: c.updatedAt || 0,
        ...(c.archived ? { archivedAt: c.updatedAt || 1 } : {}),
      }),
    });
    const chatLabel = t('cronPickerChats');
    const rawGroups = groupSessionsByProject(prepared.sortedSessions, workspaces, chatLabel);
    const hostMeta = hostSessionId ? fullStoreUniverse.find((s) => s.id === hostSessionId) : undefined;
    const hostGroupKey = hostMeta
      ? groupSessionsByProject([hostMeta], workspaces, chatLabel)[0]?.key
      : undefined;

    return {
      groups: promoteCurrentWorkspaceGroups(rawGroups, prepared.candidateById, {
        hostGroupKey,
        sameWorkspaceLabel: t('sessionLinkSameWorkspace'),
        otherWorkspaceLabel: t('sessionLinkOtherWorkspace'),
      }),
      universe: prepared.universe,
      candidateById: prepared.candidateById,
    };
  }, [items, sessions, archivedSessions, workspaces, hostSessionId, t]);

  const toggleBranch = (id: string, e: MouseEvent): void => {
    e.stopPropagation();
    setCollapsedBranches((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleGroup = (groupKey: string): void => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  return (
    <div className={`no-scrollbar overflow-y-auto px-1.5 py-1.5 ${maxHeightClass}`}>
      {showLoading && groups.length === 0 ? (
        <div className="flex items-center gap-2 px-3 py-3 text-[12.5px] text-ink-faint">
          <BrandSpinner size={12} color="var(--accent)" />
          <span>{t('loading')}</span>
        </div>
      ) : groups.length === 0 ? (
        <div className="px-3 py-3 text-[12.5px] text-ink-faint">
          {query ? t('sessionLinkNoMatches') : t('sessionLinkEmptyCandidates')}
        </div>
      ) : (
        <div className="space-y-2">
          {groups.map((g) => {
            const gKey = g.key || '__chat__';
            const groupCollapsed = collapsedGroups.has(gKey);
            const arranged = arrangeSessions(g.sessions, universe);
            const visibleRows = filterCollapsedBranches(arranged, collapsedBranches);
            const railProps = computeMobileRailProps(visibleRows);

            return (
              <div key={gKey} data-sl-group-kind={g.kind}>
                <button
                  type="button"
                  onClick={() => toggleGroup(gKey)}
                  aria-expanded={!groupCollapsed}
                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left select-none transition active:scale-[0.99]"
                  style={{ background: 'var(--bg-hover)', color: 'var(--ink)' }}
                >
                  <ChevronRight
                    size={13}
                    className={`shrink-0 text-ink-faint transition-transform duration-150 ${
                      groupCollapsed ? '' : 'rotate-90'
                    }`}
                  />
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center self-center">
                    {g.kind === 'workspace' ? (
                      <Layers size={13} style={{ color: 'var(--accent)' }} />
                    ) : g.kind === 'project' ? (
                      <Folder size={13} style={{ color: 'var(--accent)' }} />
                    ) : (
                      <MessageSquare size={13} className="text-ink-soft" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[12px] font-semibold tracking-tight">
                    {g.label}
                  </span>
                  {g.isCurrentWorkspace && (
                    <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-[9.5px] font-medium text-accent">
                      {t('sessionLinkSameWorkspace')}
                    </span>
                  )}
                  <span className="shrink-0 rounded-full bg-bg-active px-2 py-0.5 text-[10.5px] font-mono tabular-nums text-ink-faint">
                    {g.sessions.length}
                  </span>
                </button>

                {!groupCollapsed && (
                  <div className="mt-1 space-y-0.5">
                    {visibleRows.map((row, idx) => {
                      const m = row.session;
                      const candidate = candidateById.get(m.id);
                      if (!candidate) return null;
                      const activity = activityMap.get(candidate.sessionId);
                      const running = activity ? activity.isRunning : Boolean(candidate.running);
                      const isSwitched = Boolean(
                        row.isBranch && row.parentEngine && row.parentEngine !== m.engine,
                      );
                      const linkedMode = linkedModes?.get(candidate.sessionId);

                      return (
                        <div
                          key={candidate.sessionId}
                          data-session-id={candidate.sessionId}
                          data-running={running ? 'true' : undefined}
                          className="relative flex w-full items-center gap-1.5 rounded-xl py-1 pr-1.5"
                          style={{
                            paddingLeft: row.depth === 1 ? '28px' : row.depth >= 2 ? '48px' : '8px',
                          }}
                        >
                          {row.isBranch && (
                            <CompactBranchRail
                              depth={row.depth}
                              isLastChild={railProps[idx]?.isLastChild ?? row.isLastChild}
                              hasAncestorSibling={railProps[idx]?.hasAncestorSibling ?? false}
                              baseX={16}
                              step={20}
                              leadWidth={12}
                            />
                          )}

                          {row.hasChildren && !row.childrenCollapsed && (
                            <CompactParentDownLine
                              left={row.depth === 0 ? 16 : 36}
                              top="calc(50% + 9px)"
                            />
                          )}

                          {row.hasChildren ? (
                            <button
                              type="button"
                              onClick={(e) => toggleBranch(m.id, e)}
                              aria-label={row.childrenCollapsed ? t('expandBranches') : t('collapseBranches')}
                              className="relative flex h-4 w-4 shrink-0 items-center justify-center self-center text-ink-faint transition active:text-ink before:absolute before:-inset-2 before:content-['']"
                            >
                              <ChevronRight
                                size={13}
                                className={`transition-transform duration-150 ${
                                  row.childrenCollapsed ? '' : 'rotate-90'
                                }`}
                              />
                            </button>
                          ) : null}

                          <button
                            type="button"
                            onClick={() => {
                              haptics.impact('light');
                              onPick(candidate, 'read');
                            }}
                            className="flex min-w-0 flex-1 items-center gap-2 rounded-xl px-1 py-1 text-left transition active:opacity-70"
                          >
                            <span className="relative flex h-[18px] w-[18px] shrink-0 items-center justify-center self-center">
                              <EngineIcon engine={candidate.engine} size={14} className="text-ink-soft" />
                              {running && (
                                <PlanetOrbit targetSize={14} orbitRadius={10} starSizes={[2.1, 1.7, 1.4]} />
                              )}
                            </span>
                            {isSwitched && (
                              <span className="shrink-0 text-[10px] font-semibold text-accent">⇄</span>
                            )}
                            <span className="min-w-0 flex-1">
                              <span className="flex min-w-0 items-center gap-1.5">
                                <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                                  {candidate.title}
                                </span>
                                {candidate.archived && (
                                  <span className="shrink-0 rounded bg-bg-panel px-1 py-0.5 text-[9.5px] text-ink-faint">
                                    {t('sessionLinkArchivedBadge')}
                                  </span>
                                )}
                              </span>
                              <span className="mt-0.5 block truncate text-[10.5px] text-ink-faint">
                                {t('sessionLinkTurnCount', { n: candidate.turnCount })}
                              </span>
                            </span>
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              haptics.impact('light');
                              onPick(candidate, 'read');
                            }}
                            aria-label={t('sessionLinkModeReadLabel')}
                            className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-info active:opacity-70 ${
                              linkedMode === 'read' ? 'bg-info/20' : 'bg-info/10'
                            }`}
                          >
                            <SessionLinkModeIcon mode="read" size={12} />
                            <span>{t('sessionLinkModeRead')}</span>
                          </button>
                          <button
                            type="button"
                            disabled={candidate.archived}
                            onClick={() => {
                              haptics.impact('light');
                              onPick(candidate, 'dispatch');
                            }}
                            aria-label={t('sessionLinkModeDispatchLabel')}
                            className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-accent active:opacity-70 disabled:cursor-not-allowed disabled:opacity-40 ${
                              linkedMode === 'dispatch' ? 'bg-accent/25' : 'bg-accent/12'
                            }`}
                          >
                            <SessionLinkModeIcon
                              mode="dispatch"
                              size={12}
                              className={candidate.archived ? 'text-ink-faint' : 'text-accent'}
                            />
                            <span>{t('sessionLinkModeDispatch')}</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function AtSessionSheet({
  sessionId,
  query,
  onPick,
  onDismiss,
  inside = false,
}: AtSessionSheetProps): JSX.Element | null {
  const t = useT();
  const open = query !== null;
  useBackIntercept(open, onDismiss, { modal: 'at-session-sheet' });
  const { items, showLoading } = useMobileSessionLinkCandidates(sessionId, query);

  if (query === null) return null;

  return (
    <div
      data-at-session-sheet=""
      className={`view-enter overflow-hidden rounded-2xl shadow-lg ${inside ? 'absolute bottom-14 left-3.5 right-3.5 z-30' : 'mb-1.5'}`}
      style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
    >
      <div className="flex items-center justify-between gap-2 px-3 pb-1 pt-2 text-[10.5px] text-ink-faint">
        <span className="truncate font-mono text-accent">@@{query || '*'}</span>
        <span className="shrink-0">{t('sessionLinkMobileMenuHint')}</span>
      </div>
      <MobileSessionLinkCandidateList
        hostSessionId={sessionId}
        query={query}
        items={items}
        showLoading={showLoading}
        onPick={onPick}
      />
    </div>
  );
}

export interface SessionLinkPickerSheetProps {
  sessionId: string;
  open: boolean;
  onClose: () => void;
  draftLinks: readonly SessionLinkDraftItem[];
  onPick: (candidate: SessionLinkCandidate, mode: SessionLinkMode) => void;
  onRemoveLink: (linkId: string) => void;
  onClearLinks: () => void;
}

/** 移动端 `+` 菜单 / 活跃快捷钮唤起的对话选择抽屉（含搜索框与已关联胶囊快览）。 */
export function SessionLinkPickerSheet({
  sessionId,
  open,
  onClose,
  draftLinks,
  onPick,
  onRemoveLink,
  onClearLinks,
}: SessionLinkPickerSheetProps): JSX.Element {
  const t = useT();
  const [query, setQuery] = useState('');
  useBackIntercept(open, onClose, { modal: 'session-link-picker' });

  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const { items, showLoading } = useMobileSessionLinkCandidates(sessionId, open ? query : null);
  const linkedModes = useMemo(() => {
    const map = new Map<string, SessionLinkMode>();
    for (const item of draftLinks) map.set(item.targetSessionId, item.mode);
    return map;
  }, [draftLinks]);

  const handlePick = (candidate: SessionLinkCandidate, mode: SessionLinkMode): void => {
    if (mode === 'dispatch' && candidate.archived) return;
    onPick(candidate, mode);
    onClose();
  };

  return (
    <Sheet open={open} onClose={onClose} dock portal dismissable={false}>
      <div data-session-link-picker-sheet="" className="flex min-h-0 flex-1 flex-col px-4 pb-5 pt-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Link2 size={15} className="shrink-0 text-accent" />
            <span className="truncate text-[15px] font-semibold text-ink">{t('sessionLinkPickerTitle')}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {draftLinks.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  haptics.impact('light');
                  onClearLinks();
                }}
                className="rounded-lg px-2 py-1 text-[12px] font-medium text-ink-soft active:bg-bg-hover"
              >
                {t('sessionLinkPickerClear')}
              </button>
            )}
            <button
              type="button"
              aria-label={t('close')}
              onClick={() => {
                haptics.impact('light');
                onClose();
              }}
              className="flex h-8 w-8 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover active:text-ink"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="mt-3 flex items-center gap-2 rounded-2xl bg-bg px-3 py-2">
          <Search size={14} className="shrink-0 text-ink-faint" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('sessionLinkPickerSearchPlaceholder')}
            aria-label={t('sessionLinkPickerSearchPlaceholder')}
            className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink outline-none placeholder:text-ink-faint/70"
          />
          {query && (
            <button
              type="button"
              aria-label={t('sessionLinkPickerClear')}
              onClick={() => setQuery('')}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover"
            >
              <X size={12} />
            </button>
          )}
        </div>

        {draftLinks.length > 0 && (
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {draftLinks.map((link) => (
              <span
                key={link.id}
                className={`inline-flex max-w-full items-center gap-1 rounded-xl px-2 py-1 text-[11.5px] ${
                  link.mode === 'dispatch' ? 'bg-accent/12 text-accent' : 'bg-info/10 text-info'
                }`}
              >
                <SessionLinkModeIcon mode={link.mode} size={12} />
                <span className="min-w-0 truncate">{link.targetTitle || link.targetSessionId}</span>
                <button
                  type="button"
                  aria-label={t('sessionLinkRemoveChip')}
                  onClick={() => {
                    haptics.impact('light');
                    onRemoveLink(link.id);
                  }}
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full opacity-75 active:opacity-100"
                >
                  <X size={10} />
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="mt-2.5 min-h-0 flex-1 rounded-2xl bg-bg/65 p-1">
          <MobileSessionLinkCandidateList
            hostSessionId={sessionId}
            query={query}
            items={items}
            showLoading={showLoading}
            linkedModes={linkedModes}
            maxHeightClass="max-h-[46vh]"
            onPick={handlePick}
          />
        </div>

        <div className="mt-2 text-center text-[11px] text-ink-faint">{t('sessionLinkPickerHint')}</div>
      </div>
    </Sheet>
  );
}
