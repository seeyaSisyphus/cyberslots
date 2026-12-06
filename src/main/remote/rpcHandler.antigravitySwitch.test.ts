/**
 * session.switchAntigravityAccount RPC 回归测试：
 * - 非法槽位返回 -32602，业务拒收（如 busy）透传 RemoteError(4000) 不掩码；
 * - 切号成功后向远端推送 session.updated（含新 antigravityAccountSlot）；
 * - 按新绑定槽位水合 Antigravity 模型目录与思考深度，更新 fallback 并推 session.runtime。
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

const { hydrateAntigravityAccountCatalog, mockPool, realAgyAccounts } = vi.hoisted(() => ({
  hydrateAntigravityAccountCatalog: vi.fn(),
  realAgyAccounts: {
    hydrate: undefined as
      | typeof import('./antigravityAccounts').hydrateAntigravityAccountCatalog
      | undefined,
    accountFor: undefined as
      | typeof import('./antigravityAccounts').antigravityAccountFor
      | undefined,
  },
  mockPool: {
    activeSlot: 1 as number,
    isSlotUsable: vi.fn((slot: number) => slot === 2),
    hasRestrictedSlot: vi.fn(() => false),
    pickUsableSlot: vi.fn(() => 2),
    account: vi.fn((slot: number) => ({
      slot,
      catalogKey: `/fake/agy#account-${slot}`,
      credentialIsolated: true,
    })),
    queryAll: vi.fn(async () => ({ activeSlot: 1, accounts: [], queriedAt: 1, refreshing: true, refreshingSlots: [2, 1] })),
    refreshSlot: vi.fn(async (slot: number) => ({ activeSlot: 1, accounts: [], queriedAt: 1, refreshing: true, refreshingSlots: [slot] })),
  },
}));
vi.mock('../providers/antigravity/accountPool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../providers/antigravity/accountPool')>();
  return {
    ...actual,
    antigravityAccountPool: vi.fn(() => mockPool),
  };
});
vi.mock('./antigravityAccounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./antigravityAccounts')>();
  realAgyAccounts.hydrate = actual.hydrateAntigravityAccountCatalog;
  realAgyAccounts.accountFor = actual.antigravityAccountFor;
  return {
    ...actual,
    hydrateAntigravityAccountCatalog,
  };
});
vi.mock('../engine/engineCatalogFacade', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/engineCatalogFacade')>();
  return {
    ...actual,
    loadEngineConfigsSnap: vi.fn(async () => ({
      kimi: { exists: true, providers: [] },
      codex: { exists: true },
      opencode: { installed: true },
      omp: { installed: true },
      claude: { installed: true },
      dsh: { installed: false },
      pi: { installed: false },
    })),
  };
});

import type { AppSettings, SessionMeta } from '@shared/types';
import { selectRuntimeView } from '@shared/sessionRuntimeSelect';
import { RemoteCatalogFallbacks } from './remoteCatalogFallbacks';
import { RemoteError } from './deviceRegistry';
import { RpcHandler } from './rpcHandler';

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's-agy-rpc',
    engine: 'antigravity',
    title: 'agy-rpc',
    cwd: '/tmp/ws',
    chatMode: 'chat',
    modelId: 'gemini-4-hydrogen',
    antigravityAccountSlot: 1,
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  };
}

function makeHarness(switchImpl: (sessionId: string, slot: number) => Promise<SessionMeta>) {
  let currentMeta = makeMeta();
  const push = vi.fn();
  const pushRuntimeFor = vi.fn();
  const setThinkingFallback = vi.fn();
  const setModelLabels = vi.fn();
  const setModelFallback = vi.fn();
  const switchAntigravityAccount = vi.fn(async (sessionId: string, slot: number) => {
    const next = await switchImpl(sessionId, slot);
    currentMeta = next;
    return next;
  });

  const handler = new RpcHandler({
    settings: {
      get: () =>
        ({
          language: 'zh',
          antigravityCliPath: '/fake/agy',
          engineOrder: ['antigravity', 'codex', 'kimi'],
          remote: { enabled: true },
        }) as unknown as AppSettings,
    } as never,
    sessions: {
      list: () => [currentMeta],
      metaOf: (sid: string) => (sid === currentMeta.id ? currentMeta : undefined),
      isUndoing: () => false,
      engineEffortsFor: vi.fn(async () => undefined),
      switchAntigravityAccount,
    } as never,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: {
      push,
      pushRuntimeFor,
      setThinkingFallback,
      setModelLabels,
      setModelFallback,
    } as never,
    webPush: {} as never,
  } as never);

  return {
    handler,
    push,
    pushRuntimeFor,
    setThinkingFallback,
    setModelLabels,
    setModelFallback,
    switchAntigravityAccount,
  };
}

describe('RpcHandler · session.switchAntigravityAccount', () => {
  it('切号成功推送 session.updated、按目标槽位水合目录并推送 runtime', async () => {
    hydrateAntigravityAccountCatalog.mockResolvedValueOnce({
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      catalog: [
        { slug: 'gemini-4-hydrogen', displayName: 'Hydrogen Pro' },
        { slug: 'claude-opus-4-6', displayName: 'Claude Opus' },
      ],
    });
    const h = makeHarness(async (_sid, slot) => makeMeta({ antigravityAccountSlot: slot, updatedAt: 2 }));

    const res = await h.handler.handle(
      'session.switchAntigravityAccount',
      { sessionId: 's-agy-rpc', slot: 3 },
      { connId: 'conn-1', deviceId: 'dev-1', deviceName: 'Phone' },
    );

    expect(res).toMatchObject({ session: { id: 's-agy-rpc', antigravityAccountSlot: 3 } });
    expect(h.switchAntigravityAccount).toHaveBeenCalledWith('s-agy-rpc', 3);
    expect(h.push).toHaveBeenCalledWith(
      'session.updated',
      expect.objectContaining({ id: 's-agy-rpc', antigravityAccountSlot: 3 }),
    );
    expect(hydrateAntigravityAccountCatalog).toHaveBeenCalledWith(
      '/fake/agy',
      3,
      'gemini-4-hydrogen',
      expect.any(Function),
      expect.any(Function),
    );
    expect(h.setThinkingFallback).toHaveBeenCalledWith('antigravity', 'gemini-4-hydrogen', ['low', 'high'], 'high', 3);
    expect(h.setModelLabels).toHaveBeenCalledWith(
      'antigravity',
      {
        'gemini-4-hydrogen': 'Hydrogen Pro',
        'claude-opus-4-6': 'Claude Opus',
      },
      3,
    );
    expect(h.setModelFallback).toHaveBeenCalledWith('antigravity', ['gemini-4-hydrogen', 'claude-opus-4-6'], 3);
    expect(h.pushRuntimeFor).toHaveBeenCalledWith('s-agy-rpc');
  });

  it('双槽冷恢复隔离：手机端交替打开 Pro 槽 2 与 Free 槽 1 冷会话时互不覆盖、且各自水合精准单槽目录', async () => {
    const fallbacks = new RemoteCatalogFallbacks();
    const metaSlot1 = makeMeta({ id: 's-slot-1', antigravityAccountSlot: 1, modelId: 'gemini-3-flash', status: 'closed' });
    const metaSlot2 = makeMeta({ id: 's-slot-2', antigravityAccountSlot: 2, modelId: 'gemini-3-flash', status: 'closed' });
    const metas = [metaSlot1, metaSlot2];

    hydrateAntigravityAccountCatalog.mockImplementation(async (_cli, slot) => {
      if (slot === 2) {
        return {
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
          catalog: [
            { slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash' },
            { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
          ],
        };
      }
      return {
        efforts: ['low'],
        defaultEffort: 'low',
        catalog: [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash' }],
      };
    });

    const handler = new RpcHandler({
      settings: {
        get: () =>
          ({
            language: 'zh',
            antigravityCliPath: '/fake/agy',
            engineOrder: ['antigravity'],
            remote: { enabled: true },
          }) as unknown as AppSettings,
      } as never,
      sessions: {
        list: () => metas,
        metaOf: (sid: string) => metas.find((m) => m.id === sid),
        isUndoing: () => false,
        engineEffortsFor: vi.fn(async () => undefined),
      } as never,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: {
        buildRuntimeView: (m: SessionMeta) =>
          selectRuntimeView(
            {},
            {
              meta: m,
              hiddenSlugs: [],
              fallbackModels: fallbacks.getModels(m.engine, m.antigravityAccountSlot),
              catalogLabels: fallbacks.getLabels(m.engine, m.antigravityAccountSlot),
              resolveThinkingFallback: (modelId) =>
                fallbacks.getThinking(m.engine, modelId, m.modelId, m.antigravityAccountSlot),
            },
          ),
        setThinkingFallback: (e: string, mId: string, ef: string[], def?: string, slot?: number | 'active') =>
          fallbacks.setThinking(e, mId, ef, def, slot),
        setModelLabels: (e: 'antigravity', labels: Record<string, string>, slot?: number | 'active') =>
          fallbacks.setLabels(e, labels, slot),
        setModelFallback: (e: 'antigravity', models: string[], slot?: number | 'active') =>
          fallbacks.setModels(e, models, slot),
        hasCatalogFallback: (e: 'antigravity', slot?: number | 'active') => fallbacks.hasCatalog(e, slot),
        push: vi.fn(),
        pushRuntimeFor: vi.fn(),
      } as never,
      webPush: {} as never,
    } as never);

    const ctx = { connId: 'conn-1', deviceId: 'dev-1', deviceName: 'Phone' };
    // 1) 先打开 Pro 槽 2 冷会话
    const rt2 = (await handler.handle('session.getRuntime', { sessionId: 's-slot-2' }, ctx)) as {
      models: { available: string[] };
      thinking?: { available: string[] };
    };
    expect(rt2.models.available).toEqual(['gemini-3-flash', 'claude-opus-4-6']);
    expect(rt2.thinking?.available).toEqual(['low', 'medium', 'high', 'xhigh']);

    // 2) 再打开 Free 槽 1 冷会话：必须触发槽 1 水合，严禁泄露槽 2 的 claude-opus-4-6 与 xhigh
    const rt1 = (await handler.handle('session.getRuntime', { sessionId: 's-slot-1' }, ctx)) as {
      models: { available: string[] };
      thinking?: { available: string[] };
    };
    expect(rt1.models.available).toEqual(['gemini-3-flash']);
    expect(rt1.thinking?.available).toEqual(['low']);

    // 3) 切回 Pro 槽 2：依然保持 Pro 槽 2 的完整单槽目录
    const rt2Again = (await handler.handle('session.getRuntime', { sessionId: 's-slot-2' }, ctx)) as {
      models: { available: string[] };
      thinking?: { available: string[] };
    };
    expect(rt2Again.models.available).toEqual(['gemini-3-flash', 'claude-opus-4-6']);
    expect(rt2Again.thinking?.available).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('非法槽位报错 -32602；业务拒收透传 RemoteError(4000)', async () => {
    const h = makeHarness(async () => {
      throw new Error('当前对话有回合进行中');
    });

    await expect(
      h.handler.handle(
        'session.switchAntigravityAccount',
        { sessionId: 's-agy-rpc', slot: 'bad' },
        { connId: 'conn-1', deviceId: 'dev-1', deviceName: 'Phone' },
      ),
    ).rejects.toMatchObject({ code: -32602 });

    try {
      await h.handler.handle(
        'session.switchAntigravityAccount',
        { sessionId: 's-agy-rpc', slot: 3 },
        { connId: 'conn-1', deviceId: 'dev-1', deviceName: 'Phone' },
      );
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).toBeInstanceOf(RemoteError);
      expect((err as RemoteError).code).toBe(4000);
      expect((err as RemoteError).message).toContain('当前对话有回合进行中');
    }
  });

  it('antigravity.accounts 透传 prioritySlot 非阻塞查询，antigravity.accountRefresh 支持单槽刷新并校验参数', async () => {
    const h = makeHarness(async (_sid, slot) => makeMeta({ antigravityAccountSlot: slot }));
    const ctx = { connId: 'conn-1', deviceId: 'dev-1', deviceName: 'Phone' };

    const allRes = await h.handler.handle('antigravity.accounts', { refresh: true, prioritySlot: 2 }, ctx);
    expect(mockPool.queryAll).toHaveBeenCalledWith(true, false, { prioritySlot: 2 });
    expect(allRes).toMatchObject({ refreshing: true, refreshingSlots: [2, 1] });

    const singleRes = await h.handler.handle('antigravity.accountRefresh', { slot: 3 }, ctx);
    expect(mockPool.refreshSlot).toHaveBeenCalledWith(3);
    expect(singleRes).toMatchObject({ refreshing: true, refreshingSlots: [3] });

    await expect(h.handler.handle('antigravity.accountRefresh', { slot: 'bad' }, ctx)).rejects.toMatchObject({
      code: -32602,
    });
  });

  it('真实 hydrateAntigravityAccountCatalog 与 antigravityAccountFor 显式绑槽不可用时绝不重定向他槽；RemoteCatalogFallbacks 仅兜底展示名不混入可选模型', async () => {
    // 1) 显式 slot=1 不可用、槽 2 可用：antigravityAccountFor 严格绑定槽 1，hydrate 直接返回空且绝不查槽 2
    mockPool.isSlotUsable.mockImplementation((slot: number) => slot === 2);
    mockPool.hasRestrictedSlot.mockReturnValue(false);
    mockPool.pickUsableSlot.mockClear();

    const boundAcc = realAgyAccounts.accountFor!('/fake/agy', 1);
    expect(boundAcc.slot).toBe(1);
    expect(mockPool.pickUsableSlot).not.toHaveBeenCalled();

    const effortSpy = vi.fn(async () => ({ efforts: ['high'], defaultEffort: 'high' }));
    const hydrated = await realAgyAccounts.hydrate!(
      '/fake/agy',
      1,
      'claude-opus-4-6',
      async (p) => p,
      effortSpy,
    );
    expect(hydrated).toEqual({});
    expect(effortSpy).not.toHaveBeenCalled();

    // 2) 403 全池熔断下，即使未指定 slot（'active'）也绝不借道 pickUsableSlot 跨槽，且 hydrate 对不可用 active 槽直接返回空
    mockPool.hasRestrictedSlot.mockReturnValue(true);
    const restrictedActive = realAgyAccounts.accountFor!('/fake/agy', undefined);
    expect(restrictedActive.slot).toBe(1);
    expect(mockPool.pickUsableSlot).not.toHaveBeenCalled();
    const restrictedHydrated = await realAgyAccounts.hydrate!(
      '/fake/agy',
      undefined,
      'claude-opus-4-6',
      async (p) => p,
      effortSpy,
    );
    expect(restrictedHydrated).toEqual({});
    expect(effortSpy).not.toHaveBeenCalled();

    // 3) RemoteCatalogFallbacks：展示名元数据可跨槽兜底，但可选模型与思考档严格按单槽隔离
    const fallbacks = new RemoteCatalogFallbacks();
    fallbacks.setModels('antigravity', ['gemini-3-flash'], 1);
    fallbacks.setLabels('antigravity', { 'gemini-3-flash': 'Gemini 3 Flash' }, 1);
    fallbacks.setThinking('antigravity', 'gemini-3-flash', ['low'], 'low', 1);
    fallbacks.setModels('antigravity', ['gemini-3-flash', 'claude-opus-4-6'], 2);
    fallbacks.setLabels('antigravity', { 'gemini-3-flash': 'Gemini 3 Flash (Pro)', 'claude-opus-4-6': 'Claude Opus 4.6' }, 2);
    fallbacks.setThinking('antigravity', 'gemini-3-flash', ['low', 'high', 'xhigh'], 'high', 2);

    expect(fallbacks.getModels('antigravity', 1)).toEqual(['gemini-3-flash']);
    expect(fallbacks.getThinking('antigravity', 'gemini-3-flash', 'gemini-3-flash', 1)?.efforts).toEqual(['low']);
    expect(fallbacks.getLabels('antigravity', 1)).toEqual({
      'gemini-3-flash': 'Gemini 3 Flash',
      'claude-opus-4-6': 'Claude Opus 4.6',
    });
  });

  it('在途水合期间账号池失效（catalogEpoch 递增）时丢弃陈旧 Pro 回写，绝不污染新桶', async () => {
    let resolveHydrate!: (v: {
      efforts?: string[];
      defaultEffort?: string;
      catalog?: ReadonlyArray<{ slug: string; displayName?: string }>;
    }) => void;
    hydrateAntigravityAccountCatalog.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveHydrate = r;
        }),
    );

    const fallbacks = new RemoteCatalogFallbacks();
    let epoch = 1;
    const meta = makeMeta({ id: 's-epoch-race', antigravityAccountSlot: undefined, modelId: 'gemini-3-flash', status: 'closed' });
    const handler = new RpcHandler({
      settings: {
        get: () =>
          ({
            language: 'zh',
            antigravityCliPath: '/fake/agy',
            engineOrder: ['antigravity'],
            remote: { enabled: true },
          }) as unknown as AppSettings,
      } as never,
      sessions: {
        list: () => [meta],
        metaOf: (sid: string) => (sid === meta.id ? meta : undefined),
        isUndoing: () => false,
        engineEffortsFor: vi.fn(async () => undefined),
      } as never,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: {
        buildRuntimeView: (m: SessionMeta) =>
          selectRuntimeView(
            {},
            {
              meta: m,
              hiddenSlugs: [],
              fallbackModels: fallbacks.getModels(m.engine, m.antigravityAccountSlot),
              catalogLabels: fallbacks.getLabels(m.engine, m.antigravityAccountSlot),
              resolveThinkingFallback: (modelId) =>
                fallbacks.getThinking(m.engine, modelId, m.modelId, m.antigravityAccountSlot),
            },
          ),
        antigravityCatalogEpoch: () => epoch,
        setThinkingFallback: (e: string, mId: string, ef: string[], def?: string, slot?: number | 'active') =>
          fallbacks.setThinking(e, mId, ef, def, slot),
        setModelLabels: (e: 'antigravity', labels: Record<string, string>, slot?: number | 'active') =>
          fallbacks.setLabels(e, labels, slot),
        setModelFallback: (e: 'antigravity', models: string[], slot?: number | 'active') =>
          fallbacks.setModels(e, models, slot),
        hasCatalogFallback: (e: 'antigravity', slot?: number | 'active') => fallbacks.hasCatalog(e, slot),
        push: vi.fn(),
        pushRuntimeFor: vi.fn(),
      } as never,
      webPush: {} as never,
    } as never);

    const req = handler.handle(
      'session.getRuntime',
      { sessionId: 's-epoch-race' },
      { connId: 'conn-1', deviceId: 'dev-1', deviceName: 'Phone' },
    );
    await new Promise((r) => setTimeout(r, 10));
    // 水合在途期间账号池切换并清缓存 → epoch 递增
    epoch += 1;
    resolveHydrate({
      efforts: ['low', 'high', 'xhigh'],
      defaultEffort: 'xhigh',
      catalog: [
        { slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash' },
        { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
      ],
    });
    await req;
    // 旧水合结果已被代次守卫彻底丢弃，antigravity#active 未被污染
    expect(fallbacks.getModels('antigravity', 'active')).toBeUndefined();
    expect(fallbacks.getThinking('antigravity', 'gemini-3-flash', 'gemini-3-flash', 'active')).toBeUndefined();
  });

  it('桌面端触发 session.meta(antigravityAccountSlot) 时调用 hydrateAntigravitySlotRuntime 触发冷槽水合', async () => {
    const { ingestRemoteEnvelopeImpl } = await import('./remoteProjectionHelpers');
    const meta = makeMeta({ id: 's-slot-switch', antigravityAccountSlot: 2, modelId: 'gemini-3-flash' });
    const pushRuntime = vi.fn();
    const hydrateAntigravitySlotRuntime = vi.fn();
    ingestRemoteEnvelopeImpl(
      {
        envelopeCursors: new Map(),
        runtimeCache: new Map(),
        runtimeCacheEngine: new Map(),
        streamBuffers: new Map(),
        tracker: { clearSession: () => [], clearPlanDocument: () => undefined } as never,
        notifications: { markReadForRequest: vi.fn() },
        taskProgress: { onTurnEnded: vi.fn(), noteActivityInvalidate: vi.fn(), noteToolUpsert: vi.fn() },
        metaOf: () => meta,
        runtimeFor: () => ({}),
        invalidateRuntime: vi.fn(),
        markUpdated: vi.fn(),
        pushRuntime,
        hydrateAntigravitySlotRuntime,
        push: vi.fn(),
        nextRuntimeSeq: () => ({ producerEpoch: 1, runtimeSeq: 1 }),
        flushStream: vi.fn(),
        scheduleTurnEnded: vi.fn(),
        noteStreamDivider: vi.fn(),
        noteStreamDelta: vi.fn(),
        noteToolDivider: vi.fn(),
        dispatchApprovalPush: vi.fn(),
      },
      {
        sessionId: 's-slot-switch',
        producerEpoch: 1,
        seq: 1,
        ts: 1,
        event: { type: 'session.meta', patch: { antigravityAccountSlot: 2 } },
      },
    );
    expect(pushRuntime).toHaveBeenCalledWith(meta);
    expect(hydrateAntigravitySlotRuntime).toHaveBeenCalledWith(meta);
  });

  it('RemoteCatalogFallbacks 分作用域代次隔离、diffAntigravityPoolRemoteInvalidations 忽略冷→热首次补齐，且水合全模型思考档并推同槽全部受观测会话', async () => {
    const { RemoteCatalogFallbacks } = await import('./remoteCatalogFallbacks');
    const {
      diffAntigravityPoolRemoteInvalidations,
      scheduleRemoteAntigravitySlotHydrate,
    } = await import('./antigravityAccounts');

    // 1) 作用域代次隔离：清槽 2 不推进槽 1 代次；清 active 不推进数值槽；全局清推进全部作用域
    const fb = new RemoteCatalogFallbacks();
    const s1Before = fb.antigravityEpoch(1);
    const s2Before = fb.antigravityEpoch(2);
    const actBefore = fb.antigravityEpoch('active');
    fb.clearAntigravity(2);
    expect(fb.antigravityEpoch(1)).toBe(s1Before);
    expect(fb.antigravityEpoch(2)).toBeGreaterThan(s2Before);
    expect(fb.antigravityEpoch('active')).toBeGreaterThan(actBefore);
    const s2After2 = fb.antigravityEpoch(2);
    fb.clearAntigravity('active');
    expect(fb.antigravityEpoch(1)).toBe(s1Before);
    expect(fb.antigravityEpoch(2)).toBe(s2After2);
    fb.clearAntigravity();
    expect(fb.antigravityEpoch(1)).toBeGreaterThan(s1Before);
    expect(fb.antigravityEpoch(2)).toBeGreaterThan(s2After2);

    // 2) 冷→热首次补齐 email/tier/catalogModels 不触发远端清缓存；降级/换人/切默认槽精确命中受影响作用域
    const coldPool = {
      activeSlot: 1,
      multiAccountSupported: true,
      queriedAt: 1,
      refreshing: false,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'unknown' as const },
        { slot: 2, isolated: true, configured: true, status: 'ready' as const, email: 'pro@a.com', tier: { id: 'g1-pro-tier' }, catalogModels: ['gemini-3-flash', 'claude-opus-4-6'] },
      ],
    };
    const warmedSlot1 = {
      ...coldPool,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready' as const, email: 'free@a.com', tier: { id: 'free-tier' }, catalogModels: ['gemini-3-flash'] },
        coldPool.accounts[1]!,
      ],
    };
    expect(diffAntigravityPoolRemoteInvalidations(coldPool, warmedSlot1)).toEqual([]);
    const downgradedSlot2 = {
      ...warmedSlot1,
      accounts: [
        warmedSlot1.accounts[0]!,
        { slot: 2, isolated: true, configured: true, status: 'ready' as const, email: 'pro@a.com' },
      ],
    };
    expect(diffAntigravityPoolRemoteInvalidations(warmedSlot1, downgradedSlot2)).toEqual([2]);
    expect(
      diffAntigravityPoolRemoteInvalidations(warmedSlot1, { ...warmedSlot1, activeSlot: 2 }),
    ).toEqual(['active']);
    expect(
      diffAntigravityPoolRemoteInvalidations(warmedSlot1, { ...warmedSlot1, cliMissing: true }),
    ).toBe('all');

    // 3) scheduleRemoteAntigravitySlotHydrate 缓存目录中全部模型的思考档，并经 pushRuntimeForScope 补推同槽全部受观测会话
    hydrateAntigravityAccountCatalog.mockResolvedValueOnce({
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      catalog: [
        { slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low', 'high'], defaultEffort: 'high' },
        { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
      ],
    });
    const fb2 = new RemoteCatalogFallbacks();
    const pushRuntimeForScope = vi.fn();
    const hydrating = new Set<string>();
    const metaA = makeMeta({ id: 's-sib-a', antigravityAccountSlot: 2, modelId: 'gemini-3-flash' });
    scheduleRemoteAntigravitySlotHydrate(
      {
        hasAuthedClient: () => true,
        hasCatalog: (e, scope) => fb2.hasCatalog(e, scope),
        catalogEpoch: (scope) => fb2.antigravityEpoch(scope),
        cliPath: () => undefined,
        engineEffortsFor: async () => undefined,
        metaOf: () => metaA,
        setThinkingFallback: (e, mId, ef, def, scope) => fb2.setThinking(e, mId, ef, def, scope),
        setModelLabels: (e, labels, scope) => fb2.setLabels(e, labels, scope),
        setModelFallback: (e, models, scope) => fb2.setModels(e, models, scope),
        pushRuntime: vi.fn(),
        pushRuntimeForScope,
        hydrate: hydrateAntigravityAccountCatalog,
        hydrating,
      },
      metaA,
    );
    await vi.waitFor(() => expect(pushRuntimeForScope).toHaveBeenCalledTimes(1));
    expect(pushRuntimeForScope).toHaveBeenCalledWith('antigravity', 2, 's-sib-a');
    expect(fb2.getThinking('antigravity', 'gemini-3-flash', 'gemini-3-flash', 2)).toEqual({
      efforts: ['low', 'high'],
      defaultEffort: 'high',
    });
    expect(fb2.getThinking('antigravity', 'claude-opus-4-6', 'claude-opus-4-6', 2)).toEqual({
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
    });
  });

  it('Round 3 回归：clearRemoteAntigravityRuntimeModels 按槽清除同槽重登/降级 runtimeCache 残留；sessionForkToEngine 原地切引擎仍水合与推送 runtime', async () => {
    const { clearRemoteAntigravityRuntimeModels } = await import('./antigravityAccounts');
    const { sessionForkToEngine } = await import('./rpcSessionControlHandlers');

    // 1) 同槽降级/重登清 runtimeCache：槽 2 与未绑槽被清，槽 1 保留，非 models/thinking 字段保留
    const m1 = makeMeta({ id: 's-slot1', antigravityAccountSlot: 1 });
    const m2 = makeMeta({ id: 's-slot2', antigravityAccountSlot: 2 });
    const mAct = makeMeta({ id: 's-active', antigravityAccountSlot: undefined });
    const runtimeCache = new Map([
      ['s-slot1', { models: { current: 'm-pro', available: ['m-pro'] }, thinking: { current: 'xhigh', available: ['xhigh'] }, busy: false }],
      ['s-slot2', { models: { current: 'm-pro', available: ['m-pro'] }, thinking: { current: 'xhigh', available: ['xhigh'] }, busy: false }],
      ['s-active', { models: { current: 'm-pro', available: ['m-pro'] }, thinking: { current: 'xhigh', available: ['xhigh'] }, busy: false }],
    ]);
    clearRemoteAntigravityRuntimeModels(runtimeCache, [m1, m2, mAct], 2);
    expect(runtimeCache.get('s-slot1')?.models).toBeDefined();
    expect(runtimeCache.get('s-slot1')?.thinking).toBeDefined();
    expect(runtimeCache.get('s-slot2')?.models).toBeUndefined();
    expect(runtimeCache.get('s-slot2')?.thinking).toBeUndefined();
    expect(runtimeCache.get('s-slot2')?.busy).toBe(false);
    expect(runtimeCache.get('s-active')?.models).toBeUndefined();
    expect(runtimeCache.get('s-active')?.thinking).toBeUndefined();

    // 2) sessionForkToEngine 原地切引擎（switchEmptySessionInPlace 原地改写 meta.engine）仍触发 invalidateRuntime / hydrateEngineCatalog / pushRuntime
    const liveMeta = makeMeta({ id: 's-empty-inplace', engine: 'claude', antigravityAccountSlot: undefined });
    const invalidateRuntime = vi.fn();
    const hydrateEngineCatalog = vi.fn(async () => undefined);
    const pushRuntime = vi.fn();
    const forkToEngine = vi.fn(async () => {
      // 模拟 switchEmptySessionInPlace 原地改写同一 meta 对象
      liveMeta.engine = 'antigravity';
      liveMeta.modelId = 'gemini-3-flash';
      return liveMeta;
    });
    const res = await sessionForkToEngine(
      {
        deps: {
          sessions: {
            list: () => [liveMeta],
            metaOf: () => liveMeta,
            isUndoing: () => false,
            warmUp: vi.fn(async () => undefined),
            notifyMetasChanged: vi.fn(),
          },
          service: { invalidateRuntime },
        },
        apps: { sessionDispatch: { forkToEngine } },
        engineList: vi.fn(async () => [{ id: 'antigravity', label: 'Antigravity', available: true }]),
        hydrateEngineCatalog,
        pushRuntime,
      } as never,
      { sessionId: 's-empty-inplace', engineId: 'antigravity' },
    );
    expect(res.inPlace).toBe(true);
    expect(invalidateRuntime).toHaveBeenCalledWith('s-empty-inplace');
    expect(hydrateEngineCatalog).toHaveBeenCalledWith(liveMeta);
    expect(pushRuntime).toHaveBeenCalledWith('s-empty-inplace');
  });
});
