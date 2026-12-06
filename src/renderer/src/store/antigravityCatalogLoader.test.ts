// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import type { AntigravityCatalogSnapshot } from '@shared/ipc';
import type { AppSettings, SessionMeta } from '@shared/types';
import {
  antigravityModelsForSession,
  findAntigravityModelMetadata,
  invalidateAntigravityCatalog,
  listInflightAntigravityCatalogTargets,
  loadAntigravityCatalogAction,
  markAntigravityPoolCatalogStale,
  resetAntigravityCatalogLoaderForTest,
  type AntigravityCatalogLoaderSlice,
} from './antigravityCatalogLoader';
import { createChatCatalogInitActions, syncAntigravityCliPathChanged } from './chatStoreCatalogInit';
import type { ChatState } from './chatStoreTypes';

function makeStore() {
  let state: AntigravityCatalogLoaderSlice = {
    antigravityModels: [],
    antigravitySlotModels: {},
    antigravityActiveSlotModels: [],
  };
  return {
    get: () => state,
    set: (
      patch:
        | Partial<AntigravityCatalogLoaderSlice>
        | ((cur: AntigravityCatalogLoaderSlice) => Partial<AntigravityCatalogLoaderSlice>),
    ) => {
      const next = typeof patch === 'function' ? patch(state) : patch;
      state = { ...state, ...next };
    },
  };
}

