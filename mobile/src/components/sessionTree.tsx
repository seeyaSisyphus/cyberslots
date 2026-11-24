/**
 * sessionTree — 移动端会话列表树形编排算法与血统导轨组件。
 *
 * 核心设计契约：
 * 1. 沿 parentId 链寻找当前展示集中仍存活的最近祖先；
 *    若父级被归档/筛选隐藏，自动挂靠最近存活祖先；整链不可见才兜底 root（深度 0）。
 *    allSessions 必须是「全量宇宙」（含归档等隐藏成员，经 mergeSessionUniverse 装配）：
 *    只传展示集会让上溯在归档父级处断链，子会话被错误提升为一级 root（层级塌陷）。
 * 2. 深度硬封顶：移动端视口有限，最大深度限制为 depth <= 2（0: 根会话，1: 一级分支，2: 二级分支），
 *    防止多重切引擎/连续 fork 导致的卡片过度缩进与右侧文本挤压。
 * 3. 树遍历严格保留同层级兄弟间的原有排序顺序（按传入 sessions 的排序权重）。
 * 4. 解析 directParent 的 engine 供子会话渲染「接续自 X ⇄ Y」血统接续徽标。
 * 5. BranchRail 采用极细半透明拐角导轨（1.5px），严禁使用带实线边框小方盒。
 */

import React, { useLayoutEffect, useRef, useState } from 'react';
import type { EngineId, SessionSummary } from '../rpc/protocol';
import {
  arrangeSessionTree,
  computeMobileRailProps as computeSharedMobileRailProps,
  filterCollapsedTree,
  mergeSessionUniverse as mergeSharedSessionUniverse,
  RAIL_LINE_COLOR,
  type MobileRailProps,
} from '@shared/sessionTree';
import {
  bubbleFamilyRanks,
  computeFamilyTimestamps,
  effectiveSessionRank,
  SESSION_STATUS_RANK,
  statusRank,
  withDerivedFamilyNodes,
  type DerivedFamilySignal,
  type SessionFamilyNode,
} from '@shared/sessionFamily';
import type { SessionActivitySnapshot } from '@shared/sessionActivity';
import type { RaceSortSignal } from './RaceStatusPill';

export interface ArrangedSessionRow {
  session: SessionSummary;
  depth: number;
  isBranch: boolean;
  parentId?: string;
  parentEngine?: EngineId;
  isLastChild: boolean;
  hasChildren: boolean;
  childrenCount: number;
}

/**
 * 装配树形编排所需的「全量宇宙」（arrangeSessions 的 allSessions 实参）。
 *
 * 展示集只负责呈现；沿 parentId 上溯找「最近存活祖先」必须能穿过已归档等不可见
 * 成员 —— 否则中间层归档后，其子会话会被错误提升为一级 root（层级塌陷，与桌面
 * Sidebar 的 allSessions 家族宇宙契约同义）。同 id 以展示集为准，隐藏集仅补齐
 * 缺失的血统节点；数据零改写，父级还原后自动缩回原位。
 */
export function mergeSessionUniverse(
  sessions: readonly SessionSummary[] | null | undefined,
  hidden: readonly SessionSummary[] | null | undefined = [],
): SessionSummary[] {
  return mergeSharedSessionUniverse(sessions, hidden);
}

/** 会话列表排序键（移动端首页，与桌面侧栏 FilterMenu 三选完全对齐）。默认 'status'（进行中优先）。 */
export type SessionSortKey = 'status' | 'updated' | 'created';

export { statusRank };

/** 宿主排序信号表：新调用点可传 `activeAt` 数字表（共享 hook 产物），旧调用点传
 *  `RaceSortSignal` 对象表；两种输入语义等价（number 即 activeAt）。 */
export type MobileRaceSignalMap = ReadonlyMap<string, RaceSortSignal | number>;

export interface SessionSortData {
  familyTimes: ReadonlyMap<string, number>;
  familyRanks: ReadonlyMap<string, number>;
  rankOf: (s: SessionSummary) => number;
}

/** 空信号表（默认参数与无赛马场景共用的稳定引用，避免每次渲染新建）。 */
export const EMPTY_RACE_SIGNALS: MobileRaceSignalMap = new Map();

/**
 * 赛马宿主家族节点合成：把「赛马活动」作为宿主会话的内存家族后代参与冒泡。
 *
 * 手机端 session.list 按 `isRemoteVisible` 滤掉赛马角色会话，家族时间戳冒泡因此
 * 缺了「角色会话 -> 宿主」这条血统边（桌面靠 linkRaceRoleFamilies 挂接的真实
 * parentId 冒泡）—— 赛马在跑的宿主会按自身旧时间沉底，而角色回合恰恰不刷宿主
 * updatedAt（实测：宿主 09:48、builder 跑到 11:25，宿主却沉在第 7 位）。
 * 这里用投影字段 activeAt 合成等价节点补链：纯排序期内存数据、绝不落盘，
 * 展示时间恒为会话自身 updatedAt（契约 250）。
 */
