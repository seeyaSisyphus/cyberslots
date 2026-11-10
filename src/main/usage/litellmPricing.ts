/**
 * litellmPricing — 美国四家（OpenAI / Anthropic / Google Gemini / xAI）费率的在线源。
 *
 * 为什么美国四家不抓官方页：四家定价页在中国大陆**全部不可直连**（实测
 * `docs.claude.com/…/pricing.md` 302 到 `platform.claude.com` 后超时、
 * `platform.openai.com` 403、`ai.google.dev` 与 `docs.x.ai` 25s 超时），而
 * LiteLLM 的 `model_prices_and_context_window.json` 走 jsDelivr（Cloudflare）
 * **可直连下载**（实测 3.5MB / 7.7s / 453KB/s，sha256 与经代理下载的副本一致）。
 *
 * 为什么它可以当美国费率源：美国厂商本来就以 USD 计价，不存在「USD 归一后
 * 乘汇率还原不出原价」的失真（那只是国内人民币模型的痛点，国内仍走官网原价）。
 * 每条还自带 `litellm_provider` 与 `source`（官方页 URL），归属可审计。
 *
 * 采信规则（对齐「只认厂商官方价」）：
 * - 只收 `litellm_provider` ∈ {openai, anthropic, gemini, xai}；聚合/转售
 *   （openrouter / bedrock / azure / vertex_ai / …）一律不收；
 * - key 的**前缀**也必须属于该厂商（openai 允许裸名或 `openai/`，gemini 只收
 *   `gemini/`，xai 只收 `xai/`）—— 防 `azure_ai/xai.grok-4`、`vertex_ai/…` 这类
 *   镜像混入；
 * - 促销价**不做特殊处理**（用户裁决 2026-11-10）：LiteLLM 记的是「当前生效价」，
 *   官方促销起止由上游更新跟进，我们只跟它、不自己判断到期日。因此内置表也
 *   **不写**任何促销价（写进去会把促销价冻结成永久价）。
 */

import type { PricingContextTier, PricingEntry } from '@shared/types';

/** 多镜像按序回退：jsDelivr 是 Cloudflare，国内可达性随 ISP/时段波动；
 *  `raw.githubusercontent.com` 是最后的原生出口（实测可直连但很慢）。 */
export const LITELLM_MIRRORS: readonly string[] = [
  'https://cdn.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json',
  'https://fastly.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json',
  'https://testingcf.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json',
  'https://gcore.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json',
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
];

/** LiteLLM 单条费率里我们关心的字段（其余字段一律不读）。 */
export interface LitellmModel {
  litellm_provider?: unknown;
  mode?: unknown;
  input_cost_per_token?: unknown;
  output_cost_per_token?: unknown;
  cache_read_input_token_cost?: unknown;
  /** 长上下文档：`input_cost_per_token_above_272k_tokens` 这类键由运行时读取。 */
  [key: string]: unknown;
}

/** 只收这四家的自有条目。 */
const US_PROVIDERS = new Set(['openai', 'anthropic', 'gemini', 'xai']);

/** 每个厂商允许的 key 前缀（`''` = 裸名）。 */
const PROVIDER_PREFIXES: Record<string, readonly string[]> = {
  openai: ['', 'openai'],
  anthropic: ['', 'anthropic'],
  gemini: ['gemini', 'google'],
  xai: ['xai'],
};

/** 只收对话类 token 价：embedding / image / audio 等 mode 直接跳过。 */
const LLM_MODES = new Set(['chat', 'responses', 'completion']);

/** per-token → per-1M 费率（LiteLLM 存的是每 token 美元）；非法/负数 → undefined。 */
export function perMillion(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined;
  return Number((v * 1_000_000).toFixed(6));
}

/** 目录键归一：与 models.dev 侧同口径（去前缀已在调用处，剥 ':' 段、'@'→'-'、
 *  小写、剥尾部 `[1m]`），并剔除非对话模型。 */
function normalizeKey(raw: string): string {
  let key = raw.split(':')[0]!.replace(/@/g, '-').toLowerCase().trim();
  if (key.endsWith('[1m]')) key = key.slice(0, -4);
  if (!key) return '';
  if (key.includes('embed') || key.includes('whisper') || key.includes('tts') || key.includes('realtime')) return '';
  return key;
}

/** 长上下文分档：`*_above_<N>k_tokens` → contextTiers
 *  （≤Nk 用基准价，>Nk 用该档价；多阈值按升序串成阶梯）。 */
function contextTiersOf(m: LitellmModel, base: PricingEntry): PricingContextTier[] | undefined {
  const thresholds: string[] = [];
  for (const k of Object.keys(m)) {
    const hit = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(k);
    if (hit) thresholds.push(hit[1]!);
  }
  if (!thresholds.length) return undefined;
  thresholds.sort((a, b) => Number(a) - Number(b));
  const above = (t: string): PricingContextTier => ({
    input: perMillion(m[`input_cost_per_token_above_${t}k_tokens`]) ?? base.input,
    output: perMillion(m[`output_cost_per_token_above_${t}k_tokens`]) ?? base.output,
    cacheRead: perMillion(m[`cache_read_input_token_cost_above_${t}k_tokens`]) ?? base.cacheRead,
  });
  const tiers: PricingContextTier[] = [];
  let current: PricingContextTier = { input: base.input, output: base.output, cacheRead: base.cacheRead };
  for (const t of thresholds) {
    tiers.push({ max: Number(t) * 1000, ...current });
    current = above(t);
  }
  tiers.push({ max: undefined, ...current });
  return tiers;
}

/** LiteLLM 原始目录 → 采信条目（纯函数，导出供单测）。 */
export function litellmPricingEntries(data: Record<string, LitellmModel | undefined>): PricingEntry[] {
  const out = new Map<string, PricingEntry>();
  for (const [rawKey, m] of Object.entries(data)) {
    if (!m || typeof m !== 'object') continue;
    const provider = typeof m.litellm_provider === 'string' ? m.litellm_provider.toLowerCase() : '';
    if (!US_PROVIDERS.has(provider)) continue;
    const mode = typeof m.mode === 'string' ? m.mode.toLowerCase() : 'chat';
    if (!LLM_MODES.has(mode)) continue;
    const slash = rawKey.lastIndexOf('/');
    const prefix = (slash >= 0 ? rawKey.slice(0, slash) : '').toLowerCase();
    if (!(PROVIDER_PREFIXES[provider] ?? []).includes(prefix)) continue;
    const input = perMillion(m.input_cost_per_token);
    const output = perMillion(m.output_cost_per_token);
    if (input == null && output == null) continue;
    const key = normalizeKey(slash >= 0 ? rawKey.slice(slash + 1) : rawKey);
    if (!key || out.has(key)) continue;
    const base: PricingEntry = {
      model: key,
      currency: 'usd',
      input: input ?? 0,
      output: output ?? 0,
      cacheRead: perMillion(m.cache_read_input_token_cost) ?? 0,
    };
    const tiers = contextTiersOf(m, base);
    out.set(key, tiers ? { ...base, contextTiers: tiers } : base);
  }
  return [...out.values()];
}
