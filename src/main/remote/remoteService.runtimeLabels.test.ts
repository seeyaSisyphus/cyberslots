/**
 * RemoteService models.labels 投影回归：buildRuntimeView 是冷/热/快照三态唯一
 * 汇聚点。claude 从 readClaudeAliasModelMap 派生「自定义名（别名）」；目录型引擎
 * （omp/opencode/dsh/codex）从 `setModelLabels` 水合表派生目录 displayName ——
 * 手机端不持有引擎目录，缺这份投影就只能显示原始 slug（用户在目录里改的名字
 * 两端不一致，即本用例要锁的回归）。current/available 语义不受 labels 影响。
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
      // buildRuntimeView 同处读取判拒投影（ShadowGitPill 数据源）；本用例不涉判拒。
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

  it('未水合的目录型引擎不附带 labels（客户端回落原始 slug）', () => {
    const meta = { ...META, engine: 'codex', modelId: 'gpt-5' } as unknown as SessionMeta;
    const view = makeService(meta).buildRuntimeView(meta);
    expect(view.models.labels).toBeUndefined();
    expect(view.models.current).toBe('gpt-5');
  });
});

describe('RemoteService 目录型引擎 models.labels 投影', () => {
  /** omp 会话（用户在 ~/.omp/agent/models.yml 里改了 name 的那类）。 */
  const OMP_META = {
    id: 's2',
    engine: 'omp',
    modelId: 'workbuddy/global:deepseek-v4.1-flash',
    permissionMode: 'default',
    planMode: false,
    archived: false,
    sidechat: false,
  } as unknown as SessionMeta;

  it('水合后的 omp 目录展示名进入 labels，current/available 不受影响', () => {
    const svc = makeService(OMP_META);
    svc.setModelLabels('omp', {
      'workbuddy/global:deepseek-v4.1-flash': 'Global DeepSeek Flash',
      'workbuddy/deepseek-v4.1-flash': 'WorkBuddy DeepSeek V4.1 Flash',
    });
    const view = svc.buildRuntimeView(OMP_META);
    // 回归本体：手机端选择器读到的就是目录里那个名字（此前恒 undefined → 显示裸 slug）。
    expect(view.models.labels).toEqual({
      'workbuddy/global:deepseek-v4.1-flash': 'Global DeepSeek Flash',
      'workbuddy/deepseek-v4.1-flash': 'WorkBuddy DeepSeek V4.1 Flash',
    });
    // 下发真值恒为 slug，labels 只影响显示。
    expect(view.models.current).toBe('workbuddy/global:deepseek-v4.1-flash');
  });

  it('展示名表只对所属引擎生效（omp 的表不泄漏给 opencode 会话）', () => {
    const svc = makeService(OMP_META);
    svc.setModelLabels('omp', { 'p/a': 'A 展示名' });
    const ocMeta = { ...OMP_META, engine: 'opencode' } as unknown as SessionMeta;
    expect(svc.buildRuntimeView(ocMeta).models.labels).toBeUndefined();
  });

  it('空表 = 目录确无展示名 → 清掉旧表（回落原始 slug，不沿用陈旧名字）', () => {
    const svc = makeService(OMP_META);
    svc.setModelLabels('omp', { 'p/a': '旧展示名' });
    expect(svc.buildRuntimeView(OMP_META).models.labels).toEqual({ 'p/a': '旧展示名' });
    svc.setModelLabels('omp', {});
    expect(svc.buildRuntimeView(OMP_META).models.labels).toBeUndefined();
  });
});

