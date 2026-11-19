/**
 * stripModelVariantSuffix 单测 —— 展示名剥变体后缀的边界（用户裁决 2026-09-27：
 * 「Claude code 里模型 id 是带 1M 的，显示到用户界面的不带 1M」）。
 *
 * 本函数是**展示口径**的真源：只剥 `[...]` 变体标记，**不剥供应商分段**
 * （`wb:global:` 保留，另一条裁决「不需要剥离供应商名字」）。
 */

import { describe, expect, it } from 'vitest';

import { stripGatewayPrefixOnce, stripGatewaySegments, stripModelTierSuffix, stripModelVariantSuffix } from './modelName';

describe('stripModelVariantSuffix', () => {
  it('剥单标记：实测形态全命中', () => {
    expect(stripModelVariantSuffix('deepseek-flash[1M]')).toBe('deepseek-flash');
    expect(stripModelVariantSuffix('deepseek-flash[1m]')).toBe('deepseek-flash');
    expect(stripModelVariantSuffix('union-alpha[262k]')).toBe('union-alpha');
    expect(stripModelVariantSuffix('minimax-m3[1M]')).toBe('minimax-m3');
  });

  it('供应商分段保留（另一条裁决：不剥供应商名字）', () => {
    expect(stripModelVariantSuffix('wb:global:deepseek-v4.1-flash[1M]')).toBe('wb:global:deepseek-v4.1-flash');
    expect(stripModelVariantSuffix('workbuddy/global:deepseek-v4.1-flash')).toBe('workbuddy/global:deepseek-v4.1-flash');
  });

  it('多标记连缀：首个 `[` 即切（实测 union-alpha[262k][1m]）', () => {
    expect(stripModelVariantSuffix('union-alpha[262k][1m]')).toBe('union-alpha');
  });

  it('无标记原样返回；`[` 位于首位不算后缀（防切空串）', () => {
    expect(stripModelVariantSuffix('k3-256k')).toBe('k3-256k');
    expect(stripModelVariantSuffix('[weird]name')).toBe('[weird]name');
    expect(stripModelVariantSuffix('')).toBe('');
  });

  it('幂等：剥过再剥不变（读时剥覆盖旧台账/旧缓存的关键性质）', () => {
    const once = stripModelVariantSuffix('wb:global:deepseek-v4.1-flash[1M]');
    expect(stripModelVariantSuffix(once)).toBe(once);
  });
});

describe('stripGatewaySegments（身份比对口径：剥供应商分段）', () => {
  it('混排斜杠+冒号形态（2026-09-28 实测 claude result.modelUsage 键）：先剥斜杠再剥冒号', () => {
    expect(stripGatewaySegments('wb/g:deepseek-flash')).toBe('deepseek-flash');
    expect(stripGatewaySegments('wb/g:deepseek-flash[1M]')).toBe('deepseek-flash[1M]');
  });

  it('纯冒号分段（与 normalizeModelName 同判据）', () => {
    expect(stripGatewaySegments('wb:global:deepseek-v4.1-flash')).toBe('deepseek-v4.1-flash');
    expect(stripGatewaySegments('deepseek:deepseek-flash')).toBe('deepseek-flash');
  });

  it('变体后缀不在此剥（职责分离：那是 stripModelVariantSuffix 的事）', () => {
    expect(stripGatewaySegments('k3-256k[1M]')).toBe('k3-256k[1M]');
  });

  it('首段含数字的原样保留（`:free` 是变体后缀不是供应商）', () => {
    expect(stripGatewaySegments('qwen3.8-27b:free')).toBe('qwen3.8-27b:free');
  });

  it('无数字模型名的 free/max/窗口变体也保留，不得把后缀当模型', () => {
    expect(stripGatewaySegments('deepseek-flash:free')).toBe('deepseek-flash:free');
    expect(stripGatewaySegments('deepseek-v4.1-flash:max')).toBe('deepseek-v4.1-flash:max');
    expect(stripGatewaySegments('cantus:1m')).toBe('cantus:1m');
  });

  it('无连字符模型 + 网关变体仍剥网关；双冒号变体不继续剥', () => {
    expect(stripGatewaySegments('wb/g:cantus:1m')).toBe('cantus:1m');
    expect(stripGatewaySegments('wb:global:cantus:max')).toBe('cantus:max');
    expect(stripGatewayPrefixOnce('claude-sonnet-4.5:1m:free')).toBe('claude-sonnet-4.5:1m:free');
  });

  it('冒号思考/窗口档不参与分组身份', () => {
    expect(stripModelTierSuffix('deepseek-v4.1-flash:max')).toBe('deepseek-v4.1-flash');
    expect(stripModelTierSuffix('deepseek-v4.1-flash:xhigh')).toBe('deepseek-v4.1-flash');
    expect(stripModelTierSuffix('gemini-4-neon-xhigh')).toBe('gemini-4-neon');
    expect(stripModelTierSuffix('gemini-4-hydrogen-xhigh')).toBe('gemini-4-hydrogen');
    expect(stripModelTierSuffix('sonus:max')).toBe('sonus');
    expect(stripModelTierSuffix('cantus:1m')).toBe('cantus');
  });

  it('斜杠前缀剥一层；裸名原样；幂等', () => {
    expect(stripGatewaySegments('stealth/union-alpha')).toBe('union-alpha');
    expect(stripGatewaySegments('deepseek-flash')).toBe('deepseek-flash');
    expect(stripGatewaySegments(stripGatewaySegments('wb/g:deepseek-flash'))).toBe('deepseek-flash');
  });
});
