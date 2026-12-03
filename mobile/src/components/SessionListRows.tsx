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
import { isSessionUnreadVisible } from '@shared/sessionActivity';
import type { SessionSummary } from '../rpc/protocol';
import { useSessionActivityMap } from '../hooks/useSessionActivity';
import { useRemoteStore } from '../store/remoteStore';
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

import {
  GROUP_VISIBLE_ALL_STEP,
  GROUP_VISIBLE_DEFAULT,
  GROUP_VISIBLE_STEPS,
  groupStepIncrement,
  groupVisibleLimitForStep,
} from '@shared/groupExpand';

/** 大组默认展示的会话树棵数（共享阶梯单一真源：默认 7 棵）。 */
export const DEFAULT_TREE_LIMIT = GROUP_VISIBLE_DEFAULT;
/** 阶梯累计棵数 7 → 17 → 32（步进 +10、+15），超出即全量。 */
export const TREE_STEP_LIMITS = GROUP_VISIBLE_STEPS;
/** 全展阶段（= 累计表长度）：该阶段不限流，尾部按钮翻为「收起至前 7 条」。 */
export const TREE_ALL_STEP = GROUP_VISIBLE_ALL_STEP;

/** 展开阶段 → 本次允许展示的树棵数；超出累计表即全量（`Infinity`）。 */
export const treeLimitForStep = groupVisibleLimitForStep;
/**
 * 大组展开时的会话树限流切片：
 * 默认展示前 limit 棵树；但「运行中的对话应该不受默认展示的对话数量限制」——
 * 任何包含处于运行态/在途态/待决策态会话的树，必须始终保留展示，绝不截断！
 */
export function sliceSessionTreeRows(
  rows: Array<ArrangedSessionRow & { childrenCollapsed: boolean }>,
  limit: number,
  isSessionActive: (s: SessionSummary) => boolean,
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

  if (trees.length <= limit) {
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

  const effectiveLimit = treeLimitForStep(step);
  const { displayedRows, hiddenCount, nextHiddenCount } = useMemo(() => {
    if (step === undefined || !isSessionActive) return { displayedRows: visibleRows, hiddenCount: 0, nextHiddenCount: 0 };
    const current = sliceSessionTreeRows(visibleRows, effectiveLimit, isSessionActive);
    // 下一档仍隐藏多少条 = 本次「增量」口径；0 表示这一跳就是「展开剩余全部」。
    const next =
      current.hiddenCount > 0
        ? sliceSessionTreeRows(visibleRows, treeLimitForStep((step ?? 0) + 1), isSessionActive)
        : { hiddenCount: 0 };
    return { ...current, nextHiddenCount: next.hiddenCount };
  }, [visibleRows, effectiveLimit, isSessionActive, step]);

  const activities = useSessionActivityMap();
  const locallyRead = useRemoteStore((s) => s.locallyRead);
  const hiddenHasUnread = useMemo(() => {
    if (hiddenCount <= 0) return false;
    const displayedRootIds = new Set<string>();
    for (const row of displayedRows) {
      if (row.depth === 0) displayedRootIds.add(row.session.id);
    }
    let currentTreeHidden = false;
    for (const row of arranged) {
      if (row.depth === 0) currentTreeHidden = !displayedRootIds.has(row.session.id);
      if (currentTreeHidden && isSessionUnreadVisible(row.session, activities.get(row.session.id), locallyRead[row.session.id])) {
        return true;
      }
    }
    return false;
  }, [hiddenCount, displayedRows, arranged, activities, locallyRead]);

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
            {hiddenHasUnread && (
              <span aria-hidden="true" className="mr-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
            )}
            <span>
              {nextHiddenCount === 0 || !groupStepIncrement(step ?? 0)
                ? (isZh ? `展开剩余 ${hiddenCount} 条` : `Show remaining ${hiddenCount}`)
                : isZh
                  ? `展开 ${groupStepIncrement(step ?? 0)} 条（剩余 ${hiddenCount} 条）`
                  : `Show ${groupStepIncrement(step ?? 0)} more (${hiddenCount} left)`}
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
            {hiddenHasUnread && (
              <span aria-hidden="true" className="mr-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
            )}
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
