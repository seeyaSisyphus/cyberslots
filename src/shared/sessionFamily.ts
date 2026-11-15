/**
 * sessionFamily — 会话家族关系与排序时间戳推导纯函数（SSOT）。
 *
 * 核心契约：
 * 1. 会话卡片展示的 updatedAt 必须严格为该会话自身最后一次真实产生对话活动的时间；
 *    活动（回合开跑/收尾/元数据变更）只刷会话本体，严禁物理改写祖先链的 updatedAt
 *    （旧实现沿 parentId 链整链覆写，导致早已停下的父卡显示「刚刚」且顶到「已完成」列首）。
 * 2. 排序时按家族时间戳（自身或任意子孙的最大 updatedAt）冒泡定序：
 *    列表 / 侧栏 / 总控台 / 托盘 / 检索「最近」/ 项目组「最近使用」一律用它。
 * 3. **家族宇宙 = 全量会话**：计算必须覆盖不进展示集的成员（sidechat 临时分支、
 *    赛马角色会话、已归档会话、被筛选器/折叠隐藏者），否则不可见子孙的活动顶不起父行；
 *    展示子集只负责呈现与筛选。缺省参数/单测场景可回落展示集自身。
 * 4. 严格防环（环形引用跳出）。
 * 消费方：桌面主进程/渲染层经 `@shared/*` 别名直接引用；移动端 PWA 经
 * `mobile/vite.config.ts` 的 `@shared` 别名 + tsconfig paths 复用同一份实现
 * （构建期打包进产物，运行时无跨端依赖）—— 严禁再复制副本。 */

import type { SessionStatus } from './types';

export interface SessionFamilyNode {
  id: string;
  parentId?: string;
  updatedAt: number;
}

export interface DerivedFamilySignal {
  activeAt?: number;
}

/**
 * 为不可见/已销毁派生任务（如 XAgent 子代理、赛马等）合成排序期虚拟家族后代节点：
 * 仅参与 `computeFamilyTimestamps` 排序冒泡，不进展示集、不落盘、不改写宿主 `updatedAt`（契约 24）。
 */
export function withDerivedFamilyNodes(
  universe: readonly SessionFamilyNode[],
  signals?: Readonly<Record<string, DerivedFamilySignal>> | ReadonlyMap<string, DerivedFamilySignal>,
  prefix = '__derived__',
): SessionFamilyNode[] {
  if (!signals) return [...universe];
  const entries: Iterable<[string, DerivedFamilySignal]> =
    signals instanceof Map ? signals.entries() : Object.entries(signals);
  let nodes: SessionFamilyNode[] | undefined;
  for (const [hostId, sig] of entries) {
    const ts = sig?.activeAt ?? 0;
    if (ts <= 0) continue;
    if (!nodes) nodes = [...universe];
    nodes.push({ id: `${prefix}${hostId}`, parentId: hostId, updatedAt: ts });
  }
  return nodes ?? [...universe];
}

/** 会话状态排序权重 SSOT（「进行中优先」等状态排序按会话自身状态取值）：running
 *  最优先，awaiting（待审批/提问）次之，error 再次；starting 仅引擎生命周期、
 *  不算对话进行中，与 idle/closed 同级。 */
export const SESSION_STATUS_RANK: Record<SessionStatus, number> = {
  running: 0,
  awaiting: 1,
  error: 2,
  starting: 3,
  idle: 3,
  closed: 3,
};

/** 仅按会话自身 status（叠加本地发送/投递在途）映射排序梯队。 */
export function statusRank(status: SessionStatus, dispatching = false): number {
  // dispatching 是本地派发在途，直接进「进行中」梯队；starting 只是引擎启动，
  // 与对话是否进行中无关：不进入「进行中优先」的第一梯队（SESSION_STATUS_RANK SSOT）。
  if (dispatching) return SESSION_STATUS_RANK.running;
  return SESSION_STATUS_RANK[status] ?? SESSION_STATUS_RANK.idle;
}

export interface EffectiveStatusRankSignals {
  dispatching?: boolean;
  bgRunning?: boolean;
  raceHint?: 'running' | 'awaiting';
}

/**
 * 计算单个会话在「进行中优先」排序下的有效状态梯队：
 *   1. 本地发送/投递在途（dispatching）或自身 running → 0（running）；
 *   2. 自身明确非空闲（awaiting=1 / error=2）时直接以此为准，不被后台或赛马信号越权改写；
 *   3. 自身处空闲梯队（starting/idle/closed）时，依次由后台任务（bgRunning → running）
 *      或名下赛马信号（running=0 / awaiting=1）接管。
 */
export function effectiveSessionRank(
  status: SessionStatus,
  signals: EffectiveStatusRankSignals = {},
): number {
  const own = statusRank(status, signals.dispatching);
  if (own < SESSION_STATUS_RANK.idle) return own;
  if (signals.bgRunning) return SESSION_STATUS_RANK.running;
  if (signals.raceHint === 'running') return SESSION_STATUS_RANK.running;
  if (signals.raceHint === 'awaiting') return SESSION_STATUS_RANK.awaiting;
  return own;
}

/**
 * 计算每个会话及其子树中的最高优先级状态（rank 数值越小越靠前）。
 * 用于「进行中优先」排序：子树中任一分支仍在 running/awaiting/error，整块家族树
 * 同步浮至对应梯队，而不破坏组内树形根先行的拓扑顺序；父级自身状态字段不持久化改写。
 *
 * 与 computeFamilyTimestamps 同口径：只在「全量家族宇宙」上运行（缺失父节点停在断链处，
 * 防环保护），且严格单向向上冒泡（空闲子分支不被运行中的祖先拉进进行中梯队）。
 */
export function bubbleFamilyRanks<T extends { id: string; parentId?: string }>(
  universe: readonly T[],
  effRank: (s: T) => number,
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
 * 计算每个会话及其所有子孙的最大 updatedAt。
 * 父级会话继承其子孙的最大时间戳用于排序，但不物理改写父级本身的 updatedAt。
 */
export function computeFamilyTimestamps<T extends SessionFamilyNode>(sessions: T[]): Map<string, number> {
  const byId = new Map<string, T>();
  const familyMax = new Map<string, number>();

  for (const s of sessions) {
    byId.set(s.id, s);
    familyMax.set(s.id, s.updatedAt);
  }

  for (const s of sessions) {
    let cur = s.parentId;
    const seen = new Set<string>();
    while (cur) {
      if (seen.has(cur)) break; // 防环
      seen.add(cur);
      const parent = byId.get(cur);
      if (!parent) break;
      const curMax = familyMax.get(cur) ?? parent.updatedAt;
      if (s.updatedAt > curMax) {
        familyMax.set(cur, s.updatedAt);
      }
      cur = parent.parentId;
    }
  }

  return familyMax;
}
