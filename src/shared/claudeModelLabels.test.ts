/** @shared/claudeModelLabels 展示名回归（手机端与桌面共用同一格式化逻辑）。 */
import { describe, expect, it } from 'vitest';
import { claudeModelLabel, engineRoleModelLabel } from './claudeModelLabels';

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

describe('engineRoleModelLabel（赛马「引擎 · 模型」展示位）', () => {
  it('claude 别名被网关转接时显示真实模型名，不显示裸槽位名', () => {
    // 用户配了 ANTHROPIC_DEFAULT_SONNET_MODEL=deepseek-v4-pro → 赛马审计角色
    // 显示 deepseek-v4-pro，而不是会让人误读成「跑的就是 Sonnet」的 sonnet。
    expect(engineRoleModelLabel('claude', 'sonnet', { sonnet: 'deepseek-v4-pro' }, 'zh', { short: true })).toBe('deepseek-v4-pro');
    // 未开 short 时保留「真实名（槽位）」完整形态。
    expect(engineRoleModelLabel('claude', 'sonnet', { sonnet: 'deepseek-v4-pro' }, 'zh')).toBe('deepseek-v4-pro（Sonnet）');
  });

  it('claude 未配映射时回落内置友好名，不猜测版本', () => {
    expect(engineRoleModelLabel('claude', 'sonnet', undefined, 'zh')).toBe('Claude Sonnet');
    expect(engineRoleModelLabel('claude', 'opus', {}, 'zh')).toBe('Claude Opus');
  });

  it('非 claude 引擎原样返回 modelId（不做任何猜测）', () => {
    expect(engineRoleModelLabel('codex', 'gpt-5', { sonnet: 'x' }, 'zh')).toBe('gpt-5');
    expect(engineRoleModelLabel('omp-rpc', 'deepseek/deepseek-v4-flash', null, 'zh')).toBe('deepseek/deepseek-v4-flash');
  });

  it('无 modelId 时返回空串（调用方据此回落「默认模型」文案）', () => {
    expect(engineRoleModelLabel('claude', '', {}, 'zh')).toBe('');
    expect(engineRoleModelLabel('claude', undefined, {}, 'zh')).toBe('');
  });
});
