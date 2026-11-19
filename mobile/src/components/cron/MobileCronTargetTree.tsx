/**
 * MobileCronTargetTree — 手机端定时任务「绑定对话」目标树（与桌面 CronBoundTargetsTree 双端同构）。
 *
 * 复用首页会话树组件与位置分组模块：
 *  - `groupSessionsByProject`：命名工作区 → 项目目录（worktreeSource 优先、正反斜杠归一）→ 聊天；
 *  - `mergeSessionUniverse` + `computeFamilyTimestamps`：穿越未绑定/已归档祖先节点，家族最新活动置顶；
 *  - `arrangeSessions` + `filterCollapsedBranches` + `computeMobileRailProps` + `CompactBranchRail`：
 *    与 `SessionPickerSheet` 共用同轴 1.5px 半透明圆角导轨，不画 `↳`，跨引擎展示 `⇄`。
 */

import { useMemo, useState, type MouseEvent } from 'react';
import { ChevronRight, Folder, Layers, MessageSquare, X } from 'lucide-react';

import { isBackgroundRunning } from '@shared/boardSessions';
import { computeFamilyTimestamps } from '@shared/sessionFamily';
import type { EngineId, RemoteWorkspaceEntry, SessionSummary } from '../../rpc/protocol';
import { useT } from '../../i18n';
import { groupSessionsByProject } from '../../pages/projectGroups';
import { useRemoteStore } from '../../store/remoteStore';
import { useMobileXAgentStore } from '../../store/xagentRemoteActions';
import { EngineIcon } from '../EngineIcon';
import { PlanetOrbit } from '../PlanetOrbit';
import {
  CompactBranchRail,
  CompactParentDownLine,
  arrangeSessions,
  computeMobileRailProps,
  filterCollapsedBranches,
  mergeSessionUniverse,
} from '../sessionTree';

const EMPTY_WORKSPACES: RemoteWorkspaceEntry[] = [];

function makeFallbackSummary(id: string, fallbackEngine: EngineId): SessionSummary {
  return {
    id,
    engine: fallbackEngine,
    title: id,
    cwd: '',
    status: 'idle',
    chatMode: 'chat',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: 0,
  };
}

export function MobileCronTargetTree({
  targetIds,
  sessions,
  archivedSessions,
  workspaces,
  fallbackEngine,
  onRemove,
}: {
  targetIds: readonly string[];
  sessions: readonly SessionSummary[];
  archivedSessions: readonly SessionSummary[];
  workspaces: ReadonlyArray<RemoteWorkspaceEntry>;
  fallbackEngine: EngineId;
  onRemove: (id: string) => void;
}): JSX.Element | null {
  const t = useT();
  const dispatching = useRemoteStore((s) => s.dispatching);
  const digests = useRemoteStore((s) => s.digests);
  const parentSignals = useMobileXAgentStore((s) => s.parentSignals);
  const [collapsedBranches, setCollapsedBranches] = useState<Set<string>>(() => new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());

  const safeWorkspaces = Array.isArray(workspaces) ? workspaces : EMPTY_WORKSPACES;

  const { universe, groups } = useMemo(() => {
    if (targetIds.length === 0) return { universe: [] as SessionSummary[], groups: [] };
    const fullStoreUniverse = mergeSessionUniverse(sessions, archivedSessions);
    const byId = new Map(fullStoreUniverse.map((m) => [m.id, m] as const));
    const orderIndex = new Map<string, number>();
    const resolved = targetIds.map((id, idx) => {
      orderIndex.set(id, idx);
      return byId.get(id) ?? makeFallbackSummary(id, fallbackEngine);
    });
    const combinedUniverse = mergeSessionUniverse(resolved, fullStoreUniverse);
    const familyTimes = computeFamilyTimestamps(combinedUniverse);
    const sortedTargets = resolved.slice().sort(
      (a, b) =>
        (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt) ||
        b.updatedAt - a.updatedAt ||
        (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0),
    );
    return {
      universe: combinedUniverse,
      groups: groupSessionsByProject(sortedTargets, safeWorkspaces, t('cronPickerChats')),
    };
  }, [targetIds, sessions, archivedSessions, safeWorkspaces, fallbackEngine, t]);

  if (targetIds.length === 0) return null;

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
    <div className="space-y-2">
      {groups.map((g) => {
        const gKey = g.key || '__chat__';
        const groupCollapsed = collapsedGroups.has(gKey);
        const arranged = arrangeSessions(g.sessions, universe);
        const visibleRows = filterCollapsedBranches(arranged, collapsedBranches);
        const railProps = computeMobileRailProps(visibleRows);

        return (
          <div key={gKey}>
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
              <span className="shrink-0 rounded-full bg-bg-active px-2 py-0.5 text-[10.5px] font-mono tabular-nums text-ink-faint">
                {g.sessions.length}
              </span>
            </button>

            {!groupCollapsed && (
              <div className="mt-1 space-y-0.5">
                {visibleRows.map((row, idx) => {
                  const m = row.session;
                  const isDispatching = Boolean(dispatching[m.id]);
                  const digest = digests[m.id];
                  const running =
                    m.status === 'running' ||
                    isDispatching ||
                    isBackgroundRunning(
                      m.status,
                      digest?.bg,
                      isDispatching,
                      Boolean(digest?.bgActive || parentSignals[m.id]?.active),
                    );
                  const isSwitched = Boolean(
                    row.isBranch && row.parentEngine && row.parentEngine !== m.engine,
                  );

                  return (
                    <div
                      key={m.id}
                      data-session-id={m.id}
                      className="relative flex w-full items-center gap-1.5 rounded-xl py-2 pr-2"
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
                      ) : (
                        <span className="relative flex h-4 w-4 shrink-0 items-center justify-center self-center">
                          <EngineIcon engine={m.engine} size={14} />
                          {running && (
                            <PlanetOrbit targetSize={14} orbitRadius={10} starSizes={[2.1, 1.7, 1.4]} />
                          )}
                        </span>
                      )}

                      {row.hasChildren && (
                        <span className="relative flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center">
                          <EngineIcon engine={m.engine} size={14} />
                          {running && (
                            <PlanetOrbit targetSize={14} orbitRadius={10} starSizes={[2.1, 1.7, 1.4]} />
                          )}
                        </span>
                      )}

                      {isSwitched && (
                        <span className="shrink-0 text-[10px] font-semibold text-accent">⇄</span>
                      )}

                      <span
                        className="min-w-0 flex-1 truncate text-[12.5px] font-medium"
                        style={{ color: 'var(--ink)' }}
                      >
                        {m.title}
                      </span>

                      <button
                        type="button"
                        onClick={() => onRemove(m.id)}
                        aria-label={t('remove')}
                        className="relative flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint transition active:opacity-60 before:absolute before:-inset-2 before:content-['']"
                      >
                        <X size={12} />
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
  );
}
