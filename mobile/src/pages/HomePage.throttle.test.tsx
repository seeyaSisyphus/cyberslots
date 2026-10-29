/**
 * @vitest-environment jsdom
 *
 * 首页大组展开阶梯单测：
 * 1. sliceSessionTreeRows：大组限流切片算法；
 * 2. 核心契约：运行中的对话（running / dispatching / awaiting 等）绝不受限流截断，始终全量展示；
 * 3. 阶梯口径：默认 7 棵 → 点 1 次 17 棵（+10）→ 点 2 次 32 棵（+15）→ 再点全展。
 */
import { describe, expect, it } from 'vitest';
import {
  sliceSessionTreeRows,
  DEFAULT_TREE_LIMIT,
  TREE_ALL_STEP,
  TREE_STEP_LIMITS,
  treeLimitForStep,
} from '../components/SessionListRows';
import type { ArrangedSessionRow } from '../components/sessionTree';
import type { SessionSummary } from '../rpc/protocol';

function makeRow(id: string, depth = 0, status: SessionSummary['status'] = 'idle'): ArrangedSessionRow & { childrenCollapsed: boolean } {
  return {
    session: {
      id,
      title: `会话-${id}`,
      engine: 'claude',
      status,
      cwd: '/workspace/cyberslots',
      updatedAt: 1000,
      chatMode: 'work',
    } as SessionSummary,
    depth,
    isBranch: depth > 0,
    isLastChild: false,
    hasChildren: false,
    childrenCount: 0,
    childrenCollapsed: false,
  };
}

function makeTrees(count: number): Array<ArrangedSessionRow & { childrenCollapsed: boolean }> {
  const rows: Array<ArrangedSessionRow & { childrenCollapsed: boolean }> = [];
  for (let i = 1; i <= count; i++) rows.push(makeRow(`root-${i}`, 0));
  return rows;
}

describe('sliceSessionTreeRows 大组限流切片算法', () => {
  it('树总数未达 limit 时全量返回，hiddenCount 为 0', () => {
    const { displayedRows, hiddenCount } = sliceSessionTreeRows(makeTrees(5), DEFAULT_TREE_LIMIT, () => false);
    expect(displayedRows).toHaveLength(5);
    expect(hiddenCount).toBe(0);
  });

  it('超过 limit 且无活跃会话时，仅展示前 7 棵树，其余计入 hiddenCount', () => {
    // 14 棵根会话树，每棵各带 1 个子分支（共 28 条）
    const rows: Array<ArrangedSessionRow & { childrenCollapsed: boolean }> = [];
    for (let i = 1; i <= 14; i++) {
      rows.push(makeRow(`root-${i}`, 0));
      rows.push(makeRow(`child-${i}`, 1));
    }

    const { displayedRows, hiddenCount } = sliceSessionTreeRows(rows, DEFAULT_TREE_LIMIT, () => false);
    // 默认展示前 7 棵树 = 14 条
    expect(displayedRows).toHaveLength(14);
    // 隐藏后 7 棵树 = 14 条
    expect(hiddenCount).toBe(14);
  });

  it('★ 契约验收：超过 limit 的树若包含运行中会话，绝不受截断限制，始终全量可见！', () => {
    const rows: Array<ArrangedSessionRow & { childrenCollapsed: boolean }> = [];
    for (let i = 1; i <= 7; i++) {
      rows.push(makeRow(`root-${i}`, 0, i === 6 ? 'running' : 'idle'));
      rows.push(makeRow(`child-${i}`, 1));
    }

    const { displayedRows, hiddenCount } = sliceSessionTreeRows(rows, 5, (s) => s.status === 'running');

    // 前 5 棵树（10 条）+ 第 6 棵运行中的树（2 条）= 12 条
    expect(displayedRows).toHaveLength(12);
    expect(displayedRows.some((r) => r.session.id === 'child-6')).toBe(true);
    // 仅隐藏第 7 棵空闲树 = 2 条
    expect(hiddenCount).toBe(2);
    expect(displayedRows.some((r) => r.session.id === 'root-7')).toBe(false);
  });

  it('超过 limit 但子分支处于运行态时，整棵树同样保留展示不受限流', () => {
    const rows: Array<ArrangedSessionRow & { childrenCollapsed: boolean }> = [];
    for (let i = 1; i <= 8; i++) {
      rows.push(makeRow(`root-${i}`, 0));
      rows.push(makeRow(`child-${i}`, 1, i === 7 ? 'awaiting' : 'idle'));
    }

    const { displayedRows, hiddenCount } = sliceSessionTreeRows(rows, 5, (s) => s.status === 'awaiting');

    // 前 5 棵（10 条）+ 第 7 棵活跃树（2 条），隐藏第 6 与第 8 棵（4 条）
    expect(displayedRows).toHaveLength(12);
    expect(displayedRows.some((r) => r.session.id === 'child-7')).toBe(true);
    expect(hiddenCount).toBe(4);
  });

  it('阶梯口径：默认 7 棵 → 17 棵（+10）→ 32 棵（+15）→ 全展', () => {
    // 35 棵根会话树
    const rows = makeTrees(35);

    // 累计台阶表：7 / 17 / 32（步进 +10、+15），再一步即全量
    expect([...TREE_STEP_LIMITS]).toEqual([7, 17, 32]);
    expect(TREE_STEP_LIMITS[1]! - TREE_STEP_LIMITS[0]!).toBe(10);
    expect(TREE_STEP_LIMITS[2]! - TREE_STEP_LIMITS[1]!).toBe(15);
    expect(DEFAULT_TREE_LIMIT).toBe(TREE_STEP_LIMITS[0]);
    expect(TREE_ALL_STEP).toBe(3);

    // 阶段 → 限流棵数（超出台阶表即 Infinity = 全展）
    expect(treeLimitForStep(0)).toBe(7);
    expect(treeLimitForStep(1)).toBe(17);
    expect(treeLimitForStep(2)).toBe(32);
    expect(treeLimitForStep(TREE_ALL_STEP)).toBe(Infinity);
    expect(treeLimitForStep(undefined)).toBe(Infinity);

    // 逐阶切片：每次都多露出一批，最后一阶不再截断
    const step0 = sliceSessionTreeRows(rows, treeLimitForStep(0), () => false);
    expect(step0.displayedRows).toHaveLength(7);
    expect(step0.hiddenCount).toBe(28);

    const step1 = sliceSessionTreeRows(rows, treeLimitForStep(1), () => false);
    expect(step1.displayedRows).toHaveLength(17);
    expect(step1.hiddenCount).toBe(18);

    const step2 = sliceSessionTreeRows(rows, treeLimitForStep(2), () => false);
    expect(step2.displayedRows).toHaveLength(32);
    expect(step2.hiddenCount).toBe(3);

    const stepAll = sliceSessionTreeRows(rows, treeLimitForStep(TREE_ALL_STEP), () => false);
    expect(stepAll.displayedRows).toHaveLength(35);
    expect(stepAll.hiddenCount).toBe(0);
  });
});
