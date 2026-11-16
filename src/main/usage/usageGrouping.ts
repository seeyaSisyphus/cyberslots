/**
 * usageGrouping — 用量统计「按渠道自动合并模型」的唯一真源。
 *
 * 背景（用户需求，2026-10-24）：同一物理模型会因引擎上报形态不同裂成多行 ——
 * `qoder/Cantus 400K`（选择器 slug）与 `cantus 400k`（引擎自报/台账回退）是同一
 * 模型；`wb/g:deepseek-flash`（WorkBuddy 国际）与裸 `deepseek-flash`（DS 官方）
 * 是不同渠道。故合并身份 = **渠道 + 家族**：
 *
 *   · 渠道（channel）：谁在计费（qoder / trae / kimi 官方 / WorkBuddy / DS 官方）；
 *   · 家族（family）：哪个模型（cantus / k3.1-pro / deepseek-flash / gemini-4-argon…）；
 *   · 窗口与思考档位（400K / 1M / high / medium）**不是身份**，不参与分组、不进显示名。
 *
 * 默认关闭（`settings.usageGrouping.enabled`）。关闭时本模块只做与历史逐字一致的
 * 大小写折叠分桶；开启时才解析渠道/家族。所有规则是**内置常量**（v1 无编辑器）：
 * 渠道规则按序首条命中，家族规则同理，未命中走通用 fallback。
 *
 * 只读侧：本模块只消费 `rowSegments` 已分离好的 `model`（计费键）与 `display`
 * （忠实展示名），不改台账、不改去重键、不改缓存版本。
 */

import type { PricingEntry } from '@shared/types';
import { isModelVariantSuffix, stripGatewayChain, stripGatewaySegments, stripModelTierSuffix } from '@shared/modelName';

import { pricingFingerprint, requestPricingRefreshFor } from './pricing';

/** 渠道规则：`field` 决定拿哪个名字匹配（display = 原样展示名，billingKey = 归一裸名）。 */
interface ChannelRule {
  field: 'display' | 'billingKey';
  re: RegExp;
  channel: string;
}

/** 家族规则：命中后 family 即该值（显示名走 FAMILY_LABEL）。 */
interface FamilyRule {
  field: 'display' | 'billingKey';
  re: RegExp;
  family: string;
}

/**
 * 渠道规则（有序，首条命中）。**顺序是语义**：
 * - `wb/…` / `workbuddy/…` 必须排在 `deepseek-official/` 之前 ——
 *   `deepseek-official/wb/g:deepseek-flash` 实际是 WorkBuddy 国际（用户裁决）；
 * - **裸 `wb/…`（无 `g:` / `global:` / `cn:` 分段）归国内站**：my-gateway 的模型名协议是
 *   「无 realm 前缀 → 默认 cn」（`gateway/resolve_model`），实测日志里裸名请求
 *   全部由 `realm=cn` 账号承接；旧实现把裸名兜底成国际，导致 opencode 的
 *   `wb/kimi-k3.1-pro`（裸名 = 国内站）被显示成 `wb/g:` 冒充国际（2026-11-11 用户报障）；
 * - `qoder/` / `trae/` 等显式前缀排在 `cantus` 家族规则之前 —— `trae/cantus`
 *   归 trae，只有裸 `cantus`（无前缀）才落到 qoder；
 * - 裸 `deepseek-*` 与 `deepseek(-official)/deepseek-*` 同归 DS 官方；
 *   其它供应商前缀必须走各自渠道，不能经归一裸名反推成官方。
 */
