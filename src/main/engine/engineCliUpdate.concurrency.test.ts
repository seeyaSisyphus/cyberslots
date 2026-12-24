/**
 * engineCliUpdate.concurrency.test — 全局 CLI 升级/回退信号量串行化与锁顺序回归测试。
 *
 * 覆盖：
 *  1. 不同引擎且无共享 npm prefix（claude npm vs omp self）并发升级时经全局信号量(1)严格串行（maxConcurrent === 1）；
 *  2. 等待全局槽位期间取消第二个引擎（update 或 rollback）：立刻移出等待队列、返回 cancelled、
 *     不触发其 stopEngine / npm / rollback 执行器，且不影响在途引擎；
 *  3. 升级与回退共享同一全局信号量，并严格遵守锁顺序 global -> withNpmPrefixLock；
 *  4. 外部持有同 prefix 锁时，等待 prefix 锁仍遵守 global -> prefix 并支持取消；
 *  5. 持有全局槽位期间取消为协作式，未结束前绝不提前放行下一引擎；
 *  6. 执行器抛错（含破坏性阶段抛错需回滚）时，回滚完成前不释放槽位，结束后下一引擎正常推进。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, EngineId } from '@shared/types';

const state = vi.hoisted(() => ({
  spawnFn: vi.fn(),
  npmPrefix: '/opt/prefix-global',
  packages: {
    claude: '@anthropic-ai/claude-code',
    codex: '@openai/codex',
  } as Record<string, string>,
  onPrefixLockEnter: undefined as ((prefix: string) => void) | undefined,
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('./spawnProbe', () => ({
  spawnProbe: (...args: unknown[]) => state.spawnFn(...args),
  spawnProbeWithProgress: (...args: unknown[]) => state.spawnFn(...args),
}));

vi.mock('./cliUpdateDiscovery', async (orig) => {
  const actual = await orig<typeof import('./cliUpdateDiscovery')>();
  return {
    ...actual,
    npmGlobalPrefix: () => state.npmPrefix,
    npmGlobalPrefixAsync: async () => state.npmPrefix,
    npmRegistry: () => 'https://registry.npmjs.org',
    npmRegistryAsync: async () => 'https://registry.npmjs.org',
    npmCacheDirAsync: async () => '/tmp/cs-cli-concurrency-cache',
    latestFor: vi.fn(async () => ({ value: '9.9.9' })),
    locateNpmAnchor: (candidates: string[]) => {
      const hit = candidates.find((c) => c.includes('node_modules'));
      if (!hit) return undefined;
      for (const packageName of Object.values(state.packages)) {
        if (hit.includes(packageName)) {
          return {
            packageName,
            prefix: state.npmPrefix,
            packageRoot: `${state.npmPrefix}/node_modules/${packageName}`,
            entry: hit,
          };
        }
      }
      return undefined;
    },
    npmLaunch: (args: string[]) => ({
      command: 'node',
      args: ['npm-cli.js', ...args],
      viaNpmCli: true,
    }),
    checkSelfUpdate: vi.fn(async (engine: string) =>
      engine === 'omp'
        ? { current: '1.0.0', latest: '2.0.0', hasUpdate: true }
        : undefined,
    ),
  };
});

vi.mock('./cliUpdateNpmBackup', async (orig) => {
  const actual = await orig<typeof import('./cliUpdateNpmBackup')>();
  return {
    ...actual,
    withNpmPrefixLock: async <T>(
      prefix: string,
      opts: Parameters<typeof actual.withNpmPrefixLock>[1],
      fn: () => Promise<T>,
    ): Promise<T> => {
      state.onPrefixLockEnter?.(prefix);
      return actual.withNpmPrefixLock(prefix, opts, fn);
    },
  };
});

vi.mock('./plugins', () => ({
  ENGINE_PLUGINS: {},
  enginePlugin: (id: string) => ({
    cliSpec: {
      npmPackage: state.packages[id],
      allowScripts: [],
      resolve: () => {
        const pkg = state.packages[id];
        if (pkg) {
          return {
            command: `${state.npmPrefix}/node_modules/${pkg}/cli.js`,
            args: [],
            installType: 'npm',
          };
        }
        if (id === 'omp') {
          return { command: '/opt/omp/omp', args: [], installType: 'native' };
        }
        return { command: id, args: [], shell: true, installType: 'path' };
      },
      ...(id === 'omp' ? { selfUpdater: { updateArgs: ['update'] } } : {}),
    },
  }),
}));

vi.mock('../config/engineConfigs', () => ({
  invalidateEngineConfigVersionCache: vi.fn(),
}));

vi.mock('./pi/piCatalog', () => ({
  clearPiCatalog: vi.fn(),
}));

import { recordCliUpgradeSuccess } from './cliUpdateHistory';
import { resetNpmPrefixLocks, withNpmPrefixLock } from './cliUpdateNpmBackup';
import {
  globalCliUpdateSemaphore,
  resetEngineCliUpdateQueue,
  resetEngineCliUpdateRunning,
  resetEngineCliUpdateStableInfo,
} from './cliUpdateState';
import {
  cancelEngineCliUpdate,
  engineCliUpdateRunning,
  runEngineCliRollback,
  runEngineCliUpdate,
  type EngineCliUpdateDeps,
} from './engineCliUpdate';

const settings = {} as AppSettings;
let tempDir: string;

function makeDeps(
  readCurrent: (engine: EngineId) => Promise<string | undefined>,
  stopEngine: (engine: EngineId) => Promise<void> = vi.fn(async () => undefined),
): EngineCliUpdateDeps {
  return {
    markerDir: tempDir,
    gate: { busySessions: () => 0, stopEngine },
    readCurrent,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function labelForSpec(spec: { command: string; args: string[] }): string {
  if (spec.command === '/opt/omp/omp') return 'omp:self';
  return spec.args.find((a) => !a.startsWith('-') && a.includes('@')) ?? spec.command;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'cs-cli-global-sem-'));
  state.spawnFn.mockReset();
  state.onPrefixLockEnter = undefined;
  resetEngineCliUpdateRunning();
  resetEngineCliUpdateQueue();
  resetEngineCliUpdateStableInfo();
  resetNpmPrefixLocks();
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  expect(globalCliUpdateSemaphore.activeCount).toBe(0);
  expect(globalCliUpdateSemaphore.waitingCount).toBe(0);
});

describe('全局 CLI 升级/回退信号量并发与锁顺序', () => {
  it('不同引擎且无共享 npm prefix（claude npm vs omp self）并发升级严格串行（maxConcurrent === 1）', async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const firstStarted = deferred();
    const firstGate = deferred();

    state.spawnFn.mockImplementation(async (spec: { command: string; args: string[] }) => {
      const target = labelForSpec(spec);
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`start:${target}`);
      if (target.startsWith('@anthropic-ai/claude-code@')) {
        firstStarted.resolve();
        await firstGate.promise;
      }
      active -= 1;
      order.push(`end:${target}`);
      return { status: 0, stdout: 'ok', stderr: '', timedOut: false };
    });

    const pClaude = runEngineCliUpdate(
      'claude',
      settings,
      makeDeps(vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('9.9.9')),
      { allowUncertified: true },
    );
    await firstStarted.promise;

    const pOmp = runEngineCliUpdate(
      'omp',
      settings,
      makeDeps(vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0')),
      { allowUncertified: true },
    );

    let rClaude: Awaited<typeof pClaude>;
    let rOmp: Awaited<typeof pOmp>;
    try {
      await vi.waitFor(() => expect(globalCliUpdateSemaphore.waitingCount).toBe(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(order).toEqual(['start:@anthropic-ai/claude-code@9.9.9']);
      expect(globalCliUpdateSemaphore.activeCount).toBe(1);
    } finally {
      firstGate.resolve();
      [rClaude, rOmp] = await Promise.all([pClaude, pOmp]);
    }

    expect(rClaude!.ok).toBe(true);
    expect(rOmp!.ok).toBe(true);
    expect(maxActive).toBe(1);
    expect(order).toEqual([
      'start:@anthropic-ai/claude-code@9.9.9',
      'end:@anthropic-ai/claude-code@9.9.9',
      'start:omp:self',
      'end:omp:self',
    ]);
  });

  it('等待全局槽位期间取消第二个引擎（omp self update）：干净移除等待者且不影响在途引擎', async () => {
    const claudeStarted = deferred();
    const claudeGate = deferred();
    const executed: string[] = [];
    const ompStop = vi.fn(async () => undefined);
    const prefixLockCalls: string[] = [];
    state.onPrefixLockEnter = (prefix) => prefixLockCalls.push(prefix);

    state.spawnFn.mockImplementation(async (spec: { command: string; args: string[] }) => {
      const target = labelForSpec(spec);
      executed.push(target);
      if (target.startsWith('@anthropic-ai/claude-code@')) {
        claudeStarted.resolve();
        await claudeGate.promise;
      }
      return { status: 0, stdout: 'ok', stderr: '', timedOut: false };
    });

    const pClaude = runEngineCliUpdate(
      'claude',
      settings,
      makeDeps(vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('9.9.9')),
      { allowUncertified: true },
    );
    await claudeStarted.promise;

    const pOmp = runEngineCliUpdate(
      'omp',
      settings,
      makeDeps(vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0'), ompStop),
      { allowUncertified: true },
    );

    try {
      await vi.waitFor(() => expect(globalCliUpdateSemaphore.waitingCount).toBe(1));
      expect(engineCliUpdateRunning()).toContain('omp');

      expect(cancelEngineCliUpdate('omp')).toBe(true);
      const ompRes = await pOmp;
      expect(ompRes).toMatchObject({ ok: false, engine: 'omp', code: 'cancelled' });
      expect(globalCliUpdateSemaphore.waitingCount).toBe(0);
      expect(globalCliUpdateSemaphore.activeCount).toBe(1);
      expect(ompStop).not.toHaveBeenCalled();
      expect(prefixLockCalls).toEqual([state.npmPrefix]);
    } finally {
      claudeGate.resolve();
      await Promise.allSettled([pClaude, pOmp]);
    }

    const claudeRes = await pClaude;
    expect(claudeRes.ok).toBe(true);
    expect(executed).toEqual(['@anthropic-ai/claude-code@9.9.9']);
  });

  it('升级与回退共享同一全局信号量，并严格保持锁顺序 global -> withNpmPrefixLock', async () => {
    recordCliUpgradeSuccess(tempDir, { engine: 'codex', from: '1.0.0', to: '2.0.0' });
    const lockOrderChecks: Array<{ prefix: string; globalActive: number }> = [];
    state.onPrefixLockEnter = (prefix) => {
      lockOrderChecks.push({ prefix, globalActive: globalCliUpdateSemaphore.activeCount });
    };

    let active = 0;
    let maxActive = 0;
    const events: string[] = [];
    const updateStarted = deferred();
    const updateGate = deferred();

    state.spawnFn.mockImplementation(async (spec: { command: string; args: string[] }) => {
      const target = labelForSpec(spec);
      active += 1;
      maxActive = Math.max(maxActive, active);
      events.push(`start:${target}`);
      if (target.startsWith('@anthropic-ai/claude-code@')) {
        updateStarted.resolve();
        await updateGate.promise;
      }
      active -= 1;
      events.push(`end:${target}`);
      return { status: 0, stdout: 'ok', stderr: '', timedOut: false };
    });

    const pUpdate = runEngineCliUpdate(
      'claude',
      settings,
      makeDeps(vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('9.9.9')),
      { allowUncertified: true },
    );
    await updateStarted.promise;

    const pRollback = runEngineCliRollback(
      'codex',
      '1.0.0',
      settings,
      makeDeps(vi.fn().mockResolvedValueOnce('2.0.0').mockResolvedValue('1.0.0')),
    );

    let rUpdate: Awaited<typeof pUpdate>;
    let rRollback: Awaited<typeof pRollback>;
    try {
      await vi.waitFor(() => expect(globalCliUpdateSemaphore.waitingCount).toBe(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(events).toEqual(['start:@anthropic-ai/claude-code@9.9.9']);
    } finally {
      updateGate.resolve();
      [rUpdate, rRollback] = await Promise.all([pUpdate, pRollback]);
    }

    expect(rUpdate!.ok).toBe(true);
    expect(rRollback!).toMatchObject({ ok: true, engine: 'codex', action: 'rollback', from: '2.0.0', to: '1.0.0' });
    expect(maxActive).toBe(1);
    expect(lockOrderChecks).toEqual([
      { prefix: state.npmPrefix, globalActive: 1 },
      { prefix: state.npmPrefix, globalActive: 1 },
    ]);
    expect(events).toEqual([
      'start:@anthropic-ai/claude-code@9.9.9',
      'end:@anthropic-ai/claude-code@9.9.9',
      'start:@openai/codex@1.0.0',
      'end:@openai/codex@1.0.0',
    ]);
  });

  it('等待全局槽位期间取消回退：干净移除等待者且不影响在途升级', async () => {
    recordCliUpgradeSuccess(tempDir, { engine: 'codex', from: '1.0.0', to: '2.0.0' });
    const updateStarted = deferred();
    const updateGate = deferred();
    const codexStop = vi.fn(async () => undefined);
    const prefixLockCalls: string[] = [];
    state.onPrefixLockEnter = (prefix) => prefixLockCalls.push(prefix);

    state.spawnFn.mockImplementation(async (spec: { command: string; args: string[] }) => {
      if (labelForSpec(spec).startsWith('@anthropic-ai/claude-code@')) {
        updateStarted.resolve();
        await updateGate.promise;
      }
      return { status: 0, stdout: 'ok', stderr: '', timedOut: false };
    });

    const pUpdate = runEngineCliUpdate(
      'claude',
      settings,
      makeDeps(vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('9.9.9')),
      { allowUncertified: true },
    );
    await updateStarted.promise;

    const pRollback = runEngineCliRollback(
      'codex',
      '1.0.0',
      settings,
      makeDeps(vi.fn().mockResolvedValueOnce('2.0.0').mockResolvedValue('1.0.0'), codexStop),
    );

    try {
      await vi.waitFor(() => expect(globalCliUpdateSemaphore.waitingCount).toBe(1));
      expect(cancelEngineCliUpdate('codex')).toBe(true);
      const rRollback = await pRollback;
      expect(rRollback).toMatchObject({ ok: false, engine: 'codex', action: 'rollback', code: 'cancelled' });
      expect(globalCliUpdateSemaphore.waitingCount).toBe(0);
      expect(codexStop).not.toHaveBeenCalled();
      expect(prefixLockCalls).toEqual([state.npmPrefix]);
    } finally {
      updateGate.resolve();
      await Promise.allSettled([pUpdate, pRollback]);
    }

    expect((await pUpdate).ok).toBe(true);
  });

  it('持槽执行期间若外部占住同 prefix 锁，等待 prefix 锁仍遵守 global -> prefix 并支持取消', async () => {
    const extHold = deferred();
    const extEntered = deferred();
    const extPromise = withNpmPrefixLock(state.npmPrefix, {}, async () => {
      extEntered.resolve();
      await extHold.promise;
    });
    await extEntered.promise;

    const claudeStop = vi.fn(async () => undefined);
    const pClaude = runEngineCliUpdate(
      'claude',
      settings,
      makeDeps(vi.fn().mockResolvedValue('1.0.0'), claudeStop),
      { allowUncertified: true },
    );

    try {
      await vi.waitFor(() => expect(globalCliUpdateSemaphore.activeCount).toBe(1));
      expect(cancelEngineCliUpdate('claude')).toBe(true);
      const res = await pClaude;
      expect(res).toMatchObject({ ok: false, engine: 'claude', code: 'cancelled' });
      expect(claudeStop).not.toHaveBeenCalled();
    } finally {
      extHold.resolve();
      await extPromise;
      await pClaude.catch(() => undefined);
    }
  });

  it('持槽阶段取消保持协作式：当前操作未结束前绝不提前释放槽位放行下一引擎', async () => {
    const stopGate = deferred();
    const stopStarted = deferred();
    const events: string[] = [];

    state.spawnFn.mockImplementation(async (spec: { command: string; args: string[] }) => {
      events.push(`spawn:${labelForSpec(spec)}`);
      return { status: 0, stdout: 'ok', stderr: '', timedOut: false };
    });

    const pClaude = runEngineCliUpdate(
      'claude',
      settings,
      makeDeps(
        vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('9.9.9'),
        async () => {
          events.push('stop:claude:start');
          stopStarted.resolve();
          await stopGate.promise;
          events.push('stop:claude:end');
        },
      ),
      { allowUncertified: true },
    );
    await stopStarted.promise;

    const pOmp = runEngineCliUpdate(
      'omp',
      settings,
      makeDeps(vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0')),
      { allowUncertified: true },
    );

    let rClaude: Awaited<typeof pClaude>;
    let rOmp: Awaited<typeof pOmp>;
    try {
      await vi.waitFor(() => expect(globalCliUpdateSemaphore.waitingCount).toBe(1));
      // 在 stopping 阶段取消 claude：信号量仍被 claude 持有，直到 stopGate 真正完成。
      expect(cancelEngineCliUpdate('claude')).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(globalCliUpdateSemaphore.activeCount).toBe(1);
      expect(events).toEqual(['stop:claude:start']);
    } finally {
      stopGate.resolve();
      [rClaude, rOmp] = await Promise.all([pClaude, pOmp]);
    }

    expect(rClaude!).toMatchObject({ ok: false, engine: 'claude', code: 'cancelled' });
    expect(rOmp!.ok).toBe(true);
    expect(events).toEqual(['stop:claude:start', 'stop:claude:end', 'spawn:omp:self']);
  });

  it('执行器在 npm 安装后抛错时，破坏性回滚严格在释放全局槽位前完成', async () => {
    const events: string[] = [];
    const rollbackStarted = deferred();
    const rollbackGate = deferred();
    let claudeCalls = 0;

    state.spawnFn.mockImplementation(async (spec: { command: string; args: string[] }) => {
      const target = labelForSpec(spec);
      events.push(`spawn:${target}`);
      if (target.startsWith('@anthropic-ai/claude-code@')) {
        claudeCalls += 1;
        if (claudeCalls === 1) {
          return { status: 0, stdout: 'added 1 package', stderr: '', timedOut: false };
        }
        // 第二次是 handleUpgradeError 触发的破坏性回滚安装（readCurrent 抛错时 npmExecuted=true）
        events.push('rollback:claude:start');
        rollbackStarted.resolve();
        await rollbackGate.promise;
        events.push('rollback:claude:end');
        return { status: 0, stdout: 'rolled back', stderr: '', timedOut: false };
      }
      return { status: 0, stdout: 'ok', stderr: '', timedOut: false };
    });

    const pClaude = runEngineCliUpdate(
      'claude',
      settings,
      makeDeps(
        vi
          .fn()
          .mockResolvedValueOnce('1.0.0')
          .mockRejectedValueOnce(new Error('simulated post-install read crash'))
          .mockResolvedValue('1.0.0'),
      ),
      { allowUncertified: true },
    );
    await rollbackStarted.promise;

    const pOmp = runEngineCliUpdate(
      'omp',
      settings,
      makeDeps(vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0')),
      { allowUncertified: true },
    );

    let rClaude: Awaited<typeof pClaude>;
    let rOmp: Awaited<typeof pOmp>;
    try {
      await vi.waitFor(() => expect(globalCliUpdateSemaphore.waitingCount).toBe(1));
      await new Promise((r) => setTimeout(r, 20));
      // claude 回滚尚未完成前，omp 绝不可提前拿到槽位。
      expect(events).not.toContain('spawn:omp:self');
    } finally {
      rollbackGate.resolve();
      [rClaude, rOmp] = await Promise.all([pClaude, pOmp]);
    }

    expect(rClaude!.ok).toBe(false);
    expect(rClaude!.reason).toBe('upgrade-threw');
    expect(rClaude!.rolledBack).toBe(true);
    expect(rOmp!.ok).toBe(true);
    expect(events).toEqual([
      'spawn:@anthropic-ai/claude-code@9.9.9',
      'spawn:@anthropic-ai/claude-code@1.0.0',
      'rollback:claude:start',
      'rollback:claude:end',
      'spawn:omp:self',
    ]);
  });

  it('首个引擎 spawn 直接抛错时可靠释放槽位，下一引擎正常推进', async () => {
    state.spawnFn.mockImplementation(async (spec: { command: string; args: string[] }) => {
      if (labelForSpec(spec).startsWith('@anthropic-ai/claude-code@')) {
        throw new Error('simulated spawn crash');
      }
      return { status: 0, stdout: 'ok', stderr: '', timedOut: false };
    });

    const rClaude = await runEngineCliUpdate(
      'claude',
      settings,
      makeDeps(vi.fn().mockResolvedValue('1.0.0')),
      { allowUncertified: true },
    );
    expect(rClaude.ok).toBe(false);
    expect(rClaude.reason).toBe('upgrade-threw');
    expect(globalCliUpdateSemaphore.activeCount).toBe(0);

    const rOmp = await runEngineCliUpdate(
      'omp',
      settings,
      makeDeps(vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0')),
      { allowUncertified: true },
    );
    expect(rOmp.ok).toBe(true);
  });
});
