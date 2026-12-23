/**
 * 模型展示名水合：`session.warmUp` 必须把**引擎目录的 displayName** 经
 * `service.setModelLabels` 落到 runtime 投影 —— 手机端不持有引擎目录（`omp
 * models --json` 是主进程侧 spawn），没有这份投影它只能显示原始 slug：用户在
 * `~/.omp/agent/models.yml` 里把 name 改成「Global DeepSeek Flash」，桌面选择器
 * 跟着变、手机端仍显示 `global:deepseek-v4.1-flash`（两端不一致，本用例要锁的回归）。
 *
 * 本用例锁三件事：
 *   · 目录条目按 slug → displayName 投影（与 slug 逐字相同的展示名不投影）；
 *   · 目录**确为空**时清表（回落原始 slug），而不是留着上一份陈旧名字；
 *   · 目录拉取**失败**时不动表（保留旧名字防瞬态抖动）。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
let piInstalled = false;
const mockWarmPiCatalog = vi.fn<
  (...args: unknown[]) => Promise<{ ok: boolean; models: number; cliIdentity?: string; error?: string }>
>(async () => ({ ok: false, models: 0, error: 'not configured' }));

let kimiConfigProviders: Array<{
  id: string;
  baseUrl?: string;
  models: Array<{ alias: string; model: string; baseUrl?: string }>;
}> = [];

vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs: async () => ({
    kimi: { providers: kimiConfigProviders },
    codex: { catalogModels: [] },
    opencode: {},
    // ⚠ 夹具必须带 omp 段：`availabilityFromSnap` / `probeEngineUsable` 逐引擎读快照
    'omp': {},
    claude: { installed: true },
    dsh: {},
    pi: { installed: piInstalled },
  }),
}));

/** 可控的 omp 目录（每次 warmUp 都会经 fetchOmpCatalogCached 读它）。 */
let ompCatalog: {
  models: Array<{
    slug: string;
    provider: string;
    providerName?: string;
    modelID: string;
    displayName?: string;
    baseUrl?: string;
  }>;
  error?: string;
} = { models: [] };
/** 可控的 KAP 目录（kimi 分支读 `sessions.kimiCatalog()`；`provider` 是分组权威面）。 */
let kimiCatalog: KimiCatalogModel[] = [];
vi.mock('../engine/ompShared/resolveOmp', () => ({
  fetchOmpCatalogCached: async () => ompCatalog,
}));
vi.mock('../providers/antigravity/accountPool', () => ({
  antigravityAccountPool: () => ({
    activeSlot: 2,
    account: () => ({ slot: 2, isolated: true, credentialIsolated: true, acpArgs: [], catalogKey: 'test-agy-account-2' }),
  }),
}));
vi.mock('../engine/antigravity/antigravityCatalogProbe', () => ({
  warmAntigravityCatalog: async () => ({ ok: true, models: 1 }),
  antigravityCatalogSnapshotFromProbe: () => ({ models: [{ slug: 'gemini-3.8-flash-low', displayName: 'Gemini 3.8 Flash', efforts: ['low', 'medium'], defaultEffort: 'low' }] }),
}));
vi.mock('../engine/pi/piCatalogProbe', () => ({
  warmPiCatalog: (...args: unknown[]) => mockWarmPiCatalog(...args),
  piCatalogSnapshotFromProbe: (res: { ok?: boolean; cliIdentity?: string; error?: string }) => ({
    models: [],
    ...(res.cliIdentity ? { cliIdentity: res.cliIdentity } : {}),
    ...(res.ok ? {} : { error: res.error }),
  }),
}));
vi.mock('./antigravityAccounts', async (importOriginal) => ({
  ...await importOriginal<typeof import('./antigravityAccounts')>(),


}));

import type { AppSettings, KimiCatalogModel, SessionMeta } from '@shared/types';
import { invalidateEngineSettingsCatalog } from '../engine/engineCatalogFacade';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

const OMP_META = {
  id: 's1',
  engine: 'omp',
  modelId: 'workbuddy/global:deepseek-v4.1-flash',
  permissionMode: 'default',
  planMode: false,
  archived: false,
  sidechat: false,
} as unknown as SessionMeta;

const KIMI_META = {
  id: 's2',
  engine: 'kimi',
  modelId: 'kimi/k3.1-pro',
  permissionMode: 'default',
  planMode: false,
  archived: false,
  sidechat: false,
} as unknown as SessionMeta;

