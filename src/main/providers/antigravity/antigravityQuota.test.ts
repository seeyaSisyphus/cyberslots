import { describe, expect, it } from 'vitest';

import type { AntigravityHeadlessResult } from '../../engine/antigravity/antigravityHeadless';
import {
  AntigravityUsageError,
  antigravityChannelForModel,
  antigravityQuotaResetAt,
  antigravityQuotaStatus,
  antigravityRequiredQuotaWindows,
  classifyAntigravityAccountError,
  isAntigravityQuotaNoticeText,
  parseAntigravityQuotaResetMs,
  parseAntigravityUsage,
} from './antigravityQuota';

const RESET_5H = Date.parse('2026-11-09T13:00:00.000Z');
const RESET_GEMINI_WEEKLY = Date.parse('2026-11-15T00:00:00.000Z');
const RESET_3P_5H = Date.parse('2026-11-09T14:00:00.000Z');
const RESET_3P_WEEKLY = Date.parse('2026-11-16T00:00:00.000Z');
const RESET_ARGON_WEEKLY = Date.parse('2026-11-17T00:00:00.000Z');

/** 真实 `/usage` 形状：三类分组、共五桶（Gemini 2 + thirdParty 2 + Argon 1）。 */
const REAL_USAGE: AntigravityHeadlessResult = {
  status: 'SUCCESS',
  response: 'usage',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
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
        {
          name: 'Gemini 4 Argon',
          buckets: [
            { window: 'weekly', remaining_fraction: 0.67, reset_time: '2026-11-17T00:00:00.000Z' },
          ],
        },
      ],
    },
  },
};

