import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const paths = vi.hoisted(() => ({
  kimi: '',
  codex: '',
  ompAgent: '',
  opencode: '',
  opencodeExists: false,
  dsh: '',
}));

vi.mock('../config/engineConfigs', () => ({
  kimiHomeDir: () => paths.kimi,
  codexHomeDir: () => paths.codex,
}));
vi.mock('../engine/ompShared/ompHome', () => ({
  ompSessionStorage: () => ({ agentDir: paths.ompAgent }),
}));
vi.mock('../engine/opencode/resolveOpencode', () => ({
  resolveOpencodeConfigPath: () => ({ configPath: paths.opencode, configExists: paths.opencodeExists }),
}));
vi.mock('../engine/dsh/resolveDsh', () => ({ dshHome: () => paths.dsh }));
vi.mock('./dshCredential', () => ({ detectDshDeepseekKey: () => undefined }));
vi.mock('../log/logger', () => ({ log: { warn: vi.fn() } }));

import { getProviderQuotas } from './providerQuota';

let root = '';

function writeOmp(apiKey: string): void {
  writeFileSync(
    join(paths.ompAgent, 'models.yml'),
    ['providers:', '  minimax:', '    baseUrl: https://api.minimaxi.com/v1', `    apiKey: ${apiKey}`].join('\n'),
  );
}

function writeOpencode(apiKey: string): void {
  writeFileSync(
    paths.opencode,
    `{
      // JSONC 与尾随逗号均由真实探测链解析
      "provider": {
        "minimax": {
          "options": {
            "baseURL": "https://api.minimaxi.com/v1",
            "apiKey": "${apiKey}",
          },
        },
      },
    }`,
  );
  paths.opencodeExists = true;
}

function mockMinimaxFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () =>
    new Response(
      JSON.stringify({
        base_resp: { status_code: 0 },
        model_remains: [
          {
            model_name: 'general',
            current_interval_remaining_percent: 48,
            end_time: 1_800_000_000_000,
            current_weekly_status: 1,
            current_weekly_remaining_percent: 78,
            weekly_end_time: '2027-01-08T00:00:00Z',
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function expectMiniMaxRequest(fetchMock: ReturnType<typeof vi.fn>, key: string): void {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
  expect(url).toBe('https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains');
  expect(init.headers).toEqual({ Authorization: `Bearer ${key}`, Accept: 'application/json' });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'provider-quota-'));
  paths.kimi = join(root, 'kimi');
  paths.codex = join(root, 'codex');
  paths.ompAgent = join(root, 'omp-agent');
  paths.opencode = join(root, 'opencode.jsonc');
  paths.opencodeExists = false;
  paths.dsh = join(root, 'dsh');
  mkdirSync(paths.codex, { recursive: true });
  mkdirSync(paths.ompAgent, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('getProviderQuotas 引擎配置凭据链', () => {
  it('MiniMax key 只在 omp models.yml 时也返回 5 小时与周窗套餐余量', async () => {
    writeOmp('sk-omp-only');
    const fetchMock = mockMinimaxFetch();

    const quotas = await getProviderQuotas(true);

    expect(quotas).toHaveLength(1);
    expect(quotas[0]).toMatchObject({
      provider: 'minimax',
      ok: true,
      tiers: [
        { name: 'five_hour', utilization: 52, resetsAt: 1_800_000_000_000 },
        { name: 'weekly', utilization: 22, resetsAt: Date.parse('2027-01-08T00:00:00Z') },
      ],
    });
    expectMiniMaxRequest(fetchMock, 'sk-omp-only');
  });

  it('MiniMax key 只在 opencode JSONC 环境引用时也走同一查询链', async () => {
    vi.stubEnv('MINIMAX_QUOTA_TEST_KEY', 'sk-opencode-only');
    writeOpencode('{env:MINIMAX_QUOTA_TEST_KEY}');
    const fetchMock = mockMinimaxFetch();

    const quotas = await getProviderQuotas(true);

    expect(quotas).toHaveLength(1);
    expect(quotas[0]).toMatchObject({ provider: 'minimax', ok: true });
    expect(quotas[0]?.tiers?.map((tier) => tier.utilization)).toEqual([52, 22]);
    expectMiniMaxRequest(fetchMock, 'sk-opencode-only');
  });

  it('保持既有凭据优先级：codex 命中后不被 omp/opencode 覆盖', async () => {
    vi.stubEnv('MINIMAX_CODEX_TEST_KEY', 'sk-codex-first');
    writeFileSync(
      join(paths.codex, 'config.toml'),
      ['[model_providers.minimax]', 'base_url = "https://api.minimaxi.com/v1"', 'env_key = "MINIMAX_CODEX_TEST_KEY"'].join('\n'),
    );
    writeOmp('sk-omp-later');
    writeOpencode('sk-opencode-later');
    const fetchMock = mockMinimaxFetch();

    await getProviderQuotas(true);

    expectMiniMaxRequest(fetchMock, 'sk-codex-first');
  });

  it('omp/opencode 只有命令型或文件型凭据时不发配额请求', async () => {
    writeOmp('"!printf secret"');
    writeOpencode('{file:/tmp/secret}');
    const fetchMock = mockMinimaxFetch();

    await expect(getProviderQuotas(true)).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
