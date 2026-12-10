import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  acquireLease,
  ARRIVAL_SHIMMER_MS,
  clearArrival,
  createBoardTransitionState,
  deriveEffectiveColumns,
  HOLD_GRACE_POINTER_MS,
  HOLD_GRACE_ZOOM_MS,
  hasActiveLease,
  holdInActiveLane,
  markArrivingLeft,
  reconcileTransitionState,
  releaseHoldToDone,
  releaseLease,
  type BoardColumns,
  type BoardTransitionState,
  type LeaseSource,
} from '@shared/boardTransitions';
import type { SessionMeta } from '@shared/types';

export interface AuthoritativeBoardColumns {
  inbox: SessionMeta[];
  interrupted: SessionMeta[];
  running: SessionMeta[];
  doneAll: SessionMeta[];
}

export interface EffectiveBoardResult {
  inbox: SessionMeta[];
  interrupted: SessionMeta[];
  running: SessionMeta[];
  doneAll: SessionMeta[];
  done: SessionMeta[];
  heldIds: ReadonlySet<string>;
  arrivingLeft: ReadonlySet<string>;
  arrivingRight: ReadonlySet<string>;
  acquireCardLease: (sessionId: string, source: LeaseSource) => void;
  releaseCardLease: (sessionId: string, source: LeaseSource, immediate?: boolean) => void;
}

const DONE_DISPLAY_CAP = 30;

interface HookMachineState {
  board: BoardTransitionState;
  sides: ReadonlyMap<string, 'left' | 'right'>;
  authColumns: BoardColumns;
  visibleIds: ReadonlySet<string>;
}

function collectVisibleIds(cols: BoardColumns): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const s of cols.inbox) ids.add(s.id);
  for (const s of cols.interrupted) ids.add(s.id);
  for (const s of cols.running) ids.add(s.id);
  for (const s of cols.done) ids.add(s.id);
  return ids;
}

function buildSidesMap(cols: BoardColumns, heldIds: readonly string[]): Map<string, 'left' | 'right'> {
  const heldSet = new Set(heldIds);
  const sides = new Map<string, 'left' | 'right'>();
  for (const s of cols.inbox) sides.set(s.id, 'left');
  for (const s of cols.interrupted) sides.set(s.id, 'left');
  for (const s of cols.running) sides.set(s.id, 'left');
  for (const s of cols.done) {
    sides.set(s.id, heldSet.has(s.id) ? 'left' : 'right');
  }
  return sides;
}

function createInitialMachineState(authColumns: BoardColumns, visibleIds: ReadonlySet<string>): HookMachineState {
  const board = createBoardTransitionState();
  return {
    board,
    sides: buildSidesMap(authColumns, board.heldIds),
    authColumns,
    visibleIds,
  };
}

function stepMachine(
  prev: HookMachineState,
  authColumns: BoardColumns,
  visibleIds: ReadonlySet<string>,
): HookMachineState {
  if (prev.authColumns === authColumns && prev.visibleIds === visibleIds) return prev;

  let nextBoard = reconcileTransitionState(prev.board, {
    partition: authColumns,
    visibleIds,
  });

  for (const s of authColumns.done) {
    if (prev.sides.get(s.id) === 'left') {
      if (hasActiveLease(nextBoard, s.id)) {
        nextBoard = holdInActiveLane(nextBoard, s.id);
      } else {
        nextBoard = releaseHoldToDone(nextBoard, s.id);
      }
    }
  }

  for (const s of [...authColumns.inbox, ...authColumns.interrupted, ...authColumns.running]) {
    if (prev.sides.get(s.id) === 'right') {
      nextBoard = markArrivingLeft(nextBoard, s.id);
    }
  }

  return {
    board: nextBoard,
    sides: buildSidesMap(authColumns, nextBoard.heldIds),
    authColumns,
    visibleIds,
  };
}

