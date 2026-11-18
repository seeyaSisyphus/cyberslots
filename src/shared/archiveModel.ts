/**
 * archiveModel — 已归档会话的清理截止线、排序、位置分组与三态全选纯逻辑（双端 SSOT）。
 *
 * 将桌面 `ArchivedView.tsx` 与手机 `ArchivePage.tsx` / `ArchiveCleanupSheet.tsx` 中重复的
 * 归档排序比较器、天数钳位与截止线计算、位置分组装配及三态勾选集合变更收敛为唯一真源。
 */

import { pathBaseName, pathKey } from './remote';
import {
  groupSessionsByPosition,
  type PositionSessionGroup,
  type PositionWorkspaceRef,
} from './sessionTree';

export const ARCHIVE_CLEANUP_PRESET_DAYS = [7, 30, 90, 180] as const;
export const DEFAULT_ARCHIVE_CLEANUP_DAYS = 30;
const DAY_MS = 86_400_000;

export function clampArchiveCleanupDays(
  raw: number | string,
  fallback = DEFAULT_ARCHIVE_CLEANUP_DAYS,
): number {
  const parsed = typeof raw === 'number' ? Math.trunc(raw) : parseInt(raw, 10);
  const val = Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  return Math.max(1, Math.min(3650, val));
}

export function computeArchiveCleanupCutoff(days: number, now = Date.now()): number {
  return now - clampArchiveCleanupDays(days) * DAY_MS;
}

export function filterExpiredArchivedSessions<T extends { readonly updatedAt: number }>(
  sessions: readonly T[],
  cutoff: number,
): T[] {
  return sessions.filter((s) => s.updatedAt < cutoff);
}

export type ArchiveSortField = 'archivedAt' | 'updatedAt' | 'createdAt' | 'title';

export interface ArchiveSortOptions {
  readonly field: ArchiveSortField;
  readonly dir: 'asc' | 'desc';
  readonly locale?: string;
  readonly numeric?: boolean;
  readonly tieBreakUpdatedDesc?: boolean;
}

export interface ArchiveSortableSession {
  readonly title: string;
  readonly updatedAt: number;
  readonly archivedAt?: number;
  readonly createdAt?: number;
}

export function compareArchivedSessions<T extends ArchiveSortableSession>(
  a: T,
  b: T,
  opts: ArchiveSortOptions,
): number {
  const sign = opts.dir === 'asc' ? 1 : -1;
  if (opts.field === 'title') {
    const cmp =
      opts.dir === 'asc'
        ? a.title.localeCompare(b.title, opts.locale, {
            numeric: opts.numeric,
            sensitivity: opts.numeric ? 'base' : undefined,
          })
        : b.title.localeCompare(a.title, opts.locale, {
            numeric: opts.numeric,
            sensitivity: opts.numeric ? 'base' : undefined,
          });
    if (cmp !== 0) return cmp;
    return opts.tieBreakUpdatedDesc ? b.updatedAt - a.updatedAt : 0;
  }
  const av =
    opts.field === 'archivedAt'
      ? (a.archivedAt ?? a.updatedAt)
      : opts.field === 'createdAt'
        ? (a.createdAt ?? a.updatedAt)
        : a.updatedAt;
  const bv =
    opts.field === 'archivedAt'
      ? (b.archivedAt ?? b.updatedAt)
      : opts.field === 'createdAt'
        ? (b.createdAt ?? b.updatedAt)
        : b.updatedAt;
  return sign * (av - bv);
}

export interface PartitionedArchivedGroups<
  TSession,
  TWorkspace extends PositionWorkspaceRef = PositionWorkspaceRef,
> {
  readonly workspaces: Array<{ workspace: TWorkspace; sessions: TSession[] }>;
  readonly projects: Array<{ cwd: string; name: string; sessions: TSession[] }>;
  readonly chats: TSession[];
}

