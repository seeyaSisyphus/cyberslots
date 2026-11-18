import { describe, expect, it } from 'vitest';

import {
  archivedDisplayTimestamp,
  arrangeSessionTree,
  computeMobileRailProps,
  computeTreeRailLines,
  filterCollapsedTree,
  groupSessionsByPosition,
  matchesPositionGroup,
  mergeSessionUniverse,
  RAIL_BASE_X,
  RAIL_LEAD_W,
  RAIL_STEP,
  type PositionSessionInput,
  type PositionWorkspaceRef,
  type TreeSessionInput,
} from './sessionTree';

type Node = TreeSessionInput & { title?: string };

const mkNode = (id: string, patch: Partial<Node> = {}): Node => ({
  id,
  engine: 'codex',
  ...patch,
});

describe('mergeSessionUniverse', () => {
  it('展示集优先去重合并，并防御非数组载荷', () => {
    const a1 = mkNode('a', { title: 'display' });
    const a2 = mkNode('a', { title: 'hidden' });
    const b = mkNode('b', { title: 'archived' });
    expect(mergeSessionUniverse([a1], [a2, b]).map((s) => s.title)).toEqual(['display', 'archived']);
    expect(mergeSessionUniverse(null, [b]).map((s) => s.id)).toEqual(['b']);
    expect(mergeSessionUniverse([a1], undefined).map((s) => s.id)).toEqual(['a']);
  });
});

describe('arrangeSessionTree', () => {
  it('支持 maxDepth 配置（桌面 3 / 手机 2）、递归后代 id 收集与 parentEngine 识别', () => {
    const a = mkNode('A', { engine: 'claude' });
    const b = mkNode('B', { parentId: 'A', engine: 'kimi' });
    const c = mkNode('C', { parentId: 'B', engine: 'codex' });
    const d = mkNode('D', { parentId: 'C', engine: 'opencode' });
    const e = mkNode('E', { parentId: 'D', engine: 'omp' });
    const all = [a, b, c, d, e];

    const desk = arrangeSessionTree(all, all, { maxDepth: 3 });
    expect(desk.map((r) => [r.item.id, r.depth])).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
      ['D', 3],
      ['E', 3],
    ]);
    expect(desk[0]?.childrenIds).toEqual(['B', 'C', 'D', 'E']);
    expect(desk[0]?.childrenCount).toBe(1);
    expect(desk[2]?.parentEngine).toBe('kimi');
    expect(desk[0]?.isBranch).toBe(false);
    expect(desk[1]?.isBranch).toBe(true);

    const mob = arrangeSessionTree(all, all, { maxDepth: 2 });
    expect(mob.map((r) => [r.item.id, r.depth])).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
      ['D', 2],
      ['E', 2],
    ]);
  });

  it('中间祖先隐藏时沿 allSessions 穿透挂靠最近可见祖先，保留直属 parentEngine；整链不可见则落根', () => {
    const root = mkNode('R', { engine: 'claude' });
    const hiddenMid = mkNode('M', { parentId: 'R', engine: 'kimi' });
    const child = mkNode('C', { parentId: 'M', engine: 'codex' });

    const rows = arrangeSessionTree([root, child], [root, hiddenMid, child]);
    expect(rows.map((r) => [r.item.id, r.depth])).toEqual([
      ['R', 0],
      ['C', 1],
    ]);
    expect(rows[1]?.parentEngine).toBe('kimi');
    expect(rows[1]?.isLastChild).toBe(true);

    const orphan = arrangeSessionTree([child], [root, hiddenMid, child]);
    expect(orphan.map((r) => [r.item.id, r.depth, r.isBranch])).toEqual([['C', 0, false]]);
  });

  it('自环或相互成环时阻断死循环并保证零漏单', () => {
    const selfLoop = mkNode('S', { parentId: 'S' });
    const x1 = mkNode('X1', { parentId: 'X2' });
    const x2 = mkNode('X2', { parentId: 'X1' });
    const rows = arrangeSessionTree([selfLoop, x1, x2], [selfLoop, x1, x2]);
    expect(rows.map((r) => [r.item.id, r.depth])).toEqual([
      ['S', 0],
      ['X1', 0],
      ['X2', 0],
    ]);
  });
});

describe('filterCollapsedTree', () => {
  it('折叠父节点后隐藏全部分支后代，展开兄弟分支不受影响', () => {
    const a = mkNode('A');
    const b1 = mkNode('B1', { parentId: 'A' });
    const c1 = mkNode('C1', { parentId: 'B1' });
    const b2 = mkNode('B2', { parentId: 'A' });
    const arranged = arrangeSessionTree([a, b1, c1, b2], [a, b1, c1, b2]);

    const collapsedB1 = filterCollapsedTree(arranged, new Set(['B1']));
    expect(collapsedB1.map((r) => [r.item.id, r.childrenCollapsed])).toEqual([
      ['A', false],
      ['B1', true],
      ['B2', false],
    ]);

    const collapsedA = filterCollapsedTree(arranged, new Set(['A']));
    expect(collapsedA.map((r) => [r.item.id, r.childrenCollapsed])).toEqual([['A', true]]);
  });
});

