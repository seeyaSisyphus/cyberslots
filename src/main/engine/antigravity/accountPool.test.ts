import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  AntigravityAccountQuotaView,
  AntigravityQuotaChannel,
  AntigravityQuotaWindowId,
} from '@shared/antigravity';

import { AntigravityAccountPool, type AntigravityAccountPoolOptions } from './accountPool';
import { AntigravityUsageError } from './antigravityQuota';
import { createFakeLoginCli, type FakeLoginCli } from './fixtures/fakeLoginCli';

type QueryUsage = NonNullable<AntigravityAccountPoolOptions['queryUsage']>;
type WindowInput = [AntigravityQuotaChannel, AntigravityQuotaWindowId, number, number?];

const roots: string[] = [];
const pools: AntigravityAccountPool[] = [];
const fakeClis: FakeLoginCli[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.dispose()));
  for (const cli of fakeClis.splice(0)) cli.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agy-account-pool-'));
  roots.push(root);
  return root;
}

function quota(windows: WindowInput[], queriedAt = 1000): AntigravityAccountQuotaView {
  return {
    queriedAt,
    windows: windows.map(([channel, window, remainingFraction, resetsAt]) => ({
      channel,
      window,
      remainingFraction,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    })),
  };
}

const GEMINI_EMPTY: WindowInput[] = [
  ['gemini', '5h', 0, 5000],
  ['gemini', 'weekly', 0, 6000],
];
const GEMINI_READY: WindowInput[] = [
  ['gemini', '5h', 1, 7000],
  ['gemini', 'weekly', 1, 8000],
];

function makePool(root: string, queryUsage: QueryUsage, now: () => number): AntigravityAccountPool {
  const pool = new AntigravityAccountPool({
    rootDir: root,
    cliPath: join(root, 'fake-agy.cjs'),
    now,
    queryUsage,
    isolatedCredentialsSupported: true,
  });
  pools.push(pool);
  return pool;
}

function seedState(root: string, state: unknown): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'accounts.json'), JSON.stringify(state));
}

/** 只落一个不含 id_token_email 的假 token：用于「已配置可选中」与邮箱日志回退。 */
function seedCredentials(root: string, slot: number): void {
  const dir = join(root, 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'antigravity-oauth-token'), JSON.stringify({ access_token: 'FAKE_ACCESS_TOKEN_NOT_REAL' }));
}