function makeHandler(extra: SessionMeta[] = [], opts: {
  opencodeModels?: Array<{ slug: string; providerID: string; providerName: string; modelID: string; displayName?: string }>;
  kimiSnapshot?: () => Promise<{ models: KimiCatalogModel[]; revision: number }>;
  kimiCatalog?: () => Promise<KimiCatalogModel[]>;
  kimiRevision?: () => number;
} = {}): {
  rpc: RpcHandler;
  labelCalls: Array<{ engine: string; labels: Record<string, string> }>;
  fallbackCalls: Array<{ engine: string; models: string[] }>;
  providerCalls: Array<{ engine: string; providers: Record<string, string> }>;
  providerNameCalls: Array<{ engine: string; names: Record<string, string> }>;
  effortCalls: unknown[][];
  thinkingCalls: unknown[][];
} {
  const labelCalls: Array<{ engine: string; labels: Record<string, string> }> = [];
  const fallbackCalls: Array<{ engine: string; models: string[] }> = [];
  const providerCalls: Array<{ engine: string; providers: Record<string, string> }> = [];
  const providerNameCalls: Array<{ engine: string; names: Record<string, string> }> = [];
  const effortCalls: unknown[][] = [];
  const thinkingCalls: unknown[][] = [];
  const rpc = new RpcHandler({
    settings: {
      get: () => ({ language: 'zh', remote: { enabled: false } }) as unknown as AppSettings,
      set: (p: Partial<AppSettings>) => p as AppSettings,
    } as never,
    sessions: {
      list: () => [OMP_META, KIMI_META, ...extra],
      warmUp: async () => undefined,
      engineEffortsFor: async (...args: unknown[]) => {
        effortCalls.push(args);
        return { efforts: ['low', 'medium'], defaultEffort: 'low' };
      },
      kimiCatalog: opts.kimiCatalog ?? (async () => kimiCatalog),
      ...(opts.kimiSnapshot ? { kimiCatalogSnapshot: opts.kimiSnapshot } : {}),
      ...(opts.kimiRevision ? { kimiCatalogRevision: opts.kimiRevision } : {}),
      isUndoing: () => false,
    } as never,
    ...(opts.opencodeModels
      ? {
          opencodeHost: {
            getCatalog: async () => ({ models: opts.opencodeModels!, defaults: {} }),
          } as never,
        }
      : {}),
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: {
      push: vi.fn(),
      buildRuntimeView: () => ({ models: { current: OMP_META.modelId, available: [OMP_META.modelId] }, modes: { current: 'default', available: ['default'], planMode: false } }),
      pushRuntimeFor: vi.fn(),
      setThinkingFallback: (...args: unknown[]) => { thinkingCalls.push(args); },
      setModelLabels: (engine: string, labels: Record<string, string>) => {
        labelCalls.push({ engine, labels });
      },
      setModelFallback: (engine: string, models: string[]) => {
        fallbackCalls.push({ engine, models });
      },
      setModelProviders: (engine: string, providers: Record<string, string>) => {
        providerCalls.push({ engine, providers });
      },
      setModelProviderNames: (engine: string, names: Record<string, string>) => {
        providerNameCalls.push({ engine, names });
      },
    } as never,
    webPush: {} as never,
    onSettingsChanged: vi.fn(),
  } as never);
  return { rpc, labelCalls, fallbackCalls, providerCalls, providerNameCalls, effortCalls, thinkingCalls };
}

describe('session.warmUp — 目录模型展示名水合', () => {
  it('omp 目录的 displayName 按 slug 投影（与 slug 逐字相同的不投影）', async () => {
    ompCatalog = {
      models: [
        { slug: 'workbuddy/global:deepseek-v4.1-flash', provider: 'workbuddy', modelID: 'global:deepseek-v4.1-flash', displayName: 'Global DeepSeek Flash' },
        // 展示名与 slug 逐字相同 → 手机端回落本就是它，多传一份纯冗余。
        { slug: 'trae/kimi-k3', provider: 'trae', modelID: 'kimi-k3', displayName: 'trae/kimi-k3' },
        { slug: 'trae/glm-5.3', provider: 'trae', modelID: 'glm-5.3', displayName: 'GLM 5.3' },
      ],
    };
    const h = makeHandler();
    await h.rpc.handle('session.warmUp', { sessionId: 's1' }, ctx);
    expect(h.labelCalls).toEqual([
      {
        engine: 'omp',
        labels: {
          'workbuddy/global:deepseek-v4.1-flash': 'Global DeepSeek Flash',
          'trae/glm-5.3': 'GLM 5.3',
        },
      },
    ]);
    // 模型列表兜底投影（契约 380）：fork 后 warmUp 前手机端也要能选到目标引擎全目录。
    expect(h.fallbackCalls).toEqual([
      {
        engine: 'omp',
        models: ['workbuddy/global:deepseek-v4.1-flash', 'trae/kimi-k3', 'trae/glm-5.3'],
      },
    ]);
  });

  it('目录确为空 → 清表（回落原始 slug，不沿用陈旧名字）', async () => {
    ompCatalog = { models: [] };
    const h = makeHandler();
    await h.rpc.handle('session.warmUp', { sessionId: 's1' }, ctx);
    // 空对象 = 显式清表信号（服务端据此 delete 该引擎的旧表）。
    expect(h.labelCalls).toEqual([{ engine: 'omp', labels: {} }]);
  });

  it('目录拉取失败 → 不动表（保留旧名字防瞬态抖动）', async () => {
    ompCatalog = { models: [], error: 'not logged in' };
    const h = makeHandler();
    await h.rpc.handle('session.warmUp', { sessionId: 's1' }, ctx);
    expect(h.labelCalls).toEqual([]);
  });
});

