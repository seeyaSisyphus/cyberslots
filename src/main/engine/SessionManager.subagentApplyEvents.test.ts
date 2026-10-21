/**
 * 子代理配置「生效时点」事件接线测试（2026-09-16）。
 *
 * 与 SessionManager.subagentApply.test.ts 分工：那份测「分流判定」，本份测
 * **事件接线** —— 真走 onEngineEvent（session.status idle/closed、background
 * 归零）与公开入口（mark / requestSubagentApply / pushSubagentApplyStatus），
 * 不手调私有 flush。把 SessionManager 里那条接线（回合收尾 / 后台 drain 触发
 * flush）删掉，本文件必须变红，否则「排队的那批自动落地」只是口号。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineId, SessionMeta, SubagentApplyStatus } from '@shared/types';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-subapply-ev-'));
  dirs.push(state.dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface FakeAdapter {
  dispose: () => Promise<void>;
}
interface Live {
  meta: SessionMeta;
  adapter: FakeAdapter | undefined;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
  starting?: Promise<void>;
}
interface HostStub {
  setSubagentConfigProvider?: () => void;
  setSecondaryModelProvider?: () => void;
  stop: () => void;
  adoptedExternal?: boolean;
}

function makeSM(opts?: { kimiExternal?: boolean }): {
  sm: SessionManager;
  opencodeHost: HostStub & { stop: ReturnType<typeof vi.fn> };
  kapHost: HostStub & { stop: ReturnType<typeof vi.fn> };
  settings: { kimiSubagentModel?: { model: string; force: boolean } };
  /** 触发 host 的「归属变化」观察者（外部实例接管 / 自有进程接管）。 */
  fireOwnership: () => void;
} {
  const settings = {
    cnyRate: 7.2,
    workspaces: [] as unknown[],
    engineDefaults: {},
    vision: { enabled: false, targets: [] },
    subagentRoles: {},
    kimiSubagentModel: undefined as { model: string; force: boolean } | undefined,
  };
  const ownershipListeners: Array<() => void> = [];
  const opencodeHost = { setSubagentConfigProvider: vi.fn(), stop: vi.fn() };
  const kapHost = {
    setSecondaryModelProvider: vi.fn(),
    stop: vi.fn(),
    adoptedExternal: opts?.kimiExternal === true,
    onServerOwnershipChange: (fn: () => void) => {
      ownershipListeners.push(fn);
      return () => undefined;
    },
  };
  const sm = new SessionManager(
    { get: () => settings } as never,
    opencodeHost as never,
    {} as never,
    kapHost as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  sm.attachHostConfigProviders();
  return { sm, opencodeHost, kapHost, settings, fireOwnership: () => { for (const fn of ownershipListeners) fn(); } };
}


function metaOf(id: string, engine: EngineId, status: SessionMeta['status'], over?: Partial<SessionMeta>): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'work',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    status,
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    ...over,
  };
}

function injectAlive(
  sm: SessionManager,
  meta: SessionMeta,
  disposed: string[],
  disposeImpl?: () => Promise<void>,
): Live {
  const live: Live = {
    meta,
    adapter: { dispose: disposeImpl ?? (async () => { disposed.push(meta.id); }) },
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
  };
  (sm as unknown as { sessions: Map<string, Live> }).sessions.set(meta.id, live);
  return live;
}

function injectPending(sm: SessionManager, engine: EngineId, ids: string[]): void {
  const map = (sm as unknown as { subagentApplyPending: Map<EngineId, Set<string>> }).subagentApplyPending;
  map.set(engine, new Set(ids));
}
const pendingOf = (sm: SessionManager, engine: EngineId): Set<string> | undefined =>
  (sm as unknown as { subagentApplyPending: Map<EngineId, Set<string>> }).subagentApplyPending.get(engine);

