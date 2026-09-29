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
 *  3. 被放弃的段稍后拿到**可用**目录时作废聚合缓存（自愈）；但**错误值不作废**
 *     （否则 dsh 持续慢失败会让缓存反复作废、每次调用重付预算，比不加更糟）。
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
vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs: async () => ({
    kimi: { providers: [{ models: [{ alias: 'kimi-alias' }] }] },
    codex: { catalogModels: [{ slug: 'gpt-5', displayName: 'GPT-5', efforts: ['low', 'high'] }] },
    opencode: {},
    omp: {},
    antigravity: {},
    claude: { installed: true, modelLabels: { opus: 'k3-256k' } },
    dsh: {},
  }),
}));
// omp 段：内部已有 15s 硬超时，方案刻意不再包一层预算；这里桩成「秒回空目录」。
vi.mock('../engine/omp/resolveOmp', () => ({ fetchOmpCatalogCached: async () => ({ models: [] }) }));

import type { AppSettings } from '@shared/types';
import { DSH_CATALOG_BUDGET_MS } from './rpcHandler';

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
    service: { push: vi.fn() } as never,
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

  it('错误值不作废：dsh 落地 {models:[],error} 时缓存保持，不产生反复重建', async () => {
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

    // 错误值落地 → 不作废。
    await vi.advanceTimersByTimeAsync(2_000);

    const diag: Ctx = { connId: 'c1', deviceId: 'd1' };
    await rpc.handle('engine.settingsCatalog', {}, diag);
    // 命中缓存 = 未因错误值重建（若被作废，这里会再次 get 并重付预算）。
    expect(diag.diag?.cache).toBe('hit');
    expect(get).toHaveBeenCalledTimes(1);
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
    expect(getCatalog).toHaveBeenLastCalledWith(false);

    // 新鲜窗口内不带 refresh → 命中缓存，不再拉段。
    const hit: Ctx = { connId: 'c1', deviceId: 'd1' };
    await rpc.handle('engine.settingsCatalog', {}, hit);
    expect(hit.diag?.cache).toBe('hit');
    expect(getCatalog).toHaveBeenCalledTimes(1);

    // 带 refresh → 重建（绕缓存），但段收到的仍是 force=false。
    await rpc.handle('engine.settingsCatalog', { refresh: true }, ctx);
    expect(getCatalog).toHaveBeenCalledTimes(2);
    expect(getCatalog).toHaveBeenLastCalledWith(false);
  });
});
