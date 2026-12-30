import { describe, expect, it, vi } from 'vitest';

import type { EngineId, SessionMeta } from '@shared/types';
import type { FacetedEngineAdapter } from '../EngineAdapter';
import { SessionRuntimeLifecycle, type RuntimeLifecycleHost } from './sessionRuntimeLifecycle';
import { SessionStartGate } from './sessionStartGate';
import { log } from '../../log/logger';
import { customAcpProfileStore } from '../../config/customAcpProfileStore';
import type { LiveSession } from './sessionTypes';

function makeFakeAdapter(overrides?: Partial<FacetedEngineAdapter>): FacetedEngineAdapter {
  return {
    start: async () => ({ engineSessionId: 'e1' }),
    prompt: async () => undefined,
    cancel: async () => undefined,
    setModel: async () => undefined,
    setMode: async () => undefined,
    setPlanMode: async () => undefined,
    answerPermission: () => undefined,
    dispose: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makeSession(id: string, engine: EngineId, lastUsedAt: number, withAdapter = true): LiveSession {
  const meta: SessionMeta = {
    id,
    engine,
    title: id,
    cwd: '/tmp',
    chatMode: 'work',
    modelId: 'm1',
    permissionMode: 'default',
    planMode: false,
    status: withAdapter ? 'idle' : 'closed',
    createdAt: lastUsedAt,
    updatedAt: lastUsedAt,
    pinned: false,
    locked: false,
  };
  return {
    meta,
    adapter: withAdapter ? makeFakeAdapter() : undefined,
    adapterEpoch: 0,
    adapterLastUsedAt: lastUsedAt,
    bgAlive: 0,
    bgPending: 0,
  };
}

function makeHost(sessions: Map<string, LiveSession>, overrides?: Partial<RuntimeLifecycleHost>): RuntimeLifecycleHost {
  return {
    sessions,
    settings: { get: () => ({ workspaceAutoTrust: true, engineDefaults: {} }) },
    userDataDir: '/tmp/cs-test',
    messageStore: {
      readStartupFactsAsync: vi.fn(async () => ({ hasHistory: false, maxTurnId: 0 })),
      isResident: () => false,
      evict: vi.fn(async () => undefined),
      flushAll: vi.fn(async () => undefined),
      flush: vi.fn(),
    },
    turnInvariants: { reset: vi.fn(), forget: vi.fn() },
    agyRecovery: { pending: vi.fn(async () => undefined), dispose: vi.fn(async () => undefined) },
    turnClock: { forgetSession: vi.fn(), clearAll: vi.fn() },
    steerEcho: { hasPending: () => false },
    usageLedger: { flush: vi.fn(async () => undefined) },
    usageRollbackLedger: { flush: vi.fn(async () => undefined) },
    usageCheckpointLedger: { flush: vi.fn(async () => undefined) },
    closingSessions: new Set(),
    undoingSessions: new Set(),
    adapterDisposals: new Map(),
    turnIdBase: new Map(),
    lastUsageSnapshot: new Map(),
    inFlightTurn: new Map(),
    turnOpen: new Set(),
    turnFresh: new Set(),
    liveSnippets: new Map(),
    turnError: new Map(),
    userStopPending: new Set(),
    retryChains: new Map(),
    retryPromptMarkers: new Map(),
    handoverReceipts: new Map(),
    goalStatus: new Map(),
    runtimeWireRecorders: new Map(),
    onAdapterEpochBumped: vi.fn(),
    isShuttingDown: () => false,
    setShuttingDown: vi.fn(),
    isDispatching: () => false,
    hasPendingDispatchAbort: () => false,
    require: (id) => sessions.get(id)!,
    ensureRuntime: vi.fn(async () => undefined),
    startRuntime: vi.fn(async () => undefined),
    buildAdapter: vi.fn(async () => makeFakeAdapter()),
    injectPendingNativeHandover: vi.fn(async () => undefined),
    seedHistoryFor: vi.fn(async () => ({ wrote: false })),
    rehomeHost: () => {
      throw new Error('rehomeHost unused in unit test');
    },
    announceSeedDowngrade: vi.fn(async () => undefined),
    seedUsageOnStart: vi.fn(async () => undefined),
    sweepIdleAdapters: vi.fn(),
    sessionMaxTurnId: () => 0,
    flushBackgroundUsage: vi.fn(),
    checkpointInFlightUsage: vi.fn(),
    checkpointAllInFlight: vi.fn(),
    flushBatch: vi.fn(),
    persistMetas: vi.fn(),
    persistMetasNow: vi.fn(async () => undefined),
    persistUsageRowCacheNow: vi.fn(async () => undefined),
    clearBackgroundTimers: vi.fn(),
    disposeAccountPool: vi.fn(async () => undefined),
    setActiveAccountSlot: vi.fn(),
    bumpOrderingEpoch: vi.fn(),
    hasPendingSteer: () => false,
    resetEngineBgTasks: vi.fn(),
    close: vi.fn(async () => undefined),
    getMessages: () => [],
    forward: vi.fn(),
    onEngineEvent: vi.fn(),
    adapterEpochFor: () => 0,
    worktree: { ensureAlive: vi.fn(async () => undefined), markOwnership: vi.fn(async () => undefined) },
    trust: { isTrusted: vi.fn(async () => ({ trusted: true })), confirm: vi.fn(async () => undefined) },
    createUntrustedWorkspaceError: () => new Error('untrusted'),
    isMissingResumeTarget: () => false,
    matchesLiveSessionRef: () => true,
    supportsModelNotFoundHeal: () => false,
    refreshOmpCatalog: vi.fn(async () => null),
    ...overrides,
  };
}

describe('SessionRuntimeLifecycle — 按引擎分档空闲挂起、成本优先淘汰与并发通道解耦', () => {
  it('omp 空闲 TTL 为 30 分钟，antigravity 与其余引擎为 10 分钟；桌面焦点会话受保护', () => {
    const now = Date.now();
    const min = 60_000;
    const sessions = new Map<string, LiveSession>([
      ['agy-5m', makeSession('agy-5m', 'antigravity', now - 5 * min)],
      ['agy-15m', makeSession('agy-15m', 'antigravity', now - 15 * min)],
      ['omp-20m', makeSession('omp-20m', 'omp', now - 20 * min)],
      ['codex-11m', makeSession('codex-11m', 'codex', now - 11 * min)],
      ['codex-focus-15m', makeSession('codex-focus-15m', 'codex', now - 15 * min)],
    ]);
    const lifecycle = new SessionRuntimeLifecycle(
      makeHost(sessions, {
        isDesktopActiveSession: (id) => id === 'codex-focus-15m',
      }),
    );

    lifecycle.sweepIdleAdapters();

    // omp 未超 30m、agy 未超 10m 保留；15m 的 agy 与 11m 的 codex 被挂起；前台焦点受保护
    expect(sessions.get('agy-5m')!.adapter).toBeDefined();
    expect(sessions.get('omp-20m')!.adapter).toBeDefined();
    expect(sessions.get('agy-15m')!.adapter).toBeUndefined();
    expect(sessions.get('codex-11m')!.adapter).toBeUndefined();
    expect(sessions.get('codex-focus-15m')!.adapter).toBeDefined();
  });

  it('超限淘汰优先驱逐低重启成本引擎（尊重 60s 最小空闲宽限），共享宿主引擎不挤占重进程 6 席预算', () => {
    const now = Date.now();
    const sessions = new Map<string, LiveSession>([
      // 7 个独立进程会话（超过 6 席上限 1 个）：agy 更久未使用，但 claude 重启代价最低（1 < 2 < 3）且已过 60s 宽限，应先淘汰 claude
      ['agy-old', makeSession('agy-old', 'antigravity', now - 5 * 60_000)],
      ['omp-old', makeSession('omp-old', 'omp', now - 4 * 60_000)],
      ['codex-1', makeSession('codex-1', 'codex', now - 3 * 60_000)],
      ['codex-2', makeSession('codex-2', 'codex', now - 2 * 60_000)],
      ['pi-1', makeSession('pi-1', 'pi', now - 90_000)],
      ['pi-2', makeSession('pi-2', 'pi', now - 75_000)],
      ['claude-eligible', makeSession('claude-eligible', 'claude', now - 65_000)],
      // 4 个共享宿主轻量会话：不应挤占上述 6 席重进程配额
      ['kimi-1', makeSession('kimi-1', 'kimi', now - 10_000)],
      ['kimi-2', makeSession('kimi-2', 'kimi', now - 9_000)],
      ['dsh-1', makeSession('dsh-1', 'dsh', now - 8_000)],
      ['oc-1', makeSession('oc-1', 'opencode', now - 7_000)],
    ]);
    const lifecycle = new SessionRuntimeLifecycle(makeHost(sessions));

    lifecycle.sweepIdleAdapters();

    expect(sessions.get('claude-eligible')!.adapter).toBeUndefined();
    expect(sessions.get('agy-old')!.adapter).toBeDefined();
    expect(sessions.get('omp-old')!.adapter).toBeDefined();
    expect(sessions.get('kimi-1')!.adapter).toBeDefined();
    expect(sessions.get('dsh-1')!.adapter).toBeDefined();
    expect(sessions.get('oc-1')!.adapter).toBeDefined();
  });

  it('重进程并发槽占满时，共享宿主与轻量引擎不受 2 并发与 800ms 节流阻塞', async () => {
    const now = Date.now();
    const sessions = new Map<string, LiveSession>([
      ['agy-1', makeSession('agy-1', 'antigravity', now, false)],
      ['agy-2', makeSession('agy-2', 'antigravity', now, false)],
      ['kimi-fast', makeSession('kimi-fast', 'kimi', now, false)],
    ]);
    const gates: Array<() => void> = [];
    const startedOrder: string[] = [];
    const lifecycle = new SessionRuntimeLifecycle(
      makeHost(sessions, {
        buildAdapter: vi.fn(async (meta) =>
          makeFakeAdapter({
            start: async () => {
              startedOrder.push(`start:${meta.id}`);
              if (meta.engine === 'antigravity') {
                await new Promise<void>((r) => gates.push(r));
              }
              startedOrder.push(`done:${meta.id}`);
              return { engineSessionId: `eng-${meta.id}` };
            },
          }),
        ),
      }),
    );
    // 测试里关闭 800ms 墙钟等待仅测并发隔离
    Object.defineProperty(lifecycle, 'lastSpawnAt', { get: () => 0, set: () => undefined });

    const p1 = lifecycle.startRuntime(sessions.get('agy-1')!);
    const p2 = lifecycle.startRuntime(sessions.get('agy-2')!);
    // 等待两个重进程占满 MAX_CONCURRENT_SPAWNS=2
    await vi.waitFor(() => expect(gates.length).toBe(2));

    // 此时发起轻量共享宿主引擎 kimi：必须立即完成，不得被重进程队列堵死
    await lifecycle.startRuntime(sessions.get('kimi-fast')!);
    expect(startedOrder).toContain('done:kimi-fast');

    for (const release of gates) release();
    await Promise.all([p1, p2]);
  });

  it('warmUpDetailed 精确区分 already-resident / started / skipped / failed', async () => {
    const now = Date.now();
    const sessions = new Map<string, LiveSession>([
      ['hot', makeSession('hot', 'kimi', now, true)],
      ['cold-ok', makeSession('cold-ok', 'kimi', now, false)],
      ['cold-fail', makeSession('cold-fail', 'kimi', now, false)],
    ]);
    const host = makeHost(sessions, {
      ensureRuntime: vi.fn(async (s) => {
        if (s.meta.id === 'cold-fail') throw new Error('boom');
        s.adapter = makeFakeAdapter();
      }),
    });
    const lifecycle = new SessionRuntimeLifecycle(host);

    expect(await lifecycle.warmUpDetailed('hot')).toBe('already-resident');
    expect(await lifecycle.warmUpDetailed('cold-ok')).toBe('started');
    expect(await lifecycle.warmUpDetailed('cold-fail')).toBe('failed');
    expect(await lifecycle.warmUpDetailed('missing')).toBe('skipped');
  });

  it('warmUpDetailed 对自定义 ACP 仅放行 active + 已信任 + 非只读不可恢复会话', async () => {
    const now = Date.now();
    const makeAcp = (id: string, over: Partial<SessionMeta> = {}): LiveSession => {
      const s = makeSession(id, 'acp', now, false);
      s.meta.customAcpEngineId = 'mcode';
      s.meta.modelId = '';
      Object.assign(s.meta, over);
      return s;
    };
    const sessions = new Map<string, LiveSession>([
      ['acp-fresh', makeAcp('acp-fresh')],
      ['acp-resumable', makeAcp('acp-resumable', { engineSessionId: 'e-ok', acpResumable: true })],
      ['acp-untrusted', makeAcp('acp-untrusted', { cwd: '/untrusted' })],
      ['acp-nonresumable', makeAcp('acp-nonresumable', { engineSessionId: 'e-old', acpResumable: false })],
      ['acp-disabled', makeAcp('acp-disabled', { customAcpEngineId: 'disabled-prof' })],
      ['acp-archived', makeAcp('acp-archived', { archived: true })],
    ]);
    const ensureRuntime = vi.fn(async (s: LiveSession) => {
      s.adapter = makeFakeAdapter();
    });
    const host = makeHost(sessions, {
      ensureRuntime,
      trust: {
        isTrusted: vi.fn(async (_eng, cwd, pid) => ({ trusted: pid === 'mcode' && cwd !== '/untrusted' })),
        confirm: vi.fn(async () => undefined),
      },
    });
    const stateSpy = vi
      .spyOn(customAcpProfileStore, 'getTargetState')
      .mockImplementation((pid) => (pid === 'mcode' ? 'active' : 'disabled'));
    try {
      const lifecycle = new SessionRuntimeLifecycle(host);
      expect(await lifecycle.warmUpDetailed('acp-fresh')).toBe('started');
      expect(await lifecycle.warmUpDetailed('acp-resumable')).toBe('started');
      expect(await lifecycle.warmUpDetailed('acp-untrusted')).toBe('skipped');
      expect(await lifecycle.warmUpDetailed('acp-nonresumable')).toBe('skipped');
      expect(await lifecycle.warmUpDetailed('acp-disabled')).toBe('skipped');
      expect(await lifecycle.warmUpDetailed('acp-archived')).toBe('skipped');
      expect(ensureRuntime).toHaveBeenCalledTimes(2);
    } finally {
      stateSpy.mockRestore();
    }
  });

  it('SessionStartGate 严格遵守重通道 2 并发上限与 minHeavyGapMs 串行节流，杜绝等待 gap 期间超发', async () => {
    vi.useFakeTimers();
    try {
      const gate = new SessionStartGate(2, 6);
      let lastSpawn = 0;
      const acquiredAt: number[] = [];
      const permits: Array<{ release(): void }> = [];

      const runOne = async (): Promise<void> => {
        const permit = await gate.acquire({
          engine: 'antigravity',
          minHeavyGapMs: 800,
          getLastHeavySpawnAt: () => lastSpawn,
          setLastHeavySpawnAt: (ts) => {
            lastSpawn = ts;
          },
        });
        acquiredAt.push(Date.now());
        permits.push(permit);
      };

      const p1 = runOne();
      const p2 = runOne();
      const p3 = runOne();
      const p4 = runOne();

      // 时刻 0：第 1 个立刻通过；第 2 个预留 800ms 槽位；第 3、4 个排队等待 release
      await vi.advanceTimersByTimeAsync(0);
      expect(acquiredAt).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(800);
      expect(acquiredAt).toHaveLength(2);
      expect(acquiredAt[1]! - acquiredAt[0]!).toBeGreaterThanOrEqual(800);

      // 未释放前即使再推进时间，排队者也不得突破 2 并发上限
      await vi.advanceTimersByTimeAsync(2000);
      expect(acquiredAt).toHaveLength(2);

      permits[0]!.release();
      await vi.advanceTimersByTimeAsync(800);
      expect(acquiredAt).toHaveLength(3);
      expect(acquiredAt[2]! - acquiredAt[1]!).toBeGreaterThanOrEqual(800);

      permits[1]!.release();
      await vi.advanceTimersByTimeAsync(800);
      expect(acquiredAt).toHaveLength(4);
      expect(acquiredAt[3]! - acquiredAt[2]!).toBeGreaterThanOrEqual(800);

      for (const p of permits) p.release();
      await Promise.all([p1, p2, p3, p4]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('模型失效自愈递归重试后仍保留 outerTiming（preflightMs / queueMs / gapMs）', async () => {
    const logSpy = vi.spyOn(log, 'info');
    try {
      const now = Date.now();
      const s = makeSession('heal-timing', 'omp', now, false);
      s.meta.modelId = 'p/missing';
      const sessions = new Map<string, LiveSession>([['heal-timing', s]]);
      let attempt = 0;
      const lifecycle = new SessionRuntimeLifecycle(
        makeHost(sessions, {
          supportsModelNotFoundHeal: (e) => e === 'omp',
          refreshOmpCatalog: vi.fn(async () => ({
            models: [{ slug: 'p/fallback', provider: 'p', modelID: 'fallback' }],
          })),
          buildAdapter: vi.fn(async () =>
            makeFakeAdapter({
              start: async () => {
                attempt += 1;
                if (attempt === 1) throw new Error('Model "p/missing" not found');
                return { engineSessionId: 'eng-healed' };
              },
            }),
          ),
        }),
      );
      await lifecycle.startRuntime(s);
      const readyCall = logSpy.mock.calls.find((c) => c[1] === 'engine runtime ready');
      expect(readyCall).toBeDefined();
      const payload = readyCall![2] as Record<string, unknown>;
      expect(payload).toHaveProperty('preflightMs');
      expect(payload).toHaveProperty('queueMs');
      expect(payload).toHaveProperty('gapMs');
      expect(payload).toHaveProperty('totalMs');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('在 StartGate 排队期间 close 会话后，获得 permit 的旧启动不得再拉起已关闭会话', async () => {
    const now = Date.now();
    const s1 = makeSession('agy-hold-1', 'antigravity', now, false);
    const s2 = makeSession('agy-hold-2', 'antigravity', now, false);
    const sQueued = makeSession('agy-queued', 'antigravity', now, false);
    const sessions = new Map<string, LiveSession>([
      ['agy-hold-1', s1],
      ['agy-hold-2', s2],
      ['agy-queued', sQueued],
    ]);
    const gates: Array<() => void> = [];
    const builtIds: string[] = [];
    const lifecycle = new SessionRuntimeLifecycle(
      makeHost(sessions, {
        buildAdapter: vi.fn(async (meta) => {
          builtIds.push(meta.id);
          return makeFakeAdapter({
            start: async () => {
              if (meta.id.startsWith('agy-hold')) {
                await new Promise<void>((r) => gates.push(r));
              }
              return { engineSessionId: `eng-${meta.id}` };
            },
          });
        }),
      }),
    );
    Object.defineProperty(lifecycle, 'lastSpawnAt', { get: () => 0, set: () => undefined });

    const p1 = lifecycle.startRuntime(s1);
    const p2 = lifecycle.startRuntime(s2);
    await vi.waitFor(() => expect(gates.length).toBe(2));

    const pQueued = lifecycle.startRuntime(sQueued);
    await Promise.resolve();
    // 模拟排队期间用户关闭会话
    sQueued.runtimeGen = (sQueued.runtimeGen ?? 0) + 1;
    sQueued.closedByUser = true;
    sQueued.meta.status = 'closed';

    for (const release of gates) release();
    await Promise.all([p1, p2, pQueued]);

    expect(builtIds).not.toContain('agy-queued');
    expect(sQueued.closedByUser).toBe(true);
    expect(sQueued.meta.status).toBe('closed');
  });

  it('StartGate 遇到系统时钟回拨时不会按旧时间戳长时间阻塞', async () => {
    vi.useFakeTimers();
    try {
      const gate = new SessionStartGate(2, 6);
      let lastSpawn = Date.now() + 3_600_000; // 模拟时钟回拨 1 小时
      const permit = await gate.acquire({
        engine: 'antigravity',
        minHeavyGapMs: 800,
        getLastHeavySpawnAt: () => lastSpawn,
        setLastHeavySpawnAt: (ts) => {
          lastSpawn = ts;
        },
      });
      permit.release();
      expect(lastSpawn).toBeLessThanOrEqual(Date.now() + 800);
    } finally {
      vi.useRealTimers();
    }
  });

  it('suspendIdleAdaptersForAntigravitySlot 忽略桌面焦点保护挂起空闲旧号会话，但保留运行中会话', () => {
    const now = Date.now();
    const s1 = makeSession('agy-s1', 'antigravity', now, true);
    s1.meta.antigravityAccountSlot = 1;
    const s2FocusIdle = makeSession('agy-s2-idle', 'antigravity', now, true);
    s2FocusIdle.meta.antigravityAccountSlot = 2;
    const s2Busy = makeSession('agy-s2-busy', 'antigravity', now, true);
    s2Busy.meta.antigravityAccountSlot = 2;
    s2Busy.meta.status = 'running';
    const sessions = new Map<string, LiveSession>([
      ['agy-s1', s1],
      ['agy-s2-idle', s2FocusIdle],
      ['agy-s2-busy', s2Busy],
    ]);
    const lifecycle = new SessionRuntimeLifecycle(
      makeHost(sessions, {
        isDesktopActiveSession: (id) => id === 'agy-s2-idle',
      }),
    );

    lifecycle.suspendIdleAdaptersForAntigravitySlot(2);
    expect(s1.adapter).toBeDefined();
    expect(s2FocusIdle.adapter).toBeUndefined();
    expect(s2Busy.adapter).toBeDefined();
  });
});
