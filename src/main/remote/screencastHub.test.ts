/**
 * ScreencastHub 单测：订阅扇出 / auto 源选择（acting 驱动 + browser 优先）
 * / 新订阅者补帧 / 触控接管闸口链（总开关 → 源档位 → 口令放行 → 坐标反算）
 * / 滞后反馈降档重启源 / conn 断开清理 / acting 投影广播。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}));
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
import type { BrowserPanelState, ComputerPanelState, RemoteSettings, SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import type { BrowserService } from '../browser/BrowserService';
import type { ComputerService } from '../computer/ComputerService';
import type { ScreencastFrameOut, ScreencastProfile, ScreencastStateOut } from '../browser/browserScreencast';
import type { ComputerStreamFrame, ComputerStreamState } from '../computer/ComputerService';
import { InputUnlockManager, generatePinSalt, SCREENCAST_ERR } from './inputUnlock';
import { resolveScreencastHostSession } from './remoteProjectionHelpers';
import { RemoteService, type RemoteServiceDeps } from './remoteService';
import { ScreencastHub, type ScreencastHubDeps } from './screencastHub';

// ------------------------------------------------------------------ stubs

type StateListener = (
  state: never,
  acting: ReadonlyMap<string, number>,
  inFlightSummaries?: ReadonlyMap<string, string>,
) => void;

class BrowserStub {
  handlesBySession = new Map<string, { stop: ReturnType<typeof vi.fn<() => Promise<void>>> }>();
  cbsBySession = new Map<string, { onFrame: (f: ScreencastFrameOut) => void; onState: (s: ScreencastStateOut) => void }>();
  lastCbs?: { onFrame: (f: ScreencastFrameOut) => void; onState: (s: ScreencastStateOut) => void };
  lastProfile?: ScreencastProfile;
  startScreencast = vi.fn(async (sid: string, profile: ScreencastProfile, cbs: { onFrame: (f: ScreencastFrameOut) => void; onState: (s: ScreencastStateOut) => void }) => {
    this.lastCbs = cbs;
    this.cbsBySession.set(sid, cbs);
    this.lastProfile = profile;
    const handle = { stop: vi.fn(async () => undefined) };
    this.handlesBySession.set(sid, handle);
    return handle;
  });
  remoteInput = vi.fn(async () => undefined);
  captureNow = vi.fn(async () => undefined);
  setRemoteObservers = vi.fn();
  stateListener: StateListener | null = null;
  getState?: () => BrowserPanelState;
  onStateChange(cb: StateListener): () => void {
    this.stateListener = cb;
    return () => {
      if (this.stateListener === cb) this.stateListener = null;
    };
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
  getState?: () => ComputerPanelState;
  onStateChange(cb: StateListener): () => void {
    this.stateListener = cb;
    return () => {
      if (this.stateListener === cb) this.stateListener = null;
    };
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

function makeHarness(opts?: {
  pin?: string;
  settings?: SettingsStore;
  noComputer?: boolean;
  isSessionVisible?: (sessionId: string) => boolean;
  resolveHostSession?: ScreencastHubDeps['resolveHostSession'];
}): Harness {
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
    isSessionVisible: opts?.isSessionVisible ?? (() => true),
    ...(opts?.resolveHostSession ? { resolveHostSession: opts.resolveHostSession } : {}),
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

  it('XAgent 归属映射：computer/browser acting 上卷到可见宿主会话并带 [引擎 · 角色] 前缀', () => {
    const h = makeHarness({
      isSessionVisible: (sid) => sid === 'p1',
      resolveHostSession: (sid) => {
        if (sid === 'p1') return { hostSessionId: 'p1' };
        if (sid === 'child-pi') return { hostSessionId: 'p1', label: 'Pi · ZH Promo Publisher' };
        return undefined;
      },
    });

    h.computer.stateListener!(
      { actions: [], ownerSessionId: 'child-pi' } as never,
      new Map([['child-pi', 1]]),
      new Map([['child-pi', '点击 Chrome (520, 310)']]),
    );

    const events = h.pushedAll.filter((m) => m.method === 'session.toolActivity');
    expect(events).toHaveLength(1);
    expect(events[0]!.params).toMatchObject({
      sessionId: 'p1',
      kind: 'computer',
      acting: true,
      running: 1,
      summary: '[Pi · ZH Promo Publisher] 点击 Chrome (520, 310)',
    });
    expect(h.hub.activityFor('p1')).toEqual({ browser: 0, computer: 1 });
    expect(h.hub.activityFor('child-pi')).toEqual({ browser: 0, computer: 0 });
    expect(h.hub.toolActivitiesFor('p1')).toEqual([
      expect.objectContaining({
        sessionId: 'p1',
        kind: 'computer',
        acting: true,
        running: 1,
        summary: '[Pi · ZH Promo Publisher] 点击 Chrome (520, 310)',
      }),
    ]);
    expect(h.hub.toolActivitiesFor('child-pi')).toEqual([]);

    // 结束 acting → 以父会话 id 广播收口并清空活跃快照
    h.computer.stateListener!({ actions: [] } as never, new Map());
    expect(h.pushedAll.filter((m) => m.method === 'session.toolActivity').pop()?.params).toMatchObject({
      sessionId: 'p1',
      kind: 'computer',
      acting: false,
      running: 0,
    });
    expect(h.hub.toolActivitiesFor('p1')).toEqual([]);
  });

  it('父会话与多 XAgent 并发仲裁：主会话自身优先；子会话接替/切换时主动刷新摘要与 running', () => {
    const h = makeHarness({
      isSessionVisible: (sid) => sid === 'p1',
      resolveHostSession: (sid) => {
        if (sid === 'p1') return { hostSessionId: 'p1' };
        if (sid === 'c1') return { hostSessionId: 'p1', label: 'Pi · A' };
        if (sid === 'c2') return { hostSessionId: 'p1', label: 'Codex · B' };
        return undefined;
      },
    });

    // 1. c1 单独在跑
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c1', inFlight: { tool: 'click', summary: '点击 A', startedAt: 1 } }] } as never,
      new Map([['c1', 1]]),
    );
    // 2. c2 并行开跑（总 running=2，后启动子会话摘要优先）
    h.browser.stateListener!(
      {
        actions: [],
        sessions: [
          { sessionId: 'c1', inFlight: { tool: 'click', summary: '点击 A', startedAt: 1 } },
          { sessionId: 'c2', inFlight: { tool: 'fill', summary: '填写 B', startedAt: 2 } },
        ],
      } as never,
      new Map([['c1', 1], ['c2', 1]]),
    );
    // 3. p1 自身也加入（总 running=3，主会话自身优先且不带子代理前缀）
    h.browser.stateListener!(
      {
        actions: [],
        sessions: [
          { sessionId: 'p1', inFlight: { tool: 'navigate_page', summary: '打开主页', startedAt: 3 } },
          { sessionId: 'c1', inFlight: { tool: 'click', summary: '点击 A', startedAt: 1 } },
          { sessionId: 'c2', inFlight: { tool: 'fill', summary: '填写 B', startedAt: 2 } },
        ],
      } as never,
      new Map([['p1', 1], ['c1', 1], ['c2', 1]]),
    );
    // 4. p1 收口，仅剩 c2（running=1）
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c2', inFlight: { tool: 'fill', summary: '填写 B', startedAt: 2 } }] } as never,
      new Map([['c2', 1]]),
    );
    // 5. 同 running=1 下由 c2 切换为 c1（targetSwitched）
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c1', inFlight: { tool: 'click', summary: '点击 A', startedAt: 4 } }] } as never,
      new Map([['c1', 1]]),
    );

    const events = h.pushedAll
      .filter((m) => m.method === 'session.toolActivity')
      .map((m) => m.params as { running: number; summary?: string });
    expect(events).toEqual([
      expect.objectContaining({ running: 1, summary: '[Pi · A] 点击 A' }),
      expect.objectContaining({ running: 2, summary: '[Codex · B] 填写 B' }),
      expect.objectContaining({ running: 3, summary: '打开主页' }),
      expect.objectContaining({ running: 1, summary: '[Codex · B] 填写 B' }),
      expect.objectContaining({ running: 1, summary: '[Pi · A] 点击 A' }),
    ]);
  });

  it('auto 源与 browser 路由：XAgent 子会话起流/帧归属/snapshot/input/热切换/回收回落全链路', async () => {
    const h = makeHarness({
      pin: '135790',
      isSessionVisible: (sid) => sid === 'p1',
      resolveHostSession: (sid) => {
        if (sid === 'p1') return { hostSessionId: 'p1' };
        if (sid === 'c1') return { hostSessionId: 'p1', label: 'Pi · A' };
        if (sid === 'c2') return { hostSessionId: 'p1', label: 'Codex · B' };
        return undefined;
      },
    });
    h.unlock.unlock('dev1', '135790');

    // 先以 auto 订阅 p1（此时无活动源）
    expect(h.hub.subscribe('conn1', 'dev1', 'p1', 'auto').activeKind).toBeNull();

    // c1 开始 browser acting → 自动选 browser 并直接以 c1 起流，推给手机的帧仍标 sessionId='p1'
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c1', state: 'acting', inFlight: { tool: 'navigate_page', summary: '打开页', startedAt: 1 } }] } as never,
      new Map([['c1', 1]]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledWith('c1', expect.any(Object), expect.any(Object));
    h.browser.lastCbs!.onFrame(FRAME);
    const frameMsg = h.pushed.filter((m) => m.method === 'screencast.frame').pop();
    expect(frameMsg?.params).toMatchObject({ sessionId: 'p1', kind: 'browser' });

    // c1 工具调用结束但页面仍存活在 sessions 中 → 保持 c1 推流，snapshot 与 input 仍路由到 c1
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c1', state: 'idle' }] } as never,
      new Map(),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);
    await h.hub.snapshot('p1');
    expect(h.browser.captureNow).toHaveBeenLastCalledWith('c1');
    await h.hub.input('dev1', { sessionId: 'p1', kind: 'click', x: 512, y: 384 });
    expect(h.browser.remoteInput).toHaveBeenLastCalledWith('c1', { kind: 'click', x: 640, y: 400 });

    // c2 开始 browser acting → 停掉 c1 的旧流并切换到 c2
    h.browser.stateListener!(
      {
        actions: [],
        sessions: [
          { sessionId: 'c1', state: 'idle' },
          { sessionId: 'c2', state: 'acting', inFlight: { tool: 'click', summary: '点按钮', startedAt: 2 } },
        ],
      } as never,
      new Map([['c2', 1]]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.handlesBySession.get('c1')?.stop).toHaveBeenCalledTimes(1);
    expect(h.browser.startScreencast).toHaveBeenLastCalledWith('c2', expect.any(Object), expect.any(Object));

    // c2 退出（sessions 不再含 c2），仅剩 p1 自身开页 → 自动回切到 p1
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'p1', state: 'idle' }] } as never,
      new Map(),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.handlesBySession.get('c2')?.stop).toHaveBeenCalledTimes(1);
    expect(h.browser.startScreencast).toHaveBeenLastCalledWith('p1', expect.any(Object), expect.any(Object));
  });

  it('browser 重试退避期遇到新 XAgent acting 立即切流起播（不空等 5s 重试定时器）', async () => {
    const h = makeHarness({
      isSessionVisible: (sid) => sid === 'p1',
      resolveHostSession: (sid) => (sid === 'p1' ? { hostSessionId: 'p1' } : sid === 'c1' ? { hostSessionId: 'p1', label: 'Pi · A' } : undefined),
    });
    h.browser.startScreencast.mockRejectedValueOnce(new Error('no active page'));
    h.hub.subscribe('conn1', 'dev1', 'p1', 'browser');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);
    expect(h.browser.startScreencast).toHaveBeenLastCalledWith('p1', expect.any(Object), expect.any(Object));

    // c1 立刻开启 browser acting → 即使 p1 在 5s retryTimer 退避中，也应立即切去 c1 起流
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c1', state: 'acting' }] } as never,
      new Map([['c1', 1]]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(2);
    expect(h.browser.startScreencast).toHaveBeenLastCalledWith('c1', expect.any(Object), expect.any(Object));
  });

  it('computer 触控接管：XAgent 子会话持写占用时路由给子会话；它方占用时不冒用', async () => {
    const h = makeHarness({
      pin: '135790',
      isSessionVisible: (sid) => sid === 'p1',
      resolveHostSession: (sid) => {
        if (sid === 'p1') return { hostSessionId: 'p1' };
        if (sid === 'c1') return { hostSessionId: 'p1', label: 'Pi · A' };
        if (sid === 'other') return { hostSessionId: 'other' };
        return undefined;
      },
    });
    h.unlock.unlock('dev1', '135790');
    h.hub.subscribe('conn1', 'dev1', 'p1', 'computer');
    h.computer.lastCbs!.onFrame({ data: 'x'.repeat(32), width: 800, height: 600, screenWidth: 1920, screenHeight: 1200 });

    // c1 持有写占用（通过 getState 返回）
    h.computer.getState = () => ({ ownerSessionId: 'c1', status: 'running', locked: false, actions: [] });
    await h.hub.input('dev1', { sessionId: 'p1', kind: 'click', x: 400, y: 300 });
    expect(h.computer.remoteInput).toHaveBeenLastCalledWith('c1', { kind: 'click', x: 960, y: 600 });

    // 占用属于无关会话 other → 仍以 p1 调用服务层（让 ComputerService 互斥锁判定拒绝）
    h.computer.getState = () => ({ ownerSessionId: 'other', status: 'running', locked: false, actions: [] });
    await h.hub.input('dev1', { sessionId: 'p1', kind: 'click', x: 400, y: 300 });
    expect(h.computer.remoteInput).toHaveBeenLastCalledWith('p1', { kind: 'click', x: 960, y: 600 });
  });

  it('resolveScreencastHostSession：正确映射 xagent / 普通 / sidechat 并过滤归档与赛马会话', () => {
    const mk = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
      id,
      engine: 'pi',
      title: id,
      cwd: '/tmp/w',
      chatMode: 'work',
      modelId: 'm1',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      ...patch,
    });
    const map = new Map<string, SessionMeta>([
      ['p1', mk('p1', { engine: 'claude' })],
      ['p-arch', mk('p-arch', { archived: true })],
      ['p-race', mk('p-race', { raceId: 'r1', derivedKind: 'raceRole' })],
      ['side1', mk('side1', { sidechat: true })],
      ['c-role', mk('c-role', { engine: 'pi', derivedKind: 'xagent', parentId: 'p1', title: 'Subagent (ZH Promo Publisher)' })],
      ['c-plain', mk('c-plain', { engine: 'codex', derivedKind: 'xagent', parentId: 'p1', title: 'Subagent' })],
      ['c-arch-parent', mk('c-arch-parent', { engine: 'pi', derivedKind: 'xagent', parentId: 'p-arch', title: 'Subagent (x)' })],
      ['c-race-parent', mk('c-race-parent', { engine: 'pi', derivedKind: 'xagent', parentId: 'p-race', title: 'Subagent (x)' })],
    ]);
    const metaOf = (id: string) => map.get(id);

    expect(resolveScreencastHostSession(metaOf, 'c-role')).toEqual({
      hostSessionId: 'p1',
      label: 'Pi · ZH Promo Publisher',
    });
    expect(resolveScreencastHostSession(metaOf, 'c-plain')).toEqual({
      hostSessionId: 'p1',
      label: 'Codex',
    });
    expect(resolveScreencastHostSession(metaOf, 'p1')).toEqual({ hostSessionId: 'p1' });
    expect(resolveScreencastHostSession(metaOf, 'side1')).toEqual({ hostSessionId: 'side1' });
    expect(resolveScreencastHostSession(metaOf, 'p-arch')).toBeUndefined();
    expect(resolveScreencastHostSession(metaOf, 'p-race')).toBeUndefined();
    expect(resolveScreencastHostSession(metaOf, 'c-arch-parent')).toBeUndefined();
    expect(resolveScreencastHostSession(metaOf, 'c-race-parent')).toBeUndefined();
    expect(resolveScreencastHostSession(metaOf, 'missing')).toBeUndefined();
  });

  it('resolveScreencastHostSession 边界：拦截显式 archived 子会话、孤儿无 parentId 与嵌套 xagent 父会话', () => {
    const mk = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
      id,
      engine: 'pi',
      title: 'Subagent (Role)',
      cwd: '/tmp/w',
      chatMode: 'work',
      modelId: 'm1',
      permissionMode: 'default',
      planMode: false,
      status: 'running',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      ...patch,
    });
    const map = new Map<string, SessionMeta>([
      ['p1', mk('p1', { engine: 'claude', title: 'Host' })],
      ['archived-child', mk('archived-child', { parentId: 'p1', derivedKind: 'xagent', archived: true })],
      ['orphan', mk('orphan', { derivedKind: 'xagent' })],
      ['nested-parent', mk('nested-parent', { parentId: 'p1', derivedKind: 'xagent' })],
      ['nested-child', mk('nested-child', { parentId: 'nested-parent', derivedKind: 'xagent' })],
    ]);
    const metaOf = (id: string) => map.get(id);
    expect(resolveScreencastHostSession(metaOf, 'archived-child')).toBeUndefined();
    expect(resolveScreencastHostSession(metaOf, 'orphan')).toBeUndefined();
    expect(resolveScreencastHostSession(metaOf, 'nested-child')).toBeUndefined();
  });

  it('B1 回归：宿主无页面而 XAgent 子会话退出后平稳停流清帧并切至待机，绝不回落建空白页或进 5s 报错循环', async () => {
    const h = makeHarness({
      settings: makeSettings({ computerUse: false }),
      resolveHostSession: (sid) => (sid === 'p1' ? { hostSessionId: 'p1' } : sid === 'c1' ? { hostSessionId: 'p1', label: 'Pi · A' } : undefined),
    });
    h.browser.getState = () => ({ status: 'running', sessions: [], actions: [] }) as never;

    // auto 订阅下先由 c1 持真实活页跑起来
    h.hub.subscribe('conn1', 'dev1', 'p1', 'auto');
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c1', tabCount: 1, state: 'acting', inFlight: { tool: 'click', summary: '点按钮', startedAt: 1 } }] } as never,
      new Map([['c1', 1]]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);
    expect(h.browser.startScreencast).toHaveBeenLastCalledWith('c1', expect.any(Object), expect.any(Object));
    h.browser.cbsBySession.get('c1')!.onFrame(FRAME);

    // c1 完成退出且释放页签（liveSet=[]，宿主 p1 从未开页）
    h.browser.stateListener!({ actions: [], sessions: [] } as never, new Map());
    await vi.advanceTimersByTimeAsync(0);

    // 关键断言：绝不再调 startScreencast('p1')，而是平稳停掉 c1 流并暂停待机
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);
    expect(h.browser.handlesBySession.get('c1')!.stop).toHaveBeenCalledTimes(1);
    const states = h.pushed.filter((m) => m.connId === 'conn1' && m.method === 'screencast.state').map((m) => m.params as Record<string, unknown>);
    expect(states[states.length - 1]).toMatchObject({ sessionId: 'p1', activeKind: null, paused: true, reason: 'unavailable' });

    // 等 10s 确认没有任何 5s retryTimer 惊扰 p1
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);

    // 新订阅者连上来（auto）不会吃到 c1 已过期的旧帧，也不惊扰无页 p1
    h.pushed.length = 0;
    expect(h.hub.subscribe('conn2', 'dev2', 'p1', 'auto').activeKind).toBeNull();
    expect(h.pushed.filter((m) => m.connId === 'conn2' && m.method === 'screencast.frame')).toHaveLength(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);
  });

  it('B1 显式 browser 模式：观测子会话退出后暂挂等待，不向无页宿主 p1 轮询', async () => {
    const h = makeHarness({
      settings: makeSettings({ computerUse: false }),
      resolveHostSession: (sid) => (sid === 'p1' ? { hostSessionId: 'p1' } : sid === 'c1' ? { hostSessionId: 'p1', label: 'Pi · A' } : undefined),
    });
    h.browser.getState = () =>
      ({ status: 'running', sessions: [{ sessionId: 'c1', tabCount: 1, state: 'idle' }], actions: [] }) as never;

    h.hub.subscribe('conn1', 'dev1', 'p1', 'browser');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenLastCalledWith('c1', expect.any(Object), expect.any(Object));

    h.browser.stateListener!({ actions: [], sessions: [] } as never, new Map());
    await vi.advanceTimersByTimeAsync(10_000);
    // c1 退出后进入 awaiting 状态，期间绝不对无页 p1 反复 startScreencast
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);
  });

  it('M1 + M2 回归：有 inFlight 源时不兜底已完成 actions；同 running 同目标摘要变化实时推送', () => {
    const h = makeHarness({
      resolveHostSession: (sid) => (sid === 'p1' ? { hostSessionId: 'p1' } : sid === 'c1' ? { hostSessionId: 'p1', label: 'Pi · A' } : undefined),
    });

    // 1. browser state 带 sessions 字段时，即使 actions 有 p1 的历史记录，无 inFlight（如 remoteInput）不借用历史 summary
    h.browser.stateListener!(
      {
        actions: [{ sessionId: 'p1', id: 'old-1', tool: 'click', tier: 'write', summary: '已完成旧动作', at: 1, ok: true }],
        sessions: [{ sessionId: 'p1', tabCount: 1, state: 'acting' }],
      } as never,
      new Map([['p1', 1]]),
    );
    let events = h.pushedAll.filter((m) => m.method === 'session.toolActivity').map((m) => m.params as Record<string, unknown>);
    expect(events[0]).toMatchObject({ sessionId: 'p1', kind: 'browser', acting: true, running: 1 });
    expect(events[0]!.summary).toBeUndefined();

    // 2. computer state 传了空 inFlightSummaries Map（即服务支持在途追踪）：即使 actions 有旧记录也不误借
    h.computer.stateListener!(
      { actions: [{ sessionId: 'p1', id: 'old-c', tool: 'click', tier: 'write', summary: '已完成桌面旧点击', at: 2, ok: true }] } as never,
      new Map([['p1', 1]]),
      new Map(),
    );
    events = h.pushedAll.filter((m) => m.method === 'session.toolActivity').map((m) => m.params as Record<string, unknown>);
    expect(events[1]).toMatchObject({ sessionId: 'p1', kind: 'computer', acting: true, running: 1 });
    expect(events[1]!.summary).toBeUndefined();

    // 3. M2：同目标 c1、同 running=1 下更新 summary，必须立即补推而非被吞
    h.browser.stateListener!({ actions: [], sessions: [] } as never, new Map()); // p1 browser 收口
    h.browser.stateListener!(
      {
        actions: [],
        sessions: [{ sessionId: 'c1', tabCount: 1, state: 'acting', inFlight: { tool: 'click', summary: '点击 A', startedAt: 3 } }],
      } as never,
      new Map([['c1', 1]]),
    );
    h.browser.stateListener!(
      {
        actions: [],
        sessions: [{ sessionId: 'c1', tabCount: 1, state: 'acting', inFlight: { tool: 'fill', summary: '填写 B', startedAt: 4 } }],
      } as never,
      new Map([['c1', 1]]),
    );
    const bUpdates = h.pushedAll
      .filter((m) => m.method === 'session.toolActivity' && (m.params as { kind: string }).kind === 'browser')
      .map((m) => m.params as { acting: boolean; running: number; summary?: string });
    expect(bUpdates.slice(-2)).toEqual([
      expect.objectContaining({ acting: true, running: 1, summary: '[Pi · A] 点击 A' }),
      expect.objectContaining({ acting: true, running: 1, summary: '[Pi · A] 填写 B' }),
    ]);
  });

  it('M5 回归：审批阻塞中尚未开页的 c2（tabCount=0）不抢占 c1 正在观演的浏览器流；开页后才平滑切换', async () => {
    const h = makeHarness({
      resolveHostSession: (sid) => {
        if (sid === 'p1') return { hostSessionId: 'p1' };
        if (sid === 'c1') return { hostSessionId: 'p1', label: 'Pi · A' };
        if (sid === 'c2') return { hostSessionId: 'p1', label: 'Codex · B' };
        return undefined;
      },
    });
    h.hub.subscribe('conn1', 'dev1', 'p1', 'auto');

    // c1 已有活页并推流
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c1', tabCount: 1, state: 'acting', inFlight: { tool: 'click', summary: '点 A', startedAt: 1 } }] } as never,
      new Map([['c1', 1]]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);
    expect(h.browser.startScreencast).toHaveBeenLastCalledWith('c1', expect.any(Object), expect.any(Object));

    // c2 刚调用写工具并阻塞在审批卡之前（acting=1 但 tabCount=0）→ 绝不抢占 c1 的视频流！
    h.browser.stateListener!(
      {
        actions: [],
        sessions: [
          { sessionId: 'c1', tabCount: 1, state: 'idle' },
          { sessionId: 'c2', tabCount: 0, state: 'acting', inFlight: { tool: 'navigate_page', summary: '打开网页', startedAt: 2 } },
        ],
      } as never,
      new Map([['c2', 1]]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);
    expect(h.browser.handlesBySession.get('c1')!.stop).not.toHaveBeenCalled();

    // c2 获批后真实建页（tabCount=1）→ 立刻热切到 c2
    h.browser.stateListener!(
      {
        actions: [],
        sessions: [
          { sessionId: 'c1', tabCount: 1, state: 'idle' },
          { sessionId: 'c2', tabCount: 1, state: 'acting', inFlight: { tool: 'navigate_page', summary: '打开网页', startedAt: 2 } },
        ],
      } as never,
      new Map([['c2', 1]]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(2);
    expect(h.browser.startScreencast).toHaveBeenLastCalledWith('c2', expect.any(Object), expect.any(Object));
    expect(h.browser.handlesBySession.get('c1')!.stop).toHaveBeenCalledTimes(1);
  });

  it('M3 + M4 回归：dropSession / reconcileSessions 回收路由缓存与流；已删除子会话不延续 computer 触控且不可见宿主销毁流', async () => {
    const visible = new Set(['p1', 'other']);
    const children = new Map<string, { hostSessionId: string; label?: string }>([['c1', { hostSessionId: 'p1', label: 'Pi · A' }]]);
    const h = makeHarness({
      pin: '135790',
      isSessionVisible: (sid) => visible.has(sid),
      resolveHostSession: (sid) => {
        if (visible.has(sid)) return { hostSessionId: sid };
        const ch = children.get(sid);
        return ch && visible.has(ch.hostSessionId) ? ch : undefined;
      },
    });
    h.unlock.unlock('dev1', '135790');

    // c1 正在跑 browser 与持有 computer owner
    h.hub.subscribe('conn1', 'dev1', 'p1', 'auto');
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c1', tabCount: 1, state: 'acting', inFlight: { tool: 'click', summary: '点', startedAt: 1 } }] } as never,
      new Map([['c1', 1]]),
    );
    h.computer.stateListener!({ actions: [], ownerSessionId: 'c1' } as never, new Map([['c1', 1]]), new Map([['c1', '点击']]));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenLastCalledWith('c1', expect.any(Object), expect.any(Object));

    // 删除 c1（模拟 closeSession 先清映射再调 dropSession）：立即清路由、向 p1 推收口、且暂停无效子会话流
    children.delete('c1');
    h.hub.dropSession('c1', { deleted: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.hub.activityFor('p1')).toEqual({ browser: 0, computer: 0 });
    expect(h.hub.toolActivitiesFor('p1')).toEqual([]);

    // 切到 computer 后校验 M4：即使 getState() 滞后仍报 ownerSessionId='c1'，因 c1 已删除，hub 绝不继续把触控路由给已销毁的 c1
    h.hub.subscribe('conn1', 'dev1', 'p1', 'computer');
    h.computer.lastCbs!.onFrame({ data: 'x'.repeat(32), width: 800, height: 600, screenWidth: 1920, screenHeight: 1200 });
    h.computer.getState = () => ({ ownerSessionId: 'c1', status: 'running', locked: false, actions: [] });
    await h.hub.input('dev1', { sessionId: 'p1', kind: 'click', x: 100, y: 100 });
    expect(h.computer.remoteInput).toHaveBeenLastCalledWith('p1', expect.objectContaining({ kind: 'click' }));

    // 宿主 p1 随后归档（不可见）→ reconcileSessions 立即销毁其流并停用 computer
    visible.delete('p1');
    h.hub.reconcileSessions();
    await expect(h.hub.snapshot('p1')).resolves.toEqual({ frame: null });
    expect(h.computer.setRemoteObservers).toHaveBeenLastCalledWith(0);
  });

  it('N1 + 竞态 + 边界覆盖：隐藏挂起跨源恢复重估、显式 browser 后启用启动、browserStartSeq 防串帧、TTL/错误码映射与 dispose 退订', async () => {
    let browserEnabled = false;
    const settings = {
      get: () => ({
        remote: {
          enabled: true,
          screencastInput: {
            enabled: true,
            pinSalt: 'salt',
            pinHash: createHash('sha256').update('salt:135790', 'utf8').digest('hex'),
            ttlMin: 30,
          },
        },
        browserUse: { enabled: browserEnabled, mode: 'builtin' },
        computerUse: true,
      }),
    } as unknown as SettingsStore;
    const h = makeHarness({
      settings,
      resolveHostSession: (sid) =>
        sid === 'p1'
          ? { hostSessionId: 'p1' }
          : sid === 'c1'
            ? { hostSessionId: 'p1', label: 'Pi · A' }
            : sid === 'c2'
              ? { hostSessionId: 'p1', label: 'Codex · B' }
              : undefined,
    });
    h.unlock.unlock('dev1', '135790');

    // 1. 显式 browser 订阅但当时 browserUse=false（activeKind=null）；随后启用 browserUse 并有 c1 活动 → 自动启动 c1
    expect(h.hub.subscribe('conn-exp', 'dev2', 'p2', 'browser').activeKind).toBeNull();
    browserEnabled = true;
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'p2', tabCount: 1, state: 'acting' }] } as never,
      new Map([['p2', 1]]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledWith('p2', expect.any(Object), expect.any(Object));
    h.hub.unsubscribe('conn-exp', 'p2');

    // 2. N1：在 browser(c1) 挂起 3s，期间 c1 退场且 c2 启用 computer → 回前台重估切到 computer，且不泄漏 c1 旧帧
    h.hub.subscribe('conn1', 'dev1', 'p1', 'auto');
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c1', tabCount: 1, state: 'acting' }] } as never,
      new Map([['c1', 1]]),
    );
    await vi.advanceTimersByTimeAsync(0);
    h.browser.cbsBySession.get('c1')!.onFrame(FRAME);
    h.hub.setConnHidden('conn1', true);
    await vi.advanceTimersByTimeAsync(3100);
    // 挂起期间 c1 浏览器消失、c2 启动 computer acting
    h.browser.stateListener!({ actions: [], sessions: [] } as never, new Map());
    h.computer.stateListener!({ actions: [], ownerSessionId: 'c2' } as never, new Map([['c2', 1]]), new Map([['c2', '点击']]));
    h.pushed.length = 0;
    h.hub.setConnHidden('conn1', false);
    expect(h.computer.startScreenStream).toHaveBeenCalled();
    // 原 c1 browser 旧帧已清空，恢复不补发 c1 旧帧，且后续触控按无帧原样透传给 c2（绝不借用 c1 1280/1024 换算为 500）
    expect(h.pushed.filter((m) => m.method === 'screencast.frame')).toHaveLength(0);
    await h.hub.input('dev1', { sessionId: 'p1', kind: 'click', x: 400, y: 300 });
    expect(h.computer.remoteInput).toHaveBeenLastCalledWith('c2', { kind: 'click', x: 400, y: 300 });

    // 3. computerOwner 缓存 TTL 分支（不提供 getState）与 locked/error 映射
    h.computer.lastCbs!.onFrame({ data: 'x'.repeat(32), width: 800, height: 600, screenWidth: 1920, screenHeight: 1200 });
    h.computer.stateListener!(
      { actions: [], ownerSessionId: 'c2', ownerExpiresAt: Date.now() + 60_000 } as never,
      new Map([['c2', 1]]),
    );
    await h.hub.input('dev1', { sessionId: 'p1', kind: 'click', x: 400, y: 300 });
    expect(h.computer.remoteInput).toHaveBeenLastCalledWith('c2', { kind: 'click', x: 960, y: 600 });

    // TTL 过期后退回 p1
    h.computer.stateListener!(
      { actions: [], ownerSessionId: 'c2', ownerExpiresAt: Date.now() - 1 } as never,
      new Map(),
    );
    await h.hub.input('dev1', { sessionId: 'p1', kind: 'click', x: 400, y: 300 });
    expect(h.computer.remoteInput).toHaveBeenLastCalledWith('p1', { kind: 'click', x: 960, y: 600 });

    // 'locked' -> desktop_locked; 普通拒绝 -> input_failed
    h.computer.remoteInput.mockRejectedValueOnce(new Error('locked'));
    await expect(h.hub.input('dev1', { sessionId: 'p1', kind: 'click', x: 10, y: 10 })).rejects.toMatchObject({
      code: SCREENCAST_ERR.unavailable,
      message: 'desktop_locked',
    });
    h.computer.remoteInput.mockRejectedValueOnce(new Error('busy'));
    await expect(h.hub.input('dev1', { sessionId: 'p1', kind: 'click', x: 10, y: 10 })).rejects.toMatchObject({
      code: SCREENCAST_ERR.unavailable,
      message: 'input_failed',
    });

    // 4. browserStartSeq 异步切源竞态：c1 startScreencast 迟到返回时主动 stop 句柄并忽略迟到帧
    h.computer.stateListener!({ actions: [] } as never, new Map());
    const slowC1Handle = { stop: vi.fn(async () => undefined) };
    let resolveSlowC1!: (handle: typeof slowC1Handle) => void;
    let c1Cbs!: { onFrame: (f: ScreencastFrameOut) => void; onState: (s: ScreencastStateOut) => void };
    h.browser.startScreencast.mockImplementationOnce((_sid, _prof, cbs) => {
      c1Cbs = cbs;
      return new Promise<typeof slowC1Handle>((resolve) => {
        resolveSlowC1 = resolve;
      });
    });
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c1', tabCount: 1, state: 'acting' }] } as never,
      new Map([['c1', 1]]),
    );
    // 在 c1 尚未 resolve 前，c2 接管
    h.browser.stateListener!(
      {
        actions: [],
        sessions: [
          { sessionId: 'c1', tabCount: 1, state: 'idle' },
          { sessionId: 'c2', tabCount: 1, state: 'acting' },
        ],
      } as never,
      new Map([['c2', 1]]),
    );
    await vi.advanceTimersByTimeAsync(0);
    h.pushed.length = 0;
    // 迟到的 c1 句柄完成并试图推帧 → 句柄被 stop 且帧被丢弃
    resolveSlowC1(slowC1Handle);
    await Promise.resolve();
    await Promise.resolve();
    c1Cbs.onFrame(FRAME);
    expect(slowC1Handle.stop).toHaveBeenCalledTimes(1);
    expect(h.pushed.filter((m) => m.method === 'screencast.frame')).toHaveLength(0);

    // 5. dispose() 真正退订两项底层服务的 onStateChange 监听器
    expect(h.browser.stateListener).not.toBeNull();
    expect(h.computer.stateListener).not.toBeNull();
    h.hub.dispose();
    expect(h.browser.stateListener).toBeNull();
    expect(h.computer.stateListener).toBeNull();
  });

  it('RemoteService 端到端接线：真推送、SyncVersion 签发、handleClientRpc 真分发、子会话 4004 拦截、Resume 去重与 dropSession 收口', async () => {
    const browser = new BrowserStub();
    const computer = new ComputerStub();
    type WireSync = { lane?: string; producerEpoch?: string; revision?: number; key?: string };
    const sentFrames: Array<{
      rpc?: { id?: number; result?: unknown; method?: string; params?: unknown; sync?: WireSync };
    }> = [];
    const metas: SessionMeta[] = [
      {
        id: 'p1',
        engine: 'claude',
        title: '宣发',
        cwd: '/tmp/w',
        chatMode: 'work',
        modelId: 'm1',
        permissionMode: 'default',
        planMode: false,
        status: 'running',
        createdAt: 1,
        updatedAt: 1,
        pinned: false,
      },
      {
        id: 'child-pi',
        engine: 'pi',
        title: 'Subagent (ZH Promo Publisher)',
        cwd: '/tmp/w',
        chatMode: 'work',
        modelId: 'm2',
        permissionMode: 'default',
        planMode: false,
        status: 'running',
        createdAt: 2,
        updatedAt: 2,
        pinned: false,
        parentId: 'p1',
        derivedKind: 'xagent',
      },
      {
        id: 'child-codex',
        engine: 'codex',
        title: 'Subagent (EN Editor)',
        cwd: '/tmp/w',
        chatMode: 'work',
        modelId: 'm3',
        permissionMode: 'default',
        planMode: false,
        status: 'running',
        createdAt: 3,
        updatedAt: 3,
        pinned: false,
        parentId: 'p1',
        derivedKind: 'xagent',
      },
    ];
    const deps: RemoteServiceDeps = {
      settings: {
        get: () => ({
          remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
          browserUse: { enabled: true, mode: 'builtin' },
          computerUse: true,
        }),
        set: () => ({
          remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
        }),
      } as unknown as SettingsStore,
      sessions: {
        list: () => metas,
        getMessages: () => [],
      } as unknown as RemoteServiceDeps['sessions'],
      notifications: { markReadForRequest: vi.fn() } as unknown as RemoteServiceDeps['notifications'],
      cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
      browser: browser as unknown as BrowserService,
      computer: computer as unknown as ComputerService,
    };
    const svc = new RemoteService(deps, () => undefined);
    // 注入真实认证连接，不覆盖 svc.push（完整走 sanitize / syncVersions / resume / frequency guard / handleClientRpc 链路）
    const svcAny = svc as unknown as {
      conns: Map<
        string,
        {
          connId: string;
          rawConnId?: string;
          leg?: { sendRaw: (frame: unknown) => void };
          authed: boolean;
          deviceId?: string;
          authFailures: number;
          lastSeenAt: number;
          rate: { tokens: number; lastAt: number; overLimitStreak: number; limited: number; limitedByMethod: Map<string, number>; limitedSince: number };
        }
      >;
      handleClientRpc: (connId: string, rpc: { jsonrpc?: string; id?: unknown; method?: unknown; params?: unknown }) => Promise<void>;
      syncVersions: { stampAuthoritative: (lane: 'toolActivity', key: string, auth: boolean) => WireSync };
      resume: {
        currentCursor: () => { hostEpoch: string; seq: number };
        negotiate: (raw: unknown) => { status: string; events?: Array<{ method: string; params: unknown }> };
      };
    };
    svcAny.conns.set('conn1', {
      connId: 'conn1',
      rawConnId: 'conn1',
      leg: { sendRaw: (frame) => sentFrames.push(frame as (typeof sentFrames)[number]) },
      authed: true,
      deviceId: 'dev1',
      authFailures: 0,
      lastSeenAt: Date.now(),
      rate: { tokens: 100, lastAt: Date.now(), overLimitStreak: 0, limited: 0, limitedByMethod: new Map(), limitedSince: Date.now() },
    });
    const baseCursor = svcAny.resume.currentCursor();

    // 1. child-pi 触发写点击（持 ownerSessionId='child-pi'），随后 child-pi & child-codex 先后操刀 browser
    computer.stateListener!(
      { actions: [], ownerSessionId: 'child-pi' } as never,
      new Map([['child-pi', 1]]),
      new Map([['child-pi', '点击 Chrome']]),
    );
    browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'child-pi', tabCount: 1, state: 'acting', inFlight: { tool: 'click', summary: '点击 发布', startedAt: 10 } }] } as never,
      new Map([['child-pi', 1]]),
    );
    browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'child-codex', tabCount: 1, state: 'acting', inFlight: { tool: 'fill', summary: '填写 Title', startedAt: 11 } }] } as never,
      new Map([['child-codex', 1]]),
    );

    const toolEvents = sentFrames.filter((f) => f.rpc?.method === 'session.toolActivity');
    expect(toolEvents).toHaveLength(3);
    expect(toolEvents[0]!.rpc).toMatchObject({
      params: { sessionId: 'p1', kind: 'computer', acting: true, running: 1, summary: '[Pi · ZH Promo Publisher] 点击 Chrome' },
      sync: { lane: 'toolActivity', key: 'p1\ncomputer', revision: 1 },
    });
    expect(toolEvents[2]!.rpc!.sync!.revision!).toBeGreaterThan(toolEvents[1]!.rpc!.sync!.revision!);

    // 2. 通过真实 handleClientRpc 入站路径调用 screencast.activity，验证回包帧里的 syncVersion 权威签发
    await svcAny.handleClientRpc('conn1', { jsonrpc: '2.0', id: 101, method: 'screencast.activity', params: { sessionId: 'p1' } });
    const rpcReply = sentFrames.find((f) => f.rpc?.id === 101)?.rpc;
    expect(rpcReply?.sync).toMatchObject({ lane: 'toolActivity', key: 'p1' });
    const actRes = rpcReply?.result as { activities: Array<{ sessionId: string; kind: string; summary?: string }> };
    expect(actRes.activities).toHaveLength(2);
    expect(actRes.activities.find((a) => a.kind === 'browser')?.summary).toBe('[Codex · EN Editor] 填写 Title');

    // 3. 对派生子会话 child-pi 直调 screencast.activity / screencast.subscribe 必须被 requireRemoteSession 4004 拦截
    type RpcCtx = Parameters<typeof svc.rpc.handle>[2];
    const ctx: RpcCtx = {
      connId: 'conn1',
      deviceId: 'dev1',
      stampSync: (lane, key = '*', authoritative = true) =>
        svcAny.syncVersions.stampAuthoritative(lane as 'toolActivity', key, authoritative) as NonNullable<RpcCtx['sync']>,
    };
    await expect(svc.rpc.handle('screencast.activity', { sessionId: 'child-pi' }, ctx)).rejects.toMatchObject({ code: 4004 });
    await expect(svc.rpc.handle('screencast.subscribe', { sessionId: 'child-pi' }, ctx)).rejects.toMatchObject({ code: 4004 });

    // 4. Resume 断线补发对 (p1, browser) 尾部幂等去重：只保留最新 child-codex 一条 + computer 一条
    const resumed = svcAny.resume.negotiate(baseCursor);
    expect(resumed.status).toBe('replayed');
    const replayedBrowser = resumed.events!.filter(
      (e) => e.method === 'session.toolActivity' && (e.params as { kind: string }).kind === 'browser',
    );
    expect(replayedBrowser).toHaveLength(1);
    expect(replayedBrowser[0]!.params).toMatchObject({ sessionId: 'p1', summary: '[Codex · EN Editor] 填写 Title' });

    // 5. 从 metas 删除 child-pi 并走真实 svc.dropSession('child-pi', { deleted: true })：
    //    computer 收口、child-codex 仍在运行，随后 child-codex 退出，全部活动清零且收口帧送达
    metas.splice(1, 1);
    computer.stateListener!({ actions: [] } as never, new Map());
    svc.dropSession('child-pi', { deleted: true });
    expect(svc.hub.toolActivitiesFor('p1')).toEqual([
      expect.objectContaining({ sessionId: 'p1', kind: 'browser', acting: true, summary: '[Codex · EN Editor] 填写 Title' }),
    ]);
    browser.stateListener!({ actions: [], sessions: [] } as never, new Map());
    const lastBrowserEv = sentFrames.filter((f) => f.rpc?.method === 'session.toolActivity').pop()?.rpc;
    expect(lastBrowserEv?.params).toMatchObject({ sessionId: 'p1', kind: 'browser', acting: false, running: 0 });
    expect(svc.hub.toolActivitiesFor('p1')).toEqual([]);
    svc.dispose();
  });

  it('轮2修复：状态变更同步 updateObservers、显式 browser 重连保持 awaitTarget、非 builtin 无页静默等待及 ReuseNoPageError 降级', async () => {
    // 1. auto 模式下 onServiceState 与 dropSession 切换 activeKind 时必须即时同步 desktop setRemoteObservers 计数
    const h = makeHarness({
      settings: makeSettings({ browserMode: 'managed', computerUse: true }),
      resolveHostSession: (sid) => (sid === 'p1' ? { hostSessionId: 'p1' } : sid === 'c1' ? { hostSessionId: 'p1', label: 'Pi · A' } : undefined),
    });
    h.browser.getState = () => ({ status: 'running', sessions: [], actions: [] }) as never;
    h.hub.subscribe('conn1', 'dev1', 'p1', 'auto');
    // 浏览器无页而电脑可用时 auto 默认落入 computer（browser=0, computer=1）
    expect(h.browser.setRemoteObservers).toHaveBeenLastCalledWith(0);
    expect(h.computer.setRemoteObservers).toHaveBeenLastCalledWith(1);

    // AI 启动 browser（c1）→ activeKind: 'computer' -> 'browser'，两路 observer 徽标即时互换
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c1', tabCount: 1, state: 'acting' }] } as never,
      new Map([['c1', 1]]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.setRemoteObservers).toHaveBeenLastCalledWith(1);
    expect(h.computer.setRemoteObservers).toHaveBeenLastCalledWith(0);

    // c1 被 dropSession（宿主 p1 流未销毁，activeKind: 'browser' -> 'computer'）→ 两路 observer 徽标即时归位
    h.browser.getState = () => ({ status: 'running', sessions: [], actions: [] }) as never;
    h.hub.dropSession('c1', { deleted: true });
    expect(h.browser.setRemoteObservers).toHaveBeenLastCalledWith(0);
    expect(h.computer.setRemoteObservers).toHaveBeenLastCalledWith(1);

    // 2. managed 模式（非 builtin）下仅有权威空快照时，直切 desired='browser' 静默等待（不进 5s 报错循环）
    h.browser.startScreencast.mockClear();
    expect(h.hub.subscribe('conn1', 'dev1', 'p1', 'browser').activeKind).toBeNull();
    expect(h.browser.startScreencast).not.toHaveBeenCalled();

    // 等 10s 无报错轮询；随后 c1 开页时立刻拉起，c1 退出后进入 browserAwaitTarget
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.browser.startScreencast).not.toHaveBeenCalled();
    h.browser.stateListener!(
      { actions: [], sessions: [{ sessionId: 'c1', tabCount: 1, state: 'acting' }] } as never,
      new Map([['c1', 1]]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);
    h.browser.stateListener!({ actions: [], sessions: [] } as never, new Map());
    await vi.advanceTimersByTimeAsync(0);

    // 3. builtin 模式下 c1 退出导致 browserAwaitTarget=true 后，手机断线重连幂等 re-subscribe('browser') 不洗白 browserAwaitTarget
    const hBuiltin = makeHarness({
      settings: makeSettings({ browserMode: 'builtin', computerUse: false }),
      resolveHostSession: (sid) => (sid === 'p1' ? { hostSessionId: 'p1' } : sid === 'c1' ? { hostSessionId: 'p1', label: 'Pi · A' } : undefined),
    });
    hBuiltin.browser.getState = () =>
      ({ status: 'running', sessions: [{ sessionId: 'c1', tabCount: 1, state: 'idle' }], actions: [] }) as never;
    hBuiltin.hub.subscribe('conn1', 'dev1', 'p1', 'browser');
    await vi.advanceTimersByTimeAsync(0);
    hBuiltin.browser.stateListener!({ actions: [], sessions: [] } as never, new Map());
    expect(hBuiltin.hub.subscribe('conn1-reconn', 'dev1', 'p1', 'browser').activeKind).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hBuiltin.browser.startScreencast).toHaveBeenCalledTimes(1);

    // 4. 异步竞争落入 ReuseNoPageError：降级归零为 awaiting（activeKind: null）而非留 paused 错误重连
    const hRace = makeHarness({ settings: makeSettings({ browserMode: 'managed', computerUse: false }) });
    const reuseErr = new Error('no active browser page');
    reuseErr.name = 'ReuseNoPageError';
    hRace.browser.startScreencast.mockRejectedValueOnce(reuseErr);
    hRace.hub.subscribe('conn1', 'dev1', 'p1', 'browser');
    await vi.advanceTimersByTimeAsync(0);
    const states = hRace.pushed.filter((m) => m.method === 'screencast.state').map((m) => m.params as Record<string, unknown>);
    expect(states[states.length - 1]).toMatchObject({ activeKind: null, paused: true, reason: 'unavailable' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hRace.browser.startScreencast).toHaveBeenCalledTimes(1);
  });
});
