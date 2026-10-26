/**
 * engine.listAvailable：dsh 可用性只认安装态。
 *
 * 背景：dsh 引擎默认启用后不再有设置总开关（`settings.dshEnabled` 已下架），
 * 可用性必须与其它引擎同口径（`snap.dsh.installed`）。这里守住两条：
 *  - 装了就可用（不再被任何设置门控）；
 *  - 没装仍不可用（入口置灰，避免选中后必然失败）。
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

const { readEngineConfigs } = vi.hoisted(() => ({ readEngineConfigs: vi.fn() }));
vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs,
  codexHomeDir: () => 'C:/tmp/codex',
  kimiHomeDir: () => 'C:/tmp/kimi',
}));
vi.mock('../engine/ompShared/resolveOmp', () => ({ fetchOmpCatalogCached: async () => null }));

import type { AppSettings } from '@shared/types';
import { RpcHandler } from './rpcHandler';

/** 与 availabilityFromSnap 同口径的最小快照（每段都要有，否则逐引擎读取会炸）。 */
function snapOf(dshInstalled: boolean) {
  return {
    kimi: { exists: true },
    codex: { exists: true },
    opencode: { installed: true },
    'omp': { installed: true },
    antigravity: { installed: true },
    claude: { installed: true },
    dsh: { installed: dshInstalled },
    // Pi 快照（新增引擎：EngineConfigsSnapshot 是 Record<EngineId,…>，夹具必须补格）。
    pi: { installed: false },
  };
}

function makeRpc(): RpcHandler {
  return new RpcHandler({
    settings: {
      // 夹具刻意不带 dshEnabled：旧总开关字段已从设置面移除，可用性不得再依赖它。
      get: () =>
        ({
          language: 'zh',
          engineOrder: ['kimi', 'codex', 'opencode', 'omp', 'antigravity', 'claude', 'dsh'],
          remote: { enabled: false },
        }) as unknown as AppSettings,
    } as never,
    sessions: {} as never,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: {} as never,
    webPush: {} as never,
  } as never);
}

describe('engine.listAvailable — dsh 默认启用', () => {
  it('装上即可用：不再被设置总开关门控', async () => {
    readEngineConfigs.mockResolvedValue(snapOf(true));
    const list = await makeRpc().engineList(true);
    expect(list.find((e) => e.id === 'dsh')?.available).toBe(true);
  });

  it('没装仍不可用（与其它引擎同口径）', async () => {
    readEngineConfigs.mockResolvedValue(snapOf(false));
    const list = await makeRpc().engineList(true);
    expect(list.find((e) => e.id === 'dsh')?.available).toBe(false);
  });
});
