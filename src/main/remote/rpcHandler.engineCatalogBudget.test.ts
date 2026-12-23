/**
 * engine.settingsCatalog —— 聚合目录的**分段预算 / 载荷契约 / 自愈作废**。
 *
 * 背景（线上实证，见 rpcHandler.ts 里 DSH/OPENCODE_CATALOG_BUDGET_MS 的注释）：
 * 该 RPC 用 Promise.all 等齐 opencode / omp / dsh 三段，而 dsh 段会 `await host.ensure()`
 * （就绪上限 75s、失败要等子进程 exit），整包因此被扣到 57.6s / 64.4s / 75.5s；手机端
 * 定时任务面板在此期间拿不到目录，模型下拉退化成「只有一个模型」、思考深度显示
 * 「该模型不支持自定义思考深度」——与永久坏掉在用户感知上不可区分。
 *
 * 本文件钉死三件事：
 *  1. 任一段慢/挂只让自己缺席，整包在**预算内**返回且其余段完整；
 *  2. 段不可得 → **不下发该键**（手机端据此区分「确实没有」与「这次没拿到」）；
 *  3. 被放弃的段稍后拿到结果时按代次作废旧缓存；错误值与省略段不写 60s 缓存。
 *
 * 用例间必须 `vi.resetModules()`：`engineCatalogCache` 是模块级状态，不重置会让
 * 后一个用例命中前一个留下的新鲜缓存而假绿。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
let warmPiImpl: (opts?: { explicitPath?: string; force?: boolean }) => Promise<{
  ok: boolean;
  models: number;
  cliIdentity?: string;
  error?: string;
}> = async () => ({ ok: false, models: 0, error: 'not probed' });
let piSnapshotModels: Array<{
  slug: string;
  provider: string;
  modelID: string;
  displayName?: string;
  efforts: string[];
  defaultEffort?: string;
}> = [];

vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs: async () => ({
    kimi: { providers: [{ models: [{ alias: 'kimi-alias' }] }] },
    codex: { catalogModels: [{ slug: 'gpt-5', displayName: 'GPT-5', efforts: ['low', 'high'] }] },
    opencode: {},
    // ⚠ 夹具必须带 omp 段：`availabilityFromSnap` / `probeEngineUsable` 逐引擎读快照
    'omp': {},
    claude: { installed: true, modelLabels: { opus: 'k3-256k' } },
    dsh: {},
    pi: { installed: piInstalled },
  }),
}));
// omp 段：内部已有 15s 硬超时，方案刻意不再包一层预算；这里桩成「秒回目录」。
// `ompModels` 可变（默认空 = 与旧桩等价）：omp 的端到端作废用例要往这条目录里塞模型，
// 工厂只捕获绑定、读发生在 async 调用时，故模块级 `let` 声明在其后也安全。
let ompModels: Array<{ slug: string; provider: string; providerName?: string; modelID: string; displayName?: string }> = [];
vi.mock('../engine/ompShared/resolveOmp', () => ({ fetchOmpCatalogCached: async () => ({ models: ompModels }) }));
vi.mock('../engine/pi/piCatalogProbe', () => ({
  warmPiCatalog: (opts?: { explicitPath?: string; force?: boolean }) => warmPiImpl(opts),
  piCatalogSnapshotFromProbe: (res: { ok?: boolean; cliIdentity?: string; error?: string }) =>
    res.ok
      ? { models: piSnapshotModels, cliIdentity: res.cliIdentity ?? '/opt/pi', revision: 1 }
      : { models: [], ...(res.error ? { error: res.error } : {}) },
}));
vi.mock('./antigravityAccounts', async (importOriginal) => ({
  ...await importOriginal<typeof import('./antigravityAccounts')>(),
  warmAntigravityAccountCatalog: () => ({ raw: Promise.resolve({ models: [] }), settled: Promise.resolve({ models: [] }) }),
}));

import type { AppSettings } from '@shared/types';
import { DSH_CATALOG_BUDGET_MS, PI_CATALOG_BUDGET_MS } from './rpcHandler';

type Ctx = { connId: string; deviceId: string; diag?: Record<string, unknown> };

/** 可用的 dsh 目录（含 presets —— preset 清单搭本目录的车下发）。 */
function usableDsh(models: Array<{ slug: string }> = [{ slug: 'deepseek/deepseek-v4' }]) {
  return {
    models: models.map((m) => ({ slug: m.slug, provider: m.slug.split('/')[0]!, model: m.slug, efforts: ['off', 'high'] })),
    presets: [{ id: 'standard', label: 'Standard', isDefault: true as const }],
  };
}

