/**
 * @vitest-environment node
 *
 * 录制交付证据（每步网络关联 + 整轮计数）测试。
 *
 * 这里锁的是**关联网关**而不是格式：
 *  - 取「该步之后窗口内的最后一条写请求」，而不是第一条（先发的常是埋点/校验）；
 *  - 窗口终点不得越过下一步的起点（否则一步会认领下一步的请求）；
 *  - 摘要只出 `METHOD /path → status`，**query 绝不出现**（内网常把 token 放 query）。
 */

import { describe, expect, it } from 'vitest';

import type { WebConsoleEntry, WebNetworkEntry, WebRecordingStep } from '../../shared/webBrowser';
import { applyRecordEffects, attachEvidence, collectRecordEvidence, freezeEvidenceOnCrash, netEffectText, noteRecordSignal } from './recordEvidence';

const step = (id: string, createdAt: number): WebRecordingStep => ({
  id, action: 'click', ownership: 'external', createdAt,
});

const net = (over: Partial<WebNetworkEntry> & { ts: number }): WebNetworkEntry => ({
  id: `n-${over.ts}`,
  method: 'GET',
  url: 'https://e.example/api/list',
  type: 'xhr',
  status: 200,
  reqHeaders: {},
  ...over,
} as WebNetworkEntry);

const log = (level: WebConsoleEntry['level'], ts: number): WebConsoleEntry => ({
  id: ts, level, text: 'x', ts,
});

describe('netEffectText', () => {
  it('只出 method + path + 状态：query / 正文从不进产物', () => {
    expect(netEffectText(net({
      ts: 0, method: 'POST', url: 'https://e.example/api/publish?token=abc&x=1', status: 200,
    }))).toBe('POST /api/publish → 200');
  });

  it('失败请求标 failed；非 http(s) 不产出摘要', () => {
    expect(netEffectText(net({ ts: 0, method: 'POST', url: 'https://e.example/a', error: 'net::ERR' }))).toBe('POST /a → failed');
    expect(netEffectText(net({ ts: 0, url: 'data:image/png;base64,xx' }))).toBe('');
  });
});

describe('applyRecordEffects', () => {
  it('取窗口内**最后一条写请求**；没有写请求时退回最后一条', () => {
    const steps = [step('s1', 1000)];
    applyRecordEffects(steps, [
      net({ ts: 900, method: 'GET', url: 'https://e.example/beacon' }),
      net({ ts: 1100, method: 'POST', url: 'https://e.example/api/a', status: 201 }),
      net({ ts: 1600, method: 'POST', url: 'https://e.example/api/b', status: 200 }),
    ]);
    expect(steps[0]?.effect).toBe('POST /api/b → 200');

    const noWrite = [step('s2', 1000)];
    applyRecordEffects(noWrite, [net({ ts: 1200, url: 'https://e.example/x?q=1' })]);
    expect(noWrite[0]?.effect).toBe('GET /x → 200');
  });

  it('窗口终点不越过下一步起点：后一步的请求不被前一步认领', () => {
    const steps = [step('s1', 1000), step('s2', 1500)];
    applyRecordEffects(steps, [
      net({ ts: 1600, method: 'POST', url: 'https://e.example/api/two', status: 200 }),
    ]);
    // s1 窗口 = [850, min(2200, 1500)] = [850, 1500] → 1600 不命中
    expect(steps[0]?.effect).toBeUndefined();
    expect(steps[1]?.effect).toBe('POST /api/two → 200');
  });

  it('早于窗口起点的请求不参与（避免把上一步的请求算进来）', () => {
    const steps = [step('s1', 5000)];
    applyRecordEffects(steps, [net({ ts: 1000, method: 'POST', url: 'https://e.example/old' })]);
    expect(steps[0]?.effect).toBeUndefined();
  });
});

describe('collectRecordEvidence', () => {
  it('只统计录制窗口内的条目，且只出计数', () => {
    const steps = [step('s1', 2000)];
    const ev = collectRecordEvidence({
      recordStartedAt: 1000,
      consoleLog: [log('error', 1500), log('warn', 2500), log('error', 500)],
      netLog: [
        net({ ts: 1500, method: 'POST', url: 'https://e.example/api/a', status: 200 }),
        net({ ts: 2500, method: 'GET', url: 'https://e.example/api/b' }),
        net({ ts: 500, method: 'POST', url: 'https://e.example/api/before' }),
      ],
    }, steps);
    expect(ev).toMatchObject({ from: 1000, consoleErrors: 1, consoleWarns: 1, requests: 2, posts: 1 });
    // 证据里允许「METHOD /path」摘要（首屏数据来源），但绝不允许 query/body/headers
    expect(ev?.dataSources).toEqual(['POST /api/a → 200', 'GET /api/b → 200']);
    expect(JSON.stringify(ev)).not.toContain('?');
    expect(JSON.stringify(ev)).not.toContain('token');
  });

  it('空清单返回 undefined（不产生空证据块）', () => {
    expect(collectRecordEvidence({ recordStartedAt: 1, consoleLog: [], netLog: [] }, [])).toBeUndefined();
  });
});

