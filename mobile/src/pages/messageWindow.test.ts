import { describe, expect, it } from 'vitest';

import type { RemoteMessage } from '../rpc/protocol';
import {
  applyOlderSlice,
  canApplyOlderSlice,
  clampOlderPageToMinStart,
  emptyWindow,
  hasOlderMessages,
  raceSeedHistory,
  mergeGapWindow,
  mergeOlderWindow,
  mergeTailWindow,
  olderPageAnchorId,
  runJumpOlderPaging,
  sliceMessagesAfterSeed,
  windowFromTail,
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
});
