// @vitest-environment jsdom
// ?? jsdom?Sidebar ?????chatStore ? logger.ts ??????? window?

import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { arrange, computeTreeRailLines } from './Sidebar';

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

describe('computeTreeRailLines - desktop sidebar tree guide lines', () => {
  it('returns empty lines for root sessions (depth 0)', () => {
    const items = [{ row: { depth: 0 } }, { row: { depth: 0 } }];
    const lines = computeTreeRailLines(items);
    expect(lines).toEqual([[], []]);
  });

  it('generates branch lines with continueDown for non-last siblings and terminates on last child', () => {
    const items = [
      { row: { depth: 0 } }, // Root
      { row: { depth: 1 } }, // Child 1
      { row: { depth: 1 } }, // Child 2
    ];
    const lines = computeTreeRailLines(items);
    expect(lines[0]).toEqual([]);
    expect(lines[1]).toEqual([{ level: 1, kind: 'branch', continueDown: true }]);
    expect(lines[2]).toEqual([{ level: 1, kind: 'branch', continueDown: false }]);
  });

  it('handles user screenshot multi-level tree correctly (ancestor pass-through + branch continue)', () => {
    // 对应用户截图结构：
    // 0: Subagent未跟随主模型 (Root)
    // 1: 手机设置subagent (Child 1)
    // 2: 手机设置subagent (Grandchild 1)
    // 3: Subagent未跟随主模型 (Grandchild 2)
    // 4: 语音不回显 (Child 2)
    // 5: 语音识别回显丢失 (Next Root)
    const items = [
      { row: { depth: 0 } }, // Row 0
      { row: { depth: 1 } }, // Row 1
      { row: { depth: 2 } }, // Row 2
      { row: { depth: 2 } }, // Row 3
      { row: { depth: 1 } }, // Row 4
      { row: { depth: 0 } }, // Row 5
    ];
    const lines = computeTreeRailLines(items);

    expect(lines[0]).toEqual([]);
    // Row 1: 后续有 Row 4 兄弟，竖线继续向下贯穿
    expect(lines[1]).toEqual([{ level: 1, kind: 'branch', continueDown: true }]);
    // Row 2: 祖先 depth 1 穿透向下，当前 depth 2 拐弯并向下延伸给 Row 3
    expect(lines[2]).toEqual([
      { level: 1, kind: 'pass' },
      { level: 2, kind: 'branch', continueDown: true },
    ]);
    // Row 3: 祖先 depth 1 穿透向下，当前 depth 2 作为末尾孙分支收口 (continueDown = false)
    expect(lines[3]).toEqual([
      { level: 1, kind: 'pass' },
      { level: 2, kind: 'branch', continueDown: false },
    ]);
    // Row 4: depth 1 作为末尾子分支收口
    expect(lines[4]).toEqual([{ level: 1, kind: 'branch', continueDown: false }]);
    // Row 5: 根节点无导轨线
    expect(lines[5]).toEqual([]);
  });

  it('does not draw orphan ancestor pass-through line when parent has no further siblings', () => {
    const items = [
      { row: { depth: 0 } }, // Root
      { row: { depth: 1 } }, // Only Child
      { row: { depth: 2 } }, // Grandchild
      { row: { depth: 0 } }, // Next Root
    ];
    const lines = computeTreeRailLines(items);
    expect(lines[0]).toEqual([]);
    expect(lines[1]).toEqual([{ level: 1, kind: 'branch', continueDown: false }]);
    // Child 后面没有同级兄弟了，因此 Grandchild 左侧不应该绘制悬空的 level 1 穿透线
    expect(lines[2]).toEqual([{ level: 2, kind: 'branch', continueDown: false }]);
    expect(lines[3]).toEqual([]);
  });

  it('respects depthOffset when passed', () => {
    const items = [
      { row: { depth: 0 } },
      { row: { depth: 1 } },
    ];
    // 当 depthOffset 为 1 时，原本 depth 0 变为 1，原本 depth 1 变为 2
    const lines = computeTreeRailLines(items, 1);
    expect(lines[0]).toEqual([{ level: 1, kind: 'branch', continueDown: false }]);
    expect(lines[1]).toEqual([{ level: 2, kind: 'branch', continueDown: false }]);
  });
});
