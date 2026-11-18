/**
 * @vitest-environment jsdom
 *
 * 中继故障自动切换（PTC + D）定向回归 —— 方案 §7.2 T2 全量用例。
 *
 * 守 契约 472：探测胜者只挂起，当前腿确认失败后才自动换腿（健康/在途连接绝不抢跑），
 * 换腿时给 5s 浮动提示；自动尝试不落库，ready 后才提交偏好。
 *
 * 两组断言，各自证明不同的东西：
 *  1. **RelayFailover 状态机**（fake deps）：head start / 探测胜者挂起与兑现 / 8s 墙钟 /
 *     3.5s grace / 退避轮 / 隐藏页 / 回前台补卡 / 计时器幂等。deps 全部可观察，所以每条
 *     断言都能被「改坏实现」打红（契约 203）。
 *  2. **store 接线**（mock RpcClient + 可注入探测）：bootstrap / switchRelay 端点所有权
 *     / 同址 no-op / 非法 URL / onRevoked / 配对态静默 / auth 窗口刷新守卫。
 *
 * 为什么不真连 WebSocket：探测与真连接的真实时序需要真机（§7.5），单测只钉状态机
 * 与「谁在什么时候写了哪个字段」。测试里没有真 socket，也没有真 token。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 捕获 store 接线注册的回调 + 可注入探测结果。用 vi.hoisted 是因为 vi.mock 工厂被
// 提升到文件顶部，普通顶层变量在那时还是 TDZ。
const h = vi.hoisted(() => ({
  stateCbs: [] as Array<(state: string) => void>,
  revokedCbs: [] as Array<() => void>,
  probeCalls: [] as string[],
  probeImpl: null as null | ((url: string, hostId: string) => Promise<unknown>),
}));

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
  const { RpcClientMockClass } = await import('@test/rpcClientMock');
  const Mock = RpcClientMockClass({
    methods: {
      onState: (cb: (state: string) => void) => {
        h.stateCbs.push(cb);
        return () => {
          const i = h.stateCbs.indexOf(cb);
          if (i >= 0) h.stateCbs.splice(i, 1);
        };
      },
      onRevoked: (cb: () => void) => {
        h.revokedCbs.push(cb);
        return () => {
          const i = h.revokedCbs.indexOf(cb);
          if (i >= 0) h.revokedCbs.splice(i, 1);
        };
      },
    },
  });
  return {
    ...orig,
    RpcClient: Mock,
    // store 的 supervisor 探测入口：默认 timeout；用例可改成 reachable 或挂起。
    probeRelayReachability: (url: string, hostId: string) => {
      h.probeCalls.push(url);
      const impl = h.probeImpl;
      return impl ? impl(url, hostId) : Promise.resolve({ url, status: 'timeout', ms: 1 });
    },
  };
});

import {
  client,
  createRelayFailover,
  refreshAllOnNavigate,
  useRemoteStore,
  type ConnRecoveryReason,
  type RelayFailoverDeps,
  type RelayFailoverPatch,
  type RelayFailoverSnapshot,
} from './remoteStore';
import { translate } from '../i18n';
import type { ClientState, ReconnectCause, RelayProbeResult, RelayProbeStatus } from '../rpc/client';

const VPS = 'wss://vps.example/ws';
const LAN = 'wss://lan.example/ws';
const LAN2 = 'wss://lan2.example/ws';
const LAN3 = 'wss://lan3.example/ws';

const PERSISTED_KEYS = [
  'deviceId',
  'deviceName',
  'deviceToken',
  'draftFiles',
  'drafts',
  'hostId',
  'locallyRead',
  'queues',
  'relayCandidates',
  'relayUrl',
];

// ============================================================ 1) 状态机（fake deps）

interface PendingProbe {
  url: string;
  signal: AbortSignal;
  resolve: (r: RelayProbeResult) => void;
  reject: (e: unknown) => void;
}

interface HarnessOptions {
  relayUrl?: string;
  clientRelayUrl?: string;
  candidates?: string[];
  token?: string;
  connState?: ClientState;
}

function makeHarness(opts: HarnessOptions = {}) {
  // 可推进的墙钟：fake timers 只负责触发回调，now() 与 tick 同步推进，避免依赖
  // vitest 是否 fake Date（契约 322 的 fake timers 纪律）。
  let clock = 1_000_000;
  const state: RelayFailoverSnapshot = {
    relayUrl: opts.relayUrl ?? VPS,
    clientRelayUrl: opts.clientRelayUrl ?? '',
    relayCandidates: opts.candidates ?? [VPS, LAN],
    hostId: 'host-1',
    deviceToken: opts.token ?? 'tok-1',
    deviceId: 'dev-1',
    connState: opts.connState ?? 'disconnected',
  };
  const patches: RelayFailoverPatch[] = [];
  const applied: Array<{ url: string; cause: ReconnectCause }> = [];
  /** 与 applied 同序：本次 applyAttempt 是否要求「强制重建」（同址忙态也不得早退）。 */
  const appliedForce: boolean[] = [];
  const committed: string[] = [];
  /** 自动换腿的 5s 提示被触发的时刻（每条 = 一次真实换腿）。 */
  const announcements: number[] = [];
  const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
  const probes: PendingProbe[] = [];
  const visibility: Array<(visible: boolean) => void> = [];

  const deps: RelayFailoverDeps = {
    snapshot: () => ({ ...state, relayCandidates: [...state.relayCandidates] }),
    applyAttempt: (url, cause, force) => {
      applied.push({ url, cause });
      appliedForce.push(force === true);
      state.clientRelayUrl = url;
      return true;
    },
    probe: (url, _hostId, signal) =>
      new Promise<RelayProbeResult>((resolve, reject) => {
        probes.push({ url, signal, resolve, reject });
      }),
    onState: () => () => undefined,
    subscribeVisibility: (cb) => {
      visibility.push(cb);
      return () => undefined;
    },
    publish: (patch) => patches.push(patch),
    commitRelay: (url) => committed.push(url),
    announceAutoSwitch: () => announcements.push(clock),
    now: () => clock,
    log: (event, data) => logs.push({ event, data }),
  };

  const failover = createRelayFailover(deps);
  return {
    failover,
    state,
    patches,
    applied,
    appliedForce,
    committed,
    announcements,
    logs,
    probes,
    visibility,
    now: () => clock,
    lastPatch: () => patches[patches.length - 1],
    emit(clientState: ClientState) {
      state.connState = clientState;
      failover.onState(clientState);
    },
    async tick(ms = 0): Promise<void> {
      clock += ms;
      await vi.advanceTimersByTimeAsync(ms);
    },
  };
}

