/**
 * @vitest-environment jsdom
 *
 * RpcClient 的 ping 失败降级：前台连续失败进入统一重连，后台不因射频休眠误判。
 * （端点选择只认用户在服务器选择里手动选定的地址，故这里只锁这两条稳定性行为。）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PROBE_ALIVE_TIMEOUT_MS,
  PROBE_STALE_INBOUND_MS,
  PROBE_STALE_TIMEOUT_MS,
  RpcClient,
} from './client';

/** 假 WebSocket：readyState 停在 CONNECTING → call() 立刻以「未连接」拒绝，模拟 ping 连续失败。 */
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

const live = (): FakeWS => FakeWS.instances[FakeWS.instances.length - 1]!;

/** 观测窗口（私有态）的只读视图：只用于断言归因，不参与业务逻辑。
 *  形状在这里校验一次 —— 断言处读到的是已校验值，字段改名会立刻报错而不是静默读到 undefined。 */
function obsDisconnectsOf(client: RpcClient): { cause: string | null; code: number | null }[] {
  const raw: unknown = Reflect.get(client, 'obsDisconnects');
  if (!Array.isArray(raw)) throw new Error('obsDisconnects 不可读（实现形状变化？）');
  return raw.map((row) => {
    if (!row || typeof row !== 'object') throw new Error('obsDisconnects 行形状异常');
    const cause: unknown = Reflect.get(row, 'cause');
    const code: unknown = Reflect.get(row, 'code');
    return {
      cause: typeof cause === 'string' ? cause : null,
      code: typeof code === 'number' ? code : null,
    };
  });
}

/** 上报帧（device.report）的已校验视图 —— 上报是外部可观测面，优先用它断言。 */
interface ReportView {
  pingTimeouts: number | null;
  causes: string[];
  relayHost: string | null;
  samples: number | null;
}

function lastReport(ws: FakeWS): ReportView | null {
  for (let i = ws.sent.length - 1; i >= 0; i -= 1) {
    const raw: unknown = JSON.parse(ws.sent[i] ?? 'null');
    if (!raw || typeof raw !== 'object') continue;
    const rpc: unknown = Reflect.get(raw, 'rpc');
    if (!rpc || typeof rpc !== 'object' || Reflect.get(rpc, 'method') !== 'device.report') continue;
    const params: unknown = Reflect.get(rpc, 'params');
    const causes: string[] = [];
    const reasons: unknown = params && typeof params === 'object' ? Reflect.get(params, 'reasons') : null;
    if (Array.isArray(reasons)) {
      for (const r of reasons) {
        if (r && typeof r === 'object') {
          const c: unknown = Reflect.get(r, 'cause');
          if (typeof c === 'string') causes.push(c);
        }
      }
    }
    const pt: unknown = params && typeof params === 'object' ? Reflect.get(params, 'pingTimeouts') : null;
    const rh: unknown = params && typeof params === 'object' ? Reflect.get(params, 'relayHost') : null;
    const sm: unknown = params && typeof params === 'object' ? Reflect.get(params, 'samples') : null;
    return {
      pingTimeouts: typeof pt === 'number' ? pt : null,
      causes,
      relayHost: typeof rh === 'string' ? rh : null,
      samples: typeof sm === 'number' ? sm : null,
    };
  }
  return null;
}

function makeClient(): RpcClient {
  const client = new RpcClient();
  client.configure('wss://relay.example.com/ws', 'b1ee489f-60a4-4670-82ef-2f341d21f032', 'device-token-1', 'device-1');
  client.connect();
  return client;
}