describe('session.warmUp — kimi 目录 revision 提交守卫', () => {
  it('首次拉取推进 revision 后仍提交本次新目录', async () => {
    let revision = 0;
    const h = makeHandler([], {
      kimiSnapshot: async () => {
        revision = 1;
        return { models: [{ model: 'kimi/k3', displayName: 'K3' }], revision: 1 };
      },
      kimiRevision: () => revision,
    });
    await h.rpc.handle('session.warmUp', { sessionId: 's2' }, ctx);
    expect(h.labelCalls).toContainEqual({ engine: 'kimi', labels: { 'kimi/k3': 'K3' } });
  });

  it('目录返回后 revision 再变化则拒绝旧标签', async () => {
    let revision = 1;
    const h = makeHandler([], {
      kimiSnapshot: async () => {
        queueMicrotask(() => { revision = 2; });
        return { models: [{ model: 'kimi/k3', displayName: 'Stale K3' }], revision: 1 };
      },
      kimiRevision: () => revision,
    });
    await h.rpc.handle('session.warmUp', { sessionId: 's2' }, ctx);
    expect(h.labelCalls.filter((call) => call.engine === 'kimi')).toEqual([]);
  });
  it('无 snapshot 接口时 fallback 期间 revision 变化同样拒绝旧标签', async () => {
    let revision = 0;
    const h = makeHandler([], {
      kimiCatalog: async () => {
        queueMicrotask(() => { revision = 1; });
        return [{ model: 'kimi/k3', displayName: 'Stale K3' }];
      },
      kimiRevision: () => revision,
    });
    await h.rpc.handle('session.warmUp', { sessionId: 's2' }, ctx);
    expect(h.labelCalls.filter((call) => call.engine === 'kimi')).toEqual([]);
  });
});

describe('session.warmUp — kimi 目录 provider 投影（手机端分组权威面）', () => {
  it('★ KAP 目录的 provider 按 model 投影：无 `/` 的用户别名也能归到真实 provider', async () => {
    // 实测（2026-10-26）：config.toml 的 `[models."GLM 5.3"]` / `[models."Kimi K3"]`
    // 都是 `provider = "wb"`，但 id 没有 `/` —— 手机端按 id 前缀分组会把它们拆成
    // 一个无组头的中间块。provider 只在 wire 上（`provider`），必须由主进程投影。
    kimiCatalog = [
      { model: 'wb/deepseek-flash', provider: 'wb' },
      { model: 'GLM 5.3', provider: 'wb' },
      { model: 'Kimi K3', provider: 'wb' },
      { model: 'kimi/k3.1-pro', provider: 'kimi', displayName: 'K3.1 Pro' },
    ];
    const h = makeHandler();
    await h.rpc.handle('session.warmUp', { sessionId: 's2' }, ctx);
    expect(h.providerCalls).toEqual([
      {
        engine: 'kimi',
        providers: {
          'wb/deepseek-flash': 'wb',
          'GLM 5.3': 'wb',
          'Kimi K3': 'wb',
          'kimi/k3.1-pro': 'kimi',
        },
      },
    ]);
  });

  it('旧 CLI 未下发 provider → 不调（保留旧表，客户端回落 slug 前缀）', async () => {
    kimiCatalog = [{ model: 'kimi/k3.1-pro' }];
    const h = makeHandler();
    await h.rpc.handle('session.warmUp', { sessionId: 's2' }, ctx);
    expect(h.providerCalls).toEqual([]);
  });
});


