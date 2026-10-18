/**
 * engine.settingsCatalog —— claude 目录必须带「别名槽位 → 展示名」映射。
 *
 * 手机端内置代理文案「固定 {alias} 槽位 → {actual}」与桌面同源（同一个
 * readClaudeAliasModelMap）：少了这份投影，桌面显示 `k3-256k`、手机回落别名 `opus`，
 * 两端对同一个槽位说出不同的模型名 —— 正是本轮要消灭的跨端口径分叉。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
    kimi: { providers: [] },
    codex: { catalogModels: [] },
    opencode: {},
    omp: {},
    // ⚠ 夹具必须带 omp-rpc 段：`availabilityFromSnap` / `probeEngineUsable` 逐引擎读快照
    'omp-rpc': {},
    antigravity: {},
    claude: { installed: true, modelLabels: { opus: 'k3-256k', sonnet: 'deepseek-flash' }, actualModels: { opus: 'k3-256k[1M]' } },
    dsh: {},
  }),
}));
// omp 段桩（默认空）：omp 与 omp-rpc **共用同一次拉取**的这一份目录，
// 两个引擎的「单向门 + 互不套用」用例都按需改写 `ompModels`。
// 工厂只捕获 `ompModels` 的绑定（读发生在 async 调用时），故模块级 `let` 声明在其后也安全
//（与同文件 `ocModels`、以及 rpcHandler.modelLabels.test.ts 的 `ompCatalog` 同一手法）。
vi.mock('../engine/omp/resolveOmp', () => ({ fetchOmpCatalogCached: async () => ({ models: ompModels }) }));

import type { RemoteEngineSettingsCatalog } from '@shared/remote';
import type { AppSettings } from '@shared/types';
import { RpcHandler, invalidateEngineSettingsCatalog, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

/** opencode 目录桩（默认空）：管理面用例按需改写。 */
let ocModels: Array<{ slug: string; providerID: string; providerName: string; modelID: string; displayName?: string; contextWindow?: number }> = [];

/** omp 目录桩（默认空）：omp 与 omp-rpc 共用的那一段，用例按需改写。 */
let ompModels: Array<{ slug: string; provider: string; providerName?: string; modelID: string; displayName?: string; contextWindow?: number }> = [];

/** 聚合目录是**模块级**缓存（60s TTL）：不清就会让后一个用例读到前一个的目录 ——
 *  这正是「目录桩改了却看不到变化」的假红来源。 */
beforeEach(() => {
  ocModels = [];
  ompModels = [];
  invalidateEngineSettingsCatalog();
});

/** 最小 RpcHandler 夹具。`extra` 覆盖 settings（黑名单等）；
 *  opencode 段由 `ocModels` 喂（`segUsable` 要求无 error → 段可用）。 */
function makeRpc(extra: Partial<AppSettings> = {}): RpcHandler {
  return new RpcHandler({
    settings: { get: () => ({ language: 'zh', remote: { enabled: false }, ...extra }) as unknown as AppSettings } as never,
    sessions: { list: () => [] } as never,
    opencodeHost: { getCatalog: async () => ({ models: ocModels, defaults: {} }) } as never,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: { push: vi.fn() } as never,
    webPush: {} as never,
    onSettingsChanged: vi.fn(),
  } as never);
}

describe('engine.settingsCatalog — claude 别名映射投影', () => {
  it('目录带 modelLabels（别名 → 展示名）；default 槽位文案不回退', async () => {
    const catalog = (await makeRpc().handle('engine.settingsCatalog', {}, ctx)) as RemoteEngineSettingsCatalog;
    expect(catalog.claude?.modelLabels).toEqual({ opus: 'k3-256k', sonnet: 'deepseek-flash' });
    // 未配 ANTHROPIC_MODEL 时 default 槽位仍回落「跟随登录」（不回退既有行为）。
    expect(catalog.claude?.models.find((m) => m.value === 'default')?.label).toBe('Default（跟随登录）');
    // 别名槽位行仍用内置展示名（真实模型名只走 modelLabels，不污染主模型下拉）。
    expect(catalog.claude?.models.find((m) => m.value === 'opus')?.label).toBe('Claude Opus');
  });
});