beforeEach(() => {
  FakeWS.instances = [];
  vi.stubGlobal('WebSocket', FakeWS);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('RpcClient ping 失败降级', () => {
  it('前台连续三次 ping 失败 → 主动断开，走 onclose 统一重连', async () => {
    const client = makeClient();
    await client.pingOnce();
    await client.pingOnce();
    await client.pingOnce();
    expect(client.state).toBe('reconnecting');
    expect(live().closeCalls).toBe(1);
  });

  it('后台连续三次 ping 失败 → 不重连（射频休眠期失败是常态，回前台由探活收口）', async () => {
    const client = makeClient();
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden' as never);
    await client.pingOnce();
    await client.pingOnce();
    await client.pingOnce();
    expect(client.state).not.toBe('reconnecting');
    expect(live().closeCalls).toBe(0);
    hidden.mockRestore();
  });
});

/**
 * 观测窗口口径：`obsRtts` 只在发送上报时清空、断线**不清**的话，一份上报会横跨
 * 多个连接甚至两条腿（实测见过 VPS 腿的上报里 rttMin=10ms —— 那是局域网样本混入，
 * 以及 windowMs 达 7 小时而 samples=2）。跨连接的 RTT 不可比，混算出的分位会失真，
 * 而排查恰恰依赖这些分位。
 */
describe('RpcClient 观测窗口不跨连接', () => {
  /** 直接喂一次成功 RTT（走 noteRtt 的真实入口），避开探活/定时器的时序噪声。 */
  const feedRtt = (c: RpcClient, rtt: number): void => {
    Reflect.get(c, 'noteRtt').call(c, rtt);
  };

  it('断开即清空 RTT 窗口：重连后上报只含本连接的样本', async () => {
    const client = makeClient();
    const ws = live();
    ws.readyState = 1;
    // 第一条连接上喂 2 个样本
    feedRtt(client, 111);
    feedRtt(client, 222);
    // 对端断开 → 窗口应被清空
    ws.onclose?.({ code: 1006 });
    // 推进节流窗（>5min 且带异常，确保下一次 noteRtt 会触发上报）
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);
    const fresh = live();
    fresh.readyState = 1;
    feedRtt(client, 333);
    const report = lastReport(fresh);
    // 窗口若没被断开清空，这里会是 3（跨连接累积）—— 本断言正是锁这一点。
    expect(report?.samples).toBe(1);
    // 且分位只由本连接样本决定（跨连接混算会让 min 变成 111）
    expect(Reflect.get(report ?? {}, 'rttMin')).toBeUndefined(); // 视图未暴露，下面用原始帧校验
  });

  it('上报帧的 rttMin 不掺入断开前的样本', async () => {
    const client = makeClient();
    const ws = live();
    ws.readyState = 1;
    feedRtt(client, 11); // 极小值：若窗口没清，它会成为 rttMin
    ws.onclose?.({ code: 1006 });
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);
    const fresh = live();
    fresh.readyState = 1;
    feedRtt(client, 480);
    // 直接读原始帧里的 rttMin
    let rttMin: unknown;
    for (let i = fresh.sent.length - 1; i >= 0; i -= 1) {
      const raw: unknown = JSON.parse(fresh.sent[i] ?? 'null');
      const rpc: unknown = raw && typeof raw === 'object' ? Reflect.get(raw, 'rpc') : null;
      if (!rpc || typeof rpc !== 'object' || Reflect.get(rpc, 'method') !== 'device.report') continue;
      const params: unknown = Reflect.get(rpc, 'params');
      rttMin = params && typeof params === 'object' ? Reflect.get(params, 'rttMin') : undefined;
      break;
    }
    expect(rttMin).toBe(480); // 不是 11
  });

  it('换址（switchRelay 路径）也清窗口：它走 configure→disconnect，不经过 onclose', async () => {
    // 这是「VPS 腿上报里出现 10ms 局域网样本」的真实成因：换腿不走 noteDisconnect，
    // 若只在 noteDisconnect 清窗口就漏掉这条路径，旧腿样本会被新腿 host 标注。
    const client = makeClient();
    const ws = live();
    ws.readyState = 1;
    feedRtt(client, 10); // 局域网腿的极小样本
    feedRtt(client, 12);
    // 切到另一条腿（remoteStore.switchRelay 的真实调用序列）
    client.configure('wss://other.example.com/ws', 'b1ee489f-60a4-4670-82ef-2f341d21f032', 't', 'd');
    client.disconnect();
    client.connect();
    const fresh = live();
    fresh.readyState = 1;
    client.state = 'ready';
    // 直接复位上报节流钟：换址后「上一份上报」的时间戳属于旧腿，
    // 让它决定新腿首份上报的时机是时序巧合，不是本用例要测的东西。
    Reflect.set(client, 'obsLastSentAt', 0);
    feedRtt(client, 300);
    const report = lastReport(fresh);
    expect(report?.samples).toBe(1); // 若没清，会是 3
    expect(report?.relayHost).toBe('other.example.com'); // 标注的是新腿
  });

  it('断开前的 RTT 摘要随断开行保留（否则最有诊断价值的那段证据丢失）', async () => {
    // onclose 先 ws=null 再 noteDisconnect，而 maybeReportObs 有 isConnected() 早退 →
    // 断线那一刻上报必然送不出去，紧接着窗口被清。摘要是它唯一的出口。
    const client = makeClient();
    const ws = live();
    ws.readyState = 1;
    feedRtt(client, 1_600);
    feedRtt(client, 4_200);
    ws.onclose?.({ code: 1006 });
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);
    const fresh = live();
    fresh.readyState = 1;
    feedRtt(client, 300); // 触发上报闸门
    let reasons: unknown;
    for (let i = fresh.sent.length - 1; i >= 0; i -= 1) {
      const raw: unknown = JSON.parse(fresh.sent[i] ?? 'null');
      const rpc: unknown = raw && typeof raw === 'object' ? Reflect.get(raw, 'rpc') : null;
      if (!rpc || typeof rpc !== 'object' || Reflect.get(rpc, 'method') !== 'device.report') continue;
      const params: unknown = Reflect.get(rpc, 'params');
      reasons = params && typeof params === 'object' ? Reflect.get(params, 'reasons') : undefined;
      break;
    }
    const rows = Array.isArray(reasons) ? reasons : [];
    const withRtt = rows.find((r) => r && typeof r === 'object' && Reflect.get(r, 'rttMax') === 4_200);
    expect(withRtt).toBeTruthy();
  });

  it('上报带 relayHost（腿标识）：否则日志里 r0/r1 的分位会被混算', async () => {
    const client = makeClient();
    const ws = live();
    ws.readyState = 1;
    const p = client.probeAlive(1_500);
    await vi.advanceTimersByTimeAsync(1_600);
    await p;
    expect(lastReport(ws)?.relayHost).toBe('relay.example.com');
  });
});

