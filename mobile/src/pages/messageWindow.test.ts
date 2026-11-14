import { describe, expect, it } from 'vitest';

import type { RemoteMessage } from '../rpc/protocol';
import {
  applyOlderSlice,
  canApplyOlderSlice,
  emptyWindow,
  hasOlderMessages,
  raceSeedHistory,
  mergeGapWindow,
  mergeOlderWindow,
  mergeTailWindow,
  olderPageAnchorId,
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
});
