import { describe, expect, it } from 'vitest';

import { stripModelTierSuffix } from './modelName';

describe('stripModelTierSuffix（自动合并的窗口/思考档剥离）', () => {
  it('空格分隔的窗口档：Cantus / Ultimate / Kimi', () => {
    expect(stripModelTierSuffix('Cantus 400K')).toBe('Cantus');
    expect(stripModelTierSuffix('Cantus 1M')).toBe('Cantus');
    expect(stripModelTierSuffix('Ultimate 200K')).toBe('Ultimate');
    expect(stripModelTierSuffix('Kimi-K3.1-Pro 1M')).toBe('Kimi-K3.1-Pro');
  });

  it('末尾括号补注整段丢弃', () => {
    expect(stripModelTierSuffix('Sonus (Sonus 400K)')).toBe('Sonus');
    expect(stripModelTierSuffix('Ultimate (200K)')).toBe('Ultimate');
  });

  it('末尾思考档（连字符/空格）', () => {
    expect(stripModelTierSuffix('gemini-4-argon-high')).toBe('gemini-4-argon');
    expect(stripModelTierSuffix('gemini-4-argon-medium')).toBe('gemini-4-argon');
    expect(stripModelTierSuffix('gemini-4-argon medium')).toBe('gemini-4-argon');
  });

  it('连字符窗口不是档位：k3-256k 是独立模型（费率不同）', () => {
    expect(stripModelTierSuffix('k3-256k')).toBe('k3-256k');
    expect(stripModelTierSuffix('deepseek-v4-pro')).toBe('deepseek-v4-pro');
    expect(stripModelTierSuffix('claude-haiku-4-5')).toBe('claude-haiku-4-5');
    expect(stripModelTierSuffix('gpt-5.4-mini')).toBe('gpt-5.4-mini');
  });

  it('幂等、空值安全', () => {
    expect(stripModelTierSuffix('')).toBe('');
    const once = stripModelTierSuffix('Cantus 400K');
    expect(stripModelTierSuffix(once)).toBe(once);
    // 窗口 + 思考档叠加形态：一次调用必须收敛（先剥思考档再剥窗口档）。
    expect(stripModelTierSuffix('Ultimate 200K-high')).toBe('Ultimate');
    expect(stripModelTierSuffix(stripModelTierSuffix('Ultimate 200K-high'))).toBe('Ultimate');
  });
});
