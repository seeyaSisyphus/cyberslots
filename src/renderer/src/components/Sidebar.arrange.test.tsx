// @vitest-environment jsdom
// ?? jsdom?Sidebar ?????chatStore ? logger.ts ??????? window?

import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { arrange } from './Sidebar';

const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  engine: 'kimi',
  title: `t-${id}`,
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...patch,
});

const A = meta('A');
const B = meta('B', { parentId: 'A' });
const C = meta('C', { parentId: 'B' });
const D = meta('D', { parentId: 'C' });

/** [id, depth] for compact assertions. */
const ids = (rows: ReturnType<typeof arrange>): Array<[string, number]> =>
  rows.map((r) => [r.meta.id, r.depth]);

describe('arrange - three-level branch tree', () => {
  it('nests a full chain at depth 0 / 1 / 2', () => {
    const rows = arrange([A, B, C], [A, B, C]);
    expect(ids(rows)).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
    ]);
  });

  it('caps depth at 3 for deeper chains', () => {
    const rows = arrange([A, B, C, D], [A, B, C, D]);
    expect(ids(rows)).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
      ['D', 3],
    ]);
  });

  it('re-anchors a branch under its nearest visible ancestor when its parent is archived', () => {
    // B ?????????????? allSessions ??? C ?? A ??depth 1?
    const all = [A, B, C];
    const rows = arrange([A, C], all);
    expect(rows.map((r) => r.meta.id)).toEqual(['A', 'C']);
    expect(rows[1]!.depth).toBe(1);
  });

  it('skips multiple hidden ancestors and lands on the nearest visible one', () => {
    // ??A(?? root) ? B(??) ? C(??) ? D(??) ? E(??)
    const hB = meta('B', { parentId: 'A' });
    const Cv = meta('C', { parentId: 'B' });
    const hD = meta('D', { parentId: 'C' });
    const Ev = meta('E', { parentId: 'D' });
    const rows = arrange([A, Cv, Ev], [A, hB, Cv, hD, Ev]);
    expect(ids(rows)).toEqual([
      ['A', 0],
      ['C', 1],
      ['E', 2],
    ]);
  });

  it('falls back to root when the whole ancestor chain is invisible', () => {
    const all = [A, B, C]; // A?B ???
    const rows = arrange([C], all);
    expect(ids(rows)).toEqual([['C', 0]]);
  });

  it('treats a dangling parentId (not in allSessions) as root', () => {
    const orphan = meta('X', { parentId: 'GONE' });
    const rows = arrange([orphan], [orphan]);
    expect(ids(rows)).toEqual([['X', 0]]);
  });

  it('preserves sibling order from the input (display) order', () => {
    const x = meta('x', { parentId: 'A' });
    const y = meta('y', { parentId: 'A' });
    const rows = arrange([A, y, x], [A, x, y]);
    expect(rows.map((r) => r.meta.id)).toEqual(['A', 'y', 'x']);
  });

  it('still nests engine-switch chained branches like ordinary forks', () => {
    const chained = meta('CH', { parentId: 'A', chained: true });
    const rows = arrange([A, chained], [A, chained]);
    expect(rows.map((r) => r.meta.id)).toEqual(['A', 'CH']);
    expect(rows[1]!.depth).toBe(1);
  });
});
