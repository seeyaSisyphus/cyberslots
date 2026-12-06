import { describe, expect, it } from 'vitest';

import type { EngineConfigsSnapshot, EngineId, EngineMap, KimiConfigSnapshot } from './types';
import { engineAvailabilityFromSnapshot } from './engineAvailability';
import { ENGINE_IDS, engineManifest } from './engines';
import {
  resolveOnboardingEngineState,
  resolveOnboardingInstallCmd,
  summarizeOnboardingEngines,
} from './onboarding';

function emptySnap(overrides: Partial<EngineConfigsSnapshot> = {}): EngineConfigsSnapshot {
  return {
    kimi: { home: '/home/.kimi-code', configPath: '/home/.kimi-code/config.toml', exists: false, providers: [] },
    codex: { home: '/home/.codex', configPath: '/home/.codex/config.toml', exists: false, authMode: 'none', providers: [] },
    opencode: { installed: false },
    dsh: { installed: false },
    pi: { installed: false },
    omp: { installed: false },
    claude: { installed: false },
    antigravity: { installed: false },
    ...overrides,
  };
}

function allFalseAvailability(overrides: Partial<EngineMap<boolean>> = {}): EngineMap<boolean> {
  return {
    kimi: false,
    codex: false,
    opencode: false,
    omp: false,
    claude: false,
    dsh: false,
    pi: false,
    antigravity: false,
    ...overrides,
  };
}

