/**
 * litellmPricing 单测：美国四家（openai/anthropic/gemini/xai）的采信规则
 * —— provider 白名单 + key 前缀、per-token → per-1M 换算、长上下文分档、
 * mode/缺价过滤。规则真源见 `litellmPricing.ts` 头部注释。
 */

import { describe, expect, it } from 'vitest';

import { LITELLM_MIRRORS, litellmPricingEntries, perMillion } from './litellmPricing';

/** 造一条 LiteLLM 目录项（键名即真实目录写法）。 */
function entry(provider: string, cost: Record<string, number>, extra: Record<string, unknown> = {}) {
  return { litellm_provider: provider, mode: 'chat', ...cost, ...extra };
}

describe('perMillion', () => {
  it('per-token → per-1M，且抹掉二进制浮点噪声', () => {
    expect(perMillion(2e-6)).toBe(2);
    expect(perMillion(7.5e-7)).toBe(0.75);
    expect(perMillion(1e-7)).toBe(0.1);
    expect(perMillion(0)).toBe(0);
  });

  it('非法值 → undefined（不把 NaN/负价写进费率表）', () => {
    expect(perMillion(undefined)).toBeUndefined();
    expect(perMillion('2e-6')).toBeUndefined();
    expect(perMillion(-1)).toBeUndefined();
    expect(perMillion(Number.NaN)).toBeUndefined();
  });
});

