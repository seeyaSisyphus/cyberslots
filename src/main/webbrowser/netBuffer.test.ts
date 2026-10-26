/**
 * netBuffer 契约（网络缓冲淘汰）：
 *   1. 超条目上限：丢**最旧**（先入先出），并回报被丢 id 供调用方清附属登记；
 *   2. 超正文预算：**只丢正文**、条目保留（保存"确实发过这条请求"），被丢正文标记 bodyTruncated；
 *   3. 正文按**最旧优先**丢（新的先留着），且只在超预算时才动；
 *   4. 未超预算时零副作用（不复制、不改 body）；
 *   5. 正文总量按**真实 UTF-8 字节**记账（Buffer.byteLength），中文/emoji 不会
 *      按 UTF-16 码元被低估而突破预算。
 */
import { describe, expect, it } from 'vitest';

import { appendBodyLine, applyPostData, applyResponseBody, clearResponseBody, POST_DATA_MAX, trimNetBuffer } from './netBuffer';

const e = (id: string, body?: string): { id: string; body?: string; bodyTruncated?: boolean } => ({ id, body });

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
