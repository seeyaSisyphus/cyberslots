import { describe, expect, it } from 'vitest';

import {
  canEvictTailPinnedWindow,
  computeAnchorWindow,
  createInitialMountWindow,
  evictTailPinnedTop,
  placeholderHeightPx,
  PROGRESSIVE_EVICT_TRIGGER,
  PROGRESSIVE_INITIAL_TAIL,
  PROGRESSIVE_MAX_MOUNTED,
  resolveEffectiveWindow,
  stepPrefixWindow,
  stepSuffixWindow,
} from './messageListMountWindow';
import { MeasuredHeightIndex } from './messageListHeightMap';

describe('messageListMountWindow', () => {
  it('mounts only a centered window around an early search hit in a large history', () => {
    // 4000 items, tail targetStart = 3960, search hit at index 500
    const win = computeAnchorWindow(4000, 500, 3960);
    expect(win.start).toBe(480);
    expect(win.end).toBe(521);
    expect(win.end! - win.start).toBe(41);
  });

  it('snaps near-start hits to start=0 while keeping bottom truncated', () => {
    const win = computeAnchorWindow(200, 5, 160);
    expect(win.start).toBe(0);
    expect(win.end).toBe(40);
  });

  it('keeps normal tail window with leading context and no bottom truncation when hit is near the tail', () => {
    const win = computeAnchorWindow(200, 175, 160);
    expect(win.start).toBe(155);
    expect(win.end).toBeNull();
  });

  it('snaps near-end hits within edge tolerance to tail-pinned end=null while preserving leading context', () => {
    // 70 items, hit at index 42 => end=63, remaining=7 <= 12 => snap to end=null, start keeps 20 items above (22)
    const win = computeAnchorWindow(70, 42, 30);
    expect(win.start).toBe(22);
    expect(win.end).toBeNull();
  });

  it('lets search anchor win over hasRestoreRatio on initial entry', () => {
    const state = createInitialMountWindow({
      progressiveMount: true,
      sessionId: 's-long',
      hydrated: true,
      itemsLength: 500,
      targetStart: 460,
      hasRestoreRatio: true,
      highlightIndex: 100,
    });
    expect(state.start).toBe(80);
    expect(state.end).toBe(121);

    const eff = resolveEffectiveWindow({
      progressiveMount: true,
      sessionId: 's-long',
      hydrated: true,
      itemsLength: 500,
      targetStart: 460,
      lastPinnable: 498,
      hasRestoreRatio: true,
      highlightIndex: 100,
      mountState: state,
    });
    expect(eff.start).toBe(80);
    expect(eff.end).toBe(121);
    expect(eff.endPinned).toBe(false);
    expect(eff.anchored).toBe(true);
  });

  it('keeps anchored window stable after searchHighlight clears (highlightIndex=-1)', () => {
    const anchoredState = {
      sessionId: 's-long',
      hydrated: true,
      seeded: true,
      start: 80,
      end: 121,
    };
    const eff = resolveEffectiveWindow({
      progressiveMount: true,
      sessionId: 's-long',
      hydrated: true,
      itemsLength: 500,
      targetStart: 460,
      lastPinnable: 498,
      hasRestoreRatio: true,
      highlightIndex: -1,
      mountState: anchoredState,
    });
    expect(eff.start).toBe(80);
    expect(eff.end).toBe(121);
    expect(eff.endPinned).toBe(false);
  });

  it('recenters window cleanly when a second search hit lands outside the current window', () => {
    const anchoredState = {
      sessionId: 's-long',
      hydrated: true,
      seeded: true,
      start: 80,
      end: 121,
    };
    const eff = resolveEffectiveWindow({
      progressiveMount: true,
      sessionId: 's-long',
      hydrated: true,
      itemsLength: 500,
      targetStart: 460,
      lastPinnable: 498,
      hasRestoreRatio: false,
      highlightIndex: 300,
      mountState: anchoredState,
    });
    expect(eff.start).toBe(280);
    expect(eff.end).toBe(321);
    expect(eff.recentered).toBe(true);
  });

  it('preserves hasRestoreRatio full mount when there is no search highlight', () => {
    const state = createInitialMountWindow({
      progressiveMount: true,
      sessionId: 's-restore',
      hydrated: true,
      itemsLength: 100,
      targetStart: 100 - PROGRESSIVE_INITIAL_TAIL,
      hasRestoreRatio: true,
      highlightIndex: -1,
    });
    expect(state.start).toBe(0);
    expect(state.end).toBeNull();
  });

  it('caps placeholder height symmetrically', () => {
    expect(placeholderHeightPx(0)).toBe(0);
    expect(placeholderHeightPx(10)).toBe(640);
    expect(placeholderHeightPx(4000)).toBe(4800);
  });

  it('does not explode tail/anchored window into full mount when hasRestoreRatio is true after highlight clears or jumpToTail', () => {
    const tailState = {
      sessionId: 's-restore-long',
      hydrated: true,
      seeded: true,
      start: 3960,
      end: null,
    };
    const eff = resolveEffectiveWindow({
      progressiveMount: true,
      sessionId: 's-restore-long',
      hydrated: true,
      itemsLength: 4000,
      targetStart: 3960,
      lastPinnable: 3995,
      hasRestoreRatio: true,
      highlightIndex: -1,
      mountState: tailState,
    });
    expect(eff.start).toBe(3960);
    expect(eff.end).toBe(4000);
    expect(eff.endPinned).toBe(true);
  });

  it('preserves lastPinnable (Contract 908) when undoToMessage truncates below mountState.start', () => {
    const eff = resolveEffectiveWindow({
      progressiveMount: true,
      sessionId: 's-undo',
      hydrated: true,
      itemsLength: 58,
      targetStart: 10,
      lastPinnable: 10,
      hasRestoreRatio: false,
      highlightIndex: -1,
      mountState: { sessionId: 's-undo', hydrated: true, seeded: true, start: 60, end: null },
    });
    expect(eff.start).toBe(10);
    expect(eff.end).toBe(58);
  });

  it('keeps leading context above target when highlight hits at targetStart boundary', () => {
    const win = computeAnchorWindow(4000, 3960, 3960);
    expect(win.start).toBe(3940);
    expect(win.end).toBeNull();
  });

  it('opens a bounded anchor window for restoreAnchorIndex instead of full mount, while searchHighlight still wins', () => {
    const state = createInitialMountWindow({
      progressiveMount: true,
      sessionId: 's-anchor-restore',
      hydrated: true,
      itemsLength: 4000,
      targetStart: 3960,
      hasRestoreRatio: true,
      restoreAnchorIndex: 1200,
      highlightIndex: -1,
    });
    expect(state.start).toBe(1180);
    expect(state.end).toBe(1221);

    const searchWins = createInitialMountWindow({
      progressiveMount: true,
      sessionId: 's-anchor-restore',
      hydrated: true,
      itemsLength: 4000,
      targetStart: 3960,
      hasRestoreRatio: true,
      restoreAnchorIndex: 1200,
      highlightIndex: 400,
    });
    expect(searchWins.start).toBe(380);
    expect(searchWins.end).toBe(421);
  });

  it('enforces bounded bidirectional recycling with hysteresis and selection protection', () => {
    // 向上连续扩展：超过 PROGRESSIVE_EVICT_TRIGGER 后从底部回收至 PROGRESSIVE_MAX_MOUNTED
    let start = 2000;
    let end: number | null = 2040;
    for (let i = 0; i < 20; i += 1) {
      const next = stepPrefixWindow(start, end, 4000, 12);
      start = next.start;
      end = next.end;
      const mounted = (end ?? 4000) - start;
      expect(mounted).toBeLessThanOrEqual(PROGRESSIVE_EVICT_TRIGGER);
    }
    expect(end).not.toBeNull();
    expect(end! - start).toBeLessThanOrEqual(PROGRESSIVE_EVICT_TRIGGER);

    // 向下连续扩展：超过 PROGRESSIVE_EVICT_TRIGGER 后从顶部回收至 PROGRESSIVE_MAX_MOUNTED
    for (let i = 0; i < 20; i += 1) {
      const next = stepSuffixWindow(start, end, 4000, 12);
      start = next.start;
      end = next.end;
      const mounted = (end ?? 4000) - start;
      expect(mounted).toBeLessThanOrEqual(PROGRESSIVE_EVICT_TRIGGER);
    }
    expect(start).toBeGreaterThan(1760);

    // 选区保护：protectedMax 在底部时不得把受保护项回收掉
    const kept = stepPrefixWindow(1000, 1110, 4000, 20, { protectedMax: 1105 });
    expect(kept.end!).toBeGreaterThanOrEqual(1106);

    // 实测高度表解除 4800px 封顶并带 2px 滞回
    const heights = new MeasuredHeightIndex();
    expect(heights.record('m:0', 120)).toBe(true);
    expect(heights.record('m:0', 121)).toBe(false); // 1px < 2px hysteresis
    expect(heights.record('m:0', 140)).toBe(true);
    const items = Array.from({ length: 200 }, (_, i) => ({
      type: 'msg' as const,
      msg: { id: `${i}`, kind: 'text', turnId: i + 1 },
    }));
    expect(heights.estimateRangePx(items, 0, 200)).toBeGreaterThan(4800);
    expect(PROGRESSIVE_MAX_MOUNTED).toBeLessThan(PROGRESSIVE_EVICT_TRIGGER);
  });

  it('recycles top items when tail-pinned window grows past trigger (40 -> 112+) while honoring protectedMin', () => {
    let start = 60;
    let itemsLength = 100; // 初始尾挂 40 项（end === null）
    for (let k = 0; k < 200; k += 1) {
      itemsLength += 1;
      const next = evictTailPinnedTop(start, null, itemsLength);
      start = next.start;
      expect(itemsLength - start).toBeLessThanOrEqual(PROGRESSIVE_EVICT_TRIGGER);
    }
    expect(start).toBeGreaterThanOrEqual(itemsLength - PROGRESSIVE_EVICT_TRIGGER);
    expect(itemsLength - start).toBeLessThanOrEqual(PROGRESSIVE_EVICT_TRIGGER);

    // 选区/视口保护：protectedMin 靠前时绝不回收受保护项
    const guarded = evictTailPinnedTop(60, null, 200, { protectedMin: 80 });
    expect(guarded.evictedTop).toBe(true);
    expect(guarded.start).toBe(80);
  });

  it('never tail-evicts while a restore-ratio full mount is in effect', () => {
    const base = {
      progressiveMount: true,
      hydrated: true,
      jumpSettling: false,
      shouldLoadPrefix: false,
      endPinned: true,
      itemsLength: 200,
      effectiveStart: 0,
    };
    // 比例恢复全挂：200 项整挂，超触发上限也不得回收，保证首帧 scrollHeight 完整。
    expect(canEvictTailPinnedWindow({ ...base, hasRestoreRatio: true })).toBe(false);
    expect(canEvictTailPinnedWindow({ ...base, hasRestoreRatio: false })).toBe(true);
  });
});
