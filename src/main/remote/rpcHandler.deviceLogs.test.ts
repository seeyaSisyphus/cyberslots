/**
 * device.logs 契约单测：手机端 PWA 的日志与「启动闪退面包屑」回传入库。
 *
 * 为什么这条必须有测试：手机端**启动闪退发生在 auth 完成之前**，实时上报根本
 * 来不及发出，所以桌面侧收到的往往是「下一次启动」补发的上一条面包屑 ——
 * 这条通道是闪退取证的唯一数据来源。若形状校验过松（脏帧入库）或过紧
 * （合法帧被丢），现场就永久丢失，且不会有任何报错。
 *
 * 另一条不变量：手机自报的 deviceId 一律**不被采信**，以桌面侧 ctx 为权威
 * （与 device.report 同口径）—— 否则手机可以伪造身份污染日志归因。
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));

const mobileLogsWritten: unknown[][] = [];
const warnCalls: unknown[][] = [];
const infoCalls: unknown[][] = [];

vi.mock('../log/logger', () => ({
  log: {
    debug: vi.fn(),
    info: (...args: unknown[]) => infoCalls.push(args),
    warn: (...args: unknown[]) => warnCalls.push(args),
    error: vi.fn(),
  },
  logMainWithCounts: (...args: unknown[]) => {
    warnCalls.push(args.slice(1));
    return { accepted: 1, written: 1, filteredLevel: 0, filteredPerf: 0, filteredShape: 0, droppedOverLimit: 0, failedBuild: 0, failedWrite: 0, dataTruncated: 0 };
  },
  writeMobileLogs: (entries: Array<{ logId?: string }>) => {
    mobileLogsWritten.push(entries);
    return {
      accepted: entries.length,
      written: entries.length,
      filteredLevel: 0,
      filteredPerf: 0,
      filteredShape: 0,
      droppedOverLimit: 0,
      failedBuild: 0,
      failedWrite: 0,
      dataTruncated: 0,
      writtenLogIds: entries.map((entry) => entry.logId).filter((id): id is string => typeof id === 'string'),
    };
  },
  writeRendererLogs: vi.fn(),
}));

import { RpcHandler } from './rpcHandler';
import type { RpcCtx } from './rpcHandler';

function handler(): RpcHandler {
  return new RpcHandler({} as never);
}

const ctx: RpcCtx = {
  connId: 'r1:conn-1',
  deviceId: 'dev-authoritative',
  deviceName: 'Mi14Ultra',
};

async function callLogs(params: Record<string, unknown>, c: RpcCtx = ctx): Promise<unknown> {
  return handler().handle('device.logs', params, c);
}

describe('device.logs — 手机端日志回传', () => {
  beforeEach(() => {
    mobileLogsWritten.length = 0;
    warnCalls.length = 0;
    infoCalls.length = 0;
  });

  it('合法日志被落盘，返回条数', async () => {
    const res = (await callLogs({
      entries: [
        { ts: 1, level: 'warn', scope: 'mobile.conn', msg: 'reconnect' },
        { ts: 2, level: 'error', scope: 'ui.error', msg: 'boom', err: { message: 'x' } },
      ],
    })) as { ok: boolean; n: number };
    expect(res.ok).toBe(true);
    expect(res.n).toBe(2);
    expect(mobileLogsWritten[0]!.length).toBe(2);
  });

  it('logId ACK 只回实际写入的 ID 与分类计数', async () => {
    const res = (await callLogs({
      entries: [{ logId: 'mobile-log-1', ts: 1, level: 'warn', scope: 'mobile.conn', msg: 'reconnect' }],
    })) as { logIds: string[]; counts: { accepted: number; written: number; failedWrite: number } };
    expect(res.logIds).toEqual(['mobile-log-1']);
    expect(res.counts).toMatchObject({ accepted: 1, written: 1, failedWrite: 0 });
  });

  it('形状校验：坏帧被跳过而不是让整批失败，预过滤 logId 回传 droppedLogIds', async () => {
    const res = (await callLogs({
      entries: [
        null,
        { ts: 1, level: 'info', msg: '缺 scope', logId: 'missing-scope' },
        { ts: 1, level: 'nope', scope: 's', msg: '非法 level', logId: 'bad-level' },
        { ts: 1, level: 'info', scope: 'mobile.ok', msg: '好帧', logId: 'good-id' },
      ],
    })) as { n: number; counts?: { droppedLogIds?: string[] } };
    expect(res.n).toBe(1);
    expect(mobileLogsWritten[0]!.length).toBe(1);
    expect(res.counts?.droppedLogIds).toEqual(expect.arrayContaining(['missing-scope', 'bad-level']));
  });

  it('entries 非数组 / 缺省 → 不崩、n=0', async () => {
    expect((await callLogs({})) as { n: number }).toMatchObject({ ok: true, n: 0 });
    expect((await callLogs({ entries: 'nope' })) as { n: number }).toMatchObject({ ok: true, n: 0 });
    expect(mobileLogsWritten.length).toBe(0);
  });

  it('单帧超 100 条被截断（有界，防单帧撑爆）', async () => {
    const entries = Array.from({ length: 150 }, (_, i) => ({ ts: i, level: 'info', scope: 's', msg: `m${i}` }));
    const res = (await callLogs({ entries })) as { n: number };
    expect(res.n).toBe(100);
  });

  it('启动面包屑落成 warn 级日志，且设备身份以桌面 ctx 为准（手机自报不可信）', async () => {
    await callLogs({
      entries: [],
      boots: [
        {
          bootId: 'b-1',
          outcome: 'crash',
          confidence: 'high',
          lastMark: 'ws_open',
          lastMarkAt: 137,
          navType: 'navigate',
          // 伪造身份：必须被桌面覆盖
          deviceId: 'dev-forged',
          conn: 'r0:forged',
        },
      ],
    });
    expect(warnCalls.length).toBe(1);
    const data = warnCalls[0]![2] as Record<string, unknown>;
    expect(data.deviceId).toBe('dev-authoritative');
    expect(data.conn).toBe('r1:conn-1');
    expect(data.outcome).toBe('crash');
    expect(data.lastMarkAt).toBe(137);
  });

  it('缺 outcome 的面包屑被跳过（无结论不上报）', async () => {
    await callLogs({ entries: [], boots: [{ bootId: 'x' }, { outcome: 'crash-suspect' }] });
    expect(warnCalls.length).toBe(1);
    expect((warnCalls[0]![2] as Record<string, unknown>).outcome).toBe('crash-suspect');
  });

  it('面包屑错误明细有界（最多 3 条）', async () => {
    await callLogs({
      entries: [],
      boots: [
        {
          outcome: 'crash',
          errors: Array.from({ length: 8 }, (_, i) => ({ scope: 's', message: `e${i}` })),
        },
      ],
    });
    const data = warnCalls[0]![2] as { errors: unknown[] };
    expect(data.errors.length).toBe(3);
  });

  it('返回 {ok:true} 是手机端去重的前提（未 ack 的记录会被重发）', async () => {
    const res = (await callLogs({ entries: [], boots: [{ outcome: 'crash' }] })) as { ok: boolean };
    expect(res.ok).toBe(true);
  });

  it('SW 导航取证落成独立 info 行，带 aliveClients（判定「新页面顶旧页面」的关键字段）', async () => {
    await callLogs({
      entries: [],
      navTrail: [
        { at: 1000, alive: 1, url: 'https://host/#home' },
        { at: 2000, alive: 0, url: 'https://host/#session/x' },
      ],
    });
    const navLines = infoCalls.filter((c) => c[1] === 'mobile nav trace');
    expect(navLines.length).toBe(2);
    expect((navLines[0]![2] as Record<string, unknown>).aliveClients).toBe(1);
    expect((navLines[0]![2] as Record<string, unknown>).deviceId).toBe('dev-authoritative');
  });

  it('导航取证缺 at / 超上限被跳过与截断（有界 + 坏帧不崩）', async () => {
    await callLogs({
      entries: [],
      navTrail: [
        { alive: 1 }, // 缺 at → 跳过
        ...Array.from({ length: 60 }, (_, i) => ({ at: i, alive: 0 })),
      ],
    });
    // 上限 48（容纳 assetResult 后的容量），坏帧不占配额
    expect(infoCalls.filter((c) => c[1] === 'mobile nav trace').length).toBe(48);
  });

  it('静态资源加载成败落成独立 warn 行（判定「bundle 下载失败 vs 执行失败」的唯一依据）', async () => {
    await callLogs({
      entries: [],
      navTrail: [
        { at: 1000, kind: 'assetResult', name: 'index-abc.js', status: 200, ok: true, ms: 2300 },
        { at: 2000, kind: 'assetResult', name: 'react-vendor-x.js', failed: true, ms: 30010, err: 'net::ERR_TIMED_OUT' },
      ],
    });
    const assets = warnCalls.filter((c) => c[1] === 'mobile asset result');
    expect(assets.length).toBe(2);
    expect((assets[0]![2] as Record<string, unknown>).ok).toBe(true);
    expect((assets[0]![2] as Record<string, unknown>).name).toBe('index-abc.js');
    const bad = assets[1]![2] as Record<string, unknown>;
    expect(bad.failed).toBe(true);
    expect(bad.err).toBe('net::ERR_TIMED_OUT');
    // 不得混进 nav trace
    expect(infoCalls.filter((c) => c[1] === 'mobile nav trace').length).toBe(0);
  });

  it('SW 导航请求成败落成独立 warn 行（页面侧唯一看不到的一段）', async () => {
    await callLogs({
      entries: [],
      navTrail: [
        { at: 1000, kind: 'navResult', status: 200, ms: 145 },
        { at: 2000, kind: 'navResult', failed: true, ms: 30010, err1: 'net::ERR_TIMED_OUT', err2: 'net::ERR_FAILED' },
      ],
    });
    const results = warnCalls.filter((c) => c[1] === 'mobile nav result');
    expect(results.length).toBe(2);
    const failed = results[1]![2] as Record<string, unknown>;
    expect(failed.failed).toBe(true);
    expect(failed.err1).toBe('net::ERR_TIMED_OUT');
    expect(failed.ms).toBe(30010);
    // 不得混进普通 nav trace
    expect(infoCalls.filter((c) => c[1] === 'mobile nav trace').length).toBe(0);
  });

  it('navResult 与普通导航记录可共存，各自计数', async () => {
    await callLogs({
      entries: [],
      navTrail: [
        { at: 1, alive: 0, url: 'https://h/#home' },
        { at: 1, kind: 'navResult', status: 200, ms: 100 },
      ],
    });
    expect(infoCalls.filter((c) => c[1] === 'mobile nav trace').length).toBe(1);
    expect(warnCalls.filter((c) => c[1] === 'mobile nav result').length).toBe(1);
  });
});
