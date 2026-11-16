import { describe, expect, it } from 'vitest';

import {
  antigravityAccountPoolToOmpQuota,
  antigravityAccountQuotaSummary,
  antigravityAccountRowActions,
  antigravityCanonicalModelId,
  antigravityEffortFromModelId,
  antigravityMultiAccountSupported,
  antigravityQuotaExtraHigherChannels,
  antigravityQuotaLacksChannel,
  antigravityQuotaTone,
  antigravityVisibleAccounts,
  groupOmpQuotaWindows,
  isAntigravityAccountSlot,
  isOmpWeeklyWindow,
  ompAccountStatusTone,
  ompChannelFullName,
  ompChannelMinPercent,
  ompChannelShortName,
  ompWindowPercent,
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

  it('agy 1.5.8 的 XHigh variant 同样归一并还原思考档', () => {
    const variants = [
      'gemini-4-hydrogen-low',
      'gemini-4-hydrogen-medium',
      'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-xhigh',
      'gpt-oss-120b-medium',
    ];
    for (const id of variants.slice(0, 4)) {
      expect(antigravityCanonicalModelId(id, variants)).toBe('gemini-4-hydrogen');
    }
    expect(antigravityEffortFromModelId('gemini-4-hydrogen-xhigh', variants)).toBe('xhigh');
    expect(antigravityCanonicalModelId('gpt-oss-120b-medium', variants)).toBe('gpt-oss-120b-medium');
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

  it('非隔离平台（multiAccountSupported=false）即使槽 2–4 存在快照也只投影默认账号', () => {
    const quota = antigravityAccountPoolToOmpQuota({
      activeSlot: 1,
      queriedAt: 5,
      multiAccountSupported: false,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          email: 'win@example.com',
          quota: { queriedAt: 5, windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 0.9 }] },
        },
        {
          slot: 2,
          isolated: true,
          configured: true,
          status: 'ready',
          quota: { queriedAt: 5, windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 0.5 }] },
        },
      ],
    });
    expect(quota.accounts.map((a) => a.label)).toEqual(['win@example.com']);
  });
});

