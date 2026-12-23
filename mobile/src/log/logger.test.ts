/**
 * @vitest-environment jsdom
 *
 * mlog 的三条**流量自保锚点**（都是从手机端特有约束推出来的，破坏任意一条
 * 都会让日志系统反过来伤害主链路）：
 *  1. sink 未注册时 flush 不得清空缓冲 —— 否则首屏日志被静默丢弃
 *     （手机端 sink 要等 WebSocket auth 成功才注册，是异步的）。
 *  2. error 级 flush 带 500ms 门控 —— 否则连发 error 会撞桌面限流
 *     （RATE_BURST=90 / RATE_OVER_LIMIT_CLOSE=50）把连接打死。
 *  3. 纯 info/debug 不产生任何网络帧 —— 观测绝不能变成新的流量源（契约 224）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetMlogForTest, flush, flushAndAck, mlog, normalizeMobileLogWireAck, setSink, type MobileLogEntry } from './logger';

describe('mlog — 流量自保', () => {
  let sent: MobileLogEntry[][];

  beforeEach(() => {
    vi.useFakeTimers();
    __resetMlogForTest();
    sent = [];
  });

  afterEach(() => {
    __resetMlogForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sink 未注册时 flush 不清空缓冲（首屏日志不得被静默丢弃）', () => {
    mlog.error('ui.error', 'boom', undefined, new Error('x'));
    flush(); // sink 仍是 null
    // 之后注册 sink：积压的日志必须补发出来
    setSink((entries) => {
      sent.push(entries);
      return { accepted: entries.map((entry) => entry.logId ?? '') };
    });
    expect(sent.length).toBe(1);
    expect(sent[0]!.some((e) => e.msg === 'boom')).toBe(true);
  });

  it('纯 info/debug 不产生任何网络帧（观测不得成为新流量源）', () => {
    setSink((entries) => {
      sent.push(entries);
      return { accepted: entries.map((entry) => entry.logId ?? '') };
    });
    mlog.info('app', 'booted');
    mlog.debug('app', 'detail');
    vi.advanceTimersByTime(5000);
    flush();
    expect(sent.length).toBe(0);
  });

  it('连发 100 条 error 只产生 1 个帧（500ms 门控防自伤）', () => {
    setSink((entries) => {
      sent.push(entries);
      return { accepted: entries.map((entry) => entry.logId ?? '') };
    });
    for (let i = 0; i < 100; i += 1) mlog.error('ui.error', `e${i}`);
    // 首条立即 flush（距上次足够久），其余被门控合并到下一次定时冲刷
    expect(sent.length).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(sent.length).toBe(2);
    // 两条帧合起来覆盖全部 100 条（一条不丢）
    const total = sent.reduce((n, batch) => n + batch.length, 0);
    expect(total).toBe(100);
  });

  it('buffer 超上限时丢最旧的（有界自保）', () => {
    setSink((entries) => {
      sent.push(entries);
      return { accepted: entries.map((entry) => entry.logId ?? '') };
    });
    // 先不 flush：warn 走定时冲刷，用假定时器压住
    for (let i = 0; i < 150; i += 1) mlog.warn('app', `w${i}`);
    vi.advanceTimersByTime(1000);
    const all = sent.flat();
    expect(all.length).toBeLessThanOrEqual(100);
    // 最新的一条必须在
    expect(all.some((e) => e.msg === 'w149')).toBe(true);
  });

  it('sink 抛异常时 mlog 不外抛（日志故障不得影响业务）', () => {
    setSink(() => {
      throw new Error('sink down');
    });
    expect(() => {
      mlog.error('ui.error', 'boom');
    }).not.toThrow();
  });

  it('logId ACK 只清已确认条目，未确认项保留下次补发', async () => {
    setSink((entries) => {
      sent.push(entries);
      return { accepted: entries[0]?.logId ? [entries[0].logId] : [] };
    });
    mlog.warn('app', 'first');
    mlog.warn('app', 'second');
    const ack = await flushAndAck();
    expect(ack?.accepted).toHaveLength(1);
    expect(mlog.stats().buffered).toBe(1);
    setSink((entries) => {
      sent.push(entries);
      return { accepted: entries.map((entry) => entry.logId ?? '') };
    });
    await flushAndAck();
    expect(mlog.stats().buffered).toBe(0);
    expect(sent.flat().every((entry) => typeof entry.logId === 'string' && entry.logId.length > 0)).toBe(true);
  });

  it('异步 sink 失败进入指数退避，不形成立即重试风暴', async () => {
    let calls = 0;
    setSink(async () => {
      calls += 1;
      throw new Error('offline');
    });
    mlog.error('ui.error', 'boom');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toBe(3);
  });

  it('旧桌面显式 legacy 回执只结清一次，未知异步响应不假送达', async () => {
    setSink(async () => ({ accepted: ['legacy-id'], legacy: true }));
    mlog.warn('app', 'legacy');
    await flushAndAck();
    expect(mlog.stats().buffered).toBe(0);

    let calls = 0;
    setSink(async () => {
      calls += 1;
      return undefined;
    });
    mlog.warn('app', 'unknown-ack');
    const ack = await flushAndAck();
    expect(ack?.accepted).toEqual([]);
    expect(mlog.stats().buffered).toBe(1);
    expect(calls).toBe(1);
  });

  it('device.logs 响应仅在 ok===true 且无 logIds 时按 legacy 接收，其余未知形状保留重试', () => {
    const entries = [
      { logId: 'id-1', ts: 1, level: 'warn' as const, scope: 's', msg: 'one' },
      { logId: 'id-2', ts: 2, level: 'warn' as const, scope: 's', msg: 'two' },
    ];
    expect(normalizeMobileLogWireAck({ ok: true }, entries)).toMatchObject({ accepted: ['id-1', 'id-2'], legacy: true });
    expect(normalizeMobileLogWireAck({ logIds: ['id-1'], counts: { failedLogIds: ['id-2'] } }, entries)).toEqual({
      accepted: ['id-1'],
      counts: { failedLogIds: ['id-2'] },
    });
    for (const raw of [{}, { ok: false }, undefined, { accepted: ['id-1'], legacy: true }]) {
      expect(normalizeMobileLogWireAck(raw, entries)).toMatchObject({
        accepted: [],
        counts: { failedLogIds: ['id-1', 'id-2'] },
      });
    }
  });

  it('同步 sink 的非空未知响应不被当作 legacy 全接受', async () => {
    setSink((entries) => ({ accepted: entries.map((entry) => entry.logId ?? '') }));
    setSink((entries) => (entries[0]?.logId ? { ok: true, unexpected: entries.length } : false));
    mlog.warn('app', 'sync-unknown');
    await flushAndAck();
    expect(mlog.stats().buffered).toBe(1);
  });

  it('失败 logId 保留重试并单列失败计数，未知 ID 不计入进度', async () => {
    let calls = 0;
    setSink(async (entries) => {
      calls += 1;
      if (calls === 1) {
        return {
          accepted: ['not-in-batch'],
          counts: { failedLogIds: entries.map((entry) => entry.logId ?? ''), droppedLogIds: ['outside'] },
        };
      }
      return { accepted: entries.map((entry) => entry.logId ?? '') };
    });
    mlog.warn('app', 'retry-me');
    await flushAndAck();
    expect(mlog.stats().buffered).toBe(1);
    expect(mlog.stats().failedEntries).toBe(1);
    await flushAndAck();
    expect(mlog.stats().buffered).toBe(0);
    expect(calls).toBe(2);
  });

  it('flushAndAck 排空等待期间新增的日志，不冒充旧批次已送达', async () => {
    let release!: () => void;
    const first = new Promise<void>((resolveFirst) => {
      release = resolveFirst;
    });
    const seen: string[][] = [];
    let firstCall = true;
    setSink(async (entries) => {
      seen.push(entries.map((entry) => entry.msg));
      if (firstCall) {
        firstCall = false;
        await first;
        mlog.error('app', 'arrived-during-ack');
      }
      return { accepted: entries.map((entry) => entry.logId ?? '') };
    });
    mlog.warn('app', 'initial');
    const ackPromise = flushAndAck();
    await vi.advanceTimersByTimeAsync(0);
    release();
    await ackPromise;
    expect(seen.flat()).toEqual(['initial', 'arrived-during-ack']);
    expect(mlog.stats().buffered).toBe(0);
  });

  it('退避期间新增 error 不提前顶掉退避计时器', async () => {
    let calls = 0;
    setSink(async () => {
      calls += 1;
      throw new Error('offline');
    });
    mlog.error('app', 'first');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(400);
    mlog.error('app', 'second');
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
  });

  it('永久过滤的 logId 不再重发，info/debug 不占待确认缓冲', async () => {
    setSink(async (entries) => ({
      accepted: [],
      counts: { droppedLogIds: entries.map((entry) => entry.logId ?? '') },
    }));
    mlog.warn('app', 'filtered');
    mlog.info('app', 'local-only');
    await flushAndAck();
    expect(mlog.stats().buffered).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(mlog.stats().buffered).toBe(0);
  });

  it('错误对象被序列化进 err 字段（有界截断）', () => {
    setSink((entries) => {
      sent.push(entries);
      return { accepted: entries.map((entry) => entry.logId ?? '') };
    });
    mlog.error('ui.error', 'boom', { a: 1 }, new Error('y'.repeat(1000)));
    const entry = sent[0]![0]!;
    expect(entry.err?.name).toBe('Error');
    expect(entry.err!.message.length).toBeLessThanOrEqual(500);
    expect(entry.data).toEqual({ a: 1 });
  });
});
