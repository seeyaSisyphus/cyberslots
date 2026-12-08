/**
 * boardTransitions — 总控台卡片交互租约锁定与目标泳道单次到达动效的纯状态机。
 *
 * 设计要点：
 *  - 交互期间（pointer / composer / zoom / popover / focus）持租约的卡片即使已完成，
 *    也原地锁定在左侧进行中泳道（不生成退出幽灵卡），避免用户操作瞬间卡片飞走误点；
 *  - 租约全部释放并经过宽限期后，`releaseHoldToDone` 解除锁定并写入带递增世代 token 的
 *    `arrivingRight` 标记，目标泳道据此播放单次落位与 800ms 微光动画；
 *  - `clearArrival` 比对 token 防止旧定时器在重入后误清新一轮动画；
 *  - `reconcileTransitionState` 与 `deriveEffectiveColumns` 联合防呆：一旦会话因切引擎
 *    chained 接管等原因离开 `visibleIds`，或权威泳道已不再是 `done`，立即剔除锁定，
 *    杜绝幽灵重复卡（P1-6）。
 */

import type { SessionMeta } from './types';

export const HOLD_GRACE_POINTER_MS = 700;
export const HOLD_GRACE_ZOOM_MS = 400;
export const ARRIVAL_SHIMMER_MS = 800;

export type LeaseSource = 'pointer' | 'composer' | 'zoom' | 'popover' | 'focus';

export interface BoardColumns {
  inbox: SessionMeta[];
  interrupted: SessionMeta[];
  running: SessionMeta[];
  done: SessionMeta[];
}

export interface BoardTransitionState {
  leases: Record<string, LeaseSource[]>;
  heldIds: string[];
  arrivingRight: Record<string, number>;
  arrivingLeft: Record<string, number>;
  nextToken: number;
}

export interface ReconcileTransitionContext {
  partition: BoardColumns;
  visibleIds: ReadonlySet<string>;
}

export interface EffectiveColumnsResult {
  columns: BoardColumns;
  heldDoneIds: ReadonlySet<string>;
  allDoneForCount: SessionMeta[];
}

export function createBoardTransitionState(): BoardTransitionState {
  return {
    leases: {},
    heldIds: [],
    arrivingRight: {},
    arrivingLeft: {},
    nextToken: 0,
  };
}

export function hasActiveLease(state: BoardTransitionState, sessionId: string): boolean {
  const sources = state.leases[sessionId];
  return Array.isArray(sources) && sources.length > 0;
}

export function acquireLease(
  state: BoardTransitionState,
  sessionId: string,
  source: LeaseSource,
): BoardTransitionState {
  const existing = state.leases[sessionId];
  if (existing && existing.includes(source)) return state;
  return {
    ...state,
    leases: {
      ...state.leases,
      [sessionId]: existing ? [...existing, source] : [source],
    },
  };
}

export function releaseLease(
  state: BoardTransitionState,
  sessionId: string,
  source: LeaseSource,
): BoardTransitionState {
  const existing = state.leases[sessionId];
  if (!existing || !existing.includes(source)) return state;
  const remaining = existing.filter((s) => s !== source);
  if (remaining.length === 0) {
    const { [sessionId]: _removed, ...restLeases } = state.leases;
    return {
      ...state,
      leases: restLeases,
    };
  }
  return {
    ...state,
    leases: {
      ...state.leases,
      [sessionId]: remaining,
    },
  };
}

function omitKey(record: Record<string, number>, key: string): Record<string, number> {
  if (!(key in record)) return record;
  const { [key]: _removed, ...rest } = record;
  return rest;
}

export function holdInActiveLane(
  state: BoardTransitionState,
  sessionId: string,
): BoardTransitionState {
  const alreadyHeld = state.heldIds.includes(sessionId);
  const hasRightArrival = sessionId in state.arrivingRight;
  if (alreadyHeld && !hasRightArrival) return state;
  return {
    ...state,
    heldIds: alreadyHeld ? state.heldIds : [...state.heldIds, sessionId],
    arrivingRight: omitKey(state.arrivingRight, sessionId),
  };
}

export function releaseHoldToDone(
  state: BoardTransitionState,
  sessionId: string,
): BoardTransitionState {
  if (hasActiveLease(state, sessionId)) return state;
  const nextToken = state.nextToken + 1;
  const heldIds = state.heldIds.includes(sessionId)
    ? state.heldIds.filter((id) => id !== sessionId)
    : state.heldIds;
  return {
    ...state,
    heldIds,
    arrivingRight: {
      ...state.arrivingRight,
      [sessionId]: nextToken,
    },
    arrivingLeft: omitKey(state.arrivingLeft, sessionId),
    nextToken,
  };
}

export function markArrivingLeft(
  state: BoardTransitionState,
  sessionId: string,
): BoardTransitionState {
  const nextToken = state.nextToken + 1;
  const heldIds = state.heldIds.includes(sessionId)
    ? state.heldIds.filter((id) => id !== sessionId)
    : state.heldIds;
  return {
    ...state,
    heldIds,
    arrivingLeft: {
      ...state.arrivingLeft,
      [sessionId]: nextToken,
    },
    arrivingRight: omitKey(state.arrivingRight, sessionId),
    nextToken,
  };
}