describe('antigravityCatalogLoader（池级总集 vs 对话单槽目录隔离与代次失效）', () => {
  const prevWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    resetAntigravityCatalogLoaderForTest();
  });

  afterEach(() => {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('拉取单槽目录不覆写池级总集，拉取池级总集不泄漏到对话内单槽选择器；标脏后池级与活跃单槽均重拉', async () => {
    const getCatalog = vi.fn(async (_force?: boolean, slot?: number | 'active'): Promise<AntigravityCatalogSnapshot> => {
      if (slot === undefined) {
        return {
          cliIdentity: 'agy#pool',
          models: [
            { slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low', 'high'] },
            { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] },
          ],
        };
      }
      if (slot === 1 || slot === 'active') {
        return {
          cliIdentity: 'agy#account-1',
          models: [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'] }],
        };
      }
      return {
        cliIdentity: `agy#account-${slot}`,
        models: [
          { slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low', 'high'] },
          { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] },
        ],
      };
    });
    (globalThis as { window?: unknown }).window = {
      cyberslots: { antigravityCatalogGet: getCatalog },
    };

    const store = makeStore();

    // 1) 跨引擎面板（XAgent / 赛马 / 自动任务）拉池级总集（slot === undefined）
    await loadAntigravityCatalogAction({ get: store.get, set: store.set });
    expect(store.get().antigravityModels.map((m) => m.slug)).toEqual(['gemini-3-flash', 'claude-opus-4-6']);

    // 尚未拉取单槽目录前，对话内选择器与思考档绝不泄露总集里的模型
    expect(antigravityModelsForSession(store.get(), 1)).toEqual([]);
    expect(antigravityModelsForSession(store.get(), undefined)).toEqual([]);
    // 展示名元数据允许逐模型回落池级总集
    expect(findAntigravityModelMetadata(store.get(), 1, 'claude-opus-4-6')?.displayName).toBe('Claude Opus 4.6');

    // 2) 打开绑在 Free 槽 1 的对话：拉单槽 1 目录 → 只写入 antigravitySlotModels[1]，不覆写总集
    await loadAntigravityCatalogAction({ get: store.get, set: store.set, slot: 1 });
    expect(antigravityModelsForSession(store.get(), 1).map((m) => m.slug)).toEqual(['gemini-3-flash']);
    expect(store.get().antigravityModels.map((m) => m.slug)).toEqual(['gemini-3-flash', 'claude-opus-4-6']);

    // 3) 打开未绑槽对话（'active'）：写入 antigravityActiveSlotModels，不混入总集
    await loadAntigravityCatalogAction({ get: store.get, set: store.set, slot: 'active' });
    expect(antigravityModelsForSession(store.get(), undefined).map((m) => m.slug)).toEqual(['gemini-3-flash']);
    expect(store.get().antigravityModels.map((m) => m.slug)).toEqual(['gemini-3-flash', 'claude-opus-4-6']);

    // 4) 单槽加载完成后池级总集标脏，下次跨引擎面板打开重新取最新并集（无需 force）
    getCatalog.mockClear();
    await loadAntigravityCatalogAction({ get: store.get, set: store.set });
    expect(getCatalog).toHaveBeenCalledWith(false, undefined);
    // 紧接着再开一次则命中内存缓存短路
    getCatalog.mockClear();
    await loadAntigravityCatalogAction({ get: store.get, set: store.set });
    expect(getCatalog).not.toHaveBeenCalled();

    // 5) 账号池变化标脏后，再次拉取池级总集与活跃单槽均重取最新快照
    markAntigravityPoolCatalogStale();
    getCatalog.mockClear();
    await loadAntigravityCatalogAction({ get: store.get, set: store.set });
    await loadAntigravityCatalogAction({ get: store.get, set: store.set, slot: 'active' });
    expect(getCatalog).toHaveBeenNthCalledWith(1, false, undefined);
    expect(getCatalog).toHaveBeenNthCalledWith(2, false, 'active');
  });

  it('在途请求期间标脏会作废旧响应且不清除新脏标；数字槽失效与 error 快照不钉死旧缓存', async () => {
    let resolveStalePool!: (v: AntigravityCatalogSnapshot) => void;
    let poolCalls = 0;
    let slot2Calls = 0;
    const getCatalog = vi.fn((_force?: boolean, slot?: number | 'active') => {
      if (slot === undefined) {
        poolCalls += 1;
        if (poolCalls === 1) {
          return new Promise<AntigravityCatalogSnapshot>((r) => {
            resolveStalePool = r;
          });
        }
        if (poolCalls === 2) {
          return Promise.resolve<AntigravityCatalogSnapshot>({
            cliIdentity: 'agy#pool',
            models: [{ slug: 'error-stale-model', efforts: ['low'] }],
            error: 'transient probe error',
          });
        }
        return Promise.resolve<AntigravityCatalogSnapshot>({
          cliIdentity: 'agy#pool',
          models: [{ slug: 'fresh-pool-model', efforts: ['high'] }],
        });
      }
      slot2Calls += 1;
      if (slot === 2 && slot2Calls === 1) {
        return Promise.resolve<AntigravityCatalogSnapshot>({
          cliIdentity: 'agy#account-2',
          models: [{ slug: 'old-slot2-model', efforts: ['low'] }],
        });
      }
      return Promise.resolve<AntigravityCatalogSnapshot>({
        cliIdentity: 'agy#account-2',
        models: [{ slug: 'relogged-slot2-pro', efforts: ['high'] }],
      });
    });
    (globalThis as { window?: unknown }).window = {
      cyberslots: { antigravityCatalogGet: getCatalog },
    };

    const store = makeStore();

    // 1) 在途期间触发失效：旧请求不写回且后续新请求不合流旧 promise
    const pStale = loadAntigravityCatalogAction({ get: store.get, set: store.set });
    invalidateAntigravityCatalog({ pool: true });
    // 2) 带 error 的响应不被接受，也不清脏标
    await loadAntigravityCatalogAction({ get: store.get, set: store.set });
    expect(store.get().antigravityModels).toEqual([]);
    // 旧请求迟到落地，因代次已过期被彻底丢弃
    resolveStalePool({
      cliIdentity: 'agy#pool',
      models: [{ slug: 'stale-inflight-model', efforts: ['low'] }],
    });
    await pStale;
    expect(store.get().antigravityModels).toEqual([]);
    // 3) 下一次正常响应成功写入
    await loadAntigravityCatalogAction({ get: store.get, set: store.set });
    expect(store.get().antigravityModels.map((m) => m.slug)).toEqual(['fresh-pool-model']);

    // 4) 数字槽 2 缓存后，经 invalidateAntigravityCatalog({ slots: [2] }) 失效可重拉新账号目录
    await loadAntigravityCatalogAction({ get: store.get, set: store.set, slot: 2 });
    expect(store.get().antigravitySlotModels[2]?.map((m) => m.slug)).toEqual(['old-slot2-model']);
    invalidateAntigravityCatalog({ slots: [2] });
    await loadAntigravityCatalogAction({ get: store.get, set: store.set, slot: 2 });
    expect(store.get().antigravitySlotModels[2]?.map((m) => m.slug)).toEqual(['relogged-slot2-pro']);
  });

  it('池级总集与单槽并发拉取互不取消，且先落地的单槽标脏不会被滞后落地的旧池响应误清', async () => {
    let resolvePool1!: (v: AntigravityCatalogSnapshot) => void;
    let resolveSlot2!: (v: AntigravityCatalogSnapshot) => void;
    let poolCalls = 0;
    const getCatalog = vi.fn((_force?: boolean, slot?: number | 'active') => {
      if (slot === undefined) {
        poolCalls += 1;
        if (poolCalls === 1) {
          return new Promise<AntigravityCatalogSnapshot>((r) => {
            resolvePool1 = r;
          });
        }
        return Promise.resolve<AntigravityCatalogSnapshot>({
          cliIdentity: 'agy#pool',
          models: [
            { slug: 'gemini-3-flash', efforts: ['low'] },
            { slug: 'claude-opus-4-6', efforts: ['high'] },
          ],
        });
      }
      return new Promise<AntigravityCatalogSnapshot>((r) => {
        resolveSlot2 = r;
      });
    });
    (globalThis as { window?: unknown }).window = {
      cyberslots: { antigravityCatalogGet: getCatalog },
    };

    const store = makeStore();
    const pPool = loadAntigravityCatalogAction({ get: store.get, set: store.set });
    const pSlot2 = loadAntigravityCatalogAction({ get: store.get, set: store.set, slot: 2 });

    // 单槽 2 先完成并标脏 pool；随后旧 pool 响应带着未含槽 2 的列表落地
    resolveSlot2({
      cliIdentity: 'agy#account-2',
      models: [{ slug: 'claude-opus-4-6', efforts: ['high'] }],
    });
    await pSlot2;
    resolvePool1({
      cliIdentity: 'agy#pool',
      models: [{ slug: 'gemini-3-flash', efforts: ['low'] }],
    });
    await pPool;

    expect(store.get().antigravitySlotModels[2]?.map((m) => m.slug)).toEqual(['claude-opus-4-6']);
    expect(store.get().antigravityModels.map((m) => m.slug)).toEqual(['gemini-3-flash']);

    // 下次打开跨引擎面板时 pool 脏标仍在，必须重拉并拿到含槽 2 的最新总集
    await loadAntigravityCatalogAction({ get: store.get, set: store.set });
    expect(poolCalls).toBe(2);
    expect(store.get().antigravityModels.map((m) => m.slug)).toEqual(['gemini-3-flash', 'claude-opus-4-6']);
  });

  it('Round 4 回归：冷启动在途拉取收到冷→热推送不自取消卡空，首帧权威作废清除同槽降级残留，CLI 路径去重', async () => {
    let pushAccounts!: (snap: AntigravityAccountPoolSnapshot) => void;
    let pushSettings!: (next: AppSettings) => void;
    let resolveColdPool!: (snap: AntigravityCatalogSnapshot) => void;
    let resolveColdSlot3!: (snap: AntigravityCatalogSnapshot) => void;
    let poolCalls = 0;
    let slot3Calls = 0;
    const slot2Calls = vi.fn(() =>
      Promise.resolve<AntigravityCatalogSnapshot>({
        cliIdentity: 'agy#account-2',
        models: [{ slug: 'gemini-4-hydrogen', efforts: ['high'] }],
      }),
    );

    const getCatalog = vi.fn((_force?: boolean, slot?: number | 'active') => {
      if (slot === undefined) {
        poolCalls += 1;
        if (poolCalls === 1) {
          return new Promise<AntigravityCatalogSnapshot>((r) => {
            resolveColdPool = r;
          });
        }
        return Promise.resolve<AntigravityCatalogSnapshot>({
          cliIdentity: 'agy#pool',
          models: [{ slug: 'gemini-4-hydrogen', efforts: ['high'] }],
        });
      }
      if (slot === 3) {
        slot3Calls += 1;
        if (slot3Calls === 1) {
          return new Promise<AntigravityCatalogSnapshot>((r) => {
            resolveColdSlot3 = r;
          });
        }
        return Promise.resolve<AntigravityCatalogSnapshot>({
          cliIdentity: 'agy#account-3',
          models: [{ slug: 'gemini-4-argon', efforts: ['high'] }],
        });
      }
      if (slot === 2) return slot2Calls();
      return Promise.resolve<AntigravityCatalogSnapshot>({
        cliIdentity: 'agy#active',
        models: [{ slug: 'gemini-4-hydrogen', efforts: ['high'] }],
      });
    });

    const baseSettings = {
      antigravityCliPath: '/usr/bin/agy-v1',
      browserUse: { enabled: false },
      computerUse: false,
    } as unknown as AppSettings;
    const sessionSlot2 = {
      id: 's-slot2',
      engine: 'antigravity',
      antigravityAccountSlot: 2,
      modelId: 'claude-opus-4-6',
      cwd: '/tmp',
      title: 'slot2',
      createdAt: 1,
      updatedAt: 1,
      permissionMode: 'default',
      status: 'idle',
    } as SessionMeta;

    const cyberslotsBase: Record<string, unknown> = {
      sessionList: vi.fn(async () => [sessionSlot2]),
      settingsGet: vi.fn(async () => baseSettings),
      outboxLoad: vi.fn(async () => ({})),
      openersDetect: vi.fn(async () => ({})),
      engineConfigsGet: vi.fn(async () => ({
        codex: {},
        kimi: {},
        claude: {},
        antigravity: { installed: true },
      })),
      antigravityCatalogGet: getCatalog,
      onSettingsChanged: vi.fn((cb: (next: AppSettings) => void) => {
        pushSettings = cb;
        return () => undefined;
      }),
      onAntigravityAccountsUpdated: vi.fn((cb: (snap: AntigravityAccountPoolSnapshot) => void) => {
        pushAccounts = cb;
        return () => undefined;
      }),
      compatAuditGet: vi.fn(async () => ({ entries: [] })),
      engineCliVersionsGet: vi.fn(async () => ({})),
    };
    (globalThis as { window?: unknown }).window = {
      cyberslots: new Proxy(cyberslotsBase, {
        get(target, prop) {
          if (prop in target) return target[prop as string];
          if (typeof prop === 'string' && prop.startsWith('on')) return () => () => undefined;
          return vi.fn(async () => undefined);
        },
      }),
    };

    let state = {
      sessions: [sessionSlot2],
      activeSessionId: sessionSlot2.id,
      settings: baseSettings,
      antigravityModels: [],
      antigravitySlotModels: {
        2: [
          { slug: 'claude-opus-4-6', efforts: ['high'] },
          { slug: 'gemini-4-hydrogen', efforts: ['high'] },
        ],
      },
      antigravityActiveSlotModels: [],
      ui: {
        [sessionSlot2.id]: {
          models: { current: 'claude-opus-4-6', available: ['claude-opus-4-6', 'gemini-4-hydrogen'] },
          thinking: { current: 'high', available: ['low', 'high', 'xhigh'] },
        },
      },
      refreshWorktreePending: vi.fn(async () => undefined),
      loadCron: vi.fn(async () => undefined),
      loadCronRuns: vi.fn(async () => undefined),
      loadRaces: vi.fn(async () => undefined),
      loadOpencodeCatalog: vi.fn(async () => undefined),
      loadOpencodeIntegrations: vi.fn(async () => undefined),
      loadOmpCatalog: vi.fn(async () => undefined),
      loadDshCatalog: vi.fn(async () => undefined),
      loadPiCatalog: vi.fn(async () => undefined),
      selectSession: vi.fn(async () => undefined),
      hydrateActiveSessionHistory: vi.fn(async () => undefined),
    } as unknown as ChatState;

    const get = () => state;
    const set = (
      patch: Partial<ChatState> | ((cur: ChatState) => Partial<ChatState>),
    ) => {
      const next = typeof patch === 'function' ? patch(state) : patch;
      state = { ...state, ...next };
    };
    const actions = createChatCatalogInitActions(set as never, get, (() => () => undefined) as never);
    state = { ...state, ...actions };
    await actions.init();
    // 复原预设缓存（模拟冷启动从磁盘预热过 slot 2 的 Pro 模型 + 会话运行时）
    set({
      sessions: [sessionSlot2],
      activeSessionId: sessionSlot2.id,
      antigravityModels: [],
      antigravitySlotModels: {
        2: [
          { slug: 'claude-opus-4-6', efforts: ['high'] },
          { slug: 'gemini-4-hydrogen', efforts: ['high'] },
        ],
      },
      ui: {
        [sessionSlot2.id]: {
          models: { current: 'claude-opus-4-6', available: ['claude-opus-4-6', 'gemini-4-hydrogen'] },
          thinking: { current: 'high', available: ['low', 'high', 'xhigh'] },
        },
      } as ChatState['ui'],
    });

    // 1) P1-3: 首帧（isFirst === true）收到主进程权威作废推送（slot 2 Pro→Free 降级，catalogModels 已清空）
    pushAccounts({
      activeSlot: 1,
      queriedAt: Date.now(),
      revision: 1,
      invalidatedCatalogScopes: [2],
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'u1@x.com' },
        { slot: 2, isolated: true, configured: true, status: 'ready', email: 'u2@x.com' },
        { slot: 3, isolated: true, configured: true, status: 'ready', email: 'u3@x.com' },
      ],
    });
    // 同步立即清掉旧 Pro 运行时列表与思考档
    expect(state.ui[sessionSlot2.id]?.models.available).toEqual([]);
    expect(state.ui[sessionSlot2.id]?.thinking).toBeUndefined();
    await Promise.resolve();
    await Promise.resolve();
    // 活跃槽 2 自动重载回新的 Free 目录
    expect(slot2Calls).toHaveBeenCalledTimes(1);
    expect(state.antigravitySlotModels[2]?.map((m) => m.slug)).toEqual(['gemini-4-hydrogen']);

    // 2) P1-2: 冷池（antigravityModels === []）与非活跃单槽 3 同时在途探测期间，主进程推冷→热 catalogModels 更新
    const pColdPool = state.loadAntigravityCatalog(false);
    const pColdSlot3 = state.loadAntigravityCatalog(false, 3);
    expect(listInflightAntigravityCatalogTargets()).toEqual({ pool: true, active: false, slots: [3] });

    pushAccounts({
      activeSlot: 1,
      queriedAt: Date.now() + 100,
      revision: 2,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          email: 'u1@x.com',
          catalogModels: ['gemini-4-hydrogen'],
        },
        {
          slot: 2,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'u2@x.com',
          catalogModels: ['gemini-4-hydrogen'],
        },
        {
          slot: 3,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'u3@x.com',
          catalogModels: ['gemini-4-argon'],
        },
      ],
    });
    // 放行旧在途探测（其响应已被代次取消，但自动重拉的新请求已命中主进程缓存）
    resolveColdPool({ cliIdentity: 'agy#pool', models: [{ slug: 'stale-cold', efforts: ['low'] }] });
    resolveColdSlot3({ cliIdentity: 'agy#account-3', models: [{ slug: 'stale-slot3', efforts: ['low'] }] });
    await Promise.all([pColdPool, pColdSlot3]);
    await Promise.resolve();
    await Promise.resolve();

    expect(poolCalls).toBe(2);
    expect(slot3Calls).toBe(2);
    expect(state.antigravityModels.map((m) => m.slug)).toEqual(['gemini-4-hydrogen']);
    expect(state.antigravitySlotModels[3]?.map((m) => m.slug)).toEqual(['gemini-4-argon']);
    expect(listInflightAntigravityCatalogTargets()).toEqual({ pool: false, active: false, slots: [] });

    // 3) P2-1 / 去重：onSettingsChanged 与 saveSettings 先后触发同一 antigravityCliPath 时仅作废并重载一次
    const poolCallsBeforeCli = poolCalls;
    const slot2CallsBeforeCli = slot2Calls.mock.calls.length;
    pushSettings({ ...baseSettings, antigravityCliPath: '/usr/bin/agy-v2' });
    syncAntigravityCliPathChanged('/usr/bin/agy-v2', get, set);
    await Promise.resolve();
    await Promise.resolve();
    expect(poolCalls).toBe(poolCallsBeforeCli + 1);
    expect(slot2Calls.mock.calls.length).toBe(slot2CallsBeforeCli + 1);
  });
});
