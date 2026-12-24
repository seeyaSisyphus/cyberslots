import { beforeEach, describe, expect, it, vi } from 'vitest';

const readEngineConfigsMock = vi.hoisted(() => vi.fn());

vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs: readEngineConfigsMock,
}));

vi.mock('../config/codexProviders', () => ({
  codexProviderCatalogsWithActiveProfile: vi.fn(() => []),
  discoverCodexProviderCatalog: vi.fn(async () => undefined),
  resolveCodexProviderLaunchPlan: vi.fn(() => ({ hasCatalogModels: false, catalogModels: [] })),
}));

import type { EngineConfigsSnapshot, EngineId, SessionMeta } from '@shared/types';
import {
  invalidateEngineSettingsCatalog,
  isEngineAvailable,
  loadEngineConfigsSnap,
  loadSingleEngineConfigSnap,
} from '../engine/engineCatalogFacade';
import { sessionWarmUp, type RpcSessionControlHost } from './rpcSessionControlHandlers';
import { remoteHydrateEngineCatalog } from './rpcSessionRoutes';
import type { RpcCtx, RpcDeps } from './rpcShared';

function makeSnap(overrides?: Partial<EngineConfigsSnapshot>): EngineConfigsSnapshot {
  return {
    kimi: { home: '/k', exists: true, configPath: '/k/c', providers: [], probeState: 'fresh' },
    codex: {
      exists: true,
      configPath: '/c/c',
      home: '/c',
      authMode: 'apikey',
      authProbeState: 'fresh',
      catalogProbeState: 'fresh',
      probeState: 'fresh',
      providers: [],
    },
    opencode: { installed: true, probeState: 'fresh' },
    omp: { installed: true, probeState: 'fresh' },
    antigravity: { installed: true, probeState: 'fresh' },
    claude: { installed: true, authMethod: 'oauth', authProbeState: 'fresh', probeState: 'fresh' },
    dsh: { installed: true, home: '/d', probeState: 'fresh' },
    pi: { installed: true, probeState: 'fresh' },
    ...overrides,
  };
}

const fakeSettings = {
  get: () => ({
    engineOrder: ['antigravity', 'kimi', 'codex', 'omp', 'dsh', 'pi', 'opencode', 'claude'] as EngineId[],
  }),
} as unknown as import('../config/settings').SettingsStore;

