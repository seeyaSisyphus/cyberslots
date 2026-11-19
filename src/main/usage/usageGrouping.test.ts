/**
 * usageGrouping 单测：渠道/家族解析（用户真实模型名）+ 桶累加器三态。
 *
 * 覆盖用户 2026-10-24 的五类需求：Cantus（渠道即家族）、K3.1（前缀分渠道）、
 * WorkBuddy 国际 vs DS 官方、Gemini 思考档、窗口档（Ultimate/Sonus）。
 * 另钉住「k3-256k 不得被当窗口变体」与「零 token 残差段不得伪造 ≥」。
 */

import { describe, expect, it } from 'vitest';

import type { PricingEntry } from '@shared/types';
import { UsageGroupBuckets, resolveUsageGroup } from './usageGrouping';
import { findPricingWithGatewayFallback, pricingTable } from './pricing';

/** 只填解析需要的两个名字（display / 计费键）。 */
const group = (display: string, billingKey = display.toLowerCase()) => resolveUsageGroup(display, billingKey);

const priced = (model: string, input = 1): PricingEntry => ({ model, input, output: 2, cacheRead: 0.1 });

describe('resolveUsageGroup — 渠道 + 家族', () => {
  it('Cantus 一律 qoder（裸名/前缀/窗口都同组，窗口不进显示名）', () => {
    const a = group('qoder/Cantus 400K', 'cantus 400k');
    const b = group('cantus 400k', 'cantus 400k');
    const c = group('qoder/Cantus 1M', 'cantus 1m');
    expect(a.key).toBe(b.key);
    expect(b.key).toBe(c.key);
    expect(a.label).toBe('qoder/cantus');
  });

  it('kimi 前缀与裸 k3.1-pro 同组；qoder 的 K3.1 不与其合并', () => {
    const a = group('kimi/k3.1-pro', 'k3.1-pro');
    const b = group('k3.1-pro', 'k3.1-pro');
    const c = group('qoder/Kimi-K3.1-Pro 1M', 'kimi-k3.1-pro 1m');
    expect(a.key).toBe(b.key);
    expect(c.key).not.toBe(a.key);
    expect(a.label).toBe('kimi/k3.1 pro');
    expect(c.label).toBe('qoder/k3.1 pro');
  });

  it('k3.1-pro-highspeed 与 k3.1-pro 必须分桶（费率相差 2 倍，绝不混为多种费率）', () => {
    const pro = group('kimi/k3.1-pro', 'kimi-k3.1-pro');
    const hi = group('kimi/k3.1-pro-highspeed', 'kimi-k3.1-pro-highspeed');
    const hiBare = group('k3.1-pro-highspeed', 'k3.1-pro-highspeed');
    const hiWb = group('wb/cn:k3.1-pro-highspeed', 'k3.1-pro-highspeed');

    expect(hi.key).not.toBe(pro.key);
    expect(hi.key).toBe(hiBare.key);
    expect(hi.label).toBe('kimi/k3.1 pro highspeed');
    expect(hiWb.key).not.toBe(hi.key);
    expect(hiWb.label).toBe('wb/cn:k3.1 pro highspeed');

    const b = new UsageGroupBuckets(true);
    b.add({
      model: 'kimi-k3.1-pro',
      display: 'kimi/k3.1-pro',
      input: 1000,
      output: 100,
      cached: 0,
      calls: 2,
      costUsd: 0.02,
      pricing: priced('kimi-k3.1-pro', 13),
    });
    b.add({
      model: 'kimi-k3.1-pro-highspeed',
      display: 'kimi/k3.1-pro-highspeed',
      input: 1000,
      output: 100,
      cached: 0,
      calls: 1,
      costUsd: 0.04,
      pricing: priced('kimi-k3.1-pro-highspeed', 26),
    });
    const rows = b.rows();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.model)).toEqual(['kimi/k3.1 pro', 'kimi/k3.1 pro highspeed']);
    expect(rows.every((r) => r.pricing !== undefined)).toBe(true);
  });

  it('WorkBuddy 国际的各种写法同组；裸 deepseek-flash 是 DS 官方另一组', () => {
    const keys = [
      group('wb/g:deepseek-flash', 'deepseek-flash'),
      group('wb/global:deepseek-flash', 'deepseek-flash'),
      group('wb:global:deepseek-flash', 'deepseek-flash'),
      group('deepseek-official/wb/g:deepseek-flash', 'deepseek-flash'),
      group('deepseek-official/wb:global:deepseek-flash', 'deepseek-flash'),
      group('workbuddy/global:deepseek-flash', 'deepseek-flash'),
    ].map((g) => g.key);
    expect(new Set(keys).size).toBe(1);
    expect(group('wb/g:deepseek-flash', 'deepseek-flash').label).toBe('wb/g:deepseek-flash');
    expect(group('deepseek-official/wb:global:deepseek-flash', 'deepseek-flash').label).toBe('wb/g:deepseek-flash');
    const official = group('deepseek-flash', 'deepseek-flash');
    expect(official.key).not.toBe(keys[0]);
    expect(official.label).toBe('deepseek-flash');
    expect(group('deepseek-official/deepseek-flash', 'deepseek-flash').key).toBe(official.key);
  });

  it('WorkBuddy 中国站的各种写法同组，且不与国际站混桶', () => {
    const cn = [
      group('workbuddy/cn:deepseek-v4.1-flash', 'deepseek-v4.1-flash'),
      group('wb/cn:deepseek-v4.1-flash', 'deepseek-v4.1-flash'),
      group('wb:cn:deepseek-v4.1-flash', 'deepseek-v4.1-flash'),
      group('deepseek-official/wb:cn:deepseek-v4.1-flash', 'deepseek-v4.1-flash'),
    ];
    expect(new Set(cn.map((g) => g.key)).size).toBe(1);
    expect(cn.every((g) => g.label === 'wb/cn:deepseek-v4.1-flash')).toBe(true);
    expect(cn[0]!.key).not.toBe(group('wb/g:deepseek-v4.1-flash', 'deepseek-v4.1-flash').key);
  });

  it('裸名规则只归官方，不得吞掉其它供应商的 DeepSeek / Cantus', () => {
    const official = group('deepseek-flash', 'deepseek-flash');
    for (const display of ['deepseek/deepseek-flash', 'deepseek:deepseek-flash', 'deepseek-official:deepseek-flash']) {
      expect(group(display, 'deepseek-flash').key).toBe(official.key);
    }
    for (const display of ['openrouter/deepseek-flash', 'openrouter:deepseek-flash']) {
      const other = group(display, 'deepseek-flash');
      expect(other.key).not.toBe(official.key);
      expect(other.label).toBe('openrouter/deepseek-flash');
    }
    const cantus = group('openrouter/cantus', 'cantus');
    expect(cantus.key).not.toBe(group('cantus', 'cantus').key);
    expect(cantus.label).toBe('openrouter/cantus');
  });

  it('冒号档位不复制渠道或模型前缀，kimi/antigravity 冒号与斜杠同桶同名', () => {
    expect(group('sonus:max', 'sonus:max')).toEqual(group('sonus', 'sonus'));
    expect(group('wb/g:cantus:max', 'cantus:max')).toEqual(group('wb/g:cantus', 'cantus'));
    expect(group('kimi:k3', 'k3')).toEqual(group('kimi/k3', 'k3'));
    expect(group('google-antigravity:gemini-4-argon-high', 'gemini-4-argon-high')).toEqual(
      group('google-antigravity/gemini-4-argon-high', 'gemini-4-argon-high'),
    );
  });

  it('通用冒号供应商在变体后缀下仍保留渠道，不与官方同名裂行', () => {
    expect(group('openrouter:qwen:free', 'qwen:free')).toEqual(group('openrouter/qwen:free', 'qwen:free'));
    const other = group('openrouter:deepseek-flash:free', 'deepseek-flash:free');
    expect(other.label).toBe('openrouter/deepseek-flash');
    expect(other.key).not.toBe(group('deepseek-flash', 'deepseek-flash').key);
  });

  it('Ultimate / Sonus 的窗口档与括号补注不参与身份（billing 用真实形态）', () => {
    const ultimate = [
      group('qoder/Ultimate', 'ultimate'),
      group('qoder/Ultimate 200K', 'ultimate 200k'),
      group('qoder/Ultimate 400K', 'ultimate 400k'),
      group('qoder/Ultimate 1M', 'ultimate 1m'),
    ];
    expect(new Set(ultimate.map((g) => g.key)).size).toBe(1);
    expect(ultimate[1]!.label).toBe('qoder/Ultimate');

    const sonus = [
      group('qoder/Sonus 400K', 'sonus 400k'),
      group('qoder/Sonus 200K', 'sonus 200k'),
      group('qoder/Sonus (Sonus 400K)', 'sonus (sonus 400k)'),
    ];
    expect(new Set(sonus.map((g) => g.key)).size).toBe(1);
    expect(sonus[2]!.label).toBe('qoder/Sonus');
  });

  it('嵌套网关：裸 wb 归国内站、wb/g: 归国际站（分行但都查得到费率）', () => {
    // 2026-10-30 实测的同一物理模型两种 relay 形态。2026-11-11 起口径改为
    // 「裸 wb = 国内站」（my-gateway 的模型名协议：无 realm 前缀默认 cn），故两者是
    // 不同渠道、各占一行；仍须保证两行都查得到费率（旧实现裸名计费键
    // `wb/deepseek-flash` 查不到价 → 该行显示「—」）。
    const cn = group('deepseek-official/wb/deepseek-flash', 'wb/deepseek-flash');
    const intl = group('deepseek-official/wb/g:deepseek-flash', 'deepseek-flash');
    expect(cn.label).toBe('wb/cn:deepseek-flash');
    expect(intl.label).toBe('wb/g:deepseek-flash');
    expect(cn.key).not.toBe(intl.key);
    // 渠道规则匹配显示名里**任意位置**的 `wb/` 段：嵌套裸名与顶层裸名同桶（同一国内站），
    // 嵌套 `g:` 与顶层 `g:` 同桶（同一国际站），不会因嵌套多出一行。
    expect(cn.key).toBe(group('wb/deepseek-flash', 'deepseek-flash').key);
    expect(intl.key).toBe(group('wb/g:deepseek-flash', 'deepseek-flash').key);
    expect(findPricingWithGatewayFallback('wb/deepseek-flash', pricingTable())?.model).toBe('deepseek-flash');
    expect(findPricingWithGatewayFallback('deepseek-official/wb/deepseek-flash', pricingTable())?.model).toBe('deepseek-flash');
  });

  it('★ 裸 wb/… 归国内站（2026-11-11 报障：opencode 的 wb/kimi-k3.1-pro 被显示成 wb/g:）', () => {
    // my-gateway 模型名协议：`g:`/`global:` → 国际；`cn:` → 国内；**无前缀默认国内**。
    // opencode 配的 `wb/kimi-k3.1-pro` 是裸名 → 实际走 codebuddy.cn，展示名不得写成 wb/g:。
    const bare = group('wb/kimi-k3.1-pro', 'kimi-k3.1-pro');
    expect(bare.label).toBe('wb/cn:k3.1 pro');
    const intl = group('wb/g:kimi-k3.1-pro', 'kimi-k3.1-pro');
    expect(intl.label).toBe('wb/g:k3.1 pro');
    expect(bare.key).not.toBe(intl.key);
    // 冒号裸形 / workbuddy 裸形 / 显式 cn: 三者同口径（都是无 realm 或显式国内）。
    expect(group('wb:kimi-k3.1-pro', 'kimi-k3.1-pro').key).toBe(bare.key);
    expect(group('workbuddy/kimi-k3.1-pro', 'kimi-k3.1-pro').key).toBe(bare.key);
    expect(group('wb/cn:kimi-k3.1-pro', 'kimi-k3.1-pro').key).toBe(bare.key);
  });

  it('label 全局唯一：同 label 必同 key（含空前缀渠道与 fallback）', () => {
    const samples: Array<[string, string]> = [
      ['qoder/Cantus 400K', 'cantus 400k'],
      ['cantus 400k', 'cantus 400k'],
      ['kimi/k3.1-pro', 'k3.1-pro'],
      ['k3.1-pro', 'k3.1-pro'],
      ['qoder/Kimi-K3.1-Pro 1M', 'kimi-k3.1-pro 1m'],
      ['wb/g:deepseek-flash', 'deepseek-flash'],
      ['deepseek-flash', 'deepseek-flash'],
      ['deepseek-official/deepseek-flash', 'deepseek-flash'],
      ['deepseek-official/claude-opus-5', 'claude-opus-5'],
      ['claude-opus-5', 'claude-opus-5'],
      ['google-antigravity/gemini-4-argon-high', 'gemini-4-argon-high'],
      ['gemini-3.6-flash-medium', 'gemini-3.6-flash-medium'],
      ['opencode/fledge-alpha-free', 'fledge-alpha-free'],
      ['fledge-alpha-free', 'fledge-alpha-free'],
    ];
    const byLabel = new Map<string, string>();
    for (const [display, billing] of samples) {
      const g = group(display, billing);
      const prev = byLabel.get(g.label);
      if (prev !== undefined) expect(prev).toBe(g.key);
      byLabel.set(g.label, g.key);
    }
    // 跨渠道同家族不得同名（I6 的展示面）。
    expect(group('qoder/Kimi-K3.1-Pro 1M', 'kimi-k3.1-pro 1m').label).not.toBe(
      group('kimi/k3.1-pro', 'k3.1-pro').label,
    );
  });

  it('Gemini 思考档：antigravity 走自定义标签，裸名走通用剥离', () => {
    const a = group('google-antigravity/gemini-4-argon-high', 'gemini-4-argon-high');
    const b = group('google-antigravity/gemini-4-argon-medium', 'gemini-4-argon-medium');
    expect(a.key).toBe(b.key);
    expect(a.label).toBe('google-antigravity/gemini 4 argon');

    const c = group('gemini-3.6-flash-high', 'gemini-3.6-flash-high');
    const d = group('gemini-3.6-flash-medium', 'gemini-3.6-flash-medium');
    expect(c.key).toBe(d.key);
    expect(c.label).toBe('gemini-3.6-flash');

    const neon = group('gemini-4-neon', 'gemini-4-neon');
    const neonXHigh = group('gemini-4-neon-xhigh', 'gemini-4-neon-xhigh');
    const neonHigh = group('gemini-4-neon-high', 'gemini-4-neon-high');
    expect(neon.key).toBe(neonXHigh.key);
    expect(neonXHigh.key).toBe(neonHigh.key);
    expect(neonXHigh.label).toBe('gemini-4-neon');
    expect(group('gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-xhigh').key).toBe(
      group('gemini-4-hydrogen-high', 'gemini-4-hydrogen-high').key,
    );
  });

  it('1.5.12 Orchestrator 与 Neon / Argon 保持独立分桶、绝不混价合并（契约 586）', () => {
    const neon = group('gemini-4-neon', 'gemini-4-neon');
    const orchNeon = group('gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-neon');
    const orchArgon = group('gemini-pro-orchestrator-g1-pro', 'gemini-pro-orchestrator-g1-pro');
    const orchLegacy = group('gemini-pro-orchestrator', 'gemini-pro-orchestrator');
    const argon = group('gemini-4-argon', 'gemini-4-argon');
    expect(new Set([neon.key, orchNeon.key, orchArgon.key, orchLegacy.key, argon.key]).size).toBe(5);
    expect(orchNeon.label).toBe('gemini-pro-orchestrator-neon');
    expect(orchArgon.label).toBe('gemini-pro-orchestrator-g1-pro');

    const tbl = pricingTable();
    const b = new UsageGroupBuckets(true);
    for (const [display, model] of [
      ['gemini-4-neon-xhigh', 'gemini-4-neon-xhigh'],
      ['gemini-4-neon-high', 'gemini-4-neon-high'],
      ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-neon'],
      ['gemini-pro-orchestrator-g1-pro', 'gemini-pro-orchestrator-g1-pro'],
    ] as const) {
      b.add({
        model,
        display,
        input: 1000,
        output: 100,
        cached: 0,
        calls: 1,
        costUsd: 0.01,
        pricing: findPricingWithGatewayFallback(model, tbl),
      });
    }
    const rows = b.rows();
    expect(rows.map((r) => r.model)).toEqual([
      'gemini-4-neon',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator-g1-pro',
    ]);
    expect(rows.every((r) => r.unpriced === false && r.pricing !== undefined)).toBe(true);
  });

  it('display 规则大小写不敏感', () => {
    expect(group('WB/G:DeepSeek-Flash', 'deepseek-flash').key).toBe(
      group('wb/g:deepseek-flash', 'deepseek-flash').key,
    );
  });

  it('k3-256k 不与 k3 合并（连字符不是窗口档）', () => {
    expect(group('k3-256k', 'k3-256k').key).not.toBe(group('k3', 'k3').key);
  });
});

