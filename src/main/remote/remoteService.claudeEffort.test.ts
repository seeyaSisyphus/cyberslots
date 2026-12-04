/**
 * Claude 远程/移动端思考档位默认行为回归（P0）：
 *  - 未显选 `meta.effort` 时，运行态投影 `thinking.current === ''`（进入手机端「跟随默认」态），
 *    且 `promptEffort(meta) === undefined`（绝不向 ClaudeAdapter 下发 `/effort high` 改写用户 settings.json）；
 *  - 显式设 `meta.effort = 'max'` 后，投影与下发均返回 `'max'`。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../engine/claude/resolveClaude', () => ({
  readClaudeAliasModelMap: () => ({}),
}));

import { CLAUDE_EFFORTS } from '@shared/engineModelCatalog';
import type { SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

function claudeMeta(effort?: string): SessionMeta {
  return {
    id: 'claude-1',
    engine: 'claude',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    archived: false,
    sidechat: false,
    ...(effort ? { effort } : {}),
  } as unknown as SessionMeta;
}

function makeService(meta: SessionMeta): RemoteService {
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [meta],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  return svc;
}

describe('RemoteService — Claude 未显选思考档位遵循跟随默认', () => {
  it('未设 meta.effort 时 thinking.current 为空且 promptEffort 返回 undefined（不强发 /effort high）', () => {
    const meta = claudeMeta();
    const svc = makeService(meta);
    const view = svc.buildRuntimeView(meta);

    expect(view.thinking?.available).toEqual([...CLAUDE_EFFORTS]);
    expect(view.thinking?.current).toBe('');
    expect(svc.promptEffort(meta)).toBeUndefined();
  });

  it('显式设 meta.effort 时如实投影并下发该档位', () => {
    const meta = claudeMeta('max');
    const svc = makeService(meta);
    const view = svc.buildRuntimeView(meta);

    expect(view.thinking?.current).toBe('max');
    expect(svc.promptEffort(meta)).toBe('max');
  });
});