/**
 * 模型展示管理面（`visibility.rows`）—— 手机端「隐藏显示的模型」的唯一数据源。
 *
 * 最要紧的一条：**被隐藏的模型必须仍出现在管理面里**。`models`（选择面）是过滤过的，
 * 若管理列表也读它，用户隐藏一个模型后该行当场消失、再也点不回来 —— 一次点击就是单向门。
 * 故管理面另给一份**未过滤**的行。这条用例就是该性质的回归锚点。
 */
describe('engine.settingsCatalog — 模型展示管理面', () => {
  it('★ 被隐藏的模型：选择面滤掉、管理面仍在（否则永远无法取消隐藏）', async () => {
    ocModels = [
      { slug: 'prov/x', providerID: 'prov', providerName: 'Prov', modelID: 'x', displayName: 'Model X' },
      { slug: 'prov/y', providerID: 'prov', providerName: 'Prov', modelID: 'y', displayName: 'Model Y' },
    ];
    const catalog = (await makeRpc({ opencodeHiddenModels: ['prov/x'] } as never)
      .handle('engine.settingsCatalog', {}, ctx)) as RemoteEngineSettingsCatalog;

    // 选择面：隐藏项不出现（手机端模型下拉不该提供它）。
    expect(catalog.opencode?.models.map((m) => m.value)).toEqual(['prov/y']);
    // 管理面：隐藏项**必须在**，且另一项也在（全量）。
    expect(catalog.opencode?.visibility?.rows.map((r) => r.slug)).toEqual(['prov/x', 'prov/y']);
  });

  it('管理面行是**裸展示名**与 provider 分组字段（不是选择面的「provider / 模型」预拼串）', async () => {
    ocModels = [
      { slug: 'prov/x', providerID: 'prov', providerName: 'Prov Friendly', modelID: 'x', displayName: 'Model X' },
    ];
    const catalog = (await makeRpc().handle('engine.settingsCatalog', {}, ctx)) as RemoteEngineSettingsCatalog;
    const row = catalog.opencode?.visibility?.rows[0];
    expect(row).toMatchObject({ slug: 'prov/x', providerID: 'prov', providerName: 'Prov Friendly', label: 'Model X' });
    // 选择面的 label 是预拼串；管理面绝不能复用它（展示名本身可能含 " / "，切了就劈成两半）。
    expect(catalog.opencode?.models[0]?.label).toBe('Prov Friendly / Model X');
    expect(row?.label).not.toContain(' / ');
  });

  it('展示名缺失时回落 modelID', async () => {
    ocModels = [{ slug: 'prov/z', providerID: 'prov', providerName: 'Prov', modelID: 'z' }];
    const catalog = (await makeRpc().handle('engine.settingsCatalog', {}, ctx)) as RemoteEngineSettingsCatalog;
    expect(catalog.opencode?.visibility?.rows[0]?.label).toBe('z');
  });

  it('无展示管理面的引擎不下发 visibility（codex/kimi/claude/dsh/antigravity）', async () => {
    const catalog = (await makeRpc().handle('engine.settingsCatalog', {}, ctx)) as RemoteEngineSettingsCatalog;
    for (const engine of ['codex', 'kimi', 'claude', 'dsh', 'antigravity'] as const) {
      expect(catalog[engine]?.visibility, `${engine} 不该有 visibility`).toBeUndefined();
    }
  });
});

/**
 * omp-rpc 的模型展示面 —— **与 omp 共用同一条目录，但黑名单各管各的**。
 *
 * 两个引擎读的是同一份 `omp models --json`（同二进制），故选择面/管理面都从
 * `ompCatalog` 派生。但两栏黑名单**刻意不互相套用**：若把 omp-rpc 的过滤读成
 * `ompHiddenModels`（或少给一个 visibility 分支），就会出现「在 omp 隐藏、omp-rpc
 * 也跟着消失」的沉默耦合 —— 用户以为两栏独立，实际是同一个开关。下面三个用例
 * 分别钉死「单向门」「互不套用」「管理面裸展示名」这三条性质。
 */