describe('antigravityMultiAccountSupported 与 antigravityVisibleAccounts', () => {
  it('未加载时保守为 false 且可见列表为空；显式布尔值优先于槽状态推断', () => {
    expect(antigravityMultiAccountSupported(undefined)).toBe(false);
    expect(antigravityVisibleAccounts(undefined)).toEqual([]);

    const unisolated: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: false,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'main@example.com' },
        { slot: 2, isolated: true, status: 'unverified' },
        { slot: 3, isolated: true, status: 'unverified' },
        { slot: 4, isolated: true, status: 'unverified' },
      ],
    };
    expect(antigravityMultiAccountSupported(unisolated)).toBe(false);
    expect(antigravityVisibleAccounts(unisolated).map((a) => a.slot)).toEqual([1]);

    const forcedMulti: AntigravityAccountPoolSnapshot = {
      ...unisolated,
      multiAccountSupported: true,
    };
    expect(antigravityMultiAccountSupported(forcedMulti)).toBe(true);
    expect(antigravityVisibleAccounts(forcedMulti).map((a) => a.slot)).toEqual([1, 2, 3, 4]);
  });

  it('旧版远端未携带 multiAccountSupported 时按备用槽是否全为 unverified 推断', () => {
    const legacyUnisolated: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      accounts: [
        { slot: 1, isolated: false, status: 'ready' },
        { slot: 2, isolated: true, status: 'unverified' },
        { slot: 3, isolated: true, status: 'unverified' },
      ],
    };
    expect(antigravityMultiAccountSupported(legacyUnisolated)).toBe(false);
    expect(antigravityVisibleAccounts(legacyUnisolated).map((a) => a.slot)).toEqual([1]);

    expect(antigravityMultiAccountSupported(snapshot)).toBe(true);
    expect(antigravityVisibleAccounts(snapshot).map((a) => a.slot)).toEqual([1, 2, 3]);
  });

  it('antigravityAccountRowActions：单账号模式不展示选号与退出，未就绪仍保留登录入口', () => {
    const slot1Ready = { slot: 1 as const, isolated: false, configured: true, status: 'ready' as const };
    expect(antigravityAccountRowActions(slot1Ready, 1, false)).toEqual({
      active: false,
      configured: true,
      needsLogin: false,
      showSelect: false,
      showAuthAction: false,
      showRemove: false,
    });
    expect(antigravityAccountRowActions(slot1Ready, 1, true)).toEqual({
      active: true,
      configured: true,
      needsLogin: false,
      showSelect: true,
      showAuthAction: false,
      showRemove: false,
    });

    const slot5Empty = { slot: 5, isolated: true, configured: false, status: 'auth-required' as const };
    expect(antigravityAccountRowActions(slot5Empty, 1, true)).toMatchObject({
      showRemove: true,
      showAuthAction: true,
      showSelect: false,
    });
    expect(antigravityAccountRowActions(slot5Empty, 1, false)).toMatchObject({
      showRemove: false,
    });

    const slot1AuthRequired = { slot: 1 as const, isolated: false, configured: true, status: 'auth-required' as const };
    expect(antigravityAccountRowActions(slot1AuthRequired, 1, false)).toMatchObject({
      needsLogin: true,
      showSelect: false,
      showAuthAction: true,
    });

    const slot1Unknown = { slot: 1 as const, isolated: false, configured: true, status: 'unknown' as const };
    expect(antigravityAccountRowActions(slot1Unknown, 1, false)).toMatchObject({
      needsLogin: false,
      showSelect: false,
      showAuthAction: false,
    });
    expect(antigravityAccountRowActions(slot1Unknown, 1, true)).toMatchObject({
      active: true,
      needsLogin: false,
      showSelect: true,
      showAuthAction: false,
    });

    const slot1Error = { slot: 1 as const, isolated: false, configured: true, status: 'error' as const };
    expect(antigravityAccountRowActions(slot1Error, 1, false)).toMatchObject({
      needsLogin: true,
      showSelect: false,
      showAuthAction: true,
    });
  });

  it('antigravityAccountQuotaSummary：按通道序与 5h→weekly 排序并计算颜色分级；未配置或无数据返回空数组', () => {
    expect(antigravityQuotaTone(31)).toBe('ok');
    expect(antigravityQuotaTone(30)).toBe('warn');
    expect(antigravityQuotaTone(11)).toBe('warn');
    expect(antigravityQuotaTone(10)).toBe('err');
    expect(antigravityQuotaTone(0)).toBe('err');

    expect(antigravityAccountQuotaSummary(undefined)).toEqual([]);
    expect(antigravityAccountQuotaSummary({ configured: false, quota: { queriedAt: 1, windows: [{ channel: 'argon', window: 'weekly', remainingFraction: 1 }] } })).toEqual([]);
    expect(antigravityAccountQuotaSummary({ configured: true, quota: { queriedAt: 1, windows: [] } })).toEqual([]);

    const summary = antigravityAccountQuotaSummary({
      configured: true,
      quota: {
        queriedAt: 1,
        windows: [
          { channel: 'argon', window: 'weekly', remainingFraction: 1.2 },
          { channel: 'gemini', window: 'weekly', remainingFraction: 0.71 },
          { channel: 'gemini', window: '5h', remainingFraction: -0.1 },
          { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.25 },
          { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
          { channel: 'thirdParty', window: '5h', remainingFraction: Number.NaN },
        ],
      },
    });
    expect(summary).toEqual([
      {
        channel: 'thirdParty',
        label: 'Claude',
        fullLabel: 'Claude / GPT',
        windows: [
          { window: '5h', percent: 100, tone: 'ok' },
          { window: 'weekly', percent: 25, tone: 'warn' },
        ],
      },
      {
        channel: 'gemini',
        label: 'Gemini',
        fullLabel: 'Gemini',
        windows: [
          { window: '5h', percent: 0, tone: 'err' },
          { window: 'weekly', percent: 71, tone: 'ok' },
        ],
      },
      {
        channel: 'argon',
        label: 'Argon',
        fullLabel: 'Gemini Argon',
        windows: [
          { window: 'weekly', percent: 100, tone: 'ok' },
        ],
      },
    ]);
  });

  it('isAntigravityAccountSlot 支持扩展槽位（>= 5）并拒绝非法数字', () => {
    expect(isAntigravityAccountSlot(1)).toBe(true);
    expect(isAntigravityAccountSlot(5)).toBe(true);
    expect(isAntigravityAccountSlot(9999)).toBe(true);
    expect(isAntigravityAccountSlot(0)).toBe(false);
    expect(isAntigravityAccountSlot(-1)).toBe(false);
    expect(isAntigravityAccountSlot(1.5)).toBe(false);
    expect(isAntigravityAccountSlot(10000)).toBe(false);
    expect(isAntigravityAccountSlot('2')).toBe(false);
  });

  it('antigravityQuotaLacksChannel 与 antigravityQuotaExtraHigherChannels 识别纯 Gemini 与全通道账号', () => {
    const geminiOnly = {
      queriedAt: 1,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: 1 },
      ],
    };
    const proAccount = {
      queriedAt: 1,
      windows: [
        ...geminiOnly.windows,
        { channel: 'thirdParty' as const, window: '5h' as const, remainingFraction: 0.9 },
        { channel: 'thirdParty' as const, window: 'weekly' as const, remainingFraction: 0.9 },
        { channel: 'argon' as const, window: 'weekly' as const, remainingFraction: 0.9 },
      ],
    };
    expect(antigravityQuotaLacksChannel(undefined, 'thirdParty')).toBe(false);
    expect(antigravityQuotaLacksChannel({ queriedAt: 1, windows: [] }, 'thirdParty')).toBe(false);
    expect(antigravityQuotaLacksChannel(geminiOnly, 'thirdParty')).toBe(true);
    expect(antigravityQuotaLacksChannel(geminiOnly, 'argon')).toBe(true);
    expect(antigravityQuotaLacksChannel(geminiOnly, 'gemini')).toBe(false);
    expect(antigravityQuotaLacksChannel(geminiOnly, 'unknown')).toBe(false);
    expect(antigravityQuotaLacksChannel(proAccount, 'thirdParty')).toBe(false);

    expect(antigravityQuotaExtraHigherChannels(geminiOnly, 'gemini')).toBe(0);
    expect(antigravityQuotaExtraHigherChannels(proAccount, 'gemini')).toBe(2);
    expect(antigravityQuotaExtraHigherChannels(proAccount, 'thirdParty')).toBe(1);
    expect(antigravityQuotaExtraHigherChannels(proAccount, 'argon')).toBe(0);
  });

  it('OmpQuota 共享派生 helper：木桶最小值、健康三态、通道短/全名、周窗判断与分组排序', () => {
    expect(ompWindowPercent({ remainingFraction: undefined })).toBeUndefined();
    expect(ompWindowPercent({ remainingFraction: Number.NaN })).toBeUndefined();
    expect(ompWindowPercent({ remainingFraction: 1.2 })).toBe(100);
    expect(ompWindowPercent({ remainingFraction: -0.1 })).toBe(0);
    expect(ompWindowPercent({ remainingFraction: 0.484 })).toBe(48);

    expect(ompChannelMinPercent([])).toBeUndefined();
    expect(ompChannelMinPercent([{ remainingFraction: undefined }])).toBeUndefined();
    expect(ompChannelMinPercent([{ remainingFraction: 1 }, { remainingFraction: 0.24 }])).toBe(24);
    expect(ompChannelMinPercent([{ remainingFraction: 1 }, { remainingFraction: 0 }])).toBe(0);

    expect(ompAccountStatusTone([])).toBeUndefined();
    expect(ompAccountStatusTone([{ remainingFraction: 0 }, { remainingFraction: 0 }])).toBe('err');
    expect(ompAccountStatusTone([{ remainingFraction: 1 }, { remainingFraction: 0 }])).toBe('warn');
    expect(ompAccountStatusTone([{ remainingFraction: 0.8 }, { remainingFraction: 0.3 }])).toBe('warn');
    expect(ompAccountStatusTone([{ remainingFraction: 0.8 }, { remainingFraction: 0.31 }])).toBe('ok');

    expect(ompChannelShortName('claude', 'Claude / GPT')).toBe('Claude');
    expect(ompChannelShortName('gemini')).toBe('Gemini');
    expect(ompChannelShortName('gemini-argon')).toBe('Argon');
    expect(ompChannelShortName('custom', 'Custom Label')).toBe('Custom Label');
    expect(ompChannelShortName('custom')).toBe('CUSTOM');
    expect(ompChannelShortName()).toBe('Model');

    expect(ompChannelFullName('claude', 'Claude / GPT')).toBe('Claude / GPT');
    expect(ompChannelFullName('claude')).toBe('Claude');
    expect(ompChannelFullName('gemini')).toBe('Gemini');
    expect(ompChannelFullName('gemini-argon')).toBe('Gemini Argon');
    expect(ompChannelFullName('custom')).toBe('CUSTOM');

    const now = 1_700_000_000_000;
    expect(isOmpWeeklyWindow({ windowId: 'weekly', resetsAt: undefined }, now)).toBe(true);
    expect(isOmpWeeklyWindow({ windowId: '7d', resetsAt: undefined }, now)).toBe(true);
    expect(isOmpWeeklyWindow({ windowId: '7day', resetsAt: undefined }, now)).toBe(true);
    expect(isOmpWeeklyWindow({ windowId: '5h', resetsAt: now + 2 * 86_400_000 }, now)).toBe(true);
    expect(isOmpWeeklyWindow({ windowId: '5h', resetsAt: now + 3_600_000 }, now)).toBe(false);

    const grouped = groupOmpQuotaWindows([
      { channel: 'gemini-argon', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 1, resetsAt: undefined, status: 'ok' },
      { channel: 'gemini', windowId: '5h', windowLabel: '5h', remainingFraction: 0.8, resetsAt: undefined, status: 'ok' },
      { channel: 'claude', channelLabel: 'Claude / GPT', windowId: '5h', windowLabel: '5h', remainingFraction: 1, resetsAt: undefined, status: 'ok' },
      { family: 'gemini', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0.4, resetsAt: undefined, status: 'ok' },
    ]);
    expect(grouped.map((g) => g.channel)).toEqual(['claude', 'gemini', 'gemini-argon']);
    expect(grouped[0]?.channelLabel).toBe('Claude / GPT');
    expect(grouped[1]?.windows).toHaveLength(2);
  });
});
