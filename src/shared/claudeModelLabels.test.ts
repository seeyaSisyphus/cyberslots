/** @shared/claudeModelLabels 展示名回归（手机端与桌面共用同一格式化逻辑）。 */
import { describe, expect, it } from 'vitest';
import { claudeModelLabel } from './claudeModelLabels';

describe('claudeModelLabel', () => {
  it('网关映射的别名显示「自定义名（别名短名）」', () => {
    expect(claudeModelLabel('sonnet', 'deepseek-chat', 'zh')).toBe('deepseek-chat（Sonnet）');
    expect(claudeModelLabel('custom', 'my-model', 'zh')).toBe('my-model（Custom）');
  });

  it('short 紧凑形态（输入框胶囊）：有映射时省略「（别名）」后缀', () => {
    expect(claudeModelLabel('sonnet', 'deepseek-chat', 'zh', { short: true })).toBe('deepseek-chat');
    expect(claudeModelLabel('default', 'glm-5', 'zh', { short: true })).toBe('glm-5');
    // 无映射时 short 不生效，回落友好名与完整形态一致
    expect(claudeModelLabel('sonnet', undefined, 'zh', { short: true })).toBe('Claude Sonnet');
  });

  it('未映射别名回落内置友好名，不猜测实际模型版本', () => {
    expect(claudeModelLabel('sonnet', undefined, 'zh')).toBe('Claude Sonnet');
    expect(claudeModelLabel('fable', undefined, 'en')).toBe('Claude Fable');
  });

  it('default 槽位区分中英文文案', () => {
    expect(claudeModelLabel('default', undefined, 'zh')).toBe('Default（跟随登录）');
    expect(claudeModelLabel('default', undefined, 'en')).toBe('Default (follows login)');
  });

  it('未知完整模型 id 原样保留', () => {
    expect(claudeModelLabel('claude-sonnet-4-5-20250929', undefined, 'zh')).toBe('claude-sonnet-4-5-20250929');
  });
});
