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

import { __resetMlogForTest, flush, mlog, setSink, type MobileLogEntry } from './logger';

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
    setSink((entries) => sent.push(entries));
    expect(sent.length).toBe(1);
    expect(sent[0]!.some((e) => e.msg === 'boom')).toBe(true);
  });

  it('纯 info/debug 不产生任何网络帧（观测不得成为新流量源）', () => {
    setSink((entries) => sent.push(entries));
    mlog.info('app', 'booted');
    mlog.debug('app', 'detail');
    vi.advanceTimersByTime(5000);
    flush();
    expect(sent.length).toBe(0);
  });

  it('连发 100 条 error 只产生 1 个帧（500ms 门控防自伤）', () => {
    setSink((entries) => sent.push(entries));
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
    setSink((entries) => sent.push(entries));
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

  it('错误对象被序列化进 err 字段（有界截断）', () => {
    setSink((entries) => sent.push(entries));
    mlog.error('ui.error', 'boom', { a: 1 }, new Error('y'.repeat(1000)));
    const entry = sent[0]![0]!;
    expect(entry.err?.name).toBe('Error');
    expect(entry.err!.message.length).toBeLessThanOrEqual(500);
    expect(entry.data).toEqual({ a: 1 });
  });
});