/** 每用例重建模块：`engineCatalogCache` / `enginesCache` 都是模块级状态。 */
async function makeRpc(deps: { dshCatalog?: unknown; opencodeHost?: unknown } = {}) {
  vi.resetModules();
  const { RpcHandler } = await import('./rpcHandler');
  return new RpcHandler({
    settings: { get: () => ({ language: 'zh', remote: { enabled: false } }) as unknown as AppSettings } as never,
    sessions: { list: () => [] } as never,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: { push: vi.fn(), setModelProviderNames: vi.fn() } as never,
    webPush: {} as never,
    onSettingsChanged: vi.fn(),
    ...deps,
  } as never);
}

const ctx: Ctx = { connId: 'c1', deviceId: 'd1' };

describe('engine.settingsCatalog — 分段预算 / 载荷契约 / 自愈作废', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('dsh 挂住时整包在预算内返回，dsh 段不下发，其余段完整', async () => {
    const rpc = await makeRpc({ dshCatalog: { get: () => new Promise(() => undefined) } });
    const call = rpc.handle('engine.settingsCatalog', {}, ctx);
    await vi.advanceTimersByTimeAsync(DSH_CATALOG_BUDGET_MS);
    const catalog = (await call) as Record<string, { models: Array<{ value: string }> }>;

    // 载荷契约：不可得的段**不出现该键**（而非 {models:[]} 的假空态）。
    expect('dsh' in catalog).toBe(false);
    // 其余段不受影响：快照来源的 codex / claude / kimi 恒在，且内容完整。
    expect(catalog.codex?.models.map((m) => m.value)).toEqual(['gpt-5']);
    expect(catalog.claude?.models.find((m) => m.value === 'opus')).toBeDefined();
    expect(catalog.kimi?.models.map((m) => m.value)).toEqual(['kimi-alias']);
  });

  it('预算边界：预算内落地的段保留，超预算落地的段缺席', async () => {
    // 3s 落地（< 5s 预算）→ 段在。
    const inTime = await makeRpc({
      dshCatalog: {
        get: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(usableDsh()), DSH_CATALOG_BUDGET_MS - 2_000);
          }),
      },
    });
    const okCall = inTime.handle('engine.settingsCatalog', {}, ctx);
    await vi.advanceTimersByTimeAsync(DSH_CATALOG_BUDGET_MS);
    const okCatalog = (await okCall) as Record<string, unknown>;
    expect('dsh' in okCatalog).toBe(true);

    // 7s 落地（> 5s 预算）→ 段缺席。两例共同钉死预算行为，无需改常量。
    const late = await makeRpc({
      dshCatalog: {
        get: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(usableDsh()), DSH_CATALOG_BUDGET_MS + 2_000);
          }),
      },
    });
    const lateCall = late.handle('engine.settingsCatalog', {}, ctx);
    await vi.advanceTimersByTimeAsync(DSH_CATALOG_BUDGET_MS);
    const lateCatalog = (await lateCall) as Record<string, unknown>;
    expect('dsh' in lateCatalog).toBe(false);
  });

  it('自愈：被放弃的段稍后拿到可用目录 → 聚合缓存作废，下次调用补上该段', async () => {
    let resolveDsh: (v: unknown) => void = () => undefined;
    const dshP = new Promise((resolve) => {
      resolveDsh = resolve;
    });
    const rpc = await makeRpc({ dshCatalog: { get: () => dshP } });

    const first = rpc.handle('engine.settingsCatalog', {}, ctx);
    await vi.advanceTimersByTimeAsync(DSH_CATALOG_BUDGET_MS);
    expect('dsh' in ((await first) as Record<string, unknown>)).toBe(false);

    // 段在后台跑完并拿到**可用**目录 → 应作废聚合缓存。
    resolveDsh(usableDsh());
    await vi.advanceTimersByTimeAsync(0);

    const second = (await rpc.handle('engine.settingsCatalog', {}, ctx)) as Record<string, unknown>;
    expect('dsh' in second).toBe(true);
  });

  it('错误值不写缓存：dsh 落地 {models:[],error} 后重新拉取，而不是命中旧缺段', async () => {
    const get = vi.fn(
      () =>
        new Promise((resolve) => {
          // 比预算晚落地，且落地的是**错误值**（三个数据源都这样编码失败，不是 reject）。
          setTimeout(() => resolve({ models: [], presets: [], error: 'dsh server not ready' }), DSH_CATALOG_BUDGET_MS + 1_000);
        }),
    );
    const rpc = await makeRpc({ dshCatalog: { get } });

    const first = rpc.handle('engine.settingsCatalog', {}, ctx);
    await vi.advanceTimersByTimeAsync(DSH_CATALOG_BUDGET_MS);
    const c1 = (await first) as Record<string, unknown>;
    expect('dsh' in c1).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);

    const diag: Ctx = { connId: 'c1', deviceId: 'd1' };
    const second = rpc.handle('engine.settingsCatalog', {}, diag);
    await vi.advanceTimersByTimeAsync(DSH_CATALOG_BUDGET_MS + 1_000);
    await second;
    expect(diag.diag?.cache).toBe('miss');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('dsh 带 error 但含 presets → 仍下发该键（保住 preset 静态兜底），models 为空', async () => {
    const rpc = await makeRpc({
      dshCatalog: {
        get: async () => ({ models: [], presets: [{ id: 'minimal', label: 'Minimal' }], error: 'catalog transport failed' }),
      },
    });
    const catalog = (await rpc.handle('engine.settingsCatalog', {}, ctx)) as Record<
      string,
      { models: unknown[]; presets?: Array<{ id: string }> }
    >;
    // preset 与模型目录各自降级：整键省略会让手机新建页的模式选择器从
    // 「Standard/Minimal 兜底」变成「无清单」。
    expect(catalog.dsh?.models).toEqual([]);
    expect(catalog.dsh?.presets?.map((p) => p.id)).toEqual(['minimal']);
  });

  it('opencode 段 reject 不再拖垮整包（此前该段没有 .catch）', async () => {
    const rpc = await makeRpc({
      opencodeHost: { getCatalog: () => Promise.reject(new Error('opencode serve 提前退出')) },
    });
    const catalog = (await rpc.handle('engine.settingsCatalog', {}, ctx)) as Record<string, unknown>;
    expect('opencode' in catalog).toBe(false);
    expect(catalog.codex).toBeDefined();
    expect(catalog.claude).toBeDefined();
  });

  it('refresh=true 绕聚合缓存但**不**向各段传播 force（force 会杀 opencode serve）', async () => {
    const getCatalog = vi.fn(async () => ({ models: [], defaults: {} }));
    const rpc = await makeRpc({ opencodeHost: { getCatalog } });

    await rpc.handle('engine.settingsCatalog', {}, ctx);
    // refresh 透传给 opencode 段（跳过 host 的未就绪重拉节流）；force 恒 false。
    expect(getCatalog).toHaveBeenLastCalledWith(false, false);

    // 新鲜窗口内不带 refresh → 命中缓存，不再拉段。
    const hit: Ctx = { connId: 'c1', deviceId: 'd1' };
    await rpc.handle('engine.settingsCatalog', {}, hit);
    expect(hit.diag?.cache).toBe('hit');
    expect(getCatalog).toHaveBeenCalledTimes(1);

    // 带 refresh → 重建（绕缓存），段收到 refresh=true、force 仍为 false。
    await rpc.handle('engine.settingsCatalog', { refresh: true }, ctx);
    expect(getCatalog).toHaveBeenCalledTimes(2);
    expect(getCatalog).toHaveBeenLastCalledWith(false, true);
  });
});

