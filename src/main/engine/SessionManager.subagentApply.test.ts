/**
 * 子代理配置「生效分流」测试（2026-09-16）。
 *
 * 背景：codex/omp 的子代理模型是 spawn 级配置（`-c agents.*` / `--config`
 * overlay），只在引擎进程启动时读入 —— 所以「改完生效」= 让当前进程结束。
 * 契约（用户拍板）：**空闲立即挂起**（下次发送懒唤醒、原生续接，改动即刻成真），
 * **在执行中绝不挂起**（挂起会杀掉正在跑的回合，用户完全无法把代价与因果关联），
 * 留到该引擎回到空闲再挂起。
 *
 * 本测试锁住那条安全红线：忙的会话永不被挂起；同时也锁住「空闲即挂起」，
 * 否则「下一条消息起生效」这句承诺会说谎（下次发送仍接上旧进程、跑旧模型）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, SessionMeta, SubagentApplyStatus } from '@shared/types';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-subapply-'));
  dirs.push(state.dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface FakeAdapter {
  dispose: () => Promise<void>;
}

function makeSM(): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaces: [] as unknown[],
    engineDefaults: {},
    vision: { enabled: false, targets: [] },
    subagentRoles: {},
    kimiSubagentModel: undefined,
  };
  const opencodeHost = {
    setSubagentConfigProvider: vi.fn(),
    stop: vi.fn(),
  };
  const kapHost = {
    setSecondaryModelProvider: vi.fn(),
    stop: vi.fn(),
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
  return sm;
}

interface Live {
  meta: SessionMeta;
  adapter: FakeAdapter | undefined;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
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

/** 注入一个「已启动」的会话：adapter 有 dispose 桩，离场后记录调用。 */
function injectAlive(sm: SessionManager, meta: SessionMeta, disposed: string[]): Live {
  const live: Live = {
    meta,
    adapter: { dispose: async () => { disposed.push(meta.id); } },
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

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('子代理配置生效分流', () => {
  it('空闲会话：立即挂起（改动即刻生效，下次发送读新配置）', async () => {
    const sm = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp-rpc', 'idle'), disposed);
    injectPending(sm, 'omp-rpc', ['a']);

    (sm as unknown as { flushSubagentApplyPending: (e: EngineId) => void }).flushSubagentApplyPending('omp-rpc');
    await flush();

    expect(disposed).toEqual(['a']);
    // 挂起后 adapter 已摘引用 → 后续不再计入待生效
    const live = (sm as unknown as { sessions: Map<string, Live> }).sessions.get('a');
    expect(live?.adapter).toBeUndefined();
  });

  it('执行中的会话：绝不挂起（红线），留待空闲', async () => {
    const sm = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp-rpc', 'running'), disposed);
    injectPending(sm, 'omp-rpc', ['a']);

    (sm as unknown as { flushSubagentApplyPending: (e: EngineId) => void }).flushSubagentApplyPending('omp-rpc');
    await flush();

    expect(disposed).toEqual([]); // 正在跑的回合不被打断
    const live = (sm as unknown as { sessions: Map<string, Live> }).sessions.get('a');
    expect(live?.adapter).toBeDefined();
  });

  it('后台子代理在跑的会话同视忙：不挂起（挂起会杀掉它们）', async () => {
    const sm = makeSM();
    const disposed: string[] = [];
    const live = injectAlive(sm, metaOf('a', 'codex', 'idle'), disposed);
    live.bgAlive = 1;
    injectPending(sm, 'codex', ['a']);

    (sm as unknown as { flushSubagentApplyPending: (e: EngineId) => void }).flushSubagentApplyPending('codex');
    await flush();

    expect(disposed).toEqual([]);
  });

  it('回合收尾（idle 事件）后补挂起：排队的那批自动落地', async () => {
    const sm = makeSM();
    const disposed: string[] = [];
    const live = injectAlive(sm, metaOf('a', 'omp-rpc', 'running'), disposed);
    injectPending(sm, 'omp-rpc', ['a']);

    const flushEngine = (sm as unknown as { flushEngineSubagentApply: (e: EngineId) => void }).flushEngineSubagentApply.bind(sm);
    flushEngine('omp-rpc');
    expect(disposed).toEqual([]); // 仍在跑

    live.meta.status = 'idle'; // 回合结束
    flushEngine('omp-rpc');
    await flush();
    expect(disposed).toEqual(['a']);
  });

  it('claude（hotApply）不入队：回合边界自会下发，不挂引擎', () => {
    const sm = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'claude', 'idle'), disposed);

    (sm as unknown as { markSubagentApplyPending: (e: EngineId, s?: string) => void })
      .markSubagentApplyPending('claude', 'a');

    const map = (sm as unknown as { subagentApplyPending: Map<EngineId, Set<string>> }).subagentApplyPending;
    expect(map.has('claude')).toBe(false);
    expect(disposed).toEqual([]); // 明确不为了配置去挂 claude 引擎
  });

  it('共享 server 引擎（opencode）：全引擎空闲才重启，且只重启一次', () => {
    const sm = makeSM();
    const opencodeStop = vi.mocked((sm as unknown as { opencodeHost: { stop: () => void } }).opencodeHost.stop);
    const live = injectAlive(sm, metaOf('a', 'opencode', 'running'), []);
    (sm as unknown as { markSubagentApplyPending: (e: EngineId, s?: string) => void })
      .markSubagentApplyPending('opencode', 'a');

    expect(opencodeStop).not.toHaveBeenCalled(); // 有会话在跑 → 排队

    live.meta.status = 'idle';
    (sm as unknown as { flushEngineSubagentApply: (e: EngineId) => void }).flushEngineSubagentApply('opencode');
    expect(opencodeStop).toHaveBeenCalledTimes(1);

    // 已生效：再次 flush 不重复重启
    (sm as unknown as { flushEngineSubagentApply: (e: EngineId) => void }).flushEngineSubagentApply('opencode');
    expect(opencodeStop).toHaveBeenCalledTimes(1);
  });

  it('生效进度推送：排队时报在跑数量，落地后报 0', () => {
    const sm = makeSM();
    const seen: SubagentApplyStatus[] = [];
    sm.onSubagentApplyStatus = (s) => seen.push(s);

    const live = injectAlive(sm, metaOf('a', 'opencode', 'running'), []);
    (sm as unknown as { markSubagentApplyPending: (e: EngineId, s?: string) => void })
      .markSubagentApplyPending('opencode', 'a');
    expect(seen.at(-1)).toEqual({ engine: 'opencode', pending: 1, degraded: false });

    live.meta.status = 'idle';
    (sm as unknown as { flushEngineSubagentApply: (e: EngineId) => void }).flushEngineSubagentApply('opencode');
    expect(seen.at(-1)).toEqual({ engine: 'opencode', pending: 0, degraded: false });
  });

  it('kimi 统一子代理模型（host 级）：requestSubagentApply 触发空闲换代重启', () => {
    const sm = makeSM();
    const kapStop = vi.mocked((sm as unknown as { kapHost: { stop: () => void } }).kapHost.stop);

    // 没有活跃 kimi 会话（还没起过/已挂起）→ 引擎视为全空闲：直接停 host，
    // 下次 ensure 用新 secondary model 起进程并 PATCH。
    sm.requestSubagentApply('kimi');
    expect(kapStop).toHaveBeenCalledTimes(1);

    // 有会话在跑 → 只排队，不打断在途回合
    const live = injectAlive(sm, metaOf('k', 'kimi', 'running'), []);
    sm.requestSubagentApply('kimi');
    expect(kapStop).toHaveBeenCalledTimes(1);

    live.meta.status = 'idle';
    (sm as unknown as { flushEngineSubagentApply: (e: EngineId) => void }).flushEngineSubagentApply('kimi');
    expect(kapStop).toHaveBeenCalledTimes(2);
  });

  it('refreshSubagentRoles(changed) 只挂起内容真变了的引擎', async () => {
    const sm = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('c', 'codex', 'idle'), disposed);
    injectAlive(sm, metaOf('o', 'omp-rpc', 'idle'), disposed);
    const sessions = (sm as unknown as { sessions: Map<string, Live> }).sessions;

    (sm as unknown as { refreshSubagentRoles: (e?: EngineId[]) => void }).refreshSubagentRoles(['codex']);
    await flush();

    expect(disposed).toEqual(['c']); // 只有 codex 被挂起
    expect(sessions.get('o')?.adapter).toBeDefined(); // omp 没变 → 一行不动
  });

  it('全量快照：每个有子代理能力的引擎都出条目（含 pending=0），与推送同源同值', () => {
    const sm = makeSM();
    const live = injectAlive(sm, metaOf('a', 'opencode', 'running'), []);
    (sm as unknown as { markSubagentApplyPending: (e: EngineId, s?: string) => void })
      .markSubagentApplyPending('opencode', 'a');

    const snap = sm.subagentApplyStatusSnapshot();
    // 快照是**整表**语义：手机端靠它清掉断线期间的旧状态，所以零值项也必须在场
    //（只回放非零项的 pushSubagentApplyStatus 满足不了这个用途）。
    // omp-rpc 也在册（per-role / session / process 重启面）—— 快照整表语义要求
    // 有能力的引擎都在场。
    expect(snap.map((s) => s.engine).sort()).toEqual(['claude', 'codex', 'kimi', 'omp-rpc', 'opencode']);
    expect(snap.find((s) => s.engine === 'opencode')).toEqual({ engine: 'opencode', pending: 1, degraded: false });
    // 与推送同源：同一时刻两处报的值必须一致，否则手机端与桌面会显示两种状态。
    const pushed: SubagentApplyStatus[] = [];
    sm.onSubagentApplyStatus = (s) => pushed.push(s);
    (sm as unknown as { notifySubagentApply: (e: EngineId) => void }).notifySubagentApply('opencode');
    expect(pushed.at(-1)).toEqual(snap.find((s) => s.engine === 'opencode'));

    live.meta.status = 'idle';
    (sm as unknown as { flushEngineSubagentApply: (e: EngineId) => void }).flushEngineSubagentApply('opencode');
    expect(sm.subagentApplyStatusSnapshot().find((s) => s.engine === 'opencode'))
      .toEqual({ engine: 'opencode', pending: 0, degraded: false });
  });

  /** kimi wire payload 契约（2026-10-04 实测缺陷回归）。
   *
   *  引擎 POST /config 是 deepMerge（只覆盖不删除），且校验要求 force 与 models 互斥：
   *   · 缺 force 键 → 关掉开关后引擎侧残留 force:true（显示≠实际）；
   *   · 非 force 时硬写 models 池 → 池子一旦存在就删不掉，force 从此永久不可达。
   *  故 payload 恒为 { default_model, force }，由 host 按 server 现状补池。 */
  it('kimi payload：force 恒显式下发，且绝不硬写 models 池', () => {
    const sm = makeSM();
    const settings = (sm as unknown as { settings: { get: () => { kimiSubagentModel?: { model: string; force: boolean } } } }).settings;
    const build = (cfg: { model: string; force: boolean }): Record<string, unknown> => {
      settings.get().kimiSubagentModel = cfg;
      return (sm as unknown as {
        kimiSecondaryModelConfig: (s: unknown) => { payload: Record<string, unknown> } | undefined;
      }).kimiSecondaryModelConfig(settings.get())!.payload;
    };

    expect(build({ model: 'm3', force: false })).toEqual({ default_model: 'm3', force: false });
    expect(build({ model: 'm3', force: true })).toEqual({ default_model: 'm3', force: true });
    // 任何形态都不得带 models：带上就等于把「强制覆盖」永久锁死（force 与池互斥）。
    for (const force of [true, false]) {
      expect(build({ model: 'm3', force })).not.toHaveProperty('models');
    }
    // inherit = 未启用 → 不下发任何配置（由 host 负责如实上报残留）。
    settings.get().kimiSubagentModel = { model: 'inherit', force: false };
    expect((sm as unknown as { kimiSecondaryModelConfig: (s: unknown) => unknown }).kimiSecondaryModelConfig(settings.get())).toBeUndefined();
  });

  it('kimi 残留如实上报：本应用未配统一模型但引擎侧仍有 → degraded + residual', () => {
    // 「跟随引擎默认」写不回继承（引擎 merge 语义删不掉 [secondary_model]）：
    // 此时绝不能显示「已生效」，必须带成因上报，两端据此给「手改 config.toml」的指引。
    const sm = makeSM();
    (sm as unknown as { kapHost: { hasResidualSecondary: boolean } }).kapHost.hasResidualSecondary = true;
    const status = sm.subagentApplyStatusSnapshot().find((s) => s.engine === 'kimi');
    expect(status).toEqual({ engine: 'kimi', pending: 0, degraded: true, degradedReason: 'residual' });
  });

  it('kimi 外部实例接管：degraded 成因是 external（处置动作与 residual 不同）', () => {
    const sm = makeSM();
    const settings = (sm as unknown as { settings: { get: () => { kimiSubagentModel?: { model: string; force: boolean } } } }).settings;
    settings.get().kimiSubagentModel = { model: 'm3', force: false };
    (sm as unknown as { kapHost: { adoptedExternal: boolean } }).kapHost.adoptedExternal = true;
    const status = sm.subagentApplyStatusSnapshot().find((s) => s.engine === 'kimi');
    expect(status).toEqual({ engine: 'kimi', pending: 0, degraded: true, degradedReason: 'external' });
  });

  it('kimi 无残留且非外部实例：degraded 恒为 false（不误报未应用）', () => {
    const sm = makeSM();
    expect(sm.subagentApplyStatusSnapshot().find((s) => s.engine === 'kimi'))
      .toEqual({ engine: 'kimi', pending: 0, degraded: false });
  });

  it('会话关闭：待生效集合摘除，pending 不残留虚高', async () => {
    const sm = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp-rpc', 'idle'), disposed);
    injectPending(sm, 'omp-rpc', ['a', 'ghost']);
    const map = (sm as unknown as { subagentApplyPending: Map<EngineId, Set<string>> }).subagentApplyPending;

    await (sm as unknown as { close: (id: string) => Promise<void> }).close('a');

    expect(map.get('omp-rpc')?.has('a')).toBe(false);
  });
});
