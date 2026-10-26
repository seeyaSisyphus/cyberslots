/**
 * @vitest-environment jsdom
 *
 * S1（PTC 纯函数层 + client 健壮性）定向用例 —— 对应方案 `.dev/pwa-relay-failover-spec.md`
 * §7.2 T1-1..T1-12。每条用例注释都写明「改坏什么会红」（§7.3 的变异项编号）。
 *
 * 为什么这些用例必须存在：中继故障切换的正确性全押在「先无凭据探测谁活着，再让唯一
 * socket 去认证」这条边界上 —— 探测一旦带上凭据、open 后不设稳定窗、超时/中断不收口，
 * 就会退化成「切到一条永远认证不上的腿」或「探测连接把 relay 名额占满」，而这类缺陷在
 * 单测之外几乎不可见（真机才暴露）。故这里用可完全控制的 FakeProbeWebSocket 注入，
 * 不依赖真实网络；时间全走 fake timers（vitest.config.ts 已把 Date 纳入 toFake）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRelayCandidates as getRelayCandidatesFromSheet } from '../components/ServerSelectSheet';
import {
  PROBE_ALIVE_TIMEOUT_MS,
  RELAY_ATTEMPT_DEADLINE_MS,
  RELAY_HEAD_START_MS,
  RELAY_MANUAL_HEAD_START_MS,
  RELAY_MAX_PROBES,
  RELAY_PROBE_ALIVE_MS,
  RELAY_PROBE_STABILITY_MS,
  RELAY_PROBE_TIMEOUT_MS,
  RELAY_RECONNECT_GRACE_MS,
  RELAY_RECOVERY_DEADLINE_MS,
  RELAY_ROUND_BACKOFF_MS,
  RpcClient,
  getRelayCandidates,
  normalizeRelayUrl,
  orderRelayCandidates,
  probeRelayReachability,
  type ProbeWebSocket,
  type ReconnectCause,
  type RelayProbeOptions,
  type RelayProbeResult,
  type RelayProbeStatus,
} from './client';

const HOST_ID = 'b1ee489f-60a4-4670-82ef-2f341d21f032';

/** 可控探测 socket：显式 serverOpen / serverClose，绝不自动派发事件（B-23）。 */
class FakeProbeWebSocket implements ProbeWebSocket {
  static instances: FakeProbeWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((ev: { code?: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  /** 探测**只**允许带 query，任何 RPC/auth 帧都会落进这里（I6 / M16 的判据）。 */
  sent: string[] = [];
  closeCalls = 0;
  constructor(readonly url: string) {
    FakeProbeWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(String(data));
  }
  close(): void {
    this.closeCalls += 1;
  }
  serverOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  serverClose(code?: number): void {
    this.readyState = 3;
    this.onclose?.(code === undefined ? {} : { code });
  }
}

/** 构造即抛：模拟浏览器对非法 / 混合内容地址的**同步抛**（Chromium 实测 wss:// 直接 TypeError）。 */
class ThrowingProbeWebSocket implements ProbeWebSocket {
  static attempts = 0;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((ev: { code?: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    ThrowingProbeWebSocket.attempts += 1;
    throw new TypeError('Failed to construct WebSocket');
  }
  close(): void {}
}

/** RpcClient 用的假 socket（与 client.pingFailover / imageFrame 既有替身同形）。 */
class FakeWS {
  static instances: FakeWS[] = [];
  static OPEN = 1;
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  closeCalls = 0;
  constructor(readonly url: string) {
    FakeWS.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(String(data));
  }
  close(): void {
    this.closeCalls += 1;
  }
}

class ThrowingWS {
  static OPEN = 1;
  static attempts = 0;
  constructor() {
    ThrowingWS.attempts += 1;
    throw new TypeError('Failed to construct WebSocket');
  }
}

const lastProbe = (): FakeProbeWebSocket => {
  const ws = FakeProbeWebSocket.instances[FakeProbeWebSocket.instances.length - 1];
  if (!ws) throw new Error('探测未建 socket（实现已改动？）');
  return ws;
};

/** 探测默认走注入的替身与可注入时钟（fake timers 已接管 Date）。 */
function probe(url: string, overrides: Partial<RelayProbeOptions> = {}): Promise<RelayProbeResult> {
  return probeRelayReachability(url, HOST_ID, {
    WebSocketImpl: FakeProbeWebSocket,
    now: () => Date.now(),
    ...overrides,
  });
}

/** 只读「是否已 settle」的观察器：Promise 不能被重复 await 检查中间态。 */
function settledTracker(pending: Promise<unknown>): { done: boolean } {
  const state = { done: false };
  void pending.then(() => {
    state.done = true;
  });
  return state;
}

beforeEach(() => {
  FakeProbeWebSocket.instances = [];
  FakeWS.instances = [];
  vi.stubGlobal('WebSocket', FakeWS);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// T1-1
// ---------------------------------------------------------------------------
describe('T1-1 normalizeRelayUrl：校验/规范化（只用于比较与探测）', () => {
  const HTTPS = 'https:';
  const HTTP = 'http:';
  const cases: { raw: string; page: string; expected: string | null; why: string }[] = [
    { raw: 'wss://relay.example.com/ws', page: HTTPS, expected: 'wss://relay.example.com/ws', why: '合法 wss 原样' },
    { raw: 'https://relay.example.com/ws', page: HTTPS, expected: 'wss://relay.example.com/ws', why: 'https→wss' },
    { raw: 'http://relay.example.com/ws', page: HTTP, expected: 'ws://relay.example.com/ws', why: 'http→ws（http 页面）' },
    { raw: 'wss://relay.example.com/ws', page: HTTP, expected: 'wss://relay.example.com/ws', why: 'http 页面也允许 wss' },
    { raw: 'ws://relay.example.com/ws', page: HTTPS, expected: null, why: 'https 页面拒绝 ws（混合内容提前判死）' },
    { raw: 'ws://relay.example.com/ws', page: HTTP, expected: 'ws://relay.example.com/ws', why: 'http 页面允许 ws' },
    { raw: 'relay.example.com/ws', page: HTTPS, expected: null, why: '无 scheme → 非法（M1：删 new URL 校验会放行）' },
    { raw: 'wss://', page: HTTPS, expected: null, why: '空 host → 非法（M1）' },
    { raw: 'ftp://relay.example.com/ws', page: HTTPS, expected: null, why: '非 ws(s) scheme' },
    { raw: '', page: HTTPS, expected: null, why: '空串' },
    { raw: '   ', page: HTTPS, expected: null, why: '纯空白' },
    { raw: '  wss://relay.example.com/ws  ', page: HTTPS, expected: 'wss://relay.example.com/ws', why: 'trim' },
    {
      raw: 'wss://relay.example.com/ws?relayLeg=lan&token=abc',
      page: HTTPS,
      expected: 'wss://relay.example.com/ws?relayLeg=lan&token=abc',
      why: '保留 query（清掉会连错端点）',
    },
    { raw: 'wss://relay.example.com/ws#frag', page: HTTPS, expected: 'wss://relay.example.com/ws', why: '仅清 hash' },
    { raw: 'wss://relay.example.com', page: HTTPS, expected: 'wss://relay.example.com', why: '根路径无尾斜杠' },
    { raw: 'wss://relay.example.com/', page: HTTPS, expected: 'wss://relay.example.com', why: '根路径尾斜杠归一' },
    {
      raw: 'wss://relay.example.com/ws/',
      page: HTTPS,
      expected: 'wss://relay.example.com/ws/',
      why: '非根路径原样（尾斜杠有语义）',
    },
    {
      raw: 'WSS://Relay.Example.COM/ws',
      page: HTTPS,
      expected: 'wss://relay.example.com/ws',
      why: 'scheme/host 归一（否则候选去重会抖动）',
    },
  ];

  for (const c of cases) {
    it(`${c.why}：${JSON.stringify(c.raw)}`, () => {
      expect(normalizeRelayUrl(c.raw, c.page)).toBe(c.expected);
    });
  }

  it('归一化幂等：合法结果再过一遍不变（否则 orderRelayCandidates 的去重会抖动）', () => {
    for (const c of cases) {
      if (c.expected === null) continue;
      expect(normalizeRelayUrl(c.expected, c.page)).toBe(c.expected);
    }
  });

  it('缺省 pageProtocol 取当前页面协议（jsdom 是 http: → ws: 放行）', () => {
    expect(location.protocol).toBe('http:');
    expect(normalizeRelayUrl('ws://relay.example.com/ws')).toBe('ws://relay.example.com/ws');
  });
});

// ---------------------------------------------------------------------------
// T1-2
// ---------------------------------------------------------------------------
describe('T1-2 getRelayCandidates：逐字迁移 + 单一真源（契约 202）', () => {
  it('当前地址优先、trim、去空、去重（与迁移前行为逐字一致）', () => {
    expect(getRelayCandidates('wss://relay-a.example.com/ws')).toEqual(['wss://relay-a.example.com/ws']);
    expect(getRelayCandidates('wss://relay-a.example.com/ws', [])).toEqual(['wss://relay-a.example.com/ws']);
    expect(getRelayCandidates('', [])).toEqual([]);
    expect(
      getRelayCandidates('wss://relay-a.example.com/ws', [
        '  wss://relay-b.example.com/ws  ',
        '',
        '   ',
        'wss://relay-a.example.com/ws',
      ]),
    ).toEqual(['wss://relay-a.example.com/ws', 'wss://relay-b.example.com/ws']);
  });

  it('持久化脏值（非字符串）按空处理，不得进列表', () => {
    const dirty = [undefined, null, 42] as unknown as string[];
    expect(getRelayCandidates('wss://relay-a.example.com/ws', dirty)).toEqual(['wss://relay-a.example.com/ws']);
  });

  it('与 ServerSelectSheet 的导出是同一个函数对象（留第二份定义 → 本断言红）', () => {
    expect(getRelayCandidatesFromSheet).toBe(getRelayCandidates);
  });
});

// ---------------------------------------------------------------------------
// T1-3
// ---------------------------------------------------------------------------
describe('T1-3 orderRelayCandidates：active 第一 / 非法丢弃 / 归一化去重 / max 只调度', () => {
  it('active 第一、非法与混合内容丢弃、按 normalize 去重且保留原始串', () => {
    const ordered = orderRelayCandidates(
      'wss://relay-a.example.com',
      [
        'wss://relay-a.example.com/', // 与 active 归一化后同址 → 去重
        'ftp://relay-x.example.com', // 非 ws(s) → 丢弃
        '  wss://relay-b.example.com/ws  ',
        'ws://relay-c.example.com/ws', // https 页面混合内容 → 丢弃
      ],
      { pageProtocol: 'https:' },
    );
    expect(ordered).toEqual(['wss://relay-a.example.com', 'wss://relay-b.example.com/ws']);
  });

  it('不把 normalize 后的串当候选（落库/展示必须原始串：I16）', () => {
    expect(orderRelayCandidates('wss://relay-a.example.com/', [], { pageProtocol: 'https:' })).toEqual([
      'wss://relay-a.example.com/',
    ]);
  });

  it('max 只影响探测调度，不截断活跃地址', () => {
    const candidates = ['wss://relay-b.example.com/ws', 'wss://relay-c.example.com/ws', 'wss://relay-d.example.com/ws'];
    expect(
      orderRelayCandidates('wss://relay-a.example.com/ws', candidates, { pageProtocol: 'https:', max: 2 }),
    ).toEqual(['wss://relay-a.example.com/ws', 'wss://relay-b.example.com/ws']);
    expect(
      orderRelayCandidates('wss://relay-a.example.com/ws', candidates, { pageProtocol: 'https:', max: 1 }),
    ).toEqual(['wss://relay-a.example.com/ws']);
    // 缺省不截断（活 LAN 排第 5 也不能被永久排除）
    expect(orderRelayCandidates('wss://relay-a.example.com/ws', candidates, { pageProtocol: 'https:' })).toHaveLength(4);
  });

  it('活跃地址缺失时按候选顺序返回；候选全非法则为空', () => {
    expect(
      orderRelayCandidates('', ['wss://relay-b.example.com/ws', 'wss://relay-a.example.com/ws'], {
        pageProtocol: 'https:',
      }),
    ).toEqual(['wss://relay-b.example.com/ws', 'wss://relay-a.example.com/ws']);
    expect(orderRelayCandidates('', ['ftp://x', 'nonsense'], { pageProtocol: 'https:' })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// T1-4 .. T1-9：无凭据可达性探测
// ---------------------------------------------------------------------------
describe('T1-4..T1-9 probeRelayReachability：无凭据探测', () => {
  it('T1-4 open 后稳定 150ms 才 reachable；149ms 仍在等（M2：删 stability → 立刻 reachable 红）', async () => {
    const pending = probe('wss://relay.example.com/ws');
    const ws = lastProbe();
    // 探测连接只带 role/id，绝不带 token/auth（I6 / M16）
    expect(ws.url).toBe(`wss://relay.example.com/ws?role=client&id=${HOST_ID}`);
    ws.serverOpen();
    const state = settledTracker(pending);
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_STABILITY_MS - 1);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.url).toBe('wss://relay.example.com/ws'); // 原始串，不是 normalize 后的串
    expect(result.status).toBe('reachable');
    expect(result.code).toBeUndefined();
    expect(result.ms).toBeGreaterThanOrEqual(RELAY_PROBE_STABILITY_MS);
    expect(ws.closeCalls).toBe(1); // 探测必须主动关掉，不能留在 relay 侧占名额
    expect(ws.sent).toEqual([]); // 绝不发任何 RPC/auth 帧
    expect(vi.getTimerCount()).toBe(0);
  });

  it('T1-4b 带 query 的候选：探测 URL 用 & 续接（不能把已有 query 吃掉）', async () => {
    const controller = new AbortController();
    const pending = probe('wss://relay.example.com/ws?relayLeg=lan', { signal: controller.signal });
    expect(lastProbe().url).toBe(`wss://relay.example.com/ws?relayLeg=lan&role=client&id=${HOST_ID}`);
    controller.abort();
    await expect(pending).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('T1-5 open 后 close 4004 → host-offline（M2：删 stability 会把 4004 吞成 reachable 红）', async () => {
    const pending = probe('wss://relay.example.com/ws');
    const ws = lastProbe();
    ws.serverOpen();
    await vi.advanceTimersByTimeAsync(50);
    ws.serverClose(4004);
    const result = await pending;
    expect(result.status).toBe('host-offline');
    expect(result.code).toBe(4004);
    expect(ws.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('T1-6 close 4029 → capacity（relay 连接数满；探测零发帧，M16）', async () => {
    const pending = probe('wss://relay.example.com/ws');
    const ws = lastProbe();
    ws.serverOpen();
    await vi.advanceTimersByTimeAsync(10);
    ws.serverClose(4029);
    const result = await pending;
    expect(result.status).toBe('capacity');
    expect(result.code).toBe(4029);
    expect(ws.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('T1-6b close 分类：4000/4002/4003 → protocol，其它（1000/1006/undefined）→ unreachable', async () => {
    const cases: { code: number | undefined; expected: RelayProbeStatus }[] = [
      { code: 4000, expected: 'protocol' },
      { code: 4002, expected: 'protocol' },
      { code: 4003, expected: 'protocol' },
      { code: 1000, expected: 'unreachable' },
      { code: 1006, expected: 'unreachable' },
      { code: undefined, expected: 'unreachable' },
    ];
    for (const c of cases) {
      const pending = probe('wss://relay.example.com/ws');
      const ws = lastProbe();
      ws.serverOpen();
      await vi.advanceTimersByTimeAsync(10);
      ws.serverClose(c.code);
      const result = await pending;
      expect(result.status).toBe(c.expected);
      expect(result.code).toBe(c.code);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('T1-7 黑洞 6.5s → timeout，socket 主动关闭、timer 归零（M3：删 timeout → 永不 settle）', async () => {
    const pending = probe('wss://relay.example.com/ws');
    const ws = lastProbe();
    const state = settledTracker(pending);
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_TIMEOUT_MS - 1);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.status).toBe('timeout');
    expect(result.code).toBeUndefined();
    expect(result.ms).toBeGreaterThanOrEqual(RELAY_PROBE_TIMEOUT_MS);
    expect(ws.closeCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('T1-8 normalize 失败 → invalid 且不建 socket（M1：删 URL 校验 → 建 socket 红）', async () => {
    const result = await probe('wss://');
    expect(result.status).toBe('invalid');
    expect(result.ms).toBe(0);
    expect(FakeProbeWebSocket.instances).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('T1-8b 构造同步抛（混合内容）→ invalid，不炸出、不留 timer', async () => {
    ThrowingProbeWebSocket.attempts = 0;
    const result = await probeRelayReachability('wss://relay.example.com/ws', HOST_ID, {
      WebSocketImpl: ThrowingProbeWebSocket,
      now: () => Date.now(),
    });
    expect(result.status).toBe('invalid');
    expect(ThrowingProbeWebSocket.attempts).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('T1-9 Abort → cancelled，主动 close、timer 归零、之后不再变 reachable（M4）', async () => {
    const controller = new AbortController();
    const pending = probe('wss://relay.example.com/ws', { signal: controller.signal });
    const ws = lastProbe();
    ws.serverOpen();
    await vi.advanceTimersByTimeAsync(RELAY_PROBE_STABILITY_MS - 60);
    controller.abort();
    const result = await pending;
    expect(result.status).toBe('cancelled');
    expect(result.code).toBeUndefined();
    expect(ws.closeCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    // 稳定窗若没被清，1s 后会把结果二次改写成 reachable
    await vi.advanceTimersByTimeAsync(1_000);
    expect(result.status).toBe('cancelled');
  });

  it('T1-9b 已 abort 的 signal → 立即 cancelled，不建 socket', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await probe('wss://relay.example.com/ws', { signal: controller.signal });
    expect(result.status).toBe('cancelled');
    expect(FakeProbeWebSocket.instances).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// T1-10：connect() 的 URL 校验 + try/catch
// ---------------------------------------------------------------------------
describe('T1-10 connect()：非法/混合内容地址不炸出（M1）', () => {
  it('normalize 失败：state=disconnected、不建 socket、不排重连', () => {
    const client = new RpcClient();
    client.configure('wss://', HOST_ID, 'device-token-1', 'device-1');
    expect(() => client.connect()).not.toThrow();
    expect(client.state).toBe('disconnected');
    expect(FakeWS.instances).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('new WebSocket 同步抛：ws=null、state=disconnected、不排重连', () => {
    vi.stubGlobal('WebSocket', ThrowingWS);
    ThrowingWS.attempts = 0;
    const client = new RpcClient();
    client.configure('wss://relay.example.com/ws', HOST_ID, 'device-token-1', 'device-1');
    expect(() => client.connect()).not.toThrow();
    expect(ThrowingWS.attempts).toBe(1);
    expect(client.state).toBe('disconnected');
    expect(Reflect.get(client, 'ws')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// T1-11：configure 换址清观测窗口
// ---------------------------------------------------------------------------
describe('T1-11 configure 换址清观测窗口（M12：只清 RTT 不清断开行 → 红）', () => {
  it('换址同时清 obsRtts 与 obsDisconnects；同址水合不清', () => {
    const client = new RpcClient();
    client.configure('wss://relay-a.example.com/ws', HOST_ID, 'device-token-1', 'device-1');
    client.connect();
    // readyState 停在 CONNECTING → isConnected() false，上报闸门不会清窗口（本用例只要窗口口径）
    Reflect.get(client, 'noteRtt').call(client, 42);
    expect((Reflect.get(client, 'obsRtts') as number[]).length).toBe(1);
    Reflect.get(client, 'noteDisconnect').call(client, 1006, 120);
    expect((Reflect.get(client, 'obsDisconnects') as unknown[]).length).toBe(1);
    Reflect.get(client, 'noteRtt').call(client, 55);
    expect((Reflect.get(client, 'obsRtts') as number[]).length).toBe(1);

    // 同址水合（重连 / 配对页重进）：样本属于同一条腿，不能丢
    client.configure('wss://relay-a.example.com/ws', HOST_ID, 'device-token-1', 'device-1');
    expect((Reflect.get(client, 'obsRtts') as number[]).length).toBe(1);
    expect((Reflect.get(client, 'obsDisconnects') as unknown[]).length).toBe(1);

    // 换址：RTT 与断开行一起清（跨腿 disconnect 行不得被新腿 relayHost 标注）
    client.configure('wss://relay-b.example.com/ws', HOST_ID, 'device-token-1', 'device-1');
    expect(Reflect.get(client, 'obsRtts')).toEqual([]);
    expect(Reflect.get(client, 'obsDisconnects')).toEqual([]);
    expect(client.relayUrl).toBe('wss://relay-b.example.com/ws');
  });
});

// ---------------------------------------------------------------------------
// T1-12：ReconnectCause 新增值
// ---------------------------------------------------------------------------
describe('T1-12 ReconnectCause 新增 relay-rotate / connect-timeout', () => {
  it('类型可用且真实透传到观测行（缺类型 → tsc 红；缺接线 → 本用例红）', () => {
    // 类型面：编译期穷举（缺一个值 tsc 直接红）
    const causes: ReconnectCause[] = ['relay-rotate', 'connect-timeout', 'ping-fail', 'high-rtt', 'probe-dead', 'host-gone', null];
    const client = new RpcClient();
    client.configure('wss://relay-a.example.com/ws', HOST_ID, 'device-token-1', 'device-1');
    client.connect();
    // 运行时面：cause 必须真的进观测行（forceReconnect 是「摘 handler 后 close」，
    // 不显式记账就整条判死链在观测里消失，见契约 224）
    client.forceReconnect(causes[0]!);
    client.forceReconnect(causes[1]!);
    const recorded = (Reflect.get(client, 'obsDisconnects') as { cause: ReconnectCause }[]).map((row) => row.cause);
    expect(recorded).toEqual(['relay-rotate', 'connect-timeout']);
  });
});

// ---------------------------------------------------------------------------
// T1-13：forceReconnect 在 auth 悬挂时真的重建 socket（store 侧 force 的底层兑现）
// ---------------------------------------------------------------------------
describe('T1-13 forceReconnect：authenticating 同址也建第 2 条 socket（auth 悬挂自愈的前提）', () => {
  it('旧 socket 被 close 且 handler 摘除；state 不闪 disconnected', () => {
    // 改坏：forceReconnect 复用/早退（不 close 旧 socket、不 connect）→ 实例数停在 1（红）。
    // 这是方案 F5「auth 悬挂由 12s attempt deadline + forceReconnect 收口」的底层兑现：
    // relay 通、桌面不回 auth 时 state 永远停在 authenticating，只有真重建 socket 才能脱身。
    const client = new RpcClient();
    client.configure('wss://relay.example.com/ws', HOST_ID, 'device-token-1', 'device-1');
    client.connect();
    expect(FakeWS.instances).toHaveLength(1);
    const first = FakeWS.instances[0]!;
    first.readyState = FakeWS.OPEN;
    first.onopen?.(); // token 非空 → authenticate()，桌面不回 auth → 停在 authenticating
    expect(client.state).toBe('authenticating');

    client.forceReconnect('connect-timeout');

    expect(FakeWS.instances, '必须建第 2 条 socket').toHaveLength(2);
    expect(first.closeCalls, '旧 socket 必须被 close').toBe(1);
    expect(first.onclose, '旧 handler 已摘：迟到 close 不得把新连接打回 reconnecting').toBeNull();
    expect(client.state, '不闪 disconnected（契约 33）').toBe('authenticating');
  });
});

// ---------------------------------------------------------------------------
// 常量口径（方案 §2.2 的关系式，不是数值复读）
// ---------------------------------------------------------------------------
describe('S1 常量口径：8s 出卡与网络预算解耦', () => {
  it('回前台探活窗口与 client 既有 PROBE_ALIVE_TIMEOUT_MS 同值（任一漂移即红）', () => {
    expect(RELAY_PROBE_ALIVE_MS).toBe(PROBE_ALIVE_TIMEOUT_MS);
  });

  it('attempt 预算必须严格大于 recovery 墙钟：8s 只出卡、不杀合法慢连接', () => {
    expect(RELAY_ATTEMPT_DEADLINE_MS).toBeGreaterThan(RELAY_RECOVERY_DEADLINE_MS);
    expect(RELAY_RECONNECT_GRACE_MS).toBeLessThan(RELAY_RECOVERY_DEADLINE_MS);
    expect(RELAY_PROBE_TIMEOUT_MS).toBeLessThan(RELAY_ATTEMPT_DEADLINE_MS);
  });

  it('探测并发上限 2 且退避轮单调递增；手动 head start 大于冷启动', () => {
    expect(RELAY_MAX_PROBES).toBe(2);
    for (let i = 1; i < RELAY_ROUND_BACKOFF_MS.length; i += 1) {
      expect(RELAY_ROUND_BACKOFF_MS[i]).toBeGreaterThan(RELAY_ROUND_BACKOFF_MS[i - 1]);
    }
    expect(RELAY_HEAD_START_MS).toBeLessThan(RELAY_MANUAL_HEAD_START_MS);
  });
});
