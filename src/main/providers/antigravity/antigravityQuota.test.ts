import { describe, expect, it } from 'vitest';

import type { AntigravityHeadlessResult } from '../../engine/antigravity/antigravityHeadless';
import {
  AntigravityUsageError,
  antigravityChannelForModel,
  antigravityQuotaResetAt,
  antigravityQuotaStatus,
  antigravityRequiredQuotaWindows,
  antigravityUsageModelsInclude,
  classifyAntigravityAccountError,
  extractAntigravityUsageGroupMeta,
  hasAntigravityQuotaReachedHeader,
  isAntigravityQuotaNoticeText,
  parseAntigravityQuotaResetMs,
  parseAntigravityUsage,
} from './antigravityQuota';

const RESET_5H = Date.parse('2026-11-09T13:00:00.000Z');
const RESET_GEMINI_WEEKLY = Date.parse('2026-11-15T00:00:00.000Z');
const RESET_3P_5H = Date.parse('2026-11-09T14:00:00.000Z');
const RESET_3P_WEEKLY = Date.parse('2026-11-16T00:00:00.000Z');

/** 真实 `/usage` 形状（agy 1.5.16）：双通道共四桶（Gemini 2 + thirdParty 2）。 */
const REAL_USAGE: AntigravityHeadlessResult = {
  status: 'SUCCESS',
  response: 'usage',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description:
            'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon), Gemini 3.8 Flash',
          buckets: [
            { window: '5h', remaining_fraction: 0.82, reset_time: '2026-11-09T13:00:00.000Z' },
            { window: 'weekly', remaining_fraction: 0.41, reset_time: '2026-11-15T00:00:00.000Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { window: '5h', remaining_fraction: 0, reset_time: '2026-11-09T14:00:00.000Z' },
            { window: 'weekly', remaining_fraction: 0, reset_time: '2026-11-16T00:00:00.000Z' },
          ],
        },
      ],
    },
  },
};

