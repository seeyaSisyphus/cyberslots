/**
 * `olderPageAnchorId` —— 「向更早加载」一页的**锚点**口径。
 *
 * 锚点必须恰好是「紧随本页之后那条已知消息」，它的全局下标 = 本页起始 + 本页条数；
 * 取回的一页要靠它校验没被服务端前插顶偏（活跃回合里 messageFold 会把迟到正文
 * splice 到未应答提问卡之前，更早的下标整体右移而 total 同时变大）。
 *
 * 缺口窗口的数组布局是 `[prefix(start..gap.start), tail(gap.end..)]`，所以 tail 首条
 * 在数组里的下标是 **gap.start - start**，不是 gap.end - start。写成后者时：
 *  - gap 小于 tail 段长度 → 落在界内但指向 tail 里错位的一条 → 锚点永远对不上，
 *    「加载更早消息」对该缺口永久失效（且每 900ms 重试空转）；
 *  - gap 足够大 → 越界拿到 undefined → 退化成无锚点严格口径。
 * 本文件用**真实的 merge 函数**构造缺口（不手搓下标），因此能拦住约定本身写错。
 */
import { describe, expect, it } from 'vitest';

import type { RemoteMessage } from '../rpc/protocol';
import { emptyWindow, mergeGapWindow, mergeTailWindow, olderPageAnchorId, windowFromTail } from './messageWindow';

const msg = (i: number): RemoteMessage =>
  ({ kind: 'thinking', id: `m-${i}`, turnId: 1, text: `t-${i}`, streaming: false, createdAt: i }) as RemoteMessage;

const ALL = Array.from({ length: 1000 }, (_, i) => msg(i));

describe('olderPageAnchorId', () => {
  it('无缺口：锚点 = 窗口首条（全局下标 window.start）', () => {
    const w = windowFromTail('s', 1000, ALL.slice(480));
    expect(w.gap).toBeUndefined();
    expect(olderPageAnchorId(w)).toBe(ALL[480]!.id);
  });

  it('有缺口且 start=0：锚点 = 缺口之后 tail 段的首条（不是 tail 里错位的一条）', () => {
    // 先有一份「已加载 [0,100)」的窗口，再让一次尾部刷新把尾巴落在 480：
    // mergeTailWindow 于是记下缺口 {start:100, end:480}，数组布局 [prefix(100), tail(520)]
    const loaded = windowFromTail('s', 100, ALL.slice(0, 100));
    const w = mergeTailWindow(loaded, 1000, ALL.slice(480));
    expect(w.gap).toEqual({ start: 100, end: 480 });
    expect(w.start).toBe(0);
    // 缺口正下方那条的全局下标 = gap.end → 锚点必须是它。
    expect(olderPageAnchorId(w)).toBe(ALL[w.gap!.end]!.id);
    expect(olderPageAnchorId(w)).toBe(ALL[480]!.id);
    // 反证（防本用例变空转）：错误口径 `gap.end - start` 落在**界内**却指向 tail 里
    // 错位的一条 —— 正是最危险的子情形（不越界、不报错、只是永远对不上锚点）。
    const wrongIdx = w.gap!.end - w.start;
    expect(wrongIdx).toBeLessThan(w.items.length);
    expect(w.items[wrongIdx]!.id).not.toBe(ALL[w.gap!.end]!.id);
  });

  it('有缺口且 start>0：锚点口径不随 start 偏移而漂移', () => {
    // 窗口从 200 开始：[prefix(200..300) + tail(700..1000)]，缺口 {300,700}
    const base = windowFromTail('s', 300, ALL.slice(200, 300)); // start=200, items=ALL[200..300)
    const w = mergeTailWindow(base, 1000, ALL.slice(700));
    expect(w.gap).toEqual({ start: 300, end: 700 });
    expect(w.start).toBe(200);
    expect(olderPageAnchorId(w)).toBe(ALL[700]!.id);
    // 反证：错误口径 gap.end - start = 500 在 items.length=400 下**越界** → undefined
    //（那会退化成无锚点严格口径，把活跃回合里的取数打成恒失败）。
    const wrongIdx = w.gap!.end - w.start;
    expect(wrongIdx).toBeGreaterThanOrEqual(w.items.length);
    expect(w.items[wrongIdx]).toBeUndefined();
  });

  it('空隙极大（误算下标必越界）时同样取 tail 首条', () => {
    const loaded = windowFromTail('s', 100, ALL.slice(0, 100));
    const w = mergeTailWindow(loaded, 1000, ALL.slice(900));
    expect(w.gap).toEqual({ start: 100, end: 900 });
    expect(olderPageAnchorId(w)).toBe(ALL[900]!.id);
    expect(w.gap!.end - w.start).toBeGreaterThanOrEqual(w.items.length);
  });

  it('缺口被**部分**回填（gap 推进）后，锚点仍指向新的 gap.end', () => {
    // 这是最容易想错的一步：mergeGapWindow 把回填段插在 prefix 与旧 tail 之间，
    // 所以旧 tail 是**右移**的，不能靠「tail 位置不变」来论证锚点仍对。
    // 真正成立的理由：gap.start 不变 → 下标 gap.start-start 不变，而该位置在合并后
    // 恰好是新插入段的首条（= 全局下标 fetchedStart），而新 gap.end 正是 fetchedStart。
    const loaded = windowFromTail('s', 100, ALL.slice(0, 100));
    const w1 = mergeTailWindow(loaded, 1000, ALL.slice(480)); // gap {100,480}
    expect(olderPageAnchorId(w1)).toBe(ALL[480]!.id);
    // 回填缺口下半段 [330,480)
    const w2 = mergeGapWindow(w1, 330, ALL.slice(330, 480), 1000);
    expect(w2.gap).toEqual({ start: 100, end: 330 });
    expect(olderPageAnchorId(w2)).toBe(ALL[330]!.id);
    // 再回填 [200,330)
    const w3 = mergeGapWindow(w2, 200, ALL.slice(200, 330), 1000);
    expect(w3.gap).toEqual({ start: 100, end: 200 });
    expect(olderPageAnchorId(w3)).toBe(ALL[200]!.id);
    // 填平：切到「无缺口」分支，锚点变成窗口首条
    const w4 = mergeGapWindow(w3, 100, ALL.slice(100, 200), 1000);
    expect(w4.gap).toBeUndefined();
    expect(olderPageAnchorId(w4)).toBe(ALL[w4.start]!.id);
  });

  it('空窗口/无条目：返回 undefined（调用方据此退回严格口径，不得抛出）', () => {
    expect(olderPageAnchorId(emptyWindow('s'))).toBeUndefined();
  });
});