function probeResult(url: string, status: RelayProbeStatus, ms = 1): RelayProbeResult {
  return { url, status, ms };
}

describe('RelayFailover 状态机（T2 fake deps）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('T2-1 冷启动 head start：399ms 零探测、400ms 才探非活跃候选（最多 2 条）', async () => {
    // 改坏：删掉 head start（立即 startProbes）→ 399ms 断言红。
    const h1 = makeHarness({ candidates: [VPS, LAN, LAN2, LAN3] });
    h1.failover.start('cold');
    expect(h1.applied, '当前腿先拿真连接').toEqual([{ url: VPS, cause: null }]);

    await h1.tick(399);
    expect(h1.probes, 'head start 窗口内绝不探测').toHaveLength(0);
    await h1.tick(1);
    expect(h1.probes.map((p) => p.url), '只探非活跃候选且上限 2').toEqual([LAN, LAN2]);
    h1.failover.dispose();
  });

  it('T2-2 单次 reconnecting 不算确认失败：当前腿 12s 恢复预算到点才兑现挂起胜者', async () => {
    // 改坏：onLost 直接置 legFailed → reconnecting 后 applied 断言立刻红（21:58 真机误切）。
    const h1 = makeHarness({ candidates: [VPS, LAN, LAN2] });
    h1.failover.start('cold');
    await h1.tick(400);
    expect(h1.probes).toHaveLength(2);

    h1.probes[1]!.resolve(probeResult(LAN2, 'reachable', 20));
    await h1.tick(0);

    expect(h1.applied, '在途连接绝不被探测抢跑').toEqual([{ url: VPS, cause: null }]);
    expect(h1.announcements, '未换腿不弹提示').toHaveLength(0);
    expect(h1.probes[0]!.signal.aborted, '胜者产生即取消其它探测').toBe(true);
    expect(h1.committed, 'ready 前绝不提交持久化偏好').toEqual([]);
    expect(h1.state.relayUrl, '自动尝试只改 client 目标').toBe(VPS);

    // 一次 WebSocket 瞬断 ≠ 当前线路持续不可用；先保留当前腿恢复预算。
    h1.emit('reconnecting');
    await h1.tick(0);
    expect(h1.applied, '单次 reconnecting 不得立即换腿').toEqual([{ url: VPS, cause: null }]);
    expect(h1.announcements).toHaveLength(0);
    await h1.tick(11_999);
    expect(h1.applied, '恢复预算未到仍不换腿').toEqual([{ url: VPS, cause: null }]);
    await h1.tick(1);
    expect(h1.applied.at(-1)).toEqual({ url: LAN2, cause: 'relay-rotate' });
    expect(h1.announcements, '确认持续失败并换腿时弹 5s 提示').toHaveLength(1);
    expect(h1.committed).toEqual([]);

    // 迟到结果（旧世代）不得覆盖胜者。
    h1.probes[0]!.resolve(probeResult(LAN, 'reachable', 30));
    await h1.tick(0);
    expect(h1.applied.filter((a) => a.cause === 'relay-rotate')).toHaveLength(1);
    h1.failover.dispose();
  });

  it('T2-2b 挂起期间当前腿瞬断后 ready：胜者作废、零换腿零提示', async () => {
    // 改坏：onLost 立即兑现 pendingWinner → ready 前 applied/announcements 断言红。
    const h1 = makeHarness({ candidates: [VPS, LAN] });
    h1.failover.start('cold');
    await h1.tick(400);
    h1.probes[0]!.resolve(probeResult(LAN, 'reachable', 10));
    await h1.tick(0);
    expect(h1.applied).toHaveLength(1);

    h1.emit('reconnecting');
    await h1.tick(1_000);
    expect(h1.applied, 'Wi-Fi 仍在、WebSocket 瞬断也不立即切 VPS').toHaveLength(1);
    expect(h1.announcements).toHaveLength(0);
    h1.emit('ready');
    await h1.tick(0);
    expect(h1.applied, '当前腿自愈就不换').toHaveLength(1);
    expect(h1.announcements).toHaveLength(0);
    expect(h1.committed).toEqual([VPS]);
    h1.failover.dispose();
  });

  it('T2-2c 当前腿黑洞（无 lost 事件）：12s 预算到点才兑现挂起的胜者', async () => {
    // 改坏：探测胜者绕过 attempt deadline → 11.999s 断言红（在途连接被抢跑）。
    const h1 = makeHarness({ candidates: [VPS, LAN] });
    h1.failover.start('cold');
    await h1.tick(400);
    h1.probes[0]!.resolve(probeResult(LAN, 'reachable', 10));
    await h1.tick(0);
    expect(h1.applied, '当前腿仍在连接：胜者挂起').toHaveLength(1);
    expect(h1.announcements).toHaveLength(0);

    await h1.tick(11_999);
    expect(h1.applied, '12s 预算未到不换腿').toHaveLength(1);
    await h1.tick(1);
    expect(h1.applied.at(-1), '预算到点才兑现').toEqual({ url: LAN, cause: 'relay-rotate' });
    expect(h1.announcements).toHaveLength(1);
    h1.failover.dispose();
  });

  it('T2-2d 换到备用后，新当前腿单次瞬断也重新获得 12s 恢复预算', async () => {
    // 改坏：switchTo 不重置 legFailed → 备用的一次瞬断会立即再切走（本用例红）。
    const h1 = makeHarness({ candidates: [VPS, LAN] });
    h1.failover.start('cold');
    await h1.tick(400);
    h1.probes[0]!.resolve(probeResult(LAN, 'reachable', 10));
    await h1.tick(12_000);
    expect(h1.applied.at(-1)).toEqual({ url: LAN, cause: 'relay-rotate' });

    h1.emit('reconnecting');
    await h1.tick(0);
    const probe = h1.probes.at(-1)!;
    expect(probe.url).toBe(VPS);
    probe.resolve(probeResult(VPS, 'reachable', 12));
    await h1.tick(0);
    expect(h1.applied.filter((a) => a.cause === 'relay-rotate'), '新腿不能被旧失败状态立刻切走').toHaveLength(1);
    expect(h1.announcements).toHaveLength(1);

    await h1.tick(11_999);
    expect(h1.applied.filter((a) => a.cause === 'relay-rotate')).toHaveLength(1);
    await h1.tick(1);
    expect(h1.applied.at(-1)).toEqual({ url: VPS, cause: 'relay-rotate' });
    expect(h1.announcements).toHaveLength(2);
    h1.failover.dispose();
  });

  it('T2-4 8s 墙钟出卡（7.999s waiting / 8.000s failed）且原因映射正确', async () => {
    // 改坏：删 recovery timer → 永远 waiting；把 4004 归 unreachable → reason 断言红。
    const table: Array<[RelayProbeStatus, ConnRecoveryReason]> = [
      ['host-offline', 'host-offline'],
      ['capacity', 'capacity'],
      ['timeout', 'timeout'],
      ['unreachable', 'unreachable'],
    ];
    for (const [status, reason] of table) {
      const h1 = makeHarness({ candidates: [VPS, LAN] });
      h1.failover.start('cold');
      await h1.tick(400);
      h1.probes[0]!.resolve(probeResult(LAN, status));
      await h1.tick(0);
      expect(h1.lastPatch()?.connRecoveryReason, `${status} 的原因映射`).toBe(reason);

      await h1.tick(7_599); // 从 start 起算 7.999s
      expect(h1.lastPatch()?.connRecovery, '7.999s 仍为等待态').not.toBe('failed');
      await h1.tick(1); // 8.000s
      expect(h1.lastPatch()).toMatchObject({
        connRecovery: 'failed',
        connRecoveryReason: reason,
      });
      h1.failover.dispose();
      vi.clearAllTimers();
    }
  });

  it('T2-5 卡片出现不取消在途尝试：8s failed 后 8.5s ready → idle 且卡消失', async () => {
    // 改坏：8s 时 disconnect/cancel attempt → 这里永远等不到 ready 清卡。
    const h1 = makeHarness({ candidates: [VPS, LAN] });
    h1.failover.start('cold');
    await h1.tick(8_000);
    expect(h1.lastPatch()?.connRecovery).toBe('failed');
    expect(h1.applied).toHaveLength(1);

    await h1.tick(500);
    h1.emit('ready');
    expect(h1.lastPatch()).toMatchObject({
      connRecovery: 'idle',
      connRecoveryReason: null,
      connDownSince: null,
      connFailureAttempts: 0,
    });
    expect(h1.committed).toEqual([VPS]);
    expect(h1.failover.getPhase()).toBe('idle');
    h1.failover.dispose();
  });

  it('T2-6 已连接掉线 3.5s grace：3499ms 零换腿、3500ms 才探测/重试', async () => {
    // 改坏：grace 改 0 → 3499ms 已有 applyAttempt（M7）。
    const h1 = makeHarness({ connState: 'ready', clientRelayUrl: VPS, candidates: [VPS, LAN] });
    h1.emit('reconnecting');
    expect(h1.failover.getPhase()).toBe('grace');

    await h1.tick(3_499);
    expect(h1.applied, '宽限内零换腿').toHaveLength(0);
    h1.emit('reconnecting'); // 重复 reconnecting 事件不得绕过 grace（A-5）
    await h1.tick(0);
    expect(h1.applied).toHaveLength(0);

    await h1.tick(1);
    expect(h1.applied[0]).toEqual({ url: VPS, cause: 'relay-rotate' });
    expect(h1.probes.map((p) => p.url)).toEqual([LAN]);
    h1.probes[0]!.resolve(probeResult(LAN, 'reachable', 8));
    await h1.tick(0);
    expect(h1.applied.at(-1), '3.5s 自愈宽限耗尽后才允许换腿').toEqual({ url: LAN, cause: 'relay-rotate' });
    expect(h1.announcements).toHaveLength(1);
    h1.failover.dispose();
  });

  it('T2-7 不横跳：ready 后 5 分钟 + 新候选 + 回前台 + 再次 start 都零探测/零换腿', async () => {
    // 改坏：ready 后仍响应候选变化 → probes/applied 断言红。
    const h1 = makeHarness({ candidates: [VPS, LAN] });
    h1.failover.start('cold');
    h1.emit('ready');
    expect(h1.committed).toEqual([VPS]);
    const applied = h1.applied.length;

    await h1.tick(300_000); // 5 分钟（ping 周期量级）
    h1.state.relayCandidates.push('wss://new.example/ws');
    h1.failover.onForeground();
    h1.failover.start('cold');
    await h1.tick(0);

    expect(h1.probes, 'ready 后不探测').toHaveLength(0);
    expect(h1.applied).toHaveLength(applied);
    expect(h1.committed, '不因旧腿/新候选重复提交').toHaveLength(1);
    h1.failover.dispose();
  });

  it('T2-8 重试重置：failed → retryNow → waiting、downSince=now、立即探测', async () => {
    // 改坏：retryNow 不重置 connDownSince → 卡不消失（M6）。
    const h1 = makeHarness({ candidates: [VPS, LAN] });
    h1.failover.start('cold');
    await h1.tick(8_000);
    expect(h1.lastPatch()?.connRecovery).toBe('failed');
    const downAt = h1.lastPatch()?.connDownSince;
    expect(downAt).toBe(h1.now() - 8_000);

    await h1.tick(2_000);
    const probesBefore = h1.probes.length;
    h1.failover.retryNow();
    expect(h1.lastPatch()).toMatchObject({
      connRecovery: 'waiting',
      connRecoveryReason: null,
      connFailureAttempts: 0,
    });
    expect(h1.lastPatch()?.connDownSince, '重试必须把 8s 锚点重置到现在').toBe(h1.now());
    expect(h1.applied.at(-1)).toEqual({ url: VPS, cause: 'connect-timeout' });
    expect(h1.probes.length, '重试立即探测，不再等 head start').toBe(probesBefore + 1);
    expect(h1.probes.at(-1)!.url).toBe(LAN);
    expect(h1.probes.at(-1)!.signal.aborted, '重试取消旧探测并起新一批').toBe(false);
    h1.failover.dispose();
  });

  it('T2-9 手动切换：1.5s head start；手动腿连不上才自动换；已断线时立即探测', async () => {
    // 改坏：手动腿仍在连接就兑现胜者 → applied/announcements 断言红。
    const h1 = makeHarness({ connState: 'connecting', candidates: [VPS, LAN] });
    h1.failover.onManualSwitch(LAN);
    expect(h1.lastPatch()?.connRecovery).toBe('waiting');
    expect(h1.applied, '手动腿由 switchRelay 自己 configure，supervisor 不重复 apply').toHaveLength(0);

    await h1.tick(1_499);
    expect(h1.probes, '手动意图先独处 1.5s').toHaveLength(0);
    await h1.tick(1);
    expect(h1.probes.map((p) => p.url), '只探非活跃的旧腿').toEqual([VPS]);

    h1.probes[0]!.resolve(probeResult(VPS, 'reachable', 5));
    await h1.tick(0);
    expect(h1.applied, '手动腿仍在连接：胜者只挂起').toHaveLength(0);
    expect(h1.announcements).toHaveLength(0);

    h1.emit('reconnecting');
    await h1.tick(0);
    expect(h1.applied, '手动腿单次瞬断也不立即换').toHaveLength(0);
    await h1.tick(12_000);
    expect(h1.applied.at(-1), '手动腿持续恢复失败后才自动换').toEqual({
      url: VPS,
      cause: 'relay-rotate',
    });
    expect(h1.announcements).toHaveLength(1);
    h1.failover.dispose();

    const h2 = makeHarness({ connState: 'reconnecting', candidates: [VPS, LAN] });
    h2.failover.onManualSwitch(LAN);
    expect(h2.probes.map((p) => p.url), '已断线的手动腿不再等 1.5s').toEqual([VPS]);
    h2.probes[0]!.resolve(probeResult(VPS, 'reachable', 5));
    await h2.tick(0);
    expect(h2.applied, '已断线也不抢跑：先等当前尝试失败').toHaveLength(0);
    h2.emit('reconnecting');
    await h2.tick(0);
    expect(h2.applied, '重复 lost 事件仍不兑现').toHaveLength(0);
    await h2.tick(12_000);
    expect(h2.applied.at(-1)).toEqual({ url: VPS, cause: 'relay-rotate' });
    h2.failover.dispose();
  });

  it('T2-15 隐藏页不探测；回前台重新起跑', async () => {
    // 改坏：删 visible 门控 → hidden 期间仍有 probe（M4 同型）。
    const h1 = makeHarness({ candidates: [VPS, LAN] });
    h1.failover.start('cold');
    await h1.tick(100);
    h1.visibility[0]!(false);
    await h1.tick(10_000);
    expect(h1.probes, '隐藏页零探测').toHaveLength(0);

    h1.visibility[0]!(true);
    expect(h1.applied.at(-1), '回前台接管/重开一轮').toEqual({ url: VPS, cause: null });
    await h1.tick(400);
    expect(h1.probes.map((p) => p.url), 'visible 后重新探测').toEqual([LAN]);
    h1.failover.dispose();

    // 隐藏期收到 start（如 bootstrap）不得发起新尝试；visible 后由 onForeground 起跑。
    const h2 = makeHarness({ candidates: [VPS, LAN] });
    h2.visibility[0]!(false);
    h2.failover.start('cold');
    expect(h2.applied, '隐藏页 start 不建连').toHaveLength(0);
    h2.visibility[0]!(true);
    expect(h2.applied.at(-1), 'visible 后补起跑').toEqual({ url: VPS, cause: null });
    h2.failover.dispose();
  });

  it('T2-16 隐藏 30s 后回前台立即出卡：connDownSince 回填到 hiddenAt，不重置为 now', async () => {
    // 改坏：把 downSince 重置为 now → 还要再等 8s（断言红）。
    const h1 = makeHarness({ connState: 'ready', clientRelayUrl: VPS, candidates: [VPS, LAN] });
    const startedAt = h1.now();
    h1.visibility[0]!(false);
    await h1.tick(30_000);
    h1.visibility[0]!(true);
    // 回前台 6s 探活判死 → client 报 reconnecting（在 foreground 窗口内消费隐藏时长）。
    h1.emit('reconnecting');
    await h1.tick(0);

    const failed = h1.lastPatch();
    expect(failed?.connRecovery, '立即出卡').toBe('failed');
    expect(failed?.connDownSince, '锚点回填到隐藏开始时刻').toBe(startedAt);
    expect(h1.applied, 'grace 未到不换腿').toHaveLength(0);

    await h1.tick(3_500);
    expect(h1.applied[0]).toEqual({ url: VPS, cause: 'relay-rotate' });
    h1.failover.dispose();
  });

  it('T2-17 接线幂等：连续 start 只起一轮、只开一批探测', async () => {
    // 改坏：start 不判 started → 第二次 start 再 applyAttempt（断言红）。
    const h1 = makeHarness({ candidates: [VPS, LAN] });
    h1.failover.start('cold');
    h1.failover.start('cold');
    expect(h1.applied).toHaveLength(1);
    await h1.tick(400);
    expect(h1.probes).toHaveLength(1);
    h1.failover.start('cold');
    await h1.tick(0);
    expect(h1.applied).toHaveLength(1);
    expect(h1.probes).toHaveLength(1);
    h1.failover.dispose();
  });

  it('T2-21 force 口径：重试/宽限/退避轮必须 force=true，首连与探测胜者保持 false', async () => {
    // 改坏：把「是否重启」的判据留在「client 是否忙」→ 同址重试/到点被 guard 吞掉（B1）。
    const h1 = makeHarness({ candidates: [VPS, LAN] });
    h1.failover.start('cold');
    expect(h1.appliedForce, '首连不强制（避免打掉已在途的连接）').toEqual([false]);

    await h1.tick(400);
    h1.probes[0]!.resolve(probeResult(LAN, 'reachable', 5));
    await h1.tick(0);
    expect(h1.applied, '当前腿未失败：胜者只挂起').toHaveLength(1);

    h1.emit('reconnecting');
    await h1.tick(0);
    expect(h1.applied, '单次瞬断仍保留当前腿').toHaveLength(1);
    await h1.tick(12_000);
    expect(h1.applied.at(-1)).toEqual({ url: LAN, cause: 'relay-rotate' });
    expect(h1.appliedForce.at(-1), '探测胜者换址不强制（地址已不同）').toBe(false);

    h1.failover.retryNow();
    expect(h1.applied.at(-1), '重试仍打当前腿').toEqual({ url: LAN, cause: 'connect-timeout' });
    expect(h1.appliedForce.at(-1), '用户点重试必须强制重建').toBe(true);
    h1.failover.dispose();

    const h2 = makeHarness({ connState: 'ready', clientRelayUrl: VPS, candidates: [VPS, LAN] });
    h2.emit('reconnecting');
    await h2.tick(3_500);
    expect(h2.applied.at(-1), 'grace 到点刷新当前腿').toEqual({ url: VPS, cause: 'relay-rotate' });
    expect(h2.appliedForce.at(-1), 'grace 到点必须强制').toBe(true);
    h2.failover.dispose();

    const h3 = makeHarness({ candidates: [VPS] }); // 单候选：无探测，只跑 attempt deadline
    h3.failover.start('cold');
    await h3.tick(400);
    await h3.tick(12_000); // attempt 12s 到点
    await h3.tick(1_000); // 退避 1s 重开一轮
    expect(h3.applied.at(-1)).toEqual({ url: VPS, cause: 'connect-timeout' });
    expect(h3.appliedForce.at(-1), '12s attempt 到点必须强制').toBe(true);
    h3.failover.dispose();
  });

  it('T2-19 退避轮：attempt timeout → 1s 重开；再 timeout → 2s', async () => {
    // 改坏：固定 1s / 停止重开 → 第二次 2s 边界断言红。
    const h1 = makeHarness({ candidates: [VPS] }); // 单候选：无探测，只跑 attempt deadline
    h1.failover.start('cold');
    await h1.tick(400); // head start 到点后才武装 attempt deadline
    await h1.tick(12_000);
    expect(h1.logs.some((l) => l.event === 'attempt-timeout')).toBe(true);
    expect(h1.applied).toHaveLength(1);

    await h1.tick(999);
    expect(h1.applied, '第一轮退避 1s 未到').toHaveLength(1);
    await h1.tick(1);
    expect(h1.applied.at(-1)).toEqual({ url: VPS, cause: 'connect-timeout' });

    await h1.tick(12_000); // 第二次 attempt deadline
    expect(h1.applied).toHaveLength(2);
    await h1.tick(1_999);
    expect(h1.applied, '第二轮退避应为 2s').toHaveLength(2);
    await h1.tick(1);
    expect(h1.applied.at(-1)).toEqual({ url: VPS, cause: 'connect-timeout' });
    expect(h1.applied).toHaveLength(3);
    h1.failover.dispose();
  });

  it('T2-20 日志脱敏：payload 键集合合规、无 url/token/hostId', async () => {
    // 改坏：把 url/token/hostId 塞进 log data → 键集合或敏感串断言红（M16 同型）。
    const h1 = makeHarness({ candidates: [VPS, LAN, LAN2] });
    h1.failover.start('cold');
    await h1.tick(400);
    h1.probes[1]!.resolve(probeResult(LAN2, 'reachable', 9));
    await h1.tick(0); // 胜者挂起
    h1.emit('reconnecting');
    await h1.tick(0); // 单次瞬断仍不换腿
    await h1.tick(12_000); // 恢复预算耗尽 → probe-win
    await h1.tick(12_000); // 新腿 attempt-timeout
    h1.failover.retryNow();
    h1.failover.onManualSwitch(VPS);
    h1.failover.stop();

    const h2 = makeHarness({ candidates: [VPS, LAN, LAN2] });
    h2.failover.start('cold');
    await h2.tick(400);
    h2.probes[0]!.resolve(probeResult(LAN, 'host-offline'));
    h2.probes[1]!.resolve(probeResult(LAN2, 'capacity'));
    await h2.tick(0); // probe-exhausted
    await h2.tick(8_000); // recovery-card
    h2.failover.stop();

    const events = [...h1.logs, ...h2.logs].map((l) => l.event);
    for (const event of [
      'start',
      'probe-win',
      'attempt-timeout',
      'retry',
      'manual-switch',
      'stop',
      'probe-exhausted',
      'recovery-card',
    ]) {
      expect(events, `事件 ${event} 必须被观测到`).toContain(event);
    }

    const allowed = new Set(['fromHost', 'toHost', 'reason', 'elapsedMs', 'ms']);
    for (const { data } of [...h1.logs, ...h2.logs]) {
      for (const key of Object.keys(data)) {
        expect(allowed.has(key), `日志出现未脱敏键：${key}`).toBe(true);
      }
      const text = JSON.stringify(data);
      expect(text).not.toContain('wss://');
      expect(text).not.toContain('tok-1');
      expect(text).not.toContain('host-1');
    }
    h1.failover.dispose();
    h2.failover.dispose();
  });

  it('T2-24 onProbeDead：probe-dead 触发后 200ms 起探并立即兑现胜者（不再等 12s）；200ms 内同腿恢复则不切换', async () => {
    // 改坏：onConnecting 无条件置 this.legFailed = false → 探测到 VPS 可达只挂起 pendingWinner，applied 为 []（红）。
    const h1 = makeHarness({ connState: 'ready', clientRelayUrl: LAN, candidates: [LAN, VPS] });
    h1.failover.onProbeDead();
    h1.emit('authenticating');

    await h1.tick(199);
    expect(h1.probes, '前 200ms 给当前腿留出直接建连机会').toHaveLength(0);
    await h1.tick(1);
    expect(h1.probes.map((p) => p.url), '200ms 后立即起探候选').toEqual([VPS]);

    h1.probes[0]!.resolve(probeResult(VPS, 'reachable', 18));
    await h1.tick(0);
    expect(h1.applied, 'probe-dead 下首个 reachable 候选立即切腿，无需等 12s').toEqual([
      { url: VPS, cause: 'relay-rotate' },
    ]);
    expect(h1.announcements).toHaveLength(1);
    h1.failover.dispose();

    // 若同腿在 200ms 内完成建连恢复 ready，应取消探活、零切腿。
    const h2 = makeHarness({ connState: 'ready', clientRelayUrl: LAN, candidates: [LAN, VPS] });
    h2.failover.onProbeDead();
    h2.emit('authenticating');
    await h2.tick(100);
    h2.emit('ready');
    await h2.tick(300);
    expect(h2.probes).toHaveLength(0);
    expect(h2.applied).toHaveLength(0);
    h2.failover.dispose();
  });
});