/**
 * 隐藏黑名单变更 → 聚合目录**作废**（含在途加载）。
 *
 * 目录的 `models`（选择面）与 `visibility.rows`（管理面）都由黑名单派生，而缓存 TTL 是
 * 60s。不作废的话，用户刚隐藏一个模型、立刻重开设置页仍看到改动前的目录 ——
 * 用户侧就是「开关点了没反应」。
 */
describe('engine.settingsCatalog — 黑名单变更的缓存作废', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 每用例重建模块（`engineCatalogCache` / 世代号都是模块级状态）。 */
  async function makeRpcWithSettings(hidden: string[]) {
    vi.resetModules();
    const mod = await import('./rpcHandler');
    let current = {
      language: 'zh',
      themeMode: 'dark',
      remote: { enabled: false },
      opencodeHiddenModels: hidden,
      // `toPublicSettings` 会解引用这些（settings.update 落库后要广播投影）：
      notifications: { taskComplete: true, question: true, error: true },
      vision: { enabled: false },
      browserUse: { enabled: false, mode: 'managed' },
      computerUse: false,
      computerUseMode: 'foreground',
      engineOrder: [],
      errorRetry: { enabled: false, maxAttempts: 3 },
    } as unknown as AppSettings;
    const rpc = new mod.RpcHandler({
      settings: {
        get: () => current,
        // 真落库语义：`{...this.get(), ...clean}` —— **返回新对象并更新权威值**。
        // 就地改写同一引用会让 `before`/`next` 成为同一个对象，
        // `hiddenModelsChanged(before, next)` 于是恒 false、副作用整条链静默不触发
        //（本用例正是靠这一点才发现夹具失真）。
        set: (p: Record<string, unknown>) => {
          current = { ...(current as unknown as Record<string, unknown>), ...p } as unknown as AppSettings;
          return current;
        },
      } as never,
      sessions: { list: () => [] } as never,
      opencodeHost: {
        getCatalog: async () => ({
          models: [
            { slug: 'p/a', providerID: 'p', providerName: 'P', modelID: 'a', displayName: 'A' },
            { slug: 'p/b', providerID: 'p', providerName: 'P', modelID: 'b', displayName: 'B' },
          ],
          defaults: {},
        }),
      } as never,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: { push: vi.fn(), pushRuntimeFor: vi.fn(), setModelProviderNames: vi.fn() } as never,
      webPush: {} as never,
      onSettingsChanged: vi.fn(),
    } as never);
    return { rpc, mod, current: () => current };
  }

  it('★ 端到端：settings.update 写黑名单 → 目录缓存当场作废（手机端不白等 60s）', async () => {
    // 这条钉的是「副作用真的接在写入链上」—— 只测 invalidate 函数本身（上面那条）
    // 会在「applyHiddenModelsSideEffects 忘了调用作废」时仍然全绿。
    const { rpc } = await makeRpcWithSettings([]);
    const rpcCtx = { connId: 'c1', deviceId: 'd1' };

    // 1) 预热缓存。
    const warm = (await rpc.handle('engine.settingsCatalog', {}, rpcCtx)) as Record<
      string,
      { models: Array<{ value: string }> }
    >;
    expect(warm.opencode?.models.map((m) => m.value)).toEqual(['p/a', 'p/b']);

    // 2) 新鲜窗口内 → 命中缓存（基线，证明缓存确实在工作）。
    const hitCtx: Ctx = { connId: 'c2', deviceId: 'd2' };
    await rpc.handle('engine.settingsCatalog', {}, hitCtx);
    expect(hitCtx.diag?.cache).toBe('hit');

    // 3) 经真实 RPC 改黑名单（增量）。
    await rpc.handle('settings.update', { opencodeHiddenModelsDelta: { add: ['p/a'] } }, rpcCtx);

    // 4) 下一次拉目录必须**重建**，且选择面已滤掉 p/a。
    const afterCtx: Ctx = { connId: 'c3', deviceId: 'd3' };
    const after = (await rpc.handle('engine.settingsCatalog', {}, afterCtx)) as typeof warm;
    expect(afterCtx.diag?.cache, '写入后必须作废缓存（否则 60s 内一直看到旧目录）').toBe('miss');
    expect(after.opencode?.models.map((m) => m.value)).toEqual(['p/b']);
  });

  it('★ 作废后下一次调用重建：管理面/选择面都跟上新黑名单（不白拿 60s TTL）', async () => {
    const { rpc, mod, current } = await makeRpcWithSettings([]);
    const first = (await rpc.handle('engine.settingsCatalog', {}, ctx)) as Record<
      string,
      { models: Array<{ value: string }>; visibility?: { rows: Array<{ slug: string }> } }
    >;
    expect(first.opencode?.models.map((m) => m.value)).toEqual(['p/a', 'p/b']);

    // 模拟「隐藏了 p/a」：改设置 + 作废（真实链路由 applyHiddenModelsSideEffects 触发）。
    (current() as unknown as { opencodeHiddenModels: string[] }).opencodeHiddenModels = ['p/a'];
    mod.invalidateEngineSettingsCatalog();

    const diag: Ctx = { connId: 'c1', deviceId: 'd1' };
    const second = (await rpc.handle('engine.settingsCatalog', {}, diag)) as typeof first;
    expect(diag.diag?.cache, '作废后必须是重建而不是命中旧缓存').toBe('miss');
    expect(second.opencode?.models.map((m) => m.value), '选择面滤掉隐藏项').toEqual(['p/b']);
    expect(second.opencode?.visibility?.rows.map((r) => r.slug), '管理面仍含隐藏项').toEqual(['p/a', 'p/b']);
  });

  it('★ 在途加载期间的作废：新调用**不得合流**到旧世代（否则拿到过期目录）', async () => {
    // getCatalog 恒挂住：两次调用都停在 build 里，谁也没落地。
    const resolvers: Array<(v: unknown) => void> = [];
    vi.resetModules();
    const mod = await import('./rpcHandler');
    let hidden: string[] = [];
    const rpc = new mod.RpcHandler({
      settings: { get: () => ({ language: 'zh', remote: { enabled: false }, opencodeHiddenModels: hidden }) as unknown as AppSettings } as never,
      sessions: { list: () => [] } as never,
      opencodeHost: {
        getCatalog: () => new Promise((resolve) => resolvers.push(resolve)),
      } as never,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: { push: vi.fn(), setModelProviderNames: vi.fn() } as never,
      webPush: {} as never,
      onSettingsChanged: vi.fn(),
    } as never);

    // 第一次调用：在途。
    const inflight = rpc.handle('engine.settingsCatalog', {}, ctx);
    await vi.advanceTimersByTimeAsync(0);

    // 期间黑名单变了并作废。
    hidden = ['p/a'];
    mod.invalidateEngineSettingsCatalog();

    // 第二次调用：**不能**合流到旧世代那份（它读的是作废前的 settings）。
    // 合流分支会**同步**写下 diag.cache='coalesced'；不合流则此刻还没有 diag
    //（'miss' 要等 build 落地才写）。故判据是「不是 coalesced」。
    const diag: Ctx = { connId: 'c2', deviceId: 'd2' };
    const second = rpc.handle('engine.settingsCatalog', {}, diag);
    await vi.advanceTimersByTimeAsync(0);
    expect(diag.diag?.cache, '作废后必须新开一次 build，不得合流过期在途').not.toBe('coalesced');

    // 收尾：放行所有在途 getCatalog，避免悬挂 promise。
    for (const r of resolvers) r({ models: [], defaults: {} });
    await inflight.catch(() => undefined);
    await second.catch(() => undefined);
  });
});