/** 槽位自己 HOME 下的 agy 登录日志（不是真实 homedir）。 */
function seedAuthLog(root: string, slot: number, contents: string): string {
  const dir = join(root, 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli', 'log');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'cli-test.log');
  writeFileSync(file, contents);
  return file;
}

function readState(root: string): {
  version?: unknown;
  activeSlot?: unknown;
  accounts?: Record<string, Record<string, unknown>>;
} {
  return JSON.parse(readFileSync(join(root, 'accounts.json'), 'utf8')) as {
    version?: unknown;
    activeSlot?: unknown;
    accounts?: Record<string, Record<string, unknown>>;
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fakeCli(options?: Parameters<typeof createFakeLoginCli>[0]): FakeLoginCli {
  const cli = createFakeLoginCli(options);
  fakeClis.push(cli);
  return cli;
}

describe('accountPool · 快照与持久化', () => {
  it('初始快照四槽：slot1 默认配置，slot2-4 隔离且未登录', () => {
    const root = makeRoot();
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    const snapshot = pool.snapshot();
    expect(snapshot.activeSlot).toBe(1);
    expect(snapshot.queriedAt).toBe(0);
    expect(snapshot.accounts.map((account) => [account.slot, account.isolated, account.status])).toEqual([
      [1, false, 'unknown'],
      [2, true, 'auth-required'],
      [3, true, 'auth-required'],
      [4, true, 'auth-required'],
    ]);
    expect(existsSync(join(root, 'accounts', 'slot-2'))).toBe(false);
    expect(existsSync(join(root, 'accounts', 'slot-3'))).toBe(false);
    expect(existsSync(join(root, 'accounts', 'slot-4'))).toBe(false);
  });

  it('setActiveSlot 原子写盘，新实例从 accounts.json 恢复', () => {
    const root = makeRoot();
    seedCredentials(root, 3);
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    pool.setActiveSlot(3);
    expect(readState(root)).toEqual({ version: 1, activeSlot: 3, accounts: {} });
    const restored = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    expect(restored.activeSlot).toBe(3);
  });

  it('未配置凭据的备用槽不可选中；槽 1 默认配置始终可选', () => {
    const root = makeRoot();
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    expect(() => pool.setActiveSlot(2)).toThrow(/尚未登录/);
    expect(() => pool.setActiveSlot(4)).toThrow(/尚未登录/);
    expect(pool.activeSlot).toBe(1);
    seedCredentials(root, 2);
    expect(pool.setActiveSlot(2).activeSlot).toBe(2);
    expect(pool.setActiveSlot(1).activeSlot).toBe(1);
  });

  it('持久化只保留 slot / restrictedAt / cooldownUntil，token / URL / code 一律不落盘', () => {
    const root = makeRoot();
    seedState(root, {
      version: 1,
      activeSlot: 2,
      accounts: {
        2: {
          restrictedAt: 111,
          cooldownUntil: 222,
          access_token: 'FAKE_ACCESS_TOKEN_NOT_REAL',
          refresh_token: 'FAKE_REFRESH_TOKEN_NOT_REAL',
          authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?code=FAKE_CODE_NOT_REAL',
          code: 'FAKE_CODE_NOT_REAL',
        },
        3: { cooldownUntil: 333 },
      },
    });
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    seedCredentials(root, 4);
    pool.setActiveSlot(4);
    const raw = readState(root);
    expect(Object.keys(raw).sort()).toEqual(['accounts', 'activeSlot', 'version']);
    expect(raw.activeSlot).toBe(4);
    expect(Object.keys(raw.accounts ?? {})).toEqual(['2', '3']);
    expect(Object.keys(raw.accounts?.['2'] ?? {}).sort()).toEqual(['cooldownUntil', 'restrictedAt']);
    expect(Object.keys(raw.accounts?.['3'] ?? {})).toEqual(['cooldownUntil']);
    const text = readFileSync(join(root, 'accounts.json'), 'utf8');
    for (const secret of ['FAKE_ACCESS_TOKEN', 'FAKE_REFRESH_TOKEN', 'authorizationUrl', 'FAKE_CODE_NOT_REAL']) {
      expect(text).not.toContain(secret);
    }
    expect(pool.snapshot().accounts[1]).toMatchObject({ slot: 2, status: 'restricted', cooldownUntil: 222 });
  });
});

describe('accountPool · queryAll', () => {
  it('按槽位顺序查询四槽并汇总快照', async () => {
    const root = makeRoot();
    for (const slot of [2, 3, 4]) seedCredentials(root, slot);
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        return quota(GEMINI_READY, 1000 + account.slot);
      },
      () => 1000,
    );
    const snapshot = await pool.queryAll(true);
    expect(queried).toEqual([1, 2, 3, 4]);
    expect(snapshot.queriedAt).toBe(1000);
    expect(snapshot.accounts.map((account) => [account.slot, account.status])).toEqual([
      [1, 'ready'],
      [2, 'ready'],
      [3, 'ready'],
      [4, 'ready'],
    ]);
  });

  it('非强制首查跳过未初始化备用槽，已有凭据的槽才补查且不物化空目录', async () => {
    const root = makeRoot();
    const queried: number[] = [];
    const pool = makePool(root, async (account) => {
      queried.push(account.slot);
      return quota(GEMINI_READY);
    }, () => 1000);
    await pool.queryAll(false, true);
    expect(queried).toEqual([1]);
    for (const slot of [2, 3, 4]) expect(existsSync(join(root, 'accounts', `slot-${slot}`))).toBe(false);

    const slot2Data = join(root, 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli');
    mkdirSync(slot2Data, { recursive: true });
    writeFileSync(join(slot2Data, 'antigravity-oauth-token'), 'fixture-only');
    const initialized = makePool(root, async (account) => {
      queried.push(account.slot);
      return quota(GEMINI_READY);
    }, () => 1000);
    await initialized.queryAll(false, true);
    expect(queried).toEqual([1, 2]);
    expect(existsSync(join(root, 'accounts', 'slot-3'))).toBe(false);
    expect(existsSync(join(root, 'accounts', 'slot-4'))).toBe(false);
  });

  it('非强制查询立即返回快照，后台刷新完成后 refreshing 归零并补齐额度', async () => {
    const root = makeRoot();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const queried: number[] = [];
    const pool = makePool(root, async (account) => {
      queried.push(account.slot);
      await gate;
      return quota(GEMINI_READY, 2000);
    }, () => 1000);

    const first = await pool.queryAll(false);
    expect(first.refreshing).toBe(true);
    expect(first.accounts[0]?.quota).toBeUndefined();
    expect(queried).toEqual([1]);

    release();
    await waitFor(() => pool.snapshot().refreshing !== true);
    expect(pool.snapshot().accounts[0]?.quota?.windows).toHaveLength(2);
  });

  it('退出登录删除凭据、清缓存并回到账号 1，未登录槽不再查询也不能选中', async () => {
    const root = makeRoot();
    const queried: number[] = [];
    const pool = makePool(root, async (account) => {
      queried.push(account.slot);
      return quota(GEMINI_READY, 2000);
    }, () => 1000);
    seedCredentials(root, 2);
    seedAuthLog(root, 2, 'OAuth: authenticated successfully as removed@example.com\n');
    await pool.queryAccount(2, true);
    expect(pool.snapshot().accounts[1]?.quota).toBeDefined();
    pool.setActiveSlot(2);
    await pool.logout(2);
    expect(existsSync(join(root, 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))).toBe(false);
    const snapshot = pool.snapshot();
    expect(snapshot.activeSlot).toBe(1);
    expect(snapshot.accounts[1]).toMatchObject({ configured: false, status: 'auth-required' });
    expect(snapshot.accounts[1]?.email).toBeUndefined();
    expect(snapshot.accounts[1]?.quota).toBeUndefined();
    expect(() => pool.setActiveSlot(2)).toThrow(/尚未登录/);
    queried.length = 0;
    await pool.queryAll(true);
    expect(queried).not.toContain(2);
    const restored = makePool(root, async (account) => {
      queried.push(account.slot);
      return quota(GEMINI_READY, 2000);
    }, () => 1000);
    expect(restored.snapshot().accounts[1]).toMatchObject({ configured: false, status: 'auth-required' });
    expect(restored.snapshot().accounts[1]?.quota).toBeUndefined();
  });

  it('凭据删除失败时不假装退出，活动槽与登录状态保持原样', async () => {
    const root = makeRoot();
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    seedCredentials(root, 2);
    const token = join(root, 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    rmSync(token);
    mkdirSync(token); // 凭据路径被异常替换为目录：删除失败时不得改变登录状态。
    pool.setActiveSlot(2);
    await expect(pool.logout(2)).rejects.toThrow();
    expect(pool.activeSlot).toBe(2);
    expect(readState(root).activeSlot).toBe(2);
    expect(pool.snapshot().accounts[1]?.configured).toBe(true);
  });

  it('持久化活动槽已没有凭据时，重启兜底回账号 1', () => {
    const root = makeRoot();
    seedState(root, { version: 1, activeSlot: 2, accounts: {} });
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    expect(pool.activeSlot).toBe(1);
  });

  it('切换数据目录时同样清理无凭据槽的旧额度与 queriedAt', async () => {
    const firstRoot = makeRoot();
    const nextRoot = makeRoot();
    const pool = makePool(firstRoot, async () => quota(GEMINI_READY), () => 1000);
    writeFileSync(join(nextRoot, 'quota-cache.json'), JSON.stringify({ version: 1, accounts: { 2: quota(GEMINI_READY, 2000) } }));
    pool.configure({ rootDir: nextRoot });
    expect(pool.snapshot().accounts[1]).toMatchObject({ configured: false, status: 'auth-required' });
    expect(pool.snapshot().accounts[1]?.quota).toBeUndefined();
    expect(pool.snapshot().queriedAt).toBe(0);
  });

  it('成功查询的额度落盘，冷启动快照先恢复旧值', async () => {
    const root = makeRoot();
    const pool = makePool(root, async () => quota(GEMINI_READY, 2000), () => 1000);
    await pool.queryAll(true);
    const raw = JSON.parse(readFileSync(join(root, 'quota-cache.json'), 'utf8')) as {
      accounts?: Record<string, { queriedAt?: number; windows?: unknown[] }>;
    };
    expect(raw.accounts?.['1']?.queriedAt).toBe(2000);
    expect(raw.accounts?.['1']?.windows).toHaveLength(2);

    const restored = makePool(root, async () => quota(GEMINI_READY, 3000), () => 1000);
    const snapshot = restored.snapshot();
    expect(snapshot.accounts[0]?.configured).toBe(true);
    expect(snapshot.accounts[0]?.quota?.windows).toHaveLength(2);
    expect(snapshot.accounts[0]?.quota?.queriedAt).toBe(2000);
  });
});

describe('accountPool · /usage 缓存与并发', () => {
  it('60s 内复用缓存，超过后重新查询；失败结果不进入缓存', async () => {
    const root = makeRoot();
    const clock = { now: 1000 };
    let calls = 0;
    const pool = makePool(
      root,
      async () => {
        calls += 1;
        return quota(GEMINI_READY, clock.now);
      },
      () => clock.now,
    );
    await pool.queryAccount(1);
    await pool.queryAccount(1);
    expect(calls).toBe(1);
    clock.now += 59_999;
    await pool.queryAccount(1);
    expect(calls).toBe(1);
    clock.now += 1;
    await pool.queryAccount(1);
    expect(calls).toBe(2);

    // 失败短缓存防刷；显式额度坐实（force）必须可以立即重试。
    let failures = 0;
    const retry = makePool(
      root,
      async () => {
        failures += 1;
        if (failures === 1) throw new Error('temporary upstream failure');
        return quota(GEMINI_READY, clock.now);
      },
      () => clock.now,
    );
    expect((await retry.queryAccount(2)).status).toBe('error');
    expect((await retry.queryAccount(2, true)).status).toBe('ready');
    expect(failures).toBe(2);
  });

  it('单账号查询失败保留上一份额度并返回账号级错误', async () => {
    const root = makeRoot();
    let fail = false;
    const pool = makePool(root, async () => {
      if (fail) throw new Error('temporary upstream timeout');
      return quota(GEMINI_READY, 1000);
    }, () => 1000);
    await pool.queryAccount(1);
    fail = true;
    const view = await pool.queryAccount(1, true);
    expect(view.status).toBe('error');
    expect(view.error).toContain('temporary upstream timeout');
    expect(view.quota?.windows).toEqual(GEMINI_READY.map(([channel, window, remainingFraction, resetsAt]) => ({
      channel, window, remainingFraction, resetsAt,
    })));
  });

  it('失败短缓存防刷，30s 后自动重试，force 可立即绕过', async () => {
    const root = makeRoot();
    const clock = { now: 1000 };
    let calls = 0;
    const pool = makePool(root, async () => { calls += 1; throw new Error('temporary'); }, () => clock.now);
    expect((await pool.queryAccount(2)).status).toBe('error');
    expect((await pool.queryAccount(2)).status).toBe('error');
    expect(calls).toBe(1);
    clock.now += 30_000;
    expect((await pool.queryAccount(2)).status).toBe('error');
    expect((await pool.queryAccount(2, true)).status).toBe('error');
    expect(calls).toBe(3);
  });

  it('同一槽位的并发查询只发一次 /usage', async () => {
    const root = makeRoot();
    let calls = 0;
    let release: (value: AntigravityAccountQuotaView) => void = () => undefined;
    const pending = new Promise<AntigravityAccountQuotaView>((resolve) => {
      release = resolve;
    });
    const pool = makePool(
      root,
      async () => {
        calls += 1;
        return pending;
      },
      () => 1000,
    );
    const first = pool.queryAccount(1);
    const second = pool.queryAccount(1);
    expect(calls).toBe(1);
    release(quota(GEMINI_READY));
    await expect(first).resolves.toMatchObject({ slot: 1, status: 'ready' });
    await expect(second).resolves.toMatchObject({ slot: 1, status: 'ready' });
  });
});

describe('accountPool · findFailover 选号', () => {
  it('当前槽硬额度耗尽 → 冷却并切到可用槽', async () => {
    const root = makeRoot();
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        return account.slot === 1 ? quota(GEMINI_EMPTY) : quota(GEMINI_READY, 1001);
      },
      () => 1000,
    );
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried).toEqual([1, 2]);
    expect(pool.activeSlot).toBe(1);
    expect(readState(root).accounts?.['1']?.cooldownUntil).toBe(6000);
    expect(pool.snapshot().accounts[0]?.cooldownUntil).toBe(6000);
  });

  it('Claude 通道周额度耗尽时切到仍有 thirdParty 余额的账号 2', async () => {
    const root = makeRoot();
    const thirdParty = (weekly: number, fiveHour: number): WindowInput[] => [
      ...GEMINI_READY,
      ['thirdParty', 'weekly', weekly],
      ['thirdParty', '5h', fiveHour],
      ['argon', 'weekly', 1],
    ];
    const pool = makePool(root, async (account) => account.slot === 1 ? quota(thirdParty(0, 0.33)) : quota(thirdParty(0.53, 1)), () => 1000);
    await expect(pool.findFailover(1, 'claude-opus-5-5')).resolves.toEqual({ kind: 'switch', slot: 2 });
  });

  it('候选槽额度未知时顺序后移，不误判为可用', async () => {
    const root = makeRoot();
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        if (account.slot === 1) return quota(GEMINI_EMPTY);
        if (account.slot === 2) return quota([['gemini', '5h', 0]]);
        return quota(GEMINI_READY, 1001);
      },
      () => 1000,
    );
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'switch', slot: 3 });
    expect(queried).toEqual([1, 2, 3]);
  });

  it('额度耗尽且 reset 缺失 → 冷却回退 5 分钟', async () => {
    const root = makeRoot();
    const pool = makePool(
      root,
      async (account) => account.slot === 1
        ? quota([['gemini', '5h', 0], ['gemini', 'weekly', 0]])
        : quota(GEMINI_READY, 1001),
      () => 1000,
    );
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(readState(root).accounts?.['1']?.cooldownUntil).toBe(1000 + 5 * 60_000);
  });

  it('Argon 只按独立周桶判定：Gemini 主池全满也救不了 Argon 耗尽', async () => {
    const root = makeRoot();
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        if (account.slot === 1) {
          return quota([
            ['argon', 'weekly', 0, 9000],
            ['gemini', '5h', 1, 1000],
            ['gemini', 'weekly', 1, 2000],
          ]);
        }
        return quota([
          ['argon', 'weekly', 1, 9500],
          ['gemini', '5h', 0, 1001],
          ['gemini', 'weekly', 0, 1002],
        ]);
      },
      () => 1000,
    );
    await expect(pool.findFailover(1, 'gemini-4-argon-high')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried).toEqual([1, 2]);
    // 冷却取 Argon 周桶 reset（9000），不是 Gemini 主池的 2000。
    expect(readState(root).accounts?.['1']?.cooldownUntil).toBe(9000);
  });

  it('Argon 周桶有余额时，Gemini 主池耗尽不触发切换', async () => {
    const root = makeRoot();
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        return quota([
          ['argon', 'weekly', 1, 9000],
          ['gemini', '5h', 0, 1000],
          ['gemini', 'weekly', 0, 2000],
        ]);
      },
      () => 1000,
    );
    await expect(pool.findFailover(1, 'gemini-4-argon-high')).resolves.toEqual({ kind: 'unconfirmed' });
    expect(queried).toEqual([1]);
    expect(pool.activeSlot).toBe(1);
  });

  it('缺桶 / 未知模型 / 查询失败都不得坐实 exhausted，也不得切换或写冷却', async () => {
    const root = makeRoot();
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        if (account.slot === 1) {
          return quota([['gemini', '5h', 0, 5000]]);
        }
        return quota(GEMINI_READY, 1001);
      },
      () => 1000,
    );
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'unconfirmed' });
    expect(queried).toEqual([1]);
    expect(pool.activeSlot).toBe(1);
    expect(existsSync(join(root, 'accounts.json'))).toBe(false);

    const unknownChannel = makePool(root, async () => quota(GEMINI_EMPTY), () => 1000);
    await expect(unknownChannel.findFailover(1, 'qwen3-coder')).resolves.toEqual({ kind: 'unconfirmed' });
    expect(unknownChannel.activeSlot).toBe(1);

    const failed = makePool(
      root,
      async () => {
        throw new Error('usage command exploded');
      },
      () => 1000,
    );
    await expect(failed.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'unconfirmed' });
    expect(failed.snapshot().accounts[0]).toMatchObject({ slot: 1, status: 'error' });
  });

  it('冷却中的候选槽直接跳过，过期后才重新查询', async () => {
    const root = makeRoot();
    seedState(root, { version: 1, activeSlot: 1, accounts: { 2: { cooldownUntil: 5000 }, 3: { cooldownUntil: 500 } } });
    const clock = { now: 1000 };
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        return account.slot === 1 ? quota(GEMINI_EMPTY) : quota(GEMINI_READY, clock.now);
      },
      () => clock.now,
    );
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'switch', slot: 3 });
    expect(queried).toEqual([1, 3]);
    expect(pool.activeSlot).toBe(1);

    clock.now = 6000;
    queried.length = 0;
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried).toEqual([1, 2]);
  });

  it('仅 5h 耗尽时冷却取 5h 重置而非 weekly，且 /usage 恢复可用后立即清掉陈旧冷却', async () => {
    const root = makeRoot();
    const clock = { now: 1_000 };
    let slot2FiveHour = 0;
    const thirdParty = (fiveHour: number, weekly: number): WindowInput[] => [
      ...GEMINI_READY,
      ['thirdParty', '5h', fiveHour, 5_000],
      ['thirdParty', 'weekly', weekly, 900_000],
      ['argon', 'weekly', 1, 900_000],
    ];
    const pool = makePool(
      root,
      async (account) => {
        if (account.slot === 1) return quota(thirdParty(0, 0), clock.now);
        if (account.slot === 2) return quota(thirdParty(slot2FiveHour, 0.48), clock.now);
        return quota(thirdParty(1, 0.5), clock.now);
      },
      () => clock.now,
    );

    // 1) 槽 2 仅 5h 耗尽（weekly=0.48），冷却必须记为 5_000（5h），不能记成 900_000（weekly）。
    await expect(pool.findFailover(1, 'claude-opus-5-5')).resolves.toEqual({ kind: 'switch', slot: 3 });
    expect(readState(root).accounts?.['2']?.cooldowns).toEqual({ thirdParty: 5_000 });
    expect(readState(root).accounts?.['2']?.cooldownUntil).toBe(5_000);

    // 2) 在 5_000 到期前，如果实时 /usage 已证明槽 2 恢复可用，必须立刻清除冷却并允许切回槽 2。
    clock.now = 2_000;
    slot2FiveHour = 1;
    await pool.queryAccount(2, true);
    expect(readState(root).accounts?.['2']).toBeUndefined();
    await expect(pool.findFailover(1, 'claude-opus-5-5')).resolves.toEqual({ kind: 'switch', slot: 2 });
  });

  it('冷启动加载 quota-cache.json 时自动修复旧版遗留的虚高周冷却', async () => {
    const root = makeRoot();
    // 复现线上故障：accounts.json 留有旧版误写的 weekly 重置冷却，但 quota-cache.json 已证明可用或仅 5h 耗尽。
    seedState(root, {
      version: 1,
      activeSlot: 3,
      accounts: {
        1: { cooldownUntil: 900_000, cooldowns: { argon: 600_000, thirdParty: 900_000 } },
        2: { cooldownUntil: 900_000, cooldowns: { thirdParty: 900_000 } },
      },
    });
    writeFileSync(
      join(root, 'quota-cache.json'),
      JSON.stringify({
        version: 1,
        accounts: {
          1: quota([
            ['argon', 'weekly', 0, 600_000],
            ['thirdParty', '5h', 1, 5_000],
            ['thirdParty', 'weekly', 0.48, 900_000],
          ], 1_500),
          2: quota([
            ['thirdParty', '5h', 0, 4_000],
            ['thirdParty', 'weekly', 0.49, 900_000],
          ], 1_500),
        },
      }),
    );

    const pool = makePool(
      root,
      async (account) => {
        if (account.slot === 3) return quota([['thirdParty', '5h', 0, 5_000], ['thirdParty', 'weekly', 0, 900_000]], 10_000);
        return quota([['thirdParty', '5h', 1, 20_000], ['thirdParty', 'weekly', 0.48, 900_000]], 10_000);
      },
      () => 10_000,
    );

    // 槽 1 的 thirdParty 冷却应被清除（只保留仍耗尽的 argon），槽 2 的虚高冷却应缩回 4_000（已过期）。
    expect(readState(root).accounts?.['1']).toEqual({ cooldownUntil: 600_000, cooldowns: { argon: 600_000 } });
    expect(readState(root).accounts?.['2']).toBeUndefined();
    await expect(pool.findFailover(3, 'claude-opus-5-5')).resolves.toEqual({ kind: 'switch', slot: 1 });
  });
});

