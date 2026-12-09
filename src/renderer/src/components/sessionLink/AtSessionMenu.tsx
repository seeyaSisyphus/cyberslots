import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { SessionLinkCandidate, SessionLinkMode } from '@shared/sessionLink';
import {
  prepareSessionLinkTreeMetas,
  promoteCurrentWorkspaceGroups,
  resolveCandidateFallbackFields,
} from '@shared/sessionLinkTree';
import { groupSessionsByPosition } from '@shared/sessionTree';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import { useSessionActivityMap } from '../../hooks/useSessionActivity';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { sessionProjectKey } from '../../workspaceContext';
import { BrandSpinner } from '../brand';
import { CollapsibleGroup } from '../CollapsibleGroup';
import {
  buildCronTreeGroups,
  CronSessionEngineBadge,
  CronSessionGroupHeader,
  CronSessionRowFrame,
  type PreparedCronTreeRow,
} from '../cron/CronSessionTreeRows';
import { formatSidebarSessionTitle, projectWorkspaceName } from '../Sidebar';
import { Tip } from '../Tip';
import { SessionLinkModeIcon } from './SessionLinkModeIcon';

const EMPTY_WORKSPACES: WorkspaceInfo[] = [];
const EMPTY_CANDIDATES: SessionLinkCandidate[] = [];

export interface PreparedSessionLinkTreeRow extends PreparedCronTreeRow<SessionMeta> {
  flatIndex: number;
  candidate: SessionLinkCandidate;
}

export interface PreparedSessionLinkTreeGroup {
  key: string;
  kind: 'workspace' | 'project' | 'chat';
  label: string;
  folderCount?: number;
  sessions: SessionMeta[];
  visibleRows: PreparedSessionLinkTreeRow[];
  isCurrentWorkspace: boolean;
}

export interface SessionLinkCandidateTreeState {
  groups: PreparedSessionLinkTreeGroup[];
  flatCandidates: SessionLinkCandidate[];
  collapsedGroups: ReadonlySet<string>;
  toggleBranch: (sessionId: string, e: React.MouseEvent) => void;
  toggleGroup: (groupKey: string) => void;
}

export interface AtSessionMenuProps {
  hostSessionId?: string;
  query: string;
  items: SessionLinkCandidate[];
  tree?: SessionLinkCandidateTreeState;
  active: number;
  loading: boolean;
  onActiveChange: (index: number) => void;
  onPick: (candidate: SessionLinkCandidate, mode: SessionLinkMode) => void;
  inside?: boolean;
  compact?: boolean;
}

/** 共用候选列表检索 hook（`@@` 补全与功能按钮选择器共源）。 */
export function useSessionLinkCandidateSearch(
  sessionId: string,
  enabled: boolean,
  query: string | null,
): { items: SessionLinkCandidate[]; loading: boolean } {
  const [items, setItems] = useState<SessionLinkCandidate[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!enabled || query === null) {
      setItems([]);
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    const delay = query.length > 0 ? 80 : 0;
    const timer = setTimeout(() => {
      void window.cyberslots
        ?.sessionLinkListCandidates?.({ hostSessionId: sessionId, query })
        .then((list) => {
          if (live) setItems(Array.isArray(list) ? list.slice(0, 60) : []);
        })
        .catch(() => live && setItems([]))
        .finally(() => live && setLoading(false));
    }, delay);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [enabled, query, sessionId]);

  return { items, loading };
}

/**
 * 复用定时任务会话树（`buildCronTreeGroups`）将候选列表组装为「本工作区优先 + 层级导轨 + 折叠态」树，
 * 并派生与视觉行 1:1 对应的 `flatCandidates`，供 `@@` 与 `+ -> 关联对话` 共用键盘导航。
 */