/**
 * omp 黑名单变更 → 聚合目录作废（端到端，**第三栏**）。
 *
 * 这条钉的是「副作用链真的接在第三键上」：`hiddenModelsChanged` 若不看
 * `ompHiddenModels`（只比 opencode/omp 两栏），`settings.update` 写了 omp 黑名单
 * 也不会作废缓存 —— 用户刚隐藏一个 omp 模型、立刻重开设置页仍看到改动前的目录，
 * 用户侧就是「点了没反应」。只测 `invalidateEngineSettingsCatalog` 函数本身、或只看
 * 前两栏的同类用例，都抓不到这个缺口（第三键没接上时它们照样全绿）。
 */
describe('engine.settingsCatalog — omp 黑名单变更的缓存作废（端到端）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    ompModels = [
      { slug: 'p/a', provider: 'p', providerName: 'P', modelID: 'a', displayName: 'A' },
      { slug: 'p/b', provider: 'p', providerName: 'P', modelID: 'b', displayName: 'B' },
    ];
  });
  afterEach(() => {
    vi.useRealTimers();
    ompModels = [];
  });

  /** 每用例重建模块（`engineCatalogCache` / 世代号都是模块级状态）。 */
  async function makeRpcWithOmpSettings(hidden: string[]) {
    vi.resetModules();
    const mod = await import('./rpcHandler');
    let current = {
      language: 'zh',
      themeMode: 'dark',
      remote: { enabled: false },
      ompHiddenModels: hidden,
      // `toPublicSettings` 会解引用这些（settings.update 落库后要广播投影）：
      notifications: { taskComplete: true, question: true, error: true },
      vision: { enabled: false },
      browserUse: { enabled: false, mode: 'managed' },
      computerUse: false,
      computerUseMode: 'foreground',
      engineOrder: [],
      errorRetry: { enabled: false, maxAttempts: 3 },
    } as unknown as AppSettings;
    const rpc = new mod.RpcHandler({
      settings: {
        get: () => current,
        // 真落库语义（返回新对象并更新权威值）：就地改写同一引用会让 before/next 同体，
        // `hiddenModelsChanged` 恒 false、副作用整条链静默不触发。
        set: (p: Record<string, unknown>) => {
          current = { ...(current as unknown as Record<string, unknown>), ...p } as unknown as AppSettings;
          return current;
        },
      } as never,
      sessions: { list: () => [] } as never,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: { push: vi.fn(), pushRuntimeFor: vi.fn(), setModelProviderNames: vi.fn() } as never,
      webPush: {} as never,
      onSettingsChanged: vi.fn(),
    } as never);
    return { rpc };
  }

  it('★ settings.update { ompHiddenModelsDelta } → 下一次请求目录 cache=miss 且 omp 选择面已滤', async () => {
    const { rpc } = await makeRpcWithOmpSettings([]);
    const rpcCtx = { connId: 'c1', deviceId: 'd1' };

    // 1) 预热缓存。
    const warm = (await rpc.handle('engine.settingsCatalog', {}, rpcCtx)) as Record<
      string,
      { models: Array<{ value: string }> }
    >;
    expect(warm['omp']?.models.map((m) => m.value)).toEqual(['p/a', 'p/b']);

    // 2) 新鲜窗口内 → 命中缓存（基线，证明缓存确实在工作）。
    const hitCtx: Ctx = { connId: 'c2', deviceId: 'd2' };
    await rpc.handle('engine.settingsCatalog', {}, hitCtx);
    expect(hitCtx.diag?.cache).toBe('hit');

    // 3) 经真实 RPC 改 **omp** 黑名单（增量）。
    await rpc.handle('settings.update', { ompHiddenModelsDelta: { add: ['p/a'] } }, rpcCtx);

    // 4) 下一次拉目录必须**重建**，且 omp 选择面已滤掉 p/a。
    const afterCtx: Ctx = { connId: 'c3', deviceId: 'd3' };
    const after = (await rpc.handle('engine.settingsCatalog', {}, afterCtx)) as typeof warm;
    expect(afterCtx.diag?.cache, '写第三栏黑名单后必须作废缓存（否则 60s 内一直看到旧目录）').toBe('miss');
    expect(after['omp']?.models.map((m) => m.value)).toEqual(['p/b']);
  });
});