describe('单引擎配置缓存与远端 session.warmUp 优化', () => {
  beforeEach(() => {
    readEngineConfigsMock.mockReset();
    invalidateEngineSettingsCatalog();
  });

  it('单引擎缓存不受其他引擎 unknown 探针连坐，且同源返回 revision（契约 863 / 872）', async () => {
    readEngineConfigsMock.mockImplementation(async (opts?: { engines?: EngineId[] }) => {
      if (opts?.engines?.[0] === 'claude') {
        return makeSnap({
          claude: { installed: false, authMethod: 'unknown', authProbeState: 'unknown', probeState: 'unknown' },
        });
      }
      return makeSnap();
    });

    // claude 探针 unknown 不入缓存，下次仍重探以保持自愈
    await loadSingleEngineConfigSnap('claude', false, fakeSettings);
    await loadSingleEngineConfigSnap('claude', false, fakeSettings);
    expect(readEngineConfigsMock).toHaveBeenCalledTimes(2);

    // codex 独立单引擎缓存命中，不受 claude unknown 影响，且返回稳定 revision
    const first = await loadSingleEngineConfigSnap('codex', false, fakeSettings);
    const second = await loadSingleEngineConfigSnap('codex', false, fakeSettings);
    expect(readEngineConfigsMock).toHaveBeenCalledTimes(3);
    expect(second.revision).toBe(first.revision);
    expect(readEngineConfigsMock).toHaveBeenLastCalledWith(expect.objectContaining({ engines: ['codex'] }));
  });

  it('isEngineAvailable 仅探测目标单个引擎', async () => {
    readEngineConfigsMock.mockResolvedValueOnce(makeSnap());
    expect(await isEngineAvailable('dsh', false, fakeSettings)).toBe(true);
    expect(readEngineConfigsMock).toHaveBeenCalledWith(expect.objectContaining({ engines: ['dsh'] }));
  });

  it('remoteHydrateEngineCatalog 对不需要 snap 的引擎（claude/dsh/opencode）跳过配置探测', async () => {
    const deps = {
      settings: fakeSettings,
      sessions: {
        metaOf: () => undefined,
        engineEffortsFor: vi.fn(async () => undefined),
      },
      service: {
        setThinkingFallback: vi.fn(),
        setModelLabels: vi.fn(),
        setModelFallback: vi.fn(),
      },
    } as unknown as RpcDeps;
    const meta: SessionMeta = {
      id: 's-claude',
      engine: 'claude',
      title: 't',
      cwd: '/tmp',
      chatMode: 'work',
      modelId: 'sonnet',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      locked: false,
    };

    const diag = await remoteHydrateEngineCatalog(deps, meta);
    expect(diag.snapMs).toBe(0);
    expect(readEngineConfigsMock).not.toHaveBeenCalled();
  });

  it('sessionWarmUp：非 antigravity 引擎并行执行 warmUp 与 hydrateEngineCatalog；未常驻 antigravity 串行防双起探针', async () => {
    const events: string[] = [];
    let releaseWarm!: () => void;
    const makeControlHost = (engine: EngineId, hasLiveAdapter: boolean): RpcSessionControlHost => {
      const meta: SessionMeta = {
        id: `s-${engine}`,
        engine,
        title: 't',
        cwd: '/tmp',
        chatMode: 'work',
        modelId: 'm1',
        permissionMode: 'default',
        planMode: false,
        status: hasLiveAdapter ? 'idle' : 'closed',
        createdAt: 1,
        updatedAt: 1,
        pinned: false,
        locked: false,
      };
      return {
        deps: {
          sessions: {
            list: () => [meta],
            metaOf: () => meta,
            isUndoing: () => false,
            hasLiveAdapter: () => hasLiveAdapter,
            warmUpDetailed: vi.fn(async () => {
              events.push('warm:start');
              await new Promise<void>((r) => {
                releaseWarm = r;
              });
              events.push('warm:end');
              return hasLiveAdapter ? 'already-resident' : 'started';
            }),
            warmUp: vi.fn(async () => undefined),
          },
        } as unknown as RpcDeps,
        apps: {} as RpcSessionControlHost['apps'],
        engineList: vi.fn(async () => []),
        hydrateEngineCatalog: vi.fn(async () => {
          events.push('hydrate:start');
          return { snapMs: 0, hydratorMs: 5 };
        }),
        pushRuntime: vi.fn(),
      };
    };

    // 1) 非 antigravity（kimi）：hydrate 应在 warm 结束前即并发启动
    const kimiCtx: RpcCtx = { deviceId: 'd1', connId: 'c1' };
    const kimiHost = makeControlHost('kimi', false);
    const pKimi = sessionWarmUp(kimiHost, { sessionId: 's-kimi' }, kimiCtx);
    await Promise.resolve();
    expect(events).toEqual(['warm:start', 'hydrate:start']);
    releaseWarm();
    await pKimi;
    expect(kimiCtx.diag).toMatchObject({ engine: 'kimi', warmOutcome: 'started', snapMs: 0, hydratorMs: 5 });

    // 2) 未常驻 antigravity：必须等 warm 完成再 hydrate，避免并行再起第二个 ACP 探针
    events.length = 0;
    const agyCtx: RpcCtx = { deviceId: 'd1', connId: 'c1' };
    const agyHost = makeControlHost('antigravity', false);
    const pAgy = sessionWarmUp(agyHost, { sessionId: 's-antigravity' }, agyCtx);
    await Promise.resolve();
    expect(events).toEqual(['warm:start']);
    releaseWarm();
    await pAgy;
    expect(events).toEqual(['warm:start', 'warm:end', 'hydrate:start']);
    expect(agyCtx.diag).toMatchObject({ engine: 'antigravity', warmOutcome: 'started' });

    // 3) 已常驻 antigravity：无需再起 ACP 探针，可与 hydrate 并行执行
    events.length = 0;
    const agyHotCtx: RpcCtx = { deviceId: 'd1', connId: 'c1' };
    const agyHotHost = makeControlHost('antigravity', true);
    const pAgyHot = sessionWarmUp(agyHotHost, { sessionId: 's-antigravity' }, agyHotCtx);
    await Promise.resolve();
    expect(events).toEqual(['warm:start', 'hydrate:start']);
    releaseWarm();
    await pAgyHot;
    expect(agyHotCtx.diag).toMatchObject({ engine: 'antigravity', warmOutcome: 'already-resident' });
  });

  it('loadSingleEngineConfigSnap(force=true) 清除旧 enginesCache，防止后续非 force 读取退回旧快照（契约 872）', async () => {
    const staleSnap = makeSnap({ codex: { ...makeSnap().codex, home: '/old-codex' } });
    const freshSnap = makeSnap({ codex: { ...makeSnap().codex, home: '/new-codex' } });
    readEngineConfigsMock.mockResolvedValueOnce(staleSnap);
    await loadEngineConfigsSnap(false, fakeSettings);

    readEngineConfigsMock.mockResolvedValueOnce(freshSnap);
    const forced = await loadSingleEngineConfigSnap('codex', true, fakeSettings);
    expect(forced.snap.codex.home).toBe('/new-codex');

    const afterForce = await loadSingleEngineConfigSnap('codex', false, fakeSettings);
    expect(afterForce.snap.codex.home).toBe('/new-codex');
    expect(afterForce.revision).toBe(forced.revision);
  });

  it('remoteHydrateEngineCatalog 对依赖 snap 的引擎（codex）仍按需读取单引擎配置快照', async () => {
    readEngineConfigsMock.mockResolvedValueOnce(makeSnap());
    const deps = {
      settings: fakeSettings,
      sessions: {
        metaOf: () => undefined,
        engineEffortsFor: vi.fn(async () => undefined),
      },
      service: {
        setThinkingFallback: vi.fn(),
        setModelLabels: vi.fn(),
        setModelFallback: vi.fn(),
      },
    } as unknown as RpcDeps;
    const meta: SessionMeta = {
      id: 's-codex',
      engine: 'codex',
      title: 't',
      cwd: '/tmp',
      chatMode: 'work',
      modelId: 'gpt-5',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      locked: false,
    };

    await remoteHydrateEngineCatalog(deps, meta);
    expect(readEngineConfigsMock).toHaveBeenCalledWith(expect.objectContaining({ engines: ['codex'] }));
  });

  it('显式单引擎强刷推进加载代际：更早发起的全量加载晚落地不得覆盖新结果；SWR 刷新不清空 enginesCache', async () => {
    let resolveFull!: (snap: EngineConfigsSnapshot) => void;
    const staleFull = makeSnap({ codex: { ...makeSnap().codex, home: '/stale-full' } });
    const forcedCodex = makeSnap({ codex: { ...makeSnap().codex, home: '/forced-codex' } });

    readEngineConfigsMock
      .mockImplementationOnce(
        () =>
          new Promise<EngineConfigsSnapshot>((r) => {
            resolveFull = r;
          }),
      )
      .mockResolvedValueOnce(forcedCodex);

    // 1) 先启动全量加载（未返回）
    const fullPromise = loadEngineConfigsSnap(false, fakeSettings);
    // 2) 在途期间触发 codex 显式强刷并先完成
    const forced = await loadSingleEngineConfigSnap('codex', true, fakeSettings);
    expect(forced.snap.codex.home).toBe('/forced-codex');
    // 3) 更早的全量加载随后落地，不得覆盖 codex 强刷结果或写回旧 enginesCache
    resolveFull(staleFull);
    await fullPromise;

    const after = await loadSingleEngineConfigSnap('codex', false, fakeSettings);
    expect(after.snap.codex.home).toBe('/forced-codex');
    expect(after.revision).toBe(forced.revision);

    // 4) SWR 内部后台刷新（invalidateFull=false）不得清空已有的 enginesCache，避免 listAvailable 同步阻塞
    vi.useFakeTimers();
    try {
      readEngineConfigsMock.mockReset();
      const seedSnap = makeSnap({ codex: { ...makeSnap().codex, home: '/seed' } });
      const swrSnap = makeSnap({ codex: { ...makeSnap().codex, home: '/swr-fresh' } });
      readEngineConfigsMock.mockResolvedValueOnce(seedSnap);
      await loadEngineConfigsSnap(true, fakeSettings);

      await vi.advanceTimersByTimeAsync(61_000);
      readEngineConfigsMock.mockResolvedValueOnce(swrSnap);
      // 过期单引擎读：返回旧快照并触发 invalidateFull=false 的后台强刷
      const staleRead = await loadSingleEngineConfigSnap('codex', false, fakeSettings);
      expect(staleRead.snap.codex.home).toBe('/seed');
      await Promise.resolve();
      // enginesCache 未被清成 null，loadEngineConfigsSnap(false) 仍可立即返回陈旧快照而不阻塞等待新全量探测
      readEngineConfigsMock.mockImplementationOnce(() => new Promise<EngineConfigsSnapshot>(() => {}));
      const fullInstant = await loadEngineConfigsSnap(false, fakeSettings);
      expect(fullInstant.codex.home).toBe('/seed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('显式强刷不误 join 在途 SWR 后台刷新，且被强刷作废的旧非 force 单引擎返回 invalidated=true', async () => {
    let resolveSwr!: (snap: EngineConfigsSnapshot) => void;
    let resolveOldNonForce!: (snap: EngineConfigsSnapshot) => void;
    const swrSnap = makeSnap({ codex: { ...makeSnap().codex, home: '/swr-bg' } });
    const oldNonForceSnap = makeSnap({ codex: { ...makeSnap().codex, home: '/old-non-force' } });
    const explicitForceSnap = makeSnap({ codex: { ...makeSnap().codex, home: '/explicit-force' } });

    readEngineConfigsMock
      .mockImplementationOnce(
        () =>
          new Promise<EngineConfigsSnapshot>((r) => {
            resolveSwr = r;
          }),
      )
      .mockResolvedValueOnce(explicitForceSnap);

    // 1) 在途 SWR（invalidateFull=false）
    const swrPromise = loadSingleEngineConfigSnap('codex', true, fakeSettings, false);
    // 2) 显式强刷（invalidateFull=true）不得误 join SWR，必须另起并推进代际
    const forced = await loadSingleEngineConfigSnap('codex', true, fakeSettings, true);
    expect(forced.snap.codex.home).toBe('/explicit-force');
    resolveSwr(swrSnap);
    expect((await swrPromise).invalidated).toBe(true);
    expect((await loadSingleEngineConfigSnap('codex', false, fakeSettings)).snap.codex.home).toBe('/explicit-force');

    // 3) 非 force 在途期间被显式强刷作废时，返回值显式带 invalidated=true
    readEngineConfigsMock
      .mockImplementationOnce(
        () =>
          new Promise<EngineConfigsSnapshot>((r) => {
            resolveOldNonForce = r;
          }),
      )
      .mockResolvedValueOnce(explicitForceSnap);
    invalidateEngineSettingsCatalog();
    const nonForcePromise = loadSingleEngineConfigSnap('codex', false, fakeSettings);
    await loadSingleEngineConfigSnap('codex', true, fakeSettings, true);
    resolveOldNonForce(oldNonForceSnap);
    expect((await nonForcePromise).invalidated).toBe(true);
  });

  it('在途全量加载不覆盖较新的 SWR 单引擎结果；kimi 强刷不连坐 codex；isEngineAvailable 对 invalidated 自动重试', async () => {
    let resolveFull!: (snap: EngineConfigsSnapshot) => void;
    let resolveCodex!: (snap: EngineConfigsSnapshot) => void;
    let resolveOldDsh!: (snap: EngineConfigsSnapshot) => void;
    const staleFull = makeSnap({ codex: { ...makeSnap().codex, home: '/stale-full' } });
    const newerSwrCodex = makeSnap({ codex: { ...makeSnap().codex, home: '/newer-swr' } });
    const freshKimi = makeSnap();

    // 1) 全量在途 + SWR 单引擎刷新先完成 -> 全量晚落地不得覆盖 newer-swr
    readEngineConfigsMock
      .mockImplementationOnce(
        () =>
          new Promise<EngineConfigsSnapshot>((r) => {
            resolveFull = r;
          }),
      )
      .mockResolvedValueOnce(newerSwrCodex);
    const fullPromise = loadEngineConfigsSnap(false, fakeSettings);
    const swr = await loadSingleEngineConfigSnap('codex', true, fakeSettings, false);
    expect(swr.snap.codex.home).toBe('/newer-swr');
    resolveFull(staleFull);
    expect((await fullPromise).codex.home).toBe('/newer-swr');
    expect((await loadSingleEngineConfigSnap('codex', false, fakeSettings)).snap.codex.home).toBe('/newer-swr');
    // 全量加载合并更新单引擎切片后仍回填 enginesCache，loadEngineConfigsSnap(false) 直接返回不阻塞
    expect((await loadEngineConfigsSnap(false, fakeSettings)).codex.home).toBe('/newer-swr');

    // 2) codex 单引擎读取在途时，显式强刷 kimi 不得把 codex 标为 invalidated
    invalidateEngineSettingsCatalog();
    readEngineConfigsMock
      .mockImplementationOnce(
        () =>
          new Promise<EngineConfigsSnapshot>((r) => {
            resolveCodex = r;
          }),
      )
      .mockResolvedValueOnce(freshKimi);
    const codexInFlight = loadSingleEngineConfigSnap('codex', false, fakeSettings);
    await loadSingleEngineConfigSnap('kimi', true, fakeSettings, true);
    resolveCodex(makeSnap({ codex: { ...makeSnap().codex, home: '/codex-ok' } }));
    const codexRes = await codexInFlight;
    expect(codexRes.invalidated).toBeUndefined();
    expect(codexRes.snap.codex.home).toBe('/codex-ok');

    // 3) isEngineAvailable 遇 invalidated 自动重试读取最新结果
    invalidateEngineSettingsCatalog();
    readEngineConfigsMock
      .mockImplementationOnce(
        () =>
          new Promise<EngineConfigsSnapshot>((r) => {
            resolveOldDsh = r;
          }),
      )
      .mockResolvedValueOnce(makeSnap({ dsh: { installed: true, home: '/d', probeState: 'fresh' } }));
    const availPromise = isEngineAvailable('dsh', false, fakeSettings);
    await loadSingleEngineConfigSnap('dsh', true, fakeSettings, true);
    resolveOldDsh(makeSnap({ dsh: { installed: false, home: '/d', probeState: 'fresh' } }));
    expect(await availPromise).toBe(true);

    // 4) 单引擎 SWR 先启动、全量后启动，单引擎在全量期间落地 -> 全量必须合并较新单引擎结果而不覆盖
    invalidateEngineSettingsCatalog();
    let resolvePreSingle!: (snap: EngineConfigsSnapshot) => void;
    let resolveLateFull!: (snap: EngineConfigsSnapshot) => void;
    readEngineConfigsMock
      .mockImplementationOnce(
        () =>
          new Promise<EngineConfigsSnapshot>((r) => {
            resolvePreSingle = r;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<EngineConfigsSnapshot>((r) => {
            resolveLateFull = r;
          }),
      );
    const preSingle = loadSingleEngineConfigSnap('codex', true, fakeSettings, false);
    const lateFull = loadEngineConfigsSnap(false, fakeSettings);
    resolvePreSingle(makeSnap({ codex: { ...makeSnap().codex, home: '/pre-single-fresh' } }));
    await preSingle;
    resolveLateFull(makeSnap({ codex: { ...makeSnap().codex, home: '/late-full-stale' } }));
    expect((await lateFull).codex.home).toBe('/pre-single-fresh');
    expect((await loadSingleEngineConfigSnap('codex', false, fakeSettings)).snap.codex.home).toBe('/pre-single-fresh');
  });
});