describe('session.warmUp — Antigravity 目录身份与档位水合', () => {
  it('按会话槽位探测目录，effort/catalogKey 同源，不落最近账号', async () => {
    const meta = {
      id: 'agy-1', engine: 'antigravity', modelId: 'gemini-3.8-flash-low', antigravityAccountSlot: 2,
      permissionMode: 'default', planMode: false, archived: false, sidechat: false,
    } as unknown as SessionMeta;
    const h = makeHandler([meta]);
    await h.rpc.handle('session.warmUp', { sessionId: meta.id }, ctx);
    expect(h.effortCalls).toEqual([['antigravity', meta.modelId, 'test-agy-account-2']]);
    // 槽位作用域是 thinking 水合的第 5 参（c9f0254c4 池级模型总集 / 单槽隔离）：
    // 目录逐模型水合一次 + 会话当前模型兜底水合一次（同模型 → 幂等重复），
    // 两次都必须带**本会话槽位**（= meta.antigravityAccountSlot），不得落最近账号。
    expect(h.thinkingCalls).toEqual([
      ['antigravity', meta.modelId, ['low', 'medium'], 'low', 2],
      ['antigravity', meta.modelId, ['low', 'medium'], 'low', 2],
    ]);
    expect(h.labelCalls).toEqual([{ engine: 'antigravity', labels: { 'gemini-3.8-flash-low': 'Gemini 3.8 Flash' } }]);
    expect(h.fallbackCalls).toEqual([{ engine: 'antigravity', models: ['gemini-3.8-flash-low'] }]);
  });
});

