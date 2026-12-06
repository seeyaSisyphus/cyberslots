import { describe, expect, it, vi } from 'vitest';

import {
  ANTIGRAVITY_QUOTA_CLOCK_SKEW_MS,
  ANTIGRAVITY_QUOTA_DISPLAY_MAX_MS,
  ANTIGRAVITY_QUOTA_TTL_MS,
  antigravityAccountAvailableChannels,
  antigravityAccountChannelBadge,
  antigravityAccountModelBlockReason,
  antigravityChannelBadgeWindows,
  antigravityAccountPoolToOmpQuota,
  antigravityAccountQuotaSummary,
  antigravityAccountRowActions,
  antigravityAddedSlot,
  antigravityCanonicalModelId,
  antigravityChannelBottleneckPercent,
  antigravityChannelForModel,
  antigravityDisplayQuota,
  antigravityEffectiveQuotaWindows,
  antigravityEffortFromModelId,
  antigravityLoginInProgress,
  antigravityLoginModalState,
  antigravityModelKey,
  antigravityModelRequiresPro,
  antigravityMultiAccountSupported,
  antigravityPoolQuotaSummary,
  antigravityQuotaCandidatePenalty,
  antigravityQuotaExtraHigherChannels,
  antigravityQuotaHasProChannels,
  antigravityQuotaLacksChannel,
  antigravityQuotaLacksModelAccess,
  antigravityQuotaLacksProChannels,
  antigravityQuotaSummaryChannels,
  antigravityQuotaTone,
  antigravityRefreshableAccount,
  antigravityResolvedSessionSlot,
  antigravitySessionInspectOptions,
  antigravitySessionSwitchOptions,
  antigravityUsageAccountErrors,
  antigravityUsageModelsInclude,
  antigravityUsageModuleVisible,
  antigravityVisibleAccounts,
  classifyAntigravityTier,
  formatAntigravityAccountEmail,
  formatAntigravityAccountLabel,
  groupOmpQuotaWindows,
  isAntigravityAccountSlot,
  isAntigravityWeeklyOnlyFreeQuota,
  isOmpWeeklyWindow,
  ompAccountStatusTone,
  ompChannelFullName,
  ompChannelMinPercent,
  ompChannelShortName,
  ompWindowPercent,
  type AntigravityAccountPoolSnapshot,
} from './antigravity';
import {
  clearAntigravityPoolCache,
  readAntigravityPoolCache,
  resetAntigravityPoolCache,
  subscribeAntigravityPoolCache,
  writeAntigravityPoolCache,
} from './antigravityPoolCache';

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
  it('映射双通道、时间窗、剩余比例与重置时间，并注入槽位标题', () => {
    const quota = antigravityAccountPoolToOmpQuota(snapshot, {
      slotLabel: (slot) => `#${slot}`,
      now: snapshot.queriedAt,
    });

    expect(quota.ok).toBe(true);
    expect(quota.queriedAt).toBe(snapshot.queriedAt);
    expect(quota.accounts).toHaveLength(1);
    const account = quota.accounts[0]!;
    expect(account.label).toBe('#1');
    expect(account.slotLabel).toBeUndefined();
    expect(account.email).toBeUndefined();
    expect(account.windows.map((w) => [w.channel, w.family, w.windowId])).toEqual([
      ['claude', 'claude', '5h'],
      ['gemini', 'gemini', 'weekly'],
    ]);
    expect(account.windows[0]).toMatchObject({
      channelLabel: 'Claude / GPT',
      remainingFraction: 0.82,
      resetsAt: 1_700_003_600_000,
      status: 'ok',
    });
    expect(account.windows[1]).toMatchObject({ remainingFraction: 0.4, status: 'ok' });
    // 非 thirdParty 通道不覆盖展示名，沿用 Gemini 徽标
    expect(account.windows[1]?.channelLabel).toBeUndefined();
  });

  it('缺省槽位标题回落到 #N，空快照返回空账号列表', () => {
    const quota = antigravityAccountPoolToOmpQuota(snapshot, { now: snapshot.queriedAt });
    expect(quota.accounts[0]?.label).toBe('#1');

    const empty = antigravityAccountPoolToOmpQuota({
      activeSlot: 1,
      queriedAt: 5,
      accounts: [{ slot: 1, isolated: false, status: 'unknown' }],
    }, { now: 5 });
    expect(empty).toEqual({ ok: true, accounts: [], queriedAt: 5 });
  });

  it('已登录账号优先用邮箱作为额度卡标题，仅多账号池且有邮箱时附带 slotLabel', () => {
    const singleImplicit = antigravityAccountPoolToOmpQuota({
      activeSlot: 1,
      queriedAt: 5,
      accounts: [{
        slot: 1,
        isolated: false,
        status: 'ready',
        email: 'account1@example.com',
        quota: { queriedAt: 5, windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 0.5 }] },
      }],
    }, { now: 5 });
    expect(singleImplicit.accounts[0]?.label).toBe('account1@example.com');
    expect(singleImplicit.accounts[0]?.slotLabel).toBeUndefined();

    const multi = antigravityAccountPoolToOmpQuota({
      activeSlot: 1,
      queriedAt: 5,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          status: 'ready',
          email: 'account1@example.com',
          quota: { queriedAt: 5, windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 0.5 }] },
        },
        {
          slot: 2,
          isolated: true,
          status: 'ready',
          email: '   ',
          quota: { queriedAt: 5, windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 0.8 }] },
        },
      ],
    }, { slotLabel: (slot) => `#${slot}`, now: 5 });
    expect(multi.accounts[0]).toMatchObject({ slot: 1, slotLabel: '#1', label: 'account1@example.com' });
    // 空白邮箱按缺失处理，标题回落槽位名且不重复下发 slotLabel
    expect(multi.accounts[1]?.label).toBe('#2');
    expect(multi.accounts[1]?.slotLabel).toBeUndefined();
  });

  it('已配置但额度未返回的槽（含旧读数超期但后台正在重刷的 ready 槽）统一投影为 pending 卡；非刷新结束或已失败的槽不伪装查询中', () => {
    const quota = antigravityAccountPoolToOmpQuota({
      activeSlot: 1,
      queriedAt: 5,
      refreshing: true,
      accounts: [
        { slot: 1, isolated: false, status: 'unknown', configured: true },
        { slot: 2, isolated: true, status: 'ready', configured: true, email: 'slot2@example.com' },
        { slot: 3, isolated: true, status: 'auth-required', configured: true },
        { slot: 4, isolated: true, status: 'unknown', configured: false },
        { slot: 5, isolated: true, status: 'error', configured: true, error: 'boom' },
        { slot: 6, isolated: true, status: 'restricted', configured: true },
        { slot: 7, isolated: true, status: 'unknown', configured: true, login: { status: 'waiting-for-code' } },
      ],
    }, { slotLabel: (slot) => `#${slot}`, now: 5 });
    expect(quota.accounts).toEqual([
      { slot: 1, label: '#1', windows: [], pending: true },
      { slot: 2, slotLabel: '#2', label: 'slot2@example.com', windows: [], pending: true },
    ]);

    // refreshing 明确收尾后不再挂出无止境的「查询中」占位卡
    const settled = antigravityAccountPoolToOmpQuota({
      activeSlot: 1,
      queriedAt: 5,
      refreshing: false,
      accounts: [
        { slot: 1, isolated: false, status: 'unknown', configured: true },
        { slot: 2, isolated: true, status: 'ready', configured: true },
      ],
    }, { now: 5 });
    expect(settled.accounts).toEqual([]);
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
    }, { now: 5 });
    expect(quota.accounts.map((a) => a.label)).toEqual(['win@example.com']);
    expect(quota.accounts[0]?.slotLabel).toBeUndefined();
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

    const slot2Restricted = { slot: 2, isolated: true, configured: true, status: 'restricted' as const };
    expect(antigravityAccountRowActions(slot2Restricted, 1, true)).toEqual({
      active: false,
      configured: true,
      needsLogin: true,
      showSelect: false,
      showAuthAction: true,
      showRemove: true,
    });

    const slot3LoggingIn = {
      slot: 3,
      isolated: true,
      configured: true,
      email: 'slot3@example.com',
      status: 'unknown' as const,
      login: { status: 'waiting-for-code' as const, authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?client_id=FAKE' },
    };
    expect(antigravityLoginInProgress(slot3LoggingIn)).toBe(true);
    expect(antigravityAccountRowActions(slot3LoggingIn, 1, true)).toEqual({
      active: false,
      configured: true,
      needsLogin: true,
      showSelect: false,
      showAuthAction: true,
      showRemove: true,
    });
    expect(antigravitySessionSwitchOptions({
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [slot1Ready, slot3LoggingIn],
    }, 1, 'gemini-3-flash').find((o) => o.slot === 3)).toMatchObject({
      selectable: false,
      disabledReason: 'auth-required',
    });
  });

  it('antigravityAccountQuotaSummary：按通道序与 5h→weekly 排序并计算颜色分级；未配置或无数据返回空数组', () => {
    expect(antigravityQuotaTone(31)).toBe('ok');
    expect(antigravityQuotaTone(30)).toBe('warn');
    expect(antigravityQuotaTone(11)).toBe('warn');
    expect(antigravityQuotaTone(10)).toBe('err');
    expect(antigravityQuotaTone(0)).toBe('err');

    expect(antigravityAccountQuotaSummary(undefined)).toEqual([]);
    expect(antigravityAccountQuotaSummary({ configured: false, quota: { queriedAt: 1, windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 1 }] } })).toEqual([]);
    expect(antigravityAccountQuotaSummary({ configured: true, quota: { queriedAt: 1, windows: [] } })).toEqual([]);

    const summary = antigravityAccountQuotaSummary({
      configured: true,
      quota: {
        queriedAt: 1,
        windows: [
          { channel: 'gemini', window: 'weekly', remainingFraction: 0.71 },
          { channel: 'gemini', window: '5h', remainingFraction: -0.1 },
          { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.25 },
          { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
          { channel: 'thirdParty', window: '5h', remainingFraction: Number.NaN },
        ],
      },
    }, 1);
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
      ],
    };
    expect(antigravityQuotaLacksChannel(undefined, 'thirdParty')).toBe(false);
    expect(antigravityQuotaLacksChannel({ queriedAt: 1, windows: [] }, 'thirdParty')).toBe(false);
    expect(antigravityQuotaLacksChannel(geminiOnly, 'thirdParty')).toBe(true);
    expect(antigravityQuotaLacksChannel(geminiOnly, 'gemini')).toBe(false);
    expect(antigravityQuotaLacksChannel(geminiOnly, 'unknown')).toBe(false);
    expect(antigravityQuotaLacksChannel(proAccount, 'thirdParty')).toBe(false);

    expect(antigravityQuotaExtraHigherChannels(geminiOnly, 'gemini')).toBe(0);
    expect(antigravityQuotaExtraHigherChannels(proAccount, 'gemini')).toBe(1);
    expect(antigravityQuotaExtraHigherChannels(proAccount, 'thirdParty')).toBe(0);
  });

  it('Pro 模型识别与 Pro 优先级代价值：neon/carbon/argon/orchestrator/claude 优先留驻 Pro 账号，hydrogen/flash 开放给纯 Gemini 号', () => {
    expect(antigravityModelRequiresPro('gemini-4-hydrogen')).toBe(false);
    expect(antigravityModelRequiresPro('gemini-4-hydrogen-xhigh')).toBe(false);
    expect(antigravityModelRequiresPro('gemini-4-neon')).toBe(true);
    expect(antigravityModelRequiresPro('gemini-4-carbon')).toBe(true);
    expect(antigravityModelRequiresPro('gemini-4-argon')).toBe(true);
    expect(antigravityModelRequiresPro('gemini-pro-orchestrator-g1-pro')).toBe(true);
    expect(antigravityModelRequiresPro('gemini-pro-orchestrator-neon')).toBe(true);
    expect(antigravityModelRequiresPro('claude-sonnet-4-6')).toBe(true);
    expect(antigravityModelRequiresPro('gemini-3.8-flash')).toBe(false);

    expect(antigravityChannelForModel('gemini-pro-orchestrator-g1-pro')).toBe('gemini');
    expect(antigravityChannelForModel('google-antigravity/gemini-pro-orchestrator-g1-pro-high')).toBe('gemini');
    expect(antigravityChannelForModel('gemini-pro-orchestrator-argon')).toBe('gemini');
    expect(antigravityChannelForModel('Orchestrator (Argon)')).toBe('gemini');
    expect(antigravityChannelForModel('gemini-pro-orchestrator-neon')).toBe('gemini');
    expect(antigravityChannelForModel('gemini-pro-orchestrator')).toBe('gemini');
    expect(antigravityChannelForModel('gemini-4-neon')).toBe('gemini');

    const freeAccount = {
      queriedAt: 1,
      windows: [{ channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 }],
    };
    const proFull = {
      queriedAt: 1,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'thirdParty' as const, window: '5h' as const, remainingFraction: 1 },
      ],
    };

    expect(antigravityQuotaHasProChannels(freeAccount)).toBe(false);
    expect(antigravityQuotaLacksProChannels(freeAccount)).toBe(true);
    expect(antigravityQuotaHasProChannels(proFull)).toBe(true);
    expect(antigravityQuotaLacksProChannels(proFull)).toBe(false);
    expect(antigravityQuotaLacksProChannels(undefined)).toBe(false);

    // gemini-4-neon / gemini-4-argon 优先 Pro 号，未知账号居中，明确免费号垫底
    expect(antigravityQuotaCandidatePenalty(proFull, 'gemini-4-neon')).toBeLessThan(
      antigravityQuotaCandidatePenalty(undefined, 'gemini-4-neon'),
    );
    expect(antigravityQuotaCandidatePenalty(undefined, 'gemini-4-neon')).toBeLessThan(
      antigravityQuotaCandidatePenalty(freeAccount, 'gemini-4-neon'),
    );
    expect(antigravityQuotaCandidatePenalty(proFull, 'gemini-4-argon')).toBe(1);
    expect(antigravityQuotaCandidatePenalty(undefined, 'gemini-4-argon')).toBe(5);
    expect(antigravityQuotaCandidatePenalty(freeAccount, 'gemini-4-argon')).toBe(10);
    // gemini-4-hydrogen / gemini-3.8-flash 优先消耗纯 Gemini 号，保护 Pro 号
    expect(antigravityQuotaCandidatePenalty(freeAccount, 'gemini-4-hydrogen')).toBeLessThan(
      antigravityQuotaCandidatePenalty(proFull, 'gemini-4-hydrogen'),
    );
    expect(antigravityQuotaCandidatePenalty(freeAccount, 'gemini-3.8-flash')).toBeLessThan(
      antigravityQuotaCandidatePenalty(proFull, 'gemini-3.8-flash'),
    );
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
    expect(ompChannelShortName('gemini-argon')).toBe('Gemini');
    expect(ompChannelShortName('custom', 'Custom Label')).toBe('Custom Label');
    expect(ompChannelShortName('custom')).toBe('CUSTOM');
    expect(ompChannelShortName()).toBe('Model');

    expect(ompChannelFullName('claude', 'Claude / GPT')).toBe('Claude / GPT');
    expect(ompChannelFullName('claude')).toBe('Claude');
    expect(ompChannelFullName('gemini')).toBe('Gemini');
    expect(ompChannelFullName('gemini-argon')).toBe('Gemini');
    expect(ompChannelFullName('custom')).toBe('CUSTOM');

    const now = 1_700_000_000_000;
    expect(isOmpWeeklyWindow({ windowId: 'weekly', resetsAt: undefined }, now)).toBe(true);
    expect(isOmpWeeklyWindow({ windowId: '7d', resetsAt: undefined }, now)).toBe(true);
    expect(isOmpWeeklyWindow({ windowId: '7day', resetsAt: undefined }, now)).toBe(true);
    expect(isOmpWeeklyWindow({ windowId: '5h', resetsAt: now + 2 * 86_400_000 }, now)).toBe(true);
    expect(isOmpWeeklyWindow({ windowId: '5h', resetsAt: now + 3_600_000 }, now)).toBe(false);

    const grouped = groupOmpQuotaWindows([
      { channel: 'gemini-argon' as never, windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 1, resetsAt: undefined, status: 'ok' },
      { channel: 'gemini', windowId: '5h', windowLabel: '5h', remainingFraction: 0.8, resetsAt: undefined, status: 'ok' },
      { channel: 'claude', channelLabel: 'Claude / GPT', windowId: '5h', windowLabel: '5h', remainingFraction: 1, resetsAt: undefined, status: 'ok' },
      { family: 'gemini', windowId: 'weekly', windowLabel: 'weekly', remainingFraction: 0.4, resetsAt: undefined, status: 'ok' },
    ]);
    expect(grouped.map((g) => g.channel)).toEqual(['claude', 'gemini']);
    expect(grouped[0]?.channelLabel).toBe('Claude / GPT');
    expect(grouped[1]?.windows).toHaveLength(3);
  });

  it('antigravitySessionSwitchOptions：单账号隐藏；Pro 模型禁选已坐实免费号且始终按槽位升序', () => {
    const unisolated: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: false,
      accounts: [{ slot: 1, isolated: false, configured: true, status: 'ready' }],
    };
    expect(antigravitySessionSwitchOptions(unisolated, 1, 'gemini-4-hydrogen')).toEqual([]);

    const multi: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1_700_000_000_000,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          email: 'free-current@example.com',
          quota: {
            queriedAt: 1,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 1 }],
          },
        },
        { slot: 2, isolated: true, configured: true, status: 'unknown', email: 'pending@example.com' },
        {
          slot: 3,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'pro@example.com',
          quota: {
            queriedAt: 1,
            windows: [
              { channel: 'thirdParty', window: '5h', remainingFraction: 0.9 },
              { channel: 'gemini', window: '5h', remainingFraction: 1 },
            ],
          },
        },
        {
          slot: 4,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'other-free@example.com',
          quota: {
            queriedAt: 1,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 1 }],
          },
        },
        { slot: 5, isolated: true, configured: false, status: 'auth-required' },
        { slot: 6, isolated: true, configured: true, status: 'restricted', email: 'banned@example.com' },
      ],
    };

    const neonOpts = antigravitySessionSwitchOptions(multi, 1, 'gemini-4-neon', 1);
    // 始终按槽位升序排列，不因当前绑定、Pro 权限、参考缓存或不可用状态重排
    expect(neonOpts.map((o) => o.slot)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(neonOpts.find((o) => o.slot === 3)).toMatchObject({
      selectable: true,
      hasPro: true,
      proMissingForModel: false,
      current: false,
    });
    expect(neonOpts.find((o) => o.slot === 2)).toMatchObject({
      selectable: true,
      hasPro: undefined,
      proMissingForModel: false,
    });
    expect(neonOpts.find((o) => o.slot === 1)).toMatchObject({
      current: true,
      selectable: false,
      proMissingForModel: true,
      disabledReason: 'current',
    });
    expect(neonOpts.find((o) => o.slot === 4)).toMatchObject({
      selectable: false,
      hasPro: false,
      proMissingForModel: true,
      disabledReason: 'pro-missing',
    });
    expect(neonOpts.find((o) => o.slot === 5)?.disabledReason).toBe('auth-required');
    expect(neonOpts.find((o) => o.slot === 6)?.disabledReason).toBe('restricted');

    // Hydrogen 与普通 Gemini 模型允许切到其他已登录纯 Gemini 号
    const hydrogenOpts = antigravitySessionSwitchOptions(multi, 1, 'gemini-4-hydrogen', 1);
    expect(hydrogenOpts.find((o) => o.slot === 4)).toMatchObject({
      selectable: true,
      proMissingForModel: false,
    });
    expect(hydrogenOpts.find((o) => o.slot === 4)?.disabledReason).toBeUndefined();
    const flashOpts = antigravitySessionSwitchOptions(multi, 1, 'gemini-3-flash', 1);
    const slot4Flash = flashOpts.find((o) => o.slot === 4);
    expect(slot4Flash).toMatchObject({
      selectable: true,
      proMissingForModel: false,
    });
    expect(slot4Flash?.disabledReason).toBeUndefined();

    // 乱序输入混合：超 30m 参考缓存槽(7)、实时 Pro(8,9,12)、缺 Pro 免费号(10)、当前槽(11) -> 严格按槽位升序 [7..12]
    const now = 1_700_000_000_000;
    const staleAt = now - ANTIGRAVITY_QUOTA_TTL_MS - 60_000;
    const mixedOrderPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 11,
      queriedAt: now,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 12,
          isolated: true,
          configured: true,
          status: 'ready',
          quota: { queriedAt: now, windows: [{ channel: 'thirdParty', window: '5h', remainingFraction: 0.8 }] },
        },
        {
          slot: 7,
          isolated: true,
          configured: true,
          status: 'ready',
          staleQuota: { queriedAt: staleAt, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.7 }] },
        },
        {
          slot: 11,
          isolated: true,
          configured: true,
          status: 'ready',
          quota: { queriedAt: now, windows: [{ channel: 'thirdParty', window: '5h', remainingFraction: 0.5 }] },
        },
        {
          slot: 8,
          isolated: true,
          configured: true,
          status: 'ready',
          quota: { queriedAt: now, windows: [{ channel: 'thirdParty', window: '5h', remainingFraction: 0.9 }] },
        },
        {
          slot: 10,
          isolated: true,
          configured: true,
          status: 'ready',
          quota: { queriedAt: now, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 1 }] },
        },
        {
          slot: 9,
          isolated: true,
          configured: true,
          status: 'ready',
          quota: { queriedAt: now, windows: [{ channel: 'thirdParty', window: '5h', remainingFraction: 0.6 }] },
        },
      ],
    };
    expect(antigravitySessionSwitchOptions(mixedOrderPool, 11, 'claude-opus-4-6', now).map((o) => o.slot)).toEqual([
      7, 8, 9, 10, 11, 12,
    ]);
    expect(antigravitySessionInspectOptions(mixedOrderPool, 11, 'claude-opus-4-6', now).map((o) => o.slot)).toEqual([
      7, 8, 9, 10, 11, 12,
    ]);
  });

  it('antigravityModelKey 保留模型名内嵌等级（如 gpt-oss-120b-medium），仅剥离外挂思考后缀', () => {
    expect(antigravityModelKey('gpt-oss-120b-medium')).toBe('gpt-oss-120b-medium');
    expect(antigravityModelKey('gpt-oss-120b-medium-high')).toBe('gpt-oss-120b-medium');
    expect(antigravityModelKey('gemini-4-hydrogen-high')).toBe('gemini-4-hydrogen');
  });

  it('antigravityQuotaLacksModelAccess 与 antigravitySessionSwitchOptions 按目标模型精确校验通道权限（channel-missing）', () => {
    const thirdPartyOnlyQuota = {
      queriedAt: 1,
      windows: [
        { channel: 'thirdParty' as const, window: '5h' as const, remainingFraction: 1 },
      ],
    };
    const dualChannelProQuota = {
      queriedAt: 1,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'thirdParty' as const, window: 'weekly' as const, remainingFraction: 0.8 },
      ],
    };
    expect(antigravityQuotaLacksModelAccess(thirdPartyOnlyQuota, 'gemini-4-argon')).toBe(true);
    expect(antigravityQuotaLacksModelAccess(thirdPartyOnlyQuota, 'gemini-pro-orchestrator-g1-pro')).toBe(true);
    expect(antigravityQuotaLacksModelAccess(thirdPartyOnlyQuota, 'claude-opus-4-6')).toBe(false);
    expect(antigravityQuotaLacksModelAccess(dualChannelProQuota, 'claude-opus-4-6')).toBe(false);
    expect(antigravityQuotaLacksModelAccess(dualChannelProQuota, 'gemini-4-argon')).toBe(false);
    expect(antigravityQuotaLacksModelAccess(dualChannelProQuota, 'gemini-pro-orchestrator-g1-pro')).toBe(false);
    expect(antigravityQuotaLacksModelAccess(thirdPartyOnlyQuota, 'gemini-pro-orchestrator-neon')).toBe(true);

    const proSplitPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          quota: { queriedAt: 1, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 1 }] },
        },
        { slot: 2, isolated: true, configured: true, status: 'ready', quota: thirdPartyOnlyQuota },
        { slot: 3, isolated: true, configured: true, status: 'ready', quota: dualChannelProQuota },
      ],
    };

    const argonOpts = antigravitySessionSwitchOptions(proSplitPool, 1, 'gemini-4-argon', 1);
    expect(argonOpts.find((o) => o.slot === 2)).toMatchObject({
      selectable: false,
      proMissingForModel: false,
      channelMissingForModel: true,
      disabledReason: 'channel-missing',
    });
    expect(argonOpts.find((o) => o.slot === 3)).toMatchObject({
      selectable: true,
      proMissingForModel: false,
    });

    const orchArgonOpts = antigravitySessionSwitchOptions(proSplitPool, 1, 'gemini-pro-orchestrator-g1-pro', 1);
    expect(orchArgonOpts.find((o) => o.slot === 2)).toMatchObject({
      selectable: false,
      proMissingForModel: false,
      channelMissingForModel: true,
      disabledReason: 'channel-missing',
    });
    expect(orchArgonOpts.find((o) => o.slot === 3)).toMatchObject({
      selectable: true,
      proMissingForModel: false,
    });

    const claudeOpts = antigravitySessionSwitchOptions(proSplitPool, 1, 'claude-opus-4-6', 1);
    expect(claudeOpts.find((o) => o.slot === 3)).toMatchObject({
      selectable: true,
      proMissingForModel: false,
    });
    expect(claudeOpts.find((o) => o.slot === 2)).toMatchObject({
      selectable: true,
      proMissingForModel: false,
    });
  });

  it('antigravitySessionSwitchOptions 结合真实 catalogModels / usageModels / tier 放行仅含 Hydrogen 的非 3P 账号并精确拦截缺模型槽', () => {
    const now = 1_700_000_000_000;
    const pool: AntigravityAccountPoolSnapshot = {
      activeSlot: 7,
      queriedAt: now,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 7,
          isolated: true,
          configured: true,
          status: 'ready',
          tier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
          catalogModels: ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator', 'claude-opus-5-5'],
          quota: {
            queriedAt: now,
            windows: [
              { channel: 'gemini', window: '5h', remainingFraction: 1 },
              { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
            ],
          },
        },
        {
          slot: 6,
          isolated: true,
          configured: true,
          status: 'ready',
          usageModels: {
            gemini: ['Gemini 4 Neon', 'Gemini 4 Hydrogen', 'Orchestrator (Carbon)'],
            thirdParty: ['Claude Opus 5.5'],
          },
          quota: {
            queriedAt: now,
            windows: [
              { channel: 'gemini', window: '5h', remainingFraction: 1 },
              { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
            ],
          },
        },
        {
          slot: 10,
          isolated: true,
          configured: true,
          status: 'ready',
          tier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
          catalogModels: ['gemini-4-hydrogen'],
          usageModels: { gemini: ['Gemini 4 Hydrogen'] },
          quota: {
            queriedAt: now,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.3 }],
          },
        },
        {
          slot: 13,
          isolated: true,
          configured: true,
          status: 'ready',
          usageModels: { gemini: ['Gemini 4 Hydrogen'] },
          quota: {
            queriedAt: now,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 1 }],
          },
        },
        {
          slot: 15,
          isolated: true,
          configured: true,
          status: 'ready',
          tier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
          usageModels: {
            gemini: ['Gemini 4 Hydrogen', 'Gemini 3.8 Flash'],
            thirdParty: ['Claude Opus 4.6', 'Claude Sonnet 4.6'],
          },
          quota: {
            queriedAt: now,
            windows: [
              { channel: 'gemini', window: '5h', remainingFraction: 1 },
              { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
            ],
          },
        },
      ],
    };

    // Hydrogen（含思考档后缀）：#10 / #13 虽无 thirdParty 通道，但目录 /usage 明确含 Hydrogen → 可选且不报 pro-missing
    const hydrogenOpts = antigravitySessionSwitchOptions(pool, 7, 'gemini-4-hydrogen-xhigh', now);
    expect(hydrogenOpts.find((o) => o.slot === 10)).toMatchObject({
      selectable: true,
      proMissingForModel: false,
    });
    expect(hydrogenOpts.find((o) => o.slot === 13)).toMatchObject({
      selectable: true,
      proMissingForModel: false,
    });

    // Neon（高阶 Pro 模型）：#10/#13 无 Neon 且无 thirdParty → pro-missing；#15 有 thirdParty 但 /usage 不含 Neon → model-unsupported
    const neonOpts = antigravitySessionSwitchOptions(pool, 7, 'gemini-4-neon', now);
    expect(neonOpts.find((o) => o.slot === 6)?.selectable).toBe(true);
    expect(neonOpts.find((o) => o.slot === 10)).toMatchObject({
      selectable: false,
      proMissingForModel: true,
      disabledReason: 'pro-missing',
    });
    expect(neonOpts.find((o) => o.slot === 13)).toMatchObject({
      selectable: false,
      proMissingForModel: true,
      disabledReason: 'pro-missing',
    });
    expect(neonOpts.find((o) => o.slot === 15)).toMatchObject({
      selectable: false,
      proMissingForModel: false,
      disabledReason: 'model-unsupported',
    });

    // Claude Opus 5.5：#10/#13 缺 thirdParty → pro-missing；#15 仅含 4.6 → model-unsupported
    const opus55Opts = antigravitySessionSwitchOptions(pool, 7, 'claude-opus-5-5', now);
    expect(opus55Opts.find((o) => o.slot === 13)?.disabledReason).toBe('pro-missing');
    expect(opus55Opts.find((o) => o.slot === 15)?.disabledReason).toBe('model-unsupported');

    // Orchestrator (Carbon)（slug 不含 carbon 字样）：传 modelDisplayName 后 #6 经 /usage 匹配放行，#13 仍拦截
    const orchCarbonOpts = antigravitySessionSwitchOptions(pool, 7, 'gemini-pro-orchestrator', {
      now,
      modelDisplayName: 'Orchestrator (Carbon)',
    });
    expect(orchCarbonOpts.find((o) => o.slot === 6)?.selectable).toBe(true);
    expect(orchCarbonOpts.find((o) => o.slot === 13)?.disabledReason).toBe('pro-missing');
  });

  it('antigravityUsageAccountErrors 过滤未配置/已退出登录槽位（configured === false），保留已配置槽位的真实报错', () => {
    const out = antigravityUsageAccountErrors({
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'error', error: 'host offline' },
        {
          slot: 2,
          isolated: true,
          configured: true,
          status: 'auth-required',
          error: 'quota timeout',
          quota: { queriedAt: 1, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.5 }] },
        },
        { slot: 5, isolated: true, configured: false, status: 'error', error: 'authentication failed or timed out' },
      ],
    });
    expect(out.map((a) => a.slot)).toEqual([1, 2]);
  });

  it('Argon 并入 Gemini 主池后统一使用 gemini 通道、Pro 门禁与 Gemini 展示名', () => {
    const proQuota = {
      queriedAt: 1,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 0.99 },
        { channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: 0.99 },
        { channel: 'thirdParty' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'thirdParty' as const, window: 'weekly' as const, remainingFraction: 1 },
      ],
    };
    const thirdPartyOnlyQuota = {
      queriedAt: 1,
      windows: [{ channel: 'thirdParty' as const, window: '5h' as const, remainingFraction: 1 }],
    };
    const freeQuota = {
      queriedAt: 1,
      windows: [{ channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 }],
    };

    expect(antigravityQuotaLacksModelAccess(proQuota, 'gemini-4-argon')).toBe(false);
    expect(antigravityQuotaLacksModelAccess(thirdPartyOnlyQuota, 'gemini-4-argon')).toBe(true);
    expect(antigravityQuotaLacksModelAccess(freeQuota, 'gemini-4-argon')).toBe(true);

    expect(antigravityQuotaCandidatePenalty(proQuota, 'gemini-4-argon')).toBe(1);
    expect(antigravityQuotaCandidatePenalty(undefined, 'gemini-4-argon')).toBe(5);
    expect(antigravityQuotaCandidatePenalty(freeQuota, 'gemini-4-argon')).toBe(10);

    expect(antigravityAccountAvailableChannels({ quota: proQuota })).toEqual(new Set(['gemini', 'thirdParty']));

    const mergedPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', quota: freeQuota },
        { slot: 8, isolated: true, configured: true, status: 'ready', email: 'merged@example.com', quota: proQuota },
      ],
    };
    const switchOpts = antigravitySessionSwitchOptions(mergedPool, 1, 'gemini-4-argon', 1);
    const slot8 = switchOpts.find((o) => o.slot === 8)!;
    expect(slot8).toMatchObject({
      selectable: true,
      hasPro: true,
      proMissingForModel: false,
    });
    expect(slot8.channelMissingForModel).toBeUndefined();
    expect(slot8.quotaSummary.find((s) => s.channel === 'gemini')).toMatchObject({
      label: 'Gemini',
      fullLabel: 'Gemini',
    });

    const projected = antigravityAccountPoolToOmpQuota(mergedPool, { now: 1 });
    const mergedAcc = projected.accounts.find((a) => a.label === 'merged@example.com')!;
    expect(mergedAcc.windows.filter((w) => w.channel === 'gemini').every((w) => w.channelLabel === undefined)).toBe(true);
    expect(ompChannelShortName('gemini')).toBe('Gemini');
    expect(ompChannelFullName('gemini')).toBe('Gemini');
  });
});

