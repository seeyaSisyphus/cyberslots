import { describe, expect, it } from 'vitest';

import type { SessionMeta } from './types';
import { boardSessionLane, selectBoardSessions } from './boardSessions';
import {
  ARRIVAL_SHIMMER_MS,
  HOLD_GRACE_POINTER_MS,
  HOLD_GRACE_ZOOM_MS,
  acquireLease,
  clearArrival,
  createBoardTransitionState,
  deriveEffectiveColumns,
  hasActiveLease,
  holdInActiveLane,
  markArrivingLeft,
  reconcileTransitionState,
  releaseHoldToDone,
  releaseLease,
  runningOrderInput,
  type BoardColumns,
} from './boardTransitions';

function session(id: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'kimi',
    title: `session-${id}`,
    cwd: '',
    chatMode: 'chat',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 100,
    updatedAt: 100,
    completedAt: 100,
    pinned: false,
    ...overrides,
  };
}

function emptyPartition(partial: Partial<BoardColumns> = {}): BoardColumns {
  return {
    inbox: partial.inbox ?? [],
    interrupted: partial.interrupted ?? [],
    running: partial.running ?? [],
    done: partial.done ?? [],
  };
}

describe('boardTransitions · constants & lease lifecycle', () => {
  it('导出约定的宽限与到达微光时长常量', () => {
    expect(HOLD_GRACE_POINTER_MS).toBe(700);
    expect(HOLD_GRACE_ZOOM_MS).toBe(400);
    expect(ARRIVAL_SHIMMER_MS).toBe(800);
  });

  it('多源交互租约按集合计数管理，且重复获取/释放无作用时保持原引用', () => {
    const s0 = createBoardTransitionState();
    expect(hasActiveLease(s0, 'a')).toBe(false);

    const s1 = acquireLease(s0, 'a', 'pointer');
    expect(hasActiveLease(s1, 'a')).toBe(true);
    expect(s1.leases.a).toEqual(['pointer']);

    // 重复获取同一 source 不叠加也不新建状态对象
    expect(acquireLease(s1, 'a', 'pointer')).toBe(s1);

    const s2 = acquireLease(s1, 'a', 'composer');
    expect(s2.leases.a).toEqual(['pointer', 'composer']);

    // 释放其中一个，仍保有另一个租约
    const s3 = releaseLease(s2, 'a', 'pointer');
    expect(hasActiveLease(s3, 'a')).toBe(true);
    expect(s3.leases.a).toEqual(['composer']);

    // 释放不存在的 source 保持原引用
    expect(releaseLease(s3, 'a', 'zoom')).toBe(s3);
    expect(releaseLease(s3, 'missing', 'pointer')).toBe(s3);

    // 释放最后一个租约后键被清理
    const s4 = releaseLease(s3, 'a', 'composer');
    expect(hasActiveLease(s4, 'a')).toBe(false);
    expect('a' in s4.leases).toBe(false);
  });
});

describe('boardTransitions · hold lock & generation-safe arrival tokens', () => {
  it('租约未清时 releaseHoldToDone 不得提前解除锁定或触发右列到达', () => {
    let s = createBoardTransitionState();
    s = acquireLease(s, 'a', 'pointer');
    s = acquireLease(s, 'a', 'popover');
    s = holdInActiveLane(s, 'a');
    expect(s.heldIds).toEqual(['a']);
    // 幂等 hold 保持原引用
    expect(holdInActiveLane(s, 'a')).toBe(s);

    // 仅释放 pointer，popover 仍在 → releaseHoldToDone 必须拒绝
    s = releaseLease(s, 'a', 'pointer');
    const blocked = releaseHoldToDone(s, 'a');
    expect(blocked).toBe(s);
    expect(blocked.heldIds).toEqual(['a']);
    expect(blocked.arrivingRight).toEqual({});

    // 全部租约释放后才能解除锁定并记录右列到达 token
    s = releaseLease(s, 'a', 'popover');
    const released = releaseHoldToDone(s, 'a');
    expect(released.heldIds).toEqual([]);
    expect(released.arrivingRight.a).toBe(1);
    expect(released.nextToken).toBe(1);
  });

  it('clearArrival 校验世代 token：重入后旧定时器不得清掉新一轮动画', () => {
    let s = createBoardTransitionState();
    s = releaseHoldToDone(s, 'a');
    const token1 = s.arrivingRight.a!;
    expect(token1).toBe(1);

    // 卡片在 800ms 内重回运行，随后再次完成
    s = markArrivingLeft(s, 'a');
    expect(s.arrivingRight.a).toBeUndefined();
    const leftToken = s.arrivingLeft.a!;
    expect(leftToken).toBe(2);

    s = releaseHoldToDone(s, 'a');
    expect(s.arrivingLeft.a).toBeUndefined();
    const token3 = s.arrivingRight.a!;
    expect(token3).toBe(3);

    // 第一轮和左轮的过期定时器到达 → 原引用返回，token3 完好保留
    expect(clearArrival(s, 'right', 'a', token1)).toBe(s);
    expect(clearArrival(s, 'left', 'a', leftToken)).toBe(s);
    expect(s.arrivingRight.a).toBe(token3);

    // 只有匹配的 token3 才能清除
    const cleared = clearArrival(s, 'right', 'a', token3);
    expect(cleared.arrivingRight.a).toBeUndefined();
    // 再次清除已不存在的键为 no-op
    expect(clearArrival(cleared, 'right', 'a', token3)).toBe(cleared);
  });
});