describe('UsageGroupBuckets — 关闭 golden / 开启三态', () => {
  it('关闭：按 display 大小写折叠，不写 unpriced/costPartial（历史逐字段一致）', () => {
    const b = new UsageGroupBuckets(false);
    b.add({ model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 10, output: 1, cached: 0, calls: 1, costUsd: 0.1, pricing: priced('cantus 400k') });
    b.add({ model: 'cantus 400k', display: 'cantus 400k', input: 20, output: 2, cached: 0, calls: 1, costUsd: 0.2, pricing: priced('cantus 400k') });
    const rows = b.rows();
    expect(rows.map((r) => r.model).sort()).toEqual(['cantus 400k', 'qoder/Cantus 400K']);
    expect(rows.every((r) => r.unpriced === undefined && r.costPartial === undefined)).toBe(true);
    expect(rows.every((r) => r.pricing !== undefined)).toBe(true);
  });

  it('开启：同组求和、单费率、无下限标记', () => {
    const b = new UsageGroupBuckets(true);
    b.add({ model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 10, output: 1, cached: 0, calls: 1, costUsd: 0.1, pricing: priced('cantus 400k') });
    b.add({ model: 'cantus 1m', display: 'cantus 1m', input: 20, output: 2, cached: 0, calls: 2, costUsd: 0.2, pricing: priced('cantus 1m') });
    const [row] = b.rows();
    expect(row).toMatchObject({ model: 'qoder/cantus', requests: 3, inputTokens: 30, outputTokens: 3, unpriced: false, costPartial: false });
    expect(row!.costUsd).toBeCloseTo(0.3, 12);
    expect(row!.pricing?.model).toBe('cantus 400k');
  });

  it('开启：有价 + 有 token 无价 → costPartial；整组无价 → unpriced', () => {
    const b = new UsageGroupBuckets(true);
    b.add({ model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 10, output: 1, cached: 0, calls: 1, costUsd: 0.1, pricing: priced('cantus 400k') });
    b.add({ model: 'cantus 1m', display: 'cantus 1m', input: 20, output: 2, cached: 0, calls: 1, costUsd: 0 });
    const [mixed] = b.rows();
    expect(mixed).toMatchObject({ unpriced: false, costPartial: true });

    const u = new UsageGroupBuckets(true);
    u.add({ model: 'unknown', display: 'unknown', input: 5, output: 0, cached: 0, calls: 1, costUsd: 0 });
    expect(u.rows()[0]).toMatchObject({ unpriced: true, costPartial: false });
  });

  it('开启：零 token 残差段（只有 calls）不得伪造下限', () => {
    const b = new UsageGroupBuckets(true);
    b.add({ model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 100, output: 10, cached: 0, calls: 2, costUsd: 0.1, pricing: priced('cantus 400k') });
    // 残差段：同 display、0 token、只有 calls（workflow 成员估算形态）
    b.add({ model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 0, output: 0, cached: 0, calls: 3, costUsd: 0 });
    const [row] = b.rows();
    expect(row).toMatchObject({ requests: 5, inputTokens: 100, unpriced: false, costPartial: false });
  });

  it('开启：组内多指纹 → 不挂单一条目（渲染层显示多种费率）', () => {
    const b = new UsageGroupBuckets(true);
    b.add({ model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 10, output: 1, cached: 0, calls: 1, costUsd: 0.1, pricing: priced('cantus 400k', 1) });
    b.add({ model: 'cantus 1m', display: 'cantus 1m', input: 10, output: 1, cached: 0, calls: 1, costUsd: 0.2, pricing: priced('cantus 1m', 9) });
    const [row] = b.rows();
    expect(row!.pricing).toBeUndefined();
    expect(row).toMatchObject({ unpriced: false, costPartial: false });
  });
});
