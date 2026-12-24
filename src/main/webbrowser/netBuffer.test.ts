/**
 * netBuffer 契约（网络缓冲淘汰）：
 *   1. 超条目上限：丢**最旧**（先入先出），并回报被丢 id 供调用方清附属登记；
 *   2. 超正文预算：**只丢正文**、条目保留（保存"确实发过这条请求"），被丢正文标记 bodyTruncated；
 *   3. 正文按**最旧优先**丢（新的先留着），且只在超预算时才动；
 *   4. 未超预算时零副作用（不复制、不改 body）；
 *   5. 正文总量按**真实 UTF-8 字节**记账（Buffer.byteLength），中文/emoji 不会
 *      按 UTF-16 码元被低估而突破预算。
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';

import {
  appendBodyLine, applyPostData, applyResponseBody, BoundedStreamRing, ByteWatermarkGate,
  clearResponseBody, dropNetBodiesWhere, GLOBAL_TRIM_STEP_BYTES, NetLogIndex,
  POST_DATA_MAX, redactAndCapText, trimNetBuffer, trimUtf8TailSafe,
  type NetBudgetEntry,
} from './netBuffer';

const e = (id: string, body?: string): NetBudgetEntry => ({ id, body });

describe('trimNetBuffer · 条目上限', () => {
  it('超上限丢最旧，并按 FIFO 顺序回报被丢 id', () => {
    const entries = [e('a', 'xx'), e('b', 'yy'), e('c')];
    const r = trimNetBuffer(entries, 4, 2, 1_000);
    expect(r.evicted).toEqual(['a']);
    expect(entries.map((x) => x.id)).toEqual(['b', 'c']);
    expect(r.bodyBytes).toBe(2); // a 的正文随之从计数里扣掉
  });

  it('未超上限：不动任何条目、不改计数', () => {
    const entries = [e('a', 'xx'), e('b', 'yy')];
    const r = trimNetBuffer(entries, 4, 10, 1_000);
    expect(r.evicted).toEqual([]);
    expect(r.bodyBytes).toBe(4);
    expect(entries[0]?.body).toBe('xx');
  });
});

describe('trimNetBuffer · 正文预算', () => {
  it('超预算只丢正文、条目保留，且标记已截断（够用即止，不多丢）', () => {
    const entries = [e('a', '12345678'), e('b', 'abcdefgh'), e('c', 'xy')];
    const r = trimNetBuffer(entries, 18, 10, 10);
    expect(r.evicted).toEqual([]);              // 条目一条不丢
    expect(entries.map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(entries[0]?.body).toBeUndefined();   // 最旧的正文先丢
    expect(entries[0]?.bodyTruncated).toBe(true);
    expect(entries[0]?.bodyDropReason).toBe('tab-budget');
    expect(entries[0]?.bodyDropBudgetBytes).toBe(10);
    expect(entries[1]?.body).toBe('abcdefgh');  // 丢到 ≤ 预算即止（10 ≤ 10），不动更新的
    expect(entries[2]?.body).toBe('xy');
    expect(r.bodyBytes).toBe(10);
  });

  it('预算更紧时继续往新的丢（仍按最旧优先）', () => {
    const entries = [e('a', '12345678'), e('b', 'abcdefgh'), e('c', 'xy')];
    const r = trimNetBuffer(entries, 18, 10, 4);
    expect(entries[0]?.body).toBeUndefined();
    expect(entries[1]?.body).toBeUndefined();
    expect(entries[2]?.body).toBe('xy');        // 最新的始终最后被牺牲
    expect(r.bodyBytes).toBe(2);
  });

  it('刚好等于预算：不动（边界不误伤）', () => {
    const entries = [e('a', '12345678'), e('b', 'abcdefgh')];
    const r = trimNetBuffer(entries, 16, 10, 16);
    expect(entries.every((x) => x.body !== undefined)).toBe(true);
    expect(r.bodyBytes).toBe(16);
  });

  it('无正文的条目跳过（不消耗预算、不被标记）', () => {
    const entries = [e('a'), e('b', '1234'), e('c')];
    const r = trimNetBuffer(entries, 4, 10, 2);
    expect(entries[1]?.body).toBeUndefined();
    expect(entries[1]?.bodyTruncated).toBe(true);
    expect(entries[0]?.bodyTruncated).toBeUndefined();
    expect(r.bodyBytes).toBe(0);
  });

  it('计数为负时收敛到 0（防御外部记账漂移）', () => {
    const r = trimNetBuffer([], -5, 10, 10);
    expect(r.bodyBytes).toBe(0);
  });
});

describe('appendBodyLine · 流式正文记账', () => {
  it('追加即记账：总量增量 == 正文增量（含换行）', () => {
    const e = { id: 'w1' } as { id: string; body?: string; bodyTruncated?: boolean };
    let total = 0;
    total = appendBodyLine(e, 'hello', total, 1024);
    expect(e.body).toBe('hello\n');
    expect(total).toBe(6);
    total = appendBodyLine(e, 'world', total, 1024);
    expect(total).toBe(12);
    expect(total).toBe(e.body?.length);
  });

  it('单条超上限滑出旧内容时，滑出量如实从总量扣（否则预算被永久高估）', () => {
    const e = { id: 'w1' } as { id: string; body?: string; bodyTruncated?: boolean };
    let total = 0;
    total = appendBodyLine(e, 'x'.repeat(20), total, 10);
    expect(e.body?.length).toBe(10);
    expect(e.bodyTruncated).toBe(true);
    expect(total).toBe(10); // 不是 21：滑出的 11 字节没有再被计入
    total = appendBodyLine(e, 'y'.repeat(20), total, 10);
    expect(total).toBe(10);
    expect(total).toBe(e.body?.length);
  });
});

describe('applyResponseBody · 异步取体回填的守卫内建', () => {
  it('条目仍在缓冲里：写入正文并如实记账', () => {
    const e = { id: 'x1' } as { id: string; body?: string; bodyTruncated?: boolean };
    const total = applyResponseBody(e, 'abcdef', 0, 4, true);
    expect(e.body).toBe('abcd');
    expect(e.bodyTruncated).toBe(true); // 超单条上限（65536）时截断；此处 maxLen=4 演示
    expect(total).toBe(4);
  });

  it('条目已不在缓冲里（淘汰/清空）：一个字节都不动、总量原样返回', () => {
    const e = { id: 'x1', body: 'old' } as { id: string; body?: string; bodyTruncated?: boolean };
    const total = applyResponseBody(e, 'newbody', 123, 65536, false);
    expect(e.body).toBe('old');       // 不写
    expect(total).toBe(123);          // 不改记账 —— 否则陈旧字节没有条目可扣，永久虚高
  });
});

describe('applyPostData · 异步取请求体回填的守卫内建', () => {
  // 变异点：删掉 `stillBuffered` 守卫 → 第 2 例红（返回 true 且写入已淘汰条目）；
  // 删掉 `typeof postData === 'string'` 判断 → 第 3 例红（undefined 被当正文写入）；
  // 删掉 slice(0, POST_DATA_MAX) → 第 1 例的超长断言红。
  it('条目仍在缓冲里：写入并按单条上限截断，返回 true（调用方据此推送）', () => {
    const e = { id: 'p1' } as { id: string; postData?: string };
    const long = 'x'.repeat(POST_DATA_MAX + 100);
    expect(applyPostData(e, long, true)).toBe(true);
    expect(e.postData).toHaveLength(POST_DATA_MAX);
  });

  it('条目已不在缓冲里（淘汰/清空）：返回 false 且绝不写（否则推幽灵更新）', () => {
    const e = { id: 'p1', postData: 'old' } as { id: string; postData?: string };
    expect(applyPostData(e, 'new', false)).toBe(false);
    expect(e.postData).toBe('old');
  });

  it('没有 postData：返回 false 且不写', () => {
    const e = { id: 'p1' } as { id: string; postData?: string };
    expect(applyPostData(e, undefined, true)).toBe(false);
    expect(e.postData).toBeUndefined();
  });
});


describe('clearResponseBody · 清正文同步扣账', () => {
  it('清空正文时从总量扣掉旧长度，重定向后续正文不再被误判超预算', () => {
    const entry = e('a', '12345678');
    const afterClear = clearResponseBody(entry, 8);
    expect(entry.body).toBeUndefined();
    expect(entry.bodyTruncated).toBeUndefined();
    expect(afterClear).toBe(0);
    // 后续新正文按剩余预算正常入账（不是被旧字节顶爆）
    const afterNew = applyResponseBody(entry, 'new-body', afterClear, 100, true);
    expect(entry.body).toBe('new-body');
    expect(afterNew).toBe(8);
  });
});

describe('UTF-8 字节账（中文 / emoji 不按 UTF-16 码元计数）', () => {
  // 变异点：任何一处把 Buffer.byteLength 改回 `.length` → 下面带中文/emoji 的
  // 记账与预算断言全部红（ASCII 用例看不出差别，所以必须有多字节样本）。

  it('appendBodyLine：中文按 3 字节、emoji 按 4 字节入账', () => {
    const entry = { id: 'u1' } as { id: string; body?: string; bodyTruncated?: boolean };
    let total = appendBodyLine(entry, '中文', 0, 1024);
    expect(entry.body).toBe('中文\n');
    expect(total).toBe(7); // 3+3+1，而不是 '中文\n'.length === 3
    total = appendBodyLine(entry, '😀', total, 1024);
    expect(entry.body).toBe('中文\n😀\n');
    expect(total).toBe(12); // 7 + 4 + 1
    expect(total).toBe(Buffer.byteLength(entry.body!, 'utf8'));
    expect(total).toBeGreaterThan(entry.body!.length);
  });

  it('appendBodyLine 滑动旧内容：按字节扣减滑出量（不虚高）', () => {
    const entry = { id: 'u1' } as { id: string; body?: string; bodyTruncated?: boolean };
    // '中文中文\n' 5 码元 13 字节 → maxLen=4 滑出 1 个中文字符（3 字节），剩 '文中文\n' = 10 字节
    let total = appendBodyLine(entry, '中文中文', 0, 4);
    expect(entry.body).toBe('文中文\n');
    expect(entry.bodyTruncated).toBe(true);
    expect(total).toBe(10);
    // 旧正文 10 字节 → '文中文\n😀\n' 7 码元 15 字节，maxLen=4 滑出前 3 码元（9 字节），
    // 剩 '\n😀\n' = 6 字节：total = 10 - 10 + 6
    total = appendBodyLine(entry, '😀', total, 4);
    expect(entry.body).toBe('\n😀\n');
    expect(total).toBe(6);
    expect(total).toBe(Buffer.byteLength(entry.body!, 'utf8'));
  });

  it('applyResponseBody：替换旧正文时按字节差值记账', () => {
    const entry = { id: 'u1', body: '😀' } as { id: string; body?: string; bodyTruncated?: boolean };
    // 旧正文 '😀' 4 字节（2 码元）→ 新正文 '中文中文' 12 字节（4 码元）；
    // prevTotal=4 时按字节应为 4-4+12=12，按 .length 会算成 4-2+4=6。
    const total = applyResponseBody(entry, '中文中文', 4, 4, true);
    expect(entry.body).toBe('中文中文');
    expect(total).toBe(12);
  });

  it('clearResponseBody：中文正文按字节扣净（不留虚高）', () => {
    const entry = e('a', '中文中文'); // 12 字节
    expect(clearResponseBody(entry, 12)).toBe(0);
  });

  it('trimNetBuffer：超预算判定按字节（8 个中文 = 24 字节）', () => {
    const entries = [e('a', '中文中文中文中文'), e('b', 'abcd')];
    const r = trimNetBuffer(entries, 28, 10, 8);
    expect(entries[0]?.body).toBeUndefined(); // 按 .length 会误判 8 ≤ 8 而不丢
    expect(entries[0]?.bodyTruncated).toBe(true);
    expect(entries[1]?.body).toBe('abcd');
    expect(r.bodyBytes).toBe(4);
  });

  it('trimNetBuffer 条目上限淘汰：emoji 正文按字节扣净（无残余）', () => {
    const entries = [e('a', '😀😀'), e('b', 'x')]; // 8 + 1 字节
    const r = trimNetBuffer(entries, 9, 1, 1_000);
    expect(r.evicted).toEqual(['a']);
    expect(r.bodyBytes).toBe(1);
  });
});

describe('父串剥离与按条件释放正文', () => {
  it('redactAndCapText：2MB 载荷仍触发掩码且结果长度不超过上限', () => {
    const huge = `${'a'.repeat(60_000)}{"token":"SECRET_NEAR_EDGE"}${'b'.repeat(2_000_000)}`;
    const res = redactAndCapText(huge, 65_536);
    expect(res.truncated).toBe(true);
    expect(res.text.length).toBeLessThanOrEqual(65_536);
    expect(res.text).not.toContain('SECRET_NEAR_EDGE');
  });

  it('dropNetBodiesWhere：只清理命中条目的正文并按 UTF-8 字节扣净（保留条目元数据）', () => {
    const entries = [e('a', '中文'), e('b', '😀'), e('c', 'keep')]; // 6 + 4 + 4 = 14
    const res = dropNetBodiesWhere(entries, 14, (x) => x.id !== 'c', 'old-document');
    expect(res).toEqual({ bodyBytes: 4, droppedCount: 2, reclaimedBytes: 10 });
    expect(entries[0]?.body).toBeUndefined();
    expect(entries[0]?.bodyTruncated).toBe(true);
    expect(entries[0]?.bodyDropReason).toBe('old-document');
    expect(entries[1]?.body).toBeUndefined();
    expect(entries[1]?.bodyTruncated).toBe(true);
    expect(entries[1]?.bodyDropReason).toBe('old-document');
    expect(entries[2]?.body).toBe('keep');
    expect(entries[2]?.bodyTruncated).toBeUndefined();
  });

  it('applyResponseBody / appendBodyLine 在真实 --expose-gc V8 堆下释放 SlicedString 父串引用', () => {
    const bundled = buildSync({
      stdin: {
        contents: `
          import v8 from 'node:v8';
          import { applyResponseBody, appendBodyLine } from './src/main/webbrowser/netBuffer.ts';
          const kept = [];
          for (let i = 0; i < 60; i++) {
            const big = (String(i % 10) + 'X').repeat(1_000_000);
            const e1 = { id: 'r' + i };
            applyResponseBody(e1, big, 0, 65_536, true);
            kept.push(e1);
            const e2 = { id: 's' + i };
            appendBodyLine(e2, big, 0, 65_536);
            kept.push(e2);
          }
          global.gc();
          global.gc();
          const lo = v8.getHeapSpaceStatistics().find((s) => s.space_name === 'large_object_space')?.space_used_size ?? 0;
          process.stdout.write(JSON.stringify({
            heapMb: process.memoryUsage().heapUsed / 1048576,
            loMb: lo / 1048576,
            n: kept.length,
          }));
        `,
        resolveDir: process.cwd(),
        loader: 'ts',
      },
      bundle: true,
      platform: 'node',
      format: 'esm',
      write: false,
      alias: { '@shared': resolve(process.cwd(), 'src/shared') },
    });
    const raw = execFileSync(process.execPath, ['--expose-gc', '--input-type=module'], {
      input: bundled.outputFiles[0]!.text,
      encoding: 'utf8',
    });
    const stats = JSON.parse(raw) as { heapMb: number; loMb: number; n: number };
    expect(stats.n).toBe(120);
    expect(stats.loMb).toBeLessThan(20);
    expect(stats.heapMb).toBeLessThan(45);
  });
});

describe('trimUtf8TailSafe', () => {
  it('按 UTF-8 字节截断且不劈开多字节中文与代理对 emoji', () => {
    expect(trimUtf8TailSafe('中文a', 3)).toBe('a');
    expect(trimUtf8TailSafe('中文中文', 10)).toBe('文中文');
    expect(trimUtf8TailSafe('a😀', 3)).toBe('');
    expect(trimUtf8TailSafe('a😀', 4)).toBe('😀');
    expect(trimUtf8TailSafe('hello', 0)).toBe('');
    expect(trimUtf8TailSafe('', 16)).toBe('');
  });
});

describe('BoundedStreamRing · 环形缓冲与延迟物化', () => {
  it('push 与淘汰保持 FIFO 顺序、增量字节账精确、不触发 Array.shift', () => {
    const ring = new BoundedStreamRing<string>({ maxBytes: 10, maxFrames: 3 });
    expect(ring.push('abc')).toEqual({ bytes: 3, itemTruncated: false, evictedFrames: 0, evictedBytes: 0, dropped: false });
    expect(ring.push('defg')).toEqual({ bytes: 4, itemTruncated: false, evictedFrames: 0, evictedBytes: 0, dropped: false });
    expect(ring.push('hi')).toEqual({ bytes: 2, itemTruncated: false, evictedFrames: 0, evictedBytes: 0, dropped: false });
    expect(ring.length).toBe(3);
    expect(ring.bytes).toBe(9);
    expect(ring.droppedCount).toBe(0);
    expect(ring.truncated).toBe(false);

    // maxFrames=3 满 -> 淘汰 'abc'（3B），再装 'j'（1B） => ['defg', 'hi', 'j'] (7B)
    expect(ring.push('j')).toEqual({ bytes: 1, itemTruncated: false, evictedFrames: 1, evictedBytes: 3, dropped: false });
    expect(ring.toArray()).toEqual(['defg', 'hi', 'j']);
    expect(ring.bytes).toBe(7);
    expect(ring.droppedCount).toBe(1);
    expect(ring.truncated).toBe(true);

    // maxBytes=10 超出（7+6=13 > 10）-> 仅淘汰 'defg'(4B)，剩 ['hi', 'j', '123456'](9B)
    const r = ring.push('123456');
    expect(r).toEqual({ bytes: 6, itemTruncated: false, evictedFrames: 1, evictedBytes: 4, dropped: false });
    expect(ring.toArray()).toEqual(['hi', 'j', '123456']);
    expect(ring.bytes).toBe(9);
    expect(ring.droppedCount).toBe(2);

    // 再推 8B（9+8=17 > 10）-> 淘汰 'hi'(2B)、'j'(1B)、'123456'(6B)，剩 ['12345678'](8B)
    const r2 = ring.push('12345678');
    expect(r2).toEqual({ bytes: 8, itemTruncated: false, evictedFrames: 3, evictedBytes: 9, dropped: false });
    expect(ring.toArray()).toEqual(['12345678']);
    expect(ring.bytes).toBe(8);
    expect(ring.droppedCount).toBe(5);
  });

  it('单帧超 maxBytes 执行硬截断（UTF-8 代理对安全）且维持 bytes <= maxBytes', () => {
    const ring = new BoundedStreamRing<string>({ maxBytes: 10 });
    const r = ring.push('中文中文中文'); // 18B -> 截尾得 '文中文'(9B)
    expect(r.itemTruncated).toBe(true);
    expect(r.dropped).toBe(false);
    expect(r.bytes).toBe(9);
    expect(ring.bytes).toBe(9);
    expect(ring.bytes).toBeLessThanOrEqual(10);
    expect(ring.materialize()).toBe('文中文');
    expect(ring.truncated).toBe(true);
  });

  it('延迟物化：transform 仅在 materialize/readWindow 时对存活窗口帧执行', () => {
    const seen: string[] = [];
    const ring = new BoundedStreamRing<string>({ maxBytes: 100, maxFrames: 3 });
    ring.push('secret-1');
    ring.push('secret-2');
    ring.push('ok-3');
    ring.push('ok-4');
    // 尚未物化：transform 完全未执行
    expect(seen).toEqual([]);

    const win = ring.readWindow({
      from: 'tail',
      limit: 2,
      transform: (raw) => {
        seen.push(raw);
        return raw.toUpperCase();
      },
    });
    // 只转换了窗口内最后 2 帧（按时间正序），secret-1（已淘汰）与 secret-2（窗口外）都没碰
    expect(seen).toEqual(['ok-3', 'ok-4']);
    expect(win).toEqual({
      text: 'OK-3\nOK-4',
      frameCount: 2,
      totalFrames: 3,
      droppedCount: 1,
      truncated: true,
      bytes: Buffer.byteLength('secret-2ok-3ok-4', 'utf8'),
    });

    const full = ring.materialize({ trailingSeparator: true, separator: '|' });
    expect(full).toBe('secret-2|ok-3|ok-4|');
  });

  it('自定义对象帧（byteSize + truncate）与超限无 truncate 安全丢弃', () => {
    const truncRing = new BoundedStreamRing<{ payload: string }>({
      maxBytes: 5,
      byteSize: (x) => Buffer.byteLength(x.payload, 'utf8'),
      truncate: (x, limit) => ({ payload: trimUtf8TailSafe(x.payload, limit) }),
    });
    expect(truncRing.push({ payload: '12345678' })).toMatchObject({ bytes: 5, itemTruncated: true, dropped: false });
    expect(truncRing.materialize({ transform: (x) => x.payload })).toBe('45678');

    const dropRing = new BoundedStreamRing<{ payload: string }>({
      maxBytes: 4,
      byteSize: (x) => x.payload.length,
    });
    expect(dropRing.push({ payload: '12345' })).toEqual({
      bytes: 0,
      itemTruncated: false,
      evictedFrames: 1,
      evictedBytes: 0,
      dropped: true,
    });
    expect(dropRing.length).toBe(0);
    expect(dropRing.droppedCount).toBe(1);
    expect(dropRing.truncated).toBe(true);
  });

  it('高频扩容/回绕/clear 保持字节账与顺序完全一致', () => {
    const ring = new BoundedStreamRing<string>({ maxBytes: 1024 * 1024, maxFrames: 100 });
    for (let i = 0; i < 5_000; i += 1) ring.push(`f${i}`);
    expect(ring.length).toBe(100);
    expect(ring.droppedCount).toBe(4_900);
    const items = ring.toArray();
    expect(items[0]).toBe('f4900');
    expect(items[99]).toBe('f4999');
    expect(ring.bytes).toBe(items.reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0));

    ring.clear();
    expect(ring.length).toBe(0);
    expect(ring.bytes).toBe(0);
    expect(ring.droppedCount).toBe(0);
    expect(ring.truncated).toBe(false);
    expect(ring.toArray()).toEqual([]);
  });

  it('maxBytes=0 或 maxFrames=0 时安全丢弃；负数抛出 RangeError', () => {
    const zero = new BoundedStreamRing<string>({ maxBytes: 0 });
    expect(zero.push('x').dropped).toBe(true);
    expect(zero.length).toBe(0);
    const zeroFrames = new BoundedStreamRing<string>({ maxBytes: 100, maxFrames: 0 });
    expect(zeroFrames.push('x').dropped).toBe(true);
    expect(() => new BoundedStreamRing<string>({ maxBytes: -1 })).toThrow(RangeError);
    expect(() => new BoundedStreamRing<string>({ maxBytes: 10, maxFrames: -1 })).toThrow(RangeError);
  });

  it('扩容超过 256 槽位后大量淘汰会触发缩容，且顺序/字节账与后续回绕保持一致', () => {
    const ring = new BoundedStreamRing<string>({ maxBytes: 1024 });
    for (let i = 0; i < 400; i += 1) ring.push('a');
    const slotLen = () => (ring as unknown as { slots: unknown[] }).slots.length;
    expect(slotLen()).toBe(512);
    expect(ring.length).toBe(400);
    expect(ring.bytes).toBe(400);

    // 推入 1000B 大帧：仅需淘汰 376 帧（留 24 帧 'a' + big = 25 帧 / 1024B）；
    // 512 > 256 且 25*4=100 <= 512 -> 缩容至 256，顺序与字节账保持精确
    const big = 'Z'.repeat(1000);
    expect(ring.push(big)).toEqual({
      bytes: 1000,
      itemTruncated: false,
      evictedFrames: 376,
      evictedBytes: 376,
      dropped: false,
    });
    expect(slotLen()).toBe(256);
    expect(ring.length).toBe(25);
    expect(ring.bytes).toBe(1024);
    expect(ring.toArray()).toEqual([...Array(24).fill('a'), big]);

    // 缩容后继续写入 6B（需淘汰 6 帧 'a'），再推 1020B 触发清光旧帧
    expect(ring.push('tail-1')).toMatchObject({ evictedFrames: 6, evictedBytes: 6, bytes: 6 });
    expect(ring.length).toBe(20);
    expect(ring.bytes).toBe(1024);
    expect(ring.push('W'.repeat(1020))).toMatchObject({ evictedFrames: 20, evictedBytes: 1024, bytes: 1020 });
    expect(ring.toArray()).toEqual(['W'.repeat(1020)]);
    expect(ring.bytes).toBe(1020);
    expect(ring.droppedCount).toBe(402);
  });

  it('readWindow 支持 from: head 搭配 offset 与 limit，且仅转换命中窗口帧', () => {
    const ring = new BoundedStreamRing<string>({ maxBytes: 200 });
    for (let i = 0; i < 5; i += 1) ring.push(`f${i}`);
    const seen: string[] = [];
    const win = ring.readWindow({
      from: 'head',
      offset: 1,
      limit: 2,
      transform: (raw) => {
        seen.push(raw);
        return raw.toUpperCase();
      },
    });
    expect(seen).toEqual(['f1', 'f2']);
    expect(win).toEqual({
      text: 'F1\nF2',
      frameCount: 2,
      totalFrames: 5,
      droppedCount: 0,
      truncated: true,
      bytes: 10,
    });

    // 边界：offset 越界 / limit=0 返回空文本且 truncated=true（环非空），transform 零调用
    const seenEdge: string[] = [];
    expect(
      ring.readWindow({ from: 'head', offset: 5, limit: 2, transform: (r) => (seenEdge.push(r), r) }),
    ).toEqual({
      text: '',
      frameCount: 0,
      totalFrames: 5,
      droppedCount: 0,
      truncated: true,
      bytes: 10,
    });
    expect(
      ring.readWindow({ from: 'head', offset: 0, limit: 0, transform: (r) => (seenEdge.push(r), r) }),
    ).toEqual({
      text: '',
      frameCount: 0,
      totalFrames: 5,
      droppedCount: 0,
      truncated: true,
      bytes: 10,
    });
    expect(seenEdge).toEqual([]);
  });
});

describe('NetLogIndex · 数组与 Map 严格同步 O(1) 索引', () => {
  it('push/replace/evict/delete/clear 全程保持 ordered 与 Map 严格一致', () => {
    const index = new NetLogIndex<{ id: string; tag: string }>({ maxEntries: 3 });
    expect(index.push({ id: 'a', tag: '1' })).toEqual({ evicted: [], replaced: false });
    expect(index.push({ id: 'b', tag: '2' })).toEqual({ evicted: [], replaced: false });
    expect(index.push({ id: 'c', tag: '3' })).toEqual({ evicted: [], replaced: false });
    expect(index.getById('b')?.tag).toBe('2');

    // 同 id 覆盖：原地替换、不增长、不淘汰
    expect(index.push({ id: 'b', tag: '2-new' })).toEqual({ evicted: [], replaced: true });
    expect(index.size).toBe(3);
    expect(index.getById('b')?.tag).toBe('2-new');
    expect(index.toArray().map((x) => `${x.id}:${x.tag}`)).toEqual(['a:1', 'b:2-new', 'c:3']);

    // 超上限淘汰最旧 'a'
    const pushed = index.push({ id: 'd', tag: '4' });
    expect(pushed.evicted.map((x) => x.id)).toEqual(['a']);
    expect(index.has('a')).toBe(false);
    expect(index.getById('a')).toBeUndefined();
    expect(index.toArray().map((x) => x.id)).toEqual(['b', 'c', 'd']);

    // 删除中间项与头项
    expect(index.delete('c')?.tag).toBe('3');
    expect(index.delete('missing')).toBeUndefined();
    expect(index.size).toBe(2);
    expect([...index].map((x) => x.id)).toEqual(['b', 'd']);
    expect(index.delete('b')?.tag).toBe('2-new');
    expect(index.size).toBe(1);
    expect(index.toArray().map((x) => x.id)).toEqual(['d']);

    // 显式 evict(0) 与 clear
    expect(index.evict(0).map((x) => x.id)).toEqual(['d']);
    expect(index.size).toBe(0);
    expect(index.toArray()).toEqual([]);

    index.push({ id: 'x', tag: '9' });
    index.clear();
    expect(index.size).toBe(0);
    expect(index.getById('x')).toBeUndefined();
    expect(index.toArray()).toEqual([]);
  });

  it('大量淘汰触发 head 压缩后仍与 Map 一一对应，且支持自定义 getId', () => {
    const index = new NetLogIndex<{ id: string; session: string }>({
      maxEntries: 5,
      getId: (entry) => `${entry.session}:${entry.id}`,
    });
    for (let i = 0; i < 300; i += 1) {
      index.push({ id: `r${i}`, session: 's1' });
    }
    expect(index.size).toBe(5);
    expect(index.toArray().map((x) => x.id)).toEqual(['r295', 'r296', 'r297', 'r298', 'r299']);
    expect(index.getById('s1:r294')).toBeUndefined();
    expect(index.getById('s1:r299')?.id).toBe('r299');
  });

  it('maxEntries=0 时拒绝驻留并原样作为 evicted 返回', () => {
    const index = new NetLogIndex<{ id: string; tag: string }>({ maxEntries: 0 });
    expect(index.capacity).toBe(0);
    expect(index.size).toBe(0);
    const entry = { id: 'e1', tag: 'v1' };
    expect(index.push(entry)).toEqual({ evicted: [entry], replaced: false });
    expect(index.size).toBe(0);
    expect(index.has('e1')).toBe(false);
    expect(index.getById('e1')).toBeUndefined();
    expect(index.toArray()).toEqual([]);
    expect(index.delete('e1')).toBeUndefined();
    expect(index.evict()).toEqual([]);
    index.clear();
    expect(index.size).toBe(0);
  });
});

describe('ByteWatermarkGate · 高水位与净增长门控', () => {
  it('默认步长 64KiB；未越线不放行，越线后按净增长防抖，回落低位后重置基线', () => {
    expect(GLOBAL_TRIM_STEP_BYTES).toBe(64 * 1024);
    const gate = new ByteWatermarkGate(1000, 100);
    expect(gate.shouldRun(500)).toBe(false);
    expect(gate.shouldRun(1000)).toBe(false);
    expect(gate.shouldRun(1001)).toBe(true);

    // 清理后仍高于高水位（例如都是活跃页），需净增长 >= 100B 才再次放行
    gate.record(1050);
    expect(gate.shouldRun(1149)).toBe(false);
    expect(gate.shouldRun(1150)).toBe(true);

    // 回落到高水位以下后基线跟着下调，下次跃过立刻放行
    expect(gate.shouldRun(400)).toBe(false);
    expect(gate.shouldRun(1001)).toBe(true);

    gate.reset();
    expect(gate.shouldRun(1001)).toBe(true);
  });
});
