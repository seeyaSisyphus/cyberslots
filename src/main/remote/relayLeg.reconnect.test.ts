/**
 * 重连退避曲线 + 连接失败时的解析体检接线。
 *
 * 曲线为什么断言纯函数而不是等真实定时器：8s / 30s 量级的真实等待在用例里不可接受，
 * 而曲线语义全在 reconnectDelayMs 一处 —— 导出直接断言，比用假定时器驱动整条腿更贴近
 * 被改的那行。回归点有二：上限又被人调回 30s、「被顶替 / 密钥错」被连带压快。
 *
 * 接线为什么用真 ws 打一个刚关闭的端口：要的是**真实** error 事件，ECONNREFUSED 立刻就
 * 到（不像握手中止那样要等 10s 超时）。体检本身由 mock 顶掉 —— 它的判定面在
 * relayDnsDiagnostic.test.ts 单独测，这里只验证「腿把结论接到了哪」。
 *
 * 同步点全落在真实事件（close 回调）与调度屏障（setImmediate）上，不用固定时长等待。
 */
import { createServer } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('./relayDnsDiagnostic', () => ({ diagnoseRelayDns: vi.fn() }));

import { diagnoseRelayDns } from './relayDnsDiagnostic';
import { RelayLeg, reconnectDelayMs, type RelayLegCallbacks } from './relayLeg';

const mockedDiagnose = vi.mocked(diagnoseRelayDns);
const legs: RelayLeg[] = [];

beforeEach(() => {
  mockedDiagnose.mockReset();
});

afterEach(() => {
  for (const leg of legs.splice(0)) leg.dispose();
});

/** 一个刚被关掉、当前无人监听的本地端口：连它必得 ECONNREFUSED（立刻 error）。 */
async function closedPort(): Promise<number> {
  const server = createServer();
  const listening = Promise.withResolvers<number>();
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    listening.resolve(address.port);
  });
  const port = await listening.promise;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** 调度屏障（非时长等待）：drain nextTick/microtask，让体检的 then 落地。 */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface LegHooks {
  onState?: () => void;
  onClose?: () => void;
}

function makeLeg(port: number, hooks: LegHooks = {}): RelayLeg {
  const cb: RelayLegCallbacks = {
    resolveAuth: () => ({ hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032', secret: 'test-secret' }),
    alive: () => true,
    onMessage: () => undefined,
    onOpen: () => undefined,
    onClose: () => hooks.onClose?.(),
    onState: () => hooks.onState?.(),
  };
  const leg = new RelayLeg(`ws://127.0.0.1:${port}/ws`, 'r0', cb);
  legs.push(leg);
  return leg;
}

/** 连到一个闭端口，等到本腿的 close 回调 —— 此刻 error 处理与体检启动必已执行。 */
async function connectAndFail(hooks: LegHooks = {}): Promise<RelayLeg> {
  const closed = Promise.withResolvers<void>();
  const leg = makeLeg(await closedPort(), {
    ...hooks,
    onClose: () => {
      hooks.onClose?.();
      closed.resolve();
    },
  });
  leg.connect();
  await closed.promise;
  return leg;
}

describe('reconnectDelayMs', () => {
  it('正常重连 1s→2s→4s→8s，上限 8s', () => {
    expect([0, 1, 2, 3, 4, 12].map((n) => reconnectDelayMs(n, false))).toEqual([
      1_000, 2_000, 4_000, 8_000, 8_000, 8_000,
    ]);
  });

  it('被顶替 / 密钥错仍是 30s 固定慢档（不随上限一起压快）', () => {
    expect(reconnectDelayMs(0, true)).toBe(30_000);
    expect(reconnectDelayMs(9, true)).toBe(30_000);
  });
});

describe('RelayLeg 失败时的解析体检接线', () => {
  it('结论可行动（fake-ip）→ 顶进 lastError 并推送状态', async () => {
    mockedDiagnose.mockResolvedValue({ kind: 'fake-ip', message: '中继域名解析到 fake-ip（198.18.0.17）' });
    let pushes = 0;
    const leg = await connectAndFail({
      onState: () => {
        pushes += 1;
      },
    });
    await settle();
    expect(mockedDiagnose).toHaveBeenCalledWith('127.0.0.1');
    expect(leg.lastError).toContain('fake-ip');
    expect(pushes).toBeGreaterThan(0);
  });

  it('结论不可行动（ok）→ 保留 ws 的原始错误', async () => {
    mockedDiagnose.mockResolvedValue({ kind: 'ok' });
    const leg = await connectAndFail();
    await settle();
    expect(leg.lastError?.toLowerCase()).toContain('econnrefused');
  });

  it('拆除后的过期结论不得写回（序号守卫）', async () => {
    const pending = Promise.withResolvers<{ kind: 'fake-ip'; message: string }>();
    mockedDiagnose.mockReturnValue(pending.promise);
    const leg = await connectAndFail();
    const raw = leg.lastError;
    leg.dispose();
    pending.resolve({ kind: 'fake-ip', message: '中继域名解析到 fake-ip（198.18.0.17）' });
    await settle();
    expect(leg.lastError).toBe(raw);
  });

  it('体检在途时写入的权威文案（4003 密钥错）不得被过期结论盖掉', async () => {
    // 「序号守卫」只管得住新起体检与拆除：onClose(4003/4000/4001) 与凭据失败都不重排
    // 序号，却写着用户真正要做的事。这里走真实链路复现：attempt N 失败（ECONNREFUSED）
    // → 体检在途 → 立即重连握手成功却被 relay 以 4003 拒绝（onClose 写入「核对
    // RELAY_HOST_SECRET」）→ 旧体检这时才拿到 fake-ip 结论。没有快照比对，结论会把
    // 那句权威文案盖成「去看 DNS」—— 方向正好相反。
    const pending = Promise.withResolvers<{ kind: 'fake-ip'; message: string }>();
    mockedDiagnose.mockReturnValue(pending.promise);
    let closes = 0;
    const rejected = Promise.withResolvers<void>();
    const leg = await connectAndFail({
      onClose: () => {
        closes += 1;
        if (closes === 2) rejected.resolve(); // 第一次 ECONNREFUSED，第二次 4003
      },
    });
    // 同一个端口先空（造出第一次失败），再把真正的 relay 立起来。
    const wss = new WebSocketServer({ host: '127.0.0.1', port: Number(new URL(leg.url).port) });
    await new Promise<void>((resolve, reject) => {
      wss.once('listening', () => resolve());
      wss.once('error', reject);
    });
    wss.on('connection', (socket) => socket.close(4003, 'bad secret'));
    leg.checkWake(); // 立即重连（清掉退避排队），不去等抖动定时器
    await rejected.promise;
    expect(leg.lastError).toContain('RELAY_HOST_SECRET');
    expect(mockedDiagnose).toHaveBeenCalledTimes(1); // 过期结论仍来自第一次失败那次体检

    pending.resolve({ kind: 'fake-ip', message: '中继域名解析到 fake-ip（198.18.0.17）' });
    await settle();
    expect(leg.lastError).toContain('RELAY_HOST_SECRET'); // 权威文案守住

    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });
});