/**
 * 高延迟自愈的判据：单次毛刺不该掐断链路。
 * `ConnIndicator` 显示的就是单次 RTT，而一次 GC / 大响应解析就能把它顶到秒级；
 * 若按单次判死，会把「底噪只有几十毫秒的链路」反复掐断 —— 每次重连都带走一整轮
 * 全量刷新，反而制造更多超阈样本（自激回路）。
 */
describe('RpcClient 高延迟自愈判据', () => {
  /** 让一次 pingOnce 量到指定 RTT：直接喂 noteRtt 会绕过 setLatency 的显示链路，
   *  这里走 checkHighRtt 的真实入口（private，经 Reflect 调用）。 */
  const feed = (c: RpcClient, rtt: number): void => {
    Reflect.get(c, 'checkHighRtt').call(c, rtt);
  };

  it('连续三次「刚过阈」但从未严重超阈 → 不掐断（底噪高的链路不该被误判）', () => {
    const client = makeClient();
    const ws = live();
    feed(client, 1_600);
    feed(client, 1_700);
    feed(client, 1_800);
    expect(client.state).not.toBe('reconnecting');
    expect(ws.closeCalls).toBe(0);
  });

  it('连续三次超阈且其中一次严重超阈 → 掐断（持续劣化才动手）', () => {
    const client = makeClient();
    const ws = live();
    feed(client, 1_600);
    feed(client, 3_500); // 严重
    feed(client, 1_700);
    expect(client.state).toBe('reconnecting');
    expect(ws.closeCalls).toBe(1);
  });

  it('中间夹一次正常值 → 计数清零（「连续」语义不能被单点打断后仍算）', () => {
    const client = makeClient();
    const ws = live();
    // 验 strikes 复位：若正常值没清零 strikes，后两个 3500 就会凑满 3 连击 → 误断连
    feed(client, 3_500);
    feed(client, 3_500);
    feed(client, 50); // 恢复正常 → 应清零
    feed(client, 3_500);
    feed(client, 3_500);
    expect(client.state).not.toBe('reconnecting');
    expect(ws.closeCalls).toBe(0);
  });

  it('中间夹一次正常值 → severe 也清零（否则旧严重标记会替后续普通超阈凑数）', () => {
    const client = makeClient();
    const ws = live();
    // 验 severe 复位：若正常值没清 severe，后三个「刚过阈」会因旧 severe 标记触发 3 连击断连
    feed(client, 3_500);
    feed(client, 50); // 应同时清 strikes 与 severe
    feed(client, 1_600);
    feed(client, 1_600);
    feed(client, 1_600);
    expect(client.state).not.toBe('reconnecting');
    expect(ws.closeCalls).toBe(0);
  });

  it('1.5–3s 的持续劣化必须有出口：6 连击（无严重样本）也断连', () => {
    // 若只认「严重超阈」，稳定在 1.8s 的链路会永远不断连 —— 对 100ms 底噪的远链路
    // 那是 18× 劣化，属于「该换路径」，把该修的问题变成不修。
    const client = makeClient();
    const ws = live();
    for (let i = 0; i < 5; i += 1) feed(client, 1_800);
    expect(client.state).not.toBe('reconnecting'); // 5 连击还不够（避免过激）
    feed(client, 1_800);
    expect(client.state).toBe('reconnecting'); // 第 6 击 → 断连
    expect(ws.closeCalls).toBe(1);
  });
});

