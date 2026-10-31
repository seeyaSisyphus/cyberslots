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
import { computeFamilyTimestamps, SESSION_STATUS_RANK, type SessionFamilyNode } from '@shared/sessionFamily';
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
  // 两侧都对非数组载荷兜底（旧桌面 / 持久化残留 / 单测桩可能给出 {} 或 undefined），
  // 与 store 内 Array.isArray 防御同源，绝不让编排层因脏数据崩溃。
  const out: SessionSummary[] = Array.isArray(sessions) ? [...sessions] : [];
  const seen = new Set(out.map((s) => s.id));
  for (const s of Array.isArray(hidden) ? hidden : []) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    out.push(s);
  }
  return out;
}

/** 会话列表排序键（移动端首页）。updatedAt 为默认（与桌面侧栏一致）；标题/状态/未读为快速整理。 */
export type SessionSortKey = 'updatedAt' | 'updatedAtAsc' | 'title' | 'status' | 'unread';

export function statusRank(status: SessionSummary['status'], dispatching = false): number {
  // dispatching 是本地派发在途，直接进「进行中」梯队；starting 只是引擎启动，
  // 与对话是否进行中无关：不进入「进行中优先」的第一梯队（SESSION_STATUS_RANK SSOT）。
  if (dispatching) return 0;
  return SESSION_STATUS_RANK[status] ?? 3;
}

/** 空信号表（默认参数与无赛马场景共用的稳定引用，避免每次渲染新建）。 */
export const EMPTY_RACE_SIGNALS: ReadonlyMap<string, RaceSortSignal> = new Map();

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
  signals: ReadonlyMap<string, RaceSortSignal>,
): SessionFamilyNode[] {
  if (signals.size === 0) return [...universe];
  const nodes: SessionFamilyNode[] = [...universe];
  for (const [hostId, sig] of signals) {
    if (sig.activeAt > 0) nodes.push({ id: `__race__${hostId}`, parentId: hostId, updatedAt: sig.activeAt });
  }
  return nodes;
}

/**
 * 家族状态冒泡（仅「进行中优先」排序键使用；排序期内存推导、不落盘）。
 *
 * 树形拓扑（arrangeSessions）下家族块的渲染位置由根行决定，子分支自身的
 * 排序梯队对渲染位置无效 —— 「worktree 合并冲突子分支在跑、根会话 idle」时
 * 只看自身状态会把整族沉到空闲堆（2026-10-30 用户报障；树形化之前扁平列表
 * 里在跑的子分支自己就能排到最前，树形化后该行为丢失）。
 * 与 computeFamilyTimestamps 同构：沿 parentId 链把每个会话的有效状态梯队
 * （rankOf：自身状态 + 派发在途 + 后台任务 + 赛马信号）向祖先冒泡取子树最优，
 * 宇宙、防环与断链语义一致。只影响排序；卡片状态徽标 / 未读黄点等展示层仍恒用
 * 会话自身值（未读不冒泡）。
 */
function bubbleFamilyRanks(
  universe: readonly SessionSummary[],
  effRank: (s: SessionSummary) => number,
): Map<string, number> {
  const byId = new Map(universe.map((s) => [s.id, s] as const));
  const family = new Map<string, number>();
  for (const s of universe) family.set(s.id, effRank(s));
  for (const s of universe) {
    const rank = family.get(s.id);
    if (rank === undefined) continue;
    let cur = s.parentId;
    const seen = new Set<string>([s.id]);
    while (cur) {
      if (seen.has(cur)) break; // 防环
      seen.add(cur);
      const parent = byId.get(cur);
      if (!parent) break; // 宇宙断链：与家族时间戳冒泡同语义
      const curRank = family.get(cur);
      if (curRank !== undefined && rank < curRank) family.set(cur, rank);
      cur = parent.parentId;
    }
  }
  return family;
}

