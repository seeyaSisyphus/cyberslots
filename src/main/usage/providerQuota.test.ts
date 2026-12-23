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

function writeKimi(apiKey = 'sk-kimi-test'): void {
  mkdirSync(paths.kimi, { recursive: true });
  writeFileSync(
    join(paths.kimi, 'config.toml'),
    ['[providers.kimi]', 'base_url = "https://api.kimi.com/coding/v1"', `api_key = "${apiKey}"`].join('\n'),
  );
}

function mockKimiFetch(body: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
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

describe('Kimi 配额窗口解析', () => {
  it('新 usages 无 limit_7d 时忽略遗留 usage 周窗，并读取月总额度', async () => {
    writeKimi();
    mockKimiFetch({
      limits: [{
        window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
        detail: { limit: '100', used: '76', remaining: '24', resetTime: '2027-01-01T00:00:00Z' },
      }],
      usage: { limit: '100', remaining: '100', resetTime: '2027-01-02T00:00:00Z' },
      usages: {
        limit_5h: { used_ratio: 0.7621, reset_time: '2027-01-01T00:00:00Z' },
        limit_month_total: { used_ratio: 0.8801, reset_time: '2027-01-28T00:00:00Z' },
        limit_month_code: { used_ratio: 0.8801, reset_time: '2027-01-28T00:00:00Z' },
      },
    });

    const quotas = await getProviderQuotas(true);

    expect(quotas).toHaveLength(1);
    expect(quotas[0]).toMatchObject({
      provider: 'kimi',
      ok: true,
      tiers: [
        { name: 'five_hour', utilization: 76, resetsAt: Date.parse('2027-01-01T00:00:00Z') },
        { name: 'monthly', utilization: 88.01, resetsAt: Date.parse('2027-01-28T00:00:00Z') },
      ],
    });
    expect(quotas[0]?.tiers?.some((tier) => tier.name === 'weekly')).toBe(false);
  });

  it('新 usages 下发 limit_7d 时保留周窗，limits 缺失时以 limit_5h 比例兜底', async () => {
    writeKimi();
    mockKimiFetch({
      usage: { limit: '100', remaining: '100', resetTime: '2027-01-02T00:00:00Z' },
      usages: {
        limit_5h: { used_ratio: 0.25, reset_time: '2027-01-01T00:00:00Z' },
        limit_7d: { used_ratio: 0.4, reset_time: '2027-01-07T00:00:00Z' },
        limit_month_total: { used_ratio: 0.8, reset_time: '2027-01-28T00:00:00Z' },
      },
    });

    const quotas = await getProviderQuotas(true);

    expect(quotas[0]?.tiers).toEqual([
      { name: 'five_hour', utilization: 25, resetsAt: Date.parse('2027-01-01T00:00:00Z') },
      { name: 'weekly', utilization: 40, resetsAt: Date.parse('2027-01-07T00:00:00Z') },
      { name: 'monthly', utilization: 80, resetsAt: Date.parse('2027-01-28T00:00:00Z') },
    ]);
  });

  it('只有 monthCode 而没有 monthTotal 时不伪造月总额度，也不回退旧周窗', async () => {
    writeKimi();
    mockKimiFetch({
      limits: [{ detail: { limit: '100', remaining: '75', resetTime: '2027-01-01T00:00:00Z' } }],
      usage: { limit: '100', remaining: '50', resetTime: '2027-01-02T00:00:00Z' },
      usages: {
        limit_month_code: { used_ratio: 0.2, reset_time: '2027-01-28T00:00:00Z' },
      },
    });

    const quotas = await getProviderQuotas(true);

    expect(quotas[0]?.tiers).toEqual([
      { name: 'five_hour', utilization: 25, resetsAt: Date.parse('2027-01-01T00:00:00Z') },
    ]);
  });

  it('完全没有 usages 的旧响应仍兼容顶层 usage 周窗', async () => {
    writeKimi();
    mockKimiFetch({
      limits: [{ detail: { limit: '100', remaining: '75', resetTime: '2027-01-01T00:00:00Z' } }],
      usage: { limit: '100', remaining: '50', resetTime: '2027-01-07T00:00:00Z' },
    });

    const quotas = await getProviderQuotas(true);

    expect(quotas[0]?.tiers).toEqual([
      { name: 'five_hour', utilization: 25, resetsAt: Date.parse('2027-01-01T00:00:00Z') },
      { name: 'weekly', utilization: 50, resetsAt: Date.parse('2027-01-07T00:00:00Z') },
    ]);
  });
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