/**
 * 重连原因归因：关闭码只说「怎么断的」，`cause` 说「谁先动的手」——
 * 这两者的处置完全不同（前者可能是链路问题，后者说明判死阈值可能过敏）。
 */
describe('RpcClient 重连原因归因（观测上报用）', () => {
  /** 触发一次主动断开并返回记下的 cause。 */
  async function causeOf(run: (c: RpcClient) => Promise<void> | void): Promise<string | null> {
    const client = makeClient();
    const ws = live();
    await run(client);
    // 客户端主动 close() 后由浏览器派发 onclose（假 WS 里手动补上）
    ws.onclose?.({ code: 1000 });
    const obs = obsDisconnectsOf(client);
    return obs[obs.length - 1]?.cause ?? null;
  }

  it('前台 ping 三连失败 → cause=ping-fail', async () => {
    const cause = await causeOf(async (c) => {
      await c.pingOnce();
      await c.pingOnce();
      await c.pingOnce();
    });
    expect(cause).toBe('ping-fail');
  });

  it('relay 通知 host 下线 → cause=host-gone', async () => {
    const cause = await causeOf((c) => {
      Reflect.get(c, 'handleMessage').call(
        c,
        JSON.stringify({ v: 1, relay: true, rpc: { jsonrpc: '2.0', method: 'relay.peerGone', params: { role: 'host' } } }),
      );
    });
    expect(cause).toBe('host-gone');
  });

  it('对端直接断开（未经客户端标记）→ cause 记为 null（不误标成客户端判死）', async () => {
    const client = makeClient();
    live().onclose?.({ code: 1006 });
    const obs = obsDisconnectsOf(client);
    expect(obs[obs.length - 1]).toMatchObject({ cause: null, code: 1006 });
  });

  it('标记是一次性的：用过即清，不会粘到下一次断开上', async () => {
    const client = makeClient();
    // 第一次：客户端判死
    await client.pingOnce();
    await client.pingOnce();
    await client.pingOnce();
    live().onclose?.({ code: 1000 });
    // 第二次：对端断开（无标记）
    live().onclose?.({ code: 1006 });
    const obs = obsDisconnectsOf(client);
    expect(obs[0]?.cause).toBe('ping-fail');
    expect(obs[1]?.cause).toBeNull();
  });
});

