import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  spawnFn: vi.fn(),
  npmPrefix: '/opt/npm-global',
  resolveMap: {} as Record<string, { command: string; args: string[]; installType?: string }>,
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('./spawnProbe', () => ({
  spawnProbe: (...args: unknown[]) => state.spawnFn(...args),
  // npm 安装走流式入口（停滞窗 + 日志进度）：必须与 spawnProbe 共用同一受控应答，
  // 否则测试里会真的去 spawn npm。
  spawnProbeWithProgress: (...args: unknown[]) => state.spawnFn(...args),
}));
vi.mock('./cliUpdateDiscovery', async (orig) => {
  const actual = await orig<typeof import('./cliUpdateDiscovery')>();
  return {
    ...actual,
    npmGlobalPrefix: () => state.npmPrefix,
    npmRegistry: () => 'https://registry.npmjs.org',
    latestFor: vi.fn(async () => ({ value: '9.9.9' })),
    locateNpmAnchor: (candidates: string[]) => {
      const hit = candidates.find((c) => c.includes('node_modules'));
      if (!hit) return undefined;
      return {
        packageName: '@anthropic-ai/claude-code',
        prefix: state.npmPrefix,
        packageRoot: `${state.npmPrefix}/node_modules/@anthropic-ai/claude-code`,
        entry: hit,
      };
    },
    npmLaunch: (args: string[]) => ({
      command: 'node',
      args: ['npm-cli.js', ...args],
      viaNpmCli: true,
    }),
    checkSelfUpdate: vi.fn(async () => undefined),
  };
});
vi.mock('./plugins', () => ({
  ENGINE_PLUGINS: {},
  enginePlugin: (id: string) => ({
    cliSpec: {
      npmPackage: id === 'claude' ? '@anthropic-ai/claude-code' : undefined,
      allowScripts: [],
      resolve: () => state.resolveMap[id] ?? { command: '', args: [] },
      ...(id === 'omp'
        ? {
            selfUpdater: {
              updateArgs: ['update'],
            },
          }
        : {}),
    },
  }),
}));
vi.mock('../config/engineConfigs', () => ({
  invalidateEngineConfigVersionCache: vi.fn(),
}));
vi.mock('./pi/piCatalog', () => ({
  clearPiCatalog: vi.fn(),
}));

import type { AppSettings } from '@shared/types';
import { latestTestedVersion } from '@shared/engineCertification';
import {
  cancelEngineCliUpdate,
  engineCliUpdateQueued,
  engineCliUpdateQueuedRollingBack,
  flushQueuedEngineCliUpdate,
  resetEngineCliUpdateQueue,
  resetEngineCliUpdateRunning,
  resetEngineCliUpdateStableInfo,
  runEngineCliRollback,
} from './engineCliUpdate';
import { queued } from './cliUpdateState';
import { readEngineCliHistoryEntry, recordCliUpgradeSuccess } from './cliUpdateHistory';

