/**
 * @vitest-environment jsdom
 *
 * 首页克制优化单测：
 * 1. sliceSessionTreeRows：大组限流切片算法；
 * 2. 核心契约：运行中的对话（running / dispatching / awaiting / 赛马活跃等）绝不受限流截断限制，始终全量展示；
 * 3. 展开其余对话与收起交互。
 */
import { describe, expect, it } from 'vitest';
import { sliceSessionTreeRows, DEFAULT_TREE_LIMIT, SECOND_TREE_LIMIT } from '../components/SessionListRows';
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

describe('sliceSessionTreeRows 大组限流切片算法', () => {
  it('树总数未达 limit 时全量返回，hiddenCount 为 0', () => {
    const rows = [
      makeRow('r1', 0),
      makeRow('r2', 0),
      makeRow('r3', 0),
    ];
    const { displayedRows, hiddenCount } = sliceSessionTreeRows(rows, DEFAULT_TREE_LIMIT, () => false, false);
    expect(displayedRows).toHaveLength(3);
    expect(hiddenCount).toBe(0);
  });

  it('超过 limit 且无活跃会话时，仅展示前 10 棵树，其余计入 hiddenCount', () => {
    // 构造 14 棵根会话树，每棵各带 1 个子分支（共 28 条）
    const rows: Array<ArrangedSessionRow & { childrenCollapsed: boolean }> = [];
    for (let i = 1; i <= 14; i++) {
      rows.push(makeRow(`root-${i}`, 0));
      rows.push(makeRow(`child-${i}`, 1));
    }

    const { displayedRows, hiddenCount } = sliceSessionTreeRows(rows, DEFAULT_TREE_LIMIT, () => false, false);
    // 默认展示前 10 棵树 = 20 条
    expect(displayedRows).toHaveLength(20);
    // 隐藏后 4 棵树 = 8 条
    expect(hiddenCount).toBe(8);
  });

  it('★ 契约验收：超过 limit 的树若包含运行中会话，绝不受截断限制，始终全量可见！', () => {
    // 7 棵树中，第 6 棵（超过 limit）包含 running 状态的会话
    const rows: Array<ArrangedSessionRow & { childrenCollapsed: boolean }> = [];
    for (let i = 1; i <= 7; i++) {
      const isRunning = i === 6;
      rows.push(makeRow(`root-${i}`, 0, isRunning ? 'running' : 'idle'));
      rows.push(makeRow(`child-${i}`, 1));
    }

    const isSessionActive = (s: SessionSummary) => s.status === 'running';

    const { displayedRows, hiddenCount } = sliceSessionTreeRows(rows, 5, isSessionActive, false);

    // 展示前 5 棵树（10条）+ 第 6 棵运行中的树（2条）= 12 条！
    expect(displayedRows).toHaveLength(12);
    expect(displayedRows.some((r) => r.session.id === 'root-6')).toBe(true);
    expect(displayedRows.some((r) => r.session.id === 'child-6')).toBe(true);

    // 仅隐藏第 7 棵空闲树 = 2 条
    expect(hiddenCount).toBe(2);
    expect(displayedRows.some((r) => r.session.id === 'root-7')).toBe(false);
  });

  it('超过 limit 但子分支处于运行态时，整棵树同样保留展示不受限流', () => {
    const rows: Array<ArrangedSessionRow & { childrenCollapsed: boolean }> = [];
    for (let i = 1; i <= 8; i++) {
      rows.push(makeRow(`root-${i}`, 0));
      // 第 7 棵树的子分支处于 awaiting 状态
      rows.push(makeRow(`child-${i}`, 1, i === 7 ? 'awaiting' : 'idle'));
    }

    const isSessionActive = (s: SessionSummary) => s.status === 'awaiting';

    const { displayedRows, hiddenCount } = sliceSessionTreeRows(rows, 5, isSessionActive, false);

    // 前 5 棵（10条）+ 第 7 棵活跃树（2条）= 12 条展示，隐藏第 6 与第 8 棵（4条）
    expect(displayedRows).toHaveLength(12);
    expect(displayedRows.some((r) => r.session.id === 'child-7')).toBe(true);
    expect(hiddenCount).toBe(4);
  });

  it('两步阶梯递增展开：默认10棵 -> 阶梯展开至25棵 -> 点两次后直接全量展开', () => {
    // 35 棵根会话树
    const rows: Array<ArrangedSessionRow & { childrenCollapsed: boolean }> = [];
    for (let i = 1; i <= 35; i++) {
      rows.push(makeRow(`root-${i}`, 0));
    }

    // 1. 默认展示前 10 棵（与桌面一致），隐藏 25 棵
    const step0 = sliceSessionTreeRows(rows, DEFAULT_TREE_LIMIT, () => false, false);
    expect(step0.displayedRows).toHaveLength(10);
    expect(step0.hiddenCount).toBe(25);

    // 2. 点第 1 次（step 1）：跃迁至 25 棵树（递增多展开 15 棵），剩余 10 棵
    const step1 = sliceSessionTreeRows(rows, SECOND_TREE_LIMIT, () => false, false);
    expect(step1.displayedRows).toHaveLength(25);
    expect(step1.hiddenCount).toBe(10);

    // 3. 点第 2 次（step 2）：直接全量展开剩下的全部！
    const step2 = sliceSessionTreeRows(rows, Infinity, () => false, true);
    expect(step2.displayedRows).toHaveLength(35);
    expect(step2.hiddenCount).toBe(0);
  });

  it('expandedAll=true 时全量返回全部树，hiddenCount 为 0', () => {
    const rows: Array<ArrangedSessionRow & { childrenCollapsed: boolean }> = [];
    for (let i = 1; i <= 8; i++) {
      rows.push(makeRow(`root-${i}`, 0));
    }
    const { displayedRows, hiddenCount } = sliceSessionTreeRows(rows, 5, () => false, true);
    expect(displayedRows).toHaveLength(8);
    expect(hiddenCount).toBe(0);
  });
});
