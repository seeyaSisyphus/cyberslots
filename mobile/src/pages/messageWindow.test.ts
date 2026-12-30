import { describe, expect, it } from 'vitest';

import type { RemoteMessage } from '../rpc/protocol';
import {
  applyOlderSlice,
  canApplyOlderSlice,
  clampOlderPageToMinStart,
  collectMutableWindowIds,
  emptyWindow,
  hasOlderMessages,
  raceSeedHistory,
  mergeGapWindow,
  mergeOlderWindow,
  mergeTailWindow,
  mergeTailWithRefreshed,
  olderPageAnchorId,
  patchWindowMessages,
  runJumpOlderPaging,
  runSessionOlderPageLoad,
  runSessionOlderRangeLoad,
  sliceMessagesAfterSeed,
  windowFromTail,
  type MessageWindow,
} from './messageWindow';

function msg(id: string, turnId = 1): RemoteMessage {
  return { kind: 'user', id, turnId, text: `m-${id}`, createdAt: Number(id) };
}

function range(start: number, end: number): RemoteMessage[] {
  const out: RemoteMessage[] = [];
  for (let i = start; i < end; i++) out.push(msg(String(i)));
  return out;
}

function tail(total: number, count: number): RemoteMessage[] {
  return range(total - count, total);
}

