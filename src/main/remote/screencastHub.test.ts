/**
 * ScreencastHub 单测：订阅扇出 / auto 源选择（acting 驱动 + browser 优先）
 * / 新订阅者补帧 / 触控接管闸口链（总开关 → 源档位 → 口令放行 → 坐标反算）
 * / 滞后反馈降档重启源 / conn 断开清理 / acting 投影广播。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** computer 平台能力门禁 mock：用例不得依赖宿主平台/会话类型（CI 在 win32、
 *  开发机可能是 linux/headless），默认放行，按需置 false 打「不支持」分支。 */
const platformGate = vi.hoisted(() => ({ supported: true }));
vi.mock('../computer/platform', () => ({
  computerUseSessionSupported: () => platformGate.supported,
}));

import { createHash } from 'node:crypto';
import type { RemoteSettings } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import type { BrowserService } from '../browser/BrowserService';
import type { ComputerService } from '../computer/ComputerService';
import type { ScreencastFrameOut, ScreencastProfile, ScreencastStateOut } from '../browser/browserScreencast';
import type { ComputerStreamFrame, ComputerStreamState } from '../computer/ComputerService';
import { InputUnlockManager, generatePinSalt, SCREENCAST_ERR } from './inputUnlock';
import { ScreencastHub } from './screencastHub';

// ------------------------------------------------------------------ stubs

type StateListener = (
  state: never,
  acting: ReadonlyMap<string, number>,
  inFlightSummaries?: ReadonlyMap<string, string>,
) => void;

class BrowserStub {
  startScreencast = vi.fn(async (_sid: string, profile: ScreencastProfile, cbs: { onFrame: (f: ScreencastFrameOut) => void; onState: (s: ScreencastStateOut) => void }) => {
    this.lastCbs = cbs;
    this.lastProfile = profile;
    return { stop: vi.fn(async () => undefined) };
  });
  remoteInput = vi.fn(async () => undefined);
  captureNow = vi.fn(async () => undefined);
  setRemoteObservers = vi.fn();
  lastCbs?: { onFrame: (f: ScreencastFrameOut) => void; onState: (s: ScreencastStateOut) => void };
  lastProfile?: ScreencastProfile;
  stateListener: StateListener | null = null;
  onStateChange(cb: StateListener): () => void {
    this.stateListener = cb;
    return () => undefined;
  }
}

class ComputerStub {
  startScreenStream = vi.fn((_profile: unknown, cbs: { onFrame: (f: ComputerStreamFrame) => void; onState: (s: ComputerStreamState) => void }) => {
    this.lastCbs = cbs;
    return { stop: vi.fn() };
  });
  remoteInput = vi.fn(async () => undefined);
  captureNow = vi.fn(async () => undefined);
  setRemoteObservers = vi.fn();
  lastCbs?: { onFrame: (f: ComputerStreamFrame) => void; onState: (s: ComputerStreamState) => void };
  stateListener: StateListener | null = null;
  onStateChange(cb: StateListener): () => void {
    this.stateListener = cb;
    return () => undefined;
  }
}

function makeSettings(overrides?: {
  browserUse?: boolean;
  computerUse?: boolean;
  browserMode?: 'managed' | 'everyday' | 'builtin';
  input?: RemoteSettings['screencastInput'];
}): SettingsStore {
  const cur = {
    browserUse: { enabled: overrides?.browserUse ?? true, mode: overrides?.browserMode ?? 'managed' },
    computerUse: overrides?.computerUse ?? true,
    remote: {
      enabled: true,
      relayUrl: 'wss://x',
      hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
      hostSecretEncrypted: '',
      devices: [],
      deviceTrustHours: 168,
      screencastInput: overrides?.input,
    },
  };
  return { get: () => cur } as unknown as SettingsStore;
}