export function raceFamilyUniverse(
  universe: readonly SessionFamilyNode[],
  signals: MobileRaceSignalMap,
): SessionFamilyNode[] {
  if (signals.size === 0) return [...universe];
  const nodes: SessionFamilyNode[] = [...universe];
  for (const [hostId, sig] of signals) {
    const activeAt = typeof sig === 'number' ? sig : sig.activeAt;
    if (activeAt > 0) nodes.push({ id: `__race__${hostId}`, parentId: hostId, updatedAt: activeAt });
  }
  return nodes;
}

// 家族状态冒泡实现已上提至 @shared/sessionFamily（bubbleFamilyRanks / effectiveSessionRank），
// 桌面侧栏与移动端「进行中优先」排序共用同一份逻辑，只保留调用处传入各自信号表（dispatching/bgRunning/raceSignals）。

/**
 * 预计算首页排序所需的家族时间与状态梯队快照（供列表排序与项目分组排序复用）。
 * - 家族时间：融合普通父子树 + 赛马宿主/选手虚拟边 + XAgent 派发时间。
 * - 状态梯队：归档节点自身视为 idle（不让归档子树上的残留错误/待审顶起在途家族），
 *   但仍保留在 universe 中使未归档活跃后代可穿透冒泡（与桌面侧栏 sidebarModel 口径一致）。
 */
export function computeSessionSortData(
  universe: SessionSummary[],
  dispatching: Record<string, boolean> = {},
  raceSignals: MobileRaceSignalMap = EMPTY_RACE_SIGNALS,
  bgRunning?: ReadonlySet<string>,
  derivedSignals?: Readonly<Record<string, DerivedFamilySignal>>,
  activities?: ReadonlyMap<string, SessionActivitySnapshot>,
): SessionSortData {
  const familyTimes = computeFamilyTimestamps(
    withDerivedFamilyNodes(raceFamilyUniverse(universe, raceSignals), derivedSignals, '__xagent__'),
  );
  const rankOf = (s: SessionSummary): number => {
    if (s.archivedAt != null) return SESSION_STATUS_RANK.idle;
    const fromTable = activities?.get(s.id)?.rank;
    if (fromTable !== undefined) return fromTable;
    const raceSignal = raceSignals.get(s.id);
    return effectiveSessionRank(s.status, {
      dispatching: dispatching[s.id],
      bgRunning: bgRunning?.has(s.id),
      raceHint: typeof raceSignal === 'object' ? raceSignal?.hint ?? undefined : undefined,
    });
  };
  const familyRanks = bubbleFamilyRanks(universe, rankOf);
  return { familyTimes, familyRanks, rankOf };
}

/** 使用预计算的 SessionSortData 执行会话列表排序（status / updated / created）。 */
export function sortSessionsWithData(
  list: SessionSummary[],
  key: SessionSortKey,
  data: SessionSortData,
): SessionSummary[] {
  const arr = [...list];
  const recencyOf = (s: SessionSummary): number => data.familyTimes.get(s.id) ?? s.updatedAt;
  const familyRankOf = (s: SessionSummary): number => data.familyRanks.get(s.id) ?? data.rankOf(s);
  switch (key) {
    case 'status':
      arr.sort(
        (a, b) => familyRankOf(a) - familyRankOf(b) || recencyOf(b) - recencyOf(a),
      );
      break;
    case 'created':
      // 「创建时间」按会话自身创建时间降序（不做家族冒泡，与桌面侧栏 sidebarModel 一致）。
      arr.sort((a, b) => (b.createdAt ?? b.updatedAt) - (a.createdAt ?? a.updatedAt));
      break;
    case 'updated':
    default:
      arr.sort((a, b) => recencyOf(b) - recencyOf(a) || b.updatedAt - a.updatedAt);
      break;
  }
  return arr;
}

/**
 * 首页会话列表排序：规则与桌面侧栏完全对齐。
 * - status（进行中优先，默认）：家族有效状态梯队升序 → 家族时间降序 → 自身更新时间降序；
 * - updated（更新时间）：家族时间降序 → 自身更新时间降序；
 * - created（创建时间）：自身创建时间降序 → 自身更新时间降序。
 */
export function sortSessions(
  list: SessionSummary[],
  key: SessionSortKey,
  dispatching: Record<string, boolean> = {},
  universe: SessionSummary[] = list,
  raceSignals: MobileRaceSignalMap = EMPTY_RACE_SIGNALS,
  bgRunning?: ReadonlySet<string>,
  derivedSignals?: Readonly<Record<string, DerivedFamilySignal>>,
  activities?: ReadonlyMap<string, SessionActivitySnapshot>,
): SessionSummary[] {
  const data = computeSessionSortData(universe, dispatching, raceSignals, bgRunning, derivedSignals, activities);
  return sortSessionsWithData(list, key, data);
}