describe('messageWindow', () => {
  it('builds the first tail window', () => {
    const w = windowFromTail('s', 100, tail(100, 20));
    expect(w).toEqual({ sessionId: 's', total: 100, start: 80, items: tail(100, 20) });
  });

  it('mergeTail keeps old prefix and stays contiguous when tail overlaps', () => {
    const w = windowFromTail('s', 100, tail(100, 20));
    const next = mergeTailWindow(w, 120, tail(120, 40));
    expect(next.start).toBe(80);
    expect(next.gap).toBeUndefined();
    expect(next.items[0]!.id).toBe('80');
    expect(next.items.at(-1)!.id).toBe('119');
    expect(next.items.length).toBe(40);
  });

  it('mergeTail records a gap when new messages exceed the refresh window', () => {
    const w = windowFromTail('s', 100, tail(100, 20));
    const next = mergeTailWindow(w, 500, tail(500, 20));
    expect(next.start).toBe(80);
    expect(next.gap).toEqual({ start: 100, end: 480 });
    expect(next.items.map((m) => m.id)).toEqual([...range(80, 100).map((m) => m.id), ...range(480, 500).map((m) => m.id)]);
  });

  it('mergeGap fills the gap from its right edge and keeps prefix/tail order', () => {
    const w = mergeTailWindow(windowFromTail('s', 100, tail(100, 20)), 500, tail(500, 20));
    const first = mergeGapWindow(w, 440, range(440, 480), 500);
    expect(first.gap).toEqual({ start: 100, end: 440 });
    expect(first.items[0]!.id).toBe('80');
    expect(first.items.at(-1)!.id).toBe('499');
    const second = mergeGapWindow(first, 100, range(100, 440), 500);
    expect(second.gap).toBeUndefined();
    expect(second.items.length).toBe(420);
    expect(second.items[0]!.id).toBe('80');
    expect(second.items.at(-1)!.id).toBe('499');
  });

  it('raceSeedHistory keeps gap index and completeness in one window-derived contract', () => {
    const initial = mergeTailWindow(windowFromTail('s', 100, tail(100, 20)), 500, tail(500, 20));
    expect(raceSeedHistory(initial)).toEqual({ messages: initial.items, incomplete: true, gapIndex: 20 });
    const filled = mergeGapWindow(mergeGapWindow(initial, 440, range(440, 480), 500), 100, range(100, 440), 500);
    expect(raceSeedHistory(filled)).toEqual({ messages: filled.items, incomplete: true, gapIndex: undefined });
    expect(raceSeedHistory(emptyWindow('s'))).toEqual({ messages: [], incomplete: false, gapIndex: undefined });
  });

  it('mergeOlder prepends before a contiguous window', () => {
    const w = windowFromTail('s', 100, tail(100, 20));
    const next = mergeOlderWindow(w, 40, range(40, 80), 100);
    expect(next.start).toBe(40);
    expect(next.items[0]!.id).toBe('40');
    expect(next.items.at(-1)!.id).toBe('99');
  });

  it('mergeTail replaces only the tail side when a gap already exists', () => {
    const gapped = mergeTailWindow(windowFromTail('s', 100, tail(100, 20)), 500, tail(500, 20));
    const next = mergeTailWindow(gapped, 520, tail(520, 20));
    expect(next.start).toBe(80);
    expect(next.gap).toEqual({ start: 100, end: 500 });
    expect(next.items.map((m) => m.id)).toEqual([...range(80, 100).map((m) => m.id), ...range(500, 520).map((m) => m.id)]);
  });

  it('hasOlderMessages reflects both start and gap', () => {
    expect(hasOlderMessages(emptyWindow('s'))).toBe(false);
    expect(hasOlderMessages(windowFromTail('s', 10, tail(10, 10)))).toBe(false);
    expect(hasOlderMessages(windowFromTail('s', 20, tail(20, 10)))).toBe(true);
    const gapped = mergeTailWindow(windowFromTail('s', 100, tail(100, 20)), 500, tail(500, 20));
    expect(hasOlderMessages(gapped)).toBe(true);
  });

  it('mergeOlderWindow preserves an existing tail gap and anchor alignment', () => {
    const base = mergeTailWindow(windowFromTail('s', 100, tail(100, 20)), 500, tail(500, 20));
    // base: start=80, items=[80..99, 480..499], gap={start:100, end:480}
    const next = mergeOlderWindow(base, 40, range(40, 80), 500);
    expect(next.start).toBe(40);
    expect(next.gap).toEqual({ start: 100, end: 480 });
    expect(olderPageAnchorId(next)).toBe('480');
    expect(next.items.map((m) => m.id)).toEqual([
      ...range(40, 100).map((m) => m.id),
      ...range(480, 500).map((m) => m.id),
    ]);
  });

  it('mergeTailWindow keeps aligned overlapping tail before new tail instead of shifting gap.end right', () => {
    const base = {
      sessionId: 's',
      total: 520,
      start: 80,
      gap: { start: 100, end: 460 },
      items: [...range(80, 100), ...range(460, 520)],
    };
    // 活跃回合尾部新增 1 条（521）但自适应只取最后 30 条 [491..520]：旧 tail 的 [460..490] 与新 tail 严格接缝
    const next = mergeTailWindow(base, 521, range(491, 521));
    expect(next.gap).toEqual({ start: 100, end: 460 });
    expect(next.items.map((m) => m.id)).toEqual([
      ...range(80, 100).map((m) => m.id),
      ...range(460, 521).map((m) => m.id),
    ]);

    // 若前段被插删导致下标不吻合，回退到按新 tailStart 重设缺口右沿，不拼错位历史
    const mismatched = mergeTailWindow(base, 522, range(491, 521));
    expect(mismatched.gap).toEqual({ start: 100, end: 492 });
  });

  it('applyOlderSlice accepts older pages even when total grows or a tail gap forms mid-flight', () => {
    const snap = windowFromTail('s', 600, range(520, 600));
    const slice = range(470, 520);

    // 场景 1：refetch 让 total 从 600 涨到 620（tail=[605..620) 在尾部留下 [600, 605) 缺口）
    const curTailGrew = mergeTailWindow(snap, 620, range(605, 620));
    expect(canApplyOlderSlice(curTailGrew, snap, 470, slice)).toBe(true);
    const res1 = applyOlderSlice(curTailGrew, snap, 470, slice, 601);
    expect(res1 && res1 !== 'satisfied').toBe(true);
    if (res1 && res1 !== 'satisfied') {
      expect(res1.next.start).toBe(470);
      expect(res1.next.total).toBe(620);
      expect(res1.next.gap).toEqual({ start: 600, end: 605 });
      expect(res1.added.map((m) => m.id)).toEqual(slice.map((m) => m.id));
    }

    // 场景 2：refetch 顺手把 start 向上扩到了 490（落在 [470, 520) 内），自动裁出未覆写前段
    const curExpandedPart = windowFromTail('s', 602, range(490, 602));
    const res2 = applyOlderSlice(curExpandedPart, snap, 470, slice, 600);
    expect(res2 && res2 !== 'satisfied').toBe(true);
    if (res2 && res2 !== 'satisfied') {
      expect(res2.next.start).toBe(470);
      expect(res2.added.map((m) => m.id)).toEqual(range(470, 490).map((m) => m.id));
    }

    // 场景 3：refetch 已经完全覆盖目标区间，温和收口为 satisfied
    const curCoveredAll = windowFromTail('s', 602, range(460, 602));
    expect(applyOlderSlice(curCoveredAll, snap, 470, slice, 600)).toBe('satisfied');

    // 场景 4：gap 右沿在途被推远属于不兼容竞争，拒收以便重试
    const gapSnap = mergeTailWindow(windowFromTail('s', 100, range(80, 100)), 500, range(480, 500));
    const gapAdvanced = mergeTailWindow(gapSnap, 540, range(500, 540));
    expect(applyOlderSlice(gapAdvanced, gapSnap, 440, range(440, 480), 500)).toBeNull();
  });

  it('applyOlderSlice self-heals window.start when server resolves drifted or compacted beforeId', () => {
    const snap = windowFromTail('s', 500, range(420, 500));
    // 服务端经 beforeId 发现 m-420 真实下标已压缩到 10，返回 [0..10) 与 start=0
    const res = applyOlderSlice(snap, snap, 370, range(0, 10), 90, 0);
    expect(res && res !== 'satisfied').toBe(true);
    if (res && res !== 'satisfied') {
      expect(res.next.start).toBe(0);
      expect(res.next.items[0]?.id).toBe('0');
      expect(hasOlderMessages(res.next)).toBe(false);
    }

    // 锚点本身已在服务端下标 0（slice 为空但 resolvedStart=0）：直接归零 start，熄灭加载按钮
    const atZero = applyOlderSlice(snap, snap, 370, [], 80, 0);
    expect(atZero && atZero !== 'satisfied').toBe(true);
    if (atZero && atZero !== 'satisfied') {
      expect(atZero.next.start).toBe(0);
      expect(hasOlderMessages(atZero.next)).toBe(false);
    }
  });

  it('sliceMessagesAfterSeed 与 clampOlderPageToMinStart 正确处理跨越 forkSeedCount 的缺口与越界页', async () => {
    const seed = 20;
    // gap=[10, 30) 跨越 seed=20：items=[5..9, 30..34]
    const gapWindow = {
      sessionId: 'br',
      total: 35,
      start: 5,
      gap: { start: 10, end: 30 },
      items: [...range(5, 10), ...range(30, 35)],
    };
    expect(sliceMessagesAfterSeed(gapWindow, seed).map((m) => m.id)).toEqual(['30', '31', '32', '33', '34']);

    // beforeId 返回越界页 [15..29], start=15：夹紧至 seed=20 后仅保留 [20..29]
    const rawPage = { items: range(15, 30), start: 15, total: 35 };
    const clamped = clampOlderPageToMinStart(rawPage, seed);
    expect(clamped.start).toBe(20);
    expect(clamped.items.map((m) => m.id)).toEqual(range(20, 30).map((m) => m.id));

    const filled = applyOlderSlice(gapWindow, gapWindow, 20, clamped.items, clamped.total, clamped.start, seed);
    expect(filled && filled !== 'satisfied').toBe(true);
    if (filled && filled !== 'satisfied') {
      expect(filled.next.gap).toEqual({ start: 10, end: 20 });
      expect(hasOlderMessages(filled.next, seed)).toBe(false);
      expect(sliceMessagesAfterSeed(filled.next, seed).map((m) => m.id)).toEqual(range(20, 35).map((m) => m.id));
    }

    // 所有返回的 beforeId 条目都落在 seed 之下时（clamped items=[], start=20）：收窄 gap / start 至 seed
    const driftedGap = {
      sessionId: 'br',
      total: 30,
      start: 5,
      gap: { start: 10, end: 25 },
      items: [...range(5, 10), ...range(25, 30)],
    };
    const clampedEmpty = clampOlderPageToMinStart({ items: range(15, 20), start: 15, total: 30 }, seed);
    expect(clampedEmpty).toEqual({ items: [], start: 20, total: 30 });
    const shrunk = applyOlderSlice(driftedGap, driftedGap, 20, clampedEmpty.items, clampedEmpty.total, clampedEmpty.start, seed);
    expect(shrunk && shrunk !== 'satisfied').toBe(true);
    if (shrunk && shrunk !== 'satisfied') {
      expect(shrunk.next.gap).toEqual({ start: 10, end: 20 });
      expect(hasOlderMessages(shrunk.next, seed)).toBe(false);
    }

    // runJumpOlderPaging 同样夹紧 beforeId 返回的 start < minStart 页，绝不把父种子合入窗口
    let win = windowFromTail('br', 30, range(24, 30));
    await runJumpOlderPaging({
      sessionId: 'br',
      targetMessageId: '20',
      minStart: seed,
      getWindow: () => win,
      keepPaging: () => true,
      getPageLimit: () => 50,
      fetchPage: async () => ({ items: range(16, 24), start: 16, total: 30 }),
      onFetched: () => undefined,
      enqueueWindowUpdate: async (updater) => {
        const next = updater(win);
        if (next) win = next;
      },
      beforeApply: () => undefined,
    });
    expect(win.start).toBe(20);
    expect(win.items.map((m) => m.id)).toEqual(range(20, 30).map((m) => m.id));
  });

  it('applyOlderSlice 在 snap.gap 存在但并发 refetch 已闭合 cur.gap 且返回空切片+有效 resolvedStart 时不抛异常', async () => {
    const seed = 20;
    const snapGap = {
      sessionId: 'br',
      total: 30,
      start: 5,
      gap: { start: 10, end: 25 },
      items: [...range(5, 10), ...range(25, 30)],
    };
    // 场景 1：在途期间 refetch 已把缺口补齐并覆盖更多内容（cur.gap === undefined, total >= snap.total, start <= snap.start）
    const curClosed = {
      sessionId: 'br',
      total: 31,
      start: 5,
      items: range(5, 31),
    };
    expect(() => applyOlderSlice(curClosed, snapGap, 20, [], 30, 20, seed)).not.toThrow();
    expect(applyOlderSlice(curClosed, snapGap, 20, [], 30, 20, seed)).toBe('satisfied');

    // 场景 2：在途期间 undo 截断历史使 cur.gap 消失且 total < snap.total -> 返回 null 触发重试，绝不崩溃
    const curTruncated = {
      sessionId: 'br',
      total: 22,
      start: 5,
      items: range(5, 22),
    };
    expect(() => applyOlderSlice(curTruncated, snapGap, 20, [], 30, 20, seed)).not.toThrow();
    expect(applyOlderSlice(curTruncated, snapGap, 20, [], 30, 20, seed)).toBeNull();

    // 场景 3：cur.gap 仍在但并发 refetch 将 cur.gap.end 推远超过 snap.gap.end，此时空切片+resolvedStart<=minStart 不得把新缺口裁掉
    const curAdvancedGap = {
      sessionId: 'br',
      total: 35,
      start: 5,
      gap: { start: 10, end: 30 },
      items: [...range(5, 10), ...range(30, 35)],
    };
    expect(applyOlderSlice(curAdvancedGap, snapGap, 20, [], 30, 20, seed)).toBeNull();

    // 场景 4：runJumpOlderPaging 期间并发 refetch 闭合 gap，且服务端返回的 beforeId 全落在 seed 之下被裁空
    let win: ReturnType<typeof windowFromTail> = snapGap;
    await runJumpOlderPaging({
      sessionId: 'br',
      targetMessageId: '21',
      minStart: seed,
      getWindow: () => win,
      keepPaging: () => true,
      getPageLimit: () => 50,
      fetchPage: async () => {
        // 模拟 fetch 途中并发 refetch 闭合了 cur.gap
        win = curClosed;
        return { items: range(15, 20), start: 15, total: 30 };
      },
      onFetched: () => undefined,
      enqueueWindowUpdate: async (updater) => {
        const next = updater(win);
        if (next) win = next;
      },
      beforeApply: () => undefined,
    });
    expect(win).toEqual(curClosed);
  });

  it('runJumpOlderPaging 单页 RPC 抛错时先保底提交已拉前序页并重试命中目标，绝不抛未捕获异常', async () => {
    let win = windowFromTail('s-retry', 100, range(80, 100));
    let calls = 0;
    const outcome = await runJumpOlderPaging({
      sessionId: 's-retry',
      targetMessageId: '10',
      retryDelayMs: 0,
      getWindow: () => win,
      keepPaging: () => true,
      getPageLimit: () => 30,
      fetchPage: async (_fetchStart, limit, anchorId) => {
        calls += 1;
        // 第 2 页（批内 b=1）模拟瞬时限流/网络异常：前 1 页（50..79）必须保底落盘，
        // 下一轮从新锚点 '50' 续拉而不是重复拉 50..79 或直接崩溃。
        if (calls === 2) throw new Error('rate_limited');
        const anchorIdx = Number(anchorId);
        const start = Math.max(0, anchorIdx - limit);
        return { items: range(start, anchorIdx), start, total: 100 };
      },
      onFetched: () => undefined,
      enqueueWindowUpdate: async (updater) => {
        const next = updater(win);
        if (next) win = next;
      },
      beforeApply: () => undefined,
    });

    expect(outcome).toBe('hit');
    expect(win.start).toBe(0);
    expect(win.items.some((m) => m.id === '10')).toBe(true);
    // 第 1 次拉 50..79、第 2 次抛错（已提交 50..79）、第 3 次拉 20..49、第 4 次拉 0..19 命中
    expect(calls).toBe(4);
  });

  it('runJumpOlderPaging 连续 3 次 RPC 抛错时干净返回 failed 而非 unhandled rejection', async () => {
    let win = windowFromTail('s-fail', 100, range(80, 100));
    let calls = 0;
    const outcome = await runJumpOlderPaging({
      sessionId: 's-fail',
      targetMessageId: '5',
      retryDelayMs: 0,
      getWindow: () => win,
      keepPaging: () => true,
      getPageLimit: () => 20,
      fetchPage: async () => {
        calls += 1;
        throw new Error('timeout');
      },
      onFetched: () => undefined,
      enqueueWindowUpdate: async (updater) => {
        const next = updater(win);
        if (next) win = next;
      },
      beforeApply: () => undefined,
    });

    expect(outcome).toBe('failed');
    expect(calls).toBe(3);
    expect(win.start).toBe(80);
  });

  it('runSessionOlderRangeLoad 透传 resolvedStart=0 与 total：锚点右移多回 1 条时仍合入整段而非丢页', async () => {
    // 窗口记录 start=10，但服务端在锚点之前新插入 2 条，fetchRange 经 beforeId 返回 12 条 + start=0
    let win = windowFromTail('s-range-shift', 20, range(10, 20));
    const shiftedPrefix = [msg('1001'), msg('1002'), ...range(0, 10)];
    let loading = false;
    await runSessionOlderRangeLoad({
      auto: false,
      sessionId: 's-range-shift',
      fullLoadMaxTotal: 300,
      fullLoadPage: 500,
      isOpActive: () => true,
      getWindow: () => win,
      isLoading: () => loading,
      startLoading: () => {
        loading = true;
      },
      setLoading: (v) => {
        loading = v;
      },
      clearAutoTimer: () => undefined,
      failRefs: { failStreakRef: { current: 0 }, cooldownUntilRef: { current: 0 } },
      isJumpLocked: () => false,
      onJumpLockedPending: () => undefined,
      fetchRange: async () => ({ items: shiftedPrefix, total: 22, start: 0 }),
      waitForIdle: async () => true,
      enqueueWindowUpdate: async (updater) => {
        const next = updater(win);
        if (next) win = next;
      },
      beforeApply: () => undefined,
      onAppliedRange: () => undefined,
      isVisible: () => true,
      autoNextDelayMs: 260,
      autoErrorDelayMs: 900,
      queueAutoLoad: () => undefined,
    });

    expect(win.start).toBe(0);
    expect(win.total).toBe(22);
    expect(win.items.length).toBe(22);
    expect(win.items[0]!.id).toBe('1001');
  });

  it('runSessionOlderPageLoad 在已加载目标飞行中闸停在途 scroll 预取，不拦截 manual / 自救页 / 未加载补页', async () => {
    const makeWin = () => windowFromTail('s-scroll-gate', 300, range(60, 300));
    let win = makeWin();
    let loading = false;
    let scrollPrefetchLocked = false;
    let scrollPendingCalls = 0;
    let autoPendingCalls = 0;
    let beforeApplyCalls = 0;
    const failRefs = { failStreakRef: { current: 0 }, cooldownUntilRef: { current: 0 } };
    let releaseFetch!: () => void;

    // 1) 在途 trigger='scroll' 期间，用户点击已加载提问胶囊 → isJumpScrollPrefetchLocked 翻为 true，
    //    回包后必须干净闸停（窗口不变、不记失败、记录 pending、不触发 beforeApply）
    const inFlight = runSessionOlderPageLoad({
      opts: { trigger: 'scroll' },
      sessionId: 's-scroll-gate',
      isOpActive: () => true,
      getWindow: () => win,
      isLoading: () => loading,
      startLoading: () => {
        loading = true;
      },
      setLoading: (v) => {
        loading = v;
      },
      clearAutoTimer: () => undefined,
      failRefs,
      isJumpLocked: () => scrollPrefetchLocked,
      onJumpLockedPending: () => {
        autoPendingCalls += 1;
      },
      isJumpScrollPrefetchLocked: () => scrollPrefetchLocked,
      onJumpScrollPrefetchPending: () => {
        scrollPendingCalls += 1;
      },
      getPageLimit: () => 20,
      fetchPage: async (fetchStart, limit) => {
        await new Promise<void>((resolve) => {
          releaseFetch = resolve;
        });
        return { items: range(fetchStart, fetchStart + limit), total: 300, start: fetchStart };
      },
      onFetched: () => undefined,
      waitForIdle: async () => true,
      enqueueWindowUpdate: async (updater) => {
        const next = updater(win);
        if (next) win = next;
      },
      beforeApply: () => {
        beforeApplyCalls += 1;
      },
      onAppliedItems: () => undefined,
      isVisible: () => true,
      autoNextDelayMs: 260,
      autoErrorDelayMs: 900,
      queueAutoLoad: () => undefined,
      onSingleScrollRetry: () => undefined,
    });
    await Promise.resolve();
    scrollPrefetchLocked = true;
    releaseFetch();
    await inFlight;

    expect(win.start).toBe(60);
    expect(beforeApplyCalls).toBe(0);
    expect(scrollPendingCalls).toBe(1);
    expect(autoPendingCalls).toBe(0);
    expect(failRefs.failStreakRef.current).toBe(0);

    // 2) 同等锁态下：manual=true 与无 trigger 自救页必须照常落地
    await runSessionOlderPageLoad({
      opts: { manual: true },
      sessionId: 's-scroll-gate',
      isOpActive: () => true,
      getWindow: () => win,
      isLoading: () => loading,
      startLoading: () => {
        loading = true;
      },
      setLoading: (v) => {
        loading = v;
      },
      clearAutoTimer: () => undefined,
      failRefs,
      isJumpLocked: () => true,
      onJumpLockedPending: () => {
        autoPendingCalls += 1;
      },
      isJumpScrollPrefetchLocked: () => true,
      onJumpScrollPrefetchPending: () => {
        scrollPendingCalls += 1;
      },
      getPageLimit: () => 10,
      fetchPage: async (fetchStart, limit) => ({ items: range(fetchStart, fetchStart + limit), total: 300, start: fetchStart }),
      onFetched: () => undefined,
      waitForIdle: async () => true,
      enqueueWindowUpdate: async (updater) => {
        const next = updater(win);
        if (next) win = next;
      },
      beforeApply: () => {
        beforeApplyCalls += 1;
      },
      onAppliedItems: () => undefined,
      isVisible: () => true,
      autoNextDelayMs: 260,
      autoErrorDelayMs: 900,
      queueAutoLoad: () => undefined,
      onSingleScrollRetry: () => undefined,
    });
    expect(win.start).toBe(50);

    await runSessionOlderPageLoad({
      opts: {},
      sessionId: 's-scroll-gate',
      isOpActive: () => true,
      getWindow: () => win,
      isLoading: () => loading,
      startLoading: () => {
        loading = true;
      },
      setLoading: (v) => {
        loading = v;
      },
      clearAutoTimer: () => undefined,
      failRefs,
      isJumpLocked: () => true,
      onJumpLockedPending: () => undefined,
      isJumpScrollPrefetchLocked: () => true,
      onJumpScrollPrefetchPending: () => undefined,
      getPageLimit: () => 10,
      fetchPage: async (fetchStart, limit) => ({ items: range(fetchStart, fetchStart + limit), total: 300, start: fetchStart }),
      onFetched: () => undefined,
      waitForIdle: async () => true,
      enqueueWindowUpdate: async (updater) => {
        const next = updater(win);
        if (next) win = next;
      },
      beforeApply: () => {
        beforeApplyCalls += 1;
      },
      onAppliedItems: () => undefined,
      isVisible: () => true,
      autoNextDelayMs: 260,
      autoErrorDelayMs: 900,
      queueAutoLoad: () => undefined,
      onSingleScrollRetry: () => undefined,
    });
    expect(win.start).toBe(40);

    // 3) 未加载目标补页期间（请求已在途后 isJumpLocked 才翻 true，但 isJumpScrollPrefetchLocked=false）：
    //    在途 trigger='scroll' 允许落地供跳转复用（对齐 Test M）；已在锁内则不新发起 scroll 预取
    let pagingJumpLocked = false;
    let releasePagingFetch!: () => void;
    const inFlightForPaging = runSessionOlderPageLoad({
      opts: { trigger: 'scroll' },
      sessionId: 's-scroll-gate',
      isOpActive: () => true,
      getWindow: () => win,
      isLoading: () => loading,
      startLoading: () => {
        loading = true;
      },
      setLoading: (v) => {
        loading = v;
      },
      clearAutoTimer: () => undefined,
      failRefs,
      isJumpLocked: () => pagingJumpLocked,
      onJumpLockedPending: () => undefined,
      isJumpScrollPrefetchLocked: () => false,
      onJumpScrollPrefetchPending: () => undefined,
      getPageLimit: () => 10,
      fetchPage: async (fetchStart, limit) => {
        await new Promise<void>((resolve) => {
          releasePagingFetch = resolve;
        });
        return { items: range(fetchStart, fetchStart + limit), total: 300, start: fetchStart };
      },
      onFetched: () => undefined,
      waitForIdle: async () => true,
      enqueueWindowUpdate: async (updater) => {
        const next = updater(win);
        if (next) win = next;
      },
      beforeApply: () => {
        beforeApplyCalls += 1;
      },
      onAppliedItems: () => undefined,
      isVisible: () => true,
      autoNextDelayMs: 260,
      autoErrorDelayMs: 900,
      queueAutoLoad: () => undefined,
      onSingleScrollRetry: () => undefined,
    });
    await Promise.resolve();
    pagingJumpLocked = true;
    releasePagingFetch();
    await inFlightForPaging;
    expect(win.start).toBe(30);

    // 已处于定位锁内时，不新发起被动 scroll 预取
    await runSessionOlderPageLoad({
      opts: { trigger: 'scroll' },
      sessionId: 's-scroll-gate',
      isOpActive: () => true,
      getWindow: () => win,
      isLoading: () => loading,
      startLoading: () => {
        loading = true;
      },
      setLoading: (v) => {
        loading = v;
      },
      clearAutoTimer: () => undefined,
      failRefs,
      isJumpLocked: () => true,
      onJumpLockedPending: () => undefined,
      isJumpScrollPrefetchLocked: () => false,
      onJumpScrollPrefetchPending: () => undefined,
      getPageLimit: () => 10,
      fetchPage: async (fetchStart, limit) => ({ items: range(fetchStart, fetchStart + limit), total: 300, start: fetchStart }),
      onFetched: () => undefined,
      waitForIdle: async () => true,
      enqueueWindowUpdate: async (updater) => {
        const next = updater(win);
        if (next) win = next;
      },
      beforeApply: () => {
        beforeApplyCalls += 1;
      },
      onAppliedItems: () => undefined,
      isVisible: () => true,
      autoNextDelayMs: 260,
      autoErrorDelayMs: 900,
      queueAutoLoad: () => undefined,
      onSingleScrollRetry: () => undefined,
    });
    expect(win.start).toBe(30);
  });

  it('runSessionOlderRangeLoad 等待空闲因定位锁中止时记录 pending 且不计失败', async () => {
    // 后台暖加载已收口为「仅补缺口」（auto 由 shouldAutoWarmOlder 在 fetch 前短路），
    // 故此处走仍然可达的手动整段补全路径验证同一条不变量。
    let win = windowFromTail('s-range-jump', 120, range(80, 120));
    let loading = false;
    let pendingCount = 0;
    const failRefs = { failStreakRef: { current: 0 }, cooldownUntilRef: { current: 0 } };
    await runSessionOlderRangeLoad({
      auto: false,
      sessionId: 's-range-jump',
      fullLoadMaxTotal: 300,
      fullLoadPage: 500,
      isOpActive: () => true,
      getWindow: () => win,
      isLoading: () => loading,
      startLoading: () => {
        loading = true;
      },
      setLoading: (v) => {
        loading = v;
      },
      clearAutoTimer: () => undefined,
      failRefs,
      isJumpLocked: () => true,
      onJumpLockedPending: () => {
        pendingCount += 1;
      },
      fetchRange: async () => ({ items: range(0, 80), total: 120, start: 0 }),
      waitForIdle: async () => false,
      enqueueWindowUpdate: async (updater) => {
        const next = updater(win);
        if (next) win = next;
      },
      beforeApply: () => undefined,
      onAppliedRange: () => undefined,
      isVisible: () => true,
      autoNextDelayMs: 260,
      autoErrorDelayMs: 900,
      queueAutoLoad: () => undefined,
    });
    expect(win.start).toBe(80);
    expect(pendingCount).toBe(1);
    expect(failRefs.failStreakRef.current).toBe(0);
  });

  it('patchWindowMessages 在带 gap 的窗口中原地替换 prefix 内的卡且不扰动 start / total / gap / 锚点与未改项引用', () => {
    const old1167: RemoteMessage = {
      kind: 'tool_call',
      id: '1167',
      turnId: 5,
      title: 'Subagent A',
      toolKind: 'other',
      status: 'in_progress',
      createdAt: 1167,
    };
    const old1168: RemoteMessage = { ...old1167, id: '1168', title: 'Subagent B', createdAt: 1168 };
    const old1169: RemoteMessage = { ...old1167, id: '1169', title: 'Subagent C', createdAt: 1169 };
    const untouched = msg('1170');
    const tailHead = msg('1176');
    const win = {
      sessionId: 's1',
      total: 1179,
      start: 1167,
      items: [old1167, old1168, old1169, untouched, msg('1171'), tailHead, msg('1177'), msg('1178')],
      gap: { start: 1172, end: 1176 },
    };
    const anchorBefore = olderPageAnchorId(win);

    // 无命中时原引用返回
    expect(patchWindowMessages(win, [msg('missing')])).toBe(win);

    const settled1167: RemoteMessage = { ...old1167, status: 'completed' };
    const settled1169: RemoteMessage = { ...old1169, status: 'completed' };
    const patched = patchWindowMessages(win, [settled1167, settled1169]);
    expect(patched.start).toBe(1167);
    expect(patched.total).toBe(1179);
    expect(patched.gap).toEqual({ start: 1172, end: 1176 });
    expect(olderPageAnchorId(patched)).toBe(anchorBefore);
    expect(patched.items.map((m) => m.id)).toEqual(win.items.map((m) => m.id));
    expect(patched.items[0]).toBe(settled1167);
    expect(patched.items[1]).toBe(old1168);
    expect(patched.items[2]).toBe(settled1169);
    expect(patched.items[3]).toBe(untouched);
  });

  it('collectMutableWindowIds 覆盖全类型可变消息与 overlayActiveIds，排除已定态消息且倒序截断上限', () => {
    const items: RemoteMessage[] = [
      { kind: 'tool_call', id: 'tc-done', turnId: 1, title: 'Read', toolKind: 'read', status: 'completed', createdAt: 1 },
      { kind: 'tool_call', id: 'tc-wave2', turnId: 1, title: 'Wave2', toolKind: 'other', status: 'completed', createdAt: 2 },
      { kind: 'tool_call', id: 'tc-live', turnId: 1, title: 'Sub', toolKind: 'other', status: 'in_progress', createdAt: 3 },
      {
        kind: 'tool_call',
        id: 'tc-fb',
        turnId: 1,
        title: 'FB',
        toolKind: 'other',
        status: 'in_progress',
        bgFallbackSettled: true,
        createdAt: 4,
      },
      { kind: 'text', id: 't-stream', turnId: 1, text: '...', streaming: true, createdAt: 5 },
      { kind: 'thinking', id: 'th-stream', turnId: 1, text: '...', streaming: true, createdAt: 6 },
      { kind: 'text', id: 'plan-open', turnId: 1, text: 'Plan', streaming: false, planDoc: true, createdAt: 7 },
      { kind: 'text', id: 'plan-done', turnId: 1, text: 'Plan', streaming: false, planDoc: true, planImplemented: true, createdAt: 8 },
      { kind: 'permission', id: 'perm-open', turnId: 1, requestId: 'r1', title: 'Allow', options: [], createdAt: 9 },
      { kind: 'permission', id: 'perm-done', turnId: 1, requestId: 'r2', title: 'Allow', options: [], answeredOptionId: 'ok', createdAt: 10 },
      { kind: 'ask_user', id: 'ask-open', turnId: 1, requestId: 'r3', question: 'Q', options: [], createdAt: 11 },
      { kind: 'ask_user', id: 'ask-done', turnId: 1, requestId: 'r4', question: 'Q', options: [], multiSelect: true, answeredOptionIds: ['a'], createdAt: 12 },
      { kind: 'error', id: 'err-retry', turnId: 1, message: '429', retry: { attempt: 1 }, createdAt: 13 },
      { kind: 'error', id: 'err-done', turnId: 1, message: '429', retry: { exhausted: true }, createdAt: 14 },
      {
        kind: 'user',
        id: 'race-open',
        turnId: 1,
        text: 'race',
        createdAt: 15,
        raceResult: { raceId: 'r1', prompt: 'p', finalPlan: 'f', version: 1, delivered: false, auditPassed: false, repairRound: 1 },
      },
      {
        kind: 'user',
        id: 'race-done',
        turnId: 1,
        text: 'race',
        createdAt: 16,
        raceResult: { raceId: 'r2', prompt: 'p', finalPlan: 'f', version: 1, delivered: true, auditPassed: true, repairRound: 0 },
      },
    ];
    const w = windowFromTail('s1', items.length, items);
    const ids = collectMutableWindowIds(w, new Set(['tc-wave2']));
    expect(ids).toEqual([
      'race-open',
      'err-retry',
      'ask-open',
      'perm-open',
      'plan-open',
      'th-stream',
      't-stream',
      'tc-fb',
      'tc-live',
      'tc-wave2',
    ]);
    // maxIds 倒序保留最新 N 条
    expect(collectMutableWindowIds(w, new Set(['tc-wave2']), 3)).toEqual(['race-open', 'err-retry', 'ask-open']);

    // mergeTailWithRefreshed 同时合并新尾与窗外刷新
    const merged = mergeTailWithRefreshed(
      w,
      items.length + 2,
      [msg('new-1'), msg('new-2')],
      [{ kind: 'tool_call', id: 'tc-live', turnId: 1, title: 'Sub', toolKind: 'other', status: 'completed', createdAt: 3 }],
    );
    expect(merged.items.find((m) => m.id === 'tc-live')).toMatchObject({ status: 'completed' });
    expect(merged.items.at(-1)?.id).toBe('new-2');
  });

  it('collectMutableWindowIds 支持 plan 卡、minStart 排除父种子，以及 tailHint / gap 前缀优先防饿死', () => {
    const items: RemoteMessage[] = [
      // 父种子（index 0..1）：不应被 Sidechat minStart=2 纳入
      { kind: 'tool_call', id: 'seed-live', turnId: 0, title: 'Seed', toolKind: 'other', status: 'in_progress', createdAt: 0 },
      { kind: 'text', id: 'seed-plan', turnId: 0, text: 'P', streaming: false, planDoc: true, createdAt: 1 },
      // 分支/前缀活跃卡（index 2..3）
      { kind: 'tool_call', id: 'prefix-sub', turnId: 1, title: 'Sub', toolKind: 'other', status: 'in_progress', createdAt: 2 },
      { kind: 'plan', id: 'prefix-plan', turnId: 1, entries: [{ content: 'a', status: 'pending', priority: 'high' }], createdAt: 3 },
      { kind: 'plan', id: 'session-plan', turnId: 0, sessionLevel: true, entries: [{ content: 'b', status: 'pending', priority: 'high' }], createdAt: 4 },
      // 尾窗突发 35 条可变项（index 5..39）
      ...Array.from({ length: 35 }, (_, i) => ({
        kind: 'tool_call' as const,
        id: `tail-live-${i}`,
        turnId: 2,
        title: `T${i}`,
        toolKind: 'other',
        status: 'in_progress' as const,
        createdAt: 10 + i,
      })),
    ];
    const w = windowFromTail('s1', items.length, items);

    // minStart=2 跳过种子；tailHint=35 保证 prefix-plan & prefix-sub 排在最前不被 35 条尾窗项饿死
    const ids = collectMutableWindowIds(w, undefined, 32, { minStart: 2, tailHint: 35 });
    expect(ids).toHaveLength(32);
    expect(ids.slice(0, 2)).toEqual(['prefix-plan', 'prefix-sub']);
    expect(ids).not.toContain('seed-live');
    expect(ids).not.toContain('seed-plan');
    expect(ids).not.toContain('session-plan');

    // 带 gap 窗口：落在 gap.start 之前的 prefix 可变项优先于尾窗，且覆盖 workflow / proposed / raceResult.reopened
    const gapPrefix: RemoteMessage[] = [
      { kind: 'tool_call', id: 'wf-active', turnId: 1, title: 'WF', toolKind: 'other', status: 'completed', workflow: { name: 'w', status: 'in_progress', phases: [], agentsTotal: 1, agentsDone: 0 }, createdAt: 1 },
      { kind: 'tool_call', id: 'tc-proposed', turnId: 1, title: 'Prop', toolKind: 'other', status: 'proposed', createdAt: 2 },
      {
        kind: 'user',
        id: 'race-reopened',
        turnId: 1,
        text: 'R',
        raceResult: {
          raceId: 'r1',
          prompt: 'P',
          finalPlan: 'Plan',
          version: 1,
          delivered: true,
          reopened: true,
          auditPassed: true,
          repairRound: 0,
        },
        createdAt: 3,
      },
      {
        kind: 'user',
        id: 'race-overridden',
        turnId: 1,
        text: 'R2',
        raceResult: {
          raceId: 'r2',
          prompt: 'P2',
          finalPlan: 'Plan2',
          version: 1,
          delivered: false,
          overridden: true,
          auditPassed: true,
          repairRound: 0,
        },
        createdAt: 4,
      },
    ];
    const gapTail: RemoteMessage[] = Array.from({ length: 34 }, (_, i) => ({
      kind: 'tool_call' as const,
      id: `gt-${i}`,
      turnId: 5,
      title: `GT${i}`,
      toolKind: 'other',
      status: 'in_progress' as const,
      createdAt: 100 + i,
    }));
    const gapWin: MessageWindow = {
      sessionId: 's-gap',
      start: 0,
      total: 50,
      items: [...gapPrefix, ...gapTail],
      gap: { start: 4, end: 16 },
    };
    const gapIds = collectMutableWindowIds(gapWin, undefined, 32);
    expect(gapIds).toHaveLength(32);
    expect(gapIds.slice(0, 3)).toEqual(['race-reopened', 'tc-proposed', 'wf-active']);
    expect(gapIds).not.toContain('race-overridden');
  });
});
