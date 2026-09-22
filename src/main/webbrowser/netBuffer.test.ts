/**
 * netBuffer 契约（网络缓冲淘汰）：
 *   1. 超条目上限：丢**最旧**（先入先出），并回报被丢 id 供调用方清附属登记；
 *   2. 超正文预算：**只丢正文**、条目保留（保存"确实发过这条请求"），被丢正文标记 bodyTruncated；
 *   3. 正文按**最旧优先**丢（新的先留着），且只在超预算时才动；
 *   4. 未超预算时零副作用（不复制、不改 body）。
 */
import { describe, expect, it } from 'vitest';

import { appendBodyLine, applyResponseBody, trimNetBuffer } from './netBuffer';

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