export function useSessionLinkCandidateTree(
  hostSessionId: string | undefined,
  items: readonly SessionLinkCandidate[],
  open = true,
): SessionLinkCandidateTreeState {
  const t = useT();
  const sessions = useChatStore((s) => s.sessions);
  const workspaces = useChatStore((s) => s.settings?.workspaces ?? EMPTY_WORKSPACES);
  const [collapsedBranches, setCollapsedBranches] = useState<Set<string>>(() => new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (!open) {
      setCollapsedBranches(new Set());
      setCollapsedGroups(new Set());
    }
  }, [open, hostSessionId]);

  const toggleBranch = useCallback((id: string, e: React.MouseEvent): void => {
    e.stopPropagation();
    setCollapsedBranches((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleGroup = useCallback((groupKey: string): void => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }, []);

  const { groups, flatCandidates } = useMemo(() => {
    if (items.length === 0) {
      return { groups: [] as PreparedSessionLinkTreeGroup[], flatCandidates: [] as SessionLinkCandidate[] };
    }
    const validWorkspaceIds = new Set(workspaces.map((w) => w.id));
    const { sortedSessions, universe, candidateById } = prepareSessionLinkTreeMetas<SessionMeta>({
      candidates: items,
      storeSessions: sessions,
      toFallbackMeta: (candidate) => ({
        id: candidate.sessionId,
        engine: candidate.engine,
        title: candidate.title,
        ...resolveCandidateFallbackFields(candidate, validWorkspaceIds),
        modelId: '',
        permissionMode: 'default',
        planMode: false,
        status: candidate.running ? 'running' : 'idle',
        createdAt: candidate.updatedAt || 0,
        updatedAt: candidate.updatedAt || 0,
        pinned: false,
        ...(candidate.archived ? { archived: true } : {}),
      }),
    });

    const chatLabel = t('cronPickerChats');
    const rawGroups = buildCronTreeGroups(
      sortedSessions,
      universe,
      workspaces,
      chatLabel,
      collapsedBranches,
    );
    const hostMeta = hostSessionId ? sessions.find((s) => s.id === hostSessionId) : undefined;
    const hostGroupKey = hostMeta
      ? groupSessionsByPosition([hostMeta], workspaces, {
          chatLabel,
          projectKeyOf: sessionProjectKey,
          workspaceLabelOf: (w) => projectWorkspaceName(w).main,
        })[0]?.key
      : undefined;

    const promoted = promoteCurrentWorkspaceGroups(rawGroups, candidateById, {
      hostGroupKey,
      sameWorkspaceLabel: t('sessionLinkSameWorkspace'),
      otherWorkspaceLabel: t('sessionLinkOtherWorkspace'),
    });

    const flat: SessionLinkCandidate[] = [];
    const mappedGroups: PreparedSessionLinkTreeGroup[] = promoted.map((g) => {
      const gKey = g.key || '__chat__';
      const isGroupCollapsed = collapsedGroups.has(gKey);
      const rows: PreparedSessionLinkTreeRow[] = [];
      for (const row of g.visibleRows) {
        const candidate = candidateById.get(row.node.item.id);
        if (!candidate) continue;
        let flatIndex = -1;
        if (!isGroupCollapsed) {
          flatIndex = flat.length;
          flat.push(candidate);
        }
        rows.push({
          ...row,
          flatIndex,
          candidate,
        });
      }
      return {
        key: g.key,
        kind: g.kind,
        label: g.label,
        folderCount: g.folderCount,
        sessions: g.sessions,
        visibleRows: rows,
        isCurrentWorkspace: g.isCurrentWorkspace,
      };
    });

    return { groups: mappedGroups, flatCandidates: flat };
  }, [items, sessions, workspaces, hostSessionId, collapsedBranches, collapsedGroups, t]);

  return {
    groups,
    flatCandidates,
    collapsedGroups,
    toggleBranch,
    toggleGroup,
  };
}

export interface SessionLinkCandidateListProps {
  hostSessionId?: string;
  query: string;
  items: SessionLinkCandidate[];
  tree?: SessionLinkCandidateTreeState;
  active: number;
  loading: boolean;
  compact?: boolean;
  maxHeightClass?: string;
  linkedModes?: ReadonlyMap<string, SessionLinkMode>;
  onActiveChange: (index: number) => void;
  onPick: (candidate: SessionLinkCandidate, mode: SessionLinkMode) => void;
}

export function SessionLinkCandidateList({
  hostSessionId,
  query,
  items,
  tree,
  active,
  loading,
  compact = false,
  maxHeightClass = 'max-h-64',
  linkedModes,
  onActiveChange,
  onPick,
}: SessionLinkCandidateListProps): JSX.Element {
  const t = useT();
  const activityMap = useSessionActivityMap();
  const listRef = useRef<HTMLDivElement | null>(null);
  const internalTree = useSessionLinkCandidateTree(hostSessionId, tree ? EMPTY_CANDIDATES : items, true);
  const { groups, flatCandidates, collapsedGroups, toggleBranch, toggleGroup } = tree ?? internalTree;

  useEffect(() => {
    if (flatCandidates.length === 0) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [active, flatCandidates.length]);

  return (
    <div
      ref={listRef}
      onMouseDown={(e) => e.preventDefault()}
      className={`no-scrollbar overflow-y-auto px-1.5 py-1.5 ${maxHeightClass}`}
    >
      {loading && groups.length === 0 ? (
        <div className="flex items-center justify-center gap-2 px-3 py-4 text-[11px] text-ink-faint">
          <BrandSpinner size={12} color="var(--accent)" />
          <span>{t('loading')}</span>
        </div>
      ) : groups.length === 0 ? (
        <div className="px-3 py-3 text-[11px] text-ink-faint">
          {query ? t('sessionLinkNoMatches') : t('sessionLinkEmptyCandidates')}
        </div>
      ) : (
        <div className="space-y-1.5">
          {groups.map((g) => {
            const gKey = g.key || '__chat__';
            const groupCollapsed = collapsedGroups.has(gKey);
            return (
              <div key={gKey} data-sl-group-kind={g.kind} className="space-y-0.5">
                <CronSessionGroupHeader
                  kind={g.kind}
                  label={g.label}
                  count={g.sessions.length}
                  collapsed={groupCollapsed}
                  onToggle={() => toggleGroup(gKey)}
                  badge={
                    g.isCurrentWorkspace ? (
                      <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-[9.5px] font-medium text-accent">
                        {t('sessionLinkSameWorkspace')}
                      </span>
                    ) : undefined
                  }
                />
                <CollapsibleGroup expanded={!groupCollapsed}>
                  <div className="space-y-0">
                    {g.visibleRows.map((row) => {
                      const { node, railLines, hasChildRowBelow, childrenCollapsed, flatIndex, candidate } = row;
                      const m = node.item;
                      const activity = activityMap.get(candidate.sessionId);
                      const running = activity ? activity.isRunning : Boolean(candidate.running);
                      const isSwitched = Boolean(
                        node.isBranch && node.parentEngine && node.parentEngine !== m.engine,
                      );
                      const linkedMode = linkedModes?.get(candidate.sessionId);
                      const isActive = flatIndex === active;

                      return (
                        <div
                          key={candidate.sessionId}
                          data-idx={flatIndex >= 0 ? flatIndex : undefined}
                          onMouseEnter={() => {
                            if (flatIndex >= 0) onActiveChange(flatIndex);
                          }}
                        >
                          <CronSessionRowFrame
                            node={node}
                            railLines={railLines}
                            hasChildRowBelow={hasChildRowBelow}
                            childrenCollapsed={childrenCollapsed}
                            onToggleCollapse={(e) => toggleBranch(m.id, e)}
                            cardClassName={`group relative flex min-w-0 flex-1 items-center gap-1 rounded-lg px-1.5 py-1 transition ${
                              isActive ? 'bg-bg-hover' : 'hover:bg-bg-hover/60'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => onPick(candidate, 'read')}
                              className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5 text-left"
                            >
                              <CronSessionEngineBadge
                                engine={candidate.engine}
                                running={running}
                                isSwitched={isSwitched}
                                parentEngine={node.parentEngine}
                              />
                              <Tip content={candidate.title} onlyOverflow>
                                <span className="min-w-0 flex-1 truncate text-[12.5px] leading-[20px] text-ink">
                                  {formatSidebarSessionTitle(candidate.title)}
                                </span>
                              </Tip>
                              {candidate.archived ? (
                                <span className="shrink-0 rounded bg-bg-active px-1 py-0.5 text-[9px] text-ink-faint">
                                  {t('sessionLinkArchivedBadge')}
                                </span>
                              ) : null}
                              {!candidate.sameWorkspace && !compact ? (
                                <span className="shrink-0 rounded bg-info/10 px-1 py-0.5 text-[9px] text-info">
                                  {t('sessionLinkCrossWorkspaceBadge')}
                                </span>
                              ) : null}
                              <span
                                className={`shrink-0 whitespace-nowrap text-[10px] tabular-nums text-ink-faint ${
                                  compact && (isActive || linkedMode)
                                    ? 'hidden'
                                    : compact
                                      ? 'group-hover:hidden'
                                      : ''
                                }`}
                              >
                                {t('sessionLinkTurnCount', { n: candidate.turnCount })}
                              </span>
                            </button>
                            <div
                              className={`shrink-0 items-center gap-1 ${
                                linkedMode || isActive ? 'flex' : 'hidden group-hover:flex'
                              }`}
                            >
                              <button
                                type="button"
                                aria-label={t('sessionLinkModeReadLabel')}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onPick(candidate, 'read');
                                }}
                                className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[10px] transition active:scale-[0.98] ${
                                  linkedMode === 'read'
                                    ? 'bg-info/15 font-medium text-info'
                                    : 'bg-bg-panel text-info hover:bg-bg-active'
                                }`}
                              >
                                <SessionLinkModeIcon mode="read" size={11} />
                                <span>{t('sessionLinkModeRead')}</span>
                              </button>
                              <button
                                type="button"
                                disabled={candidate.archived}
                                aria-label={t('sessionLinkModeDispatchLabel')}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onPick(candidate, 'dispatch');
                                }}
                                className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[10px] transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 ${
                                  linkedMode === 'dispatch'
                                    ? 'bg-accent-soft font-medium text-accent'
                                    : 'bg-bg-panel text-accent hover:bg-bg-active'
                                }`}
                              >
                                <SessionLinkModeIcon
                                  mode="dispatch"
                                  size={11}
                                  className={candidate.archived ? 'text-ink-faint' : 'text-accent'}
                                />
                                <span>{t('sessionLinkModeDispatch')}</span>
                              </button>
                            </div>
                          </CronSessionRowFrame>
                        </div>
                      );
                    })}
                  </div>
                </CollapsibleGroup>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function AtSessionMenu({
  hostSessionId,
  query,
  items,
  tree,
  active,
  loading,
  onActiveChange,
  onPick,
  inside = false,
  compact = false,
}: AtSessionMenuProps): JSX.Element {
  const t = useT();

  return (
    <div
      onMouseDown={(e) => e.preventDefault()}
      className={`absolute z-30 overflow-hidden rounded-sheet border border-line/70 bg-bg-input shadow-lg ${inside ? 'bottom-12 left-3 right-3' : 'bottom-full left-0 right-0 mb-2'}`}
    >
      <div className="flex items-center gap-2 border-b border-line px-3 py-1.5 text-[10.5px] text-ink-faint">
        <span className="font-mono text-accent">@@{query || '*'}</span>
        <span className="min-w-0 flex-1 truncate">{t('sessionLinkMenuTitle')}</span>
      </div>
      <SessionLinkCandidateList
        hostSessionId={hostSessionId}
        query={query}
        items={items}
        tree={tree}
        active={active}
        loading={loading}
        compact={compact}
        maxHeightClass={compact ? 'max-h-48' : 'max-h-72'}
        onActiveChange={onActiveChange}
        onPick={onPick}
      />
      <div className="border-t border-line px-3 py-1 text-[10.5px] text-ink-faint">{t('sessionLinkMenuHint')}</div>
    </div>
  );
}
