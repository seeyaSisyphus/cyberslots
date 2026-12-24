/**
 * Sidechat 转正（promoteSidechat）全维度回归测试：
 *  - 全 8 引擎强制 seedOnly，绝不调用 ensureRuntime / fork() / forkSource()；
 *  - 保留原只读 sidechat 不关闭，新会话挂到宿主 parentId 下（宿主当前标题，循环去重前缀）；
 *  - 宿主缺失拒绝 (not-found)，宿主已归档允许；非 sidechat 拒绝 (invalid-params)；
 *  - 忙态（running / awaiting / starting / compacting / undoing / closing / handovering / providerHandovering / worktreeOpBlocking）拒绝 (busy)；
 *  - 空 sidechat（history.length <= forkSeedCount）拒绝 (invalid-params)；
 *  - worktree 独立 forkFrom + markOwnership，且后半段失败回滚清理检出与会话；
 *  - opId 幂等恢复 + 同 sidechat 单飞并发去重 + 跨会话 opId 冲突拒绝。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineId, PermissionMode, SessionMeta, SessionWorktree, UnifiedMessage } from '@shared/types';
import { SessionSwitchCoordinator, type SwitchHost } from './session/sessionSwitchCoordinator';
import type { SidechatPromoteCoordinatorState, SidechatPromoteDeps } from './session/sidechatPromote';
import { MessageStore } from './messageStore';
import { SettingsStore } from '../config/settings';
import {
  createTestLiveSession,
  makeFakeEngineAdapter,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  safeStorage: { isEncryptionAvailable: () => false },
}));

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const ALL_ENGINES: readonly EngineId[] = ['claude', 'codex', 'kimi', 'opencode', 'omp', 'pi', 'dsh', 'antigravity'];

function makeMeta(id: string, engine: EngineId, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: '宿主标题',
    engine,
    modelId: 'm-1',
    cwd: '/tmp/repo',
    chatMode: 'work',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    locked: false,
    ...patch,
  };
}

function makeHarness(opts: {
  engine?: EngineId;
  defaultPermissionMode?: PermissionMode;
  hostPatch?: Partial<SessionMeta>;
  sidechatPatch?: Partial<SessionMeta>;
  messages?: UnifiedMessage[];
  omitHost?: boolean;
  saveError?: Error;
  persistError?: Error;
  appendNoteError?: Error;
  forkWarnings?: string[];
  onForkWorktree?: () => Promise<void> | void;
  hasPendingWork?: boolean;
  isUndoing?: boolean;
  isClosing?: boolean;
  isHandovering?: boolean;
  isProviderHandovering?: boolean;
  isWorktreeOpBlocking?: boolean;
  compacting?: boolean;
} = {}) {
  const engine = opts.engine ?? 'claude';
  const hostMeta = makeMeta('host-1', engine, {
    title: '⑂ ⇄ 原宿主标题',
    permissionMode: 'yolo',
    planMode: true,
    ...opts.hostPatch,
  });
  const sideMeta = makeMeta('sc-1', engine, {
    parentId: 'host-1',
    sidechat: true,
    title: '⑂ 旧宿主标题',
    permissionMode: 'default',
    planMode: false,
    readOnlyToolMode: 'read-only-tools',
    unread: true,
    engineSessionId: 'eng-ro-1',
    forkPendingFromId: 'pend-1',
    forkPendingLastTurnId: 'turn-1',
    nativeHandoverPending: engine,
    forkSeedCount: 2,
    forkAnchorId: 'host-u-1',
    forkAnchorText: '宿主锚点',
    capabilities: { goal: true, steer: true, fork: true, compact: true },
    ...opts.sidechatPatch,
  });

  const sessions = new Map<string, ReturnType<typeof createTestLiveSession>>();
  if (!opts.omitHost) sessions.set(hostMeta.id, createTestLiveSession(hostMeta));
  const forkSpy = vi.fn(async () => ({ engineSessionId: 'should-not-call' }));
  const forkSourceSpy = vi.fn(async () => ({ threadId: 'should-not-call' }));
  const adapter = Object.assign(makeFakeEngineAdapter(), {
    fork: forkSpy,
    forkSource: forkSourceSpy,
  });
  const sideLive = createTestLiveSession(sideMeta, { adapter });
  sessions.set(sideMeta.id, sideLive);

  const messageMap = new Map<string, UnifiedMessage[]>();
  messageMap.set(
    sideMeta.id,
    opts.messages ?? [
      { kind: 'user', id: 'host-u-1', turnId: 1, text: '主提问', createdAt: 1 },
      { kind: 'text', id: 'host-a-1', turnId: 1, text: '主回答', streaming: false, createdAt: 2 },
      { kind: 'user', id: 'sc-u-1', turnId: 2, text: '侧聊提问', createdAt: 3 },
      { kind: 'text', id: 'sc-a-1', turnId: 2, text: '侧聊回答', streaming: false, createdAt: 4 },
    ],
  );

  const ensureRuntime = vi.fn(async () => undefined);
  const persistMetas = vi.fn();
  const tmpDir = mkdtempSync(`${tmpdir()}/cs-promote-`);
  tempDirs.push(tmpDir);
  const store = new MessageStore(() => tmpDir);
  const deleteMessages = vi.spyOn(store, 'delete').mockImplementation(async (id: string) => {
    messageMap.delete(id);
  });
  const settingsStore = new SettingsStore(tmpDir);
  if (opts.defaultPermissionMode) {
    settingsStore.set({ defaultPermissionMode: opts.defaultPermissionMode });
  }
  const saveMessages = vi.fn(async (id: string, msgs: UnifiedMessage[]) => {
    if (opts.saveError) throw opts.saveError;
    messageMap.set(id, msgs);
  });
  const wtForkFrom = vi.fn(async (wt: SessionWorktree) => {
    if (opts.onForkWorktree) await opts.onForkWorktree();
    return {
      worktree: {
        ...wt,
        branch: 'wt-promoted',
        entries: wt.entries.map((e) => ({ ...e, path: `${e.path}-promoted`, branch: 'wt-promoted' })),
      },
      warnings: opts.forkWarnings ?? [],
      pathMap: wt.entries.map((e) => ({ from: e.path, to: `${e.path}-promoted` })),
    };
  });
  const wtMarkOwnership = vi.fn(async () => undefined);
  const wtCleanup = vi.fn(async () => undefined);
  const dropUsageRowCacheEntry = vi.fn();
  const persistMetasOrThrow = vi.fn(async () => {
    if (opts.persistError) throw opts.persistError;
  });
  const appendSystemNote = vi.fn(async () => {
    if (opts.appendNoteError) throw opts.appendNoteError;
  });
  const compactingSessions = new Set<string>(opts.compacting ? ['sc-1'] : []);
  const resolveModelContextWindow = vi.fn(async (_engine: EngineId, modelId: string) =>
    modelId === 'fallback-model' ? 64_000 : 200_000,
  );

  const host: SwitchHost = {
    sessions,
    settings: settingsStore,
    messageStore: store,
    resolveModelContextWindow,
    handoverReceipts: new Map(),
    forkEngineInflight: new Map(),
    compactingSessions,
    runtimeSnaps: new Map(),
    lastUsageSnapshot: new Map(),
    usageSeedCache: new Map(),
    seedInflight: new Map(),
    worktree: {
      forkFrom: wtForkFrom,
      markOwnership: wtMarkOwnership,
      cleanup: wtCleanup,
    },
    supportsAgentPreset: () => false,
    checkTargetModelIssue: async () => undefined,
    require: (id) => {
      const s = sessions.get(id);
      if (!s) throw new Error(`missing:${id}`);
      return s;
    },
    hasPendingWork: () => Boolean(opts.hasPendingWork),
    isUndoing: () => Boolean(opts.isUndoing),
    isClosing: () => Boolean(opts.isClosing),
    isHandovering: () => Boolean(opts.isHandovering),
    isProviderHandovering: () => Boolean(opts.isProviderHandovering),
    isWorktreeOpBlocking: () => Boolean(opts.isWorktreeOpBlocking),
    dropUsageRowCacheEntry,
    persistMetasOrThrow,
    ensureRuntime,
    usageSnapshotFor: () => undefined,
    persistMetas,
    getMessages: (id) => messageMap.get(id) ?? [],
    getHydratedMessagesAsync: async (id) => messageMap.get(id) ?? [],
    saveMessages,
    deliverSessionSystemNote: vi.fn(),
    appendSystemNote,
    applySidechatDefaults: async (m) => m,
    close: vi.fn(async () => undefined),
    forward: vi.fn(),
    forwardPatchedMessage: vi.fn(),
    documentPlan: () => ({ nativeExtensions: new Set(), forcedExtractExtensions: new Set() }),
  };

  return {
    coord: new SessionSwitchCoordinator(host),
    host,
    sessions,
    sideLive,
    forkSpy,
    forkSourceSpy,
    ensureRuntime,
    persistMetas,
    persistMetasOrThrow,
    dropUsageRowCacheEntry,
    appendSystemNote,
    saveMessages,
    deleteMessages,
    wtForkFrom,
    wtMarkOwnership,
    wtCleanup,
    messageMap,
    resolveModelContextWindow,
  };
}

describe('SessionSwitchCoordinator.promoteSidechat', () => {
  it.each(ALL_ENGINES)('引擎 %s：强制 seedOnly、跳过 ensureRuntime/fork/forkSource 且保留原 sidechat', async (engine) => {
    const h = makeHarness({ engine });
    const created = await h.coord.promoteSidechat('sc-1', `op-${engine}`);

    expect(h.ensureRuntime).not.toHaveBeenCalled();
    expect(h.forkSpy).not.toHaveBeenCalled();
    expect(h.forkSourceSpy).not.toHaveBeenCalled();

    // 原 sidechat 完整保留
    expect(h.sessions.get('sc-1')?.meta.sidechat).toBe(true);
    expect(h.sessions.get('sc-1')?.meta.unread).toBe(true);

    // 新会话字段白名单与宿主谱系
    expect(created.id).not.toBe('sc-1');
    expect(created.sidechat).toBeUndefined();
    expect(created.parentId).toBe('host-1');
    expect(created.title).toBe('⑂ 原宿主标题');
    expect(created.permissionMode).toBe('default');
    expect(created.planMode).toBe(false);
    expect(created.engineSessionId).toBeUndefined();
    expect(created.forkPendingFromId).toBeUndefined();
    expect(created.forkPendingLastTurnId).toBeUndefined();
    expect(created.nativeHandoverPending).toBeUndefined();
    expect(created.readOnlyToolMode).toBeUndefined();
    expect(created.capabilities).toBeUndefined();
    expect(created.unread).toBeUndefined();
    expect(created.forkSeedCount).toBe(4);
    expect(created.forkAnchorId).toBe('host-u-1');
    expect(created.forkAnchorText).toBe('宿主锚点');
    expect(created.contextSeed).toContain('侧聊提问');
    expect(created.contextSeedIsHandover).toBe(true);
    expect(created.branchSeedTokens).toBeGreaterThan(0);
    expect(h.persistMetasOrThrow).toHaveBeenCalledTimes(1);
  });

  it.each(['yolo', 'auto'] as const)(
    '转正继承通用设置 defaultPermissionMode=%s 并按引擎能力归一化（Pi 回落 default，不跟父会话）',
    async (defaultPermissionMode) => {
      for (const engine of ALL_ENGINES) {
        const h = makeHarness({
          engine,
          defaultPermissionMode,
          hostPatch: { permissionMode: 'default' },
          sidechatPatch: { permissionMode: 'default' },
        });
        const created = await h.coord.promoteSidechat('sc-1', `op-perm-${defaultPermissionMode}-${engine}`);
        expect(created.permissionMode).toBe(engine === 'pi' ? 'default' : defaultPermissionMode);
      }
    },
  );

  it('非 sidechat 与缺失/非法宿主前置拒绝；已归档宿主允许且目标不继承归档态', async () => {
    const nonSide = makeHarness({ sidechatPatch: { sidechat: undefined } });
    await expect(nonSide.coord.promoteSidechat('sc-1')).rejects.toMatchObject({ code: 'invalid-params' });

    const missingHost = makeHarness({ omitHost: true });
    await expect(missingHost.coord.promoteSidechat('sc-1')).rejects.toMatchObject({
      code: 'not-found',
      data: { reason: 'parent-not-found' },
    });

    const archivedHost = makeHarness({ hostPatch: { archived: true } });
    const created = await archivedHost.coord.promoteSidechat('sc-1');
    expect(created.parentId).toBe('host-1');
    expect(created.archived).toBeUndefined();
  });

  it.each([
    ['running', { sidechatPatch: { status: 'running' as const } }],
    ['awaiting', { sidechatPatch: { status: 'awaiting' as const } }],
    ['starting', { sidechatPatch: { status: 'starting' as const } }],
    ['compacting', { compacting: true }],
    ['undoing', { isUndoing: true }],
    ['closing', { isClosing: true }],
    ['handovering', { isHandovering: true }],
    ['providerHandovering', { isProviderHandovering: true }],
    ['worktreeOpBlocking', { isWorktreeOpBlocking: true }],
    ['hasPendingWork', { hasPendingWork: true }],
  ])('忙态 %s 拒绝转正（busy）', async (_label, patch) => {
    const h = makeHarness(patch);
    await expect(h.coord.promoteSidechat('sc-1')).rejects.toMatchObject({ code: 'busy', data: { reason: 'busy' } });
    expect(h.saveMessages).not.toHaveBeenCalled();
  });

  it('空 sidechat（无消息 / 仅 system 公告 / 仅空 plan）均拒绝转正', async () => {
    const base = [
      { kind: 'user', id: 'host-u-1', turnId: 1, text: '主提问', createdAt: 1 },
      { kind: 'text', id: 'host-a-1', turnId: 1, text: '主回答', streaming: false, createdAt: 2 },
    ] as UnifiedMessage[];
    for (const extra of [
      [],
      [{ kind: 'system', id: 'sys-1', turnId: -1, text: '提示', createdAt: 3 }],
      [{ kind: 'plan', id: 'plan-1', turnId: 2, entries: [], createdAt: 3 }],
    ] as UnifiedMessage[][]) {
      const h = makeHarness({ sidechatPatch: { forkSeedCount: 2 }, messages: [...base, ...extra] });
      await expect(h.coord.promoteSidechat('sc-1')).rejects.toMatchObject({
        code: 'invalid-params',
        data: { reason: 'empty-sidechat' },
      });
      expect(h.saveMessages).not.toHaveBeenCalled();
    }
  });

  it('opId 为空白或超长均拒绝（invalid-params），不静默吞掉或截断', async () => {
    const h = makeHarness();
    await expect(h.coord.promoteSidechat('sc-1', '   ')).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(h.coord.promoteSidechat('sc-1', '')).rejects.toMatchObject({ code: 'invalid-params' });
    await expect(h.coord.promoteSidechat('sc-1', 'x'.repeat(65))).rejects.toMatchObject({ code: 'invalid-params' });
  });

  it('recordPromoteOpResult 满 256 条时更新已有键不会误淘汰最老键', async () => {
    const { recordPromoteOpResult } = await import('./session/sidechatPromote');
    const store = new Map<string, { sidechatId: string; sessionId: string }>();
    for (let i = 0; i < 256; i++) store.set(`k-${i}`, { sidechatId: `sc-${i}`, sessionId: `s-${i}` });
    recordPromoteOpResult(store, 'k-5', 'sc-5', 's-5-new');
    expect(store.size).toBe(256);
    expect(store.has('k-0')).toBe(true);
    expect(store.get('k-5')?.sessionId).toBe('s-5-new');
    recordPromoteOpResult(store, 'k-256', 'sc-256', 's-256');
    expect(store.size).toBe(256);
    expect(store.has('k-0')).toBe(false);
  });

  it('Antigravity branchFallback 时 forkWindowFor 收到 undefined（按新模型窗口裁剪）且不复用旧窗口', async () => {
    const catalogFacade = await import('./engineCatalogFacade');
    const fbSpy = vi.spyOn(catalogFacade, 'resolveAntigravitySlotModelFallback').mockReturnValueOnce({
      fromModelId: 'old-model',
      toModelId: 'fallback-model',
      toEffort: undefined,
      available: ['fallback-model'],
    });
    try {
      const h = makeHarness({
        engine: 'antigravity',
        sidechatPatch: { antigravityAccountSlot: 0, modelId: 'old-model', contextWindow: 1_000_000 },
      });
      Object.assign(h.host, {
        agyRecovery: {
          isSlotModelUnavailable: (_slot, model) => model === 'old-model',
          slotEmail: () => 'test@example.com',
        } satisfies NonNullable<(typeof h.host)['agyRecovery']>,
      });
      const created = await h.coord.promoteSidechat('sc-1', 'op-agy-fb');
      expect(created.modelId).toBe('fallback-model');
      expect(created.contextWindow).toBe(64_000);
      expect(h.resolveModelContextWindow).toHaveBeenCalledWith('antigravity', 'fallback-model', undefined);
    } finally {
      fbSpy.mockRestore();
    }
  });

  it('worktree 走独立 forkFrom + markOwnership；保存失败时回滚会话、消息库与检出', async () => {
    const wt: SessionWorktree = {
      branch: 'wt-host',
      entries: [{ repoRoot: '/tmp/repo', path: '/tmp/wt-host', branch: 'wt-host', sourceRepo: '/tmp/repo', managed: true, baseCommit: 'HEAD' }],
    };
    const ok = makeHarness({ sidechatPatch: { worktree: wt, cwd: '/tmp/wt-host' } });
    const created = await ok.coord.promoteSidechat('sc-1');
    expect(ok.wtForkFrom).toHaveBeenCalledTimes(1);
    expect(ok.wtMarkOwnership).toHaveBeenCalledWith(expect.objectContaining({ branch: 'wt-promoted' }), {
      sessionId: created.id,
      engine: 'claude',
    });
    expect(created.cwd).toBe('/tmp/wt-host-promoted');
    expect(created.worktree?.branch).toBe('wt-promoted');

    const fail = makeHarness({
      sidechatPatch: { worktree: wt, cwd: '/tmp/wt-host' },
      saveError: new Error('disk full'),
    });
    await expect(fail.coord.promoteSidechat('sc-1')).rejects.toThrow('disk full');
    expect(fail.wtCleanup).toHaveBeenCalledTimes(1);
    expect(fail.deleteMessages).toHaveBeenCalledTimes(1);
    expect(fail.dropUsageRowCacheEntry).toHaveBeenCalledTimes(1);
    expect(fail.sessions.size).toBe(2); // 仅剩 host-1 和 sc-1
    expect(fail.persistMetasOrThrow).not.toHaveBeenCalled();
    expect(fail.persistMetas).toHaveBeenCalledTimes(1); // 覆写撤回可能被并发刷出的幽灵 id
    expect(fail.appendSystemNote).not.toHaveBeenCalled();

    const persistFail = makeHarness({
      sidechatPatch: { worktree: wt, cwd: '/tmp/wt-host' },
      forkWarnings: ['branch missing'],
      persistError: new Error('ENOSPC'),
    });
    await expect(persistFail.coord.promoteSidechat('sc-1')).rejects.toThrow('ENOSPC');
    expect(persistFail.wtCleanup).toHaveBeenCalledTimes(1);
    expect(persistFail.deleteMessages).toHaveBeenCalledTimes(1);
    expect(persistFail.dropUsageRowCacheEntry).toHaveBeenCalledTimes(1);
    expect(persistFail.appendSystemNote).not.toHaveBeenCalled();

    // worktree.forkFrom 途中源变成 running，复核拒绝并清理新检出
    let midRaceRef: ReturnType<typeof makeHarness>;
    midRaceRef = makeHarness({
      sidechatPatch: { worktree: wt, cwd: '/tmp/wt-host' },
      onForkWorktree: () => {
        midRaceRef.sideLive.meta.status = 'running';
      },
    });
    await expect(midRaceRef.coord.promoteSidechat('sc-1')).rejects.toMatchObject({ code: 'busy' });
    expect(midRaceRef.wtCleanup).toHaveBeenCalledTimes(1);
    expect(midRaceRef.saveMessages).not.toHaveBeenCalled();
  });

  it('在飞跨会话 opId 冲突拒绝；同会话并发不同 opId 均登记幂等台账', async () => {
    const wt: SessionWorktree = {
      branch: 'wt-host',
      entries: [{ repoRoot: '/tmp/repo', path: '/tmp/wt-host', branch: 'wt-host', sourceRepo: '/tmp/repo', managed: true, baseCommit: 'HEAD' }],
    };
    let releaseFork!: () => void;
    const forkGate = new Promise<void>((resolve) => { releaseFork = resolve; });
    const h = makeHarness({
      sidechatPatch: { worktree: wt, cwd: '/tmp/wt-host' },
      onForkWorktree: () => forkGate,
    });
    h.sessions.set('sc-2', createTestLiveSession(makeMeta('sc-2', 'claude', { parentId: 'host-1', sidechat: true })));
    h.messageMap.set('sc-2', [{ kind: 'user', id: 'u2', turnId: 1, text: 'hi', createdAt: 1 }]);

    const p1 = h.coord.promoteSidechat('sc-1', 'op-a');
    const p2 = h.coord.promoteSidechat('sc-1', 'op-b');
    await expect(h.coord.promoteSidechat('sc-2', 'op-a')).rejects.toMatchObject({ code: 'conflict' });
    releaseFork();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.id).toBe(r2.id);
    // 合流的第二个 opId 也必须已登记进 opResults，后续重试直接返回同一会话
    const r2Retry = await h.coord.promoteSidechat('sc-1', 'op-b');
    expect(r2Retry.id).toBe(r1.id);
    expect(h.saveMessages).toHaveBeenCalledTimes(1);
  });

  it('appendSystemNote 抛错不影响已落盘成功的转正结果', async () => {
    const h = makeHarness({ forkWarnings: ['warn-1'], appendNoteError: new Error('note failed') });
    const created = await h.coord.promoteSidechat('sc-1');
    expect(h.sessions.has(created.id)).toBe(true);
  });

  it('真实 SessionManager 接线：persistMetasOrThrow 抛错必须触发回滚（而非走吞错的 persistMetasNow）', async () => {
    const { createTestSessionManager, sessionManagerSeam } = await import('../../../test/helpers/engineCompatibility/adapterTestSeams');
    const tmpDir = mkdtempSync(`${tmpdir()}/cs-promote-sm-`);
    tempDirs.push(tmpDir);
    const sm = createTestSessionManager(tmpDir).sm;
    const seam = sessionManagerSeam(sm);
    const hostMeta = makeMeta('host-sm', 'claude');
    const sideMeta = makeMeta('sc-sm', 'claude', { parentId: 'host-sm', sidechat: true, forkSeedCount: 0 });
    seam.sessions.set('host-sm', createTestLiveSession(hostMeta));
    seam.sessions.set('sc-sm', createTestLiveSession(sideMeta));
    await sm.saveMessages('sc-sm', [{ kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 }]);
    const persistSpy = vi.spyOn(sm, 'persistMetasOrThrow').mockRejectedValueOnce(new Error('ROFS'));
    const deleteMsgSpy = vi.spyOn(seam.messageStore, 'delete');
    const retractSpy = vi.spyOn(sm, 'persistMetasNow').mockImplementationOnce(async () => {
      expect(seam.sessions.size).toBe(2);
    });
    await expect(sm.promoteSidechat('sc-sm', 'op-sm-rofs')).rejects.toThrow('ROFS');
    expect(persistSpy).toHaveBeenCalledTimes(1);
    expect(deleteMsgSpy).toHaveBeenCalledTimes(1);
    expect(retractSpy).toHaveBeenCalledTimes(1);
    expect(seam.sessions.size).toBe(2);
    expect(seam.sessions.has('host-sm')).toBe(true);
    expect(seam.sessions.has('sc-sm')).toBe(true);
  });

  it('opId 幂等恢复 + 并发单飞去重 + 跨会话 opId 冲突拒绝', async () => {
    const h = makeHarness();
    const [a, b] = await Promise.all([
      h.coord.promoteSidechat('sc-1', 'op-same'),
      h.coord.promoteSidechat('sc-1', 'op-same'),
    ]);
    expect(a.id).toBe(b.id);
    expect(h.saveMessages).toHaveBeenCalledTimes(1);

    const retry = await h.coord.promoteSidechat('sc-1', 'op-same');
    expect(retry.id).toBe(a.id);
    expect(h.saveMessages).toHaveBeenCalledTimes(1);

    await expect(h.coord.promoteSidechat('sc-other', 'op-same')).rejects.toMatchObject({ code: 'conflict' });
  });

  it('P1-3：return meta 后至 .finally() 前合流的新 opId 必须立即补记进 opResults', async () => {
    const { promoteSidechatEntry } = await import('./session/sidechatPromote');
    const h = makeHarness();
    const state: SidechatPromoteCoordinatorState = {
      inflight: new Map(),
      inflightOpIds: new Map(),
      opResults: new Map(),
    };
    const deps: SidechatPromoteDeps = {
      host: h.host,
      resolveInheritedAntigravitySlot: () => ({ slot: undefined, changed: false }),
      handoverHistorySnapshot: (sid) => ({ raw: h.messageMap.get(sid) ?? [], recovered: h.messageMap.get(sid) ?? [] }),
      forkWindowFor: () => h.host.resolveModelContextWindow('claude', 'm-1'),
      hydrateUnfinishedSubagents: (_sid, msgs) => msgs,
      inheritedBranchTitle: (m) => m.title.replace(/^[⑂⇄\s]+/, ''),
    };
    const p1 = promoteSidechatEntry(deps, state, 'sc-1', 'op-first');
    const created = await p1;
    // 在 .finally() 清理完成前模拟同一微任务间隙再合流：直接构造 resolvedSessionId 已置位但仍在 inflight 的条目。
    const resolvedPromise = Promise.resolve(created);
    state.inflight.set('sc-1', { promise: resolvedPromise, opIds: new Set(['op-first']), resolvedSessionId: created.id });
    const coalesced = await promoteSidechatEntry(deps, state, 'sc-1', 'op-micro-gap');
    expect(coalesced.id).toBe(created.id);
    expect(state.opResults.get('op-micro-gap')).toEqual({ sidechatId: 'sc-1', sessionId: created.id });
    expect(state.inflightOpIds.has('op-micro-gap')).toBe(false);
    // 清掉模拟条目后再次重试 op-micro-gap 仍走 opResults 幂等返回同一会话。
    state.inflight.delete('sc-1');
    const retry = await promoteSidechatEntry(deps, state, 'sc-1', 'op-micro-gap');
    expect(retry.id).toBe(created.id);
    expect(h.saveMessages).toHaveBeenCalledTimes(1);
  });

  it('P2-4：forkWindowFor 异步期间源开跑或宿主被删必须拒止且清理已创建 worktree', async () => {
    const wt: SessionWorktree = {
      branch: 'cs/host',
      entries: [{ repoRoot: '/tmp/repo', path: '/tmp/wt-host', branch: 'cs/host', sourceRepo: '/tmp/repo', managed: true, baseCommit: 'HEAD' }],
    };
    let releaseWin!: () => void;
    const hBusy = makeHarness({ sidechatPatch: { worktree: wt, cwd: '/tmp/wt-host' } });
    hBusy.host.resolveModelContextWindow = vi.fn(
      () => new Promise<number>((resolve) => { releaseWin = () => resolve(200_000); }),
    );
    const pBusy = hBusy.coord.promoteSidechat('sc-1', 'op-win-busy');
    await vi.waitFor(() => expect(hBusy.host.resolveModelContextWindow).toHaveBeenCalledTimes(1));
    hBusy.sideLive.meta.status = 'running';
    releaseWin();
    await expect(pBusy).rejects.toMatchObject({ code: 'busy' });
    expect(hBusy.sessions.size).toBe(2);
    expect(hBusy.wtCleanup).toHaveBeenCalledTimes(1);

    let releaseWinHost!: () => void;
    const hDel = makeHarness();
    hDel.host.resolveModelContextWindow = vi.fn(
      () => new Promise<number>((resolve) => { releaseWinHost = () => resolve(200_000); }),
    );
    const pDel = hDel.coord.promoteSidechat('sc-1', 'op-win-host-del');
    await vi.waitFor(() => expect(hDel.host.resolveModelContextWindow).toHaveBeenCalledTimes(1));
    hDel.sessions.delete('host-1');
    releaseWinHost();
    await expect(pDel).rejects.toMatchObject({ code: 'not-found' });
    expect(hDel.sessions.size).toBe(1);
  });

  it('Round-6：branchFallback 窗口解析返回 undefined 不得回落旧模型窗口；异步期间配置漂移拒止（conflict）并清理 worktree', async () => {
    const catalogFacade = await import('./engineCatalogFacade');
    const fbSpy = vi.spyOn(catalogFacade, 'resolveAntigravitySlotModelFallback').mockReturnValueOnce({
      fromModelId: 'old-model',
      toModelId: 'fallback-model',
      toEffort: undefined,
      available: ['fallback-model'],
    });
    try {
      const h = makeHarness({
        engine: 'antigravity',
        sidechatPatch: { antigravityAccountSlot: 0, modelId: 'old-model', contextWindow: 1_000_000 },
      });
      h.host.resolveModelContextWindow = vi.fn(async () => undefined);
      Object.assign(h.host, {
        agyRecovery: {
          isSlotModelUnavailable: (_slot, model) => model === 'old-model',
          slotEmail: () => 'test@example.com',
        } satisfies NonNullable<(typeof h.host)['agyRecovery']>,
      });
      const created = await h.coord.promoteSidechat('sc-1', 'op-agy-fb-undef');
      expect(created.modelId).toBe('fallback-model');
      expect(created.contextWindow).toBeUndefined();
    } finally {
      fbSpy.mockRestore();
    }

    const wt: SessionWorktree = {
      branch: 'wt-host',
      entries: [{ repoRoot: '/tmp/repo', path: '/tmp/wt-host', branch: 'wt-host', sourceRepo: '/tmp/repo', managed: true, baseCommit: 'HEAD' }],
    };
    let driftRef!: ReturnType<typeof makeHarness>;
    driftRef = makeHarness({
      engine: 'codex',
      sidechatPatch: { worktree: wt, cwd: '/tmp/wt-host', codexProviderId: 'prov-a', modelId: 'm-a' },
      onForkWorktree: () => {
        driftRef.sideLive.meta.codexProviderId = 'prov-b';
      },
    });
    await expect(driftRef.coord.promoteSidechat('sc-1', 'op-drift')).rejects.toMatchObject({
      code: 'conflict',
      data: { reason: 'conflict' },
    });
    expect(driftRef.wtCleanup).toHaveBeenCalledTimes(1);
    expect(driftRef.saveMessages).not.toHaveBeenCalled();
  });
});