describe('litellmPricingEntries（美国四家）', () => {
  it('四家官方条目逐条收下，单位换算成 1M tokens 的 USD', () => {
    const entries = litellmPricingEntries({
      'gemini/gemini-4-argon': entry('gemini', {
        input_cost_per_token: 2e-6,
        output_cost_per_token: 1e-5,
        cache_read_input_token_cost: 1e-7,
      }),
      'claude-opus-5-5': entry('anthropic', {
        input_cost_per_token: 4e-6,
        output_cost_per_token: 2e-5,
        cache_read_input_token_cost: 2e-7,
      }),
      'gpt-6-sol': entry('openai', { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 2e-7 }),
      'xai/grok-4.7': entry('xai', { input_cost_per_token: 2e-6, output_cost_per_token: 6e-6, cache_read_input_token_cost: 5e-7 }),
    });
    const byModel = new Map(entries.map((e) => [e.model, e]));
    expect(byModel.get('gemini-4-argon')).toMatchObject({ currency: 'usd', input: 2, output: 10, cacheRead: 0.1 });
    expect(byModel.get('claude-opus-5-5')).toMatchObject({ input: 4, output: 20, cacheRead: 0.2 });
    expect(byModel.get('gpt-6-sol')).toMatchObject({ input: 2, output: 10, cacheRead: 0.2 });
    expect(byModel.get('grok-4.7')).toMatchObject({ input: 2, output: 6, cacheRead: 0.5 });
    // 前缀只用于识别归属，不进费率表 key
    expect(entries.some((e) => e.model.includes('/'))).toBe(false);
  });

  it('聚合/转售 provider 一律不收（即使价格看起来合理）', () => {
    const entries = litellmPricingEntries({
      'openrouter/openai/gpt-6-sol': entry('openrouter', { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 }),
      'azure/gpt-6-sol': entry('azure', { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 }),
      'bedrock/claude-opus-5-5': entry('bedrock', { input_cost_per_token: 4e-6, output_cost_per_token: 2e-5 }),
      'vertex_ai/claude-opus-5-5': entry('vertex_ai-anthropic_models', { input_cost_per_token: 4e-6, output_cost_per_token: 2e-5 }),
      'xai/grok-4.7': entry('xai', { input_cost_per_token: 2e-6, output_cost_per_token: 6e-6 }),
    });
    expect(entries.map((e) => e.model)).toEqual(['grok-4.7']);
  });

  it('provider 是四家但 key 前缀不属于它（镜像冒充）也不收', () => {
    const entries = litellmPricingEntries({
      'azure/gpt-6-sol': entry('openai', { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 }),
      'vertex_ai/gemini-4-argon': entry('gemini', { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 }),
      'gpt-6-luna': entry('openai', { input_cost_per_token: 1e-7, output_cost_per_token: 5e-7 }),
      'gemini/gemini-4-argon': entry('gemini', { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 }),
    });
    expect(entries.map((e) => e.model).sort()).toEqual(['gemini-4-argon', 'gpt-6-luna']);
  });

  it('长上下文分档映射到 contextTiers（≤272k 基准价，>272k 用高档价）', () => {
    const [gpt] = litellmPricingEntries({
      'gpt-6-sol': entry('openai', {
        input_cost_per_token: 2e-6,
        output_cost_per_token: 1e-5,
        cache_read_input_token_cost: 2e-7,
        input_cost_per_token_above_272k_tokens: 4e-6,
        output_cost_per_token_above_272k_tokens: 1.5e-5,
        cache_read_input_token_cost_above_272k_tokens: 4e-7,
      }),
    });
    expect(gpt!.input).toBe(2);
    expect(gpt!.contextTiers).toEqual([
      { max: 272_000, input: 2, output: 10, cacheRead: 0.2 },
      { max: undefined, input: 4, output: 15, cacheRead: 0.4 },
    ]);
  });

  it('无分档字段的模型不带 contextTiers（不伪造分档）', () => {
    const [m] = litellmPricingEntries({
      'claude-sonnet-5-5': entry('anthropic', { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 }),
    });
    expect(m!.contextTiers).toBeUndefined();
  });

  it('非对话 mode（embedding / image / audio）不入表', () => {
    const entries = litellmPricingEntries({
      'openai/text-embedding-3-large': {
        litellm_provider: 'openai',
        mode: 'embedding',
        input_cost_per_token: 1.3e-7,
      },
      'gpt-6-sol': entry('openai', { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 }),
    });
    expect(entries.map((e) => e.model)).toEqual(['gpt-6-sol']);
  });

  it('缺价条目跳过；cacheRead 缺省按 0（该部分不计费）', () => {
    const entries = litellmPricingEntries({
      'openai/no-price': { litellm_provider: 'openai', mode: 'chat' },
      'claude-opus-5-5': entry('anthropic', { input_cost_per_token: 4e-6, output_cost_per_token: 2e-5 }),
    });
    expect(entries.map((e) => e.model)).toEqual(['claude-opus-5-5']);
    expect(entries[0]!.cacheRead).toBe(0);
  });

  it('目录键归一：大写/点号/前缀/尾部 [1M] 都折成同一裸名', () => {
    const entries = litellmPricingEntries({
      'anthropic/Claude-Opus-5-5': entry('anthropic', { input_cost_per_token: 4e-6, output_cost_per_token: 2e-5 }),
      'gemini/gemini-4-argon[1M]': entry('gemini', { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 }),
    });
    expect(entries.map((e) => e.model).sort()).toEqual(['claude-opus-5-5', 'gemini-4-argon']);
  });

  it('同裸名多个 provider 镜像时先到先得（不产生重复行）', () => {
    const entries = litellmPricingEntries({
      'openai/gpt-6-sol': entry('openai', { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 }),
      'gpt-6-sol': entry('openai', { input_cost_per_token: 9e-6, output_cost_per_token: 9e-5 }),
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.input).toBe(2);
  });

  it('空目录 / 脏值不抛错', () => {
    expect(litellmPricingEntries({})).toEqual([]);
    expect(litellmPricingEntries({ x: undefined, y: {} as never })).toEqual([]);
  });

  it('镜像列表：全部 https、按序回退、至少含 jsDelivr 与 GitHub 原生出口', () => {
    expect(LITELLM_MIRRORS.length).toBeGreaterThan(1);
    for (const u of LITELLM_MIRRORS) expect(u.startsWith('https://')).toBe(true);
    expect(LITELLM_MIRRORS.some((u) => u.includes('cdn.jsdelivr.net'))).toBe(true);
    expect(LITELLM_MIRRORS.some((u) => u.includes('raw.githubusercontent.com'))).toBe(true);
  });
});