describe('engine.settingsCatalog — omp-rpc 模型展示面（与 omp 共用目录、黑名单独立）', () => {
  const two = () => [
    { slug: 'prov/x', provider: 'prov', providerName: 'Prov', modelID: 'x', displayName: 'Model X' },
    { slug: 'prov/y', provider: 'prov', providerName: 'Prov', modelID: 'y', displayName: 'Model Y' },
  ];

  it('★ 被隐藏的模型：omp-rpc 选择面滤掉、管理面仍在（与 omp 同款单向门）', async () => {
    ompModels = two();
    const catalog = (await makeRpc({ ompRpcHiddenModels: ['prov/x'] } as never)
      .handle('engine.settingsCatalog', {}, ctx)) as RemoteEngineSettingsCatalog;

    // 选择面：隐藏项不出现。
    expect(catalog['omp-rpc']?.models.map((m) => m.value)).toEqual(['prov/y']);
    // 管理面：隐藏项**必须在**（否则一次隐藏就是单向门，再也点不回来）。
    expect(catalog['omp-rpc']?.visibility?.rows.map((r) => r.slug)).toEqual(['prov/x', 'prov/y']);
  });

  it('★ omp 与 omp-rpc 黑名单互相独立：隐藏一栏不牵动另一栏（两个方向都钉）', async () => {
    ompModels = two();

    // 方向一：隐藏 omp 的 prov/x → omp-rpc 的 models / visibility.rows **逐字不变**。
    const hideOmp = (await makeRpc({ ompHiddenModels: ['prov/x'] } as never)
      .handle('engine.settingsCatalog', {}, ctx)) as RemoteEngineSettingsCatalog;
    expect(hideOmp.omp?.models.map((m) => m.value), 'omp 侧按自己的黑名单过滤').toEqual(['prov/y']);
    expect(hideOmp['omp-rpc']?.models.map((m) => m.value), 'omp-rpc 不得被 omp 的黑名单牵连').toEqual(['prov/x', 'prov/y']);
    expect(hideOmp['omp-rpc']?.visibility?.rows.map((r) => r.slug)).toEqual(['prov/x', 'prov/y']);

    // 方向二（反之亦然）：隐藏 omp-rpc 的 prov/x → omp 两侧逐字不变。
    ompModels = two();
    invalidateEngineSettingsCatalog();
    const hideRpc = (await makeRpc({ ompRpcHiddenModels: ['prov/x'] } as never)
      .handle('engine.settingsCatalog', {}, ctx)) as RemoteEngineSettingsCatalog;
    expect(hideRpc['omp-rpc']?.models.map((m) => m.value), 'omp-rpc 侧按自己的黑名单过滤').toEqual(['prov/y']);
    expect(hideRpc.omp?.models.map((m) => m.value), 'omp 不得被 omp-rpc 的黑名单牵连').toEqual(['prov/x', 'prov/y']);
    expect(hideRpc.omp?.visibility?.rows.map((r) => r.slug)).toEqual(['prov/x', 'prov/y']);
  });

  it('omp-rpc 管理面行是裸展示名与 provider 分组字段（不是选择面的预拼串）', async () => {
    ompModels = [{ slug: 'prov/x', provider: 'prov', providerName: 'Prov Friendly', modelID: 'x', displayName: 'Model X' }];
    const catalog = (await makeRpc().handle('engine.settingsCatalog', {}, ctx)) as RemoteEngineSettingsCatalog;
    const row = catalog['omp-rpc']?.visibility?.rows[0];
    expect(row).toMatchObject({ slug: 'prov/x', providerID: 'prov', providerName: 'Prov Friendly', label: 'Model X' });
    // 选择面 label 是预拼串（omp 系用 provider slug 拼，与 opencode 用 providerName 不同）；
    // 管理面绝不能复用它 —— 展示名本身可能含 " / "，切了就劈成两半。
    expect(catalog['omp-rpc']?.models[0]?.label).toBe('prov / Model X');
    expect(row?.label).not.toContain(' / ');
  });
});