/**
 * 首页会话列表排序：家族聚合仅用于排序期时间推导（内存实时计算、不落盘），
 * 子孙活动把整块顶起，展示时间恒用会话自身 updatedAt。
 * 家族时间戳必须基于「全量宇宙」（mergeSessionUniverse 装配，含已归档等隐藏
 * 成员）推导 —— 只传展示集会在归档中间层处断链，子孙最新活动顶不起根行，
 * 整族排序按根自身时间掉落。「进行中优先」的状态梯队按家族子树最优有效状态
 * 冒泡（bubbleFamilyRanks：树形拓扑下家族块位置由根行决定，只看根自身会把
 * 「子分支在跑」的整族沉到空闲堆）；未读一律用会话自身值，不跨对话集协同。
 * 赛马宿主：角色会话不在手机端宇宙内，经 raceFamilyUniverse 合成家族节点补链；
 * 「进行中优先」下宿主自身空闲（idle/closed/starting）时由名下赛马信号接管梯队
 * （与卡片状态图标/桌面 RowIndicator 同口径，自身有明确状态时不越权）。
 *
 * `bgRunning`：回合已收尾但引擎侧后台任务仍存活/待接续的会话集（调用点按
 * `@shared/boardSessions.isBackgroundRunning` 投影）。它们与前台在跑同属
 * 「进行中」梯队 —— 主进程不盖 `completedAt`、不发完成通知，排序若只看自身
 * status 会把正在干活的会话沉到「已完成」堆里。
 */
export function sortSessions(
  list: SessionSummary[],
  key: SessionSortKey,
  dispatching: Record<string, boolean> = {},
  universe: SessionSummary[] = list,
  raceSignals: ReadonlyMap<string, RaceSortSignal> = EMPTY_RACE_SIGNALS,
  bgRunning?: ReadonlySet<string>,
): SessionSummary[] {
  const arr = [...list];
  const familyTimes = computeFamilyTimestamps(raceFamilyUniverse(universe, raceSignals));
  const recencyOf = (s: SessionSummary) => familyTimes.get(s.id) ?? s.updatedAt;
  const rankOf = (s: SessionSummary): number => {
    const own = statusRank(s.status, dispatching[s.id]);
    if (own < SESSION_STATUS_RANK.idle) return own;
    // 自身已是 running/awaiting/error 时以自身为准（上面已早退）；只有空闲梯队
    // 才由后台任务接管 —— 与赛马信号的越权规则同构。
    if (bgRunning?.has(s.id)) return SESSION_STATUS_RANK.running;
    const hint = raceSignals.get(s.id)?.hint;
    if (hint === 'running') return SESSION_STATUS_RANK.running;
    if (hint === 'awaiting') return SESSION_STATUS_RANK.awaiting;
    return own;
  };
  switch (key) {
    case 'updatedAtAsc':
      arr.sort((a, b) => a.updatedAt - b.updatedAt);
      break;
    case 'title':
      arr.sort((a, b) => a.title.localeCompare(b.title, 'zh') || b.updatedAt - a.updatedAt);
      break;
    case 'status': {
      // 状态梯队按「家族整体」取子树最优有效状态（bubbleFamilyRanks 契约注释）：
      // dispatching/running/赛马信号/后台任务仍按各会话自身优先（rankOf），
      // 再沿祖先链冒泡 —— 在跑/在等的子分支把根行（家族块）顶进对应梯队。
      // 次级键用家族时间。
      const familyRanks = bubbleFamilyRanks(universe, rankOf);
      const familyRankOf = (s: SessionSummary): number => familyRanks.get(s.id) ?? rankOf(s);
      arr.sort((a, b) => familyRankOf(a) - familyRankOf(b) || recencyOf(b) - recencyOf(a));
      break;
    }
    case 'unread':
      // 未读按各会话自身未读排，次级键用家族时间。
      arr.sort((a, b) => Number(!!b.unread) - Number(!!a.unread) || recencyOf(b) - recencyOf(a));
      break;
    default:
      arr.sort((a, b) => recencyOf(b) - recencyOf(a) || b.updatedAt - a.updatedAt);
  }
  return arr;
}

/**
 * 将移动端会话列表编排为具有树形层级（父子分支）的展开序列。
 */
