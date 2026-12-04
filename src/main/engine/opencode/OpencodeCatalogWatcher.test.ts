import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../log/logger', () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import type { OpencodeCatalog, OpencodeIntegrationsSnapshot } from '@shared/types';
import type { OpencodeSseEvent } from './OpencodeEventHub';
import {
  OpencodeCatalogWatcher,
  pickRecentProjectDirectory,
  type OpencodeCatalogWatcherHostPort,
  type OpencodeCatalogWatcherHubPort,
} from './OpencodeCatalogWatcher';

function makeEnv(): {
  host: OpencodeCatalogWatcherHostPort;
  hub: OpencodeCatalogWatcherHubPort;
  setRunning: (running: boolean, gen?: number) => void;
  setDirectory: (dir: string | undefined) => void;
  setCatalogResult: (cat: OpencodeCatalog) => void;
  setIntegrationsResult: (snap: OpencodeIntegrationsSnapshot) => void;
  emitReady: () => void;
  emitExit: () => void;
  emitDirEvent: (evt: Partial<OpencodeSseEvent> & { type: string }) => void;
  getCatalogSpy: ReturnType<typeof vi.fn>;
  invalidateSpy: ReturnType<typeof vi.fn>;
  fetchIntegrationsSpy: ReturnType<typeof vi.fn>;
  readyListenerCount: () => number;
  exitListenerCount: () => number;
  dirListenerCount: () => number;
} {
  let running = true;
  let gen = 1;
  let activeDir: string | undefined = '/proj/a';
  let catalogResult: OpencodeCatalog = {
    models: [
      {
        slug: 'opencode/free-model',
        providerID: 'opencode',
        providerName: 'opencode',
        modelID: 'free-model',
        costInput: 0,
        costOutput: 0,
      },
    ],
    defaults: {},
    settled: true,
  };
  let integrationsResult: OpencodeIntegrationsSnapshot = {
    integrations: [
      {
        id: 'openai',
        name: 'ChatGPT',
        supportsOAuth: true,
        connections: [{ type: 'credential', id: 'cred-1', label: 'a@example.com', method: 'oauth' }],
      },
    ],
  };

  const readyListeners = new Set<() => void>();
  const exitListeners = new Set<() => void>();
  const dirListeners = new Set<(evt: OpencodeSseEvent) => void>();

  const invalidateSpy = vi.fn();
  const getCatalogSpy = vi.fn(async (_force?: boolean, _refresh?: boolean, _dir?: string) => catalogResult);
  const fetchIntegrationsSpy = vi.fn(async (_opts?: { directory?: string; startIfStopped?: boolean }) => integrationsResult);

  const host: OpencodeCatalogWatcherHostPort = {
    get running() {
      return running;
    },
    get gen() {
      return gen;
    },
    onReady: (fn) => {
      readyListeners.add(fn);
      return () => readyListeners.delete(fn);
    },
    onExit: (fn) => {
      exitListeners.add(fn);
      return () => exitListeners.delete(fn);
    },
    catalogDirectory: (explicit) => explicit?.trim() || activeDir,
    invalidateCatalogCache: invalidateSpy,
    getCatalog: getCatalogSpy,
    fetchIntegrations: fetchIntegrationsSpy,
  };

  const hub: OpencodeCatalogWatcherHubPort = {
    subscribeDirectory: (_dir, fn) => {
      dirListeners.add(fn);
      return () => dirListeners.delete(fn);
    },
  };

  return {
    host,
    hub,
    setRunning: (nextRunning, nextGen) => {
      running = nextRunning;
      if (nextGen !== undefined) gen = nextGen;
    },
    setDirectory: (dir) => {
      activeDir = dir;
    },
    setCatalogResult: (cat) => {
      catalogResult = cat;
    },
    setIntegrationsResult: (snap) => {
      integrationsResult = snap;
    },
    emitReady: () => {
      for (const fn of [...readyListeners]) fn();
    },
    emitExit: () => {
      for (const fn of [...exitListeners]) fn();
    },
    emitDirEvent: (evt) => {
      const full: OpencodeSseEvent = {
        id: evt.id ?? 'evt-1',
        created: evt.created ?? Date.now(),
        type: evt.type,
        data: evt.data ?? {},
        ...(evt.location ? { location: evt.location } : {}),
      };
      for (const fn of [...dirListeners]) fn(full);
    },
    getCatalogSpy,
    invalidateSpy,
    fetchIntegrationsSpy,
    readyListenerCount: () => readyListeners.size,
    exitListenerCount: () => exitListeners.size,
    dirListenerCount: () => dirListeners.size,
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

describe('pickRecentProjectDirectory', () => {
  it('prefers preferredEngine active work sessions on disk and skips archived/chat/missing paths', () => {
    const existing = new Set(['/work/claude-newest', '/work/oc-older', '/work/oc-newest']);
    const metas = [
      { engine: 'opencode', cwd: '/work/oc-archived', archived: true, chatMode: 'work', updatedAt: 9999 },
      { engine: 'opencode', cwd: '/work/oc-chat', archived: false, chatMode: 'chat', updatedAt: 9998 },
      { engine: 'opencode', cwd: '/work/oc-missing', archived: false, chatMode: 'work', updatedAt: 9997 },
      { engine: 'claude', cwd: '/work/claude-newest', archived: false, chatMode: 'work', updatedAt: 9000 },
      { engine: 'opencode', cwd: '/work/oc-older', archived: false, chatMode: 'work', updatedAt: 1000 },
      { engine: 'opencode', cwd: '/work/oc-newest', archived: false, chatMode: 'work', updatedAt: 5000 },
    ];

    expect(pickRecentProjectDirectory(metas, 'opencode', (p) => existing.has(p))).toBe('/work/oc-newest');
  });

  it('falls back to another engine valid work directory when preferredEngine has none', () => {
    const existing = new Set(['/work/codex-a', '/work/claude-b']);
    const metas = [
      { engine: 'codex', cwd: '/work/codex-a', archived: false, chatMode: 'work', updatedAt: 200 },
      { engine: 'claude', cwd: '/work/claude-b', archived: false, chatMode: 'work', updatedAt: 500 },
    ];

    expect(pickRecentProjectDirectory(metas, 'opencode', (p) => existing.has(p))).toBe('/work/claude-b');
    expect(pickRecentProjectDirectory(metas, 'opencode', () => false)).toBeUndefined();
  });
});

describe('OpencodeCatalogWatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('debounces model.updated / provider.updated / models-dev.refreshed SSE, invalidates other dirs, and deduplicates identical catalogs', async () => {
    const env = makeEnv();
    const onCatalogUpdated = vi.fn();
    const onIntegrationsUpdated = vi.fn();

    const watcher = new OpencodeCatalogWatcher(env.host, env.hub, {
      isEngineIdle: () => true,
      onCatalogUpdated,
      onIntegrationsUpdated,
      signalDebounceMs: 200,
      driftThrottleMs: 1_000,
    });
    await flushMicrotasks();

    // Burst across different discovery event types and another workspace directory
    env.emitDirEvent({ type: 'model.updated', location: { directory: '/proj/other' } });
    env.emitDirEvent({ type: 'provider.updated' });
    env.emitDirEvent({ type: 'models-dev.refreshed' });

    expect(env.invalidateSpy).toHaveBeenCalledWith('/proj/other');
    expect(env.getCatalogSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(200);
    await flushMicrotasks();

    // Never passes force=true on async SSE refresh
    expect(env.getCatalogSpy).toHaveBeenCalledTimes(1);
    expect(env.getCatalogSpy).toHaveBeenCalledWith(false, true);
    expect(onCatalogUpdated).toHaveBeenCalledTimes(1);

    // Repeating with identical catalog signature must not re-emit to renderer
    env.emitDirEvent({ type: 'model.updated' });
    await vi.advanceTimersByTimeAsync(200);
    await flushMicrotasks();
    expect(env.getCatalogSpy).toHaveBeenCalledTimes(2);
    expect(onCatalogUpdated).toHaveBeenCalledTimes(1);

    // Changed catalog signature pushes update
    env.setCatalogResult({
      models: [
        {
          slug: 'openai/gpt-5.4',
          providerID: 'openai',
          providerName: 'ChatGPT',
          modelID: 'gpt-5.4',
        },
      ],
      defaults: { openai: 'gpt-5.4' },
      settled: true,
    });
    env.emitDirEvent({ type: 'provider.updated' });
    await vi.advanceTimersByTimeAsync(200);
    await flushMicrotasks();
    expect(onCatalogUpdated).toHaveBeenCalledTimes(2);

    watcher.dispose();
  });

  it('restarts serve via getCatalog(true) when external credentials drift while idle and re-baselines afterwards', async () => {
    const env = makeEnv();
    const onCatalogUpdated = vi.fn();
    const onIntegrationsUpdated = vi.fn();

    const watcher = new OpencodeCatalogWatcher(env.host, env.hub, {
      isEngineIdle: () => true,
      onCatalogUpdated,
      onIntegrationsUpdated,
      signalDebounceMs: 100,
      driftThrottleMs: 1_000,
    });
    await flushMicrotasks();
    expect(onIntegrationsUpdated).toHaveBeenCalledTimes(1);

    // Simulate external CLI `opencode auth switch` modifying active credential order
    const switchedSnap: OpencodeIntegrationsSnapshot = {
      integrations: [
        {
          id: 'openai',
          name: 'ChatGPT',
          supportsOAuth: true,
          connections: [
            { type: 'credential', id: 'cred-2', label: 'b@example.com', method: 'oauth' },
            { type: 'credential', id: 'cred-1', label: 'a@example.com', method: 'oauth' },
          ],
        },
      ],
    };
    env.setIntegrationsResult(switchedSnap);

    const res = await watcher.checkExternalCredentialDrift({ force: true });
    expect(env.getCatalogSpy).toHaveBeenCalledTimes(1);
    expect(env.getCatalogSpy).toHaveBeenCalledWith(true);
    expect(onCatalogUpdated).toHaveBeenCalledTimes(1);
    expect(res).toEqual(switchedSnap);
    expect(onIntegrationsUpdated).toHaveBeenLastCalledWith(switchedSnap);

    // Subsequent forced check with same snapshot must NOT restart again
    const res2 = await watcher.checkExternalCredentialDrift({ force: true });
    expect(env.getCatalogSpy).toHaveBeenCalledTimes(1);
    expect(res2).toEqual(switchedSnap);

    watcher.dispose();
  });

  it('defers restart when busy with credentialsStale=true and restarts upon onEngineIdle()', async () => {
    const env = makeEnv();
    let idle = false;
    const onCatalogUpdated = vi.fn();
    const onIntegrationsUpdated = vi.fn();

    const watcher = new OpencodeCatalogWatcher(env.host, env.hub, {
      isEngineIdle: () => idle,
      onCatalogUpdated,
      onIntegrationsUpdated,
      signalDebounceMs: 100,
      driftThrottleMs: 1_000,
    });
    await flushMicrotasks();

    const nextSnap: OpencodeIntegrationsSnapshot = {
      integrations: [
        {
          id: 'github-copilot',
          name: 'GitHub Copilot',
          supportsOAuth: true,
          connections: [{ type: 'credential', id: 'gh-1', label: 'gh', method: 'oauth' }],
        },
      ],
    };
    env.setIntegrationsResult(nextSnap);

    const busyRes = await watcher.checkExternalCredentialDrift({ force: true });
    expect(env.getCatalogSpy).not.toHaveBeenCalled();
    expect(busyRes.credentialsStale).toBe(true);
    expect(onIntegrationsUpdated).toHaveBeenLastCalledWith({ ...nextSnap, credentialsStale: true });

    // Even while idle check runs later, throttle shouldn't lose credentialsStale before onEngineIdle
    await watcher.onEngineIdle();
    expect(env.getCatalogSpy).not.toHaveBeenCalled();

    idle = true;
    await watcher.onEngineIdle();
    expect(env.getCatalogSpy).toHaveBeenCalledTimes(1);
    expect(env.getCatalogSpy).toHaveBeenCalledWith(true);
    expect(onIntegrationsUpdated).toHaveBeenLastCalledWith(nextSnap);

    // Calling onEngineIdle again after clearing stale is a no-op
    await watcher.onEngineIdle();
    expect(env.getCatalogSpy).toHaveBeenCalledTimes(1);

    watcher.dispose();
  });

  it('syncs baseline on in-process credential.switched SSE and refreshes catalog without force restart', async () => {
    const env = makeEnv();
    const onCatalogUpdated = vi.fn();
    const onIntegrationsUpdated = vi.fn();

    const watcher = new OpencodeCatalogWatcher(env.host, env.hub, {
      isEngineIdle: () => true,
      onCatalogUpdated,
      onIntegrationsUpdated,
      signalDebounceMs: 150,
      driftThrottleMs: 1_000,
    });
    await flushMicrotasks();

    const switchedSnap: OpencodeIntegrationsSnapshot = {
      integrations: [
        {
          id: 'openai',
          name: 'ChatGPT',
          supportsOAuth: true,
          connections: [{ type: 'credential', id: 'cred-2', label: 'b@example.com', method: 'oauth' }],
        },
      ],
    };
    env.setIntegrationsResult(switchedSnap);
    env.emitDirEvent({ type: 'credential.switched' });

    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    // Schedule after credential.switched runs refreshIntegrationsFromSse → schedules catalog refresh
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();

    expect(env.getCatalogSpy).toHaveBeenCalledWith(false, true);
    expect(env.getCatalogSpy).not.toHaveBeenCalledWith(true);

    // Baseline was updated from SSE — subsequent drift check does NOT trigger force restart
    await watcher.checkExternalCredentialDrift({ force: true });
    expect(env.getCatalogSpy).not.toHaveBeenCalledWith(true);

    watcher.dispose();
  });

  it('pushes needsAuth updates without restarting serve when credential order is unchanged', async () => {
    const env = makeEnv();
    const onCatalogUpdated = vi.fn();
    const onIntegrationsUpdated = vi.fn();

    const watcher = new OpencodeCatalogWatcher(env.host, env.hub, {
      isEngineIdle: () => true,
      onCatalogUpdated,
      onIntegrationsUpdated,
      signalDebounceMs: 100,
      driftThrottleMs: 1_000,
    });
    await flushMicrotasks();
    expect(onIntegrationsUpdated).toHaveBeenCalledTimes(1);

    const needsAuthSnap: OpencodeIntegrationsSnapshot = {
      integrations: [
        {
          id: 'openai',
          name: 'ChatGPT',
          supportsOAuth: true,
          connections: [
            {
              type: 'credential',
              id: 'cred-1',
              label: 'a@example.com',
              method: 'oauth',
              needsAuth: { message: 'Token expired', url: 'https://auth.example.com/reauth' },
            },
          ],
        },
      ],
    };
    env.setIntegrationsResult(needsAuthSnap);

    const res = await watcher.checkExternalCredentialDrift({ force: true });
    expect(res).toEqual(needsAuthSnap);
    expect(env.getCatalogSpy).not.toHaveBeenCalled();
    expect(onIntegrationsUpdated).toHaveBeenCalledTimes(2);

    watcher.dispose();
  });

  it('unsubscribes listeners and cancels pending timers on dispose()', async () => {
    const env = makeEnv();
    const watcher = new OpencodeCatalogWatcher(env.host, env.hub, {
      isEngineIdle: () => true,
      onCatalogUpdated: vi.fn(),
      onIntegrationsUpdated: vi.fn(),
      signalDebounceMs: 200,
      driftThrottleMs: 1_000,
    });
    await flushMicrotasks();

    expect(env.readyListenerCount()).toBe(1);
    expect(env.exitListenerCount()).toBe(1);
    expect(env.dirListenerCount()).toBe(1);

    env.emitDirEvent({ type: 'model.updated' });
    watcher.dispose();

    expect(env.readyListenerCount()).toBe(0);
    expect(env.exitListenerCount()).toBe(0);
    expect(env.dirListenerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();
    expect(env.getCatalogSpy).not.toHaveBeenCalled();
  });

  it('does not falsely restart when switching between directories with different MCP credentials', async () => {
    const env = makeEnv();
    const byDir: Record<string, OpencodeIntegrationsSnapshot> = {
      '/proj/a': {
        integrations: [
          {
            id: 'openai',
            name: 'ChatGPT',
            supportsOAuth: true,
            connections: [{ type: 'credential', id: 'cred-1', label: 'a@example.com', method: 'oauth' }],
          },
        ],
      },
      '/proj/b': {
        integrations: [
          {
            id: 'openai',
            name: 'ChatGPT',
            supportsOAuth: true,
            connections: [{ type: 'credential', id: 'cred-1', label: 'a@example.com', method: 'oauth' }],
          },
          {
            id: 'mcp-github',
            name: 'GitHub MCP',
            supportsOAuth: true,
            connections: [{ type: 'credential', id: 'cred-mcp', label: 'gh', method: 'oauth' }],
          },
        ],
      },
    };
    env.fetchIntegrationsSpy.mockImplementation(async (opts?: { directory?: string }) => {
      return byDir[opts?.directory ?? '/proj/a'] ?? { integrations: [] };
    });

    const watcher = new OpencodeCatalogWatcher(env.host, env.hub, {
      isEngineIdle: () => true,
      onCatalogUpdated: vi.fn(),
      onIntegrationsUpdated: vi.fn(),
      signalDebounceMs: 100,
      driftThrottleMs: 1_000,
    });
    await flushMicrotasks();

    env.setDirectory('/proj/b');
    await watcher.checkExternalCredentialDrift({ force: true });
    expect(env.getCatalogSpy).not.toHaveBeenCalled();

    env.setDirectory('/proj/a');
    await watcher.checkExternalCredentialDrift({ force: true });
    expect(env.getCatalogSpy).not.toHaveBeenCalled();

    watcher.dispose();
  });

  it('preserves pending credentialsStale across integration.updated SSE and still restarts on idle', async () => {
    const env = makeEnv();
    let idle = false;
    const onIntegrationsUpdated = vi.fn();

    const watcher = new OpencodeCatalogWatcher(env.host, env.hub, {
      isEngineIdle: () => idle,
      onCatalogUpdated: vi.fn(),
      onIntegrationsUpdated,
      signalDebounceMs: 100,
      driftThrottleMs: 1_000,
    });
    await flushMicrotasks();

    // Busy + external CLI switched credential → marks credentialsStale: true
    env.setIntegrationsResult({
      integrations: [
        {
          id: 'openai',
          name: 'ChatGPT',
          supportsOAuth: true,
          connections: [{ type: 'credential', id: 'cred-2', label: 'b@example.com', method: 'oauth' }],
        },
      ],
    });
    const busySnap = await watcher.checkExternalCredentialDrift({ force: true });
    expect(busySnap.credentialsStale).toBe(true);
    expect(env.getCatalogSpy).not.toHaveBeenCalled();

    // Runtime needs_auth triggers integration.updated SSE while busy — must NOT swallow credentialsStale
    env.setIntegrationsResult({
      integrations: [
        {
          id: 'openai',
          name: 'ChatGPT',
          supportsOAuth: true,
          connections: [
            {
              type: 'credential',
              id: 'cred-2',
              label: 'b@example.com',
              method: 'oauth',
              needsAuth: { message: 'Re-auth', url: 'https://auth.example.com/reauth' },
            },
          ],
        },
      ],
    });
    env.emitDirEvent({ type: 'integration.updated' });
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(onIntegrationsUpdated.mock.calls.at(-1)?.[0]).toMatchObject({ credentialsStale: true });

    // Once idle, deferred restart still fires
    idle = true;
    await watcher.onEngineIdle();
    expect(env.getCatalogSpy).toHaveBeenCalledWith(true);

    watcher.dispose();
  });

  it('skips empty pre-activation seed baseline, handles serverStopped, re-attaches on exit→ready, and detects costOutput/defaults changes', async () => {
    const env = makeEnv();
    env.setIntegrationsResult({ integrations: [] });
    const onCatalogUpdated = vi.fn();

    const watcher = new OpencodeCatalogWatcher(env.host, env.hub, {
      isEngineIdle: () => true,
      onCatalogUpdated,
      onIntegrationsUpdated: vi.fn(),
      signalDebounceMs: 100,
      driftThrottleMs: 1_000,
    });
    await flushMicrotasks();

    // Plugins activate later and populate integrations without integration.updated SSE:
    // first drift check seeds baseline without falsely restarting serve.
    env.setIntegrationsResult({
      integrations: [
        {
          id: 'openai',
          name: 'ChatGPT',
          supportsOAuth: true,
          connections: [{ type: 'credential', id: 'cred-1', label: 'a@example.com', method: 'oauth' }],
        },
      ],
    });
    await watcher.checkExternalCredentialDrift({ force: true });
    expect(env.getCatalogSpy).not.toHaveBeenCalled();

    // costOutput/defaults update triggers fresh catalog push
    env.emitDirEvent({ type: 'model.updated' });
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(onCatalogUpdated).toHaveBeenCalledTimes(1);

    env.setCatalogResult({
      models: [
        {
          slug: 'opencode/free-model',
          providerID: 'opencode',
          providerName: 'opencode',
          modelID: 'free-model',
          costInput: 0,
          costOutput: 1.5,
        },
      ],
      defaults: { opencode: 'free-model' },
      settled: true,
    });
    env.emitDirEvent({ type: 'model.updated' });
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(onCatalogUpdated).toHaveBeenCalledTimes(2);

    // Server exits → returns serverStopped: true and unsubscribes dir listener
    env.emitExit();
    env.setRunning(false, 2);
    expect(env.dirListenerCount()).toBe(0);
    expect(await watcher.getIntegrationsSnapshot()).toEqual({ integrations: [], serverStopped: true });

    // Server comes back ready → re-attaches dir listener & re-seeds new gen
    env.setRunning(true, 2);
    env.emitReady();
    await flushMicrotasks();
    expect(env.dirListenerCount()).toBe(1);

    watcher.dispose();
  });

  it('★ integration.updated 与切号后的 credential.updated 不得先于漂移检查覆盖全局基线', async () => {
    const env = makeEnv();
    const onIntegrationsUpdated = vi.fn();
    const watcher = new OpencodeCatalogWatcher(env.host, env.hub, {
      isEngineIdle: () => true,
      onCatalogUpdated: vi.fn(),
      onIntegrationsUpdated,
      signalDebounceMs: 100,
      driftThrottleMs: 1_000,
    });
    await flushMicrotasks();

    // 外部 CLI 切号（cred-1 → cred-2），随后触发 integration.updated（非切号事件）与
    // 含新激活凭据的 credential.updated；全局基线必须仍保留 cred-1 直到重启 sync 完成。
    env.setIntegrationsResult({
      integrations: [
        {
          id: 'openai',
          name: 'ChatGPT',
          supportsOAuth: true,
          connections: [{ type: 'credential', id: 'cred-2', label: 'b@example.com', method: 'oauth' }],
        },
      ],
    });
    env.emitDirEvent({ type: 'integration.updated' });
    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    // integration.updated 不得先于 drift check 覆盖 openai 的既有基线 cred-1 → drift check 命中重绑定
    await watcher.checkExternalCredentialDrift({ force: true });
    expect(env.getCatalogSpy).toHaveBeenCalledWith(true);

    // 另一场景：credential.updated 携带新激活凭据（index 0 变更），基线仍保留 cred-2 → 触发第二次重绑定
    env.setIntegrationsResult({
      integrations: [
        {
          id: 'openai',
          name: 'ChatGPT',
          supportsOAuth: true,
          connections: [{ type: 'credential', id: 'cred-3', label: 'c@example.com', method: 'oauth' }],
        },
      ],
    });
    env.emitDirEvent({ type: 'credential.updated', data: { integrationID: 'openai' } });
    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    await watcher.checkExternalCredentialDrift({ force: true });
    expect(env.getCatalogSpy.mock.calls.filter((c) => c[0] === true)).toHaveLength(2);

    watcher.dispose();
  });

  it('★ 跨工作目录（A 忙时切号 → B 触发漂移检查）仍保留全局凭据基线并在空闲维护完成后通知队列', async () => {
    const env = makeEnv();
    let idle = false;
    const onIntegrationsUpdated = vi.fn();
    const onMaintenanceCleared = vi.fn();
    const watcher = new OpencodeCatalogWatcher(env.host, env.hub, {
      isEngineIdle: () => idle,
      onCatalogUpdated: vi.fn(),
      onIntegrationsUpdated,
      onMaintenanceCleared,
      signalDebounceMs: 100,
      driftThrottleMs: 1_000,
    });
    await flushMicrotasks();
    expect(watcher.hasPendingCredentialSync()).toBe(false);

    // 忙时外部发生切号 cred-1 → cred-2（未发内置 credential.switched，由 drift check 标为 stale）
    env.setIntegrationsResult({
      integrations: [
        {
          id: 'openai',
          name: 'ChatGPT',
          supportsOAuth: true,
          connections: [{ type: 'credential', id: 'cred-2', label: 'b@example.com', method: 'oauth' }],
        },
      ],
    });
    await watcher.checkExternalCredentialDrift({ force: true });
    expect(watcher.hasPendingCredentialSync()).toBe(true);
    expect(onIntegrationsUpdated).toHaveBeenLastCalledWith(
      expect.objectContaining({ credentialsStale: true }),
    );

    // 切到全新工作目录 /proj/b 执行漂移检查（仍在忙）：全局 baselineByIntegration 仍记着
    // openai=cred-1，不得把 /proj/b 的首次读取误当成干净基线而冲掉 credentialsStale！
    env.setDirectory('/proj/b');
    const snapInB = await watcher.checkExternalCredentialDrift({ force: true });
    expect(snapInB.credentialsStale).toBe(true);
    expect(watcher.hasPendingCredentialSync()).toBe(true);

    // 对话空闲后 onEngineIdle 执行重启并更新基线、清标志并唤醒队列维护完成回调
    idle = true;
    await watcher.onEngineIdle();
    expect(env.getCatalogSpy).toHaveBeenCalledWith(true);
    expect(watcher.hasPendingCredentialSync()).toBe(false);
    expect(onMaintenanceCleared).toHaveBeenCalledTimes(1);

    watcher.dispose();
  });

  it('★ driftInFlight 按目录隔离：并发检查不同目录时后发者等待前一在途后重新按自身目录拉取', async () => {
    const env = makeEnv();
    let resolveA!: (v: OpencodeIntegrationsSnapshot) => void;
    let calls = 0;
    env.fetchIntegrationsSpy.mockImplementation(async (opts?: { directory?: string }) => {
      calls += 1;
      if (calls === 1) {
        return {
          integrations: [
            {
              id: 'openai',
              name: 'ChatGPT',
              supportsOAuth: true,
              connections: [{ type: 'credential', id: 'cred-1', label: 'a@example.com', method: 'oauth' }],
            },
          ],
        };
      }
      if (opts?.directory === '/proj/a') {
        return new Promise<OpencodeIntegrationsSnapshot>((res) => {
          resolveA = res;
        });
      }
      return {
        integrations: [
          {
            id: 'openai',
            name: 'ChatGPT',
            supportsOAuth: true,
            connections: [{ type: 'credential', id: 'cred-b', label: 'b@example.com', method: 'oauth' }],
          },
        ],
      };
    });

    const watcher = new OpencodeCatalogWatcher(env.host, env.hub, {
      isEngineIdle: () => true,
      onCatalogUpdated: vi.fn(),
      onIntegrationsUpdated: vi.fn(),
      signalDebounceMs: 100,
      driftThrottleMs: 1_000,
    });
    await flushMicrotasks();

    const pA = watcher.checkExternalCredentialDrift({ force: true });
    env.setDirectory('/proj/b');
    const pB = watcher.checkExternalCredentialDrift({ force: true });
    await flushMicrotasks();

    resolveA({
      integrations: [
        {
          id: 'openai',
          name: 'ChatGPT',
          supportsOAuth: true,
          connections: [{ type: 'credential', id: 'cred-1', label: 'a@example.com', method: 'oauth' }],
        },
      ],
    });
    await pA;
    const snapB = await pB;
    expect(snapB.integrations[0]?.connections[0]?.id).toBe('cred-b');
    expect(env.fetchIntegrationsSpy.mock.calls.some((c) => c[0]?.directory === '/proj/b')).toBe(true);

    watcher.dispose();
  });
});