const CHANNEL_RULES: readonly ChannelRule[] = [
  { field: 'display', re: /(?:^|\/)(?:workbuddy|wb)\/(?:g|global):/i, channel: 'workbuddy-intl' },
  { field: 'display', re: /(?:^|\/)(?:workbuddy|wb):(?:g|global):/i, channel: 'workbuddy-intl' },
  { field: 'display', re: /(?:^|\/)(?:workbuddy|wb)\/cn:/i, channel: 'workbuddy-cn' },
  { field: 'display', re: /(?:^|\/)(?:workbuddy|wb):cn:/i, channel: 'workbuddy-cn' },
  { field: 'display', re: /^(?:workbuddy|wb):/i, channel: 'workbuddy-cn' },
  { field: 'display', re: /(?:^|\/)(?:workbuddy|wb)\//i, channel: 'workbuddy-cn' },
  { field: 'display', re: /^qoder\//i, channel: 'qoder' },
  { field: 'display', re: /^trae\//i, channel: 'trae' },
  { field: 'display', re: /^google-antigravity[/:]/i, channel: 'antigravity' },
  { field: 'display', re: /^kimi[/:]/i, channel: 'kimi-official' },
  { field: 'display', re: /^k3\.1[- ]?pro/i, channel: 'kimi-official' },
  { field: 'display', re: /^cantus\b/i, channel: 'qoder' },
  // 同时限定供应商与 deepseek 家族：`deepseek-official/claude-*` 仍走 fallback，
  // 不会拿到官方的空前缀并与裸 claude 名撞 label。
  { field: 'display', re: /^(?:(?:deepseek-official|deepseek)[/:])?deepseek-(?!official[/:])/i, channel: 'deepseek-official' },
];

/** 家族规则（有序，首条命中）。 */
const FAMILY_RULES: readonly FamilyRule[] = [
  { field: 'billingKey', re: /^cantus\b/i, family: 'cantus' },
  { field: 'billingKey', re: /(?:^|[- ])k3\.1[- ]?pro[- ]?highspeed\b/i, family: 'k3.1-pro-highspeed' },
  { field: 'billingKey', re: /(?:^|[- ])k3\.1[- ]?pro\b/i, family: 'k3.1-pro' },
  { field: 'billingKey', re: /^gemini-4-argon/i, family: 'gemini-4-argon' },
  { field: 'billingKey', re: /^deepseek-flash$/i, family: 'deepseek-flash' },
];

/** 渠道显示前缀（用户裁决：合并后显示 `qoder/cantus`、`kimi/k3.1 pro`；
 *  DS 官方本来就没有 provider 前缀 → 空串）。
 *
 *  wb 两个域都带 realm 段：显式 `g:`/`global:` → `wb/g:`；`cn:` **以及裸名**
 *  （无 realm 段，网关默认 cn）→ `wb/cn:`。 */
const CHANNEL_PREFIX: Readonly<Record<string, string>> = {
  'workbuddy-intl': 'wb/g:',
  'workbuddy-cn': 'wb/cn:',
  qoder: 'qoder/',
  trae: 'trae/',
  'kimi-official': 'kimi/',
  'deepseek-official': '',
  antigravity: 'google-antigravity/',
};

/** 家族显示名（用户裁决：`k3.1 pro` 带空格；其余小写）。 */
const FAMILY_LABEL: Readonly<Record<string, string>> = {
  cantus: 'cantus',
  'k3.1-pro-highspeed': 'k3.1 pro highspeed',
  'k3.1-pro': 'k3.1 pro',
  'deepseek-flash': 'deepseek-flash',
  'gemini-4-argon': 'gemini 4 argon',
};

/** 通用 fallback：display 的供应商首段即渠道（`opencode/foo` / `openrouter:foo`）。
 *  冒号首段含数字时不当供应商（`qwen3.8-27b:free` 是模型 + 变体）。 */
function fallbackChannel(display: string): { channel: string; prefix: string } {
  const source = stripModelTierSuffix(display);
  const slash = source.indexOf('/');
  if (slash > 0) {
    const seg = source.slice(0, slash).trim().toLowerCase();
    if (seg) return { channel: seg, prefix: `${seg}/` };
  }
  const colon = source.indexOf(':');
  if (colon > 0 && !isModelVariantSuffix(source.slice(source.lastIndexOf(':') + 1))) {
    const seg = source.slice(0, colon).trim().toLowerCase();
    if (seg && !/\d/.test(seg)) return { channel: seg, prefix: `${seg}/` };
  }
  return { channel: '', prefix: '' };
}

/** 家族显示名 fallback：循环剥网关分段（`deepseek-official/wb/deepseek-flash`
 *  → `deepseek-flash`），再剥窗口/思考档（`Ultimate 200K` → `Ultimate`）。
 *  保留大小写与模型名内部连字符（`k3-256k` 原样）。 */
function fallbackFamilyLabel(display: string): string {
  let cur = display.trim();
  for (let i = 0; i < 4; i += 1) {
    const next = stripGatewaySegments(cur).trim();
    if (!next || next === cur) break;
    cur = next;
  }
  return stripModelTierSuffix(cur);
}

/**
 * 解析一段用量行的分组身份与显示名（纯函数，幂等）。
 *
 * @param display   引擎上报原样名（已剥 `[...]` 变体后缀）
 * @param billingKey `normalizeModelName` 归一裸名（费率键）
 */
export function resolveUsageGroup(display: string, billingKey: string): { key: string; label: string } {
  const shown = display || billingKey || '';
  // 计费键可能是嵌套网关链（`deepseek-official/wb/deepseek-flash`）：剥到稳定裸名，
  // 否则 family fallback 会得到 `wb/deepseek-flash`（与 `deepseek-flash` 裂成两桶，
  // 且该桶查不到费率）。展示名仍用 shown（保留供应商分段）。
  const billing = stripGatewayChain(billingKey || shown);

  let channel = '';
  for (const rule of CHANNEL_RULES) {
    const value = rule.field === 'display' ? shown : billing;
    if (rule.re.test(value)) {
      channel = rule.channel;
      break;
    }
  }
  let prefix: string;
  if (channel) {
    prefix = CHANNEL_PREFIX[channel] ?? `${channel}/`;
  } else {
    const fb = fallbackChannel(shown);
    channel = fb.channel;
    prefix = fb.prefix;
  }

  let family = '';
  for (const rule of FAMILY_RULES) {
    const value = rule.field === 'display' ? shown : billing;
    if (rule.re.test(value)) {
      family = rule.family;
      break;
    }
  }
  if (!family) {
    family = stripModelTierSuffix(billing).toLowerCase() || shown.toLowerCase();
  }

  const familyLabel = FAMILY_LABEL[family] ?? fallbackFamilyLabel(shown);
  const label = `${prefix}${familyLabel}`.trim();
  return {
    key: `${channel.toLowerCase()}\u0000${family.toLowerCase()}`,
    label: label || shown,
  };
}

/** 段级输入：与 `SessionManager.priceRowSegments` 的输出逐字段对齐。 */
export interface GroupingSegment {
  /** 计费键（归一裸名）—— 只用于规则匹配与费率查表。 */
  model: string;
  /** 忠实展示名（引擎上报原样，已剥 `[...]`）—— 用于显示名与渠道规则。 */
  display: string;
  input: number;
  output: number;
  cached: number;
  calls?: number;
  costUsd: number;
  pricing?: PricingEntry;
}

/** 桶输出：`priced` 是内部态（不序列化），其余字段与 `ModelUsageRow` 同名。 */
export interface GroupedModelRow {
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  pricing?: PricingEntry;
  /** 组内任一段命中费率（关闭态供 `SessionModelCost.unpriced` 派生）。 */
  priced: boolean;
  /** 仅开启时写：整组无任何命中费率的段 → 渲染「—」。 */
  unpriced?: boolean;
  /** 仅开启时写：组内「有价 + 有 token 的无价」混存 → 渲染「≥」。 */
  costPartial?: boolean;
}

interface Bucket {
  label: string;
  requests: number;
  input: number;
  output: number;
  cached: number;
  costUsd: number;
  hasPriced: boolean;
  hasUnpriced: boolean;
  pricing?: PricingEntry;
  /** 首个命中费率的指纹；多指纹 = 组内混价（不谎报单一费率）。 */
  fp?: string;
  fpMixed: boolean;
}

/**
 * 按模型分桶的累加器（usageStats / ownUsageCost 共用；关闭态与历史逐字一致）。
 *
 * 判据纪律：
 * - `hasUnpriced` **只在段有实际 token 时**置位 —— 与 `usageStats`/`ownUsageCost`
 *   既有守卫 `input+output+cached > 0 && !pricing` 同口径。零 token 的残差段
 *   （只有 calls 的 workflow 成员估算）不得把整组标成「金额下限」。
 * - 关闭态不写 `unpriced`/`costPartial`（golden：输出与历史逐字段一致）。
 */
export class UsageGroupBuckets {
  private readonly enabled: boolean;
  private readonly buckets = new Map<string, Bucket>();

  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  add(seg: GroupingSegment): void {
    const shown = seg.display || seg.model || '';
    const group = this.enabled
      ? resolveUsageGroup(shown, seg.model)
      : { key: shown.toLowerCase(), label: shown };
    let b = this.buckets.get(group.key);
    if (!b) {
      b = {
        label: group.label,
        requests: 0,
        input: 0,
        output: 0,
        cached: 0,
        costUsd: 0,
        hasPriced: false,
        hasUnpriced: false,
        fpMixed: false,
      };
      this.buckets.set(group.key, b);
    }
    b.requests += seg.calls ?? 0;
    b.input += seg.input;
    b.output += seg.output;
    b.cached += seg.cached;
    b.costUsd += seg.costUsd;
    if (seg.pricing) {
      b.hasPriced = true;
      if (!b.pricing) b.pricing = seg.pricing;
      const fp = pricingFingerprint(seg.pricing);
      if (b.fp === undefined) b.fp = fp;
      else if (b.fp !== fp) b.fpMixed = true;
    } else if (seg.input + seg.output + seg.cached > 0) {
      b.hasUnpriced = true;
      // 有 token 却查不到价 = 费率表落后于上游（新模型发布 / 模型改名）：登记一次
      // 补价刷新（每模型一次、全局 6h 冷却、单飞）。这是**唯一**的「未定价」汇聚点
      // ——usageStats / ownUsageCost 都从这里过，故不必在每个查价出口各写一遍。
      // 登记失败（未登记缓存路径 / 冷却中）静默：展示口径仍是 `—`，不谎报。
      requestPricingRefreshFor(seg.model || shown);
    }
  }

  rows(): GroupedModelRow[] {
    const out: GroupedModelRow[] = [];
    for (const b of this.buckets.values()) {
      const row: GroupedModelRow = {
        model: b.label,
        requests: b.requests,
        inputTokens: b.input,
        outputTokens: b.output,
        cachedTokens: b.cached,
        costUsd: b.costUsd,
        priced: b.hasPriced,
      };
      if (this.enabled) {
        row.unpriced = !b.hasPriced;
        row.costPartial = b.hasPriced && b.hasUnpriced;
        // 多指纹 = 组内混价：不挂单一条目（渲染层据此显示「多种费率」）。
        if (b.hasPriced && !b.fpMixed) row.pricing = b.pricing;
      } else if (b.pricing) {
        row.pricing = b.pricing;
      }
      out.push(row);
    }
    return out;
  }
}