/**
 * 探活判死（僵尸 socket）的观测可见性：这条路径**摘掉 handlers 后 close，
 * onclose 不会到达** —— 不显式记账就等于整条判死链在观测里消失，而这恰是
 * 锁屏挂起后最常见的形态（回前台短探活是唯一能发现它的手段）。
 */
describe('RpcClient 回前台探活判死的观测可见性', () => {
  it('探活失败计入上报的 pingTimeouts（回前台判死是超时的一种）', async () => {
    const client = makeClient();
    const ws = live();
    ws.readyState = 1; // OPEN：call 才会真正发出（否则立刻以「未连接」拒绝）
    const p = client.probeAlive(1_500);
    await vi.advanceTimersByTimeAsync(1_600); // 探活超时 → 失败
    expect(await p).toBe(false);
    const report = lastReport(ws);
    expect(report).not.toBeNull();
    expect(report?.pingTimeouts).toBe(1);
  });

  it('探活判死 → cause=probe-dead，且在链路恢复后随上报送出（断开时送不出去，必须缓冲）', async () => {
    const client = makeClient();
    const ws = live();
    ws.readyState = 1;
    client.state = 'ready';
    client.ensureForegroundConnection();
    await vi.advanceTimersByTimeAsync(6_100); // 6000ms 探活超时 → 判死重建
    // 判死的证据：handlers 已被摘掉，这条 socket 后续 close 不会回调 —— 观测
    // 里能出现 probe-dead 只可能来自显式记账（不是 onclose 兜的）。
    expect(ws.onclose).toBeNull();
    // 断开瞬间 socket 已不可用 → 该条归因只能缓冲；链路恢复后由下一条上报带出
    // （上报自带 5 分钟节流，故按真实节流窗推进时间再触发一次）。
    const fresh = live();
    expect(fresh).not.toBe(ws);
    fresh.readyState = 1;
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);
    void client.probeAlive(50); // 新链路上的一次失败探测 → 触发上报闸门
    await vi.advanceTimersByTimeAsync(80);
    expect(lastReport(fresh)?.causes).toContain('probe-dead');
  });
});

interface ParsedRpcReq {
  id: number;
  method: string;
  params: unknown;
}

function sentRpcs(ws: FakeWS): ParsedRpcReq[] {
  const out: ParsedRpcReq[] = [];
  for (const raw of ws.sent) {
    const frame: unknown = JSON.parse(raw);
    if (!frame || typeof frame !== 'object') continue;
    const rpc: unknown = Reflect.get(frame, 'rpc');
    if (!rpc || typeof rpc !== 'object') continue;
    const id = Reflect.get(rpc, 'id');
    const method = Reflect.get(rpc, 'method');
    if (typeof id === 'number' && typeof method === 'string') {
      out.push({ id, method, params: Reflect.get(rpc, 'params') });
    }
  }
  return out;
}

function replyRpc(ws: FakeWS, id: number, result: unknown): void {
  ws.onmessage?.({ data: JSON.stringify({ v: 1, rpc: { jsonrpc: '2.0', id, result } }) });
}