export function arrangeSessions(
  sessions: SessionSummary[],
  allSessions: SessionSummary[],
): ArrangedSessionRow[] {
  const ids = new Set(sessions.map((s) => s.id));
  const byId = new Map(allSessions.map((s) => [s.id, s]));
  const byParent = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];

  /** 沿 parentId 链寻找当前展示集 ids 中的最近存活祖先；防御环检测 */
  const nearestAncestor = (s: SessionSummary): string | null => {
    let cur: string | undefined = s.parentId;
    const chain: string[] = [];
    const seen = new Set<string>([s.id]);
    while (cur) {
      if (seen.has(cur)) return null; // 环检测防御：命中环则降级为 root
      seen.add(cur);
      chain.push(cur);
      cur = byId.get(cur)?.parentId;
    }
    for (const id of chain) {
      if (ids.has(id)) return id;
    }
    return null;
  };

  for (const s of sessions) {
    const anchor = nearestAncestor(s);
    if (anchor) {
      const children = byParent.get(anchor) ?? [];
      children.push(s);
      byParent.set(anchor, children);
    } else {
      roots.push(s);
    }
  }

  const out: ArrangedSessionRow[] = [];
  const globalVisited = new Set<string>();
  const walk = (session: SessionSummary, depth: number, stack: Set<string>, isLastChild: boolean): void => {
    if (stack.has(session.id) || globalVisited.has(session.id)) return;
    stack.add(session.id);
    globalVisited.add(session.id);

    const children = byParent.get(session.id) ?? [];
    const directParent = session.parentId ? byId.get(session.parentId) : undefined;

    out.push({
      session,
      depth,
      isBranch: depth > 0,
      parentId: session.parentId,
      parentEngine: directParent?.engine,
      isLastChild,
      hasChildren: children.length > 0,
      childrenCount: children.length,
    });

    // 移动端深度硬封顶在 depth = 2
    children.forEach((child, index) => {
      walk(child, Math.min(depth + 1, 2), stack, index === children.length - 1);
    });

    stack.delete(session.id);
  };

  for (const r of roots) {
    walk(r, 0, new Set(), false);
  }

  // 兜底：若存在相互成环导致无根节点的孤岛，将未被遍历到的节点作为 root 补全，确保零漏单
  if (out.length < sessions.length) {
    for (const s of sessions) {
      if (!globalVisited.has(s.id)) {
        walk(s, 0, new Set(), false);
      }
    }
  }

  return out;
}

/**
 * 沿深度栈过滤被折叠的子分支，返回当前可见的行列表及各节点的折叠状态。
 */
export function filterCollapsedBranches(
  rows: ArrangedSessionRow[],
  collapsedBranchIds: ReadonlySet<string>,
): Array<ArrangedSessionRow & { childrenCollapsed: boolean }> {
  const stack: { depth: number; collapsed: boolean }[] = [];
  const result: Array<ArrangedSessionRow & { childrenCollapsed: boolean }> = [];

  rows.forEach((row) => {
    while (stack.length && stack[stack.length - 1]!.depth >= row.depth) {
      stack.pop();
    }
    const hidden = stack.some((e) => e.collapsed);
    const childrenCollapsed = collapsedBranchIds.has(row.session.id);

    if (!hidden) {
      result.push({
        ...row,
        childrenCollapsed,
      });
    }

    stack.push({ depth: row.depth, collapsed: childrenCollapsed });
  });

  return result;
}
export interface MobileRailProps {
  isLastChild: boolean;
  hasAncestorSibling: boolean;
}

/**
 * 沿可见行列表动态推导移动端导轨连续性元数据：
 * 1. hasAncestorSibling：当 depth >= 2 时，判定在跳出根会话家族（depth < 1）之前是否仍有一级分支可见；
 *    若存在，则在 left: 1px 处自顶至底无缝贯穿，杜绝一级干线被二级子树截断；
 * 2. isLastChild：在当前深度的所属父级范围中，判定后续是否仍有可见同级兄弟；若无则收口。
 */
export function computeMobileRailProps(
  visibleRows: Array<{ depth: number }>,
): MobileRailProps[] {
  const n = visibleRows.length;
  const result: MobileRailProps[] = [];

  for (let i = 0; i < n; i++) {
    const depth = visibleRows[i]!.depth;
    if (depth <= 0) {
      result.push({ isLastChild: false, hasAncestorSibling: false });
      continue;
    }

    // 1. 祖先穿透线：若 depth >= 2，检查在跳出根节点（depth < 1）之前，是否仍有 depth === 1 的同级兄弟
    let hasAncestorSibling = false;
    if (depth >= 2) {
      for (let j = i + 1; j < n; j++) {
        const d = visibleRows[j]!.depth;
        if (d < 1) break; // 已经跳出了当前根会话家族
        if (d === 1) {
          hasAncestorSibling = true;
          break;
        }
      }
    }

    // 2. 当前深度是否为最后一个可见同级子节点
    let isLastChild = true;
    for (let j = i + 1; j < n; j++) {
      const d = visibleRows[j]!.depth;
      if (d < depth) break; // 已经跳出了当前层级的父节点范围
      if (d === depth) {
        isLastChild = false;
        break;
      }
    }

    result.push({ isLastChild, hasAncestorSibling });
  }

  return result;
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