/** 桌面端分区归档分组：按 workspaces（保持设置顺序）→ projects（按首个归档出现序）→ chats。 */
export function partitionArchivedGroups<
  TSession extends { readonly chatMode: 'chat' | 'work'; readonly workspaceId?: string },
  TWorkspace extends PositionWorkspaceRef = PositionWorkspaceRef,
>(
  archived: readonly TSession[],
  workspaces: ReadonlyArray<TWorkspace>,
  getProjectKey: (session: TSession) => string,
): PartitionedArchivedGroups<TSession, TWorkspace> {
  const wsIds = new Set(workspaces.map((w) => w.id));
  const chats: TSession[] = [];
  const byWs = new Map<string, TSession[]>();
  const byCwd = new Map<string, { raw: string; list: TSession[] }>();

  for (const s of archived) {
    if (s.workspaceId && wsIds.has(s.workspaceId)) {
      const list = byWs.get(s.workspaceId) ?? [];
      list.push(s);
      byWs.set(s.workspaceId, list);
    } else if (s.chatMode === 'work') {
      const raw = getProjectKey(s);
      const k = pathKey(raw);
      const slot = byCwd.get(k) ?? { raw, list: [] };
      slot.list.push(s);
      byCwd.set(k, slot);
    } else {
      chats.push(s);
    }
  }

  return {
    workspaces: workspaces
      .map((workspace) => ({ workspace, sessions: byWs.get(workspace.id) ?? [] }))
      .filter((g) => g.sessions.length > 0),
    projects: [...byCwd.values()].map(({ raw, list }) => ({
      cwd: raw,
      name: pathBaseName(raw),
      sessions: list,
    })),
    chats,
  };
}

/** 移动端平坦位置归档分组：复用 `groupSessionsByPosition`，并在标题排序下重排分组头。 */
export function groupArchivedByPosition<
  TSession extends {
    readonly chatMode: 'chat' | 'work';
    readonly cwd?: string;
    readonly workspaceId?: string;
    readonly updatedAt: number;
  },
  TWorkspace extends PositionWorkspaceRef = PositionWorkspaceRef,
>(
  sorted: readonly TSession[],
  workspaces: ReadonlyArray<TWorkspace>,
  opts: {
    readonly chatLabel: string;
    readonly projectKeyOf: (session: TSession) => string;
    readonly titleSortDir?: 'asc' | 'desc';
  },
): PositionSessionGroup<TSession>[] {
  const groups = groupSessionsByPosition(sorted, workspaces, {
    chatLabel: opts.chatLabel,
    projectKeyOf: opts.projectKeyOf,
  });
  if (opts.titleSortDir === 'asc') {
    groups.sort(
      (a, b) =>
        a.label.localeCompare(b.label, 'zh') ||
        (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0),
    );
  } else if (opts.titleSortDir === 'desc') {
    groups.sort(
      (a, b) =>
        b.label.localeCompare(a.label, 'zh') ||
        (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0),
    );
  }
  return groups;
}

export type TriSelectionState = 'checked' | 'indeterminate' | 'unchecked';

export function deriveTriSelectionState(
  scopeIds: readonly string[],
  selectedIds: ReadonlySet<string>,
): TriSelectionState {
  if (scopeIds.length === 0) return 'unchecked';
  let hit = 0;
  for (const id of scopeIds) {
    if (selectedIds.has(id)) hit += 1;
  }
  if (hit === scopeIds.length) return 'checked';
  if (hit > 0) return 'indeterminate';
  return 'unchecked';
}

export function toggleScopeSelection(
  prev: ReadonlySet<string>,
  scopeIds: readonly string[],
  opts?: { readonly preserveOutsideScope?: boolean },
): Set<string> {
  const allSelected = scopeIds.length > 0 && scopeIds.every((id) => prev.has(id));
  const preserve = opts?.preserveOutsideScope === true;
  if (allSelected) {
    if (!preserve) return new Set();
    const next = new Set(prev);
    for (const id of scopeIds) next.delete(id);
    return next;
  }
  if (!preserve) return new Set(scopeIds);
  const next = new Set(prev);
  for (const id of scopeIds) next.add(id);
  return next;
}