describe('antigravityPoolQuotaSummary · 用量小窗通道总油箱聚合', () => {
  const NOW = 1_700_000_000_000;

  it('空池、未安装/错误无额度时返回空且不 pending；首次刷新已配置槽时返回 pending', () => {
    expect(antigravityPoolQuotaSummary(undefined, NOW)).toEqual({
      multiAccount: false,
      pending: false,
      channels: [],
    });
    expect(
      antigravityPoolQuotaSummary(
        {
          activeSlot: 1,
          queriedAt: 0,
          multiAccountSupported: false,
          accounts: [{ slot: 1, isolated: false, configured: true, status: 'error', error: 'agy not found' }],
        },
        NOW,
      ),
    ).toEqual({
      multiAccount: false,
      pending: false,
      channels: [],
    });
    expect(
      antigravityPoolQuotaSummary(
        {
          activeSlot: 1,
          queriedAt: 0,
          multiAccountSupported: true,
          refreshing: true,
          accounts: [
            { slot: 1, isolated: false, configured: true, status: 'unknown' },
            { slot: 2, isolated: true, configured: false, status: 'auth-required' },
          ],
        },
        NOW,
      ),
    ).toEqual({
      multiAccount: false,
      pending: true,
      channels: [],
    });
    expect(
      antigravityPoolQuotaSummary(
        {
          activeSlot: 1,
          queriedAt: 0,
          multiAccountSupported: true,
          refreshing: true,
          accounts: [
            { slot: 1, isolated: false, configured: true, status: 'ready' },
            { slot: 2, isolated: true, configured: true, status: 'ready' },
          ],
        },
        NOW,
      ),
    ).toEqual({
      multiAccount: true,
      pending: true,
      channels: [],
    });
  });

  it('单账号：按通道 min(5h, 7d) 取木桶余量并提取瓶颈窗 resetsAt 与窗口明细', () => {
    const r5h = NOW + 3_600_000;
    const r7d = NOW + 48 * 3_600_000;
    const summary = antigravityPoolQuotaSummary(
      {
        activeSlot: 1,
        queriedAt: NOW,
        multiAccountSupported: false,
        accounts: [
          {
            slot: 1,
            isolated: false,
            configured: true,
            status: 'ready',
            quota: {
              queriedAt: NOW,
              windows: [
                { channel: 'thirdParty', window: '5h', remainingFraction: 0.9, resetsAt: r5h },
                { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.25, resetsAt: r7d },
                { channel: 'gemini', window: '5h', remainingFraction: 0, resetsAt: r5h },
                { channel: 'gemini', window: 'weekly', remainingFraction: 0.8, resetsAt: r7d },
              ],
            },
          },
        ],
      },
      NOW,
    );
    expect(summary.multiAccount).toBe(false);
    expect(summary.pending).toBe(false);
    expect(summary.channels).toEqual([
      {
        channel: 'thirdParty',
        label: 'Claude',
        fullLabel: 'Claude / GPT',
        percent: 25,
        tone: 'warn',
        availableAccounts: 1,
        totalAccounts: 1,
        resetsAt: r7d,
        singleAccountWindows: [
          { window: '5h', percent: 90, tone: 'ok' },
          { window: 'weekly', percent: 25, tone: 'warn' },
        ],
      },
      {
        channel: 'gemini',
        label: 'Gemini',
        fullLabel: 'Gemini',
        percent: 0,
        tone: 'err',
        availableAccounts: 0,
        totalAccounts: 1,
        resetsAt: r5h,
        singleAccountWindows: [
          { window: '5h', percent: 0, tone: 'err' },
          { window: 'weekly', percent: 80, tone: 'ok' },
        ],
      },
    ]);
  });

  it('多账号舰队：免费号不稀释 Pro 通道分母，单通道冷却不误伤其他通道，极低非零余量保底 1%', () => {
    const cdClaude = NOW + 1_800_000;
    const resetExhausted = NOW + 900_000;
    const summary = antigravityPoolQuotaSummary(
      {
        activeSlot: 1,
        queriedAt: NOW,
        multiAccountSupported: true,
        accounts: [
          // 槽 1：双通道 Pro，Claude 处于 429 冷却（不得误伤 Gemini）
          {
            slot: 1,
            isolated: false,
            configured: true,
            status: 'ready',
            cooldownUntil: cdClaude,
            cooldowns: { thirdParty: cdClaude },
            quota: {
              queriedAt: NOW,
              windows: [
                { channel: 'thirdParty', window: '5h', remainingFraction: 0.8 },
                { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.8 },
                { channel: 'gemini', window: '5h', remainingFraction: 1 },
                { channel: 'gemini', window: 'weekly', remainingFraction: 0.6 },
              ],
            },
          },
          // 槽 2：Pro，Claude 60%，Gemini 木桶 40%
          {
            slot: 2,
            isolated: true,
            configured: true,
            status: 'ready',
            quota: {
              queriedAt: NOW,
              windows: [
                { channel: 'thirdParty', window: '5h', remainingFraction: 0.6 },
                { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.9 },
                { channel: 'gemini', window: '5h', remainingFraction: 0.4 },
                { channel: 'gemini', window: 'weekly', remainingFraction: 0.9 },
              ],
            },
          },
          // 槽 3：纯免费 Gemini 号（无 Claude 桶），Gemini 100%
          {
            slot: 3,
            isolated: true,
            configured: true,
            status: 'ready',
            quota: {
              queriedAt: NOW,
              windows: [
                { channel: 'gemini', window: '5h', remainingFraction: 1 },
                { channel: 'gemini', window: 'weekly', remainingFraction: 1 },
              ],
            },
          },
          // 槽 4：受限 Pro 号，Claude/Gemini 有效余量归 0（受限号不给虚假自动恢复时间，另设槽 5 测耗尽恢复与 1% 保底）
          {
            slot: 4,
            isolated: true,
            configured: true,
            status: 'restricted',
            quota: {
              queriedAt: NOW,
              windows: [
                { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.9 },
                { channel: 'gemini', window: 'weekly', remainingFraction: 0.9 },
              ],
            },
          },
          // 槽 5：Gemini 已耗尽带 resetsAt（验证多号恢复取最快可用恢复时刻）
          {
            slot: 5,
            isolated: true,
            configured: true,
            status: 'ready',
            quota: {
              queriedAt: NOW,
              windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 0, resetsAt: resetExhausted }],
            },
          },
        ],
      },
      NOW,
    );

    expect(summary.multiAccount).toBe(true);
    // Claude：槽 1(冷却→0) + 槽 2(60) + 槽 4(受限→0) = 60 / 3 = 20%，1/3 可用，恢复取槽 1 冷却
    expect(summary.channels.find((c) => c.channel === 'thirdParty')).toEqual({
      channel: 'thirdParty',
      label: 'Claude',
      fullLabel: 'Claude / GPT',
      percent: 20,
      tone: 'warn',
      availableAccounts: 1,
      totalAccounts: 3,
      resetsAt: cdClaude,
    });
    // Gemini：槽 1(60) + 槽 2(40) + 槽 3(100) + 槽 4(受限→0) + 槽 5(0) = 200 / 5 = 40%，3/5 可用，恢复取槽 5
    expect(summary.channels.find((c) => c.channel === 'gemini')).toEqual({
      channel: 'gemini',
      label: 'Gemini',
      fullLabel: 'Gemini',
      percent: 40,
      tone: 'ok',
      availableAccounts: 3,
      totalAccounts: 5,
      resetsAt: resetExhausted,
    });
    expect(summary.channels).toHaveLength(2);

    // 附加验证：1/4 极微弱剩余（总和 1 / 4 = 0.25）存在可用号时保底 1%，不谎报 0%
    const tinySummary = antigravityPoolQuotaSummary(
      {
        activeSlot: 1,
        queriedAt: NOW,
        multiAccountSupported: true,
        accounts: [1, 2, 3, 4].map((slot) => ({
          slot,
          isolated: slot > 1,
          configured: true,
          status: 'ready' as const,
          quota: {
            queriedAt: NOW,
            windows: [{ channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: slot === 1 ? 0.01 : 0 }],
          },
        })),
      },
      NOW,
    );
    expect(tinySummary.channels[0]).toMatchObject({
      channel: 'gemini',
      percent: 1,
      tone: 'err',
      availableAccounts: 1,
      totalAccounts: 4,
    });
  });

  it('全池双通道统一显示为 Claude 与 Gemini 两行', () => {
    const summary = antigravityPoolQuotaSummary(
      {
        activeSlot: 1,
        queriedAt: NOW,
        multiAccountSupported: true,
        accounts: [
          {
            slot: 1,
            isolated: false,
            configured: true,
            status: 'ready',
            quota: {
              queriedAt: NOW,
              windows: [
                { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.8 },
                { channel: 'gemini', window: '5h', remainingFraction: 0.9 },
                { channel: 'gemini', window: 'weekly', remainingFraction: 0.5 },
              ],
            },
          },
          {
            slot: 2,
            isolated: true,
            configured: true,
            status: 'ready',
            quota: {
              queriedAt: NOW,
              windows: [
                { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.4 },
                { channel: 'gemini', window: 'weekly', remainingFraction: 0.7 },
              ],
            },
          },
        ],
      },
      NOW,
    );
    expect(summary.channels).toEqual([
      {
        channel: 'thirdParty',
        label: 'Claude',
        fullLabel: 'Claude / GPT',
        percent: 60,
        tone: 'ok',
        availableAccounts: 2,
        totalAccounts: 2,
      },
      {
        channel: 'gemini',
        label: 'Gemini',
        fullLabel: 'Gemini',
        percent: 60,
        tone: 'ok',
        availableAccounts: 2,
        totalAccounts: 2,
      },
    ]);
  });
});