describe('accountPool · 账号错误视图', () => {
  it('auth 错误映射为 auth-required，协议失败映射为 error，均不落 restrictedAt', async () => {
    const root = makeRoot();
    const auth = makePool(
      root,
      async () => {
        throw new AntigravityUsageError('auth-required', 'authentication required');
      },
      () => 1000,
    );
    await expect(auth.queryAccount(1)).resolves.toMatchObject({ slot: 1, status: 'auth-required' });
    expect(existsSync(join(root, 'accounts.json'))).toBe(true);
    expect(readState(root).accounts?.['1']).toMatchObject({ authRequiredAt: 1000 });

    // 同一目录的新实例继承「需要登录」标记：后台探测不得再 spawn（否则又是一次浏览器弹窗）。
    const protocol = makePool(
      root,
      async () => {
        throw new AntigravityUsageError('protocol', 'agy /usage 未返回结构化额度数据');
      },
      () => 1000,
    );
    await expect(protocol.queryAccount(1)).resolves.toMatchObject({ status: 'auth-required' });
    await expect(protocol.queryAccount(1, true)).resolves.toMatchObject({ status: 'error' });
    expect(protocol.snapshot().accounts[0]?.status).toBe('error');
  });
});

describe('accountPool · 登录态失效不得变成周期性弹窗', () => {
  it('auth-required 后自动探测停住（多久都不再 spawn），force 可立即重试', async () => {
    const root = makeRoot();
    const clock = { now: 1000 };
    let calls = 0;
    const pool = makePool(root, async () => {
      calls += 1;
      throw new AntigravityUsageError('auth-required', 'authentication required');
    }, () => clock.now);

    expect((await pool.queryAccount(1)).status).toBe('auth-required');
    expect(calls).toBe(1);
    // 粘性暂停：界面轮询 / 后台刷新一小时都不再 spawn（否则就是定时弹登录页）。
    for (const step of [1, 5, 20, 60, 300, 3600]) {
      clock.now = 1000 + step * 1000;
      expect((await pool.queryAccount(1)).status).toBe('auth-required');
    }
    expect(calls).toBe(1);
    // 用户点刷新/登录：force 立即绕过；失败重新落标记（仍不回到自动循环）。
    expect((await pool.queryAccount(1, true)).status).toBe('auth-required');
    expect(calls).toBe(2);
    clock.now += 3600_000;
    expect((await pool.queryAccount(1)).status).toBe('auth-required');
    expect(calls).toBe(2);
  });

  it('隔离槽的凭据文件变新后，自动探测自行恢复（应用外登录也能识别）', async () => {
    const root = makeRoot();
    let calls = 0;
    seedCredentials(root, 2);
    // 真实时钟：凭据 mtime 与标记时间必须同源，否则比大小没意义。
    // 先落凭据再取时钟，让「标记晚于文件」成立。
    const clock = { now: Date.now() };
    const pool = makePool(root, async () => {
      calls += 1;
      throw new AntigravityUsageError('auth-required', 'authentication required');
    }, () => clock.now);

    await pool.queryAccount(2);
    expect(calls).toBe(1);
    expect((await pool.queryAccount(2)).status).toBe('auth-required');
    expect(calls).toBe(1);
    // 模拟用户在终端里重新登录：token 文件 mtime 比标记新。
    const token = join(root, 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    const later = new Date(clock.now + 5_000);
    utimesSync(token, later, later);
    await pool.queryAccount(2);
    expect(calls).toBe(2);
  });

  it('额度查询成功后清除「需要登录」标记', async () => {
    const root = makeRoot();
    const clock = { now: 1000 };
    let fail = true;
    const pool = makePool(root, async () => {
      if (fail) throw new AntigravityUsageError('auth-required', 'authentication required');
      return quota(GEMINI_READY);
    }, () => clock.now);
    await pool.queryAccount(1);
    expect(pool.snapshot().accounts[0]?.status).toBe('auth-required');
    fail = false;
    await expect(pool.queryAccount(1, true)).resolves.toMatchObject({ status: 'ready' });
    expect(readState(root).accounts?.['1']?.authRequiredAt).toBeUndefined();
    // 标记清掉后自动查询恢复（不再需要 force）。
    clock.now += 61_000;
    await expect(pool.queryAccount(1)).resolves.toMatchObject({ status: 'ready' });
  });

  it('自动整轮刷新有 60s 地板：端上轮询不会无限续命 /usage', async () => {
    const root = makeRoot();
    const clock = { now: 1000 };
    const queried: number[] = [];
    const pool = makePool(root, async (account) => {
      queried.push(account.slot);
      return quota(GEMINI_READY);
    }, () => clock.now);

    await pool.queryAll(false, true);
    expect(queried).toEqual([1]);
    // 一轮刚结束，紧随其后的非强制调用只拿快照。
    await pool.queryAll(false, true);
    clock.now += 30_000;
    await pool.queryAll(false, true);
    expect(queried).toEqual([1]);
    expect(pool.snapshot().refreshing).not.toBe(true);
    // 超过地板后才允许自动再刷。
    clock.now += 31_000;
    await pool.queryAll(false, true);
    expect(queried).toEqual([1, 1]);
    // force 不受地板限制。
    await pool.queryAll(true);
    expect(queried).toEqual([1, 1, 1]);
  });
});

describe('accountPool · restricted 熔断', () => {
  it('当前槽已 restricted → 直接熔断，不再查询任何账号', async () => {
    const root = makeRoot();
    seedState(root, { version: 1, activeSlot: 1, accounts: { 1: { restrictedAt: 100 } } });
    let calls = 0;
    const pool = makePool(
      root,
      async () => {
        calls += 1;
        return quota(GEMINI_READY);
      },
      () => 1000,
    );
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'restricted' });
    expect(calls).toBe(0);
    expect(pool.snapshot().accounts[0]).toMatchObject({ slot: 1, status: 'restricted' });
  });

  it('restricted 优先于冷却：冷却中的 restricted 账号仍必须熔断，不得跳过', async () => {
    const root = makeRoot();
    seedState(root, { version: 1, activeSlot: 1, accounts: { 2: { restrictedAt: 100, cooldownUntil: 5000 } } });
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        return account.slot === 1 ? quota(GEMINI_EMPTY) : quota(GEMINI_READY, 1001);
      },
      () => 1000,
    );
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'restricted' });
    expect(queried).toEqual([1]);
    expect(pool.activeSlot).toBe(1);
  });

  it('候选槽 /usage 返回 403 → 整条链停止并持久化 restrictedAt', async () => {
    const root = makeRoot();
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        if (account.slot === 1) return quota(GEMINI_EMPTY);
        if (account.slot === 2) throw new Error('403 permission denied');
        return quota(GEMINI_READY, 1001);
      },
      () => 1000,
    );
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'restricted' });
    expect(queried).toEqual([1, 2]);
    expect(pool.activeSlot).toBe(1);
    expect(readState(root).accounts?.['2']?.restrictedAt).toBe(1000);
    expect(pool.snapshot().accounts[1]).toMatchObject({ slot: 2, status: 'restricted' });
  });

  it('当前槽在本次 /usage 时才被 403 → 必须熔断为 restricted（不能降级成 unconfirmed）', async () => {
    const root = makeRoot();
    let calls = 0;
    const pool = makePool(
      root,
      async () => {
        calls += 1;
        throw new Error('403 permission denied');
      },
      () => 1000,
    );
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'restricted' });
    expect(calls).toBe(1);
    expect(readState(root).accounts?.['1']?.restrictedAt).toBe(1000);
  });
});