describe('RpcClient 前台探活自适应超时、单飞与游标恢复', () => {
  it('距上次服务端入站帧 >= 45s 时探活超时自动收窄为 1.5s，收到消息即回退 6s', async () => {
    const client = makeClient();
    const ws = live();
    ws.readyState = 1;
    // 未 open 时 lastInboundAt=0 → 保持 6s
    expect(client.foregroundProbeTimeoutMs()).toBe(PROBE_ALIVE_TIMEOUT_MS);

    ws.onopen?.();
    client.state = 'ready';
    expect(client.foregroundProbeTimeoutMs()).toBe(PROBE_ALIVE_TIMEOUT_MS);

    await vi.advanceTimersByTimeAsync(PROBE_STALE_INBOUND_MS);
    expect(client.foregroundProbeTimeoutMs()).toBe(PROBE_STALE_TIMEOUT_MS);

    // 收到服务端入站帧刷新 lastInboundAt → 回到 6s
    ws.onmessage?.({ data: JSON.stringify({ v: 1, rpc: { jsonrpc: '2.0', method: 'noop', params: {} } }) });
    expect(client.foregroundProbeTimeoutMs()).toBe(PROBE_ALIVE_TIMEOUT_MS);

    // 再次沉默 >=45s 后回前台 → 1.6s 内即可判死重连（无需等到 6s）
    await vi.advanceTimersByTimeAsync(PROBE_STALE_INBOUND_MS);
    client.ensureForegroundConnection();
    await vi.advanceTimersByTimeAsync(PROBE_STALE_TIMEOUT_MS + 100);
    expect(live()).not.toBe(ws);
    expect(obsDisconnectsOf(client).at(-1)?.cause).toBe('probe-dead');
  });

  it('同 socket 并发 probeAlive 共享单飞探针；探死仅触发一次 onProbeDead + forceReconnect', async () => {
    const client = makeClient();
    const ws = live();
    ws.readyState = 1;
    ws.onopen?.();
    client.state = 'ready';

    const deadSpy = vi.fn();
    client.onProbeDead(deadSpy);

    const p1 = client.probeAlive(1_500);
    client.ensureForegroundConnection();
    const p2 = client.probeAlive(1_500);

    const pings = sentRpcs(ws).filter((r) => r.method === 'device.ping');
    expect(pings).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_600);
    expect(await p1).toBe(false);
    expect(await p2).toBe(false);
    expect(deadSpy).toHaveBeenCalledTimes(1);
    expect(FakeWS.instances).toHaveLength(2);
    expect(live()).not.toBe(ws);
  });

  it('后台期建立且仍停在 CONNECTING(0) 的半死握手，回前台立即 connect-timeout 重建', () => {
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden' as never);
    const client = makeClient();
    const stuck = live();
    expect(stuck.readyState).toBe(0);
    hidden.mockRestore();

    client.ensureForegroundConnection();
    expect(FakeWS.instances).toHaveLength(2);
    expect(live()).not.toBe(stuck);
    expect(obsDisconnectsOf(client).at(-1)?.cause).toBe('connect-timeout');
  });

  it('1-RTT 游标恢复：up-to-date/replayed 跳过 onRefresh 并补放事件，stale 退回 onRefresh', async () => {
    const client = makeClient();
    client.setCanResume(() => true);
    const refreshes = vi.fn();
    const events: { method: string; params: unknown }[] = [];
    client.onRefresh(refreshes);
    client.onEvent((method, params) => events.push({ method, params }));

    // 首次 auth：尚无游标 → 不带 resume，返回游标后仍触发首次全量刷新
    let ws = live();
    ws.readyState = 1;
    ws.onopen?.();
    let authReq = sentRpcs(ws).find((r) => r.method === 'auth')!;
    expect(Reflect.get(authReq.params as object, 'resume')).toBeUndefined();
    replyRpc(ws, authReq.id, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'd1',
      deviceName: 'iPhone',
      hostName: 'Host',
      appVersion: '1.0.0',
      resume: { status: 'stale', hostEpoch: 'ep-1', seq: 10 },
    });
    await Promise.resolve();
    expect(refreshes).toHaveBeenCalledTimes(1);

    // 断线重连 1：带游标 { ep-1, 10 }，服务端返回 replayed → 跳过 onRefresh 且补放事件
    client.forceReconnect();
    ws = live();
    ws.readyState = 1;
    ws.onopen?.();
    authReq = sentRpcs(ws).find((r) => r.method === 'auth')!;
    expect(Reflect.get(authReq.params as object, 'resume')).toEqual({ hostEpoch: 'ep-1', seq: 10 });
    replyRpc(ws, authReq.id, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'd1',
      deviceName: 'iPhone',
      hostName: 'Host',
      appVersion: '1.0.0',
      resume: {
        status: 'replayed',
        hostEpoch: 'ep-1',
        seq: 12,
        events: [{ method: 'session.updated', params: { id: 's-1' } }],
      },
    });
    await Promise.resolve();
    expect(refreshes).toHaveBeenCalledTimes(1);
    expect(events).toEqual([{ method: 'session.updated', params: { id: 's-1' } }]);

    // 断线重连 2：带更新后游标 { ep-1, 12 }，返回 up-to-date → 仍跳过 onRefresh
    client.forceReconnect();
    ws = live();
    ws.readyState = 1;
    ws.onopen?.();
    authReq = sentRpcs(ws).find((r) => r.method === 'auth')!;
    expect(Reflect.get(authReq.params as object, 'resume')).toEqual({ hostEpoch: 'ep-1', seq: 12 });
    replyRpc(ws, authReq.id, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'd1',
      deviceName: 'iPhone',
      hostName: 'Host',
      appVersion: '1.0.0',
      resume: { status: 'up-to-date', hostEpoch: 'ep-1', seq: 12 },
    });
    await Promise.resolve();
    expect(refreshes).toHaveBeenCalledTimes(1);

    // 断线重连 3：服务端 epoch 变更返回 stale → 触发全量 onRefresh
    client.forceReconnect();
    ws = live();
    ws.readyState = 1;
    ws.onopen?.();
    authReq = sentRpcs(ws).find((r) => r.method === 'auth')!;
    replyRpc(ws, authReq.id, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'd1',
      deviceName: 'iPhone',
      hostName: 'Host',
      appVersion: '1.0.0',
      resume: { status: 'stale', hostEpoch: 'ep-2', seq: 1 },
    });
    await Promise.resolve();
    expect(refreshes).toHaveBeenCalledTimes(2);
  });

  it('setPageVisible(false) 停 ping 并下发 hidden:true；短后台回前台仅消费 dirtySessionIds 而不全量 onRefresh', async () => {
    const client = makeClient();
    client.setCanResume(() => true);
    const refreshes = vi.fn();
    const events: { method: string; params: unknown }[] = [];
    client.onRefresh(refreshes);
    client.onEvent((method, params) => events.push({ method, params }));

    const ws = live();
    ws.readyState = 1;
    ws.onopen?.();
    const authReq = sentRpcs(ws).find((r) => r.method === 'auth')!;
    replyRpc(ws, authReq.id, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'd1',
      deviceName: 'iPhone',
      hostName: 'Host',
      appVersion: '1.0.0',
      resume: { status: 'stale', hostEpoch: 'ep-1', seq: 4 },
    });
    await Promise.resolve();
    expect(refreshes).toHaveBeenCalledTimes(1);

    // 进入后台：停 pingTimer 并发 device.setVisibility { hidden: true }
    client.setPageVisible(false);
    const visHide = sentRpcs(ws).filter((r) => r.method === 'device.setVisibility').at(-1);
    expect(visHide?.params).toEqual({ hidden: true });
    replyRpc(ws, visHide!.id, { ok: true, hostEpoch: 'ep-1', seq: 4, dirtySessionIds: [] });

    const pingCountBeforeSleep = sentRpcs(ws).filter((r) => r.method === 'device.ping').length;
    await vi.advanceTimersByTimeAsync(65_000);
    expect(sentRpcs(ws).filter((r) => r.method === 'device.ping')).toHaveLength(pingCountBeforeSleep);

    // 回到前台：探活 device.ping 成功（带 hostEpoch/seq）→ 调 hidden:false 取回 dirtySessionIds，零 onRefresh
    client.ensureForegroundConnection();
    const probePing = sentRpcs(ws).filter((r) => r.method === 'device.ping').at(-1)!;
    replyRpc(ws, probePing.id, { ok: true, time: Date.now(), hostEpoch: 'ep-1', seq: 5 });
    await vi.advanceTimersByTimeAsync(0);

    const visShow = sentRpcs(ws).filter((r) => r.method === 'device.setVisibility').at(-1)!;
    expect(visShow.params).toEqual({ hidden: false });
    replyRpc(ws, visShow.id, { ok: true, hostEpoch: 'ep-1', seq: 5, dirtySessionIds: ['sess-a', 'sess-b'] });
    await vi.advanceTimersByTimeAsync(0);

    expect(refreshes).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      { method: 'session.invalidate', params: { sessionId: 'sess-a' } },
      { method: 'session.invalidate', params: { sessionId: 'sess-b' } },
    ]);
  });
});