/**
 * 将移动端会话列表编排为具有树形层级（父子分支）的展开序列（委托 @shared/sessionTree，maxDepth=2）。
 */
export function arrangeSessions(
  sessions: SessionSummary[],
  allSessions: SessionSummary[],
): ArrangedSessionRow[] {
  return arrangeSessionTree(sessions, allSessions, { maxDepth: 2 }).map((node) => ({
    session: node.item,
    depth: node.depth,
    isBranch: node.isBranch,
    parentId: node.item.parentId,
    parentEngine: node.parentEngine,
    isLastChild: node.isLastChild,
    hasChildren: node.hasChildren,
    childrenCount: node.childrenCount,
  }));
}

/**
 * 沿深度栈过滤被折叠的子分支，返回当前可见的行列表及各节点的折叠状态。
 */
export function filterCollapsedBranches(
  rows: ArrangedSessionRow[],
  collapsedBranchIds: ReadonlySet<string>,
): Array<ArrangedSessionRow & { childrenCollapsed: boolean }> {
  return filterCollapsedTree(
    rows.map((r) => ({ ...r, item: r.session })),
    collapsedBranchIds,
  ).map((r) => ({
    session: r.session,
    depth: r.depth,
    isBranch: r.isBranch,
    parentId: r.parentId,
    parentEngine: r.parentEngine,
    isLastChild: r.isLastChild,
    hasChildren: r.hasChildren,
    childrenCount: r.childrenCount,
    childrenCollapsed: r.childrenCollapsed,
  }));
}

export type { MobileRailProps };

/**
 * 沿可见行列表动态推导移动端导轨连续性元数据（委托 @shared/sessionTree）。
 */
export function computeMobileRailProps(
  visibleRows: Array<{ depth: number }>,
): MobileRailProps[] {
  return computeSharedMobileRailProps(visibleRows);
}

/**
 * BranchRail — 分支引线导轨。
 *
 * 视觉实现：
 * - 纯 CSS 矢量圆角引线，免去 SVG 百分比拉伸与视图裁切问题；
 * - 1.5px 线宽，柔和低透明墨色（var(--ink) 11% 透明度）；
 * - 曲线中心精准正对子卡片 32px 头像垂直中线（y = 28px 从卡顶开始算，y = 36px 从 -top-2 开始算）；
 * - 非末尾子分支引线向下贯通，无缝与后续兄弟节点的顶部引线衔接；
 * - 祖先层级穿透：当 depth >= 2 且一级兄弟分支在后续仍存活时，在 left: 1px 处自顶至底贯穿，杜绝断线。
 */
export function BranchRail({
  depth,
  isLastChild,
  hasAncestorSibling = false,
}: {
  depth: number;
  isLastChild: boolean;
  hasAncestorSibling?: boolean;
}): JSX.Element {
  const isDepth2 = depth >= 2;
  // depth=1 导轨干线钉在 left: 1px 对齐主对话边框；depth=2 钉在 left: 18px 对齐一级分支边框（最左侧不绘制孤立多余的虚假轴线）
  const trunkLeft = isDepth2 ? 18 : 1;
  const width = isDepth2 ? 34 : 18;
  // 遵循极简轻量通透规范：导轨采用 11% 极淡低不透明度微弱墨色，视线扫过时自然退居背景
  const lineColor = 'color-mix(in srgb, var(--ink) 11%, transparent)';

  return (
    <div
      className="pointer-events-none absolute left-0 -top-2 bottom-0 select-none overflow-visible"
      style={{ width }}
      aria-hidden="true"
    >
      {/* 祖先层级穿透线：当 depth >= 2 且一级分支在后续仍有未结束的兄弟时，
          在 left: 1px 处自顶至底无缝贯穿，防止一级干线被二级子树截断断裂 */}
      {isDepth2 && hasAncestorSibling && (
        <span
          className="absolute top-0 bottom-0 w-[1.5px]"
          style={{
            left: 1,
            background: lineColor,
          }}
        />
      )}

      {/* 顶部进线：自上方直接父/兄节点底部（-top-2 = -8px）无缝垂下至拐角顶部 */}
      <span
        className="absolute top-0 w-[1.5px]"
        style={{
          left: trunkLeft,
          height: 21,
          background: lineColor,
        }}
      />

      {/* 平滑拐角：采用符合本项目统一规范的 16px 圆角弧度 (rounded-bl-[16px])，优雅接入子卡片头像中心线 */}
      <span
        className="absolute rounded-bl-[16px]"
        style={{
          left: trunkLeft,
          top: 20,
          width: isDepth2 ? 16 : 17,
          height: 16,
          borderLeft: `1.5px solid ${lineColor}`,
          borderBottom: `1.5px solid ${lineColor}`,
        }}
      />

      {/* 下延导轨：若非末尾兄弟，主干轴自拐角处向下贯通至本卡片底部（bottom: 0），与下一同级兄弟无缝接力 */}
      {!isLastChild && (
        <span
          className="absolute bottom-0 w-[1.5px]"
          style={{
            left: trunkLeft,
            top: 36,
            background: lineColor,
          }}
        />
      )}
    </div>
  );
}