describe('boardTransitions · reconcileTransitionState & P1-6 ghost prevention', () => {
  it('无需清理时返回完全相同的状态引用；宽限期无租约的合法 heldId 仍保留', () => {
    const aDone = session('a', { status: 'idle', completedAt: 500 });
    const bRun = session('b', { status: 'running', completedAt: undefined });
    const partition = emptyPartition({ running: [bRun], done: [aDone] });
    const visibleIds = new Set(['a', 'b']);

    let s = createBoardTransitionState();
    s = acquireLease(s, 'a', 'pointer');
    s = holdInActiveLane(s, 'a');
    // 模拟 pointer 刚离开进入 700ms 宽限期（leases 已空，但定时器尚未触发 releaseHoldToDone）
    s = releaseLease(s, 'a', 'pointer');

    const reconciled = reconcileTransitionState(s, { partition, visibleIds });
    expect(reconciled).toBe(s);
    expect(reconciled.heldIds).toEqual(['a']);
  });

  it('CRITICAL (P1-6): chained 切换导致父卡从 visibleIds 消失时立即摘除 heldId/租约，零幽灵重复', () => {
    const parent = session('parent', { status: 'idle', completedAt: 300, updatedAt: 300 });
    const child = session('child', {
      chained: true,
      parentId: 'parent',
      status: 'running',
      updatedAt: 400,
      completedAt: undefined,
    });

    // 折叠前：parent 正在 done 且被指针锁在左列
    let state = createBoardTransitionState();
    state = acquireLease(state, 'parent', 'pointer');
    state = holdInActiveLane(state, 'parent');

    // 切引擎产生了 chained child：selectBoardSessions 只保留 child
    const visible = selectBoardSessions([parent, child]);
    expect(visible.map((s) => s.id)).toEqual(['child']);
    const visibleIds = new Set(visible.map((s) => s.id));

    // 即使上层仍残存包含 parent 的旧 partition.done，deriveEffectiveColumns 与 reconcileTransitionState 也因 visibleIds 拦截绝不造幽灵
    const uncollapsedPartition = emptyPartition({ running: [child], done: [parent] });
    const effectiveBeforeReconcile = deriveEffectiveColumns(uncollapsedPartition, visibleIds, state.heldIds);
    expect(effectiveBeforeReconcile.heldDoneIds.size).toBe(0);
    expect(effectiveBeforeReconcile.columns.running.map((s) => s.id)).toEqual(['child']);
    const reconciledEvenUncollapsed = reconcileTransitionState(state, {
      partition: uncollapsedPartition,
      visibleIds,
    });
    expect(reconciledEvenUncollapsed.heldIds).toEqual([]);
    expect(reconciledEvenUncollapsed.leases).toEqual({});

    // reconcileTransitionState 彻底剔除 parent 的 heldId 与租约
    const reconciled = reconcileTransitionState(state, {
      partition: emptyPartition({
        running: visible.filter((s) => boardSessionLane(s) === 'running'),
        done: visible.filter((s) => boardSessionLane(s) === 'done'),
      }),
      visibleIds,
    });
    expect(reconciled.heldIds).toEqual([]);
    expect(reconciled.leases).toEqual({});
  });

  it('held 卡重新回到 running / inbox / interrupted 时清理 heldId 与 arrivingRight，同时保留活跃交互租约', () => {
    for (const targetLane of ['running', 'inbox', 'interrupted'] as const) {
      let s = createBoardTransitionState();
      s = acquireLease(s, 'a', 'composer');
      s = holdInActiveLane(s, 'a');
      // 模拟并发写入过 arrivingRight
      s = { ...s, arrivingRight: { a: 9 } };

      const card = session('a', {
        status: targetLane === 'inbox' ? 'awaiting' : targetLane === 'running' ? 'running' : 'closed',
        interrupted: targetLane === 'interrupted' ? { at: 200 } : undefined,
      });
      const partition = emptyPartition({ [targetLane]: [card] });
      const reconciled = reconcileTransitionState(s, { partition, visibleIds: new Set(['a']) });

      expect(reconciled.heldIds).toEqual([]);
      expect(reconciled.arrivingRight).toEqual({});
      expect(reconciled.arrivingLeft).toEqual({});
      // 用户仍在 card 内输入，composer 租约保留
      expect(hasActiveLease(reconciled, 'a')).toBe(true);
    }
  });

  it('done 卡离开 done 或从 visibleIds 消失时，清理残留的 arrivingRight / arrivingLeft', () => {
    let s = createBoardTransitionState();
    s = releaseHoldToDone(s, 'a'); // arrivingRight.a = 1
    s = markArrivingLeft(s, 'b'); // arrivingLeft.b = 2

    // a 回到 running，b 完成进入 done
    const partition = emptyPartition({
      running: [session('a', { status: 'running' })],
      done: [session('b', { status: 'idle', completedAt: 500 })],
    });
    const reconciled = reconcileTransitionState(s, { partition, visibleIds: new Set(['a', 'b']) });
    expect(reconciled.arrivingRight).toEqual({});
    expect(reconciled.arrivingLeft).toEqual({});
  });
});

