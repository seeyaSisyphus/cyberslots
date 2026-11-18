import { describe, expect, it } from 'vitest';
import {
  ARCHIVE_CLEANUP_PRESET_DAYS,
  DEFAULT_ARCHIVE_CLEANUP_DAYS,
  clampArchiveCleanupDays,
  compareArchivedSessions,
  computeArchiveCleanupCutoff,
  deriveTriSelectionState,
  filterExpiredArchivedSessions,
  groupArchivedByPosition,
  partitionArchivedGroups,
  toggleScopeSelection,
} from './archiveModel';

describe('archiveModel', () => {
  it('clamps cleanup days, computes cutoff, and filters expired sessions', () => {
    expect(ARCHIVE_CLEANUP_PRESET_DAYS).toEqual([7, 30, 90, 180]);
    expect(DEFAULT_ARCHIVE_CLEANUP_DAYS).toBe(30);
    expect(clampArchiveCleanupDays('invalid')).toBe(30);
    expect(clampArchiveCleanupDays(0)).toBe(30);
    expect(clampArchiveCleanupDays(9999)).toBe(3650);
    expect(clampArchiveCleanupDays('14')).toBe(14);

    const now = 1_700_000_000_000;
    const cutoff = computeArchiveCleanupCutoff(7, now);
    expect(cutoff).toBe(now - 7 * 86_400_000);
    const matched = filterExpiredArchivedSessions(
      [
        { id: 'old', updatedAt: cutoff - 1 },
        { id: 'edge', updatedAt: cutoff },
        { id: 'new', updatedAt: cutoff + 5 },
      ],
      cutoff,
    );
    expect(matched.map((s) => s.id)).toEqual(['old']);
  });

  it('sorts archived sessions identically for numeric desktop and tie-broken mobile modes', () => {
    const items = [
      { id: 'a', title: 'Task 10', updatedAt: 200, archivedAt: 100, createdAt: 10 },
      { id: 'b', title: 'Task 2', updatedAt: 300, archivedAt: 250, createdAt: 20 },
      { id: 'c', title: 'Alpha', updatedAt: 400, createdAt: 5 },
    ];
    expect(
      [...items]
        .sort((x, y) => compareArchivedSessions(x, y, { field: 'archivedAt', dir: 'desc' }))
        .map((x) => x.id),
    ).toEqual(['c', 'b', 'a']);
    expect(
      [...items]
        .sort((x, y) =>
          compareArchivedSessions(x, y, {
            field: 'title',
            dir: 'asc',
            numeric: true,
          }),
        )
        .map((x) => x.id),
    ).toEqual(['c', 'b', 'a']);
    expect(
      [
        { id: 'older', title: 'Same', updatedAt: 100 },
        { id: 'newer', title: 'Same', updatedAt: 200 },
      ]
        .sort((x, y) =>
          compareArchivedSessions(x, y, {
            field: 'title',
            dir: 'desc',
            locale: 'zh',
            tieBreakUpdatedDesc: true,
          }),
        )
        .map((x) => x.id),
    ).toEqual(['newer', 'older']);
  });

  it('partitions desktop groups and sorts mobile position groups by title when requested', () => {
    const workspaces = [{ id: 'ws1', name: 'Workspace One' }];
    const sessions = [
      { id: '1', chatMode: 'work' as const, workspaceId: 'ws1', cwd: '/repo/a', updatedAt: 10 },
      { id: '2', chatMode: 'work' as const, cwd: '/repo/Zeta', updatedAt: 20 },
      { id: '3', chatMode: 'work' as const, cwd: '/repo/Alpha', updatedAt: 30 },
      { id: '4', chatMode: 'chat' as const, cwd: '', updatedAt: 40 },
    ];
    const desktop = partitionArchivedGroups(sessions, workspaces, (s) => s.cwd ?? '');
    expect(desktop.workspaces.map((g) => g.workspace.id)).toEqual(['ws1']);
    expect(desktop.projects.map((p) => p.name)).toEqual(['Zeta', 'Alpha']);
    expect(desktop.chats.map((c) => c.id)).toEqual(['4']);

    const mobile = groupArchivedByPosition(sessions, workspaces, {
      chatLabel: '聊天',
      projectKeyOf: (s) => (s.chatMode === 'work' ? (s.cwd ?? '') : ''),
      titleSortDir: 'asc',
    });
    expect(mobile.map((g) => g.label)).toEqual(['聊天', 'Alpha', 'Workspace One', 'Zeta']);
  });

  it('derives tri-state selection and toggles scope with optional outside preservation', () => {
    expect(deriveTriSelectionState([], new Set(['a']))).toBe('unchecked');
    expect(deriveTriSelectionState(['a', 'b'], new Set())).toBe('unchecked');
    expect(deriveTriSelectionState(['a', 'b'], new Set(['a']))).toBe('indeterminate');
    expect(deriveTriSelectionState(['a', 'b'], new Set(['a', 'b', 'c']))).toBe('checked');

    expect([...toggleScopeSelection(new Set(['outside']), ['a', 'b'], { preserveOutsideScope: true })]).toEqual([
      'outside',
      'a',
      'b',
    ]);
    expect([...toggleScopeSelection(new Set(['outside', 'a', 'b']), ['a', 'b'], { preserveOutsideScope: true })]).toEqual([
      'outside',
    ]);
    expect([...toggleScopeSelection(new Set(['outside']), ['a', 'b'], { preserveOutsideScope: false })]).toEqual([
      'a',
      'b',
    ]);
    expect([...toggleScopeSelection(new Set(['a', 'b']), ['a', 'b'], { preserveOutsideScope: false })]).toEqual([]);
  });
});
