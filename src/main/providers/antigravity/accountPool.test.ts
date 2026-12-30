import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { setMainLang } from '../../i18n';

import {
  antigravityAccountPoolToOmpQuota,
  antigravityUsageAccountErrors,
  type AntigravityAccountQuotaView,
  type AntigravityQuotaChannel,
  type AntigravityQuotaWindowId,
} from '@shared/antigravity';

import {
  ANTIGRAVITY_QUOTA_CACHE_TTL_MS,
  ANTIGRAVITY_QUOTA_STALE_MAX_MS,
  AntigravityAccountPool,
  createAntigravityRecoveryPoolPort,
  disposeAntigravityAccountPool,
  resolveAntigravitySessionAccount,
  type AntigravityAccountPoolOptions,
} from './accountPool';
import {
  antigravityCatalogKeyForSlot,
  forgetAntigravityCatalog,
  getAntigravityCatalog,
  getAntigravityCatalogTier,
  rememberAntigravityCatalog,
  rememberAntigravityCatalogTier,
} from '../../engine/antigravity/antigravityCatalog';
import { resolveSessionAccountSlot } from './accountPoolSnapshot';
import { AntigravityUsageError } from './antigravityQuota';
import {
  invalidateAntigravityCliPresence,
  onAntigravityCliPresenceInvalidated,
} from '../../engine/antigravity/resolveAntigravity';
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
    expect(restored.snapshot().accounts[1]?.error).toBeUndefined();
    expect(restored.snapshot().accounts[1]?.quota).toBeUndefined();
    // 重启后即使用户触发强制刷新，已退出的槽位也不再 spawn /usage 探测，也不会冒出认证超时错误
    queried.length = 0;
    await restored.queryAll(true);
    expect(queried).not.toContain(2);
    expect(restored.snapshot().accounts[1]).toMatchObject({ configured: false, status: 'auth-required' });
    expect(restored.snapshot().accounts[1]?.error).toBeUndefined();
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
  it('5 分钟内复用缓存，超过后重新查询；失败结果不进入缓存', async () => {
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
    clock.now += 5 * 60_000 - 1;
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
    seedCredentials(root, 2);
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
    seedCredentials(root, 2);
    const thirdParty = (weekly: number, fiveHour: number): WindowInput[] => [
      ...GEMINI_READY,
      ['thirdParty', 'weekly', weekly],
      ['thirdParty', '5h', fiveHour],
    ];
    const pool = makePool(root, async (account) => account.slot === 1 ? quota(thirdParty(0, 0.33)) : quota(thirdParty(0.53, 1)), () => 1000);
    await expect(pool.findFailover(1, 'claude-opus-5-5')).resolves.toEqual({ kind: 'switch', slot: 2 });
  });

  it('候选槽额度未知时顺序后移，不误判为可用', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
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
    seedCredentials(root, 2);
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

  it('Argon 并入 Gemini 主池：主池耗尽时 gemini-4-argon-high 切到可用 Pro 槽并写 gemini 冷却', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        if (account.slot === 1) {
          return quota([
            ['gemini', '5h', 0, 9000],
            ['gemini', 'weekly', 1, 2000],
            ['thirdParty', '5h', 1, 9000],
            ['thirdParty', 'weekly', 1, 9500],
          ]);
        }
        return quota([
          ['gemini', '5h', 1, 9500],
          ['gemini', 'weekly', 1, 9500],
          ['thirdParty', '5h', 1, 9500],
          ['thirdParty', 'weekly', 1, 9500],
        ]);
      },
      () => 1000,
    );
    await expect(pool.findFailover(1, 'gemini-4-argon-high')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried).toEqual([1, 2]);
    // 冷却只取耗尽的 5h reset（9000），不是未耗尽 weekly 的 2000。
    expect(readState(root).accounts?.['1']?.cooldowns).toEqual({ gemini: 9000 });
    expect(readState(root).accounts?.['1']?.cooldownUntil).toBe(9000);
  });

  it('Gemini 主池仍有余额时 gemini-4-argon-high 不触发切换', async () => {
    const root = makeRoot();
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        return quota([
          ['gemini', '5h', 1, 9000],
          ['gemini', 'weekly', 1, 9000],
          ['thirdParty', '5h', 0, 1000],
          ['thirdParty', 'weekly', 0, 2000],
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
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    seedState(root, { version: 1, activeSlot: 1, accounts: { 2: { cooldownUntil: 5000 }, 3: { cooldownUntil: 500 } } });
    const clock = { now: 1000 };
    const queried: number[] = [];
    const proReady: WindowInput[] = [
      ...GEMINI_READY,
      ['thirdParty', '5h', 1, 9000],
      ['thirdParty', 'weekly', 1, 9000],
    ];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        return account.slot === 1 ? quota(GEMINI_EMPTY) : quota(proReady, clock.now);
      },
      () => clock.now,
    );
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'switch', slot: 3 });
    expect(queried).toEqual([1, 3]);
    expect(pool.activeSlot).toBe(1);

    clock.now = 6000;
    queried.length = 0;
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'switch', slot: 3 });
    expect(queried).toEqual([1]);

    clock.now = 1000 + 31 * 60_000;
    queried.length = 0;
    await expect(pool.findFailover(1, 'gemini-3.1-pro-high')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried).toEqual([1, 2]);
  });

  it('仅 5h 耗尽时冷却取 5h 重置而非 weekly，且 /usage 恢复可用后立即清掉陈旧冷却', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    const clock = { now: 1_000 };
    let slot2FiveHour = 0;
    let slot3FiveHour = 1;
    const thirdParty = (fiveHour: number, weekly: number): WindowInput[] => [
      ...GEMINI_READY,
      ['thirdParty', '5h', fiveHour, 5_000],
      ['thirdParty', 'weekly', weekly, 900_000],
    ];
    const pool = makePool(
      root,
      async (account) => {
        if (account.slot === 1) return quota(thirdParty(0, 0), clock.now);
        if (account.slot === 2) return quota(thirdParty(slot2FiveHour, 0.48), clock.now);
        return quota(thirdParty(slot3FiveHour, 0.5), clock.now);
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
    slot3FiveHour = 0;
    await expect(pool.findFailover(3, 'claude-opus-5-5')).resolves.toEqual({ kind: 'switch', slot: 2 });
  });

  it('冷启动加载 quota-cache.json 时自动修复旧版遗留的虚高周冷却，并把 legacy argon 冷却并入 gemini', async () => {
    const root = makeRoot();
    // 复现线上故障：accounts.json 留有旧版 argon 冷却与误写的 weekly 重置冷却，但 quota-cache.json 已证明可用或仅 5h 耗尽。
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
            ['gemini', '5h', 1, 600_000],
            ['gemini', 'weekly', 0, 600_000],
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

    // 槽 1 的 thirdParty 冷却应被清除（只保留由 legacy argon 并入且仍耗尽的 gemini 冷却），槽 2 的虚高冷却应缩回 4_000（已过期）。
    expect(readState(root).accounts?.['1']).toEqual({ cooldownUntil: 600_000, cooldowns: { gemini: 600_000 } });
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
    const token = join(root, 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    // 真实时钟：凭据 mtime 与标记时间必须同源；Windows 上 Date.now() 与 NTFS mtime 存在 ~15ms 抖动，
    // 取两者较大值确保「标记晚于初始文件」。
    const clock = { now: Math.max(Date.now(), Math.ceil(statSync(token).mtimeMs)) };
    const pool = makePool(root, async () => {
      calls += 1;
      throw new AntigravityUsageError('auth-required', 'authentication required');
    }, () => clock.now);

    await pool.queryAccount(2);
    expect(calls).toBe(1);
    expect((await pool.queryAccount(2)).status).toBe('auth-required');
    expect(calls).toBe(1);
    // 模拟用户在终端里重新登录：token 文件 mtime 比标记新。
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
    clock.now += 5 * 60_000 + 1_000;
    await expect(pool.queryAccount(1)).resolves.toMatchObject({ status: 'ready' });
  });

  it('Scheme B 智能整轮刷新：干净槽保留 30m 长缓存、脏槽跨 60s 定向重刷、force 不受限', async () => {
    const root = makeRoot();
    const clock = { now: 1000 };
    const queried: number[] = [];
    const pool = makePool(root, async (account) => {
      queried.push(account.slot);
      return quota(GEMINI_READY, clock.now);
    }, () => clock.now);

    await pool.queryAll(false, true);
    expect(queried).toEqual([1]);
    // 干净槽位在 30 分钟长缓存内，端上轮询或重开直接复用内存快照，不反复拉起 `/usage`。
    await pool.queryAll(false, true);
    clock.now += 5 * 60_000;
    await pool.queryAll(false, true);
    expect(queried).toEqual([1]);
    expect(pool.snapshot().refreshing).not.toBe(true);
    // 跨过 30 分钟后才允许对干净槽自动再刷。
    clock.now += 25 * 60_000;
    await pool.queryAll(false, true);
    expect(queried).toEqual([1, 1]);
    // 真实跑过一轮对话标脏后，60s 防突发期内保持缓存，跨过 60s 定向唤醒重查。
    pool.markSlotDirty(1);
    clock.now += 59_000;
    await pool.queryAll(false, true);
    expect(queried).toEqual([1, 1]);
    clock.now += 1_000;
    await pool.queryAll(false, true);
    expect(queried).toEqual([1, 1, 1]);
    // force 不受地板限制。
    await pool.queryAll(true);
    expect(queried).toEqual([1, 1, 1, 1]);
  });

  it('冷启动或单槽刚查过且均在 5 分钟缓存内时，queryAll(false) 0ms 直接返回 refreshing=false 且不拉起子进程', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    const clock = { now: 10_000 };
    writeFileSync(
      join(root, 'quota-cache.json'),
      JSON.stringify({
        version: 1,
        accounts: {
          1: quota(GEMINI_READY, clock.now - 2 * 60_000),
          2: quota(GEMINI_READY, clock.now - 3 * 60_000),
        },
      }),
    );
    let calls = 0;
    const pool = makePool(
      root,
      async () => {
        calls += 1;
        return quota(GEMINI_READY, clock.now);
      },
      () => clock.now,
    );

    const snap = await pool.queryAll(false);
    expect(snap.refreshing).toBe(false);
    expect(calls).toBe(0);
    expect(snap.accounts.find((a) => a.slot === 1)?.quota?.queriedAt).toBe(clock.now - 2 * 60_000);
    expect(snap.accounts.find((a) => a.slot === 2)?.quota?.queriedAt).toBe(clock.now - 3 * 60_000);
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
    seedCredentials(root, 2);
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

  it('restrictedAt 永久粘性熔断：跨 48 小时与重启不自动解封、刷新不探测、禁选号，仅手动重新登录可解除', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    let now = 1_000;
    const queried: number[] = [];
    const pool1 = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        return quota(GEMINI_READY, now);
      },
      () => now,
    );
    pool1.markRestricted(2);
    expect(readState(root).accounts?.['2']?.restrictedAt).toBe(1_000);

    // 推进 48 小时（远超原 10 分钟窗口）并从磁盘重新加载账号池
    now += 48 * 3_600_000;
    const cli = fakeCli({ exitAfterCode: true });
    const pool2 = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        return quota(GEMINI_READY, now);
      },
      () => now,
    );
    pool2.configure({ rootDir: root, cliPath: cli.cliPath });

    expect(pool2.isSlotUsable(2)).toBe(false);
    expect(pool2.snapshot().accounts[1]).toMatchObject({ slot: 2, status: 'restricted' });
    expect(() => pool2.setActiveSlot(2)).toThrow(/受限/);

    // 无论后台自动探测还是显式强制刷新（force=true），均严禁对受限槽发起 /usage 探测
    await expect(pool2.queryAccount(2, false)).resolves.toMatchObject({ slot: 2, status: 'restricted' });
    await expect(pool2.queryAccount(2, true)).resolves.toMatchObject({ slot: 2, status: 'restricted' });
    await pool2.queryAll(true);
    expect(queried).toEqual([1]);

    // 用户确认申诉恢复并手动完成重新登录 → 清除 restrictedAt 并恢复可用与选号
    await pool2.login(2);
    await pool2.submitLogin(2, 'http://localhost:1456/oauth-callback?code=RECOVERED_CODE_2');
    await waitFor(() => pool2.snapshot().accounts[1]?.status === 'ready');
    expect(readState(root).accounts?.['2']?.restrictedAt).toBeUndefined();
    expect(queried).toEqual([1, 2]);
    expect(pool2.isSlotUsable(2)).toBe(true);
    expect(pool2.setActiveSlot(2).activeSlot).toBe(2);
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

  it('auth-required 槽位发起登录在完成前保持 auth-required（不得提前变成 unknown），取消登录亦不变成 unknown', async () => {
    const root = makeRoot();
    seedCredentials(root, 3);
    writeFileSync(
      join(root, 'accounts', 'slot-3', 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      JSON.stringify({ access_token: 'FAKE_ACCESS_TOKEN_NOT_REAL', id_token_email: 'slot3@example.com' }),
    );
    const cli = fakeCli({ exitAfterCode: true });
    const pool = makePool(root, async () => quota(GEMINI_READY, 2000), () => 1000);
    pool.configure({ rootDir: root, cliPath: cli.cliPath });
    pool.noteAuthRequired(3);
    expect(pool.snapshot().accounts[2]).toMatchObject({ slot: 3, status: 'auth-required', email: 'slot3@example.com' });

    const started = await pool.login(3);
    expect(started.accounts[2]).toMatchObject({
      slot: 3,
      configured: true,
      email: 'slot3@example.com',
      status: 'auth-required',
      login: { status: 'waiting-for-code' },
    });

    const cancelled = await pool.cancelLogin(3);
    expect(cancelled.accounts[2]).toMatchObject({
      slot: 3,
      configured: true,
      email: 'slot3@example.com',
      status: 'auth-required',
    });
    expect(cancelled.accounts[2]?.login).toBeUndefined();

    await pool.login(3);
    await pool.submitLogin(3, 'http://localhost:1456/oauth-callback?code=FAKE_REAUTH_3');
    await waitFor(() => pool.snapshot().accounts[2]?.status === 'ready');
    expect(readState(root).accounts?.['3']?.authRequiredAt).toBeUndefined();
  });

  it('冷启动即使带新鲜 quota-cache，已标记 authRequiredAt 的槽仍直接投影为 auth-required', () => {
    const root = makeRoot();
    seedCredentials(root, 3);
    const now = Date.now() + 5_000;
    seedState(root, { version: 1, activeSlot: 1, accounts: { 3: { authRequiredAt: now - 100 } } });
    writeFileSync(
      join(root, 'quota-cache.json'),
      JSON.stringify({ version: 1, accounts: { 3: quota(GEMINI_READY, now - 50) } }),
    );
    const pool = makePool(root, async () => quota(GEMINI_READY, now), () => now);
    expect(pool.snapshot().accounts[2]).toMatchObject({ slot: 3, status: 'auth-required' });
  });

  it('真实 /usage 探测遇到 token 刷新 TLS 握手超时回退 OAuth 时，判为临时网络 error 而非粘性 auth-required', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    const cliScript = join(root, 'fake-agy-usage.cjs');
    const modeFile = join(root, 'mode.txt');
    writeFileSync(modeFile, 'tls-timeout');
    writeFileSync(
      cliScript,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
if (mode === 'tls-timeout') {
  const logDir = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'cli-probe.log'),
    [
      'W1118 12:43:45.918798 1 keyring.go:111] keyringAuth: timed out after 10s, skipping keyring auth',
      'W1118 12:43:45.919964 192 browser.go:256] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": net/http: TLS handshake timeout',
      'I1118 12:43:45.918852 1 printmode.go:432] Print mode: triggering interactive OAuth',
    ].join('\\n'),
  );
  process.stderr.write('Authentication required.\\nWaiting for authentication...\\n');
  setInterval(() => {}, 1000);
} else {
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      status: 'SUCCESS',
      response: '',
      command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: 1 }, { window: 'weekly', remaining_fraction: 1 }] }] } },
    },
  }) + '\\n');
}
`,
    );
    chmodSync(cliScript, 0o755);

    const pool = new AntigravityAccountPool({
      rootDir: root,
      cliPath: cliScript,
      isolatedCredentialsSupported: true,
    });
    pools.push(pool);

    const failed = await pool.queryAccount(2, true);
    expect(failed.status).toBe('error');
    expect(failed.error).toContain('刷新登录态网络超时');
    expect(failed.error).toContain('TLS handshake timeout');
    expect(existsSync(join(root, 'accounts.json'))).toBe(false);
    expect(pool.isSlotUsable(2)).toBe(true);

    writeFileSync(modeFile, 'ok');
    const recovered = await pool.queryAccount(2, true);
    expect(recovered.status).toBe('ready');
    expect(recovered.quota?.windows).toHaveLength(2);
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

describe('accountPool · 并发换号探测复用与串行化', () => {
  it('同源槽同通道并发 findFailover 复用同一轮 /usage 探测，不互相误杀为 unconfirmed', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    seedCredentials(root, 4);
    let releaseFirstProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseFirstProbe = resolve; });
    const queriedSlots: number[] = [];

    const pool = makePool(root, async (account) => {
      queriedSlots.push(account.slot);
      if (account.slot === 3) {
        await probeGate;
        return quota(GEMINI_EMPTY, 2000);
      }
      if (account.slot === 4) return quota(GEMINI_READY, 2000);
      return quota(GEMINI_EMPTY, 2000);
    }, () => 1000);

    const p1 = pool.findFailover(3, 'gemini-3.8-flash-low');
    const p2 = pool.findFailover(3, 'gemini-3.8-flash-low');
    const p3 = pool.findFailover(3, 'gemini-3.8-flash-low');
    await Promise.resolve();
    releaseFirstProbe();

    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([
      { kind: 'switch', slot: 4 },
      { kind: 'switch', slot: 4 },
      { kind: 'switch', slot: 4 },
    ]);
    expect(queriedSlots).toEqual([3, 1, 2, 4]);
  });

  it('不同通道并发 findFailover 排队串行探测，各自切到可用候选槽', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    let releaseGemini!: () => void;
    const geminiGate = new Promise<void>((resolve) => { releaseGemini = resolve; });

    const pool = makePool(root, async (account) => {
      if (account.slot === 1) {
        await geminiGate;
        return quota([...GEMINI_EMPTY, ['thirdParty', '5h', 0, 5000], ['thirdParty', 'weekly', 0, 6000]], 2000);
      }
      if (account.slot === 2) {
        return quota([...GEMINI_READY, ['thirdParty', '5h', 0, 5000], ['thirdParty', 'weekly', 0, 6000]], 2000);
      }
      return quota([...GEMINI_EMPTY, ['thirdParty', '5h', 1, 7000], ['thirdParty', 'weekly', 1, 8000]], 2000);
    }, () => 1000);

    const geminiFailover = pool.findFailover(1, 'gemini-4-hydrogen');
    const claudeFailover = pool.findFailover(1, 'claude-opus-5-5');
    await Promise.resolve();
    releaseGemini();

    await expect(geminiFailover).resolves.toEqual({ kind: 'switch', slot: 2 });
    await expect(claudeFailover).resolves.toEqual({ kind: 'switch', slot: 3 });
  });

  it('共享探测因 cancelUsage 中断返回 unconfirmed 时，仍在等待的合流方会重探一次并切号', async () => {
    const root = makeRoot();
    seedCredentials(root, 3);
    seedCredentials(root, 4);
    let attempts = 0;
    let releaseFirstAttempt!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseFirstAttempt = resolve; });

    const pool = makePool(root, async (account) => {
      if (account.slot === 3) {
        attempts += 1;
        if (attempts === 1) {
          markFirstStarted();
          await gate;
          throw new AntigravityUsageError('protocol', '额度查询已取消');
        }
        return quota(GEMINI_EMPTY, 2000);
      }
      if (account.slot === 4) return quota(GEMINI_READY, 2000);
      return quota(GEMINI_EMPTY, 2000);
    }, () => 1000);

    const canceledCaller = pool.findFailover(3, 'gemini-3.8-flash-low');
    const survivingCaller = pool.findFailover(3, 'gemini-3.8-flash-low');
    await firstStarted;
    await pool.cancelUsage(3);
    releaseFirstAttempt();

    await expect(canceledCaller).resolves.toEqual({ kind: 'unconfirmed' });
    await expect(survivingCaller).resolves.toEqual({ kind: 'switch', slot: 4 });
    expect(attempts).toBe(2);
  });
});

describe('accountPool · 舰队动态增删槽位与磁盘发现', () => {
  it('多账号平台可动态新增与移除槽位（>= 5）并在重启后保留，默认 1–4 保持旧格式', async () => {
    const root = makeRoot();
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    expect(pool.getSlots()).toEqual([1, 2, 3, 4]);

    const added5 = pool.addSlot();
    expect(added5.accounts.map((a) => a.slot)).toEqual([1, 2, 3, 4, 5]);
    const added6 = pool.addSlot();
    expect(added6.accounts.map((a) => a.slot)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(readState(root)).toMatchObject({ slots: [1, 2, 3, 4, 5, 6] });

    seedCredentials(root, 5);
    pool.setActiveSlot(5);
    expect(pool.activeSlot).toBe(5);
    expect(existsSync(join(root, 'accounts', 'slot-5'))).toBe(true);

    // 移除当前激活槽 5：清理目录并将 activeSlot 回退到 1
    const afterRemove5 = await pool.removeSlot(5);
    expect(afterRemove5.activeSlot).toBe(1);
    expect(afterRemove5.accounts.map((a) => a.slot)).toEqual([1, 2, 3, 4, 6]);
    expect(existsSync(join(root, 'accounts', 'slot-5'))).toBe(false);

    // 新建实例从 accounts.json 恢复自定义槽位列表
    const reloaded = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    expect(reloaded.getSlots()).toEqual([1, 2, 3, 4, 6]);

    // 移除槽 6 后若回到 [1, 2, 3, 4]，持久化省略 slots 字段与旧版完全兼容
    await reloaded.removeSlot(6);
    expect(reloaded.getSlots()).toEqual([1, 2, 3, 4]);
    expect('slots' in JSON.parse(readFileSync(join(root, 'accounts.json'), 'utf8'))).toBe(false);

    await expect(reloaded.removeSlot(1)).rejects.toThrow(/槽 1/);
  });

  it('磁盘已存在 accounts/slot-7 目录时冷启动自动发现并纳入舰队', () => {
    const root = makeRoot();
    seedCredentials(root, 7);
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    expect(pool.getSlots()).toEqual([1, 2, 3, 4, 7]);
    expect(pool.snapshot().accounts.find((a) => a.slot === 7)).toMatchObject({ slot: 7, configured: true, isolated: true });
  });

  it('非隔离平台禁止新增或移除槽位', async () => {
    const root = makeRoot();
    const pool = new AntigravityAccountPool({
      rootDir: root,
      cliPath: join(root, 'fake-agy.cjs'),
      now: () => 1000,
      queryUsage: async () => quota(GEMINI_READY),
      isolatedCredentialsSupported: false,
    });
    pools.push(pool);
    expect(() => pool.addSlot()).toThrow(/共享凭据/);
    await expect(pool.removeSlot(2)).rejects.toThrow(/共享凭据/);
  });
});

describe('accountPool · 通道过滤、分层优先级与极速切号', () => {
  it('跳过未配置空槽与粘性 auth-required 槽，不触发额外 /usage 探测也不创建空目录', async () => {
    const root = makeRoot();
    seedCredentials(root, 3);
    seedCredentials(root, 4);
    // 槽 2 未配置凭据；槽 3 有 authRequiredAt（晚于凭据 mtime）；槽 4 正常可用
    const now = Date.now() + 5_000;
    seedState(root, { version: 1, activeSlot: 1, accounts: { 3: { authRequiredAt: now - 100 } } });
    const queried: number[] = [];
    const pool = makePool(root, async (account) => {
      queried.push(account.slot);
      return account.slot === 1 ? quota(GEMINI_EMPTY, now) : quota(GEMINI_READY, now);
    }, () => now);

    await expect(pool.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'switch', slot: 4 });
    expect(queried).toEqual([1, 4]);
    expect(existsSync(join(root, 'accounts', 'slot-2'))).toBe(false);
  });

  it('Claude / Argon 切换自动 0ms 跳过纯 Gemini 账号（即使来自冷启动 quota-cache.json）', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    seedCredentials(root, 5);
    writeFileSync(
      join(root, 'quota-cache.json'),
      JSON.stringify({
        version: 1,
        accounts: {
          // 槽 2、槽 3 为普通账号：仅有 gemini 桶，无 thirdParty / argon
          2: quota(GEMINI_READY, 500),
          3: quota(GEMINI_READY, 500),
        },
      }),
    );
    const queried: number[] = [];
    const pool = makePool(root, async (account) => {
      queried.push(account.slot);
      if (account.slot === 1) {
        return quota([
          ...GEMINI_READY,
          ['thirdParty', '5h', 0, 5000],
          ['thirdParty', 'weekly', 0, 6000],
        ], 1000);
      }
      return quota([
        ...GEMINI_READY,
        ['thirdParty', '5h', 1, 9000],
        ['thirdParty', 'weekly', 0.8, 9000],
      ], 1000);
    }, () => 1000);

    await expect(pool.findFailover(1, 'claude-opus-4-6')).resolves.toEqual({ kind: 'switch', slot: 5 });
    expect(queried).toEqual([1, 5]);
  });

  it('Free 严格垫底：Pro 与纯 Gemini 免费号均可用时先用 Pro，Pro 耗尽后才兜底免费号', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 5);
    const clock = { now: 1000 };
    let proExhausted = false;
    const pool = makePool(root, async (account) => {
      if (account.slot === 1) return quota(GEMINI_EMPTY, clock.now);
      if (account.slot === 2) {
        return quota([
          ...(proExhausted ? GEMINI_EMPTY : GEMINI_READY),
          ['thirdParty', '5h', 1, 9000],
          ['thirdParty', 'weekly', 1, 9000],
        ], clock.now);
      }
      if (account.slot === 5) {
        return quota(GEMINI_READY, clock.now);
      }
      return quota(GEMINI_EMPTY, clock.now);
    }, () => clock.now);
    pool.addSlot();
    await pool.queryAccount(2, true);
    await pool.queryAccount(5, true);

    // 1) 槽 2（Pro）与槽 5（Free 纯 Gemini）均可用时，Free 严格垫底 → 优先切 Pro 槽 2
    await expect(pool.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'switch', slot: 2 });

    // 2) 稍后 Pro 槽 2 也耗尽，才兜底切到 Free 槽 5
    proExhausted = true;
    clock.now = 50_000;
    await pool.queryAccount(2, true);
    await expect(pool.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'switch', slot: 5 });
  });

  it('近期内存就绪缓存（<30s 且余量 >=5%）与刚确认耗尽的源槽（<15s）免去重复 /usage 实现 0ms 秒切', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    const clock = { now: 10_000 };
    const queried: number[] = [];
    const pool = makePool(root, async (account) => {
      queried.push(account.slot);
      if (account.slot === 1) return quota([['thirdParty', '5h', 0, 60_000], ['thirdParty', 'weekly', 0, 90_000]], clock.now);
      if (account.slot === 2) return quota([['thirdParty', '5h', 0.8, 60_000], ['thirdParty', 'weekly', 0.5, 90_000]], clock.now);
      return quota([['thirdParty', '5h', 0.02, 60_000], ['thirdParty', 'weekly', 0.5, 90_000]], clock.now);
    }, () => clock.now);

    // 先做一次常规刷新使槽 2 进入 <30s ready 缓存，且槽 3 余额 <5%（需实查）
    await pool.queryAccount(2, true);
    queried.length = 0;

    // 第一次切换：只查源槽 1，候选槽 2 命中 <30s ready 缓存直接 0ms 秒切（不查槽 2）
    clock.now = 15_000;
    await expect(pool.findFailover(1, 'claude-sonnet-4-6')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried).toEqual([1]);

    // 2 秒后源槽 1 再次同通道触发（模拟并发/另一窗口未及换槽）：<15s 内源槽也在冷却中，免复查源槽
    clock.now = 17_000;
    queried.length = 0;
    await expect(pool.findFailover(1, 'claude-sonnet-4-6')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried).toEqual([]);

    // 若候选只剩 <5% 余量（槽 3），不得盲切缓存，必须实时 /usage 核验一次
    await pool.queryAccount(3, true);
    await pool.removeSlot(2);
    clock.now = 20_000;
    queried.length = 0;
    await expect(pool.findFailover(1, 'claude-sonnet-4-6')).resolves.toEqual({ kind: 'switch', slot: 3 });
    expect(queried).toEqual([3]);
  });

  it('refreshAll 对 8+ 账号舰队严格串行执行（单并发降噪）', async () => {
    const root = makeRoot();
    for (const s of [2, 3, 4, 5, 6, 7, 8]) seedCredentials(root, s);
    let active = 0;
    let maxActive = 0;
    const pool = makePool(root, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 10));
      active -= 1;
      return quota(GEMINI_READY, 1000);
    }, () => 1000);

    const snap = await pool.queryAll(true);
    expect(snap.accounts.map((a) => a.slot)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(snap.accounts.every((a) => a.status === 'ready')).toBe(true);
    expect(maxActive).toBe(1);
  });

  it('显式 Individual quota reached 重置时长可兜底 /usage 短时 available，并钉住冷却跨周期查询与重启直到真正恢复', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    const clock = { now: 10_000 };
    let slot1FiveHour = 0.25;
    let slot1FiveHourReset = clock.now + 4_044_000;
    const pool = makePool(
      root,
      async (account) => {
        if (account.slot === 1) {
          return quota([
            ['gemini', '5h', slot1FiveHour, slot1FiveHourReset],
            ['gemini', 'weekly', 0.48, clock.now + 7 * 86_400_000],
          ], clock.now);
        }
        return quota(GEMINI_READY, clock.now);
      },
      () => clock.now,
    );

    // 1) 无显式重置上下文时仍坚守严格 /usage 判定（available → unconfirmed）。
    await expect(pool.findFailover(1, 'gemini-3.8-flash-low')).resolves.toEqual({ kind: 'unconfirmed' });

    // 2) 带上上游显式 Individual quota reached 重置时长：/usage 验证未受限且未掉登录后即可坐实并切到 2。
    await expect(pool.findFailover(1, 'gemini-3.8-flash-low', { quotaResetMs: 4_044_000 })).resolves.toEqual({
      kind: 'switch',
      slot: 2,
    });
    expect(readState(root).accounts?.['1']?.cooldowns).toEqual({ gemini: 10_000 + 4_044_000 });

    // 3) 随后周期刷新与冷重启仍看到 /usage=0.25（如 3.8 Flash 有余量而 Hydrogen 耗尽），冷却不得被误清，防止切回 1 打乒乓。
    clock.now += 300_000;
    await pool.queryAccount(1, true);
    expect(readState(root).accounts?.['1']?.cooldowns).toEqual({ gemini: 10_000 + 4_044_000 });
    const restarted = makePool(
      root,
      async (account) => {
        if (account.slot === 1) {
          return quota([
            ['gemini', '5h', slot1FiveHour, slot1FiveHourReset],
            ['gemini', 'weekly', 0.48, clock.now + 7 * 86_400_000],
          ], clock.now);
        }
        return quota(GEMINI_EMPTY, clock.now);
      },
      () => clock.now,
    );
    expect(readState(root).accounts?.['1']?.cooldowns).toEqual({ gemini: 10_000 + 4_044_000 });

    // 4) 若此时槽 2 也耗尽而槽 3 不可用，槽 1 因钉住冷却会被跳过而不是切回 1。
    await expect(restarted.findFailover(2, 'gemini-3.8-flash-low', { quotaResetMs: 600_000 })).resolves.toEqual({ kind: 'exhausted' });

    // 5) 之后若 /usage 真正恢复满额（0.25 → 1.0），钉住冷却解除并清除。
    clock.now += 60_000;
    slot1FiveHour = 1;
    slot1FiveHourReset += 18_000_000;
    await restarted.queryAccount(1, true);
    expect(readState(root).accounts?.['1']).toBeUndefined();
  });

  it('即使带显式重置时长，遇受限 / 查询失败 / 缺桶 / 未知通道仍严格熔断或拒切，且候选槽浮点底噪视作耗尽', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    const pool = makePool(
      root,
      async (account) => {
        if (account.slot === 1) {
          return quota([['gemini', '5h', 0.3, 5000], ['gemini', 'weekly', 0.8, 90_000]], 1000);
        }
        if (account.slot === 2) {
          // 浮点底噪残余（0.0004）视作已耗尽，不得选中为可用候选槽。
          return quota([['gemini', '5h', 0.0004, 5000], ['gemini', 'weekly', 0.8, 90_000]], 1000);
        }
        return quota(GEMINI_READY, 1000);
      },
      () => 1000,
    );
    await expect(pool.findFailover(1, 'gemini-3.8-flash-low', { quotaResetMs: 4000 })).resolves.toEqual({ kind: 'switch', slot: 3 });

    const missingBucket = makePool(makeRoot(), async () => quota([['gemini', '5h', 0.3, 5000]]), () => 1000);
    await expect(missingBucket.findFailover(1, 'gemini-3.8-flash-low', { quotaResetMs: 4000 })).resolves.toEqual({ kind: 'unconfirmed' });

    const failed = makePool(makeRoot(), async () => { throw new AntigravityUsageError('unavailable', 'timeout'); }, () => 1000);
    await expect(failed.findFailover(1, 'gemini-3.8-flash-low', { quotaResetMs: 4000 })).resolves.toEqual({ kind: 'unconfirmed' });

    const restricted = makePool(makeRoot(), async () => { throw new AntigravityUsageError('restricted', '403 suspended'); }, () => 1000);
    await expect(restricted.findFailover(1, 'gemini-3.8-flash-low', { quotaResetMs: 4000 })).resolves.toEqual({ kind: 'restricted' });

    const unknownChannel = makePool(makeRoot(), async () => quota(GEMINI_READY), () => 1000);
    await expect(unknownChannel.findFailover(1, 'qwen3-coder', { quotaResetMs: 4000 })).resolves.toEqual({ kind: 'unconfirmed' });
  });

  it('Pro 会员掉落（model-unavailable）时跳过免费 Gemini 号并切到可用 Pro 槽，全部无 Pro 时返回 model-unavailable', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    const proQuota = [
      ...GEMINI_READY,
      ['thirdParty', '5h', 0.9, 10_000],
      ['thirdParty', 'weekly', 0.9, 100_000],
    ] as Parameters<typeof quota>[0];

    const pool = makePool(
      root,
      async (account) => {
        // 槽 1（当前）与槽 2 都只有 2 个 gemini 桶（免费号 / Pro 掉落），只有槽 3 有 Pro（thirdParty 桶）。
        if (account.slot === 3) return quota(proQuota, 1000);
        return quota(GEMINI_READY, 1000);
      },
      () => 1000,
    );

    // 即使槽 1 与槽 2 的 gemini 桶均显示 100% available，传入 model-unavailable 也绝不返回 unconfirmed，
    // 也不应切到免费槽 2，而是精准跳过槽 2、切到具备 Pro 能力的槽 3。
    await expect(pool.findFailover(1, 'gemini-4-hydrogen', { reason: 'model-unavailable' })).resolves.toEqual({
      kind: 'switch',
      slot: 3,
    });

    // 若后续没有任何 Pro/可用候选槽，返回 model-unavailable（而非 unconfirmed/exhausted）。
    const noProRoot = makeRoot();
    seedCredentials(noProRoot, 2);
    const noProPool = makePool(
      noProRoot,
      async () => quota(GEMINI_READY, 1000),
      () => 1000,
    );
    await expect(noProPool.findFailover(1, 'gemini-4-hydrogen', { reason: 'model-unavailable' })).resolves.toEqual({
      kind: 'model-unavailable',
    });
  });

  it('额度类失败但 /usage 复检坐实源槽掉 Pro：按模型不可用选号跳过免费号，无 Pro 候选时返回 model-unavailable', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    const proQuota = [
      ...GEMINI_READY,
      ['thirdParty', '5h', 0.9, 10_000],
      ['thirdParty', 'weekly', 0.9, 100_000],
    ] as Parameters<typeof quota>[0];
    let slot1Downgraded = false;
    const pool = makePool(
      root,
      async (account) => {
        if (account.slot === 1) return quota(slot1Downgraded ? GEMINI_READY : proQuota, 1000);
        if (account.slot === 3) return quota(proQuota, 1000);
        return quota(GEMINI_READY, 1000);
      },
      () => 1000,
    );
    await pool.queryAccount(1, true);
    slot1Downgraded = true;

    // 上游只报了额度错误（未显式标 model-unavailable），而 /usage 复检已坐实 Pro 掉级。
    // 跑高阶 Pro 模型（gemini-4-neon）时不得因免费 gemini 桶仍 available 返回 unconfirmed，也不得切到免费号槽 2；
    // 而全档位基础模型（gemini-4-hydrogen）不应被旧规则误判成 source-model-unavailable。
    await expect(pool.findFailover(1, 'gemini-4-neon')).resolves.toEqual({ kind: 'switch', slot: 3 });

    const noProRoot = makeRoot();
    seedCredentials(noProRoot, 2);
    let downgraded = false;
    const noProPool = makePool(
      noProRoot,
      async (account) => (account.slot === 1 && !downgraded ? quota(proQuota, 1000) : quota(GEMINI_READY, 1000)),
      () => 1000,
    );
    await noProPool.queryAccount(1, true);
    downgraded = true;
    await expect(noProPool.findFailover(1, 'gemini-4-neon')).resolves.toEqual({
      kind: 'model-unavailable',
    });
    // 掉 Pro 后跑 gemini-4-hydrogen：槽 1 自身不会因 proDowngraded 被误拉黑，槽 2 也仍可用于手动切号
    await noProPool.queryAccount(2, true);
    expect(noProPool.isSlotModelUnavailable(2, 'gemini-4-hydrogen')).toBe(false);
    expect(noProPool.isSlotModelUnavailable(2, 'gemini-4-neon')).toBe(true);
    await expect(noProPool.findFailover(1, 'gemini-4-hydrogen')).resolves.toEqual({
      kind: 'unconfirmed',
    });
    expect(noProPool.isSlotModelUnavailable(1, 'gemini-4-hydrogen')).toBe(false);
  });

  it('snapshot 透传 tier/catalogModels/usageModels，手动切号校验精准放行仅含 Hydrogen 的非 3P 账号并匹配 Orchestrator (Carbon)', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    seedState(root, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });
    const cli = join(root, 'fake-usage-models.cjs');
    const script = `#!/usr/bin/env node