describe('accountPool · 登录生命周期', () => {
  it('login → snapshot 带 authorizationUrl；localhost 回调写 stdin；成功保留 ready 终态并刷新额度', async () => {
    const root = makeRoot();
    const cli = fakeCli({ exitAfterCode: true });
    const pool = makePool(root, async () => quota(GEMINI_READY, 1000), () => 1000);
    pool.configure({ rootDir: root, cliPath: cli.cliPath });

    const started = await pool.login(2);
    const login = started.accounts[1]?.login;
    expect(login).toMatchObject({ status: 'waiting-for-code' });
    expect(login?.authorizationUrl).toContain('accounts.google.com');
    // 登录态只在内存视图里展示，发起登录不写盘（URL / code 永不落 accounts.json）。
    expect(existsSync(join(root, 'accounts.json'))).toBe(false);

    await pool.submitLogin(2, 'http://localhost:1456/oauth-callback?code=FAKE_CODE_123');
    await waitFor(() => pool.snapshot().accounts[1]?.login?.status === 'ready');
    expect(readFileSync(cli.codeFile, 'utf8')).toBe('FAKE_CODE_123');
    await waitFor(() => pool.snapshot().accounts[1]?.status === 'ready');
    expect(pool.snapshot().accounts[1]?.quota?.windows).toHaveLength(2);
    const persisted = readFileSync(join(root, 'accounts.json'), 'utf8');
    for (const secret of ['accounts.google.com', 'FAKE_CODE_123', 'authorizationUrl']) {
      expect(persisted).not.toContain(secret);
    }
  });

  it('同一槽并发发起登录只起一个 CLI，后到调用复用同一登录视图', async () => {
    const root = makeRoot();
    const cli = fakeCli({ exitAfterCode: false });
    const pool = makePool(root, async () => quota(GEMINI_READY, 1000), () => 1000);
    pool.configure({ rootDir: root, cliPath: cli.cliPath });

    const first = pool.login(2);
    const second = pool.login(2);
    const [a, b] = await Promise.all([first, second]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const spawns = readFileSync(cli.argsFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    expect(spawns).toHaveLength(1);
    expect(a).toBe(b);
    expect(a.accounts[1]?.login?.status).toBe('waiting-for-code');
    expect(a.accounts[1]?.login?.authorizationUrl).toContain('accounts.google.com');
  });

  it('登录进程启动失败后清理 logins，额度查询不再被永久挡住', async () => {
    const root = makeRoot();
    let calls = 0;
    const pool = makePool(root, async () => {
      calls += 1;
      return quota(GEMINI_READY, 1000);
    }, () => 1000);
    // 已存在的普通文件但不可执行：spawn 必失败，且不会回退到 PATH 里真实的 agy。
    const broken = join(root, 'broken-agy');
    writeFileSync(broken, 'not an executable');
    pool.configure({ rootDir: root, cliPath: broken });

    const started = await pool.login(2);
    expect(started.accounts[1]?.login?.status).toBe('error');
    await expect(pool.queryAccount(2, true)).resolves.toMatchObject({ slot: 2, status: 'ready' });
    expect(calls).toBe(1);
  });

  it('dispose 取消在途登录并清空 login 视图', async () => {
    const root = makeRoot();
    const cli = fakeCli({ exitAfterCode: false });
    const pool = makePool(root, async () => quota(GEMINI_READY, 1000), () => 1000);
    pool.configure({ rootDir: root, cliPath: cli.cliPath });
    await pool.login(2);
    expect(pool.snapshot().accounts[1]?.login).toBeDefined();
    await pool.dispose();
    expect(pool.snapshot().accounts[1]?.login).toBeUndefined();
    await pool.dispose();
  });

  it('cancelLogin 清掉进程与内存视图（不留下 login 状态）', async () => {
    const root = makeRoot();
    const cli = fakeCli({ exitAfterCode: false });
    const pool = makePool(root, async () => quota(GEMINI_READY, 1000), () => 1000);
    pool.configure({ rootDir: root, cliPath: cli.cliPath });
    const started = await pool.login(3);
    expect(started.accounts[2]?.login?.authorizationUrl).toContain('accounts.google.com');
    await pool.cancelLogin(3);
    expect(pool.snapshot().accounts[2]?.login).toBeUndefined();
    await expect(pool.queryAccount(3, true)).resolves.toMatchObject({ slot: 3, status: 'ready' });
  });
});

describe('accountPool · 邮箱回退与日志缓存', () => {
  it('槽 2 的 token 缺 id_token_email 时回退读该槽自己 HOME 的 agy 登录日志', () => {
    const root = makeRoot();
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    seedCredentials(root, 2);
    seedAuthLog(root, 2, 'boot\nOAuth: authenticated successfully as slot2@example.com\nready\n');
    expect(pool.snapshot().accounts[1]?.email).toBe('slot2@example.com');
  });

  it('token 自带 id_token_email 时优先于日志', () => {
    const root = makeRoot();
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    seedCredentials(root, 3);
    const dir = join(root, 'accounts', 'slot-3', 'home', '.gemini', 'antigravity-cli');
    writeFileSync(join(dir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'token3@example.com' }));
    seedAuthLog(root, 3, 'OAuth: authenticated successfully as log3@example.com\n');
    expect(pool.snapshot().accounts[2]?.email).toBe('token3@example.com');
  });

  it('只读日志尾部：首部标记不出现，尾部标记可见', () => {
    const root = makeRoot();
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    seedCredentials(root, 3);
    const file = seedAuthLog(root, 3, `OAuth: authenticated successfully as head@example.com\n${'x'.repeat(400_000)}`);
    expect(pool.snapshot().accounts[2]?.email).toBeUndefined();
    writeFileSync(file, `${readFileSync(file, 'utf8')}\nOAuth: authenticated successfully as tail@example.com\n`);
    expect(pool.snapshot().accounts[2]?.email).toBe('tail@example.com');
  });

  it('日志读取按 mtime + 大小缓存：内容变了但 mtime/大小未变时不重读', () => {
    const root = makeRoot();
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    seedCredentials(root, 4);
    const file = seedAuthLog(root, 4, 'authenticated successfully as aaaa@example.com\n');
    const stamp = new Date(1_700_000_000_000);
    utimesSync(file, stamp, stamp);
    expect(pool.snapshot().accounts[3]?.email).toBe('aaaa@example.com');

    writeFileSync(file, 'authenticated successfully as bbbb@example.com\n');
    utimesSync(file, stamp, stamp);
    expect(pool.snapshot().accounts[3]?.email).toBe('aaaa@example.com');

    const later = new Date(stamp.getTime() + 1000);
    utimesSync(file, later, later);
    expect(pool.snapshot().accounts[3]?.email).toBe('bbbb@example.com');
  });
});


describe('accountPool · 真实 CLI 共享凭据安全闸', () => {
  it('未声明隔离能力时不探测备用槽、不允许登录选槽，也不自动切号', async () => {
    const root = makeRoot();
    // 即使备用槽 2 留有旧的 restrictedAt，非隔离模式下也不得误报为 { kind: 'restricted' }。
    seedState(root, { version: 1, activeSlot: 2, accounts: { 2: { restrictedAt: 100 } } });
    const queried: number[] = [];
    const pool = new AntigravityAccountPool({
      rootDir: root,
      queryUsage: async (account) => { queried.push(account.slot); return quota(GEMINI_EMPTY); },
      now: () => 1000,
      isolatedCredentialsSupported: false,
    });
    pools.push(pool);
    expect(pool.activeSlot).toBe(1);
    expect(pool.snapshot().multiAccountSupported).toBe(false);
    expect(pool.snapshot().accounts.slice(1).every((account) => account.status === 'unverified')).toBe(true);
    expect((await pool.queryAccount(2)).status).toBe('unverified');
    expect(queried).toEqual([]);
    await expect(pool.login(2)).rejects.toThrow(/共享凭据/);
    expect(() => pool.setActiveSlot(2)).toThrow(/共享凭据/);
    await expect(pool.findFailover(1, 'gemini-3.8-flash-low')).resolves.toEqual({ kind: 'exhausted' });
    expect(queried).toEqual([1]);
    expect(pool.activeSlot).toBe(1);
  });

  it('开启隔离凭据支持时快照标记 multiAccountSupported 为 true', () => {
    const root = makeRoot();
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    expect(pool.snapshot().multiAccountSupported).toBe(true);
  });
});


describe('accountPool · 强制刷新与选择提交', () => {
  it('显式刷新跳过无凭据且未初始化的槽：不 mkdir、不查询、不等 45s 截止', async () => {
    const root = makeRoot();
    const queried: number[] = [];
    const pool = makePool(root, async (account) => {
      queried.push(account.slot);
      if (account.slot !== 1) return new Promise<AntigravityAccountQuotaView>(() => undefined);
      return quota(GEMINI_READY);
    }, () => 1000);
    const startedAt = Date.now();
    await pool.queryAll(true);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(queried).toEqual([1]);
    for (const slot of [2, 3, 4]) expect(existsSync(join(root, 'accounts', `slot-${slot}`))).toBe(false);
  });

  it('已初始化但尚无 token 的槽仍会被显式刷新查询', async () => {
    const root = makeRoot();
    mkdirSync(join(root, 'accounts', 'slot-2', 'home'), { recursive: true });
    const queried: number[] = [];
    const pool = makePool(root, async (account) => {
      queried.push(account.slot);
      return quota(GEMINI_READY);
    }, () => 1000);
    await pool.queryAll(true);
    expect(queried).toEqual([1, 2]);
  });

  it('force 不复用旧在途结果，最新结果覆盖旧结果', async () => {
    const root = makeRoot();
    let resolveFirst: ((value: AntigravityAccountQuotaView) => void) | undefined;
    let calls = 0;
    const pool = makePool(root, async () => {
      calls += 1;
      if (calls === 1) return new Promise<AntigravityAccountQuotaView>((resolve) => { resolveFirst = resolve; });
      return quota(GEMINI_READY, 2000);
    }, () => 1000);
    const first = pool.queryAccount(1);
    const fresh = pool.queryAccount(1, true);
    await expect(fresh).resolves.toMatchObject({ status: 'ready', quota: { queriedAt: 2000 } });
    resolveFirst?.(quota(GEMINI_EMPTY, 1000));
    await expect(first).resolves.toMatchObject({ status: 'error', error: '额度查询已被更新请求取代' });
    expect(pool.snapshot().accounts[0]?.status).toBe('ready');
    expect(calls).toBe(2);
  });
});