function storeWithPin(pin: string, base?: SettingsStore): SettingsStore {
  const salt = generatePinSalt();
  const s = base ?? makeSettings();
  const cur = s.get();
  // 合并而非替换：保留调用方预设的 enabled/off 档位。
  (cur as { remote: RemoteSettings }).remote!.screencastInput = {
    ...(cur.remote?.screencastInput ?? {}),
    pinSalt: salt,
    pinHash: createHash('sha256').update(`${salt}:${pin}`, 'utf8').digest('hex'),
    ttlMin: 30,
  };
  return s;
}

interface Harness {
  hub: ScreencastHub;
  browser: BrowserStub;
  computer: ComputerStub;
  pushed: Array<{ connId: string; method: string; params: unknown }>;
  pushedAll: Array<{ method: string; params: unknown }>;
  pushedBin: Array<{ connId: string; frame: unknown; jpeg: Buffer }>;
  unlock: InputUnlockManager;
  settings: SettingsStore;
}

function makeHarness(opts?: { pin?: string; settings?: SettingsStore; noComputer?: boolean }): Harness {
  const browser = new BrowserStub();
  const computer = new ComputerStub();
  const settings = opts?.pin ? storeWithPin(opts.pin, opts?.settings) : (opts?.settings ?? makeSettings());
  const unlock = new InputUnlockManager(settings);
  const pushed: Harness['pushed'] = [];
  const pushedAll: Harness['pushedAll'] = [];
  const pushedBin: Harness['pushedBin'] = [];
  const hub = new ScreencastHub({
    settings,
    unlock,
    browser: browser as unknown as BrowserService,
    ...(opts?.noComputer ? {} : { computer: computer as unknown as ComputerService }),
    pushTo: (connId, method, params) => pushed.push({ connId, method, params }),
    pushAll: (method, params) => pushedAll.push({ method, params }),
    pushBinaryTo: (connId, frame, jpeg) => {
      pushedBin.push({ connId, frame, jpeg });
    },
    isSessionVisible: () => true,
  });
  return { hub, browser, computer, pushed, pushedAll, pushedBin, unlock, settings };
}

const FRAME: ScreencastFrameOut = { data: 'a'.repeat(64), width: 1024, height: 768, deviceWidth: 1280, deviceHeight: 800, title: 'T', url: 'https://x.dev/a' };

// ------------------------------------------------------------------ tests

