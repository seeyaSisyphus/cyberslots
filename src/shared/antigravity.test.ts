import { describe, expect, it } from 'vitest';

import {
  antigravityAccountPoolToOmpQuota,
  antigravityCanonicalModelId,
  antigravityEffortFromModelId,
  type AntigravityAccountPoolSnapshot,
} from './antigravity';

const snapshot: AntigravityAccountPoolSnapshot = {
  activeSlot: 1,
  queriedAt: 1_700_000_000_000,
  accounts: [
    {
      slot: 1,
      isolated: false,
      status: 'ready',
      quota: {
        queriedAt: 1_700_000_000_000,
        windows: [
          { channel: 'thirdParty', window: '5h', remainingFraction: 0.82, resetsAt: 1_700_003_600_000 },
          { channel: 'gemini', window: 'weekly', remainingFraction: 0.4 },
          { channel: 'argon', window: 'weekly', remainingFraction: 0 },
        ],
      },
    },
    // 无真实 /usage 数据（未登录 / 未查询）的槽不投影
    { slot: 2, isolated: true, status: 'auth-required' },
    { slot: 3, isolated: true, status: 'unverified' },
  ],
};

describe('antigravityCanonicalModelId', () => {
  const available = ['gemini-4-argon', 'gemini-3.8-flash', 'gpt-oss-120b-medium'];

  it('旧 variant id 归一成 canonical 基名；基名不存在的 id 原样保留', () => {
    expect(antigravityCanonicalModelId('gemini-4-argon-high', available)).toBe('gemini-4-argon');
    expect(antigravityCanonicalModelId('gemini-4-argon', available)).toBe('gemini-4-argon');
    // gpt-oss 的 medium 是基名的一部分，不能剥成不存在的 gpt-oss-120b
    expect(antigravityCanonicalModelId('gpt-oss-120b-medium', available)).toBe('gpt-oss-120b-medium');
    expect(antigravityCanonicalModelId('unknown-model-low', available)).toBe('unknown-model-low');
  });

  it('从旧 variant id 还原思考深度', () => {
    expect(antigravityEffortFromModelId('gemini-4-argon-high', available)).toBe('high');
    expect(antigravityEffortFromModelId('gemini-4-argon', available)).toBeUndefined();
    expect(antigravityEffortFromModelId('gpt-oss-120b-medium', available)).toBeUndefined();
  });

  it('★ 目录只给 variant 矩阵（没有基名）时也折叠出基名', () => {
    // 新 agy 的 availableModels 只暴露「基名 × 深度」的下沉 id，canonical 基名
    // 不在列表里；旧实现要求 available 含基名，于是每个档位都变成独立模型。
    const variants = [
      'gemini-4-argon-low',
      'gemini-4-argon-medium',
      'gemini-4-argon-high',
      'gpt-oss-120b-medium',
    ];
    expect(antigravityCanonicalModelId('gemini-4-argon-low', variants)).toBe('gemini-4-argon');
    expect(antigravityCanonicalModelId('gemini-4-argon-medium', variants)).toBe('gemini-4-argon');
    expect(antigravityCanonicalModelId('gemini-4-argon-high', variants)).toBe('gemini-4-argon');
    expect(antigravityEffortFromModelId('gemini-4-argon-medium', variants)).toBe('medium');
    // 同一份列表里，没有同族 low/high 兄弟的 gpt-oss-120b-medium 仍是整名。
    expect(antigravityCanonicalModelId('gpt-oss-120b-medium', variants)).toBe('gpt-oss-120b-medium');
    expect(antigravityEffortFromModelId('gpt-oss-120b-medium', variants)).toBeUndefined();
  });

  it('★ 单个 variant、无同族档位时不得凭空剥后缀', () => {
    const singles = ['gpt-oss-120b-medium', 'unknown-model-low'];
    expect(antigravityCanonicalModelId('gpt-oss-120b-medium', singles)).toBe('gpt-oss-120b-medium');
    expect(antigravityCanonicalModelId('unknown-model-low', singles)).toBe('unknown-model-low');
    expect(antigravityEffortFromModelId('gpt-oss-120b-medium', singles)).toBeUndefined();
  });
});

describe('antigravityAccountPoolToOmpQuota', () => {
  it('映射三通道、时间窗、剩余比例与重置时间，并注入槽位标题', () => {
    const quota = antigravityAccountPoolToOmpQuota(snapshot, {
      slotLabel: (slot) => `账号 ${slot}`,
    });

    expect(quota.ok).toBe(true);
    expect(quota.queriedAt).toBe(snapshot.queriedAt);
    expect(quota.accounts).toHaveLength(1);
    const account = quota.accounts[0]!;
    expect(account.label).toBe('账号 1');
    expect(account.email).toBeUndefined();
    expect(account.windows.map((w) => [w.channel, w.family, w.windowId])).toEqual([
      ['claude', 'claude', '5h'],
      ['gemini', 'gemini', 'weekly'],
      ['gemini-argon', 'gemini', 'weekly'],
    ]);
    expect(account.windows[0]).toMatchObject({
      channelLabel: 'Claude / GPT',
      remainingFraction: 0.82,
      resetsAt: 1_700_003_600_000,
      status: 'ok',
    });
    expect(account.windows[2]).toMatchObject({ remainingFraction: 0, status: 'exhausted' });
    // 非 thirdParty 通道不覆盖展示名，沿用额度卡既有徽标
    expect(account.windows[1]?.channelLabel).toBeUndefined();
    expect(account.windows[2]?.channelLabel).toBeUndefined();
  });

  it('缺省槽位标题回落到 Account N，空快照返回空账号列表', () => {
    const quota = antigravityAccountPoolToOmpQuota(snapshot);
    expect(quota.accounts[0]?.label).toBe('Account 1');

    const empty = antigravityAccountPoolToOmpQuota({
      activeSlot: 1,
      queriedAt: 5,
      accounts: [{ slot: 1, isolated: false, status: 'unknown' }],
    });
    expect(empty).toEqual({ ok: true, accounts: [], queriedAt: 5 });
  });

  it('已登录账号优先用邮箱作为额度卡标题', () => {
    const quota = antigravityAccountPoolToOmpQuota({
      activeSlot: 1,
      queriedAt: 5,
      accounts: [{
        slot: 1,
        isolated: false,
        status: 'ready',
        email: 'account1@example.com',
        quota: { queriedAt: 5, windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 0.5 }] },
      }],
    });
    expect(quota.accounts[0]?.label).toBe('account1@example.com');
  });

  it('已配置但额度未返回的槽先投影为 pending 卡；已失败的槽不伪装查询中', () => {
    const quota = antigravityAccountPoolToOmpQuota({
      activeSlot: 1,
      queriedAt: 5,
      refreshing: true,
      accounts: [
        { slot: 1, isolated: false, status: 'unknown', configured: true },
        { slot: 2, isolated: true, status: 'unknown', configured: true },
        { slot: 3, isolated: true, status: 'auth-required', configured: true },
        { slot: 4, isolated: true, status: 'unknown', configured: false },
      ],
    }, { slotLabel: (slot) => `账号 ${slot}` });
    expect(quota.accounts).toEqual([
      { label: '账号 1', windows: [], pending: true },
      { label: '账号 2', windows: [], pending: true },
    ]);
  });
});
