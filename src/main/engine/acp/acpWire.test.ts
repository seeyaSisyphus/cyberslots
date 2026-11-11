import type { SessionConfigOption, SessionNotification } from '@agentclientprotocol/sdk';

import { describe, expect, it } from 'vitest';

import {
  acpCommandCatalog,
  acpConfigValues,
  acpCumulativeBreakdown,
  acpPermissionOptions,
  acpPlanEntries,
  acpText,
  acpToolLocations,
  acpToolStatus,
  acpUsageUpdate,
  configOption,
  configValues,
  sessionUpdateOf,
} from './acpWire';

describe('acpWire：纯映射的单一真源', () => {
  it('acpText：string / text 块 / resource 块取文本，图片与空值不伪造', () => {
    expect(acpText('hello')).toBe('hello');
    expect(acpText({ type: 'text', text: 'hi' })).toBe('hi');
    expect(acpText({ type: 'resource', resource: { text: 'file body' } })).toBe('file body');
    expect(acpText({ type: 'image', data: 'xx', mimeType: 'image/png' })).toBeUndefined();
    expect(acpText({ type: 'text', text: '' })).toBeUndefined();
    expect(acpText(undefined)).toBeUndefined();
  });

  it('acpToolStatus：只认四个 ACP 状态，其余 undefined（本帧不改状态）', () => {
    expect(acpToolStatus('pending')).toBe('pending');
    expect(acpToolStatus('in_progress')).toBe('in_progress');
    expect(acpToolStatus('completed')).toBe('completed');
    expect(acpToolStatus('failed')).toBe('failed');
    expect(acpToolStatus('canceled')).toBeUndefined();
    expect(acpToolStatus(undefined)).toBeUndefined();
  });

  it('acpToolLocations：只取有 path 的项；全空返回 undefined', () => {
    expect(acpToolLocations({ locations: [{ path: 'a.ts' }, { path: '' }, {}] })).toEqual(['a.ts']);
    expect(acpToolLocations({ locations: [] })).toBeUndefined();
    expect(acpToolLocations({})).toBeUndefined();
  });

  it('acpPlanEntries：缺省不带 priority，withPriority=true 时按 antigravity 口径带上', () => {
    const raw = [{ content: 'a', status: 'completed', priority: 'high' }];
    expect(acpPlanEntries(raw)).toEqual([{ content: 'a', status: 'completed' }]);
    expect(acpPlanEntries(raw, { withPriority: true })).toEqual([
      { content: 'a', status: 'completed', priority: 'high' },
    ]);
    expect(acpPlanEntries('bad')).toEqual([]);
  });

  it('acpCommandCatalog：保留 name/description/hint，丢弃无名字条目', () => {
    expect(
      acpCommandCatalog({
        availableCommands: [
          { name: 'compact', description: '压缩', input: { hint: '/compact' } },
          { description: 'missing name' },
        ],
      }),
    ).toEqual([{ name: 'compact', description: '压缩', hint: '/compact' }]);
    expect(acpCommandCatalog({})).toEqual([]);
  });

  it('acpPermissionOptions：kind 缺省 allow_once，无 id/name 丢弃', () => {
    expect(
      acpPermissionOptions([
        { optionId: 'allow', name: 'Allow', kind: 'allow_once', description: 'once' },
        { optionId: 'deny', name: 'Deny' },
        { name: 'no id' },
      ]),
    ).toEqual([
      { optionId: 'allow', name: 'Allow', kind: 'allow_once', description: 'once' },
      { optionId: 'deny', name: 'Deny', kind: 'allow_once' },
    ]);
    expect(acpPermissionOptions(undefined)).toEqual([]);
  });

  it('acpUsageUpdate：used/size 取整，只有 USD 才算 costUsd', () => {
    expect(acpUsageUpdate({ used: 10.4, size: 20.6 })).toEqual({ used: 10, size: 21 });
    expect(acpUsageUpdate({ used: 1, cost: { amount: 0.5, currency: 'USD' } })).toEqual({
      used: 1,
      size: 0,
      costUsd: 0.5,
    });
    expect(acpUsageUpdate({ used: 1, cost: { amount: 0.5, currency: 'CNY' } })).toEqual({
      used: 1,
      size: 0,
    });
    // 缺 currency 按 USD 处理（既是旧行为，也明确写死方向）。
    expect(acpUsageUpdate({ used: 1, cost: { amount: 0.5 } })).toEqual({
      used: 1,
      size: 0,
      costUsd: 0.5,
    });
    expect(acpUsageUpdate({})).toBeUndefined();
  });

  it('acpCumulativeBreakdown：total 含缓存时把缓存从 input 里扣掉，避免双计', () => {
    // total = input + output + cached → input 不含缓存。
    expect(
      acpCumulativeBreakdown({
        usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2, cachedWriteTokens: 1, totalTokens: 18 },
      }),
    ).toEqual({ inputTokens: 13, cachedInputTokens: 2, outputTokens: 5 });
    // total = input + output → input 已含缓存。
    expect(
      acpCumulativeBreakdown({
        usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2, cachedWriteTokens: 1, totalTokens: 15 },
      }),
    ).toEqual({ inputTokens: 10, cachedInputTokens: 2, outputTokens: 5 });
    expect(acpCumulativeBreakdown({})).toBeUndefined();
  });

  it('acpConfigValues：values 优先、平铺 options 展平；分组与空值不猜', () => {
    expect(acpConfigValues({ values: ['low', 'high'] })).toEqual(['low', 'high']);
    expect(acpConfigValues({ options: [{ value: 'a' }, { value: 'b' }] })).toEqual(['a', 'b']);
    // 分组形态不在两家既有协议里，保持「不猜」（旧 AG 实现同样返回 []）。
    expect(acpConfigValues({ options: [{ group: 'g', options: [{ value: 'x' }] }] })).toEqual([]);
    expect(acpConfigValues({ options: [{ value: '' }] })).toEqual([]);
    expect(acpConfigValues(undefined)).toEqual([]);
    // 两种形态同时存在时 values 优先（不得合并成第二语义）。
    expect(acpConfigValues({ values: ['a'], options: [{ value: 'b' }] })).toEqual(['a']);
  });

  it('configOption / configValues：保留旧调用点签名（id 或 category 命中）', () => {
    const options: SessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'm1',
        options: [{ value: 'm1', name: 'M1' }],
      },
      {
        id: 't',
        category: 'thought_level',
        name: 'Thinking',
        type: 'select',
        currentValue: 'low',
        options: [{ value: 'low', name: 'Low' }],
      },
    ];
    expect(configOption(options, 'model')?.id).toBe('model');
    expect(configOption(options, 'thought_level')?.id).toBe('t');
    expect(configValues(configOption(options, 'thought_level'))).toEqual(['low']);
    expect(configValues(undefined)).toEqual([]);
  });

  it('sessionUpdateOf：缺 update 返回 undefined', () => {
    const notification: SessionNotification = {
      sessionId: 's',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } },
    };
    expect(sessionUpdateOf(notification)).toEqual(notification.update);
    expect(sessionUpdateOf({ sessionId: 's' } as SessionNotification)).toBeUndefined();
  });
});