describe('onboarding shared state & manifests', () => {
  it('每个引擎的 EngineManifest 都完整声明了 onboarding 指引字段', () => {
    for (const id of ENGINE_IDS) {
      const m = engineManifest(id);
      expect(m?.onboarding.configHint).toBeTruthy();
      expect(typeof m?.onboarding.readStatus).toBe('function');
    }
  });

  it('Windows 与非 Windows 区分平台安装命令（omp 使用 PowerShell 脚本，其余回落默认 npm 命令）', () => {
    const ompSpec = engineManifest('omp')!.onboarding;
    expect(resolveOnboardingInstallCmd(ompSpec, 'win32')).toContain('irm https://omp.sh/install.ps1');
    expect(resolveOnboardingInstallCmd(ompSpec, 'linux')).toContain('@oh-my-pi/pi-coding-agent');

    const agySpec = engineManifest('antigravity')!.onboarding;
    expect(resolveOnboardingInstallCmd(agySpec, 'win32')).toBeUndefined();
  });

  it('探测尚未返回（availability=null）时全部处于 checking 且 anyUsable=true 防止闪烁降级', () => {
    const summary = summarizeOnboardingEngines(ENGINE_IDS, null, null);
    expect(summary.checking).toBe(true);
    expect(summary.anyUsable).toBe(true);
    expect(summary.entries.every((e) => e.status === 'checking')).toBe(true);
  });

  it('区分 CLI 已装待登录/待配置（needs-auth）与完全未检测到（missing）', () => {
    const snap = emptySnap({
      codex: {
        home: '/home/.codex',
        configPath: '/home/.codex/config.toml',
        exists: false,
        version: '0.48.0',
        authMode: 'none',
        providers: [],
      },
      claude: {
        installed: true,
        version: '2.1.0',
        loggedIn: false,
        authMethod: 'none',
      },
      omp: {
        installed: true,
        version: '1.0.0',
        configExists: false,
      },
      kimi: {
        home: '/home/.kimi-code',
        configPath: '/home/.kimi-code/config.toml',
        exists: false,
        version: '2.7.2',
        providers: [],
        kap: { installed: true, running: false },
      },
    });
    const avail = allFalseAvailability();
    const summary = summarizeOnboardingEngines(ENGINE_IDS, avail, snap);
    expect(summary.anyUsable).toBe(false);
    expect(summary.ready).toEqual([]);
    expect(summary.needsAuth).toEqual(expect.arrayContaining(['codex', 'claude', 'omp', 'kimi']));
    expect(summary.missing).toEqual(expect.arrayContaining(['opencode', 'dsh', 'pi', 'antigravity']));
  });

  it('已配置认证 / CLI 可用引擎进入 ready 分组并激活 Fast Path（anyUsable=true）', () => {
    const snap = emptySnap({
      codex: {
        home: '/home/.codex',
        configPath: '/home/.codex/config.toml',
        exists: true,
        version: '0.48.0',
        authMode: 'chatgpt',
        providers: [],
      },
      claude: {
        installed: true,
        version: '2.1.0',
        loggedIn: true,
        authMethod: 'oauth',
      },
      opencode: { installed: true, version: '2.0.1' },
      dsh: { installed: true, version: '0.1.5' },
      pi: { installed: true, version: '0.5.0' },
      antigravity: { installed: true, version: '1.0.0' },
    });
    const avail = allFalseAvailability({
      codex: true,
      claude: true,
      opencode: true,
      dsh: true,
      pi: true,
      antigravity: true,
    });
    const summary = summarizeOnboardingEngines(ENGINE_IDS, avail, snap);
    expect(summary.anyUsable).toBe(true);
    expect(summary.ready).toEqual(expect.arrayContaining(['codex', 'claude', 'opencode', 'dsh', 'pi', 'antigravity']));
    expect(summary.missing).toEqual(expect.arrayContaining(['kimi', 'omp']));
  });

  it('snap 为 null 时回落到 availability 布尔判定（兼容独立渲染/单测）', () => {
    const avail = allFalseAvailability({ codex: true });
    expect(resolveOnboardingEngineState('codex' as EngineId, avail, null)).toEqual({ status: 'ready' });
    expect(resolveOnboardingEngineState('kimi' as EngineId, avail, null)).toEqual({ status: 'missing' });
  });

  it('官方 Codex 订阅无 config.toml（exists=false）但已装 CLI 且已登录 → ready 且 availableInSnapshot=true', () => {
    const snap = emptySnap({
      codex: {
        home: '/home/.codex',
        configPath: '/home/.codex/config.toml',
        exists: false,
        version: '0.118.0',
        authMode: 'chatgpt',
        providers: [],
      },
    });
    const manifest = engineManifest('codex')!;
    expect(manifest.availableInSnapshot(snap)).toBe(true);
    expect(resolveOnboardingEngineState('codex', allFalseAvailability({ codex: true }), snap)).toEqual({
      status: 'ready',
      version: '0.118.0',
    });

    const unauthedSnap = emptySnap({
      codex: {
        home: '/home/.codex',
        configPath: '/home/.codex/config.toml',
        exists: false,
        version: '0.118.0',
        authMode: 'none',
        providers: [],
      },
    });
    expect(manifest.availableInSnapshot(unauthedSnap)).toBe(true);
    expect(resolveOnboardingEngineState('codex', allFalseAvailability({ codex: true }), unauthedSnap)).toEqual({
      status: 'needs-auth',
      version: '0.118.0',
    });

    const noOpenaiAuthSnap = emptySnap({
      codex: {
        home: '/home/.codex',
        configPath: '/home/.codex/config.toml',
        exists: true,
        version: '0.118.0',
        authMode: 'none',
        requiresOpenaiAuth: false,
        providers: [],
      },
    });
    expect(resolveOnboardingEngineState('codex', allFalseAvailability({ codex: true }), noOpenaiAuthSnap)).toEqual({
      status: 'ready',
      version: '0.118.0',
    });

    // 仅存在未激活的备用 provider、实际走内置 openai 且未登录 → 必须为 needs-auth（不得误报 ready）
    const inactiveBackupSnap = emptySnap({
      codex: {
        home: '/home/.codex',
        configPath: '/home/.codex/config.toml',
        exists: true,
        version: '0.118.0',
        authMode: 'none',
        providers: [{ id: 'backup', baseUrl: 'https://backup.example/v1', wireApi: 'responses', hasKey: true }],
      },
    });
    expect(resolveOnboardingEngineState('codex', allFalseAvailability({ codex: true }), inactiveBackupSnap)).toEqual({
      status: 'needs-auth',
      version: '0.118.0',
    });

    // 激活自定义 provider 但缺密钥（即便上游回报 requiresOpenaiAuth=false）→ 必须为 needs-auth；配齐密钥才 ready
    const missingKeyCustomSnap = emptySnap({
      codex: {
        home: '/home/.codex',
        configPath: '/home/.codex/config.toml',
        exists: true,
        version: '0.118.0',
        authMode: 'none',
        requiresOpenaiAuth: false,
        activeProvider: 'proxy',
        providers: [{ id: 'proxy', baseUrl: 'https://proxy.example/v1', wireApi: 'responses', envKey: 'PROXY_KEY', hasKey: false }],
      },
    });
    expect(resolveOnboardingEngineState('codex', allFalseAvailability({ codex: true }), missingKeyCustomSnap)).toEqual({
      status: 'needs-auth',
      version: '0.118.0',
    });

    const authedCustomSnap = emptySnap({
      codex: {
        home: '/home/.codex',
        configPath: '/home/.codex/config.toml',
        exists: true,
        version: '0.118.0',
        authMode: 'none',
        activeProvider: 'proxy',
        providers: [{ id: 'proxy', baseUrl: 'https://proxy.example/v1', wireApi: 'responses', envKey: 'PROXY_KEY', hasKey: true }],
      },
    });
    expect(resolveOnboardingEngineState('codex', allFalseAvailability({ codex: true }), authedCustomSnap)).toEqual({
      status: 'ready',
      version: '0.118.0',
    });

    // 仅 ~/.codex/config.toml 存在（例如信任目录写入自污染）但 CLI 未安装 → availableInSnapshot=false 且 status=missing
    const configOnlySnap = emptySnap({
      codex: {
        home: '/home/.codex',
        configPath: '/home/.codex/config.toml',
        exists: true,
        version: undefined,
        authMode: 'chatgpt',
        providers: [],
      },
    });
    expect(manifest.availableInSnapshot(configOnlySnap)).toBe(false);
    expect(resolveOnboardingEngineState('codex', allFalseAvailability({ codex: false }), configOnlySnap)).toEqual({
      status: 'missing',
      version: undefined,
    });
  });

  it('Kimi 内联 Key、api_key_env 与 OAuth 任一有效凭据都进入 ready，唯一引擎也可直接用', () => {
    const authShapes = [
      { hasKey: true },
      { hasKey: false, hasEnvKey: true },
      { hasKey: false, hasOAuth: true },
    ];
    for (const auth of authShapes) {
      const snap = emptySnap({
        kimi: {
          home: '/home/.kimi-code',
          configPath: '/home/.kimi-code/config.toml',
          exists: true,
          version: '2.8.1',
          providers: [{ id: 'managed:kimi-code', type: 'kimi', baseUrl: '', models: [], ...auth }],
          kap: { installed: true, running: false },
        },
      });
      const avail = allFalseAvailability({ kimi: true });
      expect(resolveOnboardingEngineState('kimi', avail, snap)).toEqual({ status: 'ready', version: '2.8.1' });
      const summary = summarizeOnboardingEngines(ENGINE_IDS, avail, snap);
      expect(summary.ready).toContain('kimi');
      expect(summary.anyUsable).toBe(true);
    }
  });

  it('Kimi config 存在但没有任何有效凭据仍为 needs-auth', () => {
    const snap = emptySnap({
      kimi: {
        home: '/home/.kimi-code',
        configPath: '/home/.kimi-code/config.toml',
        exists: true,
        version: '2.8.1',
        providers: [
          { id: 'managed:kimi-code', type: 'kimi', baseUrl: '', hasKey: false, hasEnvKey: false, hasOAuth: false, models: [] },
        ],
        kap: { installed: true, running: false },
      },
    });
    const avail = allFalseAvailability({ kimi: true });
    expect(resolveOnboardingEngineState('kimi', avail, snap)).toEqual({ status: 'needs-auth', version: '2.8.1' });
    expect(summarizeOnboardingEngines(ENGINE_IDS, avail, snap).anyUsable).toBe(false);
  });

  it('Kimi 冲突配置不算就绪；子表键 / 云厂商环境凭据 / 模型级凭据直接就绪', () => {
    const avail = allFalseAvailability({ kimi: true });
    const kimi = (over: Partial<KimiConfigSnapshot>): EngineConfigsSnapshot =>
      emptySnap({
        kimi: {
          home: '/home/.kimi-code',
          configPath: '/home/.kimi-code/config.toml',
          exists: true,
          version: '2.8.1',
          providers: [],
          kap: { installed: true, running: false },
          ...over,
        },
      });
    const base = { id: 'p', type: 'kimi', baseUrl: '', hasKey: false, models: [] };

    // 上游判为配置冲突（api_key + oauth 同设）→ 引擎解析模型时即报错，不算就绪
    const conflict = kimi({ providers: [{ ...base, hasKey: true, hasOAuth: true, conflict: true }] });
    expect(resolveOnboardingEngineState('kimi', avail, conflict)).toEqual({ status: 'needs-auth', version: '2.8.1' });
    expect(summarizeOnboardingEngines(ENGINE_IDS, avail, conflict).anyUsable).toBe(false);

    for (const auth of [{ hasEnvTableKey: true }, { hasAmbientAuth: true }]) {
      const snap = kimi({ providers: [{ ...base, ...auth }] });
      expect(resolveOnboardingEngineState('kimi', avail, snap)).toEqual({ status: 'ready', version: '2.8.1' });
      expect(summarizeOnboardingEngines(ENGINE_IDS, avail, snap).anyUsable).toBe(true);
    }

    // 模型级凭据
    expect(resolveOnboardingEngineState('kimi', avail, kimi({ hasModelAuth: true }))).toEqual({
      status: 'ready',
      version: '2.8.1',
    });

    // 可用性与就绪同源：就绪的快照引擎一定可选
    const keyed = kimi({ providers: [{ ...base, hasKey: true }] });
    expect(engineAvailabilityFromSnapshot(keyed).kimi).toBe(true);
  });

  it('Kimi 无 config.toml → 不可用且不算就绪（KIMI_MODEL_* 零配置环境模型刻意不在本判断里半支持）', () => {
    const noConfig = emptySnap({
      kimi: {
        home: '/home/.kimi-code',
        configPath: '/home/.kimi-code/config.toml',
        exists: false,
        version: '2.8.1',
        providers: [],
        kap: { installed: true, running: false },
      },
    });
    expect(resolveOnboardingEngineState('kimi', allFalseAvailability(), noConfig)).toEqual({
      status: 'needs-auth',
      version: '2.8.1',
    });
    expect(engineAvailabilityFromSnapshot(noConfig).kimi).toBe(false);
  });

  it('Kimi 未安装、无 config.toml → missing 出口', () => {
    const snap = emptySnap({
      kimi: {
        home: '/home/.kimi-code',
        configPath: '/home/.kimi-code/config.toml',
        exists: false,
        providers: [],
        kap: { installed: false, running: false },
      },
    });
    expect(resolveOnboardingEngineState('kimi', allFalseAvailability(), snap)).toEqual({
      status: 'missing',
      version: undefined,
    });
  });
});