describe('Scheme A：24h staleQuota 投影、refreshingSlots 粒度、切号不锁死与 WeakMap 缓存隔离', () => {
  const NOW = 1_700_000_000_000;
  const STALE_AT = NOW - (ANTIGRAVITY_QUOTA_TTL_MS + 10 * 60_000);

  it('antigravityAccountPoolToOmpQuota 按 refreshingSlots 精确标出正在重刷的槽，并保留 24h staleQuota 与 queriedAt', () => {
    const projected = antigravityAccountPoolToOmpQuota(
      {
        activeSlot: 1,
        queriedAt: NOW,
        refreshing: true,
        refreshingSlots: [2],
        accounts: [
          {
            slot: 1,
            isolated: false,
            configured: true,
            status: 'ready',
            email: 'fresh@example.com',
            quota: {
              queriedAt: NOW - 60_000,
              windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 0.9 }],
            },
          },
          {
            slot: 2,
            isolated: true,
            configured: true,
            status: 'ready',
            email: 'stale@example.com',
            staleQuota: {
              queriedAt: STALE_AT,
              windows: [{ channel: 'thirdParty', window: '5h', remainingFraction: 0.5 }],
            },
          },
          {
            slot: 3,
            isolated: true,
            configured: true,
            status: 'unknown',
          },
        ],
      },
      { now: NOW, slotLabel: (s) => `#${s}` },
    );

    expect(projected.accounts).toEqual([
      {
        slot: 1,
        slotLabel: '#1',
        label: 'fresh@example.com',
        queriedAt: NOW - 60_000,
        windows: [
          {
            family: 'gemini',
            channel: 'gemini',
            windowId: 'weekly',
            windowLabel: 'weekly',
            remainingFraction: 0.9,
            resetsAt: undefined,
            status: 'ok',
          },
        ],
      },
      {
        slot: 2,
        slotLabel: '#2',
        label: 'stale@example.com',
        refreshing: true,
        queriedAt: STALE_AT,
        stale: true,
        windows: [
          {
            family: 'claude',
            channel: 'claude',
            channelLabel: 'Claude / GPT',
            windowId: '5h',
            windowLabel: '5h',
            remainingFraction: 0.5,
            resetsAt: undefined,
            status: 'ok',
          },
        ],
      },
    ]);
    // 槽 3 为 unknown 且不在 refreshingSlots=[2] 中，不再伪装 pending
    expect(projected.accounts.find((a) => a.slot === 3)).toBeUndefined();
  });

  it('antigravitySessionSwitchOptions 对 24h stale 读数保留参考展示但绝不锁死 Pro / 通道切换', () => {
    const opts = antigravitySessionSwitchOptions(
      {
        activeSlot: 1,
        queriedAt: NOW,
        multiAccountSupported: true,
        accounts: [
          {
            slot: 1,
            isolated: false,
            configured: true,
            status: 'ready',
            quota: { queriedAt: NOW, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 1 }] },
          },
          {
            // staleQuota 无 thirdParty，但已超 30m：不能按旧读数禁选
            slot: 2,
            isolated: true,
            configured: true,
            status: 'ready',
            email: 'stale-free@example.com',
            staleQuota: { queriedAt: STALE_AT, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.8 }] },
          },
          {
            // 前端内存缓存放置超过 30m 的 quota：同样视为 stale，不锁切号
            slot: 3,
            isolated: true,
            configured: true,
            status: 'ready',
            email: 'aged-cache@example.com',
            quota: { queriedAt: STALE_AT, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.7 }] },
          },
        ],
      },
      1,
      'claude-opus-4-6',
      NOW,
    );

    expect(opts.find((o) => o.slot === 2)).toMatchObject({
      selectable: true,
      hasPro: undefined,
      proMissingForModel: false,
      quotaQueriedAt: STALE_AT,
      quotaStale: true,
    });
    expect(opts.find((o) => o.slot === 3)).toMatchObject({
      selectable: true,
      hasPro: undefined,
      proMissingForModel: false,
      quotaQueriedAt: STALE_AT,
      quotaStale: true,
    });
  });

  it('antigravityPoolQuotaSummary 在使用 staleQuota 时返回 stale=true 与最早采集时间', () => {
    const summary = antigravityPoolQuotaSummary(
      {
        activeSlot: 1,
        queriedAt: NOW,
        multiAccountSupported: true,
        accounts: [
          {
            slot: 1,
            isolated: false,
            configured: true,
            status: 'ready',
            staleQuota: {
              queriedAt: STALE_AT,
              windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 0.6 }],
            },
          },
        ],
      },
      NOW,
    );
    expect(summary).toMatchObject({
      stale: true,
      queriedAt: STALE_AT,
      pending: false,
    });
    expect(summary.channels[0]?.percent).toBe(60);
  });

  it('antigravityPoolCache 按调用源 WeakMap 隔离、订阅推送且支持 clear', () => {
    const keyA = () => Promise.resolve(snapshot);
    const keyB = () => Promise.resolve(snapshot);
    const listener = vi.fn();
    const unsub = subscribeAntigravityPoolCache(keyA, listener);

    expect(readAntigravityPoolCache(keyA)).toBeUndefined();
    writeAntigravityPoolCache(keyA, snapshot);
    expect(readAntigravityPoolCache(keyA)).toEqual(snapshot);
    expect(readAntigravityPoolCache(keyB)).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);

    clearAntigravityPoolCache(keyA);
    expect(readAntigravityPoolCache(keyA)).toBeUndefined();
    unsub();
  });

  it('antigravityDisplayQuota 丢弃超 24h 与超前 >5m 的 quota/staleQuota，且 antigravitySessionSwitchOptions 不锁切号并透传 now', () => {
    const expiredAt = NOW - ANTIGRAVITY_QUOTA_DISPLAY_MAX_MS - 60_000;
    const futureAt = NOW + ANTIGRAVITY_QUOTA_CLOCK_SKEW_MS + 60_000;

    expect(
      antigravityDisplayQuota(
        {
          configured: true,
          quota: { queriedAt: expiredAt, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.4 }] },
        },
        NOW,
      ),
    ).toBeUndefined();
    expect(
      antigravityDisplayQuota(
        {
          configured: true,
          staleQuota: { queriedAt: expiredAt, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.4 }] },
        },
        NOW,
      ),
    ).toBeUndefined();
    expect(
      antigravityDisplayQuota(
        {
          configured: true,
          quota: { queriedAt: futureAt, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.4 }] },
        },
        NOW,
      ),
    ).toBeUndefined();
    expect(
      antigravityDisplayQuota(
        {
          configured: true,
          staleQuota: { queriedAt: futureAt, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.4 }] },
        },
        NOW,
      ),
    ).toBeUndefined();

    const opts = antigravitySessionSwitchOptions(
      {
        activeSlot: 1,
        queriedAt: NOW,
        multiAccountSupported: true,
        accounts: [
          {
            slot: 1,
            isolated: false,
            configured: true,
            status: 'ready',
            quota: { queriedAt: NOW, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 1 }] },
          },
          {
            slot: 2,
            isolated: true,
            configured: true,
            status: 'ready',
            // 超 24h 的古董 quota（仅含 gemini 无 thirdParty）：既不显示过期摘要，也不能再锁死 Pro 切号
            quota: { queriedAt: expiredAt, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.9 }] },
          },
        ],
      },
      1,
      'claude-opus-4-6',
      NOW,
    );
    expect(opts.find((o) => o.slot === 2)).toMatchObject({
      selectable: true,
      hasPro: undefined,
      proMissingForModel: false,
      quotaSummary: [],
    });
    expect(opts.find((o) => o.slot === 2)?.quotaStale).toBeUndefined();
  });

  it('resetAntigravityPoolCache 向存活订阅者广播 undefined 且保留订阅，writeAntigravityPoolCache 按 poolId+revision 防倒灌', () => {
    const key = () => Promise.resolve(snapshot);
    const received: Array<AntigravityAccountPoolSnapshot | undefined> = [];
    const unsub = subscribeAntigravityPoolCache(key, (s) => received.push(s));

    const snap1: AntigravityAccountPoolSnapshot = { ...snapshot, poolId: 'p1', revision: 2 };
    const snapStale: AntigravityAccountPoolSnapshot = { ...snapshot, poolId: 'p1', revision: 1 };
    const snapNextPool: AntigravityAccountPoolSnapshot = { ...snapshot, poolId: 'p2', revision: 1 };

    expect(writeAntigravityPoolCache(key, snap1)).toEqual(snap1);
    // 同 poolId 低版本号旧快照被丢弃
    expect(writeAntigravityPoolCache(key, snapStale)).toEqual(snap1);
    expect(readAntigravityPoolCache(key)).toEqual(snap1);

    // 切设备 / 解绑 reset：通知 undefined 但不断开现有订阅
    resetAntigravityPoolCache(key);
    expect(readAntigravityPoolCache(key)).toBeUndefined();

    // 重连到新池（p2, revision=1）仍能实时收到更新
    expect(writeAntigravityPoolCache(key, snapNextPool)).toEqual(snapNextPool);
    expect(received).toEqual([snap1, undefined, snapNextPool]);

    clearAntigravityPoolCache(key);
    unsub();
  });

  it('cliMissing 为 true 时用量页与悬浮小窗自动隐藏 Antigravity 模块，恢复后按需展示', () => {
    const missingPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1_700_000_000_000,
      multiAccountSupported: false,
      cliMissing: true,
      refreshing: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'error',
          error: '未找到 agy（可能未安装或不在 PATH）',
          quota: {
            queriedAt: 1_700_000_000_000,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.9 }],
          },
        },
      ],
    };

    const quotaHidden = antigravityAccountPoolToOmpQuota(missingPool, { now: 1_700_000_000_000 });
    expect(quotaHidden.accounts).toEqual([]);
    expect(antigravityUsageAccountErrors(missingPool)).toEqual([]);
    expect(antigravityPoolQuotaSummary(missingPool, 1_700_000_000_000)).toEqual({
      multiAccount: false,
      pending: false,
      channels: [],
    });
    expect(
      antigravityUsageModuleVisible({
        pool: missingPool,
        quota: quotaHidden,
        error: 'transient rpc error',
      }),
    ).toBe(false);

    const installedPool: AntigravityAccountPoolSnapshot = {
      ...missingPool,
      cliMissing: undefined,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          quota: {
            queriedAt: 1_700_000_000_000,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.9 }],
          },
        },
      ],
    };
    const quotaVisible = antigravityAccountPoolToOmpQuota(installedPool, { now: 1_700_000_000_000 });
    expect(quotaVisible.accounts).toHaveLength(1);
    expect(
      antigravityUsageModuleVisible({
        pool: installedPool,
        quota: quotaVisible,
        error: undefined,
      }),
    ).toBe(true);
    expect(antigravityPoolQuotaSummary(installedPool, 1_700_000_000_000).channels).toHaveLength(1);
    expect(antigravityUsageModuleVisible({ pool: undefined, quota: undefined, error: undefined })).toBe(false);
    expect(antigravityUsageModuleVisible({ pool: undefined, quota: undefined, error: 'rpc failed' })).toBe(true);
  });

  it('antigravityAddedSlot 与 antigravityLoginModalState：识别新增槽位并正确映射弹层各阶段状态', () => {
    const basePool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [{ slot: 1, isolated: false, configured: true, status: 'ready' }],
    };
    const nextPool: AntigravityAccountPoolSnapshot = {
      ...basePool,
      accounts: [
        ...basePool.accounts,
        { slot: 2, isolated: true, configured: false, status: 'auth-required' },
      ],
    };
    expect(antigravityAddedSlot(undefined, nextPool)).toBeUndefined();
    expect(antigravityAddedSlot(basePool, basePool)).toBeUndefined();
    expect(antigravityAddedSlot(basePool, nextPool)).toBe(2);

    // 启动 RPC 在途：即便旧态残留 error，也不得闪现错误或提前判完成
    expect(
      antigravityLoginModalState(
        { status: 'auth-required', login: { status: 'error', error: 'old error' } },
        { starting: true },
      ),
    ).toEqual({
      phase: 'preparing',
      authorizationUrl: undefined,
      preparing: true,
      canEnterCode: false,
      hasActiveLogin: true,
    });

    // waiting-for-code 下提交格式校验报错：停留在 code 阶段保留 URL 与输入框
    expect(
      antigravityLoginModalState(
        {
          status: 'auth-required',
          login: { status: 'waiting-for-code', authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?x=1' },
        },
        { rpcError: '回调地址格式不正确' },
      ),
    ).toEqual({
      phase: 'code',
      authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?x=1',
      error: '回调地址格式不正确',
      preparing: false,
      canEnterCode: true,
      hasActiveLogin: true,
    });

    // starting（5s ready 超时后）：既显示 preparing loading 又放开输入框
    expect(
      antigravityLoginModalState({ status: 'auth-required', login: { status: 'starting' } }),
    ).toEqual({
      phase: 'code',
      authorizationUrl: undefined,
      error: undefined,
      preparing: true,
      canEnterCode: true,
      hasActiveLogin: true,
    });

    // finishing -> 成功后主进程删掉 login 视图（或显式 ready）-> completed
    expect(
      antigravityLoginModalState({ status: 'auth-required', login: { status: 'finishing' } }),
    ).toMatchObject({ phase: 'finishing', canEnterCode: false, hasActiveLogin: true });
    expect(
      antigravityLoginModalState({ status: 'unknown' }, { sawActiveLogin: true }),
    ).toMatchObject({ phase: 'completed', hasActiveLogin: false });
    expect(
      antigravityLoginModalState({ status: 'ready', login: { status: 'ready' } }),
    ).toMatchObject({ phase: 'completed', hasActiveLogin: false });

    // CLI 启动抛错且无 login 视图：停在 error 阶段供重试
    expect(
      antigravityLoginModalState({ status: 'auth-required' }, { rpcError: '未找到 agy' }),
    ).toEqual({
      phase: 'error',
      error: '未找到 agy',
      preparing: false,
      canEnterCode: false,
      hasActiveLogin: false,
    });
  });

  it('antigravityAccountQuotaSummary 透传 resetsAt 且 antigravityAccountChannelBadge 按模型通道/冷却计算胶囊余量', () => {
    const now = 1_700_000_000_000;
    const summaryWithResets = antigravityAccountQuotaSummary(
      {
        configured: true,
        quota: {
          queriedAt: now,
          windows: [
            { channel: 'thirdParty', window: '5h', remainingFraction: 0.9, resetsAt: now + 3_600_000 },
            { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.25, resetsAt: now + 172_800_000 },
          ],
        },
      },
      now,
    );
    expect(summaryWithResets[0]?.windows).toEqual([
      { window: '5h', percent: 90, tone: 'ok', resetsAt: now + 3_600_000 },
      { window: 'weekly', percent: 25, tone: 'warn', resetsAt: now + 172_800_000 },
    ]);

    const pool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          quota: {
            queriedAt: now,
            windows: [
              { channel: 'gemini', window: '5h', remainingFraction: 0.8 },
              { channel: 'gemini', window: 'weekly', remainingFraction: 0.2 },
            ],
          },
        },
        {
          slot: 3,
          isolated: true,
          configured: true,
          status: 'ready',
          cooldownUntil: now + 60_000,
          cooldowns: { thirdParty: now + 60_000 },
          quota: {
            queriedAt: now,
            windows: [
              { channel: 'thirdParty', window: '5h', remainingFraction: 0.9 },
              { channel: 'gemini', window: '5h', remainingFraction: 0.7 },
            ],
          },
        },
      ],
    };

    // 槽 1 在 Gemini 模型下取 min(5h=80, 7d=20) = 20% warn 并保留 5h/7d 细分窗口；切 Claude 模型缺 thirdParty 通道时返回 undefined
    expect(antigravityAccountChannelBadge(pool, 1, 'gemini-4-hydrogen', now)).toEqual({
      channel: 'gemini',
      percent: 20,
      tone: 'warn',
      windows: [
        { window: '5h', percent: 80, tone: 'ok' },
        { window: 'weekly', percent: 20, tone: 'warn' },
      ],
    });
    expect(antigravityAccountChannelBadge(pool, 1, 'claude-opus-4-6', now)).toBeUndefined();
    // 未知模型回落最弱通道的瓶颈与窗口拆分
    expect(antigravityAccountChannelBadge(pool, 1, undefined, now)).toEqual({
      percent: 20,
      tone: 'warn',
      windows: [
        { window: '5h', percent: 80, tone: 'ok' },
        { window: 'weekly', percent: 20, tone: 'warn' },
      ],
    });
    // 槽 3 在 thirdParty 冷却期返回单值 0% err（省略 windows），在 gemini 通道仍保留真实 70% ok
    expect(antigravityAccountChannelBadge(pool, 3, 'claude-opus-4-6', now)).toEqual({
      channel: 'thirdParty',
      percent: 0,
      tone: 'err',
    });
    expect(antigravityAccountChannelBadge(pool, 3, 'gemini-4-argon', now)).toEqual({
      channel: 'gemini',
      percent: 70,
      tone: 'ok',
      windows: [{ window: '5h', percent: 70, tone: 'ok' }],
    });
    // cliMissing 时隐藏
    expect(antigravityAccountChannelBadge({ ...pool, cliMissing: true }, 1, 'gemini-4-hydrogen', now)).toBeUndefined();
    // antigravityChannelBadgeWindows 有 windows 返回拆分数组，缺省或冷却省略 windows 时回落单值片段
    expect(
      antigravityChannelBadgeWindows({
        percent: 20,
        tone: 'warn',
        windows: [
          { window: '5h', percent: 80, tone: 'ok' },
          { window: 'weekly', percent: 20, tone: 'warn' },
        ],
      }),
    ).toEqual([
      { window: '5h', percent: 80, tone: 'ok' },
      { window: 'weekly', percent: 20, tone: 'warn' },
    ]);
    expect(antigravityChannelBadgeWindows({ percent: 0, tone: 'err' })).toEqual([
      { window: '5h', percent: 0, tone: 'err' },
    ]);
  });

  it('antigravitySessionInspectOptions 对多账号按槽位升序排列，对单账号返回默认账号只读查看项', () => {
    const now = 1_700_000_000_000;
    const singlePool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: false,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          email: 'solo@example.com',
          quota: {
            queriedAt: now,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.65 }],
          },
        },
      ],
    };
    // antigravitySessionSwitchOptions 保持对单账号返回 []
    expect(antigravitySessionSwitchOptions(singlePool, 1, 'gemini-4-hydrogen', now)).toEqual([]);
    // antigravitySessionInspectOptions 返回只读默认账号供对话内看余额
    const inspectSingle = antigravitySessionInspectOptions(singlePool, 1, 'gemini-4-hydrogen', now);
    expect(inspectSingle).toHaveLength(1);
    expect(inspectSingle[0]).toMatchObject({
      slot: 1,
      email: 'solo@example.com',
      current: true,
      selectable: false,
      disabledReason: 'current',
    });
    expect(antigravitySessionInspectOptions({ ...singlePool, cliMissing: true }, 1, 'gemini-4-hydrogen', now)).toEqual([]);
    // 单账号模式忽略非 1 的 currentSlot（始终回落唯一可见账号）
    expect(antigravityAccountChannelBadge(singlePool, 9, 'gemini-4-hydrogen', now)).toEqual({
      channel: 'gemini',
      percent: 65,
      tone: 'ok',
      windows: [{ window: '5h', percent: 65, tone: 'ok' }],
    });
    // 残缺快照（如 RPC 回空对象 {}）不抛异常
    expect(antigravityMultiAccountSupported({} as AntigravityAccountPoolSnapshot)).toBe(false);
    expect(antigravityVisibleAccounts({} as AntigravityAccountPoolSnapshot)).toEqual([]);
    expect(antigravityAccountChannelBadge({} as AntigravityAccountPoolSnapshot, 1, 'gemini-4-hydrogen', now)).toBeUndefined();
  });

  it('antigravityAccountChannelBadge 覆盖冷却回落、过期窗阈值与异常状态抑制', () => {
    const now = 1_700_000_000_000;
    const baseAccount: AntigravityAccountPoolSnapshot['accounts'][number] = {
      slot: 1,
      isolated: false,
      configured: true,
      status: 'ready',
      quota: {
        queriedAt: now,
        windows: [
          { channel: 'gemini', window: '5h', remainingFraction: 0.72 },
          { channel: 'thirdParty', window: '5h', remainingFraction: 0.45 },
        ],
      },
    };
    const wrap = (account: AntigravityAccountPoolSnapshot['accounts'][number]): AntigravityAccountPoolSnapshot => ({
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: false,
      accounts: [account],
    });

      // 无细分 cooldowns 时回落账户级 cooldownUntil
    expect(antigravityAccountChannelBadge(wrap({ ...baseAccount, cooldownUntil: now + 60_000 }), 1, 'gemini-4-argon', now)).toEqual({
      channel: 'gemini',
      percent: 0,
      tone: 'err',
    });
    // 已到期的 cooldownUntil（<= now）不再判为 0%
    expect(antigravityAccountChannelBadge(wrap({ ...baseAccount, cooldownUntil: now }), 1, 'gemini-4-argon', now)).toEqual({
      channel: 'gemini',
      percent: 72,
      tone: 'ok',
      windows: [{ window: '5h', percent: 72, tone: 'ok' }],
    });
    // 部分 cooldowns[channel] 存在但已过期时，优先读通道值而不错误回落旧 cooldownUntil
    expect(
      antigravityAccountChannelBadge(
        wrap({ ...baseAccount, cooldownUntil: now + 60_000, cooldowns: { gemini: now - 1000 } }),
        1,
        'gemini-4-argon',
        now,
      ),
    ).toEqual({
      channel: 'gemini',
      percent: 72,
      tone: 'ok',
      windows: [{ window: '5h', percent: 72, tone: 'ok' }],
    });
    // 仅有另一通道冷却（cooldowns.thirdParty + 账户级 cooldownUntil）时，Gemini 通道不得误回落 Claude 的 cooldownUntil
    const thirdPartyOnlyCooldown = wrap({
      ...baseAccount,
      cooldownUntil: now + 60_000,
      cooldowns: { thirdParty: now + 60_000 },
    });
    expect(antigravityAccountChannelBadge(thirdPartyOnlyCooldown, 1, 'gemini-4-neon', now)).toEqual({
      channel: 'gemini',
      percent: 72,
      tone: 'ok',
      windows: [{ window: '5h', percent: 72, tone: 'ok' }],
    });
    expect(antigravityAccountChannelBadge(thirdPartyOnlyCooldown, 1, 'claude-opus-4-6', now)).toEqual({
      channel: 'thirdParty',
      percent: 0,
      tone: 'err',
    });

    // >30m 进入参考缓存（stale: true）；>24h 不再误导展示（undefined）
    expect(
      antigravityAccountChannelBadge(
        wrap({
          ...baseAccount,
          quota: { queriedAt: now - ANTIGRAVITY_QUOTA_TTL_MS - 1000, windows: baseAccount.quota!.windows },
        }),
        1,
        'gemini-4-argon',
        now,
      ),
    ).toEqual({
      channel: 'gemini',
      percent: 72,
      tone: 'ok',
      windows: [{ window: '5h', percent: 72, tone: 'ok' }],
      stale: true,
    });
    expect(
      antigravityAccountChannelBadge(
        wrap({
          ...baseAccount,
          quota: { queriedAt: now - ANTIGRAVITY_QUOTA_DISPLAY_MAX_MS - 1000, windows: baseAccount.quota!.windows },
        }),
        1,
        'gemini-4-argon',
        now,
      ),
    ).toBeUndefined();

    // restricted / auth-required / unverified 均隐藏角标
    for (const status of ['restricted', 'auth-required', 'unverified'] as const) {
      expect(antigravityAccountChannelBadge(wrap({ ...baseAccount, status }), 1, 'gemini-4-argon', now)).toBeUndefined();
    }
  });

  it('共享 UI/状态纯函数：formatAntigravityAccountEmail / Refreshable / ResolvedSlot / QuotaSummaryChannels', () => {
    const now = 1_700_000_000_000;
    expect(formatAntigravityAccountEmail('alice@gmail.com')).toBe('alice');
    expect(formatAntigravityAccountEmail(' alice@GMAIL.COM ')).toBe('alice');
    expect(formatAntigravityAccountEmail('bob@company.com')).toBe('bob@company.com');
    expect(formatAntigravityAccountEmail('   ')).toBeUndefined();
    expect(formatAntigravityAccountEmail(undefined)).toBeUndefined();

    expect(antigravityRefreshableAccount({ status: 'ready', disabledReason: 'current' })).toBe(true);
    expect(antigravityRefreshableAccount({ status: 'ready', disabledReason: 'pro-missing' })).toBe(true);
    expect(antigravityRefreshableAccount({ status: 'ready', disabledReason: 'channel-missing' })).toBe(true);
    expect(antigravityRefreshableAccount({ status: 'unverified' })).toBe(false);
    expect(antigravityRefreshableAccount({ status: 'restricted' })).toBe(false);
    expect(antigravityRefreshableAccount({ status: 'auth-required' })).toBe(false);
    expect(antigravityRefreshableAccount({ status: 'ready', disabledReason: 'auth-required' })).toBe(false);

    const multi: AntigravityAccountPoolSnapshot = {
      activeSlot: 2,
      queriedAt: now,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready' },
        { slot: 2, isolated: true, configured: true, status: 'ready' },
      ],
    };
    const single: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: false,
      accounts: [{ slot: 1, isolated: false, configured: true, status: 'ready' }],
    };
    expect(antigravityResolvedSessionSlot(multi, 2)).toBe(2);
    expect(antigravityResolvedSessionSlot(multi, undefined)).toBe(2);
    expect(antigravityResolvedSessionSlot(single, 3)).toBe(1);

    // antigravityChannelBottleneckPercent 统一木桶口径 min(5h, 7d)
    expect(antigravityChannelBottleneckPercent([])).toBe(0);
    expect(antigravityChannelBottleneckPercent([{ percent: 55 }, { percent: 42 }])).toBe(42);

    // 逐窗口（含高额度 >30% 窗口）有 resetsAt 即输出各自恢复倒计时；无 resetsAt 则省略；通道级 resetsText 维持低额度瓶颈回退口径
    const calmChannels = antigravityQuotaSummaryChannels(
      [
        {
          channel: 'gemini',
          label: 'Gemini',
          fullLabel: 'Gemini',
          windows: [
            { window: '5h', percent: 100, tone: 'ok' },
            { window: 'weekly', percent: 66, tone: 'ok', resetsAt: now + 3_600_000 },
          ],
        },
      ],
      'gemini',
      (ts) => (ts ? `resets:${ts}` : undefined),
    );
    expect(calmChannels).toEqual([
      {
        key: 'gemini',
        dotClass: 'bg-blue-500',
        label: 'Gemini',
        highlight: true,
        percent: 66,
        tone: 'ok',
        windows: [
          { window: '5h', label: '5h', percent: 100, tone: 'ok' },
          { window: 'weekly', label: '7d', percent: 66, tone: 'ok', resetsText: `resets:${now + 3_600_000}` },
        ],
      },
    ]);

    // 高/低额度所有带 resetsAt 的窗口均输出倒计时并支持注入本地化窗口名；通道级双 0% 回退优先周限额重置
    const lowChannels = antigravityQuotaSummaryChannels(
      [
        {
          channel: 'gemini',
          label: 'Gemini',
          fullLabel: 'Gemini',
          windows: [
            { window: '5h', percent: 30, tone: 'warn', resetsAt: now + 3_600_000 },
            { window: 'weekly', percent: 57, tone: 'ok', resetsAt: now + 86_400_000 },
          ],
        },
        {
          channel: 'thirdParty',
          label: 'Claude',
          fullLabel: 'Claude / GPT',
          windows: [
            { window: '5h', percent: 0, tone: 'err', resetsAt: now + 7_200_000 },
            { window: 'weekly', percent: 0, tone: 'err', resetsAt: now + 432_000_000 },
          ],
        },
      ],
      'gemini',
      (ts) => (ts ? `resets:${ts}` : undefined),
      (w) => (w === 'weekly' ? '7天' : '5小时'),
    );
    expect(lowChannels).toEqual([
      {
        key: 'gemini',
        dotClass: 'bg-blue-500',
        label: 'Gemini',
        highlight: true,
        percent: 30,
        tone: 'warn',
        resetsText: `resets:${now + 3_600_000}`,
        windows: [
          { window: '5h', label: '5小时', percent: 30, tone: 'warn', resetsText: `resets:${now + 3_600_000}` },
          { window: 'weekly', label: '7天', percent: 57, tone: 'ok', resetsText: `resets:${now + 86_400_000}` },
        ],
      },
      {
        key: 'thirdParty',
        dotClass: 'bg-amber-500',
        label: 'Claude',
        highlight: false,
        percent: 0,
        tone: 'err',
        resetsText: `resets:${now + 432_000_000}`,
        windows: [
          { window: '5h', label: '5小时', percent: 0, tone: 'err', resetsText: `resets:${now + 7_200_000}` },
          { window: 'weekly', label: '7天', percent: 0, tone: 'err', resetsText: `resets:${now + 432_000_000}` },
        ],
      },
    ]);
  });

  it('classifyAntigravityTier 归类官方 ACP _meta.antigravity.tier（含 snake_case、standard-tier 与 id 优先防文案误导）', () => {
    expect(classifyAntigravityTier({ id: 'g1-ultra-tier', name: 'Google AI Ultra' })).toBe('ultra');
    expect(classifyAntigravityTier({ id: 'g1_ultra_tier' })).toBe('ultra');
    expect(classifyAntigravityTier({ name: 'Google AI Ultra for Business' })).toBe('ultra');
    expect(classifyAntigravityTier({ id: 'enterprise_standard', name: 'Google Workspace Enterprise' })).toBe('enterprise');
    expect(classifyAntigravityTier({ id: 'g1-pro-tier', name: 'Google AI Pro' })).toBe('pro');
    expect(classifyAntigravityTier({ id: 'g1_pro_tier' })).toBe('pro');
    expect(classifyAntigravityTier({ id: 'standard-tier', name: 'Gemini Code Assist Standard' })).toBe('pro');
    expect(classifyAntigravityTier({ name: 'Google AI Pro Free Trial' })).toBe('pro');
    expect(classifyAntigravityTier({ id: 'pro-tier-free-trial' })).toBe('pro');
    expect(classifyAntigravityTier({ id: 'free-trial-pro' })).toBe('pro');
    expect(classifyAntigravityTier({ id: 'free-tier', name: 'Google AI Free' })).toBe('free');
    expect(classifyAntigravityTier({ id: 'free_tier' })).toBe('free');
    // id 优先于展示名，且裸 Free Trial / Plus Free Trial 不得误判为 Pro
    expect(classifyAntigravityTier({ id: 'free-tier', name: 'Free (Upgrade to Pro)' })).toBe('free');
    expect(classifyAntigravityTier({ name: 'Free (Upgrade to Pro)' })).toBe('free');
    expect(classifyAntigravityTier({ id: 'g1-plus-trial', name: 'Google AI Plus Free Trial' })).toBe('free');
    expect(classifyAntigravityTier({ name: 'Free Trial' })).toBe('free');
    expect(classifyAntigravityTier({ id: 'g1-plus-tier', name: 'Google AI Plus' })).toBe('free');
    expect(classifyAntigravityTier({ id: 'starter-tier', name: 'Legacy Starter' })).toBe('free');
    expect(classifyAntigravityTier(undefined)).toBe('unknown');
    expect(classifyAntigravityTier({ id: 'custom-tier', name: 'Custom Plan' })).toBe('unknown');

    // 纯 Gemini 周窗 Free vs 残缺 5h-only vs Pro
    const weeklyOnlyFree = {
      queriedAt: 1,
      windows: [{ channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: 0.8 }],
    };
    const fiveHourOnlyTruncated = {
      queriedAt: 1,
      windows: [{ channel: 'gemini' as const, window: '5h' as const, remainingFraction: 0.8 }],
    };
    const proQuota = {
      queriedAt: 1,
      windows: [
        { channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: 0.8 },
        { channel: 'thirdParty' as const, window: 'weekly' as const, remainingFraction: 0.8 },
      ],
    };
    expect(isAntigravityWeeklyOnlyFreeQuota(weeklyOnlyFree)).toBe(true);
    expect(antigravityEffectiveQuotaWindows(weeklyOnlyFree, 'gemini')).toEqual(['weekly']);
    expect(isAntigravityWeeklyOnlyFreeQuota(fiveHourOnlyTruncated)).toBe(false);
    expect(antigravityEffectiveQuotaWindows(fiveHourOnlyTruncated, 'gemini')).toEqual(['5h', 'weekly']);
    expect(isAntigravityWeeklyOnlyFreeQuota(proQuota)).toBe(false);
    expect(antigravityEffectiveQuotaWindows(proQuota, 'gemini')).toEqual(['5h', 'weekly']);
  });

  it('formatAntigravityAccountLabel 统一格式化槽位号与可选账号邮箱', () => {
    expect(formatAntigravityAccountLabel(1)).toBe('#1');
    expect(formatAntigravityAccountLabel(9, '   ')).toBe('#9');
    expect(formatAntigravityAccountLabel(3, ' user@example.com ')).toBe('#3 (user@example.com)');
  });

  it('实时 /usage Pro 通道压过滞后 free-tier，且 usageModels 兼容括号修饰词（Thinking / Preview）', () => {
    const proQuota = {
      queriedAt: 1,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'thirdParty' as const, window: '5h' as const, remainingFraction: 1 },
      ],
    };
    // 实时 /usage 已含 thirdParty 通道：即使缓存了滞后 free-tier，也不因 tierIsFree 拦截 Pro 模型
    expect(
      antigravityAccountModelBlockReason({
        modelId: 'claude-opus-4-6',
        tier: { id: 'free-tier' },
        quota: proQuota,
      }),
    ).toBeUndefined();
    // 实测目录缺少某模型但实时 /usage 坐实有 Pro 时，原因归类为 model-unsupported 而非 pro-missing
    expect(
      antigravityAccountModelBlockReason({
        modelId: 'claude-opus-4-6',
        tier: { id: 'free-tier' },
        quota: proQuota,
        catalogModels: ['gemini-4-hydrogen'],
      }),
    ).toBe('model-unsupported');
    // /usage 描述带括号修饰词 (Thinking)/(Preview) 正常命中
    expect(
      antigravityUsageModelsInclude(
        {
          thirdParty: ['Claude Opus 4.6 (Thinking)'],
          gemini: ['Gemini 4 Pro (Preview)'],
        },
        'thirdParty',
        'claude-opus-4-6',
      ),
    ).toBe(true);
    expect(
      antigravityUsageModelsInclude(
        { gemini: ['Gemini 4 Pro (Preview)'] },
        'gemini',
        'gemini-4-pro',
      ),
    ).toBe(true);
    // 跨变体负例：严禁单向子集误把低配/基础名匹配到高阶变体或不同小版本
    expect(
      antigravityUsageModelsInclude(
        { gemini: ['Gemini Pro Orchestrator'] },
        'gemini',
        'gemini-pro-orchestrator-neon',
      ),
    ).toBe(false);
    expect(
      antigravityUsageModelsInclude(
        { gemini: ['Gemini 3 Flash'] },
        'gemini',
        'gemini-3-flash-lite',
      ),
    ).toBe(false);
    expect(
      antigravityUsageModelsInclude(
        { gemini: ['Gemini 3 Flash'] },
        'gemini',
        'gemini-3-5-flash',
      ),
    ).toBe(false);
    expect(
      antigravityUsageModelsInclude(
        { gemini: ['Gemini 3 Pro'] },
        'gemini',
        'gemini-3-1-pro',
      ),
    ).toBe(false);
    expect(
      antigravityUsageModelsInclude(
        { thirdParty: ['Claude 4 Sonnet'] },
        'thirdParty',
        'claude-4-5-sonnet',
      ),
    ).toBe(false);
    // 合法前缀省略（Orchestrator (Neon) ↔ gemini-pro-orchestrator-neon）与尾置档位（GPT-OSS 120B ↔ gpt-oss-120b-medium）仍命中
    expect(
      antigravityUsageModelsInclude(
        { gemini: ['Orchestrator (Neon)'] },
        'gemini',
        'gemini-pro-orchestrator-neon',
      ),
    ).toBe(true);
    expect(
      antigravityUsageModelsInclude(
        { thirdParty: ['GPT-OSS 120B'] },
        'thirdParty',
        'gpt-oss-120b-medium',
      ),
    ).toBe(true);
  });
});