/**
 * Pi 目录探针（无活会话时手机端自动任务 / 赛马首次拉取）：
 * 此前 engineCatalogFacade 只被动读 getPiCatalog()，冷启动无活会话必缺 pi 段。
 */
describe('engine.settingsCatalog — pi 冷启动探针 / 预算 / 重试与自愈', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    piInstalled = true;
    piSnapshotModels = [
      {
        slug: 'anthropic/claude-sonnet-4',
        provider: 'anthropic',
        modelID: 'claude-sonnet-4',
        displayName: 'Claude Sonnet 4',
        efforts: ['off', 'low', 'high', 'max'],
        defaultEffort: 'max',
      },
    ];
    warmPiImpl = async () => ({ ok: true, models: 1, cliIdentity: '/opt/pi' });
  });

  afterEach(() => {
    vi.useRealTimers();
    piInstalled = false;
    piSnapshotModels = [];
  });

  it('★ 冷启动已装 Pi → 主动走探针并返回 pi 模型与思考档列表', async () => {
    const rpc = await makeRpc();
    const catalog = (await rpc.handle('engine.settingsCatalog', {}, ctx)) as Record<
      string,
      { models: Array<{ value: string; label: string; efforts: string[]; defaultEffort?: string; provider?: string }> }
    >;

    expect(catalog.pi?.models).toEqual([
      {
        value: 'anthropic/claude-sonnet-4',
        label: 'anthropic / Claude Sonnet 4',
        efforts: ['off', 'low', 'high', 'max'],
        defaultEffort: 'max',
        provider: 'anthropic',
        providerLabel: 'anthropic',
      },
    ]);
  });

  it('pi 探针超预算 → 整包准时返回且缺 pi；后台落地可用后自愈；refresh=true 绕过冷却重试', async () => {
    let resolvePi!: (v: { ok: boolean; models: number; cliIdentity?: string }) => void;
    const seenForce: boolean[] = [];
    warmPiImpl = (opts) => {
      seenForce.push(!!opts?.force);
      return new Promise((resolve) => {
        resolvePi = resolve;
      });
    };
    const rpc = await makeRpc();

    // 1) 超预算：不拖死整包，pi 段先缺席。
    const first = rpc.handle('engine.settingsCatalog', {}, ctx);
    await vi.advanceTimersByTimeAsync(PI_CATALOG_BUDGET_MS);
    const c1 = (await first) as Record<string, unknown>;
    expect('pi' in c1).toBe(false);
    expect(seenForce).toEqual([false]);

    // 2) 后台落地可用目录 → 自愈作废缓存，下次调用补出 pi 段。
    resolvePi({ ok: true, models: 1, cliIdentity: '/opt/pi' });
    await vi.advanceTimersByTimeAsync(0);

    warmPiImpl = async (opts) => {
      seenForce.push(!!opts?.force);
      return { ok: true, models: 1, cliIdentity: '/opt/pi' };
    };
    const c2 = (await rpc.handle('engine.settingsCatalog', {}, ctx)) as Record<string, { models: unknown[] }>;
    expect(c2.pi?.models).toHaveLength(1);

    // 3) 契约 173：refresh=true 只绕过聚合缓存，严禁向 Pi 探针升级传播 force=true。
    await rpc.handle('engine.settingsCatalog', { refresh: true }, ctx);
    expect(seenForce[seenForce.length - 1]).toBe(false);
  });
});