export function clearArrival(
  state: BoardTransitionState,
  side: 'left' | 'right',
  sessionId: string,
  token: number,
): BoardTransitionState {
  const current = side === 'right' ? state.arrivingRight[sessionId] : state.arrivingLeft[sessionId];
  if (current === undefined || current !== token) return state;
  if (side === 'right') {
    return {
      ...state,
      arrivingRight: omitKey(state.arrivingRight, sessionId),
    };
  }
  return {
    ...state,
    arrivingLeft: omitKey(state.arrivingLeft, sessionId),
  };
}

type LaneName = keyof BoardColumns;

function indexAuthoritativeLanes(partition: BoardColumns): Map<string, LaneName> {
  const laneById = new Map<string, LaneName>();
  const orderedLanes: LaneName[] = ['inbox', 'interrupted', 'running', 'done'];
  for (const lane of orderedLanes) {
    for (const session of partition[lane]) {
      if (!laneById.has(session.id)) {
        laneById.set(session.id, lane);
      }
    }
  }
  return laneById;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function reconcileTransitionState(
  state: BoardTransitionState,
  ctx: ReconcileTransitionContext,
): BoardTransitionState {
  const { partition, visibleIds } = ctx;
  const laneById = indexAuthoritativeLanes(partition);

  const nextHeldIds: string[] = [];
  const nextHeldSet = new Set<string>();
  for (const id of state.heldIds) {
    if (!visibleIds.has(id)) continue;
    if (laneById.get(id) !== 'done') continue;
    if (nextHeldSet.has(id)) continue;
    nextHeldSet.add(id);
    nextHeldIds.push(id);
  }

  let rightChanged = false;
  const nextArrivingRight: Record<string, number> = {};
  for (const [id, token] of Object.entries(state.arrivingRight)) {
    if (visibleIds.has(id) && laneById.get(id) === 'done' && !nextHeldSet.has(id)) {
      nextArrivingRight[id] = token;
    } else {
      rightChanged = true;
    }
  }

  let leftChanged = false;
  const nextArrivingLeft: Record<string, number> = {};
  for (const [id, token] of Object.entries(state.arrivingLeft)) {
    const lane = laneById.get(id);
    if (visibleIds.has(id) && (lane === 'running' || lane === 'inbox' || lane === 'interrupted')) {
      nextArrivingLeft[id] = token;
    } else {
      leftChanged = true;
    }
  }

  let leasesChanged = false;
  const nextLeases: Record<string, LeaseSource[]> = {};
  for (const [id, sources] of Object.entries(state.leases)) {
    if (visibleIds.has(id) && sources.length > 0) {
      nextLeases[id] = sources;
    } else {
      leasesChanged = true;
    }
  }

  const heldChanged = !sameStringArray(state.heldIds, nextHeldIds);
  if (!heldChanged && !rightChanged && !leftChanged && !leasesChanged) {
    return state;
  }

  return {
    ...state,
    leases: leasesChanged ? nextLeases : state.leases,
    heldIds: heldChanged ? nextHeldIds : state.heldIds,
    arrivingRight: rightChanged ? nextArrivingRight : state.arrivingRight,
    arrivingLeft: leftChanged ? nextArrivingLeft : state.arrivingLeft,
  };
}

export function deriveEffectiveColumns(
  partition: BoardColumns,
  visibleIds: ReadonlySet<string>,
  heldIds: readonly string[],
): EffectiveColumnsResult {
  const heldRequestSet = new Set(heldIds);
  const runningIds = new Set(partition.running.map((s) => s.id));
  const heldDoneIds = new Set<string>();
  const heldFromDone: SessionMeta[] = [];
  const effectiveDone: SessionMeta[] = [];

  for (const session of partition.done) {
    if (
      heldRequestSet.has(session.id) &&
      visibleIds.has(session.id) &&
      !runningIds.has(session.id) &&
      !heldDoneIds.has(session.id)
    ) {
      heldDoneIds.add(session.id);
      heldFromDone.push(session);
    } else {
      effectiveDone.push(session);
    }
  }

  return {
    columns: {
      inbox: [...partition.inbox],
      interrupted: [...partition.interrupted],
      running: [...partition.running, ...heldFromDone],
      done: effectiveDone,
    },
    heldDoneIds,
    allDoneForCount: partition.done,
  };
}

/**
 * 传入 `stableRunningOrder` 的进行中列表：确保原地锁定的卡片仍留在输入集合里，
 * 重新运行后不会被当作「新进成员」顶到最前。
 */
export function runningOrderInput(
  partition: BoardColumns,
  visibleIds: ReadonlySet<string>,
  heldIds: readonly string[],
): SessionMeta[] {
  return deriveEffectiveColumns(partition, visibleIds, heldIds).columns.running;
}