/**
 * BranchRailWrapper — 带有平滑淡出离场能力的分支引线导轨包装组件。
 * 当深度从 > 0 降为 0（如父会话被归档或展开结构提升）时，引线保留 200ms
 * 渐隐淡出，杜绝生硬闪断，与外层 padding 舒展平滑同步。
 */
export function BranchRailWrapper({
  depth,
  isLastChild,
  hasAncestorSibling = false,
}: {
  depth: number;
  isLastChild: boolean;
  hasAncestorSibling?: boolean;
}): JSX.Element | null {
  const [leavingDepth, setLeavingDepth] = useState<number | null>(null);
  const prevDepthRef = useRef(depth);

  useLayoutEffect(() => {
    if (prevDepthRef.current > 0 && depth === 0) {
      // 从分支退回根节点：启动淡出离场
      setLeavingDepth(prevDepthRef.current);
      const timer = window.setTimeout(() => {
        setLeavingDepth(null);
      }, 200);
      return () => clearTimeout(timer);
    } else if (depth > 0) {
      setLeavingDepth(null);
    }
    prevDepthRef.current = depth;
  }, [depth]);

  const activeDepth = depth > 0 ? depth : leavingDepth;
  if (!activeDepth) return null;

  const isLeaving = depth === 0 && leavingDepth !== null;

  return (
    <div
      className={`transition-opacity duration-200 ease-out ${
        isLeaving ? 'opacity-0 pointer-events-none' : 'opacity-100'
      }`}
      style={{ willChange: isLeaving ? 'opacity' : undefined }}
    >
      <BranchRail depth={activeDepth} isLastChild={isLastChild} hasAncestorSibling={hasAncestorSibling} />
    </div>
  );
}

/**
 * CompactBranchRail — 移动端紧凑行列表（选择器 / 绑定列表）共用同轴圆角导轨。
 * 默认几何（baseX=24, step=20, leadWidth=12）对齐 Checkbox 中心；无复选框的紧凑列表可传入自定义 baseX。
 */
export function CompactBranchRail({
  depth,
  isLastChild,
  hasAncestorSibling = false,
  baseX = 24,
  step = 20,
  leadWidth = 12,
}: {
  depth: number;
  isLastChild: boolean;
  hasAncestorSibling?: boolean;
  baseX?: number;
  step?: number;
  leadWidth?: number;
}): JSX.Element {
  const isDepth2 = depth >= 2;
  const trunkLeft = isDepth2 ? baseX + step : baseX;
  return (
    <div
      className="pointer-events-none absolute -top-0.5 bottom-0 left-0 overflow-visible"
      aria-hidden="true"
    >
      {isDepth2 && hasAncestorSibling && (
        <span
          className="absolute bottom-0 top-0 w-[1.5px]"
          style={{ left: baseX, background: RAIL_LINE_COLOR }}
        />
      )}
      <span
        className="absolute top-0 w-[1.5px]"
        style={{ left: trunkLeft, height: 'calc(50% - 7px)', background: RAIL_LINE_COLOR }}
      />
      <span
        className="absolute rounded-bl-[8px]"
        style={{
          left: trunkLeft,
          top: 'calc(50% - 8px)',
          width: leadWidth,
          height: 8,
          borderLeft: `1.5px solid ${RAIL_LINE_COLOR}`,
          borderBottom: `1.5px solid ${RAIL_LINE_COLOR}`,
        }}
      />
      {!isLastChild && (
        <span
          className="absolute bottom-0 w-[1.5px]"
          style={{ left: trunkLeft, top: '50%', background: RAIL_LINE_COLOR }}
        />
      )}
    </div>
  );
}

/** 紧凑列表父行向下引出的出线（接力首条子分支导轨，与 CompactBranchRail 同轴对齐）。 */
export function CompactParentDownLine({
  left,
  top = 'calc(50% + 9px)',
}: {
  left: number;
  top?: string | number;
}): JSX.Element {
  return (
    <span
      className="pointer-events-none absolute bottom-0 w-[1.5px]"
      style={{ left, top, background: RAIL_LINE_COLOR }}
      aria-hidden="true"
    />
  );
}