describe('ScreencastHub', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
    platformGate.supported = true;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('auto 订阅：无活动源且双源可用时挂起等待；acting 边沿驱动选择（computer → browser 并列优先）', async () => {
    const h = makeHarness();
    expect(h.hub.subscribe('c1', 'dev1', 's1', 'auto').activeKind).toBeNull();
    expect(h.browser.startScreencast).not.toHaveBeenCalled();
    // computer acting → 选 computer
    h.computer.stateListener!({ actions: [] } as never, new Map([['s1', 1]]));
    expect(h.computer.startScreenStream).toHaveBeenCalledTimes(1);
    // browser 也 acting → 并列切 browser
    h.browser.stateListener!({ actions: [] } as never, new Map([['s1', 1]]));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);
    // browser acting 结束 → 回到 computer（切源时单例已随零引用停掉，回流重建）
    h.browser.stateListener!({ actions: [] } as never, new Map());
    expect(h.computer.startScreenStream).toHaveBeenCalledTimes(2);
  });

  it('帧扇出到全部订阅 conn；新订阅者立即补最新帧；全部退订停源', async () => {
    const h = makeHarness();
    h.hub.subscribe('c1', 'dev1', 's1', 'browser');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);
    h.browser.lastCbs!.onFrame(FRAME);
    expect(h.pushed.filter((m) => m.method === 'screencast.frame' && m.connId === 'c1')).toHaveLength(1);
    h.hub.subscribe('c2', 'dev2', 's1', 'browser');
    expect(h.pushed.filter((m) => m.method === 'screencast.frame' && m.connId === 'c2')).toHaveLength(1);
    h.browser.lastCbs!.onFrame(FRAME);
    expect(h.pushed.filter((m) => m.method === 'screencast.frame' && m.connId === 'c2')).toHaveLength(2);
    h.hub.unsubscribe('c1', 's1');
    h.hub.unsubscribe('c2', 's1');
    const before = h.pushed.filter((m) => m.method === 'screencast.frame').length;
    h.browser.lastCbs!.onFrame(FRAME);
    expect(h.pushed.filter((m) => m.method === 'screencast.frame')).toHaveLength(before); // 停源后不再增长
  });

  it('触控闸口：未放行 → 4021（带 pinSet）；放行后 click 坐标按 deviceWidth 反算为 CSS 视口像素', async () => {
    const h = makeHarness({ pin: '135790' });
    h.hub.subscribe('c1', 'dev1', 's1', 'browser');
    await vi.advanceTimersByTimeAsync(0);
    h.browser.lastCbs!.onFrame(FRAME); // 1024x768 帧 ← 1280x800 CSS 视口
    await expect(h.hub.input('dev1', { sessionId: 's1', kind: 'click', x: 512, y: 384 })).rejects.toMatchObject({ code: SCREENCAST_ERR.inputLocked });
    h.unlock.unlock('dev1', '135790');
    await h.hub.input('dev1', { sessionId: 's1', kind: 'click', x: 512, y: 384 });
    expect(h.browser.remoteInput).toHaveBeenCalledWith('s1', { kind: 'click', x: 640, y: 400 });
  });

  it('computer 源：坐标按 screenWidth 反算；computer=off → 4025', async () => {
    const h = makeHarness({ pin: '135790' });
    h.unlock.unlock('dev1', '135790');
    h.hub.subscribe('c1', 'dev1', 's1', 'computer');
    (h.computer.lastCbs!).onFrame({ data: 'b'.repeat(64), width: 800, height: 600, screenWidth: 1920, screenHeight: 1200 });
    await h.hub.input('dev1', { sessionId: 's1', kind: 'click', x: 400, y: 300 });
    expect(h.computer.remoteInput).toHaveBeenCalledWith('s1', { kind: 'click', x: 960, y: 600 });

    const h2 = makeHarness({ pin: '135790', settings: makeSettings({ input: { computer: 'off' } }) });
    h2.unlock.unlock('dev1', '135790');
    h2.hub.subscribe('c1', 'dev1', 's1', 'computer');
    h2.computer.lastCbs!.onFrame({ data: 'b'.repeat(64), width: 800, height: 600, screenWidth: 1920, screenHeight: 1200 });
    await expect(h2.hub.input('dev1', { sessionId: 's1', kind: 'click', x: 1, y: 1 })).rejects.toMatchObject({ code: SCREENCAST_ERR.inputDisabled });
  });

  it('总开关关闭 → 4025；无活动源 → 4020；key 按目标映射', async () => {
    const h = makeHarness({ pin: '135790', settings: makeSettings({ input: { enabled: false } }) });
    h.hub.subscribe('c1', 'dev1', 's1', 'browser');
    await vi.advanceTimersByTimeAsync(0);
    h.unlock.unlock('dev1', '135790');
    await expect(h.hub.input('dev1', { sessionId: 's1', kind: 'key', key: 'enter' })).rejects.toMatchObject({ code: SCREENCAST_ERR.inputDisabled });

    const h2 = makeHarness({ pin: '135790' });
    h2.unlock.unlock('dev1', '135790');
    await expect(h2.hub.input('dev1', { sessionId: 's9', kind: 'click', x: 1, y: 1 })).rejects.toMatchObject({ code: SCREENCAST_ERR.unavailable });
    h2.hub.subscribe('c1', 'dev1', 's1', 'browser');
    await vi.advanceTimersByTimeAsync(0);
    h2.browser.lastCbs!.onFrame(FRAME);
    await h2.hub.input('dev1', { sessionId: 's1', kind: 'key', key: 'enter' });
    expect(h2.browser.remoteInput).toHaveBeenCalledWith('s1', { kind: 'key', key: 'Enter' });
  });

  it('平台不支持 computer 源：指定 computer 订阅选不出源、不起抓帧循环、状态挂起', () => {
    platformGate.supported = false; // 如 macOS / Linux Wayland 会话
    const h = makeHarness();
    const r = h.hub.subscribe('c1', 'dev1', 's1', 'computer');
    expect(r.activeKind).toBeNull();
    expect(h.computer.startScreenStream).not.toHaveBeenCalled();
    const state = h.pushed.filter((m) => m.method === 'screencast.state').pop();
    expect(state!.params).toMatchObject({ sessionId: 's1', activeKind: null });
    // auto 语义同样跳过 computer：computer acting 边沿也不应选它
    const h2 = makeHarness();
    h2.hub.subscribe('c1', 'dev1', 's1', 'auto');
    h2.computer.stateListener!({ actions: [] } as never, new Map([['s1', 1]]));
    expect(h2.computer.startScreenStream).not.toHaveBeenCalled();
  });

  it('滞后上报触发降档并重启 browser 源；5s 防抖窗口内不连降', async () => {
    const h = makeHarness();
    h.hub.subscribe('c1', 'dev1', 's1', 'browser');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.lastProfile?.intervalMs).toBe(400);
    h.hub.stat('s1', 3000);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(2);
    expect(h.browser.lastProfile?.intervalMs).toBe(500);
    h.hub.stat('s1', 3000); // 防抖窗口内
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(2);
  });

  it('detachConn 清订阅并停源；acting 投影按会话广播 toolActivity（含摘要与收口）', async () => {
    const h = makeHarness();
    h.hub.subscribe('c1', 'dev1', 's1', 'auto');
    h.browser.stateListener!(
      { actions: [{ sessionId: 's1', id: 'a1', tool: 'click', tier: 'write', summary: '点击 登录', at: 1, ok: true }] } as never,
      new Map([['s1', 2]]),
    );
    const ev = h.pushedAll.find((m) => m.method === 'session.toolActivity');
    expect(ev).toBeTruthy();
    expect(ev!.params).toMatchObject({ sessionId: 's1', kind: 'browser', acting: true, running: 2, summary: '点击 登录' });
    h.browser.stateListener!({ actions: [] } as never, new Map());
    const last = h.pushedAll.filter((m) => m.method === 'session.toolActivity').pop();
    expect(last!.params).toMatchObject({ sessionId: 's1', acting: false, running: 0 });
    h.hub.detachConn('c1');
    expect(h.hub.subscribe('c9', 'dev9', 's1', 'auto').activeKind).toBeNull(); // 流已销毁重建
  });

  it('回归：acting 投影必须耐受账本活 Map 原地变异（先持有引用=永远自己比自己，事件全静默）', () => {
    const h = makeHarness();
    const live = new Map<string, number>(); // 模拟 ActingLedger.byKey：同一对象原地增删
    // 第一次执行开始
    live.set('s1', 1);
    h.browser.stateListener!({ actions: [] } as never, live);
    // 执行结束（原地清空同一 Map）
    live.delete('s1');
    h.browser.stateListener!({ actions: [] } as never, live);
    // 第二次执行开始（同一 Map 再次原地写入）
    live.set('s1', 1);
    h.browser.stateListener!({ actions: [] } as never, live);
    live.delete('s1');
    h.browser.stateListener!({ actions: [] } as never, live);
    const events = h.pushedAll.filter((m) => m.method === 'session.toolActivity').map((m) => (m.params as { acting: boolean }).acting);
    expect(events).toEqual([true, false, true, false]); // 四个边沿一个都不能丢
  });

  it('二进制帧分流：binary 订阅走 JPEG 直发（解码一次复用），未声明 conn 保持 JSON base64', async () => {
    const h = makeHarness();
    h.hub.subscribe('c-bin', 'dev1', 's1', 'browser', true);
    h.hub.subscribe('c-json', 'dev2', 's1', 'browser');
    await vi.advanceTimersByTimeAsync(0);
    h.browser.lastCbs!.onFrame(FRAME);
    // binary conn：pushBinaryTo 收到 frame + 解码后的 JPEG Buffer
    expect(h.pushedBin).toHaveLength(1);
    expect(h.pushedBin[0]!.connId).toBe('c-bin');
    expect(h.pushedBin[0]!.frame).toMatchObject({ sessionId: 's1', kind: 'browser', width: 1024 });
    expect(h.pushedBin[0]!.jpeg.equals(Buffer.from(FRAME.data, 'base64'))).toBe(true);
    // JSON conn：保持 screencast.frame 事件（base64 原文）
    const jsonFrame = h.pushed.find((m) => m.method === 'screencast.frame' && m.connId === 'c-json');
    expect(jsonFrame).toBeTruthy();
    expect((jsonFrame!.params as { data: string }).data).toBe(FRAME.data);
    expect(h.pushed.filter((m) => m.method === 'screencast.frame' && m.connId === 'c-bin')).toHaveLength(0);
    // 新 binary 订阅者补最新帧也走二进制（秒显）
    h.hub.subscribe('c-bin2', 'dev3', 's1', 'browser', true);
    expect(h.pushedBin).toHaveLength(2);
    expect(h.pushedBin[1]!.connId).toBe('c-bin2');
  });

  it('toolActivitiesFor：返回在跑的 browser/computer 活动（含摘要与 running），停跑即排除；activityFor 计数同步归零', () => {
    const h = makeHarness();
    h.browser.stateListener!(
      {
        actions: [
          { sessionId: 's1', id: 'a1', tool: 'click', tier: 'write', summary: '点击 登录', at: 1, ok: true },
          { sessionId: 's2', id: 'a2', tool: 'open', tier: 'read', summary: '打开页面', at: 2, ok: true },
        ],
      } as never,
      new Map([
        ['s1', 2],
        ['s2', 1],
      ]),
    );
    h.computer.stateListener!(
      {
        actions: [
          { sessionId: 's1', id: 'c1', tool: 'move', tier: 'write', summary: '移动鼠标', at: 3, ok: true },
        ],
      } as never,
      new Map([['s1', 1]]),
    );

    // activityFor 保持既有的按源计数语义。
    expect(h.hub.activityFor('s1')).toEqual({ browser: 2, computer: 1 });
    expect(h.hub.activityFor('s2')).toEqual({ browser: 1, computer: 0 });

    const activities = h.hub.toolActivitiesFor('s1');
    expect(activities).toHaveLength(2);
    expect(activities[0]).toMatchObject({
      sessionId: 's1',
      kind: 'browser',
      acting: true,
      running: 2,
      summary: '点击 登录',
    });
    expect(activities[1]).toMatchObject({
      sessionId: 's1',
      kind: 'computer',
      acting: true,
      running: 1,
      summary: '移动鼠标',
    });
    expect(h.hub.toolActivitiesFor('s2')).toEqual([
      expect.objectContaining({ sessionId: 's2', kind: 'browser', running: 1, summary: '打开页面' }),
    ]);
    expect(h.hub.toolActivitiesFor('missing')).toEqual([]);

    // 返回的是快照拷贝：调用方修改不污染 hub 内部状态。
    activities.pop();
    expect(h.hub.toolActivitiesFor('s1')).toHaveLength(2);

    // browser 侧停跑（running 归零）：该条目立即从活跃列表消失，computer 不受影响。
    h.browser.stateListener!({ actions: [] } as never, new Map([['s2', 1]]));
    expect(h.hub.activityFor('s1')).toEqual({ browser: 0, computer: 1 });
    expect(h.hub.toolActivitiesFor('s1')).toEqual([
      expect.objectContaining({ sessionId: 's1', kind: 'computer', running: 1, summary: '移动鼠标' }),
    ]);

    // computer 侧也停跑：会话不再有工具活动。
    h.computer.stateListener!({ actions: [] } as never, new Map());
    expect(h.hub.activityFor('s1')).toEqual({ browser: 0, computer: 0 });
    expect(h.hub.toolActivitiesFor('s1')).toEqual([]);
  });

  it('回归：多设备订阅时 pushState 每连接独立去重，全部设备均收到后续状态更新', async () => {
    const h = makeHarness();
    h.hub.subscribe('c1', 'dev1', 's1', 'browser');
    h.hub.subscribe('c2', 'dev2', 's1', 'browser');
    await vi.advanceTimersByTimeAsync(0);
    h.pushed.length = 0;

    h.browser.lastCbs!.onState({ paused: true, reason: 'occluded', degraded: true });
    const c1States = h.pushed.filter((m) => m.method === 'screencast.state' && m.connId === 'c1');
    const c2States = h.pushed.filter((m) => m.method === 'screencast.state' && m.connId === 'c2');
    expect(c1States).toHaveLength(1);
    expect(c2States).toHaveLength(1);
    expect(c2States[0]!.params).toMatchObject({ paused: true, reason: 'occluded', degraded: true });
  });

  it('端到端 ack 滑动窗口：满窗按 latest-wins 暂存，收到 ackFrameId 立即补发最新帧', async () => {
    const h = makeHarness();
    const res = h.hub.subscribe('c1', 'dev1', 's1', 'browser', true, true);
    expect(res).toMatchObject({ ok: true, ack: true, caps: { wheelDom: true } });
    await vi.advanceTimersByTimeAsync(0);

    // MAX_IN_FLIGHT_FRAMES = 2：前 2 帧直发，第 3/4 帧满窗合并只留第 4 帧
    const mk = (b: number): ScreencastFrameOut => ({ ...FRAME, data: '', jpeg: Buffer.from([0xff, 0xd8, b, 0xff, 0xd9]) });
    h.browser.lastCbs!.onFrame(mk(1));
    h.browser.lastCbs!.onFrame(mk(2));
    h.browser.lastCbs!.onFrame(mk(3));
    h.browser.lastCbs!.onFrame(mk(4));
    expect(h.pushedBin).toHaveLength(2);
    expect((h.pushedBin[1]!.frame as { frameId: number }).frameId).toBe(2);

    // 客户端确认第 2 帧 → 立刻补发最新帧（frameId=4，跳过陈旧的 frameId=3）
    h.hub.stat('s1', 80, { connId: 'c1', ackFrameId: 2 });
    expect(h.pushedBin).toHaveLength(3);
    expect((h.pushedBin[2]!.frame as { frameId: number }).frameId).toBe(4);
    expect(h.pushedBin[2]!.jpeg[2]).toBe(4);
  });

  it('后台省流：setConnHidden(true) 立即停推帧，全隐藏 3s 后暂停采集，回前台立即恢复', async () => {
    const h = makeHarness();
    h.hub.subscribe('c1', 'dev1', 's1', 'computer', true, true);
    const stopSpy = h.computer.startScreenStream.mock.results[0]!.value.stop as ReturnType<typeof vi.fn>;

    h.hub.setConnHidden('c1', true);
    h.computer.lastCbs!.onFrame({ data: '', jpeg: Buffer.from([1, 2, 3]), width: 800, height: 600, screenWidth: 1920, screenHeight: 1080 });
    expect(h.pushedBin).toHaveLength(0);

    // 3s 宽限到期 → 暂停共享采集源
    await vi.advanceTimersByTimeAsync(3100);
    expect(stopSpy).toHaveBeenCalledTimes(1);

    // 回前台 → 重新拉起采集源
    h.hub.setConnHidden('c1', false);
    expect(h.computer.startScreenStream).toHaveBeenCalledTimes(2);
  });

  it('自适应防振荡：触底档持续高滞后 45s 绝不误升档；多流 computer 取最保守档（Math.max）', async () => {
    const h = makeHarness();
    h.hub.subscribe('c1', 'dev1', 's1', 'browser', true, true);
    await vi.advanceTimersByTimeAsync(0);

    // 连续两轮滞后打到触底档（profileIdx = 2）
    h.hub.stat('s1', 3000, { connId: 'c1' });
    await vi.advanceTimersByTimeAsync(6000);
    h.hub.stat('s1', 3000, { connId: 'c1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(3);

    // 持续弱网期间即使桌面持续出帧，每 20s 报一次触底高滞后，满 60s 也不得误升档重启
    for (let i = 0; i < 3; i++) {
      h.browser.lastCbs!.onFrame(FRAME);
      await vi.advanceTimersByTimeAsync(20_000);
      h.hub.stat('s1', 2800, { connId: 'c1' });
    }
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(3);

    // 多流 computer：sA 降档到 1，sB 保持 0 → 全局 computer 必须保持最保守档（不因 Math.min 拉回 0）
    const h2 = makeHarness();
    h2.hub.subscribe('ca', 'da', 'sA', 'computer', true, true);
    h2.hub.subscribe('cb', 'db', 'sB', 'computer', true, true);
    h2.hub.stat('sA', 2500, { connId: 'ca' });
    expect(h2.computer.startScreenStream).toHaveBeenCalledTimes(2);
    // 15s 扫描时 sA 仍在降级冷却内 → 不得被 sB(profileIdx=0) 强行拉回重开
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h2.computer.startScreenStream).toHaveBeenCalledTimes(2);
  });

  it('滚轮方向统一（wheelMode=dom）+ 钳位防阻塞侧车', async () => {
    const h = makeHarness({ pin: '135790' });
    h.unlock.unlock('dev1', '135790');
    h.hub.subscribe('c1', 'dev1', 's1', 'browser');
    await vi.advanceTimersByTimeAsync(0);
    h.browser.lastCbs!.onFrame(FRAME);
    // DOM 正值向下滚：browser 保持正值并透传 deltaX
    await h.hub.input('dev1', { sessionId: 's1', kind: 'wheel', x: 100, y: 100, deltaX: 40, deltaY: 120, wheelMode: 'dom' });
    expect(h.browser.remoteInput).toHaveBeenLastCalledWith('s1', expect.objectContaining({ kind: 'wheel', deltaY: 125, deltaX: 50 }));

    // computer：DOM 正值（向下滚）必须取反为负值（Win32/X11 120/格）且大值钳位在 -600
    h.hub.subscribe('c2', 'dev1', 's2', 'computer');
    h.computer.lastCbs!.onFrame({ data: '', jpeg: Buffer.from([1, 2]), width: 800, height: 600, screenWidth: 1920, screenHeight: 1080 });
    await h.hub.input('dev1', { sessionId: 's2', kind: 'wheel', x: 100, y: 100, deltaY: 5000, wheelMode: 'dom' });
    expect(h.computer.remoteInput).toHaveBeenLastCalledWith('s2', expect.objectContaining({ kind: 'wheel', deltaY: -600 }));
  });

  it('toolActivity 优先采用在途摘要（computer inFlightSummaries 与 browser sessions.inFlight）而非上一条已完成 actions', () => {
    const h = makeHarness();
    // computer：actions 为空但带当次 inFlightSummaries；随后 actions 仍有旧记录时仍取最新 inFlightSummaries
    h.computer.stateListener!(
      { actions: [{ sessionId: 's1', id: 'c0', tool: 'screenshot', tier: 'read', summary: '旧截图', at: 1, ok: true }] } as never,
      new Map([['s1', 1]]),
      new Map([['s1', '点击 (120, 340)']]),
    );
    const compEv = h.pushedAll.filter((m) => m.method === 'session.toolActivity').pop();
    expect(compEv?.params).toMatchObject({
      sessionId: 's1',
      kind: 'computer',
      acting: true,
      running: 1,
      summary: '点击 (120, 340)',
    });

    // browser：sessions[].inFlight.summary 优先于 actions[] 中上一条历史动作
    h.browser.stateListener!(
      {
        actions: [{ sessionId: 's2', id: 'b0', tool: 'navigate_page', tier: 'navigate', summary: '旧导航', at: 1, ok: true }],
        sessions: [
          {
            sessionId: 's2',
            inFlight: { tool: 'click', summary: '点击 提交', startedAt: 2 },
          },
        ],
      } as never,
      new Map([['s2', 1]]),
    );
    const brEv = h.pushedAll.filter((m) => m.method === 'session.toolActivity').pop();
    expect(brEv?.params).toMatchObject({
      sessionId: 's2',
      kind: 'browser',
      acting: true,
      running: 1,
      summary: '点击 提交',
    });
  });
});
