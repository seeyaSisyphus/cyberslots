/**
 * RemoteService Claude 模型展示名投影回归：buildRuntimeView 是冷/热/快照三态
 * 唯一汇聚点，Claude 会话从 readClaudeAliasModelMap 派生 models.labels 供手机端
 * 显示「自定义名（别名）」；其余引擎不附带，current/available 语义不变。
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
  // 可控 SSOT stub：真实 readClaudeAliasModelMap 读 ~/.claude/settings.json，
  // 单测注入映射表验证投影链路。
  readClaudeAliasModelMap: vi.fn(() => MOCK_MAP),
}));

const MOCK_MAP: Record<string, { actualId: string; label?: string }> = {
  default: { actualId: 'deepseek-chat', label: 'deepseek-chat' },
  sonnet: { actualId: 'deepseek-chat', label: 'deepseek-chat' },
  opus: { actualId: 'opus' },
};

import type { SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { readClaudeAliasModelMap } from '../engine/claude/resolveClaude';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

const META = {
  id: 's1',
  engine: 'claude',
  modelId: 'sonnet',
  permissionMode: 'default',
  planMode: false,
  archived: false,
  sidechat: false,
} as unknown as SessionMeta;

function makeService(meta: SessionMeta = META): RemoteService {
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [meta],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  return svc;
}

describe('RemoteService Claude models.labels 投影', () => {
  it('claude 会话：只携带被重定向槽位的 label（冷态 meta 兜底同样生效）', () => {
    const view = makeService().buildRuntimeView(META);
    expect(view.models.labels).toEqual({ default: 'deepseek-chat', sonnet: 'deepseek-chat' });
    expect(view.models.current).toBe('sonnet');
    expect(view.models.available).toEqual(['sonnet']);
  });

  it('无任何重定向（labels 全空）→ 省略字段，客户端回落友好别名', () => {
    vi.mocked(readClaudeAliasModelMap).mockReturnValueOnce({ sonnet: { actualId: 'sonnet' } });
    const view = makeService().buildRuntimeView(META);
    expect(view.models.labels).toBeUndefined();
    expect(view.models.current).toBe('sonnet');
  });

  it('非 claude 引擎不附带 labels', () => {
    const meta = { ...META, engine: 'codex', modelId: 'gpt-5' } as unknown as SessionMeta;
    const view = makeService(meta).buildRuntimeView(meta);
    expect(view.models.labels).toBeUndefined();
    expect(view.models.current).toBe('gpt-5');
  });
});