// ============================================================ 2) store 接线（mock client）

interface MockClient {
  state: ClientState;
  relayUrl: string;
  isConnected: ReturnType<typeof vi.fn>;
  configure: ReturnType<typeof vi.fn>;
  forceReconnect: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  call: ReturnType<typeof vi.fn>;
}

const mc = client as unknown as MockClient;

function resetStore(): void {
  useRemoteStore.setState({
    relayUrl: VPS,
    relayCandidates: [VPS, LAN],
    hostId: 'host-1',
    deviceToken: 'tok-1',
    deviceId: 'dev-1',
    deviceName: 'Phone',
    connState: 'disconnected',
    connRecovery: 'idle',
    connRecoveryReason: null,
    connDownSince: null,
    connReadyAt: null,
    connFailureAttempts: 0,
    sessionsLoaded: false,
    sessions: [],
    toast: null,
  });
}

function emitClientState(state: ClientState): void {
  // 真实接线里 store 的 connState 监听先于 failover 注册；这里按同一顺序喂。
  useRemoteStore.setState({ connState: state });
  for (const cb of [...h.stateCbs]) cb(state);
}

function sessionListCalls(): number {
  return mc.call.mock.calls.filter((c) => c[0] === 'session.list').length;
}

describe('remoteStore 中继故障接线（T2 store）', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.probeCalls.length = 0;
    h.probeImpl = (url) => Promise.resolve({ url, status: 'timeout', ms: 1 });
    mc.isConnected.mockReturnValue(false);
    mc.state = 'disconnected';
    mc.relayUrl = '';
    mc.configure.mockClear();
    mc.forceReconnect.mockClear();
    mc.connect.mockClear();
    mc.disconnect.mockClear();
    mc.call.mockClear();
    // 先停掉上一用例可能仍在跑的 supervisor，再建立「已配对、未连接」基线。
    useRemoteStore.getState().unpair();
    resetStore();
    useRemoteStore.getState().init(); // bootstrap → failover.start('cold')
  });

  afterEach(() => {
    useRemoteStore.getState().unpair();
    vi.clearAllTimers();
    warnSpy.mockRestore();
    vi.useRealTimers();
    location.hash = '';
  });

  it('T2-3 单次瞬断不换腿，持续恢复失败才换腿并弹 5s 提示；ready 后才提交偏好，persist 仍 10 键', async () => {
    // 改坏：onLost 立即 applyRelayAttempt → 瞬断后的 forceReconnect 计数断言红。
    expect(useRemoteStore.getState().connRecovery, 'bootstrap 进入等待态').toBe('waiting');
    expect(useRemoteStore.getState().relayUrl).toBe(VPS);

    h.probeImpl = (url) => Promise.resolve({ url, status: 'reachable', ms: 12 });
    await vi.advanceTimersByTimeAsync(400);
    expect(h.probeCalls, '只探非活跃候选').toEqual([LAN]);
    expect(mc.configure, '当前腿未失败前绝不切到胜者').not.toHaveBeenLastCalledWith(
      LAN,
      'host-1',
      'tok-1',
      'dev-1',
    );

    // 真机误切形态：备用可达已挂起，当前 LAN 仅出现一次 reconnecting。
    const reconnectsBefore = mc.forceReconnect.mock.calls.length;
    mc.state = 'reconnecting';
    emitClientState('reconnecting');
    await vi.advanceTimersByTimeAsync(0);
    expect(mc.forceReconnect, '单次瞬断不得立刻切到 VPS').toHaveBeenCalledTimes(reconnectsBefore);
    expect(useRemoteStore.getState().toast).toBeNull();

    await vi.advanceTimersByTimeAsync(12_000);
    expect(mc.configure).toHaveBeenLastCalledWith(LAN, 'host-1', 'tok-1', 'dev-1');
    expect(mc.forceReconnect).toHaveBeenLastCalledWith('relay-rotate');
    expect(useRemoteStore.getState().relayUrl, '自动换腿 ready 前不落库').toBe(VPS);

    const toast = useRemoteStore.getState().toast;
    expect(toast?.message, '自动换腿必须给 5s 浮动提示').toBe(translate('relayAutoSwitching'));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(useRemoteStore.getState().toast, '5s 内保持').not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(useRemoteStore.getState().toast, '5s 到点清空').toBeNull();

    mc.state = 'ready';
    emitClientState('ready');
    const s = useRemoteStore.getState();
    expect(s.connRecovery).toBe('idle');
    expect(s.connRecoveryReason).toBeNull();
    expect(s.connDownSince).toBeNull();
    expect(typeof s.connReadyAt).toBe('number');
    expect(s.relayUrl, 'ready 后才提交胜者').toBe(LAN);
    expect(s.relayCandidates).toContain(LAN);

    const partialize = useRemoteStore.persist.getOptions().partialize;
    expect(partialize).toBeTruthy();
    expect(Object.keys(partialize!(useRemoteStore.getState()) as object).sort()).toEqual(PERSISTED_KEYS);
  });

  it('store 动作：retryConnection 驱动 supervisor 立即重开；retrySync 重置锚点并刷新', async () => {
    // 改坏：retryConnection 不接 failover / retrySync 不刷新 → 两条断言分别红。
    await vi.advanceTimersByTimeAsync(8_000);
    expect(useRemoteStore.getState().connRecovery).toBe('failed');
    const forceBefore = mc.forceReconnect.mock.calls.length;
    useRemoteStore.getState().retryConnection();
    expect(useRemoteStore.getState().connRecovery).toBe('waiting');
    expect(mc.forceReconnect.mock.calls.length, '重试必须立即重连').toBeGreaterThan(forceBefore);

    mc.call.mockClear();
    useRemoteStore.getState().retrySync();
    await vi.advanceTimersByTimeAsync(0);
    expect(typeof useRemoteStore.getState().connReadyAt).toBe('number');
    expect(sessionListCalls(), '重新同步必须真打一轮').toBe(1);
  });

  it('onPaired 补喂 ready：connReadyAt 落锚点、恢复态回 idle（方案 §5.2 注）', () => {
    // 改坏：onPaired 不调 failover.onState('ready') → connReadyAt 仍为 null。
    expect(useRemoteStore.getState().connRecovery).toBe('waiting');
    useRemoteStore.getState().onPaired('tok-2', 'dev-2', 'Phone', { hostName: 'host-1', appVersion: '1.0.0' });
    const s = useRemoteStore.getState();
    expect(s.deviceToken).toBe('tok-2');
    expect(s.connRecovery).toBe('idle');
    expect(s.connDownSince).toBeNull();
    expect(typeof s.connReadyAt).toBe('number');
  });

  it('T2-9 switchRelay：手动立即落库 + configure + forceReconnect + onManualSwitch', async () => {
    // 改坏：删 onManualSwitch → connRecovery 停在 idle；或先落库后校验 → T2-11 红。
    mc.state = 'reconnecting';
    mc.relayUrl = VPS;
    useRemoteStore.setState({ connState: 'reconnecting' });
    const probesBefore = h.probeCalls.length;

    useRemoteStore.getState().switchRelay(LAN);
    const s = useRemoteStore.getState();
    expect(s.relayUrl, '手动是唯一立即落库入口').toBe(LAN);
    expect(s.relayCandidates).toEqual([VPS, LAN]);
    expect(mc.configure).toHaveBeenLastCalledWith(LAN, 'host-1', 'tok-1', 'dev-1');
    expect(mc.forceReconnect).toHaveBeenLastCalledWith();
    expect(s.connRecovery, 'supervisor 接管并进入等待态').toBe('waiting');
    expect(s.connDownSince).not.toBeNull();
    expect(h.probeCalls.length, '已断线时立即探测非活跃候选').toBe(probesBefore + 1);
    expect(h.probeCalls.at(-1)).toBe(VPS);
  });

  it('T2-10 同址 no-op 同时看 store 与 client：client 在别处时不误 no-op', () => {
    // 改坏：只比较 store.relayUrl → 第一次 switchRelay 被误判 no-op（M10）。
    useRemoteStore.setState({ relayUrl: LAN, relayCandidates: [VPS, LAN], connState: 'ready' });
    mc.state = 'ready';
    mc.relayUrl = VPS;
    mc.configure.mockClear();
    mc.forceReconnect.mockClear();

    useRemoteStore.getState().switchRelay(LAN);
    expect(mc.configure, 'store=LAN 但 client=VPS → 必须重连').toHaveBeenCalledWith(
      LAN,
      'host-1',
      'tok-1',
      'dev-1',
    );

    mc.relayUrl = LAN;
    mc.configure.mockClear();
    mc.forceReconnect.mockClear();
    useRemoteStore.getState().switchRelay(LAN);
    expect(mc.configure, 'store 与 client 同址且 ready → 真 no-op').not.toHaveBeenCalled();
    expect(mc.forceReconnect).not.toHaveBeenCalled();
  });

  it('T2-11 非法 URL 不落库、不 configure', () => {
    // 改坏：先 set 后校验 → store.relayUrl 被写成坏值（断言红）。
    useRemoteStore.setState({ relayUrl: VPS, connState: 'disconnected' });
    mc.configure.mockClear();
    mc.forceReconnect.mockClear();

    for (const bad of ['wss://', 'not-a-url', 'ftp://relay.example/ws']) {
      useRemoteStore.getState().switchRelay(bad);
      expect(useRemoteStore.getState().relayUrl, `${bad} 不得落库`).toBe(VPS);
    }
    expect(mc.configure).not.toHaveBeenCalled();
    expect(mc.forceReconnect).not.toHaveBeenCalled();
  });

  it('T2-13 token 失效：onRevoked 先 stop 再清 token/跳 #pair，不换腿不清候选', async () => {
    // 改坏：onRevoked 不 stop / 触发换腿 → 后续探测断言红（M9）。
    expect(useRemoteStore.getState().connRecovery).toBe('waiting');
    const candidatesBefore = [...useRemoteStore.getState().relayCandidates];
    const probesBefore = h.probeCalls.length;
    expect(h.revokedCbs.length, 'onRevoked 监听已注册').toBeGreaterThan(0);

    for (const cb of [...h.revokedCbs]) cb();

    const s = useRemoteStore.getState();
    expect(s.deviceToken).toBe('');
    expect(s.connRecovery).toBe('idle');
    expect(s.connRecoveryReason).toBeNull();
    expect(s.connDownSince).toBeNull();
    expect(s.relayCandidates, '候选不得被撤销清空').toEqual(candidatesBefore);
    expect(location.hash).toBe('#pair');

    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.probeCalls.length, 'stop 后零探测').toBe(probesBefore);
    expect(useRemoteStore.getState().connRecovery).toBe('idle');
  });

  it('T2-14 setPairingTarget / unpair 都停表：零探测、恢复态回 idle', async () => {
    // 改坏：忘 stop → 配对/解除配对后 supervisor 仍探测（断言红）。
    expect(useRemoteStore.getState().connRecovery).toBe('waiting');

    useRemoteStore.getState().setPairingTarget('wss://pair.example/ws', 'host-2', ['wss://pair.example/ws']);
    expect(useRemoteStore.getState().connRecovery).toBe('idle');
    expect(useRemoteStore.getState().deviceToken).toBe('');
    expect(mc.disconnect).toHaveBeenCalled();
    expect(mc.connect).toHaveBeenCalled();
    const probesAfterPairing = h.probeCalls.length;
    useRemoteStore.getState().retryConnection();
    expect(useRemoteStore.getState().connRecovery, '无凭据时 retry 静默').toBe('idle');

    // 重新建立凭据 → 驱动到 waiting → unpair 必须 stop。
    useRemoteStore.setState({
      relayUrl: VPS,
      relayCandidates: [VPS, LAN],
      hostId: 'host-1',
      deviceToken: 'tok-1',
      connState: 'reconnecting',
    });
    mc.state = 'reconnecting';
    mc.relayUrl = '';
    useRemoteStore.getState().switchRelay(LAN);
    expect(useRemoteStore.getState().connRecovery).toBe('waiting');

    useRemoteStore.getState().unpair();
    expect(useRemoteStore.getState().connRecovery).toBe('idle');
    expect(useRemoteStore.getState().connDownSince).toBeNull();
    expect(useRemoteStore.getState().deviceToken).toBe('');

    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.probeCalls.length, 'stop 后不得再探测').toBe(probesAfterPairing + 1);
  });

  it('T2-E3 持久化地址与候选全非法：直接 failed/unreachable，绝不建 socket', () => {
    // 改坏：删 bootstrap 的 `if (!preferred)` 分支 → 坏地址被喂给 configure（断言红）。
    useRemoteStore.getState().unpair();
    useRemoteStore.setState({
      relayUrl: 'wss://',
      relayCandidates: ['not-a-url', 'ftp://relay.example/ws'],
      hostId: 'host-1',
      deviceToken: 'tok-1',
      connState: 'disconnected',
      connRecovery: 'idle',
    });
    mc.configure.mockClear();
    mc.forceReconnect.mockClear();

    useRemoteStore.getState().init();

    const s = useRemoteStore.getState();
    expect(s.connRecovery, '无合法候选必须直接出恢复卡').toBe('failed');
    expect(s.connRecoveryReason).toBe('unreachable');
    expect(mc.configure, '非法地址绝不得进入连接层').not.toHaveBeenCalled();
    expect(mc.forceReconnect).not.toHaveBeenCalled();
  });

  it('T2-E22 持久化地址非法但候选有合法项：用合法项连接且不提前改写偏好', () => {
    // 改坏：bootstrap 只用 relayUrl、不回退候选 → configure 零调用（断言红）。
    useRemoteStore.getState().unpair();
    useRemoteStore.setState({
      relayUrl: 'wss://',
      relayCandidates: [LAN],
      hostId: 'host-1',
      deviceToken: 'tok-1',
      deviceId: 'dev-1',
      connState: 'disconnected',
      connRecovery: 'idle',
    });
    mc.configure.mockClear();
    mc.forceReconnect.mockClear();

    useRemoteStore.getState().init();

    expect(mc.configure, '非法偏好必须回退到合法候选').toHaveBeenCalledWith(LAN, 'host-1', 'tok-1', 'dev-1');
    expect(mc.forceReconnect, 'bootstrap 由 supervisor 起跑').toHaveBeenCalled();
    expect(useRemoteStore.getState().relayUrl, '候选回退不得静默改写用户偏好').toBe('wss://');
  });

  it('T2-17 接线幂等：重复 init 不重开一轮、不重复建连', async () => {
    // 改坏：start 不判 started → 第二次 init 再 applyAttempt（forceReconnect 计数红）。
    const forceBefore = mc.forceReconnect.mock.calls.length;
    useRemoteStore.getState().init();
    useRemoteStore.getState().init();
    expect(mc.forceReconnect.mock.calls.length, '重复接线不得重开尝试').toBe(forceBefore);

    await vi.advanceTimersByTimeAsync(400);
    expect(h.probeCalls.filter((u) => u === LAN), '只开一批探测').toHaveLength(1);
  });

  it('T2-22 同址忙态不吞用户重试：authenticating 下 retryConnection 必须真重建 socket', async () => {
    // 改坏：applyRelayAttempt 对同址忙态一律早退 → forceReconnect 计数不增（B1 红）。
    // 场景 = 方案 §1.3 死路③（relay 通、桌面不回 auth）：client 永久停在 authenticating，
    // 「重试」若只是把卡片藏起来，网络层零动作，8s 后必然复现。
    mc.state = 'authenticating';
    mc.relayUrl = VPS;
    useRemoteStore.setState({ connState: 'authenticating' });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(useRemoteStore.getState().connRecovery, '8s 墙钟出卡').toBe('failed');

    mc.configure.mockClear();
    mc.forceReconnect.mockClear();
    useRemoteStore.getState().retryConnection();

    expect(mc.configure, '同址重试也必须 configure 目标腿').toHaveBeenLastCalledWith(
      VPS,
      'host-1',
      'tok-1',
      'dev-1',
    );
    expect(mc.forceReconnect, '同址 auth 悬挂必须重建 socket').toHaveBeenCalledTimes(1);
    expect(mc.forceReconnect).toHaveBeenLastCalledWith('connect-timeout');
    expect(useRemoteStore.getState().connRecovery, '重试立刻回等待态').toBe('waiting');
  });

  it('T2-23 attempt 12s 到点：同址 authenticating 也必须 forceReconnect（auth 悬挂自愈）', async () => {
    // 改坏：12s deadline 只 scheduleRound、applyAttempt 被忙态 guard 吞掉 → 计数恒 0（红）。
    mc.state = 'authenticating';
    mc.relayUrl = VPS;
    useRemoteStore.setState({ connState: 'authenticating' });
    mc.forceReconnect.mockClear();

    await vi.advanceTimersByTimeAsync(13_400); // head start 400 + attempt 12s + 退避 1s

    expect(mc.forceReconnect, '到点必须真的重开，而不是只重排计时器').toHaveBeenCalledTimes(1);
    expect(mc.forceReconnect).toHaveBeenLastCalledWith('connect-timeout');
    expect(useRemoteStore.getState().connRecovery, '8s 卡已出：网络重开不改卡片相位').toBe('failed');
  });

  it('T2-18 auth 窗口刷新守卫：connecting/authenticating/reconnecting 时零 session.list', async () => {
    // 改坏：删 refreshAllOnNavigate 守卫 → session.list 计数红（M11）。
    for (const st of ['connecting', 'authenticating', 'reconnecting'] as const) {
      mc.call.mockClear();
      useRemoteStore.setState({ connState: st, sessionsLoaded: false });
      refreshAllOnNavigate('session-mount');
      await vi.advanceTimersByTimeAsync(0);
      expect(sessionListCalls(), `${st} 窗口必须零业务 RPC`).toBe(0);
    }

    mc.call.mockClear();
    useRemoteStore.setState({ connState: 'disconnected', sessionsLoaded: false });
    refreshAllOnNavigate('home-mount');
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionListCalls(), '非认证窗口照常放行').toBe(1);
  });
});