/**
 * useBoardLaneTransitions — 总控台交互租约原地滞留与单段微光落地状态机 Hook。
 *
 * 设计决策：
 * - 无原位退出幽灵（单一实卡，绝不双卡并存）；
 * - 鼠标/焦点/嵌入式 Composer/Quick Zoom 持有租约时原地滞留；
 * - Composer 对应的权威会话完成后仅保留 400ms 宽限，不因输入框持续展开而无限滞留；
 * - 最后一个租约释放后经来源宽限时间（pointer 700ms / composer/zoom 400ms）放行至目标区，
 *   并在目标区触发 800ms 单次轻落微光（`.mc-arrive-right` / `.mc-arrive-left`）。
 */
export function useBoardLaneTransitions(
  authoritative: AuthoritativeBoardColumns,
  opts: {
    composerOwnerSessionId: string | null;
    zoomSessionId: string | null;
  },
): EffectiveBoardResult {
  const { composerOwnerSessionId, zoomSessionId } = opts;

  const authColumns: BoardColumns = useMemo(
    () => ({
      inbox: authoritative.inbox,
      interrupted: authoritative.interrupted,
      running: authoritative.running,
      done: authoritative.doneAll,
    }),
    [authoritative.inbox, authoritative.interrupted, authoritative.running, authoritative.doneAll],
  );
  const visibleIds = useMemo(() => collectVisibleIds(authColumns), [authColumns]);

  const [machine, setMachine] = useState<HookMachineState>(() =>
    createInitialMachineState(authColumns, visibleIds),
  );

  // 权威分区变化时同步推进状态机（render 期同步对齐，防止持租约卡片跨列闪烁卸载）。
  if (machine.authColumns !== authColumns || machine.visibleIds !== visibleIds) {
    setMachine((prev) => stepMachine(prev, authColumns, visibleIds));
  }

  // 各 `(sessionId, source)` 释放定时器 + 代次令牌（悬停恢复/重入即时取消旧定时器）。
  const releaseTimersRef = useRef<Map<string, { timer: ReturnType<typeof setTimeout>; gen: number }>>(new Map());
  const shimmerTimersRef = useRef<Map<string, { timer: ReturnType<typeof setTimeout>; token: number }>>(new Map());

  const applyRelease = useCallback((sessionId: string, source: LeaseSource): void => {
    setMachine((prev) => {
      const released = releaseLease(prev.board, sessionId, source);
      const nextBoard =
        !hasActiveLease(released, sessionId) && released.heldIds.includes(sessionId)
          ? releaseHoldToDone(released, sessionId)
          : released;
      if (nextBoard === prev.board) return prev;
      return {
        ...prev,
        board: nextBoard,
        sides: buildSidesMap(prev.authColumns, nextBoard.heldIds),
      };
    });
  }, []);

  const acquireCardLease = useCallback((sessionId: string, source: LeaseSource): void => {
    const key = `${sessionId}:${source}`;
    const existing = releaseTimersRef.current.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      releaseTimersRef.current.delete(key);
    }
    setMachine((prev) => {
      const nextBoard = acquireLease(prev.board, sessionId, source);
      return nextBoard === prev.board ? prev : { ...prev, board: nextBoard };
    });
  }, []);

  const releaseCardLease = useCallback(
    (sessionId: string, source: LeaseSource, immediate = false): void => {
      const key = `${sessionId}:${source}`;
      const existing = releaseTimersRef.current.get(key);
      if (existing) clearTimeout(existing.timer);
      const graceMs =
        immediate
          ? 0
          : source === 'pointer'
            ? HOLD_GRACE_POINTER_MS
            : source === 'zoom' || source === 'composer'
              ? HOLD_GRACE_ZOOM_MS
              : 0;
      const gen = (existing?.gen ?? 0) + 1;
      if (graceMs <= 0) {
        releaseTimersRef.current.delete(key);
        applyRelease(sessionId, source);
        return;
      }
      const timer = setTimeout(() => {
        const latest = releaseTimersRef.current.get(key);
        if (!latest || latest.gen !== gen) return;
        releaseTimersRef.current.delete(key);
        applyRelease(sessionId, source);
      }, graceMs);
      releaseTimersRef.current.set(key, { timer, gen });
    },
    [applyRelease],
  );

  // 同步外部状态驱动的租约：嵌入式 Composer 持有者、Quick Zoom 会话。
  const composerOwnerDone =
    composerOwnerSessionId !== null && authColumns.done.some((session) => session.id === composerOwnerSessionId);
  const prevComposerOwnerRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevComposerOwnerRef.current;
    if (prev && prev !== composerOwnerSessionId) {
      releaseCardLease(prev, 'composer', true);
    }
    if (composerOwnerSessionId) {
      if (composerOwnerDone) {
        releaseCardLease(composerOwnerSessionId, 'composer');
      } else {
        acquireCardLease(composerOwnerSessionId, 'composer');
      }
    }
    prevComposerOwnerRef.current = composerOwnerSessionId;
  }, [composerOwnerSessionId, composerOwnerDone, acquireCardLease, releaseCardLease]);

  const prevZoomRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevZoomRef.current;
    if (prev && prev !== zoomSessionId) {
      releaseCardLease(prev, 'zoom');
    }
    if (zoomSessionId) {
      acquireCardLease(zoomSessionId, 'zoom');
    }
    prevZoomRef.current = zoomSessionId;
  }, [zoomSessionId, acquireCardLease, releaseCardLease]);

  // 为每个有效到达世代 token 排定 800ms 清理定时器（过期 token 不会清掉新一轮动画）。
  useEffect(() => {
    const activeKeys = new Set<string>();
    const syncSide = (side: 'left' | 'right', map: Record<string, number>): void => {
      for (const [id, token] of Object.entries(map)) {
        const key = `${side}:${id}`;
        activeKeys.add(key);
        const existing = shimmerTimersRef.current.get(key);
        if (existing && existing.token === token) continue;
        if (existing) clearTimeout(existing.timer);
        const timer = setTimeout(() => {
          const cur = shimmerTimersRef.current.get(key);
          if (cur && cur.token === token) shimmerTimersRef.current.delete(key);
          setMachine((prev) => {
            const nextBoard = clearArrival(prev.board, side, id, token);
            return nextBoard === prev.board ? prev : { ...prev, board: nextBoard };
          });
        }, ARRIVAL_SHIMMER_MS);
        shimmerTimersRef.current.set(key, { timer, token });
      }
    };

    syncSide('right', machine.board.arrivingRight);
    syncSide('left', machine.board.arrivingLeft);

    for (const [key, entry] of [...shimmerTimersRef.current.entries()]) {
      if (!activeKeys.has(key)) {
        clearTimeout(entry.timer);
        shimmerTimersRef.current.delete(key);
      }
    }
  }, [machine.board.arrivingRight, machine.board.arrivingLeft]);

  // 卸载清理所有计时器。
  useEffect(() => {
    return () => {
      for (const entry of releaseTimersRef.current.values()) clearTimeout(entry.timer);
      releaseTimersRef.current.clear();
      for (const entry of shimmerTimersRef.current.values()) clearTimeout(entry.timer);
      shimmerTimersRef.current.clear();
    };
  }, []);

  const derived = useMemo(
    () => deriveEffectiveColumns(authColumns, visibleIds, machine.board.heldIds),
    [authColumns, visibleIds, machine.board.heldIds],
  );
  const arrivingLeft = useMemo(
    () => new Set(Object.keys(machine.board.arrivingLeft)),
    [machine.board.arrivingLeft],
  );
  const arrivingRight = useMemo(
    () => new Set(Object.keys(machine.board.arrivingRight)),
    [machine.board.arrivingRight],
  );
  const doneSliced = useMemo(
    () => derived.columns.done.slice(0, DONE_DISPLAY_CAP),
    [derived.columns.done],
  );

  return {
    inbox: derived.columns.inbox,
    interrupted: derived.columns.interrupted,
    running: derived.columns.running,
    doneAll: derived.allDoneForCount,
    done: doneSliced,
    heldIds: derived.heldDoneIds,
    arrivingLeft,
    arrivingRight,
    acquireCardLease,
    releaseCardLease,
  };
}