describe('antigravityQuota', () => {
  it.each([
    ['gemini-4-argon-high', 'gemini'],
    ['Gemini 4 Argon (High)', 'gemini'],
    ['gemini-pro-orchestrator-g1-pro', 'gemini'],
    ['gemini-pro-orchestrator-argon', 'gemini'],
    ['Orchestrator (Argon)', 'gemini'],
    ['gemini-pro-orchestrator-neon', 'gemini'],
    ['gemini-4-neon-xhigh', 'gemini'],
    ['claude-sonnet-4-6', 'thirdParty'],
    ['claude-opus-4-6-thinking', 'thirdParty'],
    ['gpt-oss-120b', 'thirdParty'],
    ['gpt-5.2', 'thirdParty'],
    ['gemini-3.1-pro-high', 'gemini'],
    ['gemma-4-local', 'gemini'],
    ['', 'unknown'],
    ['qwen3-coder', 'unknown'],
  ])('模型 %s → 通道 %s', (model, expected) => {
    expect(antigravityChannelForModel(model)).toBe(expected);
  });

  it('Gemini（含原 Argon/Orchestrator）与第三方池都必须同时检查 5 小时和周窗口', () => {
    expect(antigravityRequiredQuotaWindows('gemini')).toEqual(['5h', 'weekly']);
    expect(antigravityRequiredQuotaWindows('thirdParty')).toEqual(['5h', 'weekly']);
  });

  it('真实双类四桶样本：通道、窗口、余量与 reset 时间逐格解析', () => {
    const quota = parseAntigravityUsage(REAL_USAGE, 1_700_000_000_000);
    expect(quota.queriedAt).toBe(1_700_000_000_000);
    expect(quota.windows).toEqual([
      { channel: 'gemini', window: '5h', remainingFraction: 0.82, resetsAt: RESET_5H },
      { channel: 'gemini', window: 'weekly', remainingFraction: 0.41, resetsAt: RESET_GEMINI_WEEKLY },
      { channel: 'thirdParty', window: '5h', remainingFraction: 0, resetsAt: RESET_3P_5H },
      { channel: 'thirdParty', window: 'weekly', remainingFraction: 0, resetsAt: RESET_3P_WEEKLY },
    ]);
    expect(antigravityQuotaStatus(quota, 'gemini')).toBe('available');
    expect(antigravityQuotaStatus(quota, 'thirdParty')).toBe('exhausted');
  });

  it('若旧版上游仍附带独立 Gemini 4 Argon 分组，解析时直接忽略不重复污染 gemini 窗口', () => {
    const parsed = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        response: '',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { window: '5h', remaining_fraction: 0.8, reset_time: '2026-11-09T13:00:00.000Z' },
                  { window: 'weekly', remaining_fraction: 0.9, reset_time: '2026-11-15T00:00:00.000Z' },
                ],
              },
              {
                name: 'Gemini 4 Argon',
                buckets: [{ window: 'weekly', remaining_fraction: 0.1, reset_time: '2026-11-17T00:00:00.000Z' }],
              },
            ],
          },
        },
      },
      1,
    );
    expect(parsed.windows).toEqual([
      { channel: 'gemini', window: '5h', remainingFraction: 0.8, resetsAt: RESET_5H },
      { channel: 'gemini', window: 'weekly', remainingFraction: 0.9, resetsAt: RESET_GEMINI_WEEKLY },
    ]);
  });

  it('缺桶 / 未知模型不判 exhausted（未知 ≠ 耗尽）', () => {
    const gemini5hOnly = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        response: '',
        command: {
          name: 'usage',
          data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0 }] }] },
        },
      },
      1,
    );
    expect(antigravityQuotaStatus(gemini5hOnly, 'gemini')).toBe('unknown');
    expect(antigravityQuotaStatus(gemini5hOnly, 'thirdParty')).toBe('unknown');
    expect(antigravityQuotaStatus(undefined, 'gemini')).toBe('unknown');
    expect(antigravityQuotaStatus(parseAntigravityUsage(REAL_USAGE, 1), 'unknown')).toBe('unknown');
  });

  it('resetAt 取所需窗口的最大值，忽略非本通道与非必需窗口', () => {
    const quota = parseAntigravityUsage(REAL_USAGE, 1);
    expect(antigravityQuotaResetAt(quota, 'gemini')).toBe(RESET_GEMINI_WEEKLY);
    expect(antigravityQuotaResetAt(quota, 'thirdParty')).toBe(RESET_3P_WEEKLY);
    const noResets = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        response: '',
        command: {
          name: 'usage',
          data: {
            groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 1 }, { window: 'weekly', remaining_fraction: 1 }] }],
          },
        },
      },
      1,
    );
    expect(antigravityQuotaResetAt(noResets, 'gemini')).toBeUndefined();
  });

  it('仅 5h 窗口归零且 weekly 仍有余额时，resetAt 只取 5h 重置时间（绝不锁一周）', () => {
    const fiveHourOnly = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        response: '',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Claude and GPT models',
                buckets: [
                  { window: '5h', remaining_fraction: 0, reset_time: '2026-11-09T14:00:00.000Z' },
                  { window: 'weekly', remaining_fraction: 0.48, reset_time: '2026-11-16T00:00:00.000Z' },
                ],
              },
            ],
          },
        },
      },
      1,
    );
    expect(antigravityQuotaResetAt(fiveHourOnly, 'thirdParty')).toBe(RESET_3P_5H);

    // 5h 归零但缺少 reset_time 时也不能借用 weekly 的重置时间。
    const fiveHourWithoutReset = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        response: '',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Claude and GPT models',
                buckets: [
                  { window: '5h', remaining_fraction: 0 },
                  { window: 'weekly', remaining_fraction: 0.48, reset_time: '2026-11-16T00:00:00.000Z' },
                ],
              },
            ],
          },
        },
      },
      1,
    );
    expect(antigravityQuotaResetAt(fiveHourWithoutReset, 'thirdParty')).toBeUndefined();

    const weeklyOnly = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        response: '',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Claude and GPT models',
                buckets: [
                  { window: '5h', remaining_fraction: 1, reset_time: '2026-11-09T14:00:00.000Z' },
                  { window: 'weekly', remaining_fraction: 0, reset_time: '2026-11-16T00:00:00.000Z' },
                ],
              },
            ],
          },
        },
      },
      1,
    );
    expect(antigravityQuotaResetAt(weeklyOnly, 'thirdParty')).toBe(RESET_3P_WEEKLY);
  });

  it('普通文本形式的官方额度通知可识别（含 Third-party 模板），但正常讨论 quota 不误判', () => {
    expect(isAntigravityQuotaNoticeText('\n⚠ Individual quota reached. Please upgrade your subscription\nto increase your limits. Resets in 12h9m10s.\n')).toBe(true);
    expect(isAntigravityQuotaNoticeText('我先检查文件。\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 59m12s.')).toBe(true);
    expect(isAntigravityQuotaNoticeText('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 54.3s.')).toBe(true);
    expect(isAntigravityQuotaNoticeText('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 0s.')).toBe(true);
    expect(isAntigravityQuotaNoticeText('\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.\n')).toBe(true);
    expect(isAntigravityQuotaNoticeText('我先看文件。\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription\nto increase your limits. Resets in 59m12s.')).toBe(true);
    expect(isAntigravityQuotaNoticeText('Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 0s.')).toBe(true);
    expect(isAntigravityQuotaNoticeText('\n⚠ Third-Party Quota Reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s\n')).toBe(true);
    expect(isAntigravityQuotaNoticeText('INDIVIDUAL QUOTA REACHED. Please upgrade your subscription to increase your limits. Resets in 2h30m')).toBe(true);
    expect(isAntigravityQuotaNoticeText('请分析 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 12h9m10s.')).toBe(false);
    expect(isAntigravityQuotaNoticeText('请分析 Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.')).toBe(false);
    expect(isAntigravityQuotaNoticeText('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 12h9m10s.\n接下来我继续执行')).toBe(false);
    expect(isAntigravityQuotaNoticeText('Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.\n接下来我继续执行')).toBe(false);
    expect(isAntigravityQuotaNoticeText('quota exceeded')).toBe(false);
    expect(hasAntigravityQuotaReachedHeader('Individual quota reached')).toBe(true);
    expect(hasAntigravityQuotaReachedHeader('Third-party quota reached')).toBe(true);
    expect(hasAntigravityQuotaReachedHeader('disk quota reached')).toBe(false);
  });

  it('非 SUCCESS 按 auth / restricted / unavailable 分类，且保留原始诊断', () => {
    const thrown = (result: AntigravityHeadlessResult): AntigravityUsageError => {
      try {
        parseAntigravityUsage(result, 1);
      } catch (error) {
        expect(error).toBeInstanceOf(AntigravityUsageError);
        return error as AntigravityUsageError;
      }
      throw new Error('expected parseAntigravityUsage to throw');
    };
    expect(thrown({ status: 'ERROR', response: '', error: 'authentication required' }).kind).toBe('auth-required');
    expect(thrown({ status: 'ERROR', response: '', error: 'authentication failed or timed out' }).kind).toBe('auth-required');
    expect(thrown({ status: 'ERROR', response: '', error: '403 permission denied' }).kind).toBe('restricted');
    expect(thrown({ status: 'ERROR', response: '', error: 'upstream exploded' }).kind).toBe('unavailable');
    expect(classifyAntigravityAccountError('not signed in')).toBe('auth-required');
    expect(classifyAntigravityAccountError('authentication failed or timed out')).toBe('auth-required');
    expect(classifyAntigravityAccountError('invalid_grant')).toBe('auth-required');
    expect(classifyAntigravityAccountError('account suspended')).toBe('restricted');
    expect(classifyAntigravityAccountError('network timeout')).toBe('unavailable');
  });

  it('结构化额度缺失或桶格式不完整 → protocol 错误', () => {
    const protocol = (result: AntigravityHeadlessResult): void => {
      expect(() => parseAntigravityUsage(result, 1)).toThrowError(
        expect.objectContaining({ name: 'AntigravityUsageError', kind: 'protocol' }),
      );
    };
    protocol({ status: 'SUCCESS', response: '' });
    protocol({ status: 'SUCCESS', response: '', command: { name: 'login', data: { groups: [] } } });
    protocol({ status: 'SUCCESS', response: '', command: { name: 'usage', data: {} } });
    protocol({
      status: 'SUCCESS',
      response: '',
      command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 1.01 }] }] } },
    });
    protocol({
      status: 'SUCCESS',
      response: '',
      command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly' }] }] } },
    });
    protocol({
      status: 'SUCCESS',
      response: '',
      command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ window: 'monthly', remaining_fraction: 1 }] }] } },
    });
    protocol({
      status: 'SUCCESS',
      response: '',
      command: { name: 'usage', data: { groups: [{ name: 'Unknown pool', buckets: [{ window: 'weekly', remaining_fraction: 1 }] }] } },
    });
  });

  it('单精度浮点残余噪点（≤0.001）视作已耗尽且冷却只取该窗口 reset，不影响 2% 真余额', () => {
    const residual = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        response: '',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Claude and GPT models',
                buckets: [
                  { window: '5h', remaining_fraction: 0.0007999999797903001, reset_time: '2026-11-09T14:00:00.000Z' },
                  { window: 'weekly', remaining_fraction: 0.48, reset_time: '2026-11-16T00:00:00.000Z' },
                ],
              },
              {
                name: 'Gemini Models',
                buckets: [
                  { window: '5h', remaining_fraction: 0.02, reset_time: '2026-11-09T13:00:00.000Z' },
                  { window: 'weekly', remaining_fraction: 0.41, reset_time: '2026-11-15T00:00:00.000Z' },
                ],
              },
            ],
          },
        },
      },
      1,
    );
    expect(antigravityQuotaStatus(residual, 'thirdParty')).toBe('exhausted');
    expect(antigravityQuotaResetAt(residual, 'thirdParty')).toBe(RESET_3P_5H);
    expect(antigravityQuotaStatus(residual, 'gemini')).toBe('available');
  });

  it('parseAntigravityQuotaResetMs 从官方额度耗尽原文提取精确重置时长并拒绝泛化文案', () => {
    expect(
      parseAntigravityQuotaResetMs(
        'Antigravity 当前账号或模型通道额度已耗尽：RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h7m24s.',
      ),
    ).toBe((3600 + 7 * 60 + 24) * 1000);
    expect(
      parseAntigravityQuotaResetMs(
        'Individual quota reached. Please upgrade your subscription\nto increase your limits. Resets in 2h3m.',
      ),
    ).toBe((2 * 3600 + 3 * 60) * 1000);
    expect(
      parseAntigravityQuotaResetMs(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 54.3s.',
      ),
    ).toBe(54_300);
    expect(
      parseAntigravityQuotaResetMs(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 0s.',
      ),
    ).toBe(0);
    expect(
      isAntigravityQuotaNoticeText(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h3m.',
      ),
    ).toBe(true);
    expect(
      parseAntigravityQuotaResetMs(
        'Antigravity 当前账号或模型通道额度已耗尽：⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.',
      ),
    ).toBe((4 * 3600 + 56 * 60 + 47) * 1000);
    expect(parseAntigravityQuotaResetMs('RESOURCE_EXHAUSTED: quota exceeded')).toBeUndefined();
    expect(parseAntigravityQuotaResetMs('Resets in 1h7m24s.')).toBeUndefined();
    expect(
      parseAntigravityQuotaResetMs(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 123.',
      ),
    ).toBeUndefined();
  });

  it('仅保留 Gemini 与 Claude/GPT 两组（Gemini 5h 耗尽时复位时间只取 5h 绝不锁一周）', () => {
    const mergedResult: AntigravityHeadlessResult = {
      status: 'SUCCESS',
      response: '',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description:
                'Models within this group: Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, Orchestrator (Carbon), Orchestrator (Argon), Gemini 3.8 Flash',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.99, reset_time: '2026-11-24T23:21:30Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.99, reset_time: '2026-11-18T04:21:30Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-24T23:21:24Z' },
                { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '2026-11-18T04:21:24Z' },
              ],
            },
          ],
        },
      },
    };
    const mergedQuota = parseAntigravityUsage(mergedResult, 1_700_000_000_000);
    expect(mergedQuota.windows.map((w) => `${w.channel}:${w.window}`)).toEqual([
      'gemini:weekly',
      'gemini:5h',
      'thirdParty:weekly',
      'thirdParty:5h',
    ]);
    expect(antigravityQuotaStatus(mergedQuota, 'gemini')).toBe('available');

    // 仅 gemini 5h 耗尽时：gemini 状态判 exhausted，且重置时间只取 5h（绝不锁一周）
    const fiveHourExhausted: AntigravityHeadlessResult = {
      status: 'SUCCESS',
      response: '',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Carbon, Gemini 4 Argon',
              buckets: [
                { window: 'weekly', remaining_fraction: 0.85, reset_time: '2026-11-15T00:00:00.000Z' },
                { window: '5h', remaining_fraction: 0, reset_time: '2026-11-09T13:00:00.000Z' },
              ],
            },
          ],
        },
      },
    };
    const exhaustedQuota = parseAntigravityUsage(fiveHourExhausted, 1);
    expect(antigravityQuotaStatus(exhaustedQuota, 'gemini')).toBe('exhausted');
    expect(antigravityQuotaResetAt(exhaustedQuota, 'gemini')).toBe(RESET_5H);
  });

  it('extractAntigravityUsageGroupMeta 提取 /usage 各组模型数量与变更指纹（区分 Paid Pro 8 模型 vs Trial Pro 2 模型）', () => {
    const paidMeta = extractAntigravityUsageGroupMeta(REAL_USAGE);
    expect(paidMeta?.groupModelCounts).toEqual({ gemini: 8 });
    expect(paidMeta?.signature).toContain('gemini:Models within this group:');

    const trialUsage: AntigravityHeadlessResult = {
      status: 'SUCCESS',
      response: '',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash',
              buckets: [
                { window: 'weekly', remaining_fraction: 0.94 },
                { window: '5h', remaining_fraction: 0.77 },
              ],
            },
            {
              name: 'Claude and GPT models',
              description: 'Models within this group: Claude Sonnet 4.6, Claude Opus 4.6, GPT-OSS 120B',
              buckets: [
                { window: 'weekly', remaining_fraction: 1 },
                { window: '5h', remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    };
    const trialMeta = extractAntigravityUsageGroupMeta(trialUsage);
    expect(trialMeta?.groupModelCounts).toEqual({ gemini: 2, thirdParty: 3 });
    expect(trialMeta?.signature).not.toBe(paidMeta?.signature);
    expect(antigravityUsageModelsInclude(trialMeta?.groupModels, 'gemini', 'gemini-4-hydrogen')).toBe(true);
    expect(antigravityUsageModelsInclude(trialMeta?.groupModels, 'gemini', 'gemini-4-neon')).toBe(false);
    expect(antigravityUsageModelsInclude(trialMeta?.groupModels, 'thirdParty', 'claude-opus-4-6-thinking')).toBe(true);
    expect(antigravityUsageModelsInclude(trialMeta?.groupModels, 'thirdParty', 'claude-opus-5-5')).toBe(false);
    expect(antigravityUsageModelsInclude(trialMeta?.groupModels, 'thirdParty', 'gpt-oss-120b-medium')).toBe(true);
    expect(antigravityUsageModelsInclude(paidMeta?.groupModels, 'gemini', 'gemini-pro-orchestrator-neon')).toBe(true);

    // 同通道拆分多组（Claude + GPT）累加不覆写，且括号内逗号与句末尾注不虚增计数
    const splitGroups: AntigravityHeadlessResult = {
      status: 'SUCCESS',
      response: '',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 (Fast, Pro), Gemini 5 Nova. Subject to fair use.',
              buckets: [{ window: 'weekly', remaining_fraction: 0.7, reset_time: '2026-11-15T00:00:00.000Z' }],
            },
            {
              name: 'Claude Models',
              description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
              buckets: [],
            },
            {
              name: 'GPT Models',
              description: 'Models within this group: GPT-OSS 120B',
              buckets: [],
            },
          ],
        },
      },
    };
    const splitMeta = extractAntigravityUsageGroupMeta(splitGroups);
    expect(splitMeta?.groupModelCounts).toEqual({ gemini: 2, thirdParty: 3 });
    expect(antigravityUsageModelsInclude(splitMeta?.groupModels, 'gemini', 'gemini-5-nova')).toBe(true);
    expect(extractAntigravityUsageGroupMeta({ status: 'ERROR', response: '' })).toBeUndefined();

    // 纯 Gemini 周窗 Free 账号（无 5h、无 thirdParty）：正常判 available/exhausted，绝不卡在 unknown
    const weeklyOnlyAvailable = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        response: '',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [{ window: 'weekly', remaining_fraction: 0.6, reset_time: '2026-11-15T00:00:00.000Z' }],
              },
            ],
          },
        },
      },
      1,
    );
    expect(antigravityQuotaStatus(weeklyOnlyAvailable, 'gemini')).toBe('available');
    expect(antigravityQuotaResetAt(weeklyOnlyAvailable, 'gemini')).toBe(RESET_GEMINI_WEEKLY);

    const weeklyOnlyExhausted = parseAntigravityUsage(
      {
        status: 'SUCCESS',
        response: '',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [{ window: 'weekly', remaining_fraction: 0, reset_time: '2026-11-15T00:00:00.000Z' }],
              },
            ],
          },
        },
      },
      1,
    );
    expect(antigravityQuotaStatus(weeklyOnlyExhausted, 'gemini')).toBe('exhausted');
    expect(antigravityQuotaResetAt(weeklyOnlyExhausted, 'gemini')).toBe(RESET_GEMINI_WEEKLY);
  });

  it('classifyAntigravityAccountError 识别 agy usage 未登录提示 Please sign in', () => {
    expect(
      classifyAntigravityAccountError('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.'),
    ).toBe('auth-required');
  });
});