describe('computeTreeRailLines & computeMobileRailProps', () => {
  it('桌面几何恒等式：RAIL_BASE_X + RAIL_LEAD_W === RAIL_STEP，深层含后续浅层兄弟时生成 pass 穿透线', () => {
    expect(RAIL_BASE_X + RAIL_LEAD_W).toBe(RAIL_STEP);
    const items = [
      { row: { depth: 0 } },
      { row: { depth: 1 } },
      { row: { depth: 2 } },
      { row: { depth: 1 } },
      { row: { depth: 0 } },
    ];
    expect(computeTreeRailLines(items)).toEqual([
      [],
      [{ level: 1, kind: 'branch', continueDown: true }],
      [
        { level: 1, kind: 'pass' },
        { level: 2, kind: 'branch', continueDown: false },
      ],
      [{ level: 1, kind: 'branch', continueDown: false }],
      [],
    ]);
    expect(computeMobileRailProps(items.map((x) => x.row))).toEqual([
      { isLastChild: false, hasAncestorSibling: false },
      { isLastChild: false, hasAncestorSibling: false },
      { isLastChild: true, hasAncestorSibling: true },
      { isLastChild: true, hasAncestorSibling: false },
      { isLastChild: false, hasAncestorSibling: false },
    ]);
  });
});

describe('groupSessionsByPosition', () => {
  type PosItem = PositionSessionInput & { id: string; worktreeSource?: string };
  const ws: PositionWorkspaceRef = { id: 'ws-1', name: 'main-ws', folders: ['D:/a', 'D:/b'] };

  it('工作区优先于 cwd，同目录路径经 pathKey 归一合并，聊天组不带 cwd 字段', () => {
    const items: PosItem[] = [
      { id: '1', chatMode: 'work', cwd: 'D:\\Repo\\Alpha' },
      { id: '2', chatMode: 'work', cwd: 'd:/repo/alpha/' },
      { id: '3', chatMode: 'work', cwd: 'D:/b', workspaceId: 'ws-1' },
      { id: '4', chatMode: 'work', cwd: 'D:/orphan-ws', workspaceId: 'ws-missing' },
      { id: '5', chatMode: 'chat', cwd: '' },
    ];
    const groups = groupSessionsByPosition(items, [ws], {
      chatLabel: '聊天',
      projectKeyOf: (s) => s.worktreeSource ?? s.cwd ?? '',
    });

    expect(groups.map((g) => [g.key, g.kind, g.label, g.sessions.map((x) => x.id)])).toEqual([
      ['d:/repo/alpha', 'project', 'Alpha', ['1', '2']],
      ['ws:ws-1', 'workspace', 'main-ws', ['3']],
      ['d:/orphan-ws', 'project', 'orphan-ws', ['4']],
      ['', 'chat', '聊天', ['5']],
    ]);
    expect(groups[0]?.cwd).toBe('D:\\Repo\\Alpha');
    expect(groups[1]?.folderCount).toBe(2);
    expect('cwd' in groups[3]!).toBe(false);

    // matchesPositionGroup 与 groupSessionsByPosition 成员口径逐组同源（含孤儿 workspaceId 降级与 worktreeSource 归源）
    const validWsIds = new Set([ws.id]);
    const item6: PosItem = { id: '6', chatMode: 'work', cwd: 'C:/wt/branch', worktreeSource: 'D:\\Repo\\Alpha' };
    const all = [...items, item6];
    const keyOf = (s: PosItem) => s.worktreeSource ?? s.cwd ?? '';
    expect(all.filter((s) => matchesPositionGroup(s, groups[0]!, validWsIds, keyOf)).map((s) => s.id)).toEqual(['1', '2', '6']);
    expect(all.filter((s) => matchesPositionGroup(s, groups[1]!, validWsIds, keyOf)).map((s) => s.id)).toEqual(['3']);
    expect(all.filter((s) => matchesPositionGroup(s, groups[2]!, validWsIds, keyOf)).map((s) => s.id)).toEqual(['4']);
    expect(all.filter((s) => matchesPositionGroup(s, groups[3]!, validWsIds, keyOf)).map((s) => s.id)).toEqual(['5']);
  });
});

describe('archivedDisplayTimestamp', () => {
  it('按排序基准返回对应时间戳，缺省字段安全回退 updatedAt', () => {
    const full = { createdAt: 100, updatedAt: 200, archivedAt: 300 };
    expect(archivedDisplayTimestamp(full, 'archived')).toBe(300);
    expect(archivedDisplayTimestamp(full, 'created')).toBe(100);
    expect(archivedDisplayTimestamp(full, 'updated')).toBe(200);
    expect(archivedDisplayTimestamp(full, 'title')).toBe(200);

    const legacy = { updatedAt: 200 };
    expect(archivedDisplayTimestamp(legacy, 'archived')).toBe(200);
    expect(archivedDisplayTimestamp(legacy, 'created')).toBe(200);
  });
});