describe('RemoteService models.providers 投影（kimi 别名 id 的权威分组面）', () => {
  /** kimi 会话：模型 id 是 config.toml 的用户别名键（`GLM 5.3` 无 `/`），
   *  手机端按 id 前缀分组会拆出「无组头的中间块」—— provider 必须由主进程投影。 */
  const KIMI_META = {
    id: 's3',
    engine: 'kimi',
    modelId: 'kimi/k3.1-pro',
    permissionMode: 'default',
    planMode: false,
    archived: false,
    sidechat: false,
  } as unknown as SessionMeta;

  it('★ provider 表进入 providers（别名 id 同样有组），只投影当前可见集合', () => {
    const svc = makeService(KIMI_META);
    svc.setModelFallback('kimi', ['wb/deepseek-flash', 'GLM 5.3', 'Kimi K3', 'kimi/k3.1-pro']);
    svc.setModelProviders('kimi', {
      'wb/deepseek-flash': 'wb',
      'GLM 5.3': 'wb',
      'Kimi K3': 'wb',
      'kimi/k3.1-pro': 'kimi',
      // 不在 available 里（目录已删/被隐藏）→ 不下发，控帧体积。
      'gone/x': 'wb',
    });
    const view = svc.buildRuntimeView(KIMI_META);
    expect(view.models.providers).toEqual({
      'wb/deepseek-flash': 'wb',
      'GLM 5.3': 'wb',
      'Kimi K3': 'wb',
      'kimi/k3.1-pro': 'kimi',
    });
    // 下发真值不受分组影响。
    expect(view.models.current).toBe('kimi/k3.1-pro');
  });

  it('未水合 → 省略字段；空表清旧表（客户端回落 slug 前缀，不沿用陈旧分组）', () => {
    const svc = makeService(KIMI_META);
    expect(svc.buildRuntimeView(KIMI_META).models.providers).toBeUndefined();
    svc.setModelFallback('kimi', ['GLM 5.3']);
    svc.setModelProviders('kimi', { 'GLM 5.3': 'wb' });
    expect(svc.buildRuntimeView(KIMI_META).models.providers).toEqual({ 'GLM 5.3': 'wb' });
    svc.setModelProviders('kimi', {});
    expect(svc.buildRuntimeView(KIMI_META).models.providers).toBeUndefined();
  });

  it('provider 表只对所属引擎生效（kimi 的表不泄漏给 omp 会话）', () => {
    const svc = makeService(KIMI_META);
    svc.setModelProviders('kimi', { 'GLM 5.3': 'wb' });
    const ompMeta = {
      ...KIMI_META,
      id: 's4',
      engine: 'omp',
      modelId: 'workbuddy/glm-5.3',
    } as unknown as SessionMeta;
    svc.setModelFallback('omp', ['workbuddy/glm-5.3']);
    expect(svc.buildRuntimeView(ompMeta).models.providers).toBeUndefined();
  });
});

describe('RemoteService models.providerNames 投影（组头友好名）', () => {
  /** opencode 会话：`providerName`（`Google AI Studio`）与 `providerID`（`google`）
   *  不同名 —— 只靠 slug 前缀会让同一台手机的设置页与对话抽屉出现两种组头。 */
  const OC_META = {
    id: 's5',
    engine: 'opencode',
    modelId: 'google/claude-sonnet-4',
    permissionMode: 'default',
    planMode: false,
    archived: false,
    sidechat: false,
  } as unknown as SessionMeta;

  it('★ 按 provider 键只投影可见 provider 的友好名', () => {
    const svc = makeService(OC_META);
    svc.setModelFallback('opencode', ['google/claude-sonnet-4', 'openai/gpt-5']);
    svc.setModelProviderNames('opencode', {
      google: 'Google AI Studio',
      openai: 'OpenAI',
      // 不在 available 里 → 不下发（控帧体积）
      unused: 'Unused Studio',
    });
    const view = svc.buildRuntimeView(OC_META);
    expect(view.models.providerNames).toEqual({ google: 'Google AI Studio', openai: 'OpenAI' });
    // 下发真值不受组头影响
    expect(view.models.current).toBe('google/claude-sonnet-4');
  });

  it('未水合 → 省略字段；空表清旧表（客户端回落静态 provider 表 / 原值）', () => {
    const svc = makeService(OC_META);
    expect(svc.buildRuntimeView(OC_META).models.providerNames).toBeUndefined();
    svc.setModelFallback('opencode', ['google/claude-sonnet-4']);
    svc.setModelProviderNames('opencode', { google: 'Google AI Studio' });
    expect(svc.buildRuntimeView(OC_META).models.providerNames).toEqual({ google: 'Google AI Studio' });
    svc.setModelProviderNames('opencode', {});
    expect(svc.buildRuntimeView(OC_META).models.providerNames).toBeUndefined();
  });

  it('友好名表只对所属引擎生效（opencode 的表不泄漏给 omp 会话）', () => {
    const svc = makeService(OC_META);
    svc.setModelProviderNames('opencode', { google: 'Google AI Studio' });
    const ompMeta = { ...OC_META, id: 's6', engine: 'omp', modelId: 'google/glm-5.3' } as unknown as SessionMeta;
    svc.setModelFallback('omp', ['google/glm-5.3']);
    expect(svc.buildRuntimeView(ompMeta).models.providerNames).toBeUndefined();
  });

  it('★ omp setModelProviders + setModelProviderNames 同源投影，且覆盖未入 available 的 current 模型', () => {
    const ompMeta = { ...OC_META, id: 's7', engine: 'omp', modelId: 'wb/glm-5.3' } as unknown as SessionMeta;
    const svc = makeService(ompMeta);
    svc.setModelFallback('omp', ['qoder/ultimate']);
    svc.setModelProviders('omp', { 'wb/glm-5.3': 'wb', 'qoder/ultimate': 'qoder' });
    svc.setModelProviderNames('omp', { wb: 'WorkBuddy', qoder: 'Qoder Cloud' });
    const view = svc.buildRuntimeView(ompMeta);
    expect(view.models.providers).toEqual({ 'wb/glm-5.3': 'wb', 'qoder/ultimate': 'qoder' });
    expect(view.models.providerNames).toEqual({ wb: 'WorkBuddy', qoder: 'Qoder Cloud' });
  });
});
