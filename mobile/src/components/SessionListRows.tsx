/**
 * SessionListRows — 移动端会话列表树形渲染组件（从 HomePage.tsx 抽取的叶子模块，契约 448 / 452）。
 *
 * 核心职责：
 *  1. 编排父子树形层级（arrangeSessions）、沿深度栈支持分支折叠/展开（filterCollapsedBranches）；
 *  2. 透传分支导轨（computeMobileRailProps + BranchRailWrapper）；
 *  3. 大组展开限流（sliceSessionTreeRows）：默认限制展示前 limit 棵树，
 *     但「运行中的对话应该不受默认展示的对话数量限制」—— 任何含运行中会话的树始终完整可见；
 *  4. 截断尾部轻量展开/收起按钮。
 */

import { useMemo } from 'react';
import type { SessionSummary } from '../rpc/protocol';
import {
  arrangeSessions,
  computeMobileRailProps,
  filterCollapsedBranches,
  BranchRailWrapper,
  type ArrangedSessionRow,
} from './sessionTree';
import { SessionCard } from './SessionCard';
import { Ic } from './TurnParts';
import { useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';

export const DEFAULT_TREE_LIMIT = 10;
export const SECOND_TREE_LIMIT = 25;
/**
 * 大组展开时的会话树限流切片：
 * 默认展示前 limit 棵树；但「运行中的对话应该不受默认展示的对话数量限制」——
 * 任何包含处于运行态/在途态/待决策态会话的树，必须始终保留展示，绝不截断！
 */
export function sliceSessionTreeRows(
  rows: Array<ArrangedSessionRow & { childrenCollapsed: boolean }>,
  limit: number,
  isSessionActive: (s: SessionSummary) => boolean,
  expandedAll = false,
): {
  displayedRows: Array<ArrangedSessionRow & { childrenCollapsed: boolean }>;
  hiddenCount: number;
} {
  if (rows.length === 0) return { displayedRows: [], hiddenCount: 0 };

  const trees: Array<Array<ArrangedSessionRow & { childrenCollapsed: boolean }>> = [];
  let currentTree: Array<ArrangedSessionRow & { childrenCollapsed: boolean }> = [];
  for (const row of rows) {
    if (row.depth === 0) {
      if (currentTree.length > 0) trees.push(currentTree);
      currentTree = [row];
    } else {
      currentTree.push(row);
    }
  }
  if (currentTree.length > 0) trees.push(currentTree);

  if (trees.length <= limit || expandedAll) {
    return { displayedRows: rows, hiddenCount: 0 };
  }

  const kept: Array<ArrangedSessionRow & { childrenCollapsed: boolean }> = [];
  let hidden = 0;

  trees.forEach((tree, idx) => {
    // 运行中的对话应该不受默认展示的对话数量限制：树内包含任何运行中会话则永不截断
    const hasActive = tree.some((r) => isSessionActive(r.session));
    if (idx < limit || hasActive) {
      kept.push(...tree);
    } else {
      hidden += tree.length;
    }
  });

  return { displayedRows: kept, hiddenCount: hidden };
}

export interface SessionListRowsProps {
  sessions: SessionSummary[];
  allSessions: SessionSummary[];
  collapsedBranches: ReadonlySet<string>;
  onToggleBranch: (id: string) => void;
  hideFolder?: boolean;
  step?: number;
  onExpandStep?: () => void;
  onCollapseReset?: () => void;
  isSessionActive?: (s: SessionSummary) => boolean;
}

export function SessionListRows({
  sessions,
  allSessions,
  collapsedBranches,
  onToggleBranch,
  hideFolder = false,
  step,
  onExpandStep,
  onCollapseReset,
  isSessionActive,
}: SessionListRowsProps): JSX.Element {
  const isZh = useI18nStore((s) => s.locale === 'zh');
  const arranged = useMemo(() => arrangeSessions(sessions, allSessions), [sessions, allSessions]);
  const visibleRows = useMemo(
    () => filterCollapsedBranches(arranged, collapsedBranches),
    [arranged, collapsedBranches],
  );

  const effectiveLimit = step === undefined ? Infinity : step === 0 ? DEFAULT_TREE_LIMIT : step === 1 ? SECOND_TREE_LIMIT : Infinity;
  const { displayedRows, hiddenCount } = useMemo(() => {
    if (step === undefined || !isSessionActive) return { displayedRows: visibleRows, hiddenCount: 0 };
    return sliceSessionTreeRows(visibleRows, effectiveLimit, isSessionActive, step >= 2);
  }, [visibleRows, effectiveLimit, isSessionActive, step]);

  const railProps = useMemo(() => computeMobileRailProps(displayedRows), [displayedRows]);

  return (
    <>
      {displayedRows.map((r, i) => {
        const isLast = railProps[i]?.isLastChild ?? r.isLastChild;
        const hasAncestor = railProps[i]?.hasAncestorSibling ?? false;
        return (
          <div
            key={r.session.id}
            className={`relative ${
              r.depth > 0 || r.isBranch ? 'transition-[padding-left] duration-240 ease-[cubic-bezier(0.32,0.72,0,1)]' : ''
            } ${r.depth === 1 ? 'pl-[18px]' : r.depth >= 2 ? 'pl-[34px]' : 'pl-0'}`}
          >
            <BranchRailWrapper depth={r.depth} isLastChild={isLast} hasAncestorSibling={hasAncestor} />
            <SessionCard
              session={r.session}
              depth={r.depth}
              isBranch={r.isBranch}
              isLastChild={isLast}
              parentEngine={r.parentEngine}
              hasChildren={r.hasChildren}
              childrenCount={r.childrenCount}
              childrenCollapsed={r.childrenCollapsed}
              hideFolder={hideFolder}
              onToggleChildren={() => onToggleBranch(r.session.id)}
              onOpen={() => (location.hash = `#session/${r.session.id}`)}
            />
          </div>
        );
      })}
      {/* 超出阈值的大组阶梯式展开/收起按钮 */}
      {hiddenCount > 0 && onExpandStep && (
        <div className="pt-0.5 pb-1 flex justify-center">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              haptics.impact('light');
              onExpandStep();
            }}
            className="flex items-center gap-1 rounded-full px-3 py-1 text-[11px] font-medium text-ink-faint hover:text-ink active:scale-95 transition"
            style={{ background: 'color-mix(in srgb, var(--bg-panel) 60%, transparent)' }}
          >
            <span>
              {step === 0 && hiddenCount > (SECOND_TREE_LIMIT - DEFAULT_TREE_LIMIT)
                ? (isZh ? `展开更多对话（剩余 ${hiddenCount} 条）` : `Show more (${hiddenCount} left)`)
                : step === 1
                  ? (isZh ? `展开全部剩余 ${hiddenCount} 条对话` : `Show all remaining ${hiddenCount}`)
                  : (isZh ? `展开其余 ${hiddenCount} 条对话` : `Show remaining ${hiddenCount}`)}
            </span>
            <Ic name="chevD" size={11} className="opacity-75" />
          </button>
        </div>
      )}
      {hiddenCount === 0 && step !== undefined && step > 0 && visibleRows.length > DEFAULT_TREE_LIMIT && onCollapseReset && (
        <div className="pt-0.5 pb-1 flex justify-center">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              haptics.impact('light');
              onCollapseReset();
            }}
            className="flex items-center gap-1 rounded-full px-3 py-1 text-[11px] font-medium text-ink-faint hover:text-ink active:scale-95 transition"
            style={{ background: 'color-mix(in srgb, var(--bg-panel) 60%, transparent)' }}
          >
            <span>{isZh ? `收起至前 ${DEFAULT_TREE_LIMIT} 条` : `Show less`}</span>
            <span className="inline-flex rotate-180">
              <Ic name="chevD" size={11} className="opacity-75" />
            </span>
          </button>
        </div>
      )}
    </>
  );
}