describe('antigravityQuota', () => {
  it.each([
    ['gemini-4-argon-high', 'argon'],
    ['Gemini 4 Argon (High)', 'argon'],
    ['gemini-pro-orchestrator-g1-pro', 'argon'],
    ['Orchestrator (Argon)', 'argon'],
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

  it('Argon 先判，避免被普通 Gemini 规则吞掉', () => {
    expect(antigravityChannelForModel('gemini-4-argon-medium')).toBe('argon');
    expect(antigravityRequiredQuotaWindows('argon')).toEqual(['weekly']);
  });

  it('普通 Gemini 与第三方池都必须同时检查 5 小时和周窗口', () => {
    expect(antigravityRequiredQuotaWindows('gemini')).toEqual(['5h', 'weekly']);
    expect(antigravityRequiredQuotaWindows('thirdParty')).toEqual(['5h', 'weekly']);
  });

  it('真实三类五桶样本：通道、窗口、余量与 reset 时间逐格解析', () => {
    const quota = parseAntigravityUsage(REAL_USAGE, 1_700_000_000_000);
    expect(quota.queriedAt).toBe(1_700_000_000_000);
    expect(quota.windows).toEqual([
      { channel: 'gemini', window: '5h', remainingFraction: 0.82, resetsAt: RESET_5H },
      { channel: 'gemini', window: 'weekly', remainingFraction: 0.41, resetsAt: RESET_GEMINI_WEEKLY },
      { channel: 'thirdParty', window: '5h', remainingFraction: 0, resetsAt: RESET_3P_5H },
      { channel: 'thirdParty', window: 'weekly', remainingFraction: 0, resetsAt: RESET_3P_WEEKLY },
      { channel: 'argon', window: 'weekly', remainingFraction: 0.67, resetsAt: RESET_ARGON_WEEKLY },
    ]);
    expect(antigravityQuotaStatus(quota, 'gemini')).toBe('available');
    expect(antigravityQuotaStatus(quota, 'thirdParty')).toBe('exhausted');
    expect(antigravityQuotaStatus(quota, 'argon')).toBe('available');
  });

  it('Argon 只认独立周桶：weekly 有余额即 available，weekly 为 0 即 exhausted', () => {
    const weeklyOnly = (remaining: number) =>
      parseAntigravityUsage(
        {
          status: 'SUCCESS',
          response: '',
          command: {
            name: 'usage',
            data: { groups: [{ name: 'Gemini 4 Argon', buckets: [{ window: 'weekly', remaining_fraction: remaining }] }] },
          },
        },
        1,
      );
    expect(antigravityQuotaStatus(weeklyOnly(1), 'argon')).toBe('available');
    expect(antigravityQuotaStatus(weeklyOnly(0), 'argon')).toBe('exhausted');
    // 同一份 quota 里没有 Gemini 5h/周桶 → 普通 Gemini 不得被 Argon 周桶代偿。
    expect(antigravityQuotaStatus(weeklyOnly(1), 'gemini')).toBe('unknown');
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
    expect(antigravityQuotaStatus(gemini5hOnly, 'argon')).toBe('unknown');
    expect(antigravityQuotaStatus(undefined, 'gemini')).toBe('unknown');
    expect(antigravityQuotaStatus(parseAntigravityUsage(REAL_USAGE, 1), 'unknown')).toBe('unknown');
  });

  it('resetAt 取所需窗口的最大值，忽略非本通道与非必需窗口', () => {
    const quota = parseAntigravityUsage(REAL_USAGE, 1);
    expect(antigravityQuotaResetAt(quota, 'gemini')).toBe(RESET_GEMINI_WEEKLY);
    expect(antigravityQuotaResetAt(quota, 'thirdParty')).toBe(RESET_3P_WEEKLY);
    expect(antigravityQuotaResetAt(quota, 'argon')).toBe(RESET_ARGON_WEEKLY);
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

  it('普通文本形式的官方额度通知可识别，但正常讨论 quota 不误判', () => {
    expect(isAntigravityQuotaNoticeText('\n⚠ Individual quota reached. Please upgrade your subscription\nto increase your limits. Resets in 12h9m10s.\n')).toBe(true);
    expect(isAntigravityQuotaNoticeText('我先检查文件。\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 59m12s.')).toBe(true);
    expect(isAntigravityQuotaNoticeText('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 54.3s.')).toBe(true);
    expect(isAntigravityQuotaNoticeText('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 0s.')).toBe(true);
    expect(isAntigravityQuotaNoticeText('请分析 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 12h9m10s.')).toBe(false);
    expect(isAntigravityQuotaNoticeText('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 12h9m10s.\n接下来我继续执行')).toBe(false);
    expect(isAntigravityQuotaNoticeText('quota exceeded')).toBe(false);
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
    expect(parseAntigravityQuotaResetMs('RESOURCE_EXHAUSTED: quota exceeded')).toBeUndefined();
    expect(parseAntigravityQuotaResetMs('Resets in 1h7m24s.')).toBeUndefined();
    expect(
      parseAntigravityQuotaResetMs(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 123.',
      ),
    ).toBeUndefined();
  });

  it('真实 slot-8 合并计费响应（Gemini Models description 含 Argon 且无第 3 组）：打标 argonInGemini 并联动状态与冷却', () => {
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
    expect(mergedQuota.argonInGemini).toBe(true);
    expect(antigravityQuotaStatus(mergedQuota, 'argon')).toBe('available');

    // 仅 gemini 5h 耗尽时：argon 状态也判 exhausted，且重置时间只取 5h（绝不锁一周）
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
    expect(exhaustedQuota.argonInGemini).toBe(true);
    expect(antigravityQuotaStatus(exhaustedQuota, 'argon')).toBe('exhausted');
    expect(antigravityQuotaResetAt(exhaustedQuota, 'argon')).toBe(RESET_5H);

    // 若同时存在独立的 Gemini 4 Argon 分组，不得置 argonInGemini
    const standalonePlusDesc: AntigravityHeadlessResult = {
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
                { window: '5h', remaining_fraction: 1, reset_time: '2026-11-09T13:00:00.000Z' },
                { window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-15T00:00:00.000Z' },
              ],
            },
            {
              name: 'Gemini 4 Argon',
              buckets: [{ window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-11-17T00:00:00.000Z' }],
            },
          ],
        },
      },
    };
    const standaloneQuota = parseAntigravityUsage(standalonePlusDesc, 1);
    expect(standaloneQuota.argonInGemini).toBeUndefined();
    expect(antigravityQuotaResetAt(standaloneQuota, 'argon')).toBe(RESET_ARGON_WEEKLY);
  });
});