const emit = (sm: SessionManager, id: string, event: EngineEvent): void =>
  (sm as unknown as { onEngineEvent: (s: string, e: EngineEvent) => void }).onEngineEvent(id, event);

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('子代理配置生效的事件接线', () => {
  it('session.status:idle 真实事件路径 → 排队的那批自动挂起并清空', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp-rpc', 'running'), disposed);
    injectPending(sm, 'omp-rpc', ['a']);

    emit(sm, 'a', { type: 'session.status', status: 'running' });
    await flush();
    expect(disposed).toEqual([]);

    emit(sm, 'a', { type: 'session.status', status: 'idle' });
    await flush();
    expect(disposed).toEqual(['a']);
    expect(pendingOf(sm, 'omp-rpc')).toBeUndefined();
  });

  it('session.status:closed（进程已退出）→ 队列摘干净，不误 dispose 死进程', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp-rpc', 'idle'), disposed);
    injectPending(sm, 'omp-rpc', ['a']);

    emit(sm, 'a', { type: 'session.status', status: 'closed', detail: 'engine-exited' });
    await flush();

    // 进程已经没了：不再 dispose（engine-exited 分支已摘 adapter），但待生效集
    // 必须摘干净 —— 否则设置页会永远挂着「N 个对话执行结束后自动生效」。
    expect(pendingOf(sm, 'omp-rpc')).toBeUndefined();
  });

  it('已 closed 的会话不挡共享 server 换代', () => {
    const { sm, kapHost } = makeSM();
    const live: Live = {
      meta: metaOf('k', 'kimi', 'closed'),
      adapter: { dispose: async () => undefined },
      adapterLastUsedAt: 0,
      bgAlive: 0,
      bgPending: 0,
    };
    (sm as unknown as { sessions: Map<string, Live> }).sessions.set('k', live);

    sm.requestSubagentApply('kimi');

    expect(kapHost.stop).toHaveBeenCalledTimes(1); // 已退出的进程不挡换代
  });

  it('background.status 归零（后台子代理跑完）→ 补挂起（不再拖到下一个回合）', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    const live = injectAlive(sm, metaOf('a', 'codex', 'idle'), disposed);
    live.bgAlive = 1;
    injectPending(sm, 'codex', ['a']);

    // 回合已 idle 但后台子代理还在跑：此刻不该被挂起
    emit(sm, 'a', { type: 'background.status', change: 'started', alive: 1, pending: 0 });
    await flush();
    expect(disposed).toEqual([]);

    emit(sm, 'a', { type: 'background.status', change: 'terminated', alive: 0, pending: 0 });
    await flush();
    expect(disposed).toEqual(['a']);
    expect(pendingOf(sm, 'codex')).toBeUndefined();
  });

  it('markSubagentApplyPending 入口：空闲会话立即挂起且不留残余', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp-rpc', 'idle'), disposed);

    (sm as unknown as { markSubagentApplyPending: (e: EngineId) => void }).markSubagentApplyPending('omp-rpc');
    await flush();

    expect(disposed).toEqual(['a']);
    expect(pendingOf(sm, 'omp-rpc')).toBeUndefined();
  });

  it('会话级覆盖只挂被改的会话：同引擎其它空闲会话进程保留', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp-rpc', 'idle'), disposed);
    injectAlive(sm, metaOf('b', 'omp-rpc', 'idle'), disposed);

    (sm as unknown as { markSubagentApplyPending: (e: EngineId, s?: string) => void })
      .markSubagentApplyPending('omp-rpc', 'a');
    await flush();

    expect(disposed).toEqual(['a']);
    const sessions = (sm as unknown as { sessions: Map<string, Live> }).sessions;
    expect(sessions.get('b')?.adapter).toBeDefined();
  });

  it('赛马 / sidechat 会话不入队：pending 不因它们永不归零', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('race', 'omp-rpc', 'idle', { raceId: 'r1' }), disposed);
    injectAlive(sm, metaOf('side', 'omp-rpc', 'idle', { sidechat: true }), disposed);
    injectAlive(sm, metaOf('normal', 'omp-rpc', 'idle'), disposed);

    (sm as unknown as { markSubagentApplyPending: (e: EngineId) => void }).markSubagentApplyPending('omp-rpc');
    await flush();

    expect(disposed).toEqual(['normal']); // 只有普通会话被挂起
    expect(pendingOf(sm, 'omp-rpc')).toBeUndefined(); // race/sidechat 不占着 pending
  });

  it('共享 server：启动窗口（starting、尚无 adapter）挡着换代，且 pending 如实报数', () => {
    const { sm, kapHost } = makeSM();
    const live: Live = {
      meta: metaOf('k', 'kimi', 'starting'),
      adapter: undefined,
      adapterLastUsedAt: 0,
      bgAlive: 0,
      bgPending: 0,
      starting: Promise.resolve(),
    };
    (sm as unknown as { sessions: Map<string, Live> }).sessions.set('k', live);
    const seen: SubagentApplyStatus[] = [];
    sm.onSubagentApplyStatus = (s) => seen.push(s);

    sm.requestSubagentApply('kimi');

    expect(kapHost.stop).not.toHaveBeenCalled(); // 正在握手，绝不停
    expect(seen.at(-1)).toMatchObject({ engine: 'kimi', pending: 1 });
  });

  it('kimi 外部实例接管：不谎报已生效（stop 不调用 + degraded 推送）', () => {
    const { sm, kapHost, settings } = makeSM({ kimiExternal: true });
    const seen: SubagentApplyStatus[] = [];
    sm.onSubagentApplyStatus = (s) => seen.push(s);
    // 必须真配了模型才算降级：inherit（没有要写的东西）不是「未应用」。
    settings.kimiSubagentModel = { model: 'probe-model', force: false };

    sm.requestSubagentApply('kimi');

    expect(kapHost.stop).not.toHaveBeenCalled();
    expect(seen.at(-1)).toEqual({ engine: 'kimi', pending: 0, degraded: true, degradedReason: 'external' });
  });

  it('挂起后 dispose 未落地：下一次 spawn 前的串行等待真的等它', async () => {
    const { sm } = makeSM();
    let release: (() => void) | undefined;
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp-rpc', 'idle'), disposed, () => new Promise<void>((r) => { release = r; }));
    injectPending(sm, 'omp-rpc', ['a']);

    (sm as unknown as { flushSubagentApplyPending: (e: EngineId) => void }).flushSubagentApplyPending('omp-rpc');
    await flush();

    let waited = false;
    const wait = (sm as unknown as { awaitAdapterDisposal: (id: string) => Promise<void> })
      .awaitAdapterDisposal('a')
      .then(() => { waited = true; });
    await Promise.resolve();
    expect(waited).toBe(false); // dispose 未落地 → 不放行

    release?.();
    await wait;
    expect(waited).toBe(true);
  });

  it('窗口重开后的状态回放：pushSubagentApplyStatus 推当前待生效', () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp-rpc', 'running'), disposed);
    injectPending(sm, 'omp-rpc', ['a']);
    const seen: SubagentApplyStatus[] = [];
    sm.onSubagentApplyStatus = (s) => seen.push(s);

    sm.pushSubagentApplyStatus();

    expect(seen).toEqual([{ engine: 'omp-rpc', pending: 1, degraded: false }]);
  });

  it('kimi 晚 adopt：外部实例在「改设置之后」才接管 → 立刻推 degraded', () => {
    const { sm, kapHost, settings, fireOwnership } = makeSM();
    const seen: SubagentApplyStatus[] = [];
    sm.onSubagentApplyStatus = (s) => seen.push(s);
    settings.kimiSubagentModel = { model: 'probe-model', force: false };

    // 改设置那一刻 host 还没 adopt（此刻还没有 kimi 会话）→ 判为已生效
    sm.requestSubagentApply('kimi');
    expect(seen.at(-1)).toEqual({ engine: 'kimi', pending: 0, degraded: false });

    // 之后首个 kimi 会话启动，adopt 了用户自跑的 web 实例：配置写不进去，
    // 必须立刻改口（原先只在 flush 那一刻判一次 → 这条时序静默丢提示）。
    kapHost.adoptedExternal = true;
    fireOwnership();
    // 成因也一并下发：两端据此给「停自启实例」而不是「手改 config.toml」的指引。
    expect(seen.at(-1)).toEqual({ engine: 'kimi', pending: 0, degraded: true, degradedReason: 'external' });
  });

  it('kimi 外部实例退出、自有 server 接管 → degraded 自愈归 false', () => {
    const { sm, kapHost, settings, fireOwnership } = makeSM({ kimiExternal: true });
    const seen: SubagentApplyStatus[] = [];
    sm.onSubagentApplyStatus = (s) => seen.push(s);
    settings.kimiSubagentModel = { model: 'probe-model', force: false };

    sm.requestSubagentApply('kimi');
    expect(seen.at(-1)).toEqual({ engine: 'kimi', pending: 0, degraded: true, degradedReason: 'external' });

    // 用户停掉自跑实例 → 自有 server 起来并按新配置 PATCH → 标记必须消失，
    // 否则设置页会一直挂着「写不进去」的假警告。
    kapHost.adoptedExternal = false;
    fireOwnership();
    expect(seen.at(-1)).toEqual({ engine: 'kimi', pending: 0, degraded: false });
  });
});

describe('子代理下发证据档（ack / assumed）—— 主进程 SSOT', () => {
  const evidenceOf = (sm: SessionManager, engine: EngineId): string | undefined =>
    sm.subagentApplyStatusSnapshot().find((s) => s.engine === engine)?.evidence;

  it('subagents.update(applied) 真实事件路径 → 快照带证据档；degraded → assumed；pending 帧不动档', () => {
    const { sm } = makeSM();
    injectAlive(sm, metaOf('a', 'claude', 'idle'), []);
    expect(evidenceOf(sm, 'claude')).toBeUndefined();
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k1' });
    expect(evidenceOf(sm, 'claude')).toBe('ack');
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k2', degraded: true });
    expect(evidenceOf(sm, 'claude')).toBe('assumed');
    emit(sm, 'a', { type: 'subagents.update', applied: false, key: 'k3' });
    expect(evidenceOf(sm, 'claude')).toBe('assumed');
  });
});