describe('freezeEvidenceOnCrash（渲染进程崩溃）', () => {
  it('冻结证据与明细载荷、关掉录制态，但清单保留可复核', () => {
    const steps = [step('s1', 1000)];
    const tab = {
      recordStartedAt: 1000,
      netLog: [net({ ts: 1100, method: 'POST', url: 'https://e.example/api/p', status: 500, body: '{"e":1}' })],
      consoleLog: [],
      recordSteps: steps,
      recording: true,
      recordPaused: true,
      recordNetPayload: undefined as { json: string; count: number; bytes: number } | undefined,
      recordEvidence: undefined as unknown,
    };
    freezeEvidenceOnCrash(tab as never);
    expect(tab.recording).toBe(false);
    expect(tab.recordPaused).toBe(false);
    expect(tab.recordSteps).toHaveLength(1);
    expect((tab.recordEvidence as { requests: number }).requests).toBe(1);
    expect(tab.recordNetPayload?.count).toBe(1);
    expect(steps[0]?.error).toContain('500');
  });

  it('未在录制时不动（崩溃不该改别的状态）', () => {
    const tab = {
      recordStartedAt: 0, netLog: [], consoleLog: [], recordSteps: [],
      recording: false, recordPaused: true, recordNetPayload: undefined, recordEvidence: undefined,
    };
    freezeEvidenceOnCrash(tab as never);
    expect(tab.recording).toBe(false);
    expect(tab.recordNetPayload).toBeUndefined();
  });
});

describe('attachEvidence（交付读取停录快照）', () => {
  it('优先用停录时冻结的证据：交付前导航清空缓冲也不会把证据变成 0', () => {
    const steps = [step('s1', 1000)];
    const tab = {
      recordStartedAt: 1000,
      // 缓冲已被导航清空
      consoleLog: [], netLog: [],
      recordEvidence: {
        from: 1000, to: 5000, consoleErrors: 2, consoleWarns: 1, requests: 7, posts: 2,
      },
    };
    expect(attachEvidence(tab, steps, false)).toMatchObject({ requests: 7, consoleErrors: 2 });
  });

  it('没有快照时退回现算（兼容旧路径）', () => {
    const steps = [step('s1', 1000)];
    const tab = { recordStartedAt: 1000, consoleLog: [], netLog: [] };
    expect(attachEvidence(tab, steps, false)).toMatchObject({ requests: 0 });
  });
});

describe('noteRecordSignal（dialog / popup / download）', () => {
  const tab = () => ({ recording: true, recordPaused: false, recordSignals: [] as { at: number; kind: string; detail?: string }[] });

  it('仅在录制中且未暂停时记账', () => {
    const t = tab();
    noteRecordSignal(t as never, 'popup');
    expect(t.recordSignals).toHaveLength(1);
    noteRecordSignal({ ...t, recording: false } as never, 'popup');
    noteRecordSignal({ ...t, recordPaused: true } as never, 'popup');
    expect(t.recordSignals).toHaveLength(1);
  });

  it('上限 20 条（挤掉最旧的），详情截 80 字符', () => {
    const t = tab();
    for (let i = 0; i < 25; i++) noteRecordSignal(t as never, 'download', `f${i}`);
    expect(t.recordSignals).toHaveLength(20);
    expect(t.recordSignals[19]?.detail).toBe('f24');
    const long = tab();
    noteRecordSignal(long as never, 'dialog', 'x'.repeat(200));
    expect(long.recordSignals[0]?.detail).toHaveLength(80);
  });

  it('证据里带出信号与大纲（超出窗口的丢弃）', () => {
    const steps = [step('s1', 2000)];
    const ev = collectRecordEvidence({
      recordStartedAt: 1000,
      consoleLog: [],
      netLog: [],
      recordSignals: [
        { at: 500, kind: 'popup' },
        { at: 2200, kind: 'dialog', detail: 'confirm "确定？"' },
      ],
      recordOutline: '- button "发布"',
      recordOutlineAt: 1500,
    }, steps);
    expect(ev?.signals?.map((x) => x.kind)).toEqual(['dialog']);
    expect(ev?.outline).toBe('- button "发布"');
    // 上一轮残留的大纲（采集时刻早于本轮起录）必须被丢弃
    const stale = collectRecordEvidence({
      recordStartedAt: 1000, consoleLog: [], netLog: [],
      recordOutline: '- button "上一轮"', recordOutlineAt: 500,
    }, steps);
    expect(stale?.outline).toBeUndefined();
  });
});

