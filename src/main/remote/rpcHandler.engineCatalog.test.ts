/**
 * engine.settingsCatalog —— claude 目录必须带「别名槽位 → 展示名」映射。
 *
 * 手机端内置代理文案「固定 {alias} 槽位 → {actual}」与桌面同源（同一个
 * readClaudeAliasModelMap）：少了这份投影，桌面显示 `k3-256k`、手机回落别名 `opus`，
 * 两端对同一个槽位说出不同的模型名 —— 正是本轮要消灭的跨端口径分叉。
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
vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs: async () => ({
    kimi: { providers: [] },
    codex: { catalogModels: [] },
    opencode: {},
    omp: {},
    antigravity: {},
    claude: { installed: true, modelLabels: { opus: 'k3-256k', sonnet: 'deepseek-flash' }, actualModels: { opus: 'k3-256k[1M]' } },
    dsh: {},
  }),
}));
vi.mock('../engine/omp/resolveOmp', () => ({ fetchOmpCatalogCached: async () => null }));

import type { RemoteEngineSettingsCatalog } from '@shared/remote';
import type { AppSettings } from '@shared/types';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

function makeRpc(): RpcHandler {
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