describe('boardTransitions · deriveEffectiveColumns & runningOrderInput', () => {
  it('把有效 held 项从 done 移入 running，并保持 allDoneForCount 包含全量权威 done（含 held 与切片外条目）', () => {
    const r1 = session('r1', { status: 'running', completedAt: undefined });
    const dHeld = session('dHeld', { status: 'idle', completedAt: 900 });
    const dRest = Array.from({ length: 35 }, (_, i) =>
      session(`d-${i}`, { status: 'idle', completedAt: 800 - i }),
    );
    const partition = emptyPartition({
      running: [r1],
      done: [dHeld, ...dRest],
    });
    const visibleIds = new Set(['r1', 'dHeld', ...dRest.map((x) => x.id)]);

    const { columns, heldDoneIds, allDoneForCount } = deriveEffectiveColumns(partition, visibleIds, ['dHeld', 'ghost']);
    expect(heldDoneIds).toEqual(new Set(['dHeld']));
    expect(columns.running.map((s) => s.id)).toEqual(['r1', 'dHeld']);
    expect(columns.done.map((s) => s.id)).toEqual(dRest.map((s) => s.id));
    expect(columns.done.some((s) => s.id === 'dHeld')).toBe(false);

    // allDoneForCount 是全量权威 done（36 项：含 held 的 dHeld 与 >30 展示帽的尾部条目）
    expect(allDoneForCount).toHaveLength(36);
    expect(allDoneForCount.some((s) => s.id === 'dHeld')).toBe(true);
    expect(allDoneForCount.some((s) => s.id === 'd-34')).toBe(true);
  });

  it('runningOrderInput 让 held 项持续留在稳定排序输入中，续跑时不被当成新置顶条目', () => {
    const stableOrder = (prev: SessionMeta[], next: SessionMeta[]): SessionMeta[] => {
      const byId = new Map(next.map((s) => [s.id, s]));
      const keptIds = new Set<string>();
      const kept: SessionMeta[] = [];
      for (const s of prev) {
        const fresh = byId.get(s.id);
        if (!fresh) continue;
        keptIds.add(s.id);
        kept.push(fresh);
      }
      const added = next.filter((s) => !keptIds.has(s.id)).sort((a, b) => b.updatedAt - a.updatedAt);
      return [...added, ...kept];
    };

    const a = session('a', { status: 'running', updatedAt: 100, completedAt: undefined });
    const b = session('b', { status: 'running', updatedAt: 200, completedAt: undefined });
    let order = stableOrder([], [a, b]);
    expect(order.map((s) => s.id)).toEqual(['b', 'a']);

    // a 完成但被锁在原地（partition.done=[a], partition.running=[b]）
    const aDone = session('a', { status: 'idle', updatedAt: 250, completedAt: 250 });
    const heldPartition = emptyPartition({ running: [b], done: [aDone] });
    const visibleIds = new Set(['a', 'b']);

    order = stableOrder(order, runningOrderInput(heldPartition, visibleIds, ['a']));
    expect(order.map((s) => s.id)).toEqual(['b', 'a']);

    // 用户在原地锁定的 a 上续跑（a 回到 partition.running，updatedAt 涨到 999）
    const aRerun = session('a', { status: 'running', updatedAt: 999, completedAt: undefined });
    const rerunPartition = emptyPartition({ running: [b, aRerun], done: [] });
    order = stableOrder(order, runningOrderInput(rerunPartition, visibleIds, []));
    // a 仍保持在 b 后面原位，没有跳到顶部！
    expect(order.map((s) => s.id)).toEqual(['b', 'a']);
  });
});