const home = process.env.GEMINI_HOME || '';
const isSlot2 = home.includes('slot-2');
const groups = isSlot2
  ? [
      { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator (Carbon)', buckets: [{ window: '5h', remaining_fraction: 0.9 }, { window: 'weekly', remaining_fraction: 0.9 }] },
      { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5', buckets: [{ window: '5h', remaining_fraction: 1 }, { window: 'weekly', remaining_fraction: 1 }] },
    ]
  : [
      { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Hydrogen', buckets: [{ window: '5h', remaining_fraction: 1 }, { window: 'weekly', remaining_fraction: 0.5 }] },
    ];
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`;
    writeFileSync(cli, script);
    chmodSync(cli, 0o755);
    const clock = { now: 1_000_000 };
    rememberAntigravityCatalog(
      [
        { slug: 'gemini-4-neon', efforts: ['high'] },
        { slug: 'gemini-4-hydrogen', efforts: ['high', 'xhigh'] },
        { slug: 'gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)', efforts: [] },
      ],
      antigravityCatalogKeyForSlot(cli, 1),
      '1.5.20',
      { id: 'g1-pro-tier', name: 'Google AI Pro' },
    );
    const pool = new AntigravityAccountPool({
      rootDir: root,
      cliPath: cli,
      isolatedCredentialsSupported: true,
      now: () => clock.now,
    });
    pools.push(pool);
    await pool.queryAll(true);

    const snap = pool.snapshot();
    const acc1 = snap.accounts.find((a) => a.slot === 1)!;
    const acc2 = snap.accounts.find((a) => a.slot === 2)!;
    const acc3 = snap.accounts.find((a) => a.slot === 3)!;
    expect(acc1.tier).toEqual({ id: 'g1-pro-tier', name: 'Google AI Pro' });
    expect(acc1.catalogModels).toEqual(['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator']);
    expect(acc3.usageModels).toEqual({ gemini: ['Gemini 4 Hydrogen'] });

    // 仅含 Hydrogen 的非 3P 账号 3：允许切 Hydrogen，拦截 Neon / Orchestrator (Carbon) / Claude
    expect(pool.isSlotModelUnavailable(3, 'gemini-4-hydrogen')).toBe(false);
    expect(pool.isSlotModelUnavailable(3, 'gemini-4-hydrogen-xhigh')).toBe(false);
    expect(pool.isSlotModelUnavailable(3, 'gemini-4-neon')).toBe(true);
    expect(pool.isSlotModelUnavailable(3, 'gemini-pro-orchestrator')).toBe(true);
    expect(pool.isSlotModelUnavailable(3, 'claude-opus-5-5')).toBe(true);

    // 尚未探测 ACP 目录但 /usage 列出 Orchestrator (Carbon) 的账号 2：跨槽查到 displayName 后正常放行
    expect(acc2.catalogModels).toBeUndefined();
    expect(pool.isSlotModelUnavailable(2, 'gemini-pro-orchestrator')).toBe(false);
  });

  it('已移除或退出登录的槽位：resolveAntigravitySessionAccount 不重建 slot-N 目录，并通知失效监听与切回可用 Pro 槽', async () => {
    const root = makeRoot();
    const proQuota = [
      ...GEMINI_READY,
      ['thirdParty', '5h', 1, 10_000],
      ['thirdParty', 'weekly', 1, 100_000],
    ] as Parameters<typeof quota>[0];
    const pool = makePool(
      root,
      async (account) => (account.slot === 2 ? quota(proQuota, 1000) : quota(GEMINI_READY, 1000)),
      () => 1000,
    );
    pool.addSlot(); // slot 5
    seedCredentials(root, 2);
    seedCredentials(root, 5);
    await pool.queryAccount(1, true);
    await pool.queryAccount(2, true);

    const events: Array<{ slot: number; reason: string }> = [];
    const off = pool.onSlotInvalidated((slot, reason) => events.push({ slot, reason }));
    await pool.removeSlot(5);
    off();

    expect(events).toEqual([{ slot: 5, reason: 'removed' }]);
    expect(existsSync(join(root, 'accounts', 'slot-5'))).toBe(false);

    try {
      const resolved = resolveAntigravitySessionAccount({
        rootDir: root,
        cliPath: join(root, 'fake-agy.cjs'),
        slot: 5,
        modelId: 'gemini-4-hydrogen',
        isolatedCredentialsSupported: true,
      });
      // 无 slot-5 凭据目录且已移除：安全回落到可用槽，且绝不重新创建 accounts/slot-5 目录。
      expect(resolved.account.slot).not.toBe(5);
      expect(existsSync(join(root, 'accounts', 'slot-5'))).toBe(false);
    } finally {
      await disposeAntigravityAccountPool();
    }
  });

  it('瞬时残缺 /usage（缺少 gemini weekly）不误判 Pro 掉级，完整 Free 窗才标记并在重现 Pro 时恢复；isSlotModelUnavailable 按模型通道校验', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    const clock = { now: 1_000 };
    let nextWindows: WindowInput[] | undefined;
    const pool = makePool(
      root,
      async () => quota(nextWindows ?? [], clock.now),
      () => clock.now,
    );

    // 1. 初始仅持有 thirdParty（无 gemini）：Claude 可用、Argon 因缺 gemini 通道被通道级拦截
    nextWindows = [
      ['thirdParty', '5h', 1, 9000],
      ['thirdParty', 'weekly', 1, 9000],
    ];
    await pool.queryAccount(2, true);
    expect(pool.isSlotModelUnavailable(2, 'claude-opus-4-6')).toBe(false);
    expect(pool.isSlotModelUnavailable(2, 'gemini-4-argon')).toBe(true);

    // 2. 瞬时残缺回复仅含 gemini 5h（缺少 weekly）：不得锁死 proDowngraded
    clock.now += 61_000;
    nextWindows = [['gemini', '5h', 1, 7000]];
    await pool.queryAccount(2, true);
    clock.now += 61_000;
    nextWindows = [];
    await pool.queryAccount(2, true);
    expect(pool.isSlotModelUnavailable(2, 'claude-opus-4-6')).toBe(false);
    expect(pool.isSlotModelUnavailable(2, 'gemini-4-hydrogen')).toBe(false);

    // 3. 重新确认 Pro 后再返回完整 Free Gemini（5h + weekly）：应锁入 proDowngraded，
    //    仅拦 thirdParty 通道（零模型名硬编码），绝不封死 Free 可跑的 gemini-4-hydrogen
    clock.now += 61_000;
    nextWindows = [
      ...GEMINI_READY,
      ['thirdParty', '5h', 1, 9000],
      ['thirdParty', 'weekly', 1, 9000],
    ];
    await pool.queryAccount(2, true);
    pool.noteModelUnavailable(2, 'gemini-4-neon');
    clock.now += 61_000;
    nextWindows = GEMINI_READY;
    await pool.queryAccount(2, true);
    clock.now += 61_000;
    nextWindows = [];
    await pool.queryAccount(2, true);
    expect(pool.isSlotModelUnavailable(2, 'claude-opus-4-6')).toBe(true);
    expect(pool.isSlotModelUnavailable(2, 'gemini-4-hydrogen')).toBe(false);

    // 4. 随后恢复完整 Pro 通道：proDowngraded 与所有历史不可用模型（含 gemini-4-neon）应自动解除
    clock.now += 61_000;
    nextWindows = [
      ...GEMINI_READY,
      ['thirdParty', '5h', 1, 9000],
      ['thirdParty', 'weekly', 1, 9000],
    ];
    await pool.queryAccount(2, true);
    expect(pool.isSlotModelUnavailable(2, 'claude-opus-4-6')).toBe(false);
    expect(pool.isSlotModelUnavailable(2, 'gemini-4-hydrogen')).toBe(false);
    expect(pool.isSlotModelUnavailable(2, 'gemini-4-neon')).toBe(false);
  });

  it('无凭据旧槽目录首次报 authentication failed or timed out 时归类为已退出并收敛错误，重落凭据可自动恢复', async () => {
    const root = makeRoot();
    // 模拟历史已退出槽 5：accounts/slot-5 目录残留且无 antigravity-oauth-token，accounts.json 尚无 loggedOutAt 字段
    mkdirSync(join(root, 'accounts', 'slot-5', 'home', '.gemini', 'antigravity-cli'), { recursive: true });
    seedState(root, { version: 1, activeSlot: 1, slots: [1, 2, 3, 4, 5], accounts: {} });
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        if (account.slot === 5) throw new AntigravityUsageError('auth-required', 'authentication failed or timed out');
        return quota(GEMINI_READY, 2000);
      },
      () => 1000,
    );

    await pool.queryAll(true);
    const slot5 = pool.snapshot().accounts.find((a) => a.slot === 5);
    expect(slot5).toMatchObject({ slot: 5, configured: false, status: 'auth-required' });
    expect(slot5?.error).toBeUndefined();

    // 后续无论自动还是强制刷新，该已退出槽均不再重复探测；若外部重新写入 token 后冷启动可自动恢复探测
    queried.length = 0;
    await pool.queryAll(true);
    expect(queried).not.toContain(5);

    seedCredentials(root, 5);
    const relogged = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        return quota(GEMINI_READY, 3000);
      },
      () => 2000,
    );
    await relogged.queryAll(true);
    expect(queried).toContain(5);
    expect(relogged.snapshot().accounts.find((a) => a.slot === 5)).toMatchObject({ slot: 5, configured: true, status: 'ready' });
  });

  it('findFailover 与并发 queryAll(true) 复用同代 fresh /usage 探测，不自相取消并正常切换', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    seedState(root, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });
    const counts = new Map<number, number>();
    let releaseSlot3: (() => void) | undefined;
    const slot3Started = new Promise<void>((resolve) => {
      releaseSlot3 = resolve;
    });
    type QuotaResult = ReturnType<typeof quota>;
    let resolveSlot3Usage!: (value: QuotaResult) => void;
    const slot3UsageGate = new Promise<QuotaResult>((resolve) => {
      resolveSlot3Usage = resolve;
    });

    const pool = makePool(
      root,
      async (account) => {
        counts.set(account.slot, (counts.get(account.slot) ?? 0) + 1);
        if (account.slot === 1 || account.slot === 2) {
          return quota(
            [
              ['gemini', '5h', 0, 7000],
              ['gemini', 'weekly', 0.8, 9000],
              ['thirdParty', '5h', 1, 9000],
              ['thirdParty', 'weekly', 1, 9000],
            ],
            10_000,
          );
        }
        releaseSlot3?.();
        return await slot3UsageGate;
      },
      () => 10_000,
    );

    const failoverPromise = pool.findFailover(1, 'gemini-4-hydrogen');
    await slot3Started;
    const refreshPromise = pool.queryAll(true);
    // 并发触发一拍微任务，确认没有把槽 3 重查第二次
    await Promise.resolve();
    expect(counts.get(3)).toBe(1);

    resolveSlot3Usage(
      quota(
        [
          ...GEMINI_READY,
          ['thirdParty', '5h', 1, 9000],
          ['thirdParty', 'weekly', 1, 9000],
        ],
        10_500,
      ),
    );
    await expect(failoverPromise).resolves.toEqual({ kind: 'switch', slot: 3 });
    await refreshPromise;
    expect(counts.get(3)).toBe(1);
    expect(pool.snapshot().accounts.find((a) => a.slot === 3)?.status).toBe('ready');
  });

  it('备用槽 /usage 探测失败或返回残缺桶位时返回 candidates-unconfirmed，而不是误报 exhausted', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    seedState(root, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });

    const errorPool = makePool(
      root,
      async (account) => {
        if (account.slot === 1 || account.slot === 2) {
          return quota(
            [
              ['gemini', '5h', 0, 7000],
              ['gemini', 'weekly', 0.8, 9000],
              ['thirdParty', '5h', 1, 9000],
              ['thirdParty', 'weekly', 1, 9000],
            ],
            2000,
          );
        }
        throw new AntigravityUsageError('unavailable', '额度查询已被更新请求取代');
      },
      () => 1000,
    );
    await expect(errorPool.findFailover(1, 'gemini-4-hydrogen')).resolves.toEqual({ kind: 'candidates-unconfirmed' });

    const incompletePool = makePool(
      root,
      async (account) => {
        if (account.slot === 1 || account.slot === 2) {
          return quota(
            [
              ['gemini', '5h', 0, 7000],
              ['gemini', 'weekly', 0.8, 9000],
              ['thirdParty', '5h', 1, 9000],
              ['thirdParty', 'weekly', 1, 9000],
            ],
            2000,
          );
        }
        return quota([['gemini', '5h', 0.9, 7000]], 2000);
      },
      () => 1000,
    );
    await expect(incompletePool.findFailover(1, 'gemini-4-hydrogen')).resolves.toEqual({ kind: 'candidates-unconfirmed' });
  });
});

describe('accountPool · 额度新鲜度与未安装 CLI', () => {
  const TTL = ANTIGRAVITY_QUOTA_CACHE_TTL_MS;

  it('冷启动只恢复新鲜 quota-cache：几天前的读数既不投影也不占 queriedAt', () => {
    const root = makeRoot();
    const day = 24 * 60 * 60 * 1000;
    writeFileSync(
      join(root, 'quota-cache.json'),
      JSON.stringify({
        version: 1,
        accounts: {
          // 2026-11-12 事故复现：5 天前的读数里有「5h 窗 100%」这种早已滚过的窗。
          1: quota([
            ['thirdParty', 'weekly', 0.47, 1000 + 5 * day],
            ['thirdParty', '5h', 1, 1000 + 3_600_000],
          ], 1000),
        },
      }),
    );

    const stale = makePool(root, async () => quota(GEMINI_READY, 1000), () => 1000 + 5 * day);
    expect(stale.snapshot().accounts[0]?.quota).toBeUndefined();
    expect(stale.snapshot().queriedAt).toBe(0);

    // 同一份文件、只差年龄：TTL 内仍先画旧值（刷新失败不闪空）。
    const fresh = makePool(root, async () => quota(GEMINI_READY, 1000), () => 1000 + TTL - 1);
    expect(fresh.snapshot().accounts[0]?.quota?.queriedAt).toBe(1000);
  });

  it('刷新失败只在读数仍新鲜时沿用旧额度，过期即降级为「额度未知」', async () => {
    const root = makeRoot();
    const clock = { now: 1000 };
    let fail = false;
    const pool = makePool(root, async () => {
      if (fail) throw new Error('temporary upstream timeout');
      return quota(GEMINI_READY, clock.now);
    }, () => clock.now);

    await pool.queryAccount(1);
    expect(pool.snapshot().accounts[0]?.quota).toBeDefined();

    // TTL 内：失败仍沿用旧额度，并带账号级错误（不闪空是设计意图）。
    fail = true;
    clock.now += Math.floor(TTL / 2);
    const retained = await pool.queryAccount(1, true);
    expect(retained.status).toBe('error');
    expect(retained.quota?.windows).toHaveLength(2);

    // 超过 TTL：旧读数不得被失败冻结成永久的「当前额度」。
    clock.now += TTL;
    const expired = await pool.queryAccount(1, true);
    expect(expired.status).toBe('error');
    expect(expired.error).toContain('temporary upstream timeout');
    expect(expired.quota).toBeUndefined();
    expect(pool.snapshot().accounts[0]?.quota).toBeUndefined();
  });

  it('Stale-While-Revalidate：跨 TTL 但 24h 内的旧额度在刷新期间先行占位，成功即刷新、失败或超时结束不冻结', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    const clock = { now: 10_000 + 2 * 3_600_000 };
    const twoHoursAgo = 10_000;
    writeFileSync(
      join(root, 'quota-cache.json'),
      JSON.stringify({
        version: 1,
        accounts: {
          1: quota([['gemini', '5h', 0.6], ['gemini', 'weekly', 0.8]], twoHoursAgo),
          2: quota([['gemini', '5h', 0.4], ['gemini', 'weekly', 0.7]], twoHoursAgo),
        },
      }),
    );

    let releaseSlot1!: () => void;
    let releaseSlot2!: () => void;
    const slot1Gate = new Promise<void>((resolve) => { releaseSlot1 = resolve; });
    const slot2Gate = new Promise<void>((resolve) => { releaseSlot2 = resolve; });

    const pool = makePool(
      root,
      async (account) => {
        if (account.slot === 1) {
          await slot1Gate;
          return quota([['gemini', '5h', 0.9], ['gemini', 'weekly', 0.95]], clock.now);
        }
        await slot2Gate;
        throw new Error('slot 2 upstream down');
      },
      () => clock.now,
    );

    // 冷启动静止快照不把 2 小时前的读数当实时 quota（不占 queriedAt 也不锁切号/容灾），但立即填入 staleQuota 零秒可见。
    const cold = pool.snapshot();
    expect(cold.refreshing).toBe(false);
    expect(cold.queriedAt).toBe(0);
    expect(cold.accounts[0]?.quota).toBeUndefined();
    expect(cold.accounts[1]?.quota).toBeUndefined();
    expect(cold.accounts[0]?.staleQuota?.windows[0]?.remainingFraction).toBe(0.6);
    expect(cold.accounts[1]?.staleQuota?.windows[0]?.remainingFraction).toBe(0.4);

    // 触发后台非强制刷新：立即返回 refreshing=true 与 refreshingSlots=[1, 2]，同时两张卡均带着 staleQuota 上屏。
    const initial = await pool.queryAll(false);
    expect(initial.refreshing).toBe(true);
    expect(initial.refreshingSlots).toEqual([1, 2]);
    expect(initial.accounts[0]?.quota).toBeUndefined();
    expect(initial.accounts[0]?.staleQuota?.windows[0]?.remainingFraction).toBe(0.6);
    expect(initial.accounts[1]?.staleQuota?.windows[0]?.remainingFraction).toBe(0.4);
    expect(antigravityAccountPoolToOmpQuota(initial, { now: clock.now }).accounts[0]).toMatchObject({
      slot: 1,
      stale: true,
      refreshing: true,
      queriedAt: twoHoursAgo,
    });

    // 槽 1 刷新成功后原地切换为实时 quota（staleQuota 退场）；槽 2 仍在排队，仍保留 staleQuota 占位。
    releaseSlot1();
    await waitFor(() => pool.snapshot().accounts[0]?.status === 'ready');
    const mid = pool.snapshot();
    expect(mid.refreshing).toBe(true);
    expect(mid.refreshingSlots).toEqual([2]);
    expect(mid.accounts[0]?.quota?.windows[0]?.remainingFraction).toBe(0.9);
    expect(mid.accounts[0]?.staleQuota).toBeUndefined();
    expect(mid.accounts[1]?.quota).toBeUndefined();
    expect(mid.accounts[1]?.staleQuota?.windows[0]?.remainingFraction).toBe(0.4);

    // 槽 2 刷新失败后：实时 quota 仍为 undefined（不拿旧读数参与容灾/切换），同时保留 2h staleQuota 作参考与错误提示共存。
    releaseSlot2();
    await waitFor(() => pool.snapshot().refreshing === false);
    const done = pool.snapshot();
    expect(done.accounts[1]?.status).toBe('error');
    expect(done.accounts[1]?.error).toContain('slot 2 upstream down');
    expect(done.accounts[1]?.quota).toBeUndefined();
    expect(done.accounts[1]?.staleQuota?.windows[0]?.remainingFraction).toBe(0.4);

    // 超过 24h 上限（ANTIGRAVITY_QUOTA_STALE_MAX_MS）的古早缓存：即使 refreshing=true 也不占位。
    const ancientRoot = makeRoot();
    const ancientNow = 10_000 + ANTIGRAVITY_QUOTA_STALE_MAX_MS + 60_000;
    writeFileSync(
      join(ancientRoot, 'quota-cache.json'),
      JSON.stringify({ version: 1, accounts: { 1: quota(GEMINI_READY, 10_000) } }),
    );
    let releaseAncient!: () => void;
    const ancientGate = new Promise<void>((resolve) => { releaseAncient = resolve; });
    const ancientPool = makePool(ancientRoot, async () => {
      await ancientGate;
      return quota(GEMINI_READY, ancientNow);
    }, () => ancientNow);
    const ancientSnap = await ancientPool.queryAll(false);
    expect(ancientSnap.refreshing).toBe(true);
    expect(ancientSnap.accounts[0]?.quota).toBeUndefined();
    releaseAncient();
    await waitFor(() => ancientPool.snapshot().refreshing === false);
  });

  it('冷启动清理无凭据槽的残留额度时同时对齐磁盘（不再每次启动重复读入）', () => {
    const root = makeRoot();
    writeFileSync(
      join(root, 'quota-cache.json'),
      JSON.stringify({ version: 1, accounts: { 3: quota(GEMINI_READY, 1000) } }),
    );
    const pool = makePool(root, async () => quota(GEMINI_READY, 1000), () => 1000);
    expect(pool.snapshot().accounts.find((account) => account.slot === 3)?.quota).toBeUndefined();
    const raw = JSON.parse(readFileSync(join(root, 'quota-cache.json'), 'utf8')) as { accounts?: Record<string, unknown> };
    expect(raw.accounts?.['3']).toBeUndefined();
  });

  it('未安装 agy：陈旧额度不投影、不 spawn /usage，用量页落可读的「未找到 agy」而不是旧额度/永久查询中', async () => {
    const root = makeRoot();
    const envKeys = ['PATH', 'HOME', 'USERPROFILE', 'APPDATA'] as const;
    const saved = new Map(envKeys.map((key) => [key, process.env[key]]));
    const sandbox = mkdtempSync(join(tmpdir(), 'agy-pool-no-cli-'));
    try {
      // 本机「没有 agy」：把定位面（PATH / HOME / APPDATA）收进空目录。
      for (const key of envKeys) process.env[key] = sandbox;
      invalidateAntigravityCliPresence();
      const day = 24 * 60 * 60 * 1000;
      writeFileSync(
        join(root, 'quota-cache.json'),
        // 事故现场：5 天前的读数（含早已滚过的 5h 窗）。
        JSON.stringify({ version: 1, accounts: { 1: quota(GEMINI_READY, Date.now() - 5 * day) } }),
      );

      const queried: number[] = [];
      const queryUsage: QueryUsage = async (account) => {
        queried.push(account.slot);
        return quota(GEMINI_READY, Date.now());
      };
      const missing = new AntigravityAccountPool({
        rootDir: root,
        now: () => Date.now(),
        queryUsage,
        isolatedCredentialsSupported: true,
      });
      pools.push(missing);
      const missingSnap = missing.snapshot();
      // 槽 1 的「已配置」= 账号可用性（系统共享凭据），**不得**因为本机没装 CLI 就翻成 false ——
      // 那会让会话启动前的槽位核对把它判成「不可用/已移除」并静默迁移账号。
      expect(missingSnap.cliMissing).toBe(true);
      expect(missingSnap.accounts[0]).toMatchObject({ slot: 1, configured: true, status: 'error' });
      expect(missing.isSlotUsable(1)).toBe(true);
      // 但陈旧读数既不上屏也不占 queriedAt。
      expect(missingSnap.accounts[0]?.quota).toBeUndefined();
      expect(missingSnap.queriedAt).toBe(0);
      expect(missingSnap.accounts[0]?.error).toMatch(/未找到 agy/);
      // 用量页投影：未装 agy 的电脑自动隐藏整个 Antigravity 用量模块（无额度卡、无错误卡）。
      expect(antigravityAccountPoolToOmpQuota(missingSnap).accounts).toEqual([]);
      expect(antigravityUsageAccountErrors(missingSnap)).toEqual([]);
      await missing.queryAll(true);
      expect(queried).toEqual([]);
      // 设置页「切回默认账号」等入口不受 CLI 缺失影响（真因由启动链给可读文案）。
      expect(() => missing.setActiveSlot(1)).not.toThrow();

      // 系统凭据文件仍在（卸载 CLI 但 token 没清）→ 仍算已配置。
      const tokenDir = join(sandbox, '.gemini', 'antigravity-cli');
      mkdirSync(tokenDir, { recursive: true });
      writeFileSync(join(tokenDir, 'antigravity-oauth-token'), JSON.stringify({ access_token: 'FAKE_ACCESS_TOKEN_NOT_REAL' }));
      invalidateAntigravityCliPresence();
      const withToken = new AntigravityAccountPool({
        // 全新数据目录（无残留额度缓存），只剩系统凭据文件。
        rootDir: makeRoot(),
        now: () => Date.now(),
        queryUsage,
        isolatedCredentialsSupported: true,
      });
      pools.push(withToken);
      // 有凭据但 CLI 不在、也没有旧读数：设置卡仍保留可读错误，用量页通过 cliMissing 自动隐藏。
      const tokenSnap = withToken.snapshot();
      expect(tokenSnap.cliMissing).toBe(true);
      expect(tokenSnap.accounts[0]).toMatchObject({ configured: true, status: 'error' });
      expect(tokenSnap.accounts[0]?.error).toMatch(/未找到 agy/);
      expect(antigravityAccountPoolToOmpQuota(tokenSnap).accounts).toEqual([]);
      expect(antigravityUsageAccountErrors(tokenSnap)).toEqual([]);

      // 显式配置了 CLI 路径 → 不判「未找到」（真假交给 spawn 报真因），恢复常规 pending 口径。
      invalidateAntigravityCliPresence();
      const explicit = new AntigravityAccountPool({
        rootDir: makeRoot(),
        cliPath: join(root, 'fake-agy.cjs'),
        now: () => Date.now(),
        queryUsage,
        isolatedCredentialsSupported: true,
      });
      pools.push(explicit);
      expect(explicit.snapshot().cliMissing).toBeUndefined();
      expect(explicit.snapshot().accounts[0]).toMatchObject({ configured: true, status: 'unknown' });
      expect(explicit.snapshot().accounts[0]?.error).toBeUndefined();
    } finally {
      for (const key of envKeys) {
        const prev = saved.get(key);
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
      invalidateAntigravityCliPresence();
    }
  });

  it('Argon 模型走 Gemini 通道配额、冷启动恢复并支持 0ms 秒切与共享 gemini 冷却', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    let clock = 10_000;
    const queries: number[] = [];

    const slot2Quota = (): AntigravityAccountQuotaView =>
      quota([
        ...GEMINI_READY,
        ['thirdParty', '5h', 1, 90_000],
        ['thirdParty', 'weekly', 1, 90_000],
      ], clock);
    const slot3Quota = (): AntigravityAccountQuotaView =>
      quota([
        ['gemini', '5h', 0.9, 50_000],
        ['gemini', 'weekly', 0.9, 800_000],
        ['thirdParty', '5h', 1, 90_000],
        ['thirdParty', 'weekly', 1, 90_000],
      ], clock);

    const pool = makePool(
      root,
      async (acc) => {
        queries.push(acc.slot);
        if (acc.slot === 1) {
          return quota([
            ['gemini', '5h', 0, 70_000],
            ['gemini', 'weekly', 1, 70_000],
            ['thirdParty', '5h', 1, 90_000],
            ['thirdParty', 'weekly', 1, 90_000],
          ], clock);
        }
        if (acc.slot === 2) return slot2Quota();
        return slot3Quota();
      },
      () => clock,
    );

    // 1. 先预热各槽视图并验证 quota-cache.json 落盘与冷启动恢复后 gemini-4-argon 可用
    await pool.queryAccount(2, true);
    await pool.queryAccount(3, true);
    const restored = makePool(root, async () => slot3Quota(), () => clock);
    expect(restored.snapshot().accounts.find((a) => a.slot === 3)?.quota?.windows.some((w) => w.channel === 'gemini')).toBe(true);
    expect(restored.isSlotModelUnavailable(3, 'gemini-4-argon')).toBe(false);

    // 2. 槽 1 Gemini 耗尽跑 gemini-4-argon-high 时切到高优先级 Pro 槽 2
    await expect(pool.findFailover(1, 'gemini-4-argon-high')).resolves.toEqual({ kind: 'switch', slot: 2 });

    // 3. 槽 2 的 Gemini 耗尽后，槽 3 在 30s 缓存期内命中 0ms 秒切（不再额外 spawn 槽 3 查询）
    clock += 1_000;
    queries.length = 0;
    const poolExhausted2 = makePool(
      root,
      async (acc) => {
        queries.push(acc.slot);
        if (acc.slot === 2) {
          return quota([
            ['gemini', '5h', 0, 70_000],
            ['gemini', 'weekly', 1, 70_000],
            ['thirdParty', '5h', 1, 90_000],
            ['thirdParty', 'weekly', 1, 90_000],
          ], clock);
        }
        return slot3Quota();
      },
      () => clock,
    );
    await poolExhausted2.queryAccount(3, true);
    queries.length = 0;
    await expect(poolExhausted2.findFailover(2, 'gemini-4-argon-high')).resolves.toEqual({ kind: 'switch', slot: 3 });
    expect(queries).toEqual([2]);

    // 4. 槽 3 跑 gemini-4-argon 触发 gemini 5h 耗尽 → 坐实耗尽切出并把共享 gemini 通道冷却设为 5h 重置时刻
    const rootExhausted = makeRoot();
    seedCredentials(rootExhausted, 2);
    seedCredentials(rootExhausted, 3);
    seedCredentials(rootExhausted, 4);
    clock += 1_000;
    const poolMergedExhausted = makePool(
      rootExhausted,
      async (acc) => {
        if (acc.slot === 3) {
          return quota([
            ['gemini', '5h', 0, 50_000],
            ['gemini', 'weekly', 0.85, 800_000],
            ['thirdParty', '5h', 1, 90_000],
            ['thirdParty', 'weekly', 1, 90_000],
          ], clock);
        }
        if (acc.slot === 4) return slot3Quota();
        if (acc.slot === 2) {
          return quota([
            ...GEMINI_READY,
            ['thirdParty', '5h', 1, 90_000],
            ['thirdParty', 'weekly', 1, 90_000],
          ], clock);
        }
        return quota(GEMINI_READY, clock);
      },
      () => clock,
    );
    await expect(poolMergedExhausted.findFailover(3, 'gemini-4-argon-high')).resolves.toEqual({ kind: 'switch', slot: 2 });
    const state = readState(rootExhausted);
    expect(state.accounts?.['3']).toEqual({
      cooldownUntil: 50_000,
      cooldowns: { gemini: 50_000 },
    });
    // 冷却期内普通 Gemini 与 Argon 都不得误切回槽 3（即便槽 3 编号小于同样能力的槽 4）
    await poolMergedExhausted.queryAccount(4, true);
    expect(poolMergedExhausted.pickUsableSlot({ excludeSlot: 2, modelId: 'gemini-3.8-flash' })).not.toBe(3);
    expect(poolMergedExhausted.pickUsableSlot({ excludeSlot: 2, modelId: 'gemini-4-argon' })).toBe(4);
  });

  it('removeSlot / logout 同步清理对应槽位 catalog-cache.json 条目，冷启动修剪已删槽残留', async () => {
    const root = makeRoot();
    const cliPath = join(root, 'fake-agy.cjs');
    const pool = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    pool.addSlot(); // slot 5
    seedCredentials(root, 2);
    seedCredentials(root, 5);
    const key2 = antigravityCatalogKeyForSlot(cliPath, 2);
    const key5 = antigravityCatalogKeyForSlot(cliPath, 5);
    const key8 = antigravityCatalogKeyForSlot(cliPath, 8);
    rememberAntigravityCatalog([{ slug: 'gemini-4-hydrogen', efforts: ['high'] }], key2);
    rememberAntigravityCatalog([{ slug: 'gemini-pro-orchestrator', efforts: ['high'] }], key5);
    rememberAntigravityCatalog([{ slug: 'gemini-4-carbon', efforts: ['high'] }], key8);

    // 构造池时仅 [1,2,3,4,5] 受管，历史遗留的 slot 8 目录自动修剪
    const poolWithPrune = makePool(root, async () => quota(GEMINI_READY), () => 1000);
    expect(poolWithPrune.getSlots()).toEqual([1, 2, 3, 4, 5]);
    expect(getAntigravityCatalog(key8)).toBeUndefined();
    expect(getAntigravityCatalog(key5)).toBeDefined();

    await poolWithPrune.logout(2);
    expect(getAntigravityCatalog(key2)).toBeUndefined();

    await poolWithPrune.removeSlot(5);
    expect(getAntigravityCatalog(key5)).toBeUndefined();
    const diskCache = JSON.parse(readFileSync(join(root, 'catalog-cache.json'), 'utf8')) as {
      entries: Record<string, unknown>;
    };
    expect(diskCache.entries[key2]).toBeUndefined();
    expect(diskCache.entries[key5]).toBeUndefined();
    expect(diskCache.entries[key8]).toBeUndefined();
  });
});

describe('Scheme A + Scheme B：智能分层重查、优先级队列、单槽插队与渐进推送', () => {
  it('只有 dirty 槽或已消耗窗口跨过 resetsAt 的槽才触发后台重查，其余干净槽保持 30m 零唤醒', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    const clock = { now: 100_000 };
    const queried: number[] = [];
    const pool = makePool(
      root,
      async (account) => {
        queried.push(account.slot);
        if (account.slot === 1) return quota([['gemini', '5h', 1, clock.now + 30_000]], clock.now);
        if (account.slot === 2) return quota([['gemini', '5h', 0.4, clock.now + 90_000]], clock.now);
        return quota([['gemini', '5h', 0.8, clock.now + 3_600_000]], clock.now);
      },
      () => clock.now,
    );

    await pool.queryAll(true);
    expect(queried).toEqual([1, 2, 3]);
    queried.length = 0;

    // 跨越 2 分钟（已跨过 slot 2 的 0.4 resetsAt=190_000，也跨过 slot 1 的满血 resetsAt=130_000）：
    // 只有槽 2（有消耗且跨过重置时刻）应自动重查；槽 1（满血 100%）与槽 3（未重置）不动！
    clock.now += 120_000;
    await pool.queryAll(false, true);
    expect(queried).toEqual([2]);
    queried.length = 0;

    // 仅将槽 3 标脏（模拟槽 3 刚完成一轮对话），推进 60s -> 只查槽 3
    pool.markSlotDirty(3);
    clock.now += 60_000;
    await pool.queryAll(false, true);
    expect(queried).toEqual([3]);
  });

  it('优先级排序：prioritySlot 最先 → 无冷却槽 → 冷却中槽最后；非阻塞 queryAll(true, false) 合并防并发', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    seedCredentials(root, 4);
    const clock = { now: 1_000_000 };
    seedState(root, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2, 3, 4],
      accounts: {
        2: { cooldownUntil: clock.now + 300_000, cooldowns: { gemini: clock.now + 300_000 } },
      },
    });
    const order: number[] = [];
    let inFlightCount = 0;
    let maxConcurrency = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const pool = makePool(
      root,
      async (account) => {
        order.push(account.slot);
        inFlightCount += 1;
        maxConcurrency = Math.max(maxConcurrency, inFlightCount);
        if (account.slot === 3 && order.length === 1) await firstGate;
        inFlightCount -= 1;
        return quota(GEMINI_READY, clock.now);
      },
      () => clock.now,
    );

    const events: boolean[] = [];
    pool.onPoolUpdated((snap) => {
      events.push(snap.refreshing === true);
    });

    // 指定 prioritySlot=3：3 最先执行，其次无冷却 1、4，冷却中 2 最后
    const snap = await pool.queryAll(true, false, { prioritySlot: 3 });
    expect(snap.refreshing).toBe(true);
    expect(snap.refreshingScope).toBe('all');
    expect(snap.refreshingSlots).toEqual([3, 1, 4, 2]);
    // 再次并发调用 queryAll(true, false) 立即返回并复用当前强制整轮，不重跑第二轮
    const snap2 = await pool.queryAll(true, false, { prioritySlot: 3 });
    expect(snap2.refreshing).toBe(true);
    expect(snap2.revision).toBeGreaterThan(snap.revision ?? 0);

    releaseFirst();
    await waitFor(() => pool.snapshot().refreshing === false);
    expect(order).toEqual([3, 1, 4, 2]);
    expect(maxConcurrency).toBe(1);
    expect(events[0]).toBe(true);
    expect(events[events.length - 1]).toBe(false);
  });

  it('refreshSlot 单槽重查可将队列中后续槽提前插队，且单独触发时不波及他槽', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    const clock = { now: 2_000_000 };
    const order: number[] = [];
    let releaseSlot1!: () => void;
    const slot1Gate = new Promise<void>((resolve) => {
      releaseSlot1 = resolve;
    });
    const pool = makePool(
      root,
      async (account) => {
        order.push(account.slot);
        if (account.slot === 1) await slot1Gate;
        return quota(GEMINI_READY, clock.now);
      },
      () => clock.now,
    );

    const pushed: Array<number[] | undefined> = [];
    pool.onPoolUpdated((snap) => pushed.push(snap.refreshingSlots));

    const started = await pool.queryAll(true, false);
    expect(started.refreshingSlots).toEqual([1, 2, 3]);
    expect(started.refreshingScope).toBe('all');

    // 在槽 1 查询阻塞期间点刷新槽 3：槽 3 立即插队到槽 2 前面，绝不新起并发进程
    const promoted = await pool.refreshSlot(3);
    expect(promoted.refreshingSlots).toEqual([1, 3, 2]);

    releaseSlot1();
    await waitFor(() => pool.snapshot().refreshing === false);
    expect(order).toEqual([1, 3, 2]);

    // 整轮已歇，单独点一次 refreshSlot(2)：仅 2 进入 refreshingSlots 且 refreshingScope=single，1/3 完全静默
    order.length = 0;
    const single = await pool.refreshSlot(2);
    expect(single.refreshing).toBe(true);
    expect(single.refreshingScope).toBe('single');
    expect(single.refreshingSlots).toEqual([2]);
    await waitFor(() => pool.snapshot().refreshing === false);
    expect(order).toEqual([2]);
    expect(pushed.some((slots) => slots?.length === 1 && slots[0] === 2)).toBe(true);
  });

  it('冷启动单槽刷新写盘保留其余槽 24h staleQuota；等锁期间 removeSlot 不再探测已删槽；时钟回拨自愈；findFailover/noteAuthRequired 广播', async () => {
    // 1. P0 #2：冷启动仅刷新槽 1 写盘后重建实例，槽 2 的 24h staleQuota 不得被抹掉
    const root1 = makeRoot();
    seedCredentials(root1, 2);
    const clock1 = { now: 10_000 + 2 * 3_600_000 };
    const twoHoursAgo = 10_000;
    writeFileSync(
      join(root1, 'quota-cache.json'),
      JSON.stringify({
        version: 1,
        accounts: {
          1: quota([['gemini', '5h', 0.6], ['gemini', 'weekly', 0.8]], twoHoursAgo),
          2: quota([['gemini', '5h', 0.45], ['gemini', 'weekly', 0.75]], twoHoursAgo),
        },
      }),
    );
    const poolA = makePool(
      root1,
      async (account) => {
        if (account.slot === 1) return quota([['gemini', '5h', 0.9], ['gemini', 'weekly', 0.95]], clock1.now);
        throw new Error('should not query slot 2');
      },
      () => clock1.now,
    );
    await poolA.queryAccount(1, true);
    const poolB = makePool(root1, async () => quota(GEMINI_READY, clock1.now), () => clock1.now);
    const coldB = poolB.snapshot();
    expect(coldB.accounts[0]?.quota?.windows[0]?.remainingFraction).toBe(0.9);
    expect(coldB.accounts[1]?.staleQuota?.windows[0]?.remainingFraction).toBe(0.45);

    // 2. P1 #4 & #6：自动刷新途中移除正在等锁的槽 2 并点击强刷全部 → 槽 2 不被探测/物化，槽 1 不重查，新入槽 3 被补齐
    const root2 = makeRoot();
    seedCredentials(root2, 2);
    seedCredentials(root2, 3);
    const clock2 = { now: 5_000_000 };
    writeFileSync(
      join(root2, 'quota-cache.json'),
      JSON.stringify({
        version: 1,
        accounts: {
          // 槽 3 在 5m 内已有干净实时缓存，auto 不查，点强刷全部时需补查
          3: quota(GEMINI_READY, clock2.now - 60_000),
        },
      }),
    );
    let releaseSlot1!: () => void;
    const slot1Gate = new Promise<void>((resolve) => {
      releaseSlot1 = resolve;
    });
    const queried2: number[] = [];
    const pushedSlots2: Array<number[] | undefined> = [];
    const pool2 = makePool(
      root2,
      async (account) => {
        queried2.push(account.slot);
        if (account.slot === 1) await slot1Gate;
        return quota(GEMINI_READY, clock2.now);
      },
      () => clock2.now,
    );
    pool2.onPoolUpdated((s) => pushedSlots2.push(s.refreshingSlots));
    await pool2.queryAll(false, false); // auto 排 [1, 2]
    await waitFor(() => queried2.includes(1));
    await pool2.removeSlot(2);
    expect(existsSync(join(root2, 'accounts', 'slot-2'))).toBe(false);
    // 在途自动刷新期间点强刷全部：补充此前未查的干净槽 3，但不重查槽 1
    await pool2.queryAll(true, false);
    releaseSlot1();
    await waitFor(() => pool2.snapshot().refreshing === false);
    expect(queried2).toEqual([1, 3]);
    expect(existsSync(join(root2, 'accounts', 'slot-2'))).toBe(false);
    expect(pushedSlots2.some((s) => Array.isArray(s) && s[0] === 2)).toBe(false);

    // 3. P1 #7：时钟回拨 >5m（now < quota.queriedAt - 5m）时，queryAll(false, true) 自动重查自愈
    const root3 = makeRoot();
    const clock3 = { now: 10_000_000 };
    let queries3 = 0;
    const pool3 = makePool(
      root3,
      async () => {
        queries3 += 1;
        return quota(GEMINI_READY, clock3.now);
      },
      () => clock3.now,
    );
    await pool3.queryAll(true, true);
    expect(queries3).toBe(1);
    clock3.now -= 10 * 60_000; // 时钟回拨 10 分钟
    expect(pool3.snapshot().accounts[0]?.quota).toBeUndefined();
    await pool3.queryAll(false, true);
    expect(queries3).toBe(2);
    expect(pool3.snapshot().accounts[0]?.quota?.queriedAt).toBe(clock3.now);

    // 4. P2 #8：findFailover 探测与 noteAuthRequired 均推送 onPoolUpdated
    const root4 = makeRoot();
    seedCredentials(root4, 2);
    const clock4 = { now: 20_000_000 };
    let pool4Updates = 0;
    const pool4 = makePool(
      root4,
      async (account) =>
        account.slot === 1
          ? quota(GEMINI_EMPTY, clock4.now)
          : quota(GEMINI_READY, clock4.now),
      () => clock4.now,
    );
    pool4.onPoolUpdated(() => {
      pool4Updates += 1;
    });
    const failover = await pool4.findFailover(1, 'gemini-3-flash');
    expect(failover.kind).toBe('switch');
    expect(pool4Updates).toBeGreaterThanOrEqual(2);
    const beforeAuth = pool4Updates;
    pool4.noteAuthRequired(2);
    expect(pool4Updates).toBe(beforeAuth + 1);
  });
});

describe('accountPool · 三层统一切号、双快切信号、策略 C 与 Pre-Turn 选号', () => {
  it('Layer 1：源槽通道在冷却期内（超旧 15s 如 2 分钟后）0 次探源槽；unknown/legacy/authBlocked/时钟回拨>8d 不短路', async () => {
    // 1) 源槽通道冷却期（2 分钟后，远超旧 15s）直接 0 探测跳过源槽
    const root1 = makeRoot();
    seedCredentials(root1, 2);
    const clock1 = { now: 100_000 };
    const queried1: number[] = [];
    seedState(root1, {
      version: 1,
      activeSlot: 1,
      accounts: {
        1: { cooldownUntil: clock1.now + 30 * 60_000, cooldowns: { gemini: clock1.now + 30 * 60_000 } },
      },
    });
    const pool1 = makePool(root1, async (acc) => {
      queried1.push(acc.slot);
      return quota(GEMINI_READY, clock1.now);
    }, () => clock1.now);
    await pool1.queryAccount(2, true);
    queried1.length = 0;
    clock1.now += 2 * 60_000;
    await expect(pool1.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried1).toEqual([]);

    // 2) unknown 通道 / 仅有旧版 cooldownUntil 无 cooldowns / authBlocked(current) / 时钟回拨残余 > 8d 均不短路
    const root2 = makeRoot();
    seedCredentials(root2, 2);
    const clock2 = { now: 100_000 };
    const queried2: number[] = [];
    seedState(root2, {
      version: 1,
      activeSlot: 1,
      accounts: {
        1: { cooldownUntil: clock2.now + 10 * 60_000 }, // 仅 legacy cooldownUntil，无 cooldowns
      },
    });
    const pool2 = makePool(root2, async (acc) => {
      queried2.push(acc.slot);
      return acc.slot === 1 ? quota(GEMINI_EMPTY, clock2.now) : quota(GEMINI_READY, clock2.now);
    }, () => clock2.now);
    await pool2.queryAccount(2, true);
    queried2.length = 0;
    await expect(pool2.findFailover(1, 'qwen3-coder')).resolves.toEqual({ kind: 'unconfirmed' });
    expect(queried2).toEqual([1]);

    queried2.length = 0;
    await expect(pool2.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried2).toEqual([1]);

    // authBlocked(current) 不得短路
    const root3 = makeRoot();
    seedCredentials(root3, 2);
    const clock3 = { now: 100_000 };
    const queried3: number[] = [];
    seedState(root3, {
      version: 1,
      activeSlot: 1,
      accounts: {
        1: { authRequiredAt: clock3.now - 10, cooldownUntil: clock3.now + 60_000, cooldowns: { gemini: clock3.now + 60_000 } },
      },
    });
    const pool3 = makePool(root3, async (acc) => {
      queried3.push(acc.slot);
      return acc.slot === 1 ? quota(GEMINI_EMPTY, clock3.now) : quota(GEMINI_READY, clock3.now);
    }, () => clock3.now);
    await pool3.queryAccount(2, true);
    queried3.length = 0;
    await expect(pool3.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried3).toEqual([1]);

    // 时钟回拨导致冷却残余 > 8d 不短路
    const root4 = makeRoot();
    seedCredentials(root4, 2);
    const clock4 = { now: 100_000 };
    const queried4: number[] = [];
    seedState(root4, {
      version: 1,
      activeSlot: 1,
      accounts: {
        1: { cooldownUntil: clock4.now + 9 * 86_400_000, cooldowns: { gemini: clock4.now + 9 * 86_400_000 } },
      },
    });
    const pool4 = makePool(root4, async (acc) => {
      queried4.push(acc.slot);
      return acc.slot === 1 ? quota(GEMINI_EMPTY, clock4.now) : quota(GEMINI_READY, clock4.now);
    }, () => clock4.now);
    await pool4.queryAccount(2, true);
    queried4.length = 0;
    await expect(pool4.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried4).toEqual([1]);
  });

  it('Layer 2：activeSlot 与通道偏好优先于低槽号、5m 干净缓存 vs 30s 脏槽、preferredByChannel 5m 过期与 Pro/argonInGemini/failoverByKey 隔离', async () => {
    // 1) activeSlot 优先于低槽号 + 跨通道 preferredByChannel 在 activeSlot 被覆盖后仍为 Claude 收敛，5m 后过期
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    seedCredentials(root, 4);
    const clock = { now: 1_000_000 };
    const fullPro: WindowInput[] = [
      ...GEMINI_READY,
      ['thirdParty', '5h', 0.9, clock.now + 3_600_000],
      ['thirdParty', 'weekly', 0.9, clock.now + 7 * 86_400_000],
    ];
    let slot4Exhausted = false;
    const queried: number[] = [];
    const pool = makePool(root, async (acc) => {
      queried.push(acc.slot);
      if (acc.slot === 1 || (acc.slot === 4 && slot4Exhausted)) {
        return quota([
          ['gemini', '5h', 0, clock.now + 120_000],
          ['gemini', 'weekly', 0, clock.now + 120_000],
          ['thirdParty', '5h', 0, clock.now + 120_000],
          ['thirdParty', 'weekly', 0, clock.now + 120_000],
        ], clock.now);
      }
      return quota(fullPro, clock.now);
    }, () => clock.now);
    await pool.queryAccount(2, true);
    await pool.queryAccount(3, true);
    await pool.queryAccount(4, true);

    // 设置 activeSlot = 3 并发起 Claude 切号（从 1 切）→ activeSlot(3) 优先于低槽号 2
    pool.setActiveSlot(3);
    queried.length = 0;
    await expect(pool.findFailover(1, 'claude-opus-4-6')).resolves.toEqual({ kind: 'switch', slot: 3 });
    expect(queried).toEqual([1]); // slot 3 是脏槽但 <30s，0ms 秒切

    // 之后将 activeSlot 改到槽 4（如 Gemini Flash 会话操作）→ Claude 在 5m 内仍因 preferredByChannel 收敛回槽 3
    pool.setActiveSlot(4);
    clock.now += 60_000; // 1 分钟后：槽 3 脏槽已过 30s
    await pool.queryAccount(3, true); // 刷新使其干净（5m 缓存）
    await pool.queryAccount(4, true);
    slot4Exhausted = true;
    queried.length = 0;
    await expect(pool.findFailover(4, 'claude-opus-4-6')).resolves.toEqual({ kind: 'switch', slot: 3 });

    // 推进 6 分钟越过 preferredByChannel 5m TTL 与 5m ready cache：slot 2 < slot 3，恢复按槽号选 2
    clock.now += 6 * 60_000;
    queried.length = 0;
    await expect(pool.findFailover(4, 'claude-opus-4-6')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried).toEqual([4, 2]);

    // 2) Signal (a)：干净槽 5m 免检（4 分钟仍 0ms 秒切）vs 脏槽 30s 限窗（31 秒必须重查）
    const root2 = makeRoot();
    seedCredentials(root2, 2);
    const clock2 = { now: 1_000_000 };
    const queried2: number[] = [];
    const pool2 = makePool(root2, async (acc) => {
      queried2.push(acc.slot);
      return acc.slot === 1
        ? quota([['gemini', '5h', 0, clock2.now + 600_000], ['gemini', 'weekly', 0, clock2.now + 900_000]], clock2.now)
        : quota(GEMINI_READY, clock2.now);
    }, () => clock2.now);
    await pool2.queryAccount(2, true);
    clock2.now += 4 * 60_000; // 4 分钟（< 5m 干净窗）
    queried2.length = 0;
    await expect(pool2.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried2).toEqual([1]); // 干净槽 4m 内免查 2

    await pool2.queryAccount(2, true); // 刷新
    pool2.markSlotDirty(2); // 标脏
    clock2.now += 31_000; // 超过 30s 脏槽窗
    queried2.length = 0;
    await expect(pool2.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried2).toEqual([2]); // 1 仍在冷却免查，2 标脏超 30s 必须重查

    // 3) failoverByKey 隔离同通道不同模型（槽 2 目录仅含基础模型，槽 3 含高阶模型；并发 failover 各自命中对应资格槽）
    const root3 = makeRoot();
    seedCredentials(root3, 2);
    seedCredentials(root3, 3);
    const cli3 = join(root3, 'fake-agy-3.cjs');
    rememberAntigravityCatalog(
      [
        { slug: 'gemini-3-flash', efforts: ['high'] },
        { slug: 'gemini-4-hydrogen', efforts: ['high'] },
      ],
      antigravityCatalogKeyForSlot(cli3, 2),
      '1.5.18',
      { id: 'g1-pro-tier', name: 'Google AI Pro' },
    );
    rememberAntigravityCatalog(
      [
        { slug: 'gemini-3-flash', efforts: ['high'] },
        { slug: 'gemini-4-hydrogen', efforts: ['high'] },
        { slug: 'gemini-4-neon', efforts: ['high'] },
        { slug: 'gemini-4-carbon', efforts: ['high'] },
      ],
      antigravityCatalogKeyForSlot(cli3, 3),
      '1.5.18',
      { id: 'g1-pro-tier', name: 'Google AI Pro' },
    );
    const clock3 = { now: 1_000_000 };
    let releaseSlow!: () => void;
    const gate = new Promise<void>((r) => { releaseSlow = r; });
    const proReady3: WindowInput[] = [
      ...GEMINI_READY,
      ['thirdParty', '5h', 1, clock3.now + 60_000],
      ['thirdParty', 'weekly', 1, clock3.now + 90_000],
    ];
    const pool3 = new AntigravityAccountPool({
      rootDir: root3,
      cliPath: cli3,
      isolatedCredentialsSupported: true,
      now: () => clock3.now,
      queryUsage: async (acc) => {
        if (acc.slot === 1) {
          await gate;
          return quota(GEMINI_EMPTY, clock3.now);
        }
        return quota(proReady3, clock3.now);
      },
    });
    pools.push(pool3);
    const stdP = pool3.findFailover(1, 'gemini-4-hydrogen');
    const proP = pool3.findFailover(1, 'gemini-4-neon');
    await Promise.resolve();
    releaseSlow();
    await expect(stdP).resolves.toEqual({ kind: 'switch', slot: 2 });
    await expect(proP).resolves.toEqual({ kind: 'switch', slot: 3 });

    // 4) gemini 通道下的显式钉子冷却在冷重启后正确对账，且共享 Signal (b)
    const root4 = makeRoot();
    seedCredentials(root4, 2);
    const clock4 = { now: 1_000_000 };
    let slot1GemFrac = 0.3;
    const pool4 = makePool(root4, async (acc) => {
      if (acc.slot === 1) {
        return quota([
          ['gemini', '5h', slot1GemFrac, clock4.now + 600_000],
          ['gemini', 'weekly', 0.8, clock4.now + 7 * 86_400_000],
          ['thirdParty', '5h', 1, clock4.now + 600_000],
          ['thirdParty', 'weekly', 1, clock4.now + 7 * 86_400_000],
        ], clock4.now);
      }
      return quota([
        ...GEMINI_READY,
        ['thirdParty', '5h', 1, clock4.now + 600_000],
        ['thirdParty', 'weekly', 1, clock4.now + 7 * 86_400_000],
      ], clock4.now);
    }, () => clock4.now);
    await expect(pool4.findFailover(1, 'gemini-4-argon-high', { quotaResetMs: 600_000 })).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(readState(root4).accounts?.['1']?.cooldowns).toEqual({ gemini: clock4.now + 600_000 });
    // 冷重启后加载 quota-cache.json，仍保持 gemini 钉子冷却
    clock4.now += 60_000;
    const pool4Restarted = makePool(root4, async () => quota(GEMINI_READY, clock4.now), () => clock4.now);
    expect(readState(root4).accounts?.['1']?.cooldowns).toEqual({ gemini: 1_000_000 + 600_000 });
    slot1GemFrac = 1;
    await pool4Restarted.queryAccount(1, true);
    expect(readState(root4).accounts?.['1']).toBeUndefined();
    // Gemini 主池上 markSlotChannelHealthy('gemini-3-flash') 同时覆盖 gemini-4-argon Signal (b)
    await pool4Restarted.queryAccount(2, true);
    pool4Restarted.markSlotChannelHealthy(1, 'gemini-3-flash');
    expect(pool4Restarted.pickPreTurnFailover(2, 'gemini-4-argon')).toEqual({ kind: 'stay' });
    // 将槽 1 设成已查询 Pro 视图，再令槽 2 冷却，即可命中槽 1 Signal (b) 切过去
    rmSync(join(root4, 'quota-cache.json'), { force: true });
    seedState(root4, {
      version: 1,
      activeSlot: 2,
      accounts: { 2: { cooldownUntil: clock4.now + 30 * 60_000, cooldowns: { gemini: clock4.now + 30 * 60_000 } } },
    });
    const pool4Reloaded = makePool(root4, async () =>
      quota([
        ['gemini', '5h', 0.9, clock4.now + 600_000],
        ['gemini', 'weekly', 0.9, clock4.now + 7 * 86_400_000],
        ['thirdParty', '5h', 1, clock4.now + 600_000],
        ['thirdParty', 'weekly', 1, clock4.now + 7 * 86_400_000],
      ], clock4.now), () => clock4.now);
    await pool4Reloaded.queryAccount(1, true);
    clock4.now += 6 * 60_000; // 超过 Signal (a) 5m，仅靠 Signal (b) 维持
    // 先把缓存降为 6m 过期但仍在 30m knownQuota 内，再 markSlotChannelHealthy
    pool4Reloaded.markSlotChannelHealthy(1, 'gemini-3-flash');
    expect(pool4Reloaded.pickPreTurnFailover(2, 'gemini-4-argon')).toEqual({
      kind: 'switch',
      fromSlot: 2,
      toSlot: 1,
      reason: 'recent-healthy',
    });
  });

  it('Signal (b) 生命周期：markSlotChannelHealthy 5m 免检与各类失效清理及 Free 回合不绕过 Pro 门禁', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    const clock = { now: 1_000_000 };
    let slot2Quota: WindowInput[] = GEMINI_READY;
    const queried: number[] = [];
    const pool = makePool(root, async (acc) => {
      queried.push(acc.slot);
      if (acc.slot === 1) {
        return quota([
          ['gemini', '5h', 0, clock.now + 3_600_000],
          ['gemini', 'weekly', 0, clock.now + 7 * 86_400_000],
        ], clock.now);
      }
      if (acc.slot === 2) return quota(slot2Quota, clock.now);
      return quota([
        ...GEMINI_READY,
        ['thirdParty', '5h', 1, clock.now + 60_000],
        ['thirdParty', 'weekly', 1, clock.now + 90_000],
      ], clock.now);
    }, () => clock.now);

    // 1) 未查 /usage 但有 5m 内成功回合（Signal b）：非 Pro 模型 0ms 免检切到槽 2
    pool.markSlotChannelHealthy(2, 'gemini-3-flash');
    clock.now += 4 * 60_000;
    await expect(pool.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'switch', slot: 2 });
    expect(queried).toEqual([1]);

    // 2) Free Gemini 成功回合绝不绕过 gemini-4-hydrogen Pro 门禁（无 Pro 桶也无 catalog='yes'）
    pool.markSlotChannelHealthy(2, 'gemini-3-flash');
    queried.length = 0;
    await expect(pool.findFailover(1, 'gemini-4-hydrogen')).resolves.toEqual({ kind: 'switch', slot: 3 });
    expect(queried).toEqual([2, 3]); // 槽 2 必须实查确认，不可被 Signal (b) 盲切 Pro

    // 3) noteQuotaSuspect 立即清除 Signal (b) 并 60s 压制 Signal (a)：
    //    因槽 3 属非 Free Pro 而槽 2 是 Free（严格垫底），槽 3 被疑似窗压制不能 0ms 快切，必须实查 /usage 核验后再选槽 3
    await pool.queryAccount(3, true); // ready 5m 缓存
    pool.markSlotChannelHealthy(3, 'gemini-3-flash');
    pool.noteQuotaSuspect(3, 'gemini-3-flash');
    queried.length = 0;
    await expect(pool.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'switch', slot: 3 });
    expect(queried).toEqual([3]); // 槽 3 被疑似窗压制，必须实查确认而非 0ms 盲切

    // 4) <5% 余量刷新后 Signal (b) 被清除：当唯一非 Free 槽 3 耗尽在冷却中时，绝不盲切低余量 Free 槽 2，重查确认槽 2 耗尽后返回 exhausted
    let slot3Quota: WindowInput[] = [
      ['gemini', '5h', 0, clock.now + 600_000],
      ['gemini', 'weekly', 0, clock.now + 900_000],
      ['thirdParty', '5h', 1, clock.now + 600_000],
      ['thirdParty', 'weekly', 1, clock.now + 900_000],
    ];
    const poolLowFree = makePool(root, async (acc) => {
      queried.push(acc.slot);
      if (acc.slot === 1) {
        return quota([
          ['gemini', '5h', 0, clock.now + 3_600_000],
          ['gemini', 'weekly', 0, clock.now + 7 * 86_400_000],
        ], clock.now);
      }
      if (acc.slot === 2) return quota(slot2Quota, clock.now);
      return quota(slot3Quota, clock.now);
    }, () => clock.now);
    slot2Quota = [['gemini', '5h', 0.02, clock.now + 600_000], ['gemini', 'weekly', 0.8, clock.now + 900_000]];
    await poolLowFree.queryAccount(2, true);
    await poolLowFree.queryAccount(3, true); // 槽 3 耗尽进入冷却，仅剩低余量 Free 槽 2
    poolLowFree.markSlotChannelHealthy(2, 'gemini-3-flash'); // 即使刚标过一次，knownQuota<5% 且未跨重置仍拦截快切
    slot2Quota = GEMINI_EMPTY;
    queried.length = 0;
    await expect(poolLowFree.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'exhausted' });
    expect(queried).toEqual([2]); // 槽 2 未走 0ms 快切，而是实查确认耗尽

    // 槽 3 过疑似窗且有 5m ready 缓存时仍直接 0ms 切槽 3（且非 Free 优先于 Free 槽 2）
    slot3Quota = [
      ...GEMINI_READY,
      ['thirdParty', '5h', 1, clock.now + 600_000],
      ['thirdParty', 'weekly', 1, clock.now + 900_000],
    ];
    clock.now += 61_000;
    queried.length = 0;
    await expect(pool.findFailover(1, 'gemini-3-flash')).resolves.toEqual({ kind: 'switch', slot: 3 });
    expect(queried).toEqual([]);

    // 5) 耗尽刷新、logout、removeSlot 同步清掉 Signal (b)
    await pool.queryAccount(2, true);
    expect(pool.pickPreTurnFailover(1, 'gemini-3-flash')).toEqual({ kind: 'switch', fromSlot: 1, toSlot: 3, reason: 'cached-quota' });
    await pool.logout(3);
    expect(pool.pickPreTurnFailover(1, 'gemini-3-flash')).toEqual({ kind: 'stay' });
    await pool.removeSlot(2);
    expect(pool.pickPreTurnFailover(1, 'gemini-3-flash')).toEqual({ kind: 'stay' });
  });

  it('策略 C 软上限分流：2 并发汇聚热槽，第 3 并发与低余量(<25%)第 2 并发溢流，4 并发同步分配 2,2,3,3，全过载按负载均衡', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    const clock = { now: 1_000_000 };
    const queried: number[] = [];
    let releaseSlot1!: () => void;
    let blockSlot1 = false;
    const slot1Gate = new Promise<void>((r) => { releaseSlot1 = r; });

    const pool = makePool(root, async (acc) => {
      queried.push(acc.slot);
      if (acc.slot === 1) {
        if (blockSlot1) await slot1Gate;
        return quota([
          ['gemini', '5h', 0, clock.now + 60_000],
          ['gemini', 'weekly', 0, clock.now + 90_000],
        ], clock.now);
      }
      return quota(GEMINI_READY, clock.now);
    }, () => clock.now);

    // 预热槽 2 与槽 3（干净 ready 缓存）
    await pool.queryAccount(2, true);
    await pool.queryAccount(3, true);
    queried.length = 0;

    // 1) Promise.all 4 并发同时撞墙：slot1 仅查一次，前 2 路汇聚槽 2，后 2 路自动溢流到槽 3
    blockSlot1 = true;
    const pA = pool.findFailover(1, 'gemini-3-flash', { sessionId: 'sA' });
    const pB = pool.findFailover(1, 'gemini-3-flash', { sessionId: 'sB' });
    const pC = pool.findFailover(1, 'gemini-3-flash', { sessionId: 'sC' });
    const pD = pool.findFailover(1, 'gemini-3-flash', { sessionId: 'sD' });
    await Promise.resolve();
    releaseSlot1();
    const results = await Promise.all([pA, pB, pC, pD]);
    expect(results).toEqual([
      { kind: 'switch', slot: 2 },
      { kind: 'switch', slot: 2 },
      { kind: 'switch', slot: 3 },
      { kind: 'switch', slot: 3 },
    ]);
    expect(queried).toEqual([1]); // 全程仅探 1 次源槽 1，槽 2/3 全部 0 探测快切分流

    // 2) 全池均已达软上限（槽 2=3 路、槽 3=2 路）：不误报 exhausted，而是按 activeLoad 升序选更轻的槽 3
    clock.now += 40_000; // 过 30s 短租约期，完全靠 activeSessions 反映真实负载
    await pool.queryAccount(2, true);
    await pool.queryAccount(3, true);
    const allOverloaded = await pool.findFailover(1, 'gemini-3-flash', {
      sessionId: 'sNew',
      activeSessions: [
        { sessionId: 'x1', slot: 2, modelId: 'gemini-3-flash' },
        { sessionId: 'x2', slot: 2, modelId: 'gemini-3-flash' },
        { sessionId: 'x3', slot: 2, modelId: 'gemini-3-flash' },
        { sessionId: 'y1', slot: 3, modelId: 'gemini-3-flash' },
        { sessionId: 'y2', slot: 3, modelId: 'gemini-3-flash' },
      ],
    });
    expect(allOverloaded).toEqual({ kind: 'switch', slot: 3 });

    // 3) 热槽已知余量 <25%（0.15）且已有 1 个活跃会话时，第 2 个会话自动溢流到余量更充裕的槽 3
    const rootLow = makeRoot();
    seedCredentials(rootLow, 2);
    seedCredentials(rootLow, 3);
    const clockLow = { now: 2_000_000 };
    const poolLow = makePool(rootLow, async (acc) => {
      if (acc.slot === 1) return quota(GEMINI_EMPTY, clockLow.now);
      if (acc.slot === 2) {
        return quota([['gemini', '5h', 0.15, clockLow.now + 60_000], ['gemini', 'weekly', 0.8, clockLow.now + 90_000]], clockLow.now);
      }
      return quota(GEMINI_READY, clockLow.now);
    }, () => clockLow.now);
    await poolLow.queryAccount(2, true);
    await poolLow.queryAccount(3, true);
    const lowCapSwitch = await poolLow.findFailover(1, 'gemini-3-flash', {
      sessionId: 's2',
      activeSessions: [{ sessionId: 's1', slot: 2, modelId: 'gemini-3-flash' }],
    });
    expect(lowCapSwitch).toEqual({ kind: 'switch', slot: 3 });
  });

  it('Layer 3 pickPreTurnFailover：冷槽通道快切、跨通道不切、403 全池熔断与目标保护护栏', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    const clock = { now: 5_000_000 };
    const queried: number[] = [];
    const pool = makePool(root, async (acc) => {
      queried.push(acc.slot);
      if (acc.slot === 1) {
        return quota([
          ...GEMINI_READY,
          ['thirdParty', '5h', 0, clock.now + 60_000],
          ['thirdParty', 'weekly', 0, clock.now + 90_000],
        ], clock.now);
      }
      if (acc.slot === 2) return quota(GEMINI_READY, clock.now);
      return quota([
        ...GEMINI_READY,
        ['thirdParty', '5h', 1, clock.now + 60_000],
        ['thirdParty', 'weekly', 1, clock.now + 90_000],
      ], clock.now);
    }, () => clock.now);

    // 令槽 1 thirdParty 进入冷却（gemini 未冷却），且让槽 3 thirdParty 进入 5m ready 缓存
    await pool.queryAccount(3, true);
    await expect(pool.findFailover(1, 'claude-sonnet-4-6')).resolves.toEqual({ kind: 'switch', slot: 3 });

    // 1) 未冷却通道（gemini）不触发 pre-turn 切换
    expect(pool.pickPreTurnFailover(1, 'gemini-3-flash', { sessionId: 's-pre' })).toEqual({ kind: 'stay' });

    // 2) 已冷却通道（thirdParty）+ 目标槽 3 命中 Signal (a) → 0 探测直接返回 switch
    queried.length = 0;
    expect(pool.pickPreTurnFailover(1, 'claude-sonnet-4-6', { sessionId: 's-pre' })).toEqual({
      kind: 'switch',
      fromSlot: 1,
      toSlot: 3,
      reason: 'cached-quota',
    });
    expect(queried).toEqual([]);

    // 3) 目标槽疑似 429 时降级回 stay
    pool.noteQuotaSuspect(3, 'claude-sonnet-4-6');
    expect(pool.pickPreTurnFailover(1, 'claude-sonnet-4-6', { sessionId: 's-pre' })).toEqual({ kind: 'stay' });

    // 4) 推进越过疑似窗与缓存期后，槽 2 即使有 <5% 低余量或未探测也不得快切
    const rootLow = makeRoot();
    seedCredentials(rootLow, 2);
    seedCredentials(rootLow, 3);
    const clockLow = { now: 6_000_000 };
    const poolLow = makePool(rootLow, async (acc) => {
      if (acc.slot === 2) {
        return quota([
          ['gemini', '5h', 0.02, clockLow.now + 60_000],
          ['gemini', 'weekly', 0.8, clockLow.now + 90_000],
          ['thirdParty', '5h', 0.02, clockLow.now + 60_000],
          ['thirdParty', 'weekly', 0.8, clockLow.now + 90_000],
        ], clockLow.now);
      }
      return quota(GEMINI_READY, clockLow.now);
    }, () => clockLow.now);
    await poolLow.queryAccount(2, true);
    seedState(rootLow, {
      version: 1,
      activeSlot: 1,
      accounts: { 1: { cooldownUntil: clockLow.now + 60_000, cooldowns: { thirdParty: clockLow.now + 60_000 } } },
    });
    const poolReloaded = makePool(rootLow, async () => quota(GEMINI_READY, clockLow.now), () => clockLow.now);
    expect(poolReloaded.pickPreTurnFailover(1, 'claude-sonnet-4-6')).toEqual({ kind: 'stay' });

    // 5) Signal (b) 命中（槽 3 刚完成一次 Claude 成功回合，即使无 cached-quota）→ 0 探测切 slot 3
    poolReloaded.markSlotChannelHealthy(3, 'claude-sonnet-4-6');
    // 槽 3 需能支持 Pro（给 catalog 支持）
    rememberAntigravityCatalog([{ slug: 'claude-sonnet-4-6', efforts: ['high'] }], antigravityCatalogKeyForSlot(join(rootLow, 'fake-agy.cjs'), 3));
    expect(poolReloaded.pickPreTurnFailover(1, 'claude-sonnet-4-6', { sessionId: 's-pre2' })).toEqual({
      kind: 'switch',
      fromSlot: 1,
      toSlot: 3,
      reason: 'recent-healthy',
    });

    // 6) 全池任意非登出隔离槽 restricted → 403 熔断返回 stay
    poolReloaded.markRestricted(2);
    expect(poolReloaded.pickPreTurnFailover(1, 'claude-sonnet-4-6', { sessionId: 's-pre3' })).toEqual({ kind: 'stay' });
  });

  it('Kimi 审核回归：生命周期首个 await 前同步失效、同 proTag 不同模型隔离、单窗重置不放行低余量窗、6 路全过载均衡与 model-unavailable 单次源探', async () => {
    // 1) A-P1-1：不 await login / logout / removeSlot（首个 await 挂起期间）同步调用 pickPreTurnFailover 不得切入变更中槽位
    const root1 = makeRoot();
    seedCredentials(root1, 2);
    seedCredentials(root1, 3);
    seedCredentials(root1, 4);
    const clock1 = { now: 1_000_000 };
    let releaseProbe2!: () => void;
    let releaseProbe3!: () => void;
    let releaseProbe4!: () => void;
    const gate2 = new Promise<void>((r) => { releaseProbe2 = r; });
    const gate3 = new Promise<void>((r) => { releaseProbe3 = r; });
    const gate4 = new Promise<void>((r) => { releaseProbe4 = r; });
    let blockProbes = false;
    seedState(root1, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2, 3, 4],
      accounts: {
        1: { cooldownUntil: clock1.now + 600_000, cooldowns: { gemini: clock1.now + 600_000 } },
      },
    });
    const pool1 = makePool(root1, async (acc) => {
      if (blockProbes) {
        if (acc.slot === 2) await gate2;
        if (acc.slot === 3) await gate3;
        if (acc.slot === 4) await gate4;
      }
      return quota(GEMINI_READY, clock1.now);
    }, () => clock1.now);
    await pool1.queryAccount(2, true);
    await pool1.queryAccount(3, true);
    await pool1.queryAccount(4, true);
    pool1.markSlotChannelHealthy(2, 'gemini-3-flash');
    pool1.markSlotChannelHealthy(3, 'gemini-3-flash');
    pool1.markSlotChannelHealthy(4, 'gemini-3-flash');

    // 启动在途 query 以让 cancelSlotUsage 产生真实异步挂起窗口，并在不 await 下触发 login(2) / logout(3) / removeSlot(4)
    blockProbes = true;
    void pool1.queryAccount(2, true);
    void pool1.queryAccount(3, true);
    void pool1.queryAccount(4, true);
    const pendingLogin2 = pool1.login(2).catch(() => undefined);
    const pendingLogout3 = pool1.logout(3);
    const pendingRemove4 = pool1.removeSlot(4);

    // 同步时刻（首个 await 尚未完成）三个槽位均已立即从 Pre-Turn 候选中剔除且健康信号已清
    expect(pool1.pickPreTurnFailover(1, 'gemini-3-flash')).toEqual({ kind: 'stay' });
    expect(pool1.isSlotUsable(3)).toBe(false);
    expect(pool1.isSlotUsable(4)).toBe(false);

    releaseProbe2();
    releaseProbe3();
    releaseProbe4();
    await Promise.all([pendingLogin2, pendingLogout3, pendingRemove4]);

    // 2) A-P1-2：同 channel、同 proTag（均为非 Pro Gemini）但不同模型（槽 2 对 modelB 不可用）并发 findFailover 不串选
    const root2 = makeRoot();
    seedCredentials(root2, 2);
    seedCredentials(root2, 3);
    const clock2 = { now: 2_000_000 };
    let releaseSlot1!: () => void;
    const slot1Gate = new Promise<void>((r) => { releaseSlot1 = r; });
    const pool2 = makePool(root2, async (acc) => {
      if (acc.slot === 1) {
        await slot1Gate;
        return quota(GEMINI_EMPTY, clock2.now);
      }
      return quota(GEMINI_READY, clock2.now);
    }, () => clock2.now);
    pool2.noteModelUnavailable(2, 'gemini-3.8-flash');
    const pModelA = pool2.findFailover(1, 'gemini-3-flash', { sessionId: 'sA' });
    const pModelB = pool2.findFailover(1, 'gemini-3.8-flash', { sessionId: 'sB' });
    await Promise.resolve();
    releaseSlot1();
    await expect(pModelA).resolves.toEqual({ kind: 'switch', slot: 2 });
    await expect(pModelB).resolves.toEqual({ kind: 'switch', slot: 3 });

    // 3) A-P1-3：gemini 5h <5% 未重置，但 weekly 或其他通道已过重置点 → 绝不误放行 recent-healthy
    const root3 = makeRoot();
    seedCredentials(root3, 2);
    const clock3 = { now: 3_000_000 };
    let slot2Windows: WindowInput[] = [
      ['gemini', '5h', 0.02, clock3.now + 600_000], // 仍未重置且 <5%
      ['gemini', 'weekly', 0.5, clock3.now + 10_000], // 即将跨过重置点
      ['thirdParty', '5h', 0.5, clock3.now + 10_000], // 其他通道也将跨过重置点
      ['thirdParty', 'weekly', 0.8, clock3.now + 600_000],
    ];
    seedState(root3, {
      version: 1,
      activeSlot: 1,
      accounts: {
        1: { cooldownUntil: clock3.now + 1_800_000, cooldowns: { gemini: clock3.now + 1_800_000 } },
      },
    });
    const pool3 = makePool(root3, async () => quota(slot2Windows, clock3.now), () => clock3.now);
    await pool3.queryAccount(2, true);
    clock3.now += 20_000; // weekly 与 thirdParty 5h 已跨过重置点，但 gemini 5h (2%) 仍未到重置时刻
    pool3.markSlotChannelHealthy(2, 'gemini-3-flash');
    expect(pool3.pickPreTurnFailover(1, 'gemini-3-flash')).toEqual({ kind: 'stay' });

    // 当 gemini 5h 自身也跨过重置时刻后，Signal (b) 才允许放行 recent-healthy
    clock3.now += 600_000;
    pool3.markSlotChannelHealthy(2, 'gemini-3-flash');
    expect(pool3.pickPreTurnFailover(1, 'gemini-3-flash')).toEqual({
      kind: 'switch',
      fromSlot: 1,
      toSlot: 2,
      reason: 'recent-healthy',
    });

    // 4) A-P1-4 + A-P2-2：6 路同 key 并发撞墙跨越软上限进入全过载时，合流 waiter 按实时 activeLoad 均衡为 3:3（且重复 activeSessions 自动去重）
    const root4 = makeRoot();
    seedCredentials(root4, 2);
    seedCredentials(root4, 3);
    const clock4 = { now: 4_000_000 };
    let release4!: () => void;
    const gate4Concurrent = new Promise<void>((r) => { release4 = r; });
    const queried4: number[] = [];
    const pool4 = makePool(root4, async (acc) => {
      queried4.push(acc.slot);
      if (acc.slot === 1) {
        await gate4Concurrent;
        return quota([
          ['gemini', '5h', 0, clock4.now + 600_000],
          ['gemini', 'weekly', 0, clock4.now + 900_000],
        ], clock4.now);
      }
      return quota(GEMINI_READY, clock4.now);
    }, () => clock4.now);
    await pool4.queryAccount(2, true);
    await pool4.queryAccount(3, true);
    queried4.length = 0;

    const sixCalls = ['s1', 's2', 's3', 's4', 's5', 's6'].map((sid) =>
      pool4.findFailover(1, 'gemini-3-flash', { sessionId: sid }),
    );
    await Promise.resolve();
    release4();
    const sixResults = await Promise.all(sixCalls);
    const countSlot2 = sixResults.filter((r) => r.kind === 'switch' && r.slot === 2).length;
    const countSlot3 = sixResults.filter((r) => r.kind === 'switch' && r.slot === 3).length;
    expect(countSlot2).toBe(3);
    expect(countSlot3).toBe(3);
    expect(queried4).toEqual([1]);

    // activeSessions 传入重复 sessionId 时去重不双计（若双计则槽 2 负载=2 触发过载让位给槽 3；去重后负载=1 未过载，保持热槽 2）
    clock4.now += 40_000; // 过 30s 租约窗
    expect(
      pool4.pickPreTurnFailover(1, 'gemini-3-flash', {
        sessionId: 's-caller',
        activeSessions: [
          { sessionId: 'dup-1', slot: 2, modelId: 'gemini-3-flash' },
          { sessionId: 'dup-1', slot: 2, modelId: 'gemini-3-flash' },
        ],
      }),
    ).toEqual({
      kind: 'switch',
      fromSlot: 1,
      toSlot: 2,
      reason: 'cached-quota',
    });

    // 5) A-P2-1：reason: 'model-unavailable' 下并发溢流重选时，源槽仅探测 1 次
    const root5 = makeRoot();
    seedCredentials(root5, 2);
    seedCredentials(root5, 3);
    const clock5 = { now: 5_000_000 };
    let release5!: () => void;
    let block5 = true;
    const gate5 = new Promise<void>((r) => { release5 = r; });
    const queried5: number[] = [];
    const pool5 = makePool(root5, async (acc) => {
      queried5.push(acc.slot);
      if (acc.slot === 1 && block5) await gate5;
      return quota([
        ...GEMINI_READY,
        ['thirdParty', '5h', 1, clock5.now + 60_000],
        ['thirdParty', 'weekly', 1, clock5.now + 90_000],
      ], clock5.now);
    }, () => clock5.now);
    // 槽 2 已缓存，槽 3 未缓存（需溢流重探槽 3）
    await pool5.queryAccount(2, true);
    queried5.length = 0;

    const muCalls = ['m1', 'm2', 'm3'].map((sid) =>
      pool5.findFailover(1, 'claude-sonnet-4-6', { reason: 'model-unavailable', sessionId: sid }),
    );
    await Promise.resolve();
    block5 = false;
    release5();
    const muResults = await Promise.all(muCalls);
    expect(muResults).toEqual([
      { kind: 'switch', slot: 2 },
      { kind: 'switch', slot: 2 },
      { kind: 'switch', slot: 3 },
    ]);
    // 源槽 1 仅在首轮探测 1 次，第 3 路溢流探测槽 3 时不再重复探测源槽 1
    expect(queried5.filter((s) => s === 1)).toHaveLength(1);
  });

  it('pickBalancedSlot 按活跃负载与开局租约将并发赛马/XAgent 分摊到健康多槽，并尊重冷却/低余量/熔断与空闲亲和', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    seedState(root, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });
    const clock = { now: 10_000 };
    let slot3Fraction = 0.15;
    const pool = makePool(
      root,
      async (acc) => {
        if (acc.slot === 3) {
          return quota([
            ['gemini', '5h', slot3Fraction, clock.now + 600_000],
            ['gemini', 'weekly', 0.8, clock.now + 900_000],
            ['thirdParty', '5h', 0.9, clock.now + 600_000],
            ['thirdParty', 'weekly', 0.9, clock.now + 900_000],
          ], clock.now);
        }
        return quota([
          ...GEMINI_READY,
          ['thirdParty', '5h', 1, clock.now + 600_000],
          ['thirdParty', 'weekly', 1, clock.now + 900_000],
        ], clock.now);
      },
      () => clock.now,
    );
    await pool.queryAll(true);

    // 1) 槽 3 余量偏低（15% < 25%）排在健康满额槽 1/2 之后；前 2 路借助开局租约分摊到 1/2，第 3 路优先留在健康槽 1 而非压低余量槽 3
    const s1 = pool.pickBalancedSlot({ sessionId: 'race-a', modelId: 'gemini-4-hydrogen', preferredSlot: 1 });
    const s2 = pool.pickBalancedSlot({ sessionId: 'race-b', modelId: 'gemini-4-hydrogen', preferredSlot: 1 });
    const s3 = pool.pickBalancedSlot({ sessionId: 'race-c', modelId: 'gemini-4-hydrogen', preferredSlot: 1 });
    expect([s1, s2, s3]).toEqual([1, 2, 1]);

    // 2) 当 3 个槽均健康（槽 3 恢复到 80%）且旧租约过期后，3 路并发自动铺满 [1, 2, 3]
    clock.now += 35_000;
    slot3Fraction = 0.8;
    await pool.queryAccount(3, true);
    const h1 = pool.pickBalancedSlot({ sessionId: 'race-h1', modelId: 'gemini-4-hydrogen', preferredSlot: 1 });
    const h2 = pool.pickBalancedSlot({ sessionId: 'race-h2', modelId: 'gemini-4-hydrogen', preferredSlot: 1 });
    const h3 = pool.pickBalancedSlot({ sessionId: 'race-h3', modelId: 'gemini-4-hydrogen', preferredSlot: 1 });
    expect([h1, h2, h3]).toEqual([1, 2, 3]);

    // 3) 过租约窗后，传入活跃会话负载：槽 1 正在跑父会话，槽 2 刚疑似限额，则新子会话落到健康的槽 3
    clock.now += 35_000;
    pool.noteQuotaSuspect(2, 'gemini-4-hydrogen');
    const pickedWithSuspect = pool.pickBalancedSlot({
      sessionId: 'xagent-1',
      modelId: 'gemini-4-hydrogen',
      preferredSlot: 1,
      activeSessions: [{ sessionId: 'parent-1', slot: 1, modelId: 'gemini-4-hydrogen' }],
    });
    expect(pickedWithSuspect).toBe(3);

    // 4) 403 受限熔断：任一槽受限时直接返回 undefined
    pool.markRestricted(2);
    expect(pool.pickBalancedSlot({ sessionId: 'race-d', modelId: 'gemini-4-hydrogen' })).toBeUndefined();
  });

  it('pickBalancedSlot 在空/未知 modelId 下仍按开局租约与冷却分槽、计数未知模型活跃会话，且单健康槽超软上限后溢出到低余量槽', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    seedState(root, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });
    const clock = { now: 20_000 };
    const pool = makePool(
      root,
      async (acc) => {
        if (acc.slot === 2) {
          return quota([
            ['gemini', '5h', 0.2, clock.now + 600_000],
            ['gemini', 'weekly', 0.8, clock.now + 900_000],
            ['thirdParty', '5h', 0.9, clock.now + 600_000],
            ['thirdParty', 'weekly', 0.9, clock.now + 900_000],
          ], clock.now);
        }
        if (acc.slot === 3) {
          return quota([
            ['gemini', '5h', 0, clock.now + 600_000],
            ['gemini', 'weekly', 0, clock.now + 900_000],
            ['thirdParty', '5h', 0, clock.now + 600_000],
            ['thirdParty', 'weekly', 0, clock.now + 900_000],
          ], clock.now);
        }
        return quota([
          ...GEMINI_READY,
          ['thirdParty', '5h', 1, clock.now + 600_000],
          ['thirdParty', 'weekly', 1, clock.now + 900_000],
        ], clock.now);
      },
      () => clock.now,
    );
    await pool.queryAll(true);

    // 1) 槽 3 全通道耗尽被跳过；槽 1 健康（软上限 2）+ 槽 2 低余量（20% < 25%）：
    // 前两路先用健康槽 1，第 3 路槽 1 满软上限后自动溢出到空闲低余量槽 2（不再无限堆爆单槽）
    const o1 = pool.pickBalancedSlot({ sessionId: 'ov-1', modelId: 'gemini-4-hydrogen', preferredSlot: 1 });
    const o2 = pool.pickBalancedSlot({ sessionId: 'ov-2', modelId: 'gemini-4-hydrogen', preferredSlot: 1 });
    const o3 = pool.pickBalancedSlot({ sessionId: 'ov-3', modelId: 'gemini-4-hydrogen', preferredSlot: 1 });
    expect([o1, o2, o3]).toEqual([1, 1, 2]);

    // 2) 过租约窗后：空 modelId（未知通道）依然跳过全通道耗尽的槽 3，并借助未知通道开局租约将并发分散到 [1, 2]
    clock.now += 35_000;
    const u1 = pool.pickBalancedSlot({ sessionId: 'unk-1', modelId: '' });
    const u2 = pool.pickBalancedSlot({ sessionId: 'unk-2', modelId: '' });
    expect([u1, u2]).toEqual([1, 2]);

    // 3) 过租约窗后：槽 1 上有跑默认空模型（modelId:''）的活跃会话，此时已知模型 gemini-4-hydrogen 也能看见槽 1 负载并避开
    const rootMix = makeRoot();
    seedCredentials(rootMix, 2);
    seedState(rootMix, { version: 1, activeSlot: 1, slots: [1, 2], accounts: {} });
    const poolMix = makePool(rootMix, async () => quota(GEMINI_READY, clock.now), () => clock.now);
    const picked = poolMix.pickBalancedSlot({
      sessionId: 'child-known',
      modelId: 'gemini-3.8-flash-low',
      preferredSlot: 1,
      activeSessions: [{ sessionId: 'parent-default', slot: 1, modelId: '' }],
    });
    expect(picked).toBe(2);
  });

  it('能力机会成本 + 官方 tier 自动调度（零模型名硬编码）：Hydrogen 先 Trial Pro → Ultra → Paid Pro → Free 严格垫底，高阶模型优先 Ultra 再 Paid Pro', async () => {
    const root = makeRoot();
    const cliPath = join(root, 'fake-agy-fleet.cjs');
    // 槽 1 = 源槽(耗尽), 槽 2 = Paid Pro(11 模型), 槽 3 = Ultra(11 模型), 槽 4 = Trial Pro(5 模型), 槽 5 = Trial Pro(5 模型), 槽 6 = Free(2 模型)
    for (const s of [2, 3, 4, 5, 6]) seedCredentials(root, s);
    seedState(root, { version: 1, activeSlot: 1, slots: [1, 2, 3, 4, 5, 6], accounts: {} });

    const fullCatalog = [
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-argon',
      'gemini-4-hydrogen',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-argon',
      'gemini-3.8-flash',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'gpt-oss-120b-medium',
    ].map((slug) => ({ slug, efforts: ['high'] }));
    const trialCatalog = [
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'claude-sonnet-4-6',
      'claude-opus-4-6-thinking',
      'gpt-oss-120b-medium',
    ].map((slug) => ({ slug, efforts: ['high'] }));
    const freeCatalog = ['gemini-4-hydrogen', 'gemini-3.8-flash'].map((slug) => ({ slug, efforts: ['high'] }));

    rememberAntigravityCatalog(fullCatalog, antigravityCatalogKeyForSlot(cliPath, 2), '1.5.18', { id: 'g1-pro-tier', name: 'Google AI Pro' });
    rememberAntigravityCatalog(fullCatalog, antigravityCatalogKeyForSlot(cliPath, 3), '1.5.18', { id: 'g1-ultra-tier', name: 'Google AI Ultra' });
    rememberAntigravityCatalog(trialCatalog, antigravityCatalogKeyForSlot(cliPath, 4), '1.5.18', { id: 'g1-pro-tier', name: 'Google AI Pro' });
    rememberAntigravityCatalog(trialCatalog, antigravityCatalogKeyForSlot(cliPath, 5), '1.5.18', { id: 'g1-pro-tier', name: 'Google AI Pro' });
    rememberAntigravityCatalog(freeCatalog, antigravityCatalogKeyForSlot(cliPath, 6), '1.5.18', { id: 'free-tier', name: 'Google AI Free' });

    const clock = { now: 100_000 };
    const exhaustedSlots = new Set<number>([1]);
    const pool = new AntigravityAccountPool({
      rootDir: root,
      cliPath,
      isolatedCredentialsSupported: true,
      now: () => clock.now,
      queryUsage: async (acc) => {
        if (exhaustedSlots.has(acc.slot)) {
          return quota([
            ['gemini', '5h', 0, clock.now + 600_000],
            ['gemini', 'weekly', 0, clock.now + 900_000],
            ['thirdParty', '5h', 0, clock.now + 600_000],
            ['thirdParty', 'weekly', 0, clock.now + 900_000],
          ], clock.now);
        }
        if (acc.slot === 6) {
          return quota([['gemini', '5h', 0.9, clock.now + 600_000], ['gemini', 'weekly', 0.9, clock.now + 900_000]], clock.now);
        }
        return quota([
          ['gemini', '5h', 0.9, clock.now + 600_000],
          ['gemini', 'weekly', 0.9, clock.now + 900_000],
          ['thirdParty', '5h', 0.9, clock.now + 600_000],
          ['thirdParty', 'weekly', 0.9, clock.now + 900_000],
        ], clock.now);
      },
    });
    pools.push(pool);
    await pool.queryAll(true);

    // 1) 跑 gemini-4-hydrogen：优先消耗 Trial Pro（槽 4 / 槽 5），保护 Paid Pro（槽 2）与 Ultra（槽 3）
    await expect(pool.findFailover(1, 'gemini-4-hydrogen')).resolves.toEqual({ kind: 'switch', slot: 4 });
    // 并发分槽同样先在 Trial Pro 4/5 之间摊开，不惊动 Pro/Ultra/Free
    const b1 = pool.pickBalancedSlot({ sessionId: 'b1', modelId: 'gemini-4-hydrogen' });
    const b2 = pool.pickBalancedSlot({ sessionId: 'b2', modelId: 'gemini-4-hydrogen' });
    expect(new Set([b1, b2])).toEqual(new Set([4, 5]));

    // 2) 跑 gemini-4-neon 与 claude-opus-5-5：目录自动排除 Trial Pro(4/5) 与 Free(6)，Ultra(3) 优先于 Paid Pro(2)
    await expect(pool.findFailover(1, 'gemini-4-neon')).resolves.toEqual({ kind: 'switch', slot: 3 });
    await expect(pool.findFailover(1, 'claude-opus-5-5')).resolves.toEqual({ kind: 'switch', slot: 3 });

    // 3) 跑 claude-opus-4-6-thinking：目录自动排除 Paid Pro(2)/Ultra(3)/Free(6)，只选 Trial Pro(4)
    await expect(pool.findFailover(1, 'claude-opus-4-6-thinking')).resolves.toEqual({ kind: 'switch', slot: 4 });

    // 4) Trial Pro(4/5) 全耗尽后，跑 gemini-4-hydrogen：Ultra(3) 优先于 Paid Pro(2)
    exhaustedSlots.add(4);
    exhaustedSlots.add(5);
    clock.now += 60_000;
    await pool.queryAccount(4, true);
    await pool.queryAccount(5, true);
    await expect(pool.findFailover(1, 'gemini-4-hydrogen')).resolves.toEqual({ kind: 'switch', slot: 3 });

    // 5) 过 30s 租约窗后：即使 Ultra(3) 与 Paid Pro(2) 都已并发过载（各 2 路），仍优先 Ultra 且绝不溢出到空闲 Free(6)
    clock.now += 35_000;
    const overloadedRes = await pool.findFailover(1, 'gemini-4-hydrogen', {
      sessionId: 's-over',
      activeSessions: [
        { sessionId: 'u1', slot: 3, modelId: 'gemini-4-hydrogen' },
        { sessionId: 'u2', slot: 3, modelId: 'gemini-4-hydrogen' },
        { sessionId: 'p1', slot: 2, modelId: 'gemini-4-hydrogen' },
        { sessionId: 'p2', slot: 2, modelId: 'gemini-4-hydrogen' },
      ],
    });
    expect(overloadedRes).toEqual({ kind: 'switch', slot: 3 });

    // 6) Ultra(3) 耗尽 → 切 Paid Pro(2)；Paid Pro(2) 也耗尽 → 最后才兜底 Free(6)
    exhaustedSlots.add(3);
    clock.now += 60_000;
    await pool.queryAccount(3, true);
    await expect(pool.findFailover(1, 'gemini-4-hydrogen')).resolves.toEqual({ kind: 'switch', slot: 2 });

    exhaustedSlots.add(2);
    clock.now += 60_000;
    await pool.queryAccount(2, true);
    await expect(pool.findFailover(1, 'gemini-4-hydrogen')).resolves.toEqual({ kind: 'switch', slot: 6 });

    // 7) 虚构未来模型名（零硬编码）：仅槽 2/3 目录含 gemini-5-nova 时，照样精准淘汰 Trial/Free 并优先 Ultra(3)
    const futureFull = [...fullCatalog, { slug: 'gemini-5-nova', efforts: ['high'] }];
    rememberAntigravityCatalog(futureFull, antigravityCatalogKeyForSlot(cliPath, 2), '1.5.18', { id: 'g1-pro-tier' });
    rememberAntigravityCatalog(futureFull, antigravityCatalogKeyForSlot(cliPath, 3), '1.5.18', { id: 'g1-ultra-tier' });
    exhaustedSlots.delete(2);
    exhaustedSlots.delete(3);
    clock.now += 700_000;
    await pool.queryAll(true);
    await expect(pool.findFailover(1, 'gemini-5-nova')).resolves.toEqual({ kind: 'switch', slot: 3 });
  });

  it('冷启动无目录缓存时利用 /usage 分组模型数先用 Trial Pro，且 /usage 模型清单变更自动作废旧目录缓存', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    seedState(root, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });

    const modeFile = join(root, 'slot2-mode.txt');
    writeFileSync(modeFile, 'paid');
    const cliPath = join(root, 'fake-usage-agy.cjs');
    const script = `#!/usr/bin/env node
const fs = require('node:fs');
const home = process.env.GEMINI_HOME || '';
const isSlot2 = home.includes('slot-2');
const isSlot3 = home.includes('slot-3');
const slot2Mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const paidGemini = 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon), Gemini 3.8 Flash';
const trialGemini = 'Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash';
const paid3p = 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B';
const trial3p = 'Models within this group: Claude Sonnet 4.6, Claude Opus 4.6, GPT-OSS 120B';
let groups;
if (!isSlot2 && !isSlot3) {
  groups = [
    { name: 'Gemini Models', description: paidGemini, buckets: [{ window: '5h', remaining_fraction: 0 }, { window: 'weekly', remaining_fraction: 0 }] },
    { name: 'Claude and GPT models', description: paid3p, buckets: [{ window: '5h', remaining_fraction: 0 }, { window: 'weekly', remaining_fraction: 0 }] },
  ];
} else if (isSlot2) {
  const gemDesc = slot2Mode === 'paid' ? paidGemini : trialGemini;
  const tpDesc = slot2Mode === 'paid' ? paid3p : trial3p;
  groups = [
    { name: 'Gemini Models', description: gemDesc, buckets: [{ window: '5h', remaining_fraction: 0.9 }, { window: 'weekly', remaining_fraction: 0.9 }] },
    { name: 'Claude and GPT models', description: tpDesc, buckets: [{ window: '5h', remaining_fraction: 0.9 }, { window: 'weekly', remaining_fraction: 0.9 }] },
  ];
} else {
  groups = [
    { name: 'Gemini Models', description: trialGemini, buckets: [{ window: '5h', remaining_fraction: 0.9 }, { window: 'weekly', remaining_fraction: 0.9 }] },
    { name: 'Claude and GPT models', description: trial3p, buckets: [{ window: '5h', remaining_fraction: 0.9 }, { window: 'weekly', remaining_fraction: 0.9 }] },
  ];
}
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`;
    writeFileSync(cliPath, script);
    chmodSync(cliPath, 0o755);

    const clock = { now: 200_000 };
    const pool = new AntigravityAccountPool({
      rootDir: root,
      cliPath,
      isolatedCredentialsSupported: true,
      now: () => clock.now,
    });
    pools.push(pool);

    // 1) 未经过任何 ACP 目录探测：仅凭真实 /usage 的 groups[].description 模型计数（槽 3 = 2 模型 vs 槽 2 = 8 模型）优先选槽 3
    await pool.queryAll(true);
    await expect(pool.findFailover(1, 'gemini-4-hydrogen')).resolves.toEqual({ kind: 'switch', slot: 3 });

    // 2) 为槽 2 写入旧目录缓存；只要 /usage 模型签名未变，缓存保留；一旦 /usage 清单变更，旧目录自动作废
    const slot2Key = antigravityCatalogKeyForSlot(cliPath, 2);
    rememberAntigravityCatalog([{ slug: 'gemini-4-neon', efforts: ['high'] }], slot2Key, '1.5.18', { id: 'g1-pro-tier' });
    clock.now += 60_000;
    await pool.queryAccount(2, true);
    expect(getAntigravityCatalog(slot2Key)?.models.map((m) => m.slug)).toEqual(['gemini-4-neon']);

    writeFileSync(modeFile, 'trial');
    clock.now += 60_000;
    await pool.queryAccount(2, true);
    expect(getAntigravityCatalog(slot2Key)).toBeUndefined();

    // 3) 冷重启后从 quota-cache.json 恢复 usageMeta：
    //    - 30m 缓存窗内无需再探即可继续优先 Trial Pro（槽 3）
    //    - 离线期间权限变更后首次 /usage 即可识别签名变动并失效旧目录缓存
    const poolRestarted = new AntigravityAccountPool({
      rootDir: root,
      cliPath,
      isolatedCredentialsSupported: true,
      now: () => clock.now,
    });
    pools.push(poolRestarted);
    rememberAntigravityCatalog([{ slug: 'gemini-4-hydrogen', efforts: ['high'] }], slot2Key, '1.5.18');
    writeFileSync(modeFile, 'paid'); // 离线恢复 Paid Pro
    clock.now += 60_000;
    await poolRestarted.queryAccount(2, true);
    expect(getAntigravityCatalog(slot2Key)).toBeUndefined();
  });

  it('审核回归：周窗 Free 兜底与切出、降级 Free 槽不封死 hydrogen、Pre-turn/合流/均衡严守 Free 垫底、冷 Trial Pro 不压过已确认 Ultra、全过载均衡分流', async () => {
    // 1) 周窗 Free（无 5h 桶、仅 gemini:weekly）：非 Free 全耗尽时可正常兜底切入；该 Free 槽周窗归零时可正常切出；
    //    且从 Pro 降级为周窗 Free 后仍可跑 gemini-4-hydrogen，真耗尽时设冷却而非污染黑名单
    const root1 = makeRoot();
    seedCredentials(root1, 2);
    seedCredentials(root1, 3);
    seedState(root1, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });
    const clock1 = { now: 500_000 };
    let slot2Mode: 'pro' | 'weekly-free' | 'weekly-free-empty' = 'pro';
    let slot3Exhausted = true;
    const pool1 = makePool(
      root1,
      async (acc) => {
        if (acc.slot === 1) {
          return quota([
            ['gemini', '5h', 0, clock1.now + 600_000],
            ['gemini', 'weekly', 0, clock1.now + 900_000],
          ], clock1.now);
        }
        if (acc.slot === 2) {
          if (slot2Mode === 'pro') {
            return quota([
              ['gemini', '5h', 0.9, clock1.now + 600_000],
              ['gemini', 'weekly', 0.9, clock1.now + 900_000],
              ['thirdParty', '5h', 0.9, clock1.now + 600_000],
              ['thirdParty', 'weekly', 0.9, clock1.now + 900_000],
            ], clock1.now);
          }
          return quota(
            [['gemini', 'weekly', slot2Mode === 'weekly-free' ? 0.8 : 0, clock1.now + 3_600_000]],
            clock1.now,
          );
        }
        return quota(
          slot3Exhausted
            ? [
                ['gemini', '5h', 0, clock1.now + 600_000],
                ['gemini', 'weekly', 0, clock1.now + 900_000],
                ['thirdParty', '5h', 0.9, clock1.now + 600_000],
                ['thirdParty', 'weekly', 0.9, clock1.now + 900_000],
              ]
            : [
                ['gemini', '5h', 0.9, clock1.now + 600_000],
                ['gemini', 'weekly', 0.9, clock1.now + 900_000],
                ['thirdParty', '5h', 0.9, clock1.now + 600_000],
                ['thirdParty', 'weekly', 0.9, clock1.now + 900_000],
              ],
          clock1.now,
        );
      },
      () => clock1.now,
    );
    await pool1.queryAccount(2, true); // 确认曾为 Pro
    slot2Mode = 'weekly-free';
    clock1.now += 61_000;
    await pool1.queryAccount(2, true); // Pro 降级为周窗 Free
    await pool1.queryAccount(3, true); // 槽 3 耗尽

    // 非 Free 槽 3 已耗尽，降级后的周窗 Free 槽 2 仍能作为 gemini-4-hydrogen 兜底被选中（不返回 candidates-unconfirmed，也不被旧硬编码封死）
    await expect(pool1.findFailover(1, 'gemini-4-hydrogen')).resolves.toEqual({ kind: 'switch', slot: 2 });

    // 槽 2 周窗 Free 真耗尽，且槽 3 冷却过期并恢复可用：可正常从周窗 Free 槽 2 切出到槽 3，并给槽 2 设冷却而非拉黑 gemini-4-hydrogen
    slot2Mode = 'weekly-free-empty';
    slot3Exhausted = false;
    clock1.now += 950_000;
    await expect(pool1.findFailover(2, 'gemini-4-hydrogen')).resolves.toEqual({ kind: 'switch', slot: 3 });
    // 槽 2 仅记冷却而不写入 unavailableModels；为其写入含 hydrogen 的真实目录后，isSlotModelUnavailable 为 false
    rememberAntigravityCatalog(
      [{ slug: 'gemini-4-hydrogen', efforts: ['high'] }],
      antigravityCatalogKeyForSlot(join(root1, 'fake-agy.cjs'), 2),
    );
    expect(pool1.isSlotModelUnavailable(2, 'gemini-4-hydrogen')).toBe(false);

    // 2) Pre-turn 与 pickBalancedSlot 严守 Free 垫底：
    //    - 槽 2（Paid Pro）未命中 5m 快切但正在跑 2 路并发（overloaded）或处于 60s 疑似窗或 `/usage` 瞬时 error
    //    - 槽 3（Free）有 5m 新鲜可用缓存
    //    → Pre-turn 必须返回 stay（交由实时探测唤醒非 Free 槽 2），pickBalancedSlot 必须选非 Free 槽 2 而非 Free 槽 3
    const root2 = makeRoot();
    seedCredentials(root2, 2);
    seedCredentials(root2, 3);
    const clock2 = { now: 800_000 };
    seedState(root2, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2, 3],
      accounts: { 1: { cooldownUntil: clock2.now + 1_800_000, cooldowns: { gemini: clock2.now + 1_800_000 } } },
    });
    let failSlot2 = false;
    const pool2 = makePool(
      root2,
      async (acc) => {
        if (acc.slot === 2) {
          if (failSlot2) throw new Error('transient network timeout');
          return quota([
            ['gemini', '5h', 0.9, clock2.now + 600_000],
            ['gemini', 'weekly', 0.9, clock2.now + 900_000],
            ['thirdParty', '5h', 0.9, clock2.now + 600_000],
            ['thirdParty', 'weekly', 0.9, clock2.now + 900_000],
          ], clock2.now);
        }
        return quota([['gemini', 'weekly', 0.9, clock2.now + 900_000]], clock2.now);
      },
      () => clock2.now,
    );
    await pool2.queryAccount(2, true);
    clock2.now += 6 * 60_000; // 槽 2 超 5m 快切窗，但仍在 30m 已知 Pro 内
    await pool2.queryAccount(3, true); // Free 槽 3 命中 5m 新鲜缓存
    // 槽 2 满并发过载 + 疑似窗时，Pre-turn 绝不抢先切入 Free 槽 3
    pool2.noteQuotaSuspect(2, 'gemini-4-hydrogen');
    expect(
      pool2.pickPreTurnFailover(1, 'gemini-4-hydrogen', {
        sessionId: 's-pre-nofree',
        activeSessions: [
          { sessionId: 'a1', slot: 2, modelId: 'gemini-4-hydrogen' },
          { sessionId: 'a2', slot: 2, modelId: 'gemini-4-hydrogen' },
        ],
      }),
    ).toEqual({ kind: 'stay' });

    // 槽 2 发生一次瞬时 /usage 报错（status === 'error'）：pickBalancedSlot 仍优先非 Free 槽 2 而非 Free 槽 3
    clock2.now += 65_000; // 过疑似窗
    failSlot2 = true;
    await pool2.queryAccount(2, true);
    expect(pool2.pickBalancedSlot({ sessionId: 'bal-err', modelId: 'gemini-4-hydrogen' })).toBe(2);

    // 3) 冷 Trial Pro（仅 /usage 描述）vs 已确认目录 Ultra（槽 2）：
    //    跑 gemini-4-neon 直接命中已确认 Ultra（绝不先撞未探 Trial Pro），跑 gemini-4-hydrogen 命中 Trial Pro（2 < 8）
    const root3 = makeRoot();
    seedCredentials(root3, 2);
    seedCredentials(root3, 3);
    seedState(root3, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });
    const cli3 = join(root3, 'fake-cold-trial.cjs');
    const script3 = `#!/usr/bin/env node
const home = process.env.GEMINI_HOME || '';
const isSlot2 = home.includes('slot-2');
const isSlot3 = home.includes('slot-3');
const paidGem = 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Gemini 3.8 Flash';
const trialGem = 'Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash';
const paid3p = 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5';
const trial3p = 'Models within this group: Claude Sonnet 4.6, Claude Opus 4.6';
const groups = (!isSlot2 && !isSlot3)
  ? [
      { name: 'Gemini Models', description: paidGem, buckets: [{ window: '5h', remaining_fraction: 0 }, { window: 'weekly', remaining_fraction: 0 }] },
      { name: 'Claude and GPT models', description: paid3p, buckets: [{ window: '5h', remaining_fraction: 0 }, { window: 'weekly', remaining_fraction: 0 }] },
    ]
  : isSlot2
    ? [
        { name: 'Gemini Models', description: paidGem, buckets: [{ window: '5h', remaining_fraction: 0.9 }, { window: 'weekly', remaining_fraction: 0.9 }] },
        { name: 'Claude and GPT models', description: paid3p, buckets: [{ window: '5h', remaining_fraction: 0.9 }, { window: 'weekly', remaining_fraction: 0.9 }] },
      ]
    : [
        { name: 'Gemini Models', description: trialGem, buckets: [{ window: '5h', remaining_fraction: 0.9 }, { window: 'weekly', remaining_fraction: 0.9 }] },
        { name: 'Claude and GPT models', description: trial3p, buckets: [{ window: '5h', remaining_fraction: 0.9 }, { window: 'weekly', remaining_fraction: 0.9 }] },
      ];
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`;
    writeFileSync(cli3, script3);
    chmodSync(cli3, 0o755);
    const clock3 = { now: 900_000 };
    rememberAntigravityCatalog(
      ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'claude-opus-5-5', 'claude-sonnet-5-5'].map(
        (slug) => ({ slug, efforts: ['high'] }),
      ),
      antigravityCatalogKeyForSlot(cli3, 2),
      '1.5.18',
      { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
    );
    const pool3 = new AntigravityAccountPool({
      rootDir: root3,
      cliPath: cli3,
      isolatedCredentialsSupported: true,
      now: () => clock3.now,
    });
    pools.push(pool3);
    await pool3.queryAll(true);
    await expect(pool3.findFailover(1, 'gemini-4-neon')).resolves.toEqual({ kind: 'switch', slot: 2 });
    await expect(pool3.findFailover(1, 'claude-opus-5-5')).resolves.toEqual({ kind: 'switch', slot: 2 });
    await expect(pool3.findFailover(1, 'gemini-4-hydrogen')).resolves.toEqual({ kind: 'switch', slot: 3 });

    // 4) 全非 Free 槽过载时按 activeLoad 均衡（Ultra 3 路 vs Paid Pro 2 路 → 新请求分流到 Paid Pro，不无限堆爆 Ultra）
    const root4 = makeRoot();
    seedCredentials(root4, 2);
    seedCredentials(root4, 3);
    seedState(root4, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });
    const cli4 = join(root4, 'fake-overload-balance.cjs');
    const full = ['gemini-4-neon', 'gemini-4-hydrogen'].map((slug) => ({ slug, efforts: ['high'] }));
    rememberAntigravityCatalog(full, antigravityCatalogKeyForSlot(cli4, 2), '1.5.18', { id: 'g1-pro-tier' });
    rememberAntigravityCatalog(full, antigravityCatalogKeyForSlot(cli4, 3), '1.5.18', { id: 'g1-ultra-tier' });
    const clock4 = { now: 950_000 };
    const pool4 = new AntigravityAccountPool({
      rootDir: root4,
      cliPath: cli4,
      isolatedCredentialsSupported: true,
      now: () => clock4.now,
      queryUsage: async (acc) =>
        acc.slot === 1
          ? quota([['gemini', '5h', 0, clock4.now + 600_000], ['gemini', 'weekly', 0, clock4.now + 900_000]], clock4.now)
          : quota([
              ['gemini', '5h', 0.9, clock4.now + 600_000],
              ['gemini', 'weekly', 0.9, clock4.now + 900_000],
              ['thirdParty', '5h', 0.9, clock4.now + 600_000],
              ['thirdParty', 'weekly', 0.9, clock4.now + 900_000],
            ], clock4.now),
    });
    pools.push(pool4);
    await pool4.queryAll(true);
    const overPicked = pool4.pickBalancedSlot({
      sessionId: 's-over-balance',
      modelId: 'gemini-4-neon',
      activeSessions: [
        { sessionId: 'u1', slot: 3, modelId: 'gemini-4-neon' },
        { sessionId: 'u2', slot: 3, modelId: 'gemini-4-neon' },
        { sessionId: 'u3', slot: 3, modelId: 'gemini-4-neon' },
        { sessionId: 'p1', slot: 2, modelId: 'gemini-4-neon' },
        { sessionId: 'p2', slot: 2, modelId: 'gemini-4-neon' },
      ],
    });
    expect(overPicked).toBe(2);
  });
});

describe('AntigravityAccountPool (English localization)', () => {
  afterEach(() => {
    setMainLang('zh');
  });

  it('pool closed / shared credentials / removeSlot / timeout / resolveSessionAccount emit English messages when mainLang=en', async () => {
    setMainLang('en');
    const root = makeRoot();
    const sharedPool = new AntigravityAccountPool({
      rootDir: root,
      cliPath: '/nonexistent/agy',
      isolatedCredentialsSupported: false,
    });
    pools.push(sharedPool);

    expect(() => sharedPool.addSlot()).toThrow(
      'agy currently uses shared system credentials; adding isolated account slots is not supported',
    );
    await expect(sharedPool.removeSlot(2)).rejects.toThrow(
      'agy currently uses shared system credentials; removing backup slots is not supported',
    );
    expect(() => sharedPool.setActiveSlot(2)).toThrow(
      'agy currently uses shared system credentials; backup slot is not a verified isolated account',
    );
    await expect(sharedPool.login(2)).rejects.toThrow(
      'blocked to prevent cross-account contamination',
    );
    await expect(sharedPool.queryAccount(2)).resolves.toMatchObject({
      status: 'unverified',
      error: 'agy currently uses shared system credentials; this slot is not a verified isolated account',
    });

    const isolatedPool = new AntigravityAccountPool({
      rootDir: makeRoot(),
      cliPath: '/nonexistent/agy',
      isolatedCredentialsSupported: true,
    });
    pools.push(isolatedPool);

    await expect(isolatedPool.removeSlot(1)).rejects.toThrow('Default account slot 1 cannot be removed');
    await expect(isolatedPool.logout(1)).rejects.toThrow(
      'Default profile is managed by agy directly; in-app logout is not supported',
    );
    const sessionRoot = makeRoot();
    seedState(sessionRoot, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2],
      accounts: { 1: { restrictedAt: Date.now() } },
    });
    await disposeAntigravityAccountPool();
    try {
      expect(() =>
        resolveAntigravitySessionAccount({
          rootDir: sessionRoot,
          cliPath: '/nonexistent/agy',
          slot: 2,
          modelId: 'gemini-4-hydrogen',
          isolatedCredentialsSupported: true,
        }),
      ).toThrow('Antigravity account slot 2 is unavailable or was removed, and no other usable accounts are available');
    } finally {
      await disposeAntigravityAccountPool();
    }

    await isolatedPool.dispose();
    expect(() => isolatedPool.addSlot()).toThrow('Account pool is closed');
    await expect(isolatedPool.queryAccount(1)).resolves.toMatchObject({
      status: 'error',
      error: 'Account pool is closed',
    });
  });

  it('resolveAntigravitySessionAccount 在未显式绑槽且默认活跃账号不支持总集所选模型时，按模型能力自动调度到支持槽', async () => {
    const sessionRoot = makeRoot();
    const cliPath = '/nonexistent/agy-model-route';
    seedCredentials(sessionRoot, 2);
    seedState(sessionRoot, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2],
      accounts: {},
    });
    rememberAntigravityCatalog(
      [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'] }],
      antigravityCatalogKeyForSlot(cliPath, 1),
    );
    rememberAntigravityCatalog(
      [
        { slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'] },
        { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] },
      ],
      antigravityCatalogKeyForSlot(cliPath, 2),
    );
    await disposeAntigravityAccountPool();
    try {
      // 1) 默认活跃槽 1 支持 gemini-3-flash → 尊重默认槽 1
      const sameSlot = resolveAntigravitySessionAccount({
        rootDir: sessionRoot,
        cliPath,
        modelId: 'gemini-3-flash',
        isolatedCredentialsSupported: true,
      });
      expect(sameSlot.account.slot).toBe(1);

      // 2) 总集里选了仅槽 2 支持的 claude-opus-4-6 → 自动调度到槽 2
      const routed = resolveAntigravitySessionAccount({
        rootDir: sessionRoot,
        cliPath,
        modelId: 'claude-opus-4-6',
        isolatedCredentialsSupported: true,
      });
      expect(routed.account.slot).toBe(2);

      // 3) 全池均明确不支持的模型 → 保底沿用 activeSlot 1，不无谓跳槽
      const unsupportedEverywhere = resolveAntigravitySessionAccount({
        rootDir: sessionRoot,
        cliPath,
        modelId: 'nonexistent-ultra-model',
        isolatedCredentialsSupported: true,
      });
      expect(unsupportedEverywhere.account.slot).toBe(1);
    } finally {
      forgetAntigravityCatalog(antigravityCatalogKeyForSlot(cliPath, 1));
      forgetAntigravityCatalog(antigravityCatalogKeyForSlot(cliPath, 2));
      await disposeAntigravityAccountPool();
    }
  });

  it('resolveAntigravitySessionAccount 三态活跃槽判定与 403/ToS 全池熔断保护', async () => {
    const cliPath = '/nonexistent/agy-three-state-route';
    const k1 = antigravityCatalogKeyForSlot(cliPath, 1);
    const k2 = antigravityCatalogKeyForSlot(cliPath, 2);

    // 场景 A：活跃槽 1 无缓存目录（unknown），备用槽 2 缓存明确支持 claude-opus-4-6（yes）→ 路由到槽 2；
    // 全池均无缓存（unknown）时保留活跃槽 1，不盲切。
    const rootA = makeRoot();
    seedCredentials(rootA, 2);
    seedState(rootA, { version: 1, activeSlot: 1, slots: [1, 2], accounts: {} });
    await disposeAntigravityAccountPool();
    try {
      const bothUnknown = resolveAntigravitySessionAccount({
        rootDir: rootA,
        cliPath,
        modelId: 'claude-opus-4-6',
        isolatedCredentialsSupported: true,
      });
      expect(bothUnknown.account.slot).toBe(1);

      rememberAntigravityCatalog(
        [{ slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] }],
        k2,
      );
      const routedToConfirmed = resolveAntigravitySessionAccount({
        rootDir: rootA,
        cliPath,
        modelId: 'claude-opus-4-6',
        isolatedCredentialsSupported: true,
      });
      expect(routedToConfirmed.account.slot).toBe(2);
    } finally {
      forgetAntigravityCatalog(k1);
      forgetAntigravityCatalog(k2);
      await disposeAntigravityAccountPool();
    }

    // 场景 B：池内存在 403/ToS 受限槽（槽 3 restrictedAt）→ 全池熔断，即使槽 1 明确不支持且槽 2 支持也不跨槽路由
    const rootB = makeRoot();
    seedCredentials(rootB, 2);
    seedCredentials(rootB, 3);
    seedState(rootB, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2, 3],
      accounts: { 3: { restrictedAt: Date.now() } },
    });
    rememberAntigravityCatalog(
      [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'] }],
      k1,
    );
    rememberAntigravityCatalog(
      [{ slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] }],
      k2,
    );
    await disposeAntigravityAccountPool();
    try {
      const restrictedPoolRes = resolveAntigravitySessionAccount({
        rootDir: rootB,
        cliPath,
        modelId: 'claude-opus-4-6',
        isolatedCredentialsSupported: true,
      });
      expect(restrictedPoolRes.account.slot).toBe(1);
    } finally {
      forgetAntigravityCatalog(k1);
      forgetAntigravityCatalog(k2);
      await disposeAntigravityAccountPool();
    }
  });

  it('pickBalancedSlot 排除无 ACP 目录的冷 Free 槽承担 Pro-only Gemini 模型，并优先选择支持所请求 effort 的槽位', async () => {
    const root = makeRoot();
    seedCredentials(root, 2);
    seedState(root, { version: 1, activeSlot: 1, slots: [1, 2], accounts: {} });
    const now = 10_000;
    const pool = makePool(
      root,
      async ({ slot }) => {
        if (slot === 1) {
          // Pro 槽（有 gemini + thirdParty 通道），但 gemini 通道刚耗尽冷却
          return quota([
            ['gemini', '5h', 0, now + 60_000],
            ['gemini', 'weekly', 0.5, now + 120_000],
            ['thirdParty', '5h', 1, now + 60_000],
          ], now);
        }
        // 冷 Free 槽：/usage 仅有 gemini 通道、无 thirdParty 通道，且未缓存任何 ACP 目录
        return quota([
          ['gemini', '5h', 1, now + 60_000],
          ['gemini', 'weekly', 1, now + 120_000],
        ], now);
      },
      () => now,
    );
    await pool.queryAll(true);
    // 槽 1 冷却且槽 2 仅 Free 通道 → Pro-only Gemini 模型绝不能误派到冷 Free 槽 2
    expect(pool.isSlotModelUnavailable(2, 'gemini-4-neon')).toBe(true);
    expect(pool.pickBalancedSlot({ modelId: 'gemini-4-neon' })).toBeUndefined();

    // 同样地，当槽 1 / 槽 2 均支持 claude-opus-4-6，但仅槽 2 声明支持 xhigh effort 时，pickBalancedSlot 优先选槽 2
    const effortRoot = makeRoot();
    const effortCli = join(effortRoot, 'fake-agy.cjs');
    seedCredentials(effortRoot, 2);
    seedState(effortRoot, { version: 1, activeSlot: 1, slots: [1, 2], accounts: {} });
    const ek1 = antigravityCatalogKeyForSlot(effortCli, 1);
    const ek2 = antigravityCatalogKeyForSlot(effortCli, 2);
    rememberAntigravityCatalog(
      [{ slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['low', 'medium'] }],
      ek1,
    );
    rememberAntigravityCatalog(
      [{ slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['low', 'medium', 'high', 'xhigh'] }],
      ek2,
    );
    try {
      const effortPool = makePool(
        effortRoot,
        async () => quota([['thirdParty', '5h', 1, now + 60_000], ['gemini', '5h', 1, now + 60_000]], now),
        () => now,
      );
      await effortPool.queryAll(true);
      expect(effortPool.pickBalancedSlot({ modelId: 'claude-opus-4-6', effort: 'xhigh', preferredSlot: 1 })).toBe(2);
      expect(effortPool.slotEffortsForModel(1, 'claude-opus-4-6')?.efforts).toEqual(['low', 'medium']);
      expect(effortPool.slotEffortsForModel(2, 'claude-opus-4-6')?.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    } finally {
      forgetAntigravityCatalog(ek1);
      forgetAntigravityCatalog(ek2);
    }
  });

  it('403 全池熔断阻断 pickUsableSlot 与 findFailover 源探；failover/pre-turn 排除冷 Free 与缺模型 Trial Pro；跨重启 Pro→Free 降级清旧目录', async () => {
    // 1) 403 全池熔断：pickUsableSlot 返回 undefined，findFailover 返回 restricted 且绝不探测备槽 2
    const root1 = makeRoot();
    seedCredentials(root1, 2);
    seedCredentials(root1, 3);
    seedState(root1, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2, 3],
      accounts: { 3: { restrictedAt: 5_000 } },
    });
    const probedSlots: number[] = [];
    const probeSpy = vi.fn(async (acc: { slot: number }) => {
      probedSlots.push(acc.slot);
      return quota(
        [
          ['gemini', '5h', 0, 60_000],
          ['gemini', 'weekly', 0, 60_000],
        ],
        10_000,
      );
    });
    const pool1 = makePool(root1, probeSpy, () => 10_000);
    expect(pool1.pickUsableSlot({ excludeSlot: 1 })).toBeUndefined();
    await expect(pool1.findFailover(1, 'gemini-4-hydrogen')).resolves.toEqual({ kind: 'restricted' });
    expect(probedSlots.includes(2)).toBe(false);
    expect(probedSlots.includes(3)).toBe(false);

    // 2) Pro-only Gemini (gemini-4-argon) 配额耗尽切号：跳过仅含 gemini 的冷 Free 槽 2
    const root2 = makeRoot();
    seedCredentials(root2, 2);
    seedState(root2, { version: 1, activeSlot: 1, slots: [1, 2], accounts: {} });
    const now2 = 20_000;
    const pool2 = makePool(
      root2,
      async ({ slot }) => {
        if (slot === 1) {
          return quota([
            ['gemini', '5h', 0, now2 + 60_000],
            ['gemini', 'weekly', 0, now2 + 120_000],
            ['thirdParty', '5h', 1, now2 + 60_000],
          ], now2);
        }
        return quota([
          ['gemini', '5h', 1, now2 + 60_000],
          ['gemini', 'weekly', 1, now2 + 120_000],
        ], now2);
      },
      () => now2,
    );
    await pool2.queryAll(true);
    expect(pool2.pickPreTurnFailover(1, 'gemini-4-argon')).toEqual({ kind: 'stay' });
    await expect(pool2.findFailover(1, 'gemini-4-argon')).resolves.toEqual({ kind: 'exhausted' });

    // 3) 跨重启降级 Pro → Free（无活跃 quotaCache，仅磁盘残留 Pro 目录含 thirdParty 模型）：实时 /usage 缺 thirdParty 立即作废旧 Pro 目录
    const root3 = makeRoot();
    const cli3 = join(root3, 'fake-downgrade.cjs');
    seedCredentials(root3, 2);
    seedState(root3, { version: 1, activeSlot: 1, slots: [1, 2], accounts: {} });
    const k2 = antigravityCatalogKeyForSlot(cli3, 2);
    rememberAntigravityCatalog(
      [
        { slug: 'gemini-4-argon', efforts: ['high'] },
        { slug: 'claude-opus-4-6', efforts: ['high'] },
      ],
      k2,
      undefined,
      { id: 'g1-pro-tier', name: 'Google AI Pro' },
    );
    try {
      const pool3 = new AntigravityAccountPool({
        rootDir: root3,
        cliPath: cli3,
        isolatedCredentialsSupported: true,
        now: () => 50_000,
        queryUsage: async () =>
          quota([['gemini', 'weekly', 0.8, 120_000]], 50_000),
      });
      pools.push(pool3);
      await pool3.queryAccount(2, true);
      expect(getAntigravityCatalog(k2)).toBeUndefined();
    } finally {
      forgetAntigravityCatalog(k2);
    }
  });

  it('Round 2 回归：无 tier 周窗 Free 目录不被误删、冷 active 槽不让位给冷却实证槽、已删槽 queryAccount 不复活、noteModelUnavailable 广播更新、未知通道新模型支持按目录容灾', async () => {
    // 1) 无 tier 的合法周窗 Free 目录在 /usage 刷新时保留；含 Pro-only Gemini（无 thirdParty）时仍清旧目录
    const root1 = makeRoot();
    const cli1 = join(root1, 'fake-tierless-free.cjs');
    seedCredentials(root1, 2);
    seedCredentials(root1, 3);
    seedState(root1, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });
    const kFree = antigravityCatalogKeyForSlot(cli1, 2);
    const kProGemini = antigravityCatalogKeyForSlot(cli1, 3);
    rememberAntigravityCatalog([{ slug: 'gemini-3-flash', efforts: ['low', 'high'] }], kFree);
    rememberAntigravityCatalog([{ slug: 'gemini-4-argon', efforts: ['high'] }], kProGemini);
    try {
      const pool1 = new AntigravityAccountPool({
        rootDir: root1,
        cliPath: cli1,
        isolatedCredentialsSupported: true,
        now: () => 10_000,
        queryUsage: async () => quota([['gemini', 'weekly', 0.9, 120_000]], 10_000),
      });
      pools.push(pool1);
      await pool1.queryAccount(2, true);
      expect(getAntigravityCatalog(kFree)?.models.map((m) => m.slug)).toEqual(['gemini-3-flash']);
      await pool1.queryAccount(3, true);
      expect(getAntigravityCatalog(kProGemini)).toBeUndefined();

      // 2) noteModelUnavailable 变更时触发 onPoolUpdated 广播
      const updates: number[] = [];
      const off = pool1.onPoolUpdated((snap) => updates.push(snap.revision ?? 0));
      try {
        pool1.noteModelUnavailable(2, 'claude-opus-4-6');
        expect(updates.length).toBe(1);
        // 幂等重复标记同一模型不再冗余广播
        pool1.noteModelUnavailable(2, 'claude-opus-4-6');
        expect(updates.length).toBe(1);
      } finally {
        off();
      }

      // 3) queryAccount 对已移除槽直接返回 auth-required，不在磁盘复活槽目录也不回写 accounts.json
      await pool1.removeSlot(3);
      const removedDir = join(root1, 'accounts', 'slot-3');
      expect(existsSync(removedDir)).toBe(false);
      const ghost = await pool1.queryAccount(3, true);
      expect(ghost.status).toBe('auth-required');
      expect(existsSync(removedDir)).toBe(false);
      const persisted = JSON.parse(readFileSync(join(root1, 'accounts.json'), 'utf8')) as {
        slots: number[];
        accounts: Record<string, unknown>;
      };
      expect(persisted.slots).not.toContain(3);
      expect(persisted.accounts['3']).toBeUndefined();
    } finally {
      forgetAntigravityCatalog(kFree);
      forgetAntigravityCatalog(kProGemini);
    }

    // 4) activeSlot 目录冷态（unknown）时，若唯一已实证槽正在 429 冷却，resolveAntigravitySessionAccount 保留健康 active 槽而非落到冷却槽
    const root2 = makeRoot();
    const cli2 = join(root2, 'fake-unknown-cooldown.cjs');
    seedCredentials(root2, 1);
    seedCredentials(root2, 2);
    const now2 = 100_000;
    seedState(root2, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2],
      accounts: { 2: { cooldowns: { thirdParty: now2 + 60_000 } } },
    });
    const kCool2 = antigravityCatalogKeyForSlot(cli2, 2);
    rememberAntigravityCatalog([{ slug: 'claude-opus-4-6', efforts: ['high'] }], kCool2);
    try {
      const pool2 = new AntigravityAccountPool({
        rootDir: root2,
        cliPath: cli2,
        isolatedCredentialsSupported: true,
        now: () => now2,
      });
      pools.push(pool2);
      const chosen = resolveSessionAccountSlot(pool2, undefined, 'claude-opus-4-6');
      expect(chosen).toBe(1);
    } finally {
      forgetAntigravityCatalog(kCool2);
    }

    // 5) 未知通道新模型（如 custom-next-model）触发 model-unavailable 时，可按目录实证容灾切换到可用备槽
    const root3 = makeRoot();
    const cli3 = join(root3, 'fake-unknown-channel-failover.cjs');
    seedCredentials(root3, 1);
    seedCredentials(root3, 2);
    seedState(root3, { version: 1, activeSlot: 1, slots: [1, 2], accounts: {} });
    const kNew2 = antigravityCatalogKeyForSlot(cli3, 2);
    rememberAntigravityCatalog([{ slug: 'custom-next-model', efforts: ['high'] }], kNew2);
    try {
      const pool3 = new AntigravityAccountPool({
        rootDir: root3,
        cliPath: cli3,
        isolatedCredentialsSupported: true,
        now: () => 200_000,
        queryUsage: async () =>
          quota([
            ['gemini', '5h', 0.8, 260_000],
            ['gemini', 'weekly', 0.8, 320_000],
            ['thirdParty', '5h', 0.8, 260_000],
            ['thirdParty', 'weekly', 0.8, 320_000],
          ], 200_000),
      });
      pools.push(pool3);
      const decision = await pool3.findFailover(1, 'custom-next-model', { reason: 'model-unavailable' });
      expect(decision).toEqual({ kind: 'switch', slot: 2 });
    } finally {
      forgetAntigravityCatalog(kNew2);
    }
  });

  it('Round 3 回归：已删槽不可被 markRestricted/noteAuthRequired/logout 复活、standaloneTiers 降级清缓存、freeFallbacks 异步耗尽复检、pickUsableSlot 跳过耗尽/未知通道冷却槽', async () => {
    // 1) 已删槽对 markRestricted / noteAuthRequired / noteModelUnavailable / logout 一律不复活、不触发全局 403 熔断，且 staleQuotaCache 同步清盘
    const root1 = makeRoot();
    const cli1 = join(root1, 'fake-r3-resurrect.cjs');
    seedCredentials(root1, 1);
    seedCredentials(root1, 2);
    seedState(root1, { version: 1, activeSlot: 1, slots: [1, 2], accounts: {} });
    writeFileSync(
      join(root1, 'quota-cache.json'),
      JSON.stringify({
        version: 1,
        accounts: {
          2: {
            queriedAt: 1000,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.9, resetAt: 50_000 }],
          },
        },
      }),
    );
    // now = 1000 + 35m → slot 2 的缓存进入 staleQuotaCache（>30m TTL 且 <24h）
    const now1 = 1000 + ANTIGRAVITY_QUOTA_CACHE_TTL_MS + 5 * 60_000;
    const pool1 = new AntigravityAccountPool({
      rootDir: root1,
      cliPath: cli1,
      isolatedCredentialsSupported: true,
      now: () => now1,
    });
    pools.push(pool1);
    await pool1.removeSlot(2);
    // quota-cache.json 必须随 removeSlot 清掉 staleQuotaCache 条目
    const qcAfterRemove = JSON.parse(readFileSync(join(root1, 'quota-cache.json'), 'utf8')) as {
      accounts?: Record<string, unknown>;
    };
    expect(qcAfterRemove.accounts?.['2']).toBeUndefined();
    // 删后晚到的 403 / auth-required / model-unavailable / logout 绝不回写 accounts.json 复活槽 2，也不拉闸 403
    pool1.markRestricted(2);
    pool1.noteAuthRequired(2);
    pool1.noteModelUnavailable(2, 'claude-opus-4-6');
    await pool1.logout(2);
    expect(pool1.hasRestrictedSlot()).toBe(false);
    expect(pool1.hasSlot(2)).toBe(false);
    const state1 = JSON.parse(readFileSync(join(root1, 'accounts.json'), 'utf8')) as {
      slots?: number[];
      accounts?: Record<string, unknown>;
    };
    expect(state1.slots).not.toContain(2);
    expect(state1.accounts?.['2']).toBeUndefined();
    await expect(pool1.login(2)).rejects.toThrow(/不可用|unavailable/);

    // 2) 仅存在 standaloneTiers（无完整 catalog）时，周窗 Free 实时 /usage 必须清掉过期的 Pro standaloneTier
    const root2 = makeRoot();
    const cli2 = join(root2, 'fake-r3-standalone-tier.cjs');
    seedCredentials(root2, 1);
    seedCredentials(root2, 2);
    seedState(root2, { version: 1, activeSlot: 1, slots: [1, 2], accounts: {} });
    const kTier2 = antigravityCatalogKeyForSlot(cli2, 2);
    rememberAntigravityCatalogTier(kTier2, { id: 'g1-pro-tier', name: 'Google AI Pro' });
    try {
      expect(getAntigravityCatalog(kTier2)).toBeUndefined();
      expect(getAntigravityCatalogTier(kTier2)?.id).toBe('g1-pro-tier');
      const pool2 = new AntigravityAccountPool({
        rootDir: root2,
        cliPath: cli2,
        isolatedCredentialsSupported: true,
        now: () => 20_000,
        queryUsage: async () => quota([['gemini', 'weekly', 0.9, 120_000]], 20_000),
      });
      pools.push(pool2);
      await pool2.queryAccount(2, true);
      expect(getAntigravityCatalogTier(kTier2)).toBeUndefined();
    } finally {
      forgetAntigravityCatalog(kTier2);
    }

    // 3) pickUsableSlot 优先健康槽而非 /usage 耗尽槽，且在未知通道下同样避开冷却中槽位
    const root3 = makeRoot();
    const cli3 = join(root3, 'fake-r3-usable.cjs');
    seedCredentials(root3, 1);
    seedCredentials(root3, 2);
    seedCredentials(root3, 3);
    const now3 = 300_000;
    seedState(root3, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2, 3],
      accounts: { 2: { cooldownUntil: now3 + 60_000 } },
    });
    const pool3 = new AntigravityAccountPool({
      rootDir: root3,
      cliPath: cli3,
      isolatedCredentialsSupported: true,
      now: () => now3,
      queryUsage: async (acc) =>
        acc.slot === 2
          ? quota([['gemini', '5h', 0, now3 + 60_000], ['gemini', 'weekly', 0, now3 + 120_000], ['thirdParty', '5h', 0.9, now3 + 60_000]], now3)
          : quota([['gemini', '5h', 0.9, now3 + 60_000], ['gemini', 'weekly', 0.9, now3 + 120_000], ['thirdParty', '5h', 0.9, now3 + 60_000]], now3),
    });
    pools.push(pool3);
    // 未知通道（modelId 未指定或自定义未知模型）：slot 2 正在冷却，必须优先选健康槽 3
    expect(pool3.pickUsableSlot({ excludeSlot: 1 })).toBe(3);
    // 无冷却但 /usage 已知耗尽：刷新槽 2（gemini 0%）与槽 3（gemini 90%）后，选 gemini 模型必须优先健康槽 3
    await pool3.queryAccount(2, true);
    await pool3.queryAccount(3, true);
    expect(pool3.pickUsableSlot({ excludeSlot: 1, modelId: 'gemini-3-flash' })).toBe(3);

    // 4) evaluateAntigravityFailover 的 freeFallbacks 在后续候选异步探测期间变 suspected/exhausted 时必须被复滤掉
    const root4 = makeRoot();
    const cli4 = join(root4, 'fake-r3-free-race.cjs');
    seedCredentials(root4, 1);
    seedCredentials(root4, 2);
    seedCredentials(root4, 3);
    seedState(root4, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });
    const now4 = 400_000;
    let pool4!: AntigravityAccountPool;
    pool4 = new AntigravityAccountPool({
      rootDir: root4,
      cliPath: cli4,
      isolatedCredentialsSupported: true,
      now: () => now4,
      queryUsage: async (acc) => {
        if (acc.slot === 1) {
          return quota([['gemini', '5h', 0, now4 + 60_000], ['gemini', 'weekly', 0, now4 + 120_000]], now4);
        }
        if (acc.slot === 2) {
          // 槽 2 探测发现是周窗 Free 且当前有余量 → 进入 freeFallbacks
          return quota([['gemini', 'weekly', 0.8, now4 + 120_000]], now4);
        }
        // 探测槽 3 期间，并发会话把槽 2 标成 suspected（429），槽 3 本身也耗尽
        pool4.noteQuotaSuspect(2, 'gemini-3-flash');
        return quota([['gemini', '5h', 0, now4 + 60_000], ['gemini', 'weekly', 0, now4 + 120_000]], now4);
      },
    });
    pools.push(pool4);
    const failoverRes = await pool4.findFailover(1, 'gemini-3-flash');
    expect(failoverRes).toEqual({ kind: 'exhausted' });
  });

  it('skipAutoSwitch：持久化且保持手动可用，所有自动切入链路严格略过，仍允许自动切出与登出/移除清理', async () => {
    const root = makeRoot();
    const cli = join(root, 'fake-skip-auto.cjs');
    seedCredentials(root, 1);
    seedCredentials(root, 2);
    seedCredentials(root, 3);
    const now = 500_000;
    const makePool = (queryUsage: QueryUsage) => {
      const p = new AntigravityAccountPool({
        rootDir: root,
        cliPath: cli,
        isolatedCredentialsSupported: true,
        now: () => now,
        queryUsage,
      });
      pools.push(p);
      return p;
    };

    seedState(root, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });
    const fullQuota = quota([
      ['gemini', '5h', 0.9, now + 60_000],
      ['gemini', 'weekly', 0.9, now + 120_000],
      ['thirdParty', '5h', 0.9, now + 60_000],
      ['thirdParty', 'weekly', 0.9, now + 120_000],
    ], now);
    const emptyQuota = quota([
      ['gemini', '5h', 0, now + 60_000],
      ['gemini', 'weekly', 0, now + 120_000],
      ['thirdParty', '5h', 0, now + 60_000],
      ['thirdParty', 'weekly', 0, now + 120_000],
    ], now);
    const freeQuota = quota([['gemini', 'weekly', 0.8, now + 120_000]], now);

    const pool1 = makePool(async (acc) => (acc.slot === 1 ? emptyQuota : fullQuota));
    const snapOn = pool1.setAutoSwitchExcluded(2, true);
    expect(snapOn.accounts.find((a) => a.slot === 2)?.skipAutoSwitch).toBe(true);
    expect(pool1.isSlotUsable(2)).toBe(true);
    expect(pool1.activeSlot).toBe(1);

    // 默认槽 #1 也允许标记略过且不强改 activeSlot；手动切换 activeSlot 不清除略过标记
    pool1.setAutoSwitchExcluded(1, true);
    expect(pool1.activeSlot).toBe(1);
    pool1.setActiveSlot(2);
    expect(pool1.activeSlot).toBe(2);
    expect(pool1.snapshot().accounts.find((a) => a.slot === 2)?.skipAutoSwitch).toBe(true);
    pool1.setActiveSlot(1);
    pool1.setAutoSwitchExcluded(1, false);

    // 重载实例后标记仍保留
    const pool2 = makePool(async (acc) => (acc.slot === 1 ? emptyQuota : fullQuota));
    expect(pool2.snapshot().accounts.find((a) => a.slot === 2)?.skipAutoSwitch).toBe(true);
    expect(pool2.snapshot().accounts.find((a) => a.slot === 1)?.skipAutoSwitch).toBeUndefined();

    // pickUsableSlot / pickBalancedSlot / hasConfirmedModelSlot 均略过槽 #2
    rememberAntigravityCatalog(
      [{ slug: 'gemini-3-flash', efforts: ['low'] }],
      antigravityCatalogKeyForSlot(cli, 2),
    );
    expect(pool2.hasConfirmedModelSlot('gemini-3-flash', 1)).toBe(false);
    expect(pool2.pickUsableSlot({ excludeSlot: 1, modelId: 'gemini-3-flash' })).toBe(3);
    expect(pool2.pickBalancedSlot({ excludeSlot: 1, modelId: 'gemini-3-flash' })).toBe(3);

    // findFailover 略过槽 #2，切向槽 #3；当 #2 手动使用且耗尽时，允许从 #2 自动切出到 #3
    await pool2.queryAccount(2, true);
    await pool2.queryAccount(3, true);
    expect(await pool2.findFailover(1, 'gemini-3-flash')).toEqual({ kind: 'switch', slot: 3 });

    const poolExit = makePool(async (acc) => (acc.slot === 2 ? emptyQuota : fullQuota));
    await poolExit.queryAccount(3, true);
    expect(await poolExit.findFailover(2, 'gemini-3-flash')).toEqual({ kind: 'switch', slot: 3 });

    // 全部健康候选槽均被略过：硬返回 exhausted / pre-turn stay，绝不静默违背略过
    pool2.setAutoSwitchExcluded(3, true);
    expect(pool2.pickUsableSlot({ excludeSlot: 1, modelId: 'gemini-3-flash' })).toBeUndefined();
    expect(pool2.pickBalancedSlot({ excludeSlot: 1, modelId: 'gemini-3-flash' })).toBeUndefined();
    expect(await pool2.findFailover(1, 'gemini-3-flash')).toEqual({ kind: 'exhausted' });
    expect(pool2.pickPreTurnFailover(1, 'gemini-3-flash')).toEqual({ kind: 'stay' });

    // 若唯一非 Free 候选槽（#2）已被略过，而 #3 为 Free 槽，pickPreTurnFailover 不得误以为 #2 可唤醒而卡 stay
    const rootPre = makeRoot();
    const cliPre = join(rootPre, 'fake-skip-preturn-free.cjs');
    seedCredentials(rootPre, 1);
    seedCredentials(rootPre, 2);
    seedCredentials(rootPre, 3);
    seedState(rootPre, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2, 3],
      accounts: {
        1: { cooldowns: { gemini: now + 60_000 }, cooldownUntil: now + 60_000 },
        2: { skipAutoSwitch: true },
      },
    });
    const poolPre = new AntigravityAccountPool({
      rootDir: rootPre,
      cliPath: cliPre,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async (acc) => (acc.slot === 3 ? freeQuota : acc.slot === 1 ? emptyQuota : fullQuota),
    });
    pools.push(poolPre);
    await poolPre.queryAccount(2, true);
    await poolPre.queryAccount(3, true);
    expect(poolPre.pickPreTurnFailover(1, 'gemini-3-flash')).toEqual({
      kind: 'switch',
      fromSlot: 1,
      toSlot: 3,
      reason: 'cached-quota',
    });

    // 探测期间用户把候选槽（#2）标成略过时，findFailover 二次复核必须放弃切入 #2
    const rootRace = makeRoot();
    const cliRace = join(rootRace, 'fake-skip-race.cjs');
    seedCredentials(rootRace, 1);
    seedCredentials(rootRace, 2);
    seedState(rootRace, { version: 1, activeSlot: 1, slots: [1, 2], accounts: {} });
    let poolRace!: AntigravityAccountPool;
    poolRace = new AntigravityAccountPool({
      rootDir: rootRace,
      cliPath: cliRace,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async (acc) => {
        if (acc.slot === 1) return emptyQuota;
        poolRace.setAutoSwitchExcluded(2, true);
        return fullQuota;
      },
    });
    pools.push(poolRace);
    expect(await poolRace.findFailover(1, 'gemini-3-flash')).toEqual({ kind: 'exhausted' });

    // logout 与 removeSlot 会清除 skipAutoSwitch（并清理 accounts.json 中空条目）
    await pool2.logout(2);
    expect(pool2.snapshot().accounts.find((a) => a.slot === 2)?.skipAutoSwitch).toBeUndefined();
    const rawAfterLogout = JSON.parse(readFileSync(join(root, 'accounts.json'), 'utf8')) as {
      accounts: Record<string, { skipAutoSwitch?: boolean }>;
    };
    expect(rawAfterLogout.accounts['2']?.skipAutoSwitch).toBeUndefined();
    await pool2.removeSlot(3);
    const rawAfterRemove = JSON.parse(readFileSync(join(root, 'accounts.json'), 'utf8')) as {
      accounts: Record<string, { skipAutoSwitch?: boolean }>;
    };
    expect(rawAfterRemove.accounts['3']).toBeUndefined();

    // 校验守卫：单账号平台（含 slot 1）拒绝、报错文案归属 skip、已 disposed 拒绝、缺失槽拒绝
    const rootShared = makeRoot();
    const sharedPool = new AntigravityAccountPool({
      rootDir: rootShared,
      cliPath: join(rootShared, 'fake-skip-shared.cjs'),
      isolatedCredentialsSupported: false,
      now: () => now,
      queryUsage: async () => fullQuota,
    });
    pools.push(sharedPool);
    expect(() => sharedPool.setAutoSwitchExcluded(1, true)).toThrow(/略过|skipping/);
    expect(() => sharedPool.setAutoSwitchExcluded(1, false)).toThrow(/略过|skipping/);
    expect(existsSync(join(rootShared, 'accounts.json'))).toBe(false);

    expect(() => pool2.setAutoSwitchExcluded(99, true)).toThrow(/不可用|unavailable/);
    await sharedPool.dispose();
    expect(() => sharedPool.setAutoSwitchExcluded(1, true)).toThrow(/关闭|closed/);

    // 不可用槽（restricted / auth-required）禁设 skip:true，但允许 skip:false 清除已有标记；重复设同值 no-op 不触发广播与落盘
    const rootGuard = makeRoot();
    seedCredentials(rootGuard, 1);
    seedCredentials(rootGuard, 2);
    seedCredentials(rootGuard, 3);
    seedState(rootGuard, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2, 3],
      accounts: {
        2: { restrictedAt: now, skipAutoSwitch: true },
        3: { skipAutoSwitch: 'yes' as unknown as boolean }, // 非布尔脏数据加载时忽略
      },
    });
    const poolGuard = new AntigravityAccountPool({
      rootDir: rootGuard,
      cliPath: join(rootGuard, 'fake-skip-guard.cjs'),
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async () => fullQuota,
    });
    pools.push(poolGuard);
    expect(poolGuard.snapshot().accounts.find((a) => a.slot === 3)?.skipAutoSwitch).toBeUndefined();
    expect(() => poolGuard.setAutoSwitchExcluded(2, true)).toThrow(/不可用|unavailable/);

    // authRequiredAt（晚于凭据 mtime）持久化且强制刷新遭遇瞬态错误时，snapshot 仍报 error（既有契约），
    // setAutoSwitchExcluded(slot, true) 拒绝（UI 已将 error 纳入 SKIP_AUTO_SWITCH_BLOCKED_STATUSES 避免误导按钮）
    const rootAuthErr = makeRoot();
    const nowAuth = Date.now() + 5_000;
    seedCredentials(rootAuthErr, 1);
    seedCredentials(rootAuthErr, 2);
    seedState(rootAuthErr, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2],
      accounts: { 2: { authRequiredAt: nowAuth - 10 } },
    });
    const poolAuthErr = new AntigravityAccountPool({
      rootDir: rootAuthErr,
      cliPath: join(rootAuthErr, 'fake-skip-auth-err.cjs'),
      isolatedCredentialsSupported: true,
      now: () => nowAuth,
      queryUsage: async (acc) => {
        if (acc.slot === 2) throw new Error('temporary network failure');
        return fullQuota;
      },
    });
    pools.push(poolAuthErr);
    await poolAuthErr.queryAccount(2, true);
    expect(poolAuthErr.snapshot().accounts.find((a) => a.slot === 2)?.status).toBe('error');
    expect(poolAuthErr.isSlotUsable(2)).toBe(false);
    expect(() => poolAuthErr.setAutoSwitchExcluded(2, true)).toThrow(/不可用|unavailable/);

    const poolEvents: number[] = [];
    const unsubEvents = poolGuard.onPoolUpdated((s) => poolEvents.push(s.revision ?? -1));
    poolGuard.setAutoSwitchExcluded(1, true);
    expect(poolEvents).toHaveLength(1);
    poolGuard.setAutoSwitchExcluded(1, true);
    expect(poolEvents).toHaveLength(1);
    poolGuard.setAutoSwitchExcluded(2, false);
    expect(poolEvents).toHaveLength(2);
    expect(poolGuard.snapshot().accounts.find((a) => a.slot === 2)?.skipAutoSwitch).toBeUndefined();
    unsubEvents();

    // createAntigravityRecoveryPoolPort 透传 isAutoSwitchExcluded（支撑异步交接提交期二次复核）
    const port = createAntigravityRecoveryPoolPort({
      rootDir: () => rootGuard,
      cliPath: () => join(rootGuard, 'fake-skip-guard.cjs'),
    });
    expect(port.isAutoSwitchExcluded?.(1)).toBe(true);
    expect(port.isAutoSwitchExcluded?.(2)).toBe(false);

    // persist() 抛错时回滚内存态（含原先有值与原先无值两条路径），避免与 accounts.json 和订阅方分叉
    const persistSpy = vi.spyOn(poolGuard as unknown as { persist: () => void }, 'persist');
    try {
      persistSpy.mockImplementationOnce(() => {
        throw new Error('ENOSPC');
      });
      expect(() => poolGuard.setAutoSwitchExcluded(1, false)).toThrow('ENOSPC');
      expect(poolGuard.isAutoSwitchExcluded(1)).toBe(true);
      persistSpy.mockImplementationOnce(() => {
        throw new Error('EROFS');
      });
      expect(() => poolGuard.setAutoSwitchExcluded(3, true)).toThrow('EROFS');
      expect(poolGuard.isAutoSwitchExcluded(3)).toBe(false);
      expect((poolGuard as unknown as { state: { accounts: Record<string, unknown> } }).state.accounts['3']).toBeUndefined();
    } finally {
      persistSpy.mockRestore();
    }

    // freeFallbacks 二次复核：探测期间唯一 Free 候选槽被标成 skipAutoSwitch 时，不得误切入
    const rootFreeRace = makeRoot();
    const cliFreeRace = join(rootFreeRace, 'fake-skip-free-race.cjs');
    seedCredentials(rootFreeRace, 1);
    seedCredentials(rootFreeRace, 2);
    seedCredentials(rootFreeRace, 3);
    seedState(rootFreeRace, { version: 1, activeSlot: 1, slots: [1, 2, 3], accounts: {} });
    let poolFreeRace!: AntigravityAccountPool;
    poolFreeRace = new AntigravityAccountPool({
      rootDir: rootFreeRace,
      cliPath: cliFreeRace,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async (acc) => {
        if (acc.slot === 1) return emptyQuota;
        if (acc.slot === 2) return freeQuota;
        poolFreeRace.setAutoSwitchExcluded(2, true);
        return emptyQuota;
      },
    });
    pools.push(poolFreeRace);
    expect(await poolFreeRace.findFailover(1, 'gemini-3-flash')).toEqual({ kind: 'exhausted' });

    // 重新登录成功清除 skipAutoSwitch
    const rootRelogin = makeRoot();
    const cliRelogin = createFakeLoginCli({ exitAfterCode: true });
    fakeClis.push(cliRelogin);
    seedCredentials(rootRelogin, 1);
    seedCredentials(rootRelogin, 2);
    seedState(rootRelogin, {
      version: 1,
      activeSlot: 1,
      slots: [1, 2],
      accounts: { 2: { skipAutoSwitch: true } },
    });
    const poolRelogin = new AntigravityAccountPool({
      rootDir: rootRelogin,
      cliPath: cliRelogin.cliPath,
      isolatedCredentialsSupported: true,
      now: () => now,
      queryUsage: async () => fullQuota,
    });
    pools.push(poolRelogin);
    expect(poolRelogin.isAutoSwitchExcluded(2)).toBe(true);
    await poolRelogin.login(2);
    await poolRelogin.submitLogin(2, 'http://localhost:1456/oauth-callback?code=RELOGIN_CLEAR_SKIP');
    await waitFor(() => poolRelogin.snapshot().accounts.find((a) => a.slot === 2)?.status === 'ready');
    expect(poolRelogin.isAutoSwitchExcluded(2)).toBe(false);
    expect(readState(rootRelogin).accounts?.['2']?.skipAutoSwitch).toBeUndefined();
  });
});

describe('accountPool · cliPath 归一化与存在性缓存边界', () => {
  it('configure 在空串 / 空白 / undefined 间切换时不触发全局作废；真实路径变更仍触发', () => {
    const root = makeRoot();
    const pool = new AntigravityAccountPool({
      rootDir: root,
      cliPath: '',
      isolatedCredentialsSupported: true,
      queryUsage: async () => quota(GEMINI_READY, Date.now()),
    });
    pools.push(pool);
    const reasons: Array<string | undefined> = [];
    const unsub = onAntigravityCliPresenceInvalidated((reason) => reasons.push(reason));
    try {
      pool.configure({ rootDir: root, cliPath: undefined });
      pool.configure({ rootDir: root, cliPath: '' });
      pool.configure({ rootDir: root, cliPath: '   ' });
      pool.configure({ rootDir: root, cliPath: undefined });
      expect(reasons).toEqual([]);

      pool.configure({ rootDir: root, cliPath: '/custom/agy' });
      pool.configure({ rootDir: root, cliPath: ' /custom/agy ' });
      expect(reasons).toEqual(['pool-cli-path-changed']);

      pool.configure({ rootDir: root, cliPath: '/other/agy' });
      pool.configure({ rootDir: root, cliPath: '' });
      expect(reasons).toEqual(['pool-cli-path-changed', 'pool-cli-path-changed', 'pool-cli-path-changed']);
    } finally {
      unsub();
    }
  });

  it('refreshSlot 与 queryAll(true) 清存在性缓存以重探新装 agy，但不触发全局作废监听器', async () => {
    const root = makeRoot();
    const envKeys = ['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'] as const;
    const saved = new Map(envKeys.map((key) => [key, process.env[key]]));
    const sandbox = mkdtempSync(join(tmpdir(), 'agy-pool-refresh-presence-'));
    const listener = vi.fn();
    const unsub = onAntigravityCliPresenceInvalidated(listener);
    try {
      for (const key of envKeys) process.env[key] = sandbox;
      invalidateAntigravityCliPresence();
      listener.mockClear();

      const queried: number[] = [];
      const pool = new AntigravityAccountPool({
        rootDir: root,
        now: () => Date.now(),
        queryUsage: async (acc) => {
          queried.push(acc.slot);
          return quota(GEMINI_READY, Date.now());
        },
        isolatedCredentialsSupported: true,
      });
      pools.push(pool);
      expect(pool.snapshot().cliMissing).toBe(true);

      // 模拟用户安装 agy 后分别触发 queryAll(true) 与 refreshSlot(1)。
      const binDir = join(sandbox, '.local', 'bin');
      mkdirSync(binDir, { recursive: true });
      const binPath = join(binDir, process.platform === 'win32' ? 'agy.exe' : 'agy');
      writeFileSync(binPath, 'fixture');
      chmodSync(binPath, 0o755);

      await pool.queryAll(true);
      expect(pool.snapshot().cliMissing).toBeUndefined();
      expect(queried).toEqual([1]);

      rmSync(binPath, { force: true });
      // 仍在 TTL 内命中缓存（未失效前仍认为存在）。
      expect(pool.snapshot().cliMissing).toBeUndefined();

      const afterRefresh = await pool.refreshSlot(1);
      expect(afterRefresh.cliMissing).toBe(true);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsub();
      for (const key of envKeys) {
        const prev = saved.get(key);
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
      invalidateAntigravityCliPresence();
    }
  });
});