describe('session.warmUp — Pi 冷启动探针水合', () => {
  it('已装 Pi 但尚无活会话目录时，warmUp 先跑探针再投展示名与模型兜底列表', async () => {
    // enginesCache 是 engineCatalogFacade 模块级状态：重置模块避免沿用前序用例 piInstalled=false 的快照。
    vi.resetModules();
    const [{ RpcHandler: FreshRpcHandler }, piCatalogMod] = await Promise.all([
      import('./rpcHandler'),
      import('../engine/pi/piCatalog'),
    ]);
    piInstalled = true;
    mockWarmPiCatalog.mockImplementationOnce(async () => {
      piCatalogMod.rememberPiCatalog(
        [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4', provider: 'anthropic', reasoning: true, thinkingLevelMap: { max: 'max' } }],
        '/opt/pi',
      );
      return { ok: true, models: 1, cliIdentity: '/opt/pi' };
    });
    const meta = {
      id: 'pi-warm-1',
      engine: 'pi',
      modelId: 'anthropic/claude-sonnet-4',
      permissionMode: 'default',
      planMode: false,
      archived: false,
      sidechat: false,
    } as unknown as SessionMeta;
    const labelCalls: Array<{ engine: string; labels: Record<string, string> }> = [];
    const fallbackCalls: Array<{ engine: string; models: string[] }> = [];
    const rpc = new FreshRpcHandler({
      settings: {
        get: () => ({ language: 'zh', remote: { enabled: false } }) as unknown as AppSettings,
        set: (p: Partial<AppSettings>) => p as AppSettings,
      } as never,
      sessions: {
        list: () => [meta],
        warmUp: async () => undefined,
        engineEffortsFor: async () => ({ efforts: ['max'], defaultEffort: 'max' }),
        kimiCatalog: async () => [],
        isUndoing: () => false,
      } as never,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: {
        push: vi.fn(),
        buildRuntimeView: () => ({ models: { current: meta.modelId, available: [meta.modelId] }, modes: { current: 'default', available: ['default'], planMode: false } }),
        pushRuntimeFor: vi.fn(),
        setThinkingFallback: vi.fn(),
        setModelLabels: (engine: string, labels: Record<string, string>) => { labelCalls.push({ engine, labels }); },
        setModelFallback: (engine: string, models: string[]) => { fallbackCalls.push({ engine, models }); },
        setModelProviders: vi.fn(),
      } as never,
      webPush: {} as never,
      onSettingsChanged: vi.fn(),
    } as never);
    try {
      await rpc.handle('session.warmUp', { sessionId: meta.id }, ctx);
      expect(mockWarmPiCatalog).toHaveBeenCalledTimes(1);
      expect(labelCalls).toEqual([{ engine: 'pi', labels: { 'anthropic/claude-sonnet-4': 'Claude Sonnet 4' } }]);
      expect(fallbackCalls).toEqual([{ engine: 'pi', models: ['anthropic/claude-sonnet-4'] }]);
    } finally {
      piInstalled = false;
      piCatalogMod.clearPiCatalog();
    }
  });
});

describe('session.warmUp / session.getRuntime — 多 provider 引擎 providers 与 providerNames 水合', () => {
  it('★ omp 与 opencode 水合同时落 providers 与 providerNames（同 provider 取首条友好名）', async () => {
    ompCatalog = {
      models: [
        { slug: 'wb/glm-5.3', provider: 'wb', providerName: 'WorkBuddy', modelID: 'glm-5.3', displayName: 'GLM 5.3' },
        { slug: 'wb/alt', provider: 'wb', providerName: 'WB Alt', modelID: 'alt', displayName: 'Alt' },
      ],
    };
    const ocMeta = {
      id: 'oc-1',
      engine: 'opencode',
      modelId: 'wb/b',
      permissionMode: 'default',
      planMode: false,
      archived: false,
      sidechat: false,
    } as unknown as SessionMeta;
    const h = makeHandler([ocMeta], {
      opencodeModels: [
        { slug: 'wb/a', providerID: 'wb', providerName: 'WB Studio', modelID: 'a', displayName: 'GPT-5' },
        { slug: 'wb/b', providerID: 'wb', providerName: 'WB Alt', modelID: 'b', displayName: 'Claude' },
      ],
    });
    await h.rpc.handle('session.warmUp', { sessionId: 's1' }, ctx);
    expect(h.providerCalls).toContainEqual({
      engine: 'omp',
      providers: { 'wb/glm-5.3': 'wb', 'wb/alt': 'wb' },
    });
    expect(h.providerNameCalls).toContainEqual({
      engine: 'omp',
      names: { wb: 'WorkBuddy' },
    });

    // session.getRuntime 在缺少 providers 时必须自动补水合（无需先打开设置页）
    await h.rpc.handle('session.getRuntime', { sessionId: 'oc-1' }, ctx);
    expect(h.providerCalls).toContainEqual({
      engine: 'opencode',
      providers: { 'wb/a': 'wb', 'wb/b': 'wb' },
    });
    expect(h.providerNameCalls).toContainEqual({
      engine: 'opencode',
      names: { wb: 'WB Studio' },
    });
  });

  it('★ session.getRuntime 三态 multiProvider：kimi 缺映射（undefined）即使非 hydratesRemoteCatalog 也会水合，60s 退避防连打；权威 false 不重复水合', async () => {
    vi.useFakeTimers();
    try {
      let kimiCalls = 0;
      let multiState: boolean | undefined = undefined;
      const rpc = new RpcHandler({
        settings: {
          get: () => ({ language: 'zh', remote: { enabled: false } }) as unknown as AppSettings,
          set: (p: Partial<AppSettings>) => p as AppSettings,
        } as never,
        sessions: {
          list: () => [KIMI_META],
          warmUp: async () => undefined,
          engineEffortsFor: async () => ({ efforts: [], defaultEffort: '' }),
          kimiCatalog: async () => {
            kimiCalls += 1;
            return [{ model: 'GLM 5.3', displayName: 'GLM 5.3', provider: 'wb' }];
          },
          isUndoing: () => false,
        } as never,
        notifications: {} as never,
        cron: {} as never,
        registry: {} as never,
        tracker: {} as never,
        service: {
          push: vi.fn(),
          buildRuntimeView: () => ({
            models: {
              current: KIMI_META.modelId,
              available: ['GLM 5.3', 'Kimi K3'],
              ...(multiState !== undefined ? { multiProvider: multiState } : {}),
            },
            thinking: { current: 'off', available: [] },
            modes: { current: 'default', available: ['default'], planMode: false },
          }),
          pushRuntimeFor: vi.fn(),
          setThinkingFallback: vi.fn(),
          setModelLabels: vi.fn(),
          setModelFallback: vi.fn(),
          setModelProviders: vi.fn(),
          setModelProviderNames: vi.fn(),
        } as never,
        webPush: {} as never,
        onSettingsChanged: vi.fn(),
      } as never);

      // 1) multiProvider=undefined → 触发 Kimi 水合
      await rpc.handle('session.getRuntime', { sessionId: KIMI_META.id }, ctx);
      expect(kimiCalls).toBe(1);

      // 2) 60s 退避窗内重复调用 → 不重打
      await rpc.handle('session.getRuntime', { sessionId: KIMI_META.id }, ctx);
      expect(kimiCalls).toBe(1);

      // 3) 越过 60s 且仍为 undefined → 允许重试
      await vi.advanceTimersByTimeAsync(61_000);
      await rpc.handle('session.getRuntime', { sessionId: KIMI_META.id }, ctx);
      expect(kimiCalls).toBe(2);

      // 4) 权威 multiProvider=false → 即使越过退避窗也不再水合
      multiState = false;
      await vi.advanceTimersByTimeAsync(61_000);
      await rpc.handle('session.getRuntime', { sessionId: KIMI_META.id }, ctx);
      expect(kimiCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ kimiCatalog() 瞬时为空但配置非空：不清空 labels、不覆盖既有 fallback、以 fillOnly=true 补齐 providers；now=0 不误跳首调且切 modelId 绕过退避', async () => {
    vi.useFakeTimers();
    kimiConfigProviders = [{ id: 'wb', models: [{ alias: 'GLM 5.3', model: 'glm-5.3' }] }];
    invalidateEngineSettingsCatalog();
    try {
      vi.setSystemTime(0);
      const setModelLabels = vi.fn();
      const setModelFallback = vi.fn();
      const setModelProviders = vi.fn();
      const kimiMeta = { ...KIMI_META, id: 'kimi-empty-1', modelId: 'GLM 5.3' } as unknown as SessionMeta;
      const rpc = new RpcHandler({
        settings: {
          get: () => ({ language: 'zh', remote: { enabled: false } }) as unknown as AppSettings,
          set: (p: Partial<AppSettings>) => p as AppSettings,
        } as never,
        sessions: {
          list: () => [kimiMeta],
          warmUp: async () => undefined,
          engineEffortsFor: async () => ({ efforts: [], defaultEffort: '' }),
          kimiCatalog: async () => [],
          isUndoing: () => false,
        } as never,
        notifications: {} as never,
        cron: {} as never,
        registry: {} as never,
        tracker: {} as never,
        service: {
          push: vi.fn(),
          hasCatalogFallback: () => true,
          buildRuntimeView: () => ({
            models: { current: kimiMeta.modelId, available: ['GLM 5.3', 'Kimi K3'] },
            thinking: { current: 'off', available: [] },
            modes: { current: 'default', available: ['default'], planMode: false },
          }),
          pushRuntimeFor: vi.fn(),
          setThinkingFallback: vi.fn(),
          setModelLabels,
          setModelFallback,
          setModelProviders,
          setModelProviderNames: vi.fn(),
        } as never,
        webPush: {} as never,
        onSettingsChanged: vi.fn(),
      } as never);

      // now=0 首调必须触发水合
      await rpc.handle('session.getRuntime', { sessionId: kimiMeta.id }, ctx);
      expect(setModelLabels).not.toHaveBeenCalled();
      expect(setModelFallback).not.toHaveBeenCalled();
      expect(setModelProviders).toHaveBeenCalledWith('kimi', { 'GLM 5.3': 'wb', 'glm-5.3': 'wb' }, true);

      // 切换 modelId 绕过同会话 60s 退避
      kimiMeta.modelId = 'Kimi K3';
      await rpc.handle('session.getRuntime', { sessionId: kimiMeta.id }, ctx);
      expect(setModelProviders).toHaveBeenCalledTimes(2);
    } finally {
      kimiConfigProviders = [];
      vi.useRealTimers();
    }
  });

  it('★ Kimi 水合在切引擎守卫后才落桶，且并发慢水合受代次守卫拦截不倒灌旧 baseUrl', async () => {
    kimiConfigProviders = [
      {
        id: 'wb',
        baseUrl: 'https://old-relay.example.com/v1/secret',
        models: [{ alias: 'GLM 5.3', model: 'glm-5.3', baseUrl: 'https://old-override.example.com/v1' }],
      },
    ];
    invalidateEngineSettingsCatalog();
    const setModelProviderBaseUrls = vi.fn();
    const setModelBaseUrls = vi.fn();
    const markModelBaseUrlsHydrated = vi.fn();

    let resolveFirst!: (v: KimiCatalogModel[]) => void;
    let resolveSecond!: (v: KimiCatalogModel[]) => void;
    let firstEntered!: () => void;
    let secondEntered!: () => void;
    let firstEnteredPromise = new Promise<void>((r) => { firstEntered = r; });
    let secondEnteredPromise = new Promise<void>((r) => { secondEntered = r; });
    let callIdx = 0;
    let liveEngine: SessionMeta['engine'] = 'kimi';
    const meta1 = { ...KIMI_META, id: 'kimi-race-1', modelId: 'GLM 5.3' } as unknown as SessionMeta;
    const meta2 = { ...KIMI_META, id: 'kimi-race-2', modelId: 'GLM 5.3' } as unknown as SessionMeta;
    const svc = {
      push: vi.fn(),
      buildRuntimeView: () => ({
        models: { current: meta1.modelId, available: ['GLM 5.3'] },
        thinking: { current: 'off', available: [] },
        modes: { current: 'default', available: ['default'], planMode: false },
      }),
      pushRuntimeFor: vi.fn(),
      setThinkingFallback: vi.fn(),
      setModelLabels: vi.fn(),
      setModelFallback: vi.fn(),
      setModelProviders: vi.fn(),
      setModelProviderNames: vi.fn(),
      setModelProviderBaseUrls,
      setModelBaseUrls,
      markModelBaseUrlsHydrated,
    };

    const rpc = new RpcHandler({
      settings: {
        get: () => ({ language: 'zh', remote: { enabled: false } }) as unknown as AppSettings,
        set: (p: Partial<AppSettings>) => p as AppSettings,
      } as never,
      sessions: {
        list: () => [meta1, meta2],
        metaOf: (id: string) => ({ ...(id === meta2.id ? meta2 : meta1), engine: liveEngine }),
        warmUp: async () => undefined,
        engineEffortsFor: async () => ({ efforts: [], defaultEffort: '' }),
        kimiCatalog: () => {
          callIdx += 1;
          if (callIdx === 1) {
            firstEntered();
            return new Promise<KimiCatalogModel[]>((r) => { resolveFirst = r; });
          }
          secondEntered();
          return new Promise<KimiCatalogModel[]>((r) => { resolveSecond = r; });
        },
        isUndoing: () => false,
      } as never,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: svc as never,
      webPush: {} as never,
      onSettingsChanged: vi.fn(),
    } as never);

    try {
      // 1) 同引擎并发两次水合：p1 持旧快照挂起，配置变更后 p2 持新快照先落，迟到的 p1 不得倒灌旧 URL
      const p1 = rpc.handle('session.warmUp', { sessionId: meta1.id }, ctx);
      await firstEnteredPromise;

      kimiConfigProviders = [
        {
          id: 'wb',
          baseUrl: 'https://new-relay.example.com/v1/secret',
          models: [{ alias: 'GLM 5.3', model: 'glm-5.3', baseUrl: 'https://model-override.example.com/v1' }],
        },
      ];
      invalidateEngineSettingsCatalog();

      const p2 = rpc.handle('session.warmUp', { sessionId: meta2.id }, ctx);
      await secondEnteredPromise;
      expect(callIdx).toBe(2);

      resolveSecond([{ model: 'GLM 5.3', displayName: 'GLM 5.3', provider: 'wb' }]);
      await p2;
      expect(setModelProviderBaseUrls).toHaveBeenCalledTimes(1);
      expect(setModelProviderBaseUrls).toHaveBeenCalledWith('kimi', { wb: 'https://new-relay.example.com' });
      expect(setModelBaseUrls).toHaveBeenCalledWith('kimi', {
        'GLM 5.3': 'https://model-override.example.com',
        'glm-5.3': 'https://model-override.example.com',
      });

      resolveFirst([{ model: 'GLM 5.3', displayName: 'GLM Old', provider: 'wb' }]);
      await p1;
      expect(setModelProviderBaseUrls).toHaveBeenCalledTimes(1);

      // 2) 在途切引擎 → 守卫拦下，不写 kimi baseUrl 桶
      setModelProviderBaseUrls.mockClear();
      callIdx = 0;
      firstEnteredPromise = new Promise<void>((r) => { firstEntered = r; });
      const pSwitch = rpc.handle('session.warmUp', { sessionId: meta1.id }, ctx);
      await firstEnteredPromise;
      liveEngine = 'codex';
      resolveFirst([{ model: 'GLM 5.3', displayName: 'GLM 5.3', provider: 'wb' }]);
      await pSwitch;
      expect(setModelProviderBaseUrls).not.toHaveBeenCalled();
    } finally {
      kimiConfigProviders = [];
    }
  });

  it('★ OMP 混合模型端点落 modelBaseUrls、失败清空旧端点桶，配置作废后 session.getRuntime 自动刷新', async () => {
    ompCatalog = {
      models: [
        { slug: 'mix/m1', provider: 'mix', modelID: 'm1', displayName: 'M1', baseUrl: 'https://a.example.com/v1' },
        { slug: 'mix/m2', provider: 'mix', modelID: 'm2', displayName: 'M2', baseUrl: 'https://b.example.com/v1' },
        { slug: 'uni/m3', provider: 'uni', modelID: 'm3', displayName: 'M3', baseUrl: 'https://uni.example.com/v1' },
      ],
    };
    const setModelProviderBaseUrls = vi.fn();
    const setModelBaseUrls = vi.fn();
    let hydratedRev: number | undefined;
    const svc = {
      push: vi.fn(),
      buildRuntimeView: () => ({
        models: { current: OMP_META.modelId, available: ['mix/m1', 'mix/m2', 'uni/m3'], labels: { 'mix/m1': 'M1' }, multiProvider: true },
        thinking: { current: 'high', available: ['low', 'high'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      }),
      pushRuntimeFor: vi.fn(),
      setThinkingFallback: vi.fn(),
      setModelLabels: vi.fn(),
      setModelFallback: vi.fn(),
      setModelProviders: vi.fn(),
      setModelProviderNames: vi.fn(),
      setModelProviderBaseUrls,
      setModelBaseUrls,
      markModelBaseUrlsHydrated: (_engine: string, rev: number) => {
        hydratedRev = rev;
      },
      needsModelBaseUrlRefresh: (_engine: string, rev: number) => hydratedRev !== undefined && hydratedRev !== rev,
    };
    const rpc = new RpcHandler({
      settings: {
        get: () => ({ language: 'zh', remote: { enabled: false } }) as unknown as AppSettings,
        set: (p: Partial<AppSettings>) => p as AppSettings,
      } as never,
      sessions: {
        list: () => [OMP_META],
        warmUp: async () => undefined,
        engineEffortsFor: async () => ({ efforts: ['low', 'high'], defaultEffort: 'high' }),
        isUndoing: () => false,
      } as never,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: svc as never,
      webPush: {} as never,
      onSettingsChanged: vi.fn(),
    } as never);

    try {
      await rpc.handle('session.warmUp', { sessionId: OMP_META.id }, ctx);
      expect(setModelProviderBaseUrls).toHaveBeenLastCalledWith('omp', { uni: 'https://uni.example.com' });
      expect(setModelBaseUrls).toHaveBeenLastCalledWith('omp', {
        'mix/m1': 'https://a.example.com',
        'mix/m2': 'https://b.example.com',
      });

      // 配置作废（如用户改了 models.yml 后刷新）→ session.getRuntime 触发重刷，若此时探测失败则清空旧端点桶
      setModelProviderBaseUrls.mockClear();
      setModelBaseUrls.mockClear();
      ompCatalog = { models: [], error: 'probe failed' };
      invalidateEngineSettingsCatalog();
      await rpc.handle('session.getRuntime', { sessionId: OMP_META.id }, ctx);
      expect(setModelProviderBaseUrls).toHaveBeenCalledWith('omp', {});
      expect(setModelBaseUrls).toHaveBeenCalledWith('omp', {});
    } finally {
      ompCatalog = { models: [] };
    }
  });

  it('★ Pi 探测报错且带旧缓存模型时，清空旧端点桶且不动 labels/fallback、不推进 revision', async () => {
    vi.resetModules();
    const [{ RpcHandler: FreshRpcHandler }, piCatalogMod] = await Promise.all([
      import('./rpcHandler'),
      import('../engine/pi/piCatalog'),
    ]);
    piInstalled = true;
    // 进程内已有旧 Pi 目录（带旧 baseUrl）
    piCatalogMod.rememberPiCatalog(
      [
        {
          id: 'claude-sonnet-4',
          name: 'Claude Sonnet 4',
          provider: 'relay',
          baseUrl: 'https://stale-pi.example.com/v1',
          reasoning: true,
          thinkingLevelMap: { max: 'max' },
        },
      ],
      '/opt/pi',
    );
    mockWarmPiCatalog.mockImplementationOnce(async () => ({
      ok: false,
      models: 1,
      cliIdentity: '/opt/pi',
      error: 'probe failed',
    }));

    const piMeta = {
      id: 'pi-fail-1',
      engine: 'pi',
      modelId: 'relay/claude-sonnet-4',
      permissionMode: 'default',
      planMode: false,
      archived: false,
      sidechat: false,
    } as unknown as SessionMeta;
    const setModelLabels = vi.fn();
    const setModelFallback = vi.fn();
    const setModelProviderBaseUrls = vi.fn();
    const setModelBaseUrls = vi.fn();
    const markModelBaseUrlsHydrated = vi.fn();
    const rpc = new FreshRpcHandler({
      settings: {
        get: () => ({ language: 'zh', remote: { enabled: false } }) as unknown as AppSettings,
        set: (p: Partial<AppSettings>) => p as AppSettings,
      } as never,
      sessions: {
        list: () => [piMeta],
        warmUp: async () => undefined,
        engineEffortsFor: async () => ({ efforts: ['max'], defaultEffort: 'max' }),
        kimiCatalog: async () => [],
        isUndoing: () => false,
      } as never,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: {
        push: vi.fn(),
        buildRuntimeView: () => ({
          models: { current: piMeta.modelId, available: [piMeta.modelId] },
          modes: { current: 'default', available: ['default'], planMode: false },
        }),
        pushRuntimeFor: vi.fn(),
        setThinkingFallback: vi.fn(),
        setModelLabels,
        setModelFallback,
        setModelProviders: vi.fn(),
        setModelProviderBaseUrls,
        setModelBaseUrls,
        markModelBaseUrlsHydrated,
      } as never,
      webPush: {} as never,
      onSettingsChanged: vi.fn(),
    } as never);

    try {
      await rpc.handle('session.warmUp', { sessionId: piMeta.id }, ctx);
      expect(setModelLabels).not.toHaveBeenCalled();
      expect(setModelFallback).not.toHaveBeenCalled();
      expect(setModelProviderBaseUrls).toHaveBeenCalledWith('pi', {});
      expect(setModelBaseUrls).toHaveBeenCalledWith('pi', {});
      expect(markModelBaseUrlsHydrated).not.toHaveBeenCalled();
    } finally {
      piInstalled = false;
      piCatalogMod.clearPiCatalog();
    }
  });
});
