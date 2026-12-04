/**
 * Codex 官方订阅场景（无 config.toml / Keyring 凭据 / auth.json 新字段 / force 刷新）配置快照回归。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnProbeStub = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../engine/spawnProbe', () => ({
  spawnProbe: (...args: unknown[]) => spawnProbeStub.fn(...args),
}));
vi.mock('../engine/npmGlobal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/npmGlobal')>();
  return { ...actual, newestNpmPackage: () => undefined };
});
vi.mock('../engine/codex/resolveCodex', () => ({
  resolveCodexCli: () => ({ command: 'codex', args: ['--version'], shell: false }),
  codexSpawnEnv: () => undefined,
}));

import type { CodexRuntimeProbeOptions, CodexRuntimeProbeResult } from '../engine/codex/codexCatalogProbe';
import { invalidateEngineConfigVersionCache, readCodexConfigAsync } from './engineConfigs';

let home: string;
let prevCodexHome: string | undefined;
let prevCodexApiKey: string | undefined;
let prevCodexAccessToken: string | undefined;

beforeEach(() => {
  prevCodexHome = process.env.CODEX_HOME;
  prevCodexApiKey = process.env.CODEX_API_KEY;
  prevCodexAccessToken = process.env.CODEX_ACCESS_TOKEN;
  delete process.env.CODEX_API_KEY;
  delete process.env.CODEX_ACCESS_TOKEN;
  home = mkdtempSync(join(tmpdir(), 'cs-codex-official-'));
  process.env.CODEX_HOME = home;
  invalidateEngineConfigVersionCache();
  spawnProbeStub.fn.mockReset();
  spawnProbeStub.fn.mockResolvedValue({
    status: 0,
    stdout: 'codex-cli 0.118.0',
    stderr: '',
    timedOut: false,
  });
});

afterEach(() => {
  if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = prevCodexHome;
  if (prevCodexApiKey === undefined) delete process.env.CODEX_API_KEY;
  else process.env.CODEX_API_KEY = prevCodexApiKey;
  if (prevCodexAccessToken === undefined) delete process.env.CODEX_ACCESS_TOKEN;
  else process.env.CODEX_ACCESS_TOKEN = prevCodexAccessToken;
  invalidateEngineConfigVersionCache();
  rmSync(home, { recursive: true, force: true });
});

describe('readCodexConfigAsync — Codex 官方订阅兼容性', () => {
  it('无 config.toml + auth.json(chatgptAuthTokens)：保留 chatgpt 并用运行时探针补齐模型目录', async () => {
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgptAuthTokens' }), 'utf8');
    const probeRuntime = vi.fn(async (_opts: CodexRuntimeProbeOptions): Promise<CodexRuntimeProbeResult> => ({
      authMode: 'chatgpt',
      models: [
        { slug: 'gpt-5.3-codex', efforts: ['low', 'medium', 'high'] },
        { slug: 'gpt-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
      ],
    }));

    const snap = await readCodexConfigAsync({ probeRuntime });
    expect(snap.exists).toBe(false);
    expect(snap.version).toBe('0.118.0');
    expect(snap.authMode).toBe('chatgpt');
    expect(snap.catalogModels?.map((m) => m.slug)).toEqual(['gpt-5.3-codex', 'gpt-5.4']);
    expect(snap.catalogModels?.find((m) => m.isDefault)?.slug).toBe('gpt-5.4');
    expect(probeRuntime).toHaveBeenCalledTimes(1);
    expect(probeRuntime).toHaveBeenCalledWith({ home, version: '0.118.0', force: undefined });
  });

  it('无 config.toml 且无 auth.json（凭据在系统 Keyring）：经运行时探针补齐 authMode 与目录', async () => {
    const probeRuntime = vi.fn(async (): Promise<CodexRuntimeProbeResult> => ({
      authMode: 'chatgpt',
      models: [{ slug: 'gpt-5.4', isDefault: true }],
    }));

    const snap = await readCodexConfigAsync({ probeRuntime });
    expect(snap.exists).toBe(false);
    expect(snap.authMode).toBe('chatgpt');
    expect(snap.catalogModels).toEqual([{ slug: 'gpt-5.4', isDefault: true }]);
    expect(probeRuntime).toHaveBeenCalledTimes(1);
  });

  it('识别上游真实 camelCase auth_mode 变体与 CODEX_ACCESS_TOKEN，不误把 app-server 禁用的 CODEX_API_KEY 或空白字段判为已认证', async () => {
    const probeRuntime = vi.fn(async (): Promise<CodexRuntimeProbeResult> => ({ authMode: 'none', models: [] }));

    for (const mode of ['personalAccessToken', 'agentIdentity', 'headers', 'bedrockApiKey', 'bedrockAccessKeys']) {
      writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: mode }), 'utf8');
      expect((await readCodexConfigAsync({ probeRuntime })).authMode).toBe('apikey');
    }

    // 空白字符串字段不得误判为已认证
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: '   ' }), 'utf8');
    expect((await readCodexConfigAsync({ probeRuntime })).authMode).toBe('none');

    // codex app-server 硬编码禁用 CODEX_API_KEY，不得误报已认证
    rmSync(join(home, 'auth.json'));
    process.env.CODEX_API_KEY = 'sk-ignored-in-app-server';
    expect((await readCodexConfigAsync({ probeRuntime })).authMode).toBe('none');
    delete process.env.CODEX_API_KEY;

    // codex app-server 实际接受 CODEX_ACCESS_TOKEN
    process.env.CODEX_ACCESS_TOKEN = 'pat-placeholder';
    expect((await readCodexConfigAsync({ probeRuntime })).authMode).toBe('apikey');
  });

  it('透传运行时探针回报的 requiresOpenaiAuth=false（如内置 ollama 免 OpenAI 鉴权）', async () => {
    const probeRuntime = vi.fn(async (): Promise<CodexRuntimeProbeResult> => ({
      authMode: 'none',
      requiresOpenaiAuth: false,
      models: [{ slug: 'llama3.3' }],
    }));

    const snap = await readCodexConfigAsync({ probeRuntime });
    expect(snap.authMode).toBe('none');
    expect(snap.requiresOpenaiAuth).toBe(false);
    expect(snap.catalogModels?.map((m) => m.slug)).toEqual(['llama3.3']);
  });

  it('已有本地 model_catalog_json 与 auth.json 时不再触发额外运行时探针', async () => {
    const catalogFile = join(home, 'catalog.json');
    writeFileSync(catalogFile, JSON.stringify({ models: [{ slug: 'custom-m1', context_window: 128_000 }] }), 'utf8');
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt' }), 'utf8');
    writeFileSync(join(home, 'config.toml'), `model = "custom-m1"\nmodel_catalog_json = ${JSON.stringify(catalogFile)}\n`, 'utf8');

    const probeRuntime = vi.fn(async (): Promise<CodexRuntimeProbeResult> => ({
      authMode: 'chatgpt',
      models: [{ slug: 'should-not-probe' }],
    }));

    const snap = await readCodexConfigAsync({ probeRuntime });
    expect(snap.exists).toBe(true);
    expect(snap.catalogModels?.map((m) => m.slug)).toEqual(['custom-m1']);
    expect(probeRuntime).not.toHaveBeenCalled();
  });

  it('force=true 显式刷新必透传至运行时探针（确保 Keyring 登出/新模型可即时刷新）', async () => {
    const probeRuntime = vi
      .fn(async (opts: CodexRuntimeProbeOptions): Promise<CodexRuntimeProbeResult> => {
        if (opts.force) return { authMode: 'none', models: [{ slug: 'gpt-5.5', isDefault: true }] };
        return { authMode: 'chatgpt', models: [{ slug: 'gpt-5.4', isDefault: true }] };
      });

    const first = await readCodexConfigAsync({ probeRuntime });
    expect(first.authMode).toBe('chatgpt');
    expect(first.catalogModels?.[0]?.slug).toBe('gpt-5.4');

    const refreshed = await readCodexConfigAsync({ force: true, probeRuntime });
    expect(refreshed.authMode).toBe('none');
    expect(refreshed.catalogModels?.[0]?.slug).toBe('gpt-5.5');
    expect(probeRuntime).toHaveBeenLastCalledWith({ home, version: '0.118.0', force: true });
  });

  it('空白 env_key 值与原型链属性名判 hasKey=false；含未激活备用 provider 但实际走内置 openai+Keyring 时仍触发探针', async () => {
    const prevBlank = process.env.CS_CODEX_BLANK_KEY;
    process.env.CS_CODEX_BLANK_KEY = '   ';
    try {
      const catalogFile = join(home, 'catalog.json');
      writeFileSync(catalogFile, JSON.stringify({ models: [{ slug: 'gpt-5.4', context_window: 272_000 }] }), 'utf8');
      writeFileSync(
        join(home, 'config.toml'),
        [
          `model = "gpt-5.4"`,
          `model_catalog_json = ${JSON.stringify(catalogFile)}`,
          '',
          '[model_providers.backup]',
          'base_url = "https://proxy.example/v1"',
          'env_key = "CS_CODEX_BLANK_KEY"',
          '',
          '[model_providers.proto]',
          'base_url = "https://proto.example/v1"',
          'env_key = "toString"',
        ].join('\n'),
        'utf8',
      );

      const probeRuntime = vi.fn(async (): Promise<CodexRuntimeProbeResult> => ({
        authMode: 'chatgpt',
        models: [],
      }));

      const snap = await readCodexConfigAsync({ probeRuntime });
      expect(snap.providers.find((p) => p.id === 'backup')?.hasKey).toBe(false);
      expect(snap.providers.find((p) => p.id === 'proto')?.hasKey).toBe(false);
      // activeProvider 未设（走内置 openai），未激活的备用 provider 不应阻断 Keyring 认证探测
      expect(probeRuntime).toHaveBeenCalledTimes(1);
      expect(snap.authMode).toBe('chatgpt');
    } finally {
      if (prevBlank === undefined) delete process.env.CS_CODEX_BLANK_KEY;
      else process.env.CS_CODEX_BLANK_KEY = prevBlank;
    }
  });
});