let tempDir: string;
const settings = {} as AppSettings;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'cs-cli-rollback-'));
  state.spawnFn.mockReset();
  state.resolveMap = {
    claude: {
      command: `${state.npmPrefix}/node_modules/@anthropic-ai/claude-code/cli.js`,
      args: [],
      installType: 'npm',
    },
  };
  resetEngineCliUpdateRunning();
  resetEngineCliUpdateQueue();
  resetEngineCliUpdateStableInfo();
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('runEngineCliRollback 一键回退执行器', () => {
  it('npm 形态回退：停引擎 → 精确装回目标版本 → 验证版本 → 写入 rolledBackFrom', async () => {
    recordCliUpgradeSuccess(tempDir, { engine: 'claude', from: '9.9.1', to: '9.9.5' });
    state.spawnFn.mockResolvedValue({ status: 0, stdout: '', stderr: '', timedOut: false });
    const stopEngine = vi.fn(async () => undefined);
    const readCurrent = vi.fn().mockResolvedValueOnce('9.9.5').mockResolvedValue('9.9.1');

    const res = await runEngineCliRollback('claude', '9.9.1', settings, {
      markerDir: tempDir,
      gate: { busySessions: () => 0, stopEngine },
      readCurrent,
    });

    expect(res).toMatchObject({ ok: true, engine: 'claude', action: 'rollback', from: '9.9.5', to: '9.9.1' });
    expect(stopEngine).toHaveBeenCalledWith('claude');
    expect(state.spawnFn).toHaveBeenCalledTimes(1);
    expect(state.spawnFn.mock.calls[0]?.[0]?.args).toContain('@anthropic-ai/claude-code@9.9.1');
    expect(readEngineCliHistoryEntry(tempDir, 'claude')?.rolledBackFrom).toBe('9.9.5');
  });

  it('安全边界：拒绝不在 rollbackTargets 里的任意版本串（不停引擎、不跑 npm）', async () => {
    const stopEngine = vi.fn(async () => undefined);
    const readCurrent = vi.fn(async () => '9.9.5');

    const res = await runEngineCliRollback('claude', '1.0.0-injected', settings, {
      markerDir: tempDir,
      gate: { busySessions: () => 0, stopEngine },
      readCurrent,
    });

    expect(res.ok).toBe(false);
    expect(res.code).toBe('not-upgradable');
    expect(res.action).toBe('rollback');
    expect(stopEngine).not.toHaveBeenCalled();
    expect(state.spawnFn).not.toHaveBeenCalled();
  });

  it('回退失败不套娃二次回滚（npm 只执行一次）', async () => {
    const tested = latestTestedVersion('claude')!;
    state.spawnFn.mockResolvedValue({ status: 1, stdout: '', stderr: 'E404 not found', timedOut: false });
    const stopEngine = vi.fn(async () => undefined);
    const readCurrent = vi.fn(async () => '9.9.5');

    const res = await runEngineCliRollback('claude', tested, settings, {
      markerDir: tempDir,
      gate: { busySessions: () => 0, stopEngine },
      readCurrent,
    });

    expect(res.ok).toBe(false);
    expect(res.action).toBe('rollback');
    expect(res.code).toBe('npm-failed');
    expect(state.spawnFn).toHaveBeenCalledTimes(1);
  });

  it('引擎忙时入队排队，空闲后由 flushQueuedEngineCliUpdate 自动执行回退', async () => {
    recordCliUpgradeSuccess(tempDir, { engine: 'claude', from: '9.9.1', to: '9.9.5' });
    state.spawnFn.mockResolvedValue({ status: 0, stdout: '', stderr: '', timedOut: false });
    let busy = 1;
    const stopEngine = vi.fn(async () => undefined);
    const readCurrent = vi.fn().mockResolvedValueOnce('9.9.5').mockResolvedValue('9.9.1');
    const deps = {
      markerDir: tempDir,
      gate: { busySessions: () => busy, stopEngine },
      readCurrent,
    };

    const queuedRes = await runEngineCliRollback('claude', '9.9.1', settings, deps);
    expect(queuedRes).toMatchObject({ ok: false, queued: true, action: 'rollback', engine: 'claude', blockers: 1 });
    expect(engineCliUpdateQueued()).toEqual(['claude']);
    expect(engineCliUpdateQueuedRollingBack()).toEqual(['claude']);

    busy = 0;
    await flushQueuedEngineCliUpdate('claude', settings, deps);
    expect(engineCliUpdateQueued()).toEqual([]);
    expect(engineCliUpdateQueuedRollingBack()).toEqual([]);
    expect(stopEngine).toHaveBeenCalledTimes(1);
    expect(state.spawnFn.mock.calls[0]?.[0]?.args).toContain('@anthropic-ai/claude-code@9.9.1');
  });

  it('原生单二进制形态：从本地 .bak 原子恢复为独立副本（不共享 inode）并保留原备份', async () => {
    const binPath = join(tempDir, 'omp.exe');
    const bakPath = `${binPath}.19.1.0.bak`;
    writeFileSync(binPath, 'NEW_BINARY_CONTENT');
    writeFileSync(bakPath, 'OLD_BINARY_CONTENT');
    state.resolveMap.omp = { command: binPath, args: [], installType: 'native' };
    recordCliUpgradeSuccess(tempDir, {
      engine: 'omp',
      from: '19.1.0',
      to: '19.2.0',
      backupPath: bakPath,
    });

    const stopEngine = vi.fn(async () => undefined);
    const readCurrent = vi.fn().mockResolvedValueOnce('19.2.0').mockResolvedValue('19.1.0');
    const res = await runEngineCliRollback('omp', '19.1.0', settings, {
      markerDir: tempDir,
      gate: { busySessions: () => 0, stopEngine },
      readCurrent,
    });

    expect(res).toMatchObject({ ok: true, engine: 'omp', action: 'rollback', from: '19.2.0', to: '19.1.0' });
    expect(readFileSync(binPath, 'utf8')).toBe('OLD_BINARY_CONTENT');
    expect(readFileSync(bakPath, 'utf8')).toBe('OLD_BINARY_CONTENT');
    // 绝不共享 inode：防止后续原地写破坏 .bak
    expect(statSync(binPath).ino).not.toBe(statSync(bakPath).ino);
  });

  it('装后校验精确匹配目标版本：读回更旧版本（after < target）同样判错不放行', async () => {
    recordCliUpgradeSuccess(tempDir, { engine: 'claude', from: '9.9.1', to: '9.9.5' });
    state.spawnFn.mockResolvedValue({ status: 0, stdout: '', stderr: '', timedOut: false });
    const stopEngine = vi.fn(async () => undefined);
    const readCurrent = vi.fn().mockResolvedValueOnce('9.9.5').mockResolvedValue('1.0.0');

    const res = await runEngineCliRollback('claude', '9.9.1', settings, {
      markerDir: tempDir,
      gate: { busySessions: () => 0, stopEngine },
      readCurrent,
    });

    expect(res.ok).toBe(false);
    expect(res.code).toBe('version-unchanged');
  });

  it('preparing 阶段取消（非忙场景）：立即返回 cancelled，绝不误停引擎宿主', async () => {
    recordCliUpgradeSuccess(tempDir, { engine: 'claude', from: '9.9.1', to: '9.9.5' });
    let releaseRead: (v: string) => void = () => undefined;
    const readCurrent = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseRead = resolve;
        }),
    );
    const stopEngine = vi.fn(async () => undefined);

    const pending = runEngineCliRollback('claude', '9.9.1', settings, {
      markerDir: tempDir,
      gate: { busySessions: () => 0, stopEngine },
      readCurrent,
    });
    await Promise.resolve();
    expect(cancelEngineCliUpdate('claude')).toBe(true);
    releaseRead('9.9.5');

    const res = await pending;
    expect(res.ok).toBe(false);
    expect(res.code).toBe('cancelled');
    expect(stopEngine).not.toHaveBeenCalled();
    expect(state.spawnFn).not.toHaveBeenCalled();
  });

  it('立即执行回退时清掉该引擎陈旧 queued 项，防止 30s sweep 事后静默反方向回放', async () => {
    recordCliUpgradeSuccess(tempDir, { engine: 'claude', from: '9.9.1', to: '9.9.5' });
    queued.set('claude', { requestedAt: Date.now(), blockers: 1 });
    state.spawnFn.mockResolvedValue({ status: 0, stdout: '', stderr: '', timedOut: false });
    const stopEngine = vi.fn(async () => undefined);
    const readCurrent = vi.fn().mockResolvedValueOnce('9.9.5').mockResolvedValue('9.9.1');

    const res = await runEngineCliRollback('claude', '9.9.1', settings, {
      markerDir: tempDir,
      gate: { busySessions: () => 0, stopEngine },
      readCurrent,
    });
    expect(res.ok).toBe(true);
    expect(engineCliUpdateQueued()).toEqual([]);
  });
});
