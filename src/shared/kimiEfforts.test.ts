/**
 * kimi 思考档位值域合成（`@shared/kimiEfforts`）—— config.toml 与 KAP 目录
 * **共用同一份规则**，本用例钉住规则本身（两份调用点各自的取值口径另测）。
 *
 * 规则对齐 kimi CLI 的 `buildThinkingOption`：
 *   - 无 `thinking`/`always_thinking` 能力 → 无档位面（控件隐藏、不下发）；
 *   - `always_thinking` 不出 `off` 行（该模型关不掉思考），其余模型前置 `off`；
 *   - 合成后不足两档 = 没有可选项（纯 on/off 布尔模型不值得出控件）；
 *   - 默认档取声明值；声明值不在值域内取中位（与 CLI 同口径，不是取末档）。
 */

import { describe, expect, it } from 'vitest';

import { kimiEffortDomain } from './kimiEfforts';

describe('kimiEffortDomain', () => {
  it('非 always_thinking 的思考模型：前置 off 行，默认档取声明值', () => {
    expect(
      kimiEffortDomain({ capabilities: ['thinking'], supportEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }),
    ).toEqual({ efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'medium' });
  });

  it('always_thinking 模型：不出 off 行（该模型关不掉思考）', () => {
    expect(
      kimiEffortDomain({ capabilities: ['always_thinking'], supportEfforts: ['low', 'high'], defaultEffort: 'low' }),
    ).toEqual({ efforts: ['low', 'high'], defaultEffort: 'low' });
  });

  it('声明默认档不在值域内 → 取中位（CLI 同口径，不取末档）', () => {
    const domain = kimiEffortDomain({
      capabilities: ['thinking'],
      supportEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'bogus',
    });
    expect(domain?.defaultEffort).toBe('medium');
  });

  it('无 thinking 能力声明 → 无档位面（即便声明了 support_efforts）', () => {
    expect(kimiEffortDomain({ capabilities: [], supportEfforts: ['low', 'high'] })).toBeUndefined();
  });

  it('合成后不足两档 → 无档位面（纯 on/off 布尔模型不出控件）', () => {
    // 非 always：仅声明一档 + off = 两态开关，仍是合法值域（与 CLI 一致，不算「无档位」）。
    expect(kimiEffortDomain({ capabilities: ['thinking'], supportEfforts: ['high'] })).toEqual({
      efforts: ['off', 'high'],
      defaultEffort: 'high',
    });
    // 一档都没有 → 只剩 off 单档，没有可选项。
    expect(kimiEffortDomain({ capabilities: ['thinking'], supportEfforts: [] })).toBeUndefined();
    // always_thinking 不前置 off：单档即单档，无值域。
    expect(kimiEffortDomain({ capabilities: ['always_thinking'], supportEfforts: ['high'] })).toBeUndefined();
  });
});