describe('flow（请求/响应形状）与后续副作用', () => {
  it('只出键名与类型，绝不带值；大写 XHR 同样命中', () => {
    const steps = [step('s1', 1000)];
    applyRecordEffects(steps, [
      net({
        ts: 1100, method: 'POST', url: 'https://e.example/api/publish', type: 'XHR', status: 200,
        postData: '{"dependency":"Publish依赖","force":false}',
        body: '{"code":0,"data":{"version":"1.2.3"}}',
      }),
    ]);
    expect(steps[0]?.flow).toEqual({
      req: '{dependency: string, force: boolean}',
      res: '{code: number, data: {version: string}}',
    });
    const dump = JSON.stringify(steps[0]?.flow);
    expect(dump).not.toContain('Publish依赖');
    expect(dump).not.toContain('1.2.3');
  });

  it('负对照：document 类型不出 res；被截断的 body 不解析', () => {
    const docSteps = [step('d1', 1000)];
    applyRecordEffects(docSteps, [
      net({ ts: 1100, method: 'POST', url: 'https://e.example/form', type: 'Document', status: 200, body: '{"a":1}' }),
    ]);
    expect(docSteps[0]?.flow?.res).toBeUndefined();

    const cut = [step('t1', 1000)];
    applyRecordEffects(cut, [
      net({ ts: 1100, method: 'GET', url: 'https://e.example/api/x', type: 'fetch', status: 200, body: '{"a"', bodyTruncated: true }),
    ]);
    expect(cut[0]?.flow?.res).toBeUndefined();
  });

  it('L1：失败请求写 step.error，成功请求不写；console error 进 evidence.errors', () => {
    const steps = [step('s1', 1000)];
    const nets = [
      net({ ts: 1100, method: 'POST', url: 'https://e.example/api/publish', type: 'xhr', status: 500, body: '{"code":50050}' }),
    ];
    const ev = collectRecordEvidence({
      recordStartedAt: 1000, netLog: nets,
      consoleLog: [
        { id: 1, level: 'error', text: 'TypeError: x is undefined', ts: 1200 },
        { id: 2, level: 'warn', text: 'noise', ts: 1300 },
      ],
    }, steps);
    expect(steps[0]?.error).toBe('POST /api/publish → 500 · {"code":50050}');
    expect(ev?.errors?.[0]).toBe('POST /api/publish → 500 · {"code":50050}');
    expect(ev?.errors).toContain('TypeError: x is undefined');
    expect(JSON.stringify(ev?.errors)).not.toContain('noise');
  });

  it('网络明细只在 includeNetwork 时随证据输出', () => {
    const steps = [step('s1', 1000)];
    const tab = {
      recordStartedAt: 1000, consoleLog: [], netLog: [],
      recordNet: { path: '/tmp/x.har.json', name: 'x.har.json', bytes: 10, entries: 1 },
    };
    expect(collectRecordEvidence(tab, steps, false)?.net).toBeUndefined();
    expect(collectRecordEvidence(tab, steps, true)?.net).toMatchObject({ name: 'x.har.json' });
  });

  it('postData 达到 8KB 上限（可能被静默截断）→ 不出 req 形状', () => {
    const steps = [step('s1', 1000)];
    applyRecordEffects(steps, [
      net({ ts: 1100, method: 'POST', url: 'https://e.example/api/x', type: 'xhr', status: 200,
        postData: 'a=' + 'b'.repeat(8190) }),
    ]);
    expect(steps[0]?.flow?.req).toBeUndefined();
  });

  it('后续副作用：最后一步 1.2s 之后的 xhr/fetch 进 followUp', () => {
    const steps = [step('s1', 1000)];
    const ev = collectRecordEvidence({
      recordStartedAt: 1000, consoleLog: [], netLog: [
        net({ ts: 1100, method: 'POST', url: 'https://e.example/api/publish', type: 'xhr', status: 200 }),
        net({ ts: 3000, method: 'GET', url: 'https://e.example/api/list', type: 'xhr', status: 200 }),
        net({ ts: 3100, method: 'GET', url: 'https://e.example/logo.png', type: 'image', status: 200 }),
      ],
    }, steps);
    expect(ev?.followUp).toEqual(['GET /api/list → 200']);
  });
});
