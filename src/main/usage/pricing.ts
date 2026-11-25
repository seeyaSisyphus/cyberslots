/**
 * pricing — 模型费率表与费用估算（官方 pay-as-you-go 口径）。
 *
 * 数值币种规则（与 cc-switch 的 models.dev 方案的核心差异）：
 * - 费率按模型官方计价原币存储：国际模型 USD，国内官网人民币模型 CNY；
 * - 内置静态表：按各官方定价页核对的快照（cyberslots 常用模型 + 家族兜底），
 *   国内模型直接录人民币原价，含 DeepSeek 2026-08-16 起的高峰/错峰分段计价；
 * - 在线刷新（启动后台，15s 超时、7 天节流）：**两个源并行、各管一批模型**：
 *   ① **美国四家**（openai / anthropic / gemini / xai）走 LiteLLM 目录
 *      （`litellmPricing.ts`，多镜像直连）：美国厂商本就 USD 计价，无归一损失，
 *      且官方页在大陆全部不可直连；促销价不特殊处理，跟着上游更新走；
 *   ② **国内厂商**走 models.dev（USD 归一价按快照汇率回标 CNY），**但只采信厂商
 *      自己的条目**（`OFFICIAL_PRICING_PROVIDERS` 白名单：聚合/转售渠道与订阅套餐
 *      一律不用，百炼只取 qwen、火山只取豆包 —— 费率估算只走厂商官方价）；
 *   在线 USD 条目不覆盖同名内置 CNY 原价条目（精确原价仍以官网/用户覆盖为准）；
 * - **刷新时机三层**：①启动后台一次（7 天节流）；②设置页「刷新费率」手动触发
 *   （跳过净流，`refreshModelPricing(file, { force: true })`）；③用量统计发现
 *   「有 token 但查不到价」时补拉一次（每模型一次 + 6h 冷却）—— 上游当天发的新模型
 *   不必等 7 天。刷新失败不谎报：状态里带脱敏摘要（`pricingRefreshStatus`）。
 * - 费用估算统一折算为 USD 汇总（CNY 条目按 settings.cnyRate 折算），
 *   渲染层再按设置里的「汇总币种」显示。
 *
 * 计费口径（与 usageStats 归一后的 UsageRow 对齐）：
 * - input 含缓存命中子集 → 实际计费上行 = input - cached；
 * - cached 按 cacheRead 价（无缓存价的模型按 0，如 minimax 官方未公布）；
 * - 引擎不区分 cache write，无法计 write 溢价（只按 read 价，估算略偏低）；
 * - Token Plan / 订阅用户同样按 pay-as-you-go 名义价折算（用户决策）。
 */

import { existsSync, readFileSync } from 'node:fs';

import type { HolidayCalendar, OffpeakTimezone, PricingCurrency, PricingEntry, PricingSourceEntry, PricingTier } from '@shared/types';
import type { PricingRefreshStatus } from '@shared/pricingRefresh';
import { inOffpeakAt } from '@shared/offpeakWindow';
import { isModelVariantSuffix, stripGatewayPrefixOnce, stripModelVariantSuffix } from '@shared/modelName';
import { log } from '../log/logger';
import { writeJsonAtomic } from '../util/atomicFile';
import { LITELLM_MIRRORS, litellmPricingEntries } from './litellmPricing';

// ------------------------------------------------------------- 费率结构

export type { PricingEntry, PricingTier } from '@shared/types';

/** DeepSeek 错峰窗口：官方 2026-08-16 起高峰为 UTC 01:00–04:00 与
 *  06:00–10:00（= 北京时间 09:00–12:00、14:00–18:00），错峰 = 其余时段半价。
 *  两段与设置页预填 OFFPEAK_WINDOWS_PRESET 同形；10→1 跨午夜环绕，
 *  并集等价于旧三段写法（UTC 10–24 / 0–1 / 4–6）。
 *
 *  **注意官方口径还带日历条件**：高峰仅限「周一至周五（不含中国法定节假日）」，
 *  周末与法定节假日全天为谷价 —— 故内置条目带 `workdaysOnly`，判定由
 *  @shared/offpeakWindow 的 inOffpeakAt 统一承担（含调休补班日按工作日计）。 */
const DEEPSEEK_OFFPEAK_WINDOWS = [
  { start: 10, end: 1 },
  { start: 4, end: 6 },
];

/** 注入的法定节假日日历（holidayCalendar 提供；缺省 = 只认周末的降级态）。 */
let holidayCalendarRef: HolidayCalendar = { days: {} };

/** settings/启动期注入日历；变更后清合并表缓存（合并表本身不含日历，
 *  清缓存只为让 effectivePricingTable 的指纹与展示口径同步刷新）。 */
export function setHolidayCalendar(calendar: HolidayCalendar): void {
  holidayCalendarRef = calendar;
  mergedTable = null;
}

// ------------------------------------------------------------- 内置费率表

/** 内置表人民币原价快照汇率（1 USD ≈ 7.2 CNY）。
 *  仅用于把既往 models.dev/官网美元快照换算成人民币原价；之后人工按官网
 *  精确标价维护数值。费率估算统一按 settings.cnyRate 折算回 USD。 */
const CNY_SNAPSHOT_RATE = 7.2;
const cny = (usd: number): number => Number((usd * CNY_SNAPSHOT_RATE).toFixed(2));

/** 内置费率（人工按官方定价页核对；国内模型为人民币原价，分段条目带 offpeak 多窗口）。 */
const BUILTIN_PRICING: PricingEntry[] = [
  // DeepSeek V4（官网人民币标价：高峰 = 北京时间周一至周五（不含法定节假日）
  // 09–12 / 14–18，其余为空闲；空闲价 = 高峰半价。input = 缓存未命中价，
  // cacheRead = 命中价；workdaysOnly = 周末与法定节假日全天谷价，调休补班日按工作日）
  {
    model: 'deepseek-v4-pro',
    currency: 'cny',
    input: 9.0, output: 27.0, cacheRead: 0.30,
    offpeak: { input: 4.5, output: 13.5, cacheRead: 0.15, windows: DEEPSEEK_OFFPEAK_WINDOWS, timezone: 'beijing', workdaysOnly: true },
  },
  {
    model: 'deepseek-v4-flash',
    currency: 'cny',
    input: 3.0, output: 9.0, cacheRead: 0.10,
    offpeak: { input: 1.5, output: 4.5, cacheRead: 0.05, windows: DEEPSEEK_OFFPEAK_WINDOWS, timezone: 'beijing', workdaysOnly: true },
  },
  // DeepSeek V4.1 Flash（官网 2026-09-10 12:00 生效：上行 2 / 下行 8 / 缓存命中 0.04；空闲半价）
  {
    model: 'deepseek-v4.1-flash',
    currency: 'cny',
    input: 2.0, output: 8.0, cacheRead: 0.04,
    offpeak: { input: 1.0, output: 4.0, cacheRead: 0.02, windows: DEEPSEEK_OFFPEAK_WINDOWS, timezone: 'beijing', workdaysOnly: true },
  },
  {
    model: 'deepseek-flash',
    currency: 'cny',
    input: 2.0, output: 8.0, cacheRead: 0.04,
    offpeak: { input: 1.0, output: 4.0, cacheRead: 0.02, windows: DEEPSEEK_OFFPEAK_WINDOWS, timezone: 'beijing', workdaysOnly: true },
  },
  // 裸 `deepseek-v4`（catalog 别名）按 Pro 档
  {
    model: 'deepseek-v4',
    currency: 'cny',
    input: 9.0, output: 27.0, cacheRead: 0.30,
    offpeak: { input: 4.5, output: 13.5, cacheRead: 0.15, windows: DEEPSEEK_OFFPEAK_WINDOWS, timezone: 'beijing', workdaysOnly: true },
  },
  // V3.2 时代（官网人民币标价，不分段）
  { model: 'deepseek-chat', currency: 'cny', input: cny(0.28), output: cny(0.42), cacheRead: cny(0.028) },
  { model: 'deepseek-reasoner', currency: 'cny', input: cny(0.55), output: cny(2.19), cacheRead: cny(0.14) },
  // Kimi（Moonshot，官网人民币标价：platform.kimi.com/docs/pricing/chat）
  // K3.1 Pro 官网 13 / 68 / 缓存命中 1.30（Highspeed 翻倍 26 / 136，命中同价）。
  // 两条必须都在：`kimi-k3.1-pro` 是 `kimi-k3.1-pro-highspeed` 的段前缀，
  // 少了 Highspeed 行会把它按普通版半价计（2 倍偏低）。
  { model: 'kimi-k3.1-pro', currency: 'cny', input: 13.0, output: 68.0, cacheRead: 1.30 },
  { model: 'kimi-k3.1-pro-highspeed', currency: 'cny', input: 26.0, output: 136.0, cacheRead: 1.30 },
  { model: 'kimi-k3', currency: 'cny', input: 20.0, output: 100.0, cacheRead: 2.0 },
  { model: 'k3-256k', currency: 'cny', input: 10.0, output: 50.0, cacheRead: 1.0 },
  // K2 系列（官网同页；2026-12 月底下线）。**必须逐条列出**：下面有 `kimi-k2`
  // 家族兜底行（0.6/2.5/0.15），缺条目时 `kimi-k2.7-code` 这类名字会经点线变体
  // 段前缀落进兜底档 —— 低估约 10 倍。离线/在线刷新失败时只有内置表可用，
  // 所以这里不能只靠 models.dev 兜。
  { model: 'kimi-k2.7-code-highspeed', currency: 'cny', input: 13.0, output: 54.0, cacheRead: 2.60 },
  { model: 'kimi-k2.7-code', currency: 'cny', input: 6.5, output: 27.0, cacheRead: 1.30 },
  { model: 'kimi-k2.6', currency: 'cny', input: 6.5, output: 27.0, cacheRead: 1.10 },
  { model: 'kimi-k2-thinking', currency: 'cny', input: cny(0.6), output: cny(2.5), cacheRead: cny(0.15) },
  { model: 'kimi-k2', currency: 'cny', input: cny(0.6), output: cny(2.5), cacheRead: cny(0.15) },
  // MiniMax（官网人民币标价：platform.minimaxi.com/docs/pricing/overview）
  // M3.1-Flash 1 / 4 / 缓存命中 0.10 —— 缺这行时 `minimax-m3.1-flash` 的点线
  // 变体会段前缀落进 `minimax-m3` 档（2.1 / 8.4 / 0.42，缓存价 4.2 倍偏高）。
  { model: 'minimax-m3.1-flash', currency: 'cny', input: 1.0, output: 4.0, cacheRead: 0.10 },
  {
    model: 'minimax-m3',
    currency: 'cny',
    input: 2.1, output: 8.4, cacheRead: 0.42,
    contextTiers: [
      { max: 512_000, input: 2.1, output: 8.4, cacheRead: 0.42 },
      { max: 1_000_000, input: 4.2, output: 16.8, cacheRead: 0.84 },
    ],
  },
  { model: 'minimax-m2', currency: 'cny', input: cny(0.3), output: cny(1.2), cacheRead: 0 },
  // 智谱 GLM（官网人民币标价；5.2 / 5.3 同价：上行 8 / 下行 28 / 缓存命中 2）
  { model: 'glm-5.2', currency: 'cny', input: 8.0, output: 28.0, cacheRead: 2.0 },
  { model: 'glm-5.3', currency: 'cny', input: 8.0, output: 28.0, cacheRead: 2.0 },
  { model: 'glm-4-flash', currency: 'cny', input: 0, output: 0, cacheRead: 0 },
  // Anthropic Claude（cache write 溢价不计，只按 read）
  { model: 'claude-fable-5', input: 10, output: 50, cacheRead: 1 },
  { model: 'claude-mythos-5', input: 10, output: 50, cacheRead: 1 },
  { model: 'claude-opus-5', input: 5, output: 25, cacheRead: 0.5 },
  { model: 'claude-opus-4.8', input: 5, output: 25, cacheRead: 0.5 },
  { model: 'claude-opus-4.7', input: 5, output: 25, cacheRead: 0.5 },
  { model: 'claude-opus-4.6', input: 5, output: 25, cacheRead: 0.5 },
  { model: 'claude-sonnet-5', input: 2, output: 10, cacheRead: 0.2 },
  { model: 'claude-sonnet-4.6', input: 3, output: 15, cacheRead: 0.3 },
  { model: 'claude-sonnet-4.5', input: 3, output: 15, cacheRead: 0.3 },
  { model: 'claude-haiku-4.5', input: 1, output: 5, cacheRead: 0.1 },
  { model: 'claude-haiku-4', input: 0.8, output: 4, cacheRead: 0.08 },
  // OpenAI GPT
  { model: 'gpt-5.6-sol', input: 5, output: 30, cacheRead: 0.5 },
  { model: 'gpt-5.6-terra', input: 2.5, output: 15, cacheRead: 0.25 },
  { model: 'gpt-5.6-luna', input: 1, output: 6, cacheRead: 0.1 },
  { model: 'gpt-5.5', input: 5, output: 30, cacheRead: 0.5 },
  { model: 'gpt-5.4-mini', input: 0.75, output: 4.5, cacheRead: 0.075 },
  { model: 'gpt-5.4', input: 2.5, output: 15, cacheRead: 0.25 },
  { model: 'gpt-5', input: 1.25, output: 10, cacheRead: 0.125 },
  // Google Gemini
  { model: 'gemini-4-neon', input: 3, output: 15, cacheRead: 0.15 },
  { model: 'gemini-4-argon', input: 2, output: 10, cacheRead: 0.1 },
  { model: 'gemini-4-carbon', input: 2, output: 10, cacheRead: 0.1 },
  { model: 'gemini-3.1-pro', input: 2, output: 12, cacheRead: 0.2 },
  { model: 'gemini-3-pro', input: 2, output: 12, cacheRead: 0.2 },
  { model: 'gemini-3.6-flash', input: 1.5, output: 7.5, cacheRead: 0.15 },
  { model: 'gemini-3.5-flash-lite', input: 0.3, output: 2.5, cacheRead: 0.03 },
  { model: 'gemini-2.5-pro', input: 1.25, output: 10, cacheRead: 0.31 },
  { model: 'gemini-2.5-flash', input: 0.3, output: 2.5, cacheRead: 0.075 },
  // xAI Grok
  { model: 'grok-4', input: 3, output: 15, cacheRead: 0.3 },
  { model: 'grok-3', input: 3, output: 15, cacheRead: 0.3 },
];

// ------------------------------------------------------------- 匹配与计费

/** 仅测试用：内置表只读视图。 */
export const BUILTIN_TABLE_FOR_TEST: readonly PricingEntry[] = BUILTIN_PRICING;

/** 模型名等价变体：Anthropic API id 用连字符（claude-opus-4-6），显示名用
 *  点号（claude-opus-4.6）——引擎统计上报的是 API id，两种形式数字段互换等价。
 *  空格/下划线也归一成连字符（`kimi k3 256k` ↔ `kimi-k3-256k`）。
 *  变体同时应用于查询名与表条目 key（条目侧变体让 `claude-sonnet-4-5-20250929`
 *  这类带日期后缀的连字符名能段前缀命中 `claude-sonnet-4.5`）。 */
function modelVariants(model: string): string[] {
  const out = [model];
  const hyphen = model.trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (hyphen !== model) out.push(hyphen);
  if (/\d-\d/.test(model)) out.push(model.replace(/(\d)-(\d)/g, '$1.$2'));
  if (/\d\.\d/.test(model)) out.push(model.replace(/(\d)\.(\d)/g, '$1-$2'));
  return [...new Set(out)];
}

const ORCHESTRATOR_PRICING_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['gemini-pro-orchestrator-neon', 'gemini-4-neon'],
  ['gemini-pro-orchestrator-g1-pro', 'gemini-4-argon'],
  ['gemini-pro-orchestrator-argon', 'gemini-4-argon'],
];

/** 查询侧别名：Kimi 官方/CLI 常用裸名 `k3`（实际配置可能是 `kimi/k3`，
 *  归一后为 `k3`）等价于内置费率 key `kimi-k3`；Antigravity 各编排模型映射至
 *  对应的底层 Gemini 4 家族费率行。仅用于查询名展开，
 *  避免给同一条费率在设置页生成重复行。 */
function queryVariants(model: string): string[] {
  const out = modelVariants(model);
  for (const v of [...out]) {
    if (v === 'k3' || v.startsWith('k3-')) out.push(`kimi-${v}`);
    if (v === 'kimi-k3' || v.startsWith('kimi-k3-')) out.push(v.slice('kimi-'.length));
    if (v === 'gemini-pro-orchestrator') out.push('gemini-4-carbon');
    for (const [alias, target] of ORCHESTRATOR_PRICING_ALIASES) {
      if (v === alias || v.startsWith(`${alias}-`)) out.push(target + v.slice(alias.length));
    }
  }
  return [...new Set(out)];
}

/** 在给定表中查找模型费率：精确命中 → 最长段前缀（`deepseek-v4-pro-0813`
 *  → `deepseek-v4-pro`；要求前缀后紧跟 `-`，避免 `deepseek-v4` 误吞
 *  `deepseek-v4-flash`）。双向变体匹配（`-`/`.` 数字段互换）。 */
export function findPricing(model: string, table: readonly PricingEntry[]): PricingEntry | undefined {
  if (!model) return undefined;
  const query = model.trim().toLowerCase();
  if (!query) return undefined;
  // `:max` / `:free` 等变体必须精确匹配，禁止更短前缀把 V4.1 Flash 误配到 V4 Pro。
  const exactOnly = isModelVariantSuffix(stripModelVariantSuffix(query).split(':').at(-1) ?? '');
  let hit: PricingEntry | undefined;
  const mvs = queryVariants(query);
  for (const e of table) {
    for (const v of modelVariants(e.model)) {
      for (const m of mvs) {
        if (m === v) return e;
        if (!exactOnly && m.startsWith(`${v}-`) && (!hit || e.model.length > hit.model.length)) hit = e;
      }
    }
  }
  return hit;
}

/** 带**嵌套网关回退**的费率查找（用量统计 / 单回合费用专用）：
 *  真实用量会出现 `deepseek-official/wb/deepseek-flash` 这类外层 official + 内层 wb
 *  的计费键（`normalizeModelName` 只剥一层，剩 `wb/deepseek-flash`）。原样查不到时
 *  逐层剥网关分段再查，避免同一模型一半有价、一半显示「—」。只在 miss 时回退，
 *  用户按分段原样名配置的费率仍优先。
 *
 *  刻意不并入 `findPricing`：`RaceManager` 等身份比对依赖「原样名不直接命中」的
 *  既有契约（costKey 回归用例钉住），此处只服务费用估算出口。 */
export function findPricingWithGatewayFallback(
  model: string,
  table: readonly PricingEntry[],
): PricingEntry | undefined {
  if (!model) return undefined;
  const rawQuery = model.trim().toLowerCase();
  const strippedQuery = stripModelVariantSuffix(rawQuery);
  if (!rawQuery) return undefined;
  let query = rawQuery;
  let expanded = strippedQuery === rawQuery;
  const candidates = rawQuery.split(/[/:]/).length + 1;
  for (let i = 0; i < candidates; i += 1) {
    const hit = findPricing(query, table);
    if (hit) return hit;
    if (!expanded) {
      query = strippedQuery;
      expanded = true;
      continue;
    }
    const next = stripGatewayPrefixOnce(query).toLowerCase();
    if (!next || next === query) return undefined;
    query = next;
  }
  return undefined;
}

/** 条目数值币种：缺省 = usd（兼容旧 settings 与旧 models.dev 缓存）。 */
export function entryCurrency(entry: { currency?: PricingCurrency } | undefined): PricingCurrency {
  return entry?.currency === 'cny' ? 'cny' : 'usd';
}

/** 按 contextUsed 选择上下文分档：多档按 max 升序，第一档 contextUsed ≤ max。
 *  未知 contextUsed / 未命中 / 无分档 → undefined（调用侧回退基准或错峰档）。 */
function selectContextTier(entry: PricingEntry, contextUsed?: number): PricingTier | undefined {
  if (entry.contextTiers?.length && contextUsed != null && Number.isFinite(contextUsed)) {
    const tiers = [...entry.contextTiers].sort((a, b) => (a.max ?? Number.POSITIVE_INFINITY) - (b.max ?? Number.POSITIVE_INFINITY));
    for (const tier of tiers) {
      if (tier.max == null || contextUsed <= tier.max) return tier;
    }
  }
  return undefined;
}

/** 单行费用（按条目原币）。input 含 cached 子集（usageStats 归一口径）。
 *  优先级：contextTiers（contextUsed 命中时）→ 错峰/基准时段档。
 *  错峰判定走 @shared/offpeakWindow 的 inOffpeakAt（含「非工作日全天谷价」的
 *  日历条件，按注入的法定节假日表判定；未注入 = 只认周末）。 */
export function estimateRowCost(entry: PricingEntry, ts: number, input: number, output: number, cached: number, contextUsed?: number): number {
  const tier =
    selectContextTier(entry, contextUsed) ??
    (entry.offpeak && inOffpeakAt(entry.offpeak, ts, holidayCalendarRef) ? entry.offpeak : entry);
  const fresh = Math.max(0, input - cached);
  return (fresh * tier.input + cached * tier.cacheRead + output * tier.output) / 1_000_000;
}

/** 单行费用折算为 USD（用量汇总统一口径）。CNY 条目按 1 USD = cnyRate CNY 折算。 */
export function estimateRowCostUsd(entry: PricingEntry, ts: number, input: number, output: number, cached: number, cnyRate = 7.2, contextUsed?: number): number {
  const native = estimateRowCost(entry, ts, input, output, cached, contextUsed);
  return entryCurrency(entry) === 'cny' ? native / (cnyRate > 0 ? cnyRate : 7.2) : native;
}

/** 费率条目值指纹（币种 + 基准三值 + 上下文分档 + 错峰三值与窗口/日历条件；
 *  round 6 位抗浮点噪声）。用于「用户值 vs 官方值」一致性与「忽略后官方值再变」判定。
 *
 *  **timezone 必须参与**：它是「哪一天算非工作日」的判定输入（见 @shared/offpeakWindow
 *  的 localDayKey），即计费语义输入而非纯展示项。漏掉它会让「仅时区不同」的两条费率
 *  被判成同一费率 —— 冲突提示失明，用户改时区可静默改变计费口径。 */
export function pricingFingerprint(e: {
  currency?: PricingCurrency;
  input: number;
  output: number;
  cacheRead: number;
  contextTiers?: Array<{ max?: number; input: number; output: number; cacheRead: number }>;
  offpeak?: {
    input: number;
    output: number;
    cacheRead: number;
    windows: { start: number; end: number }[];
    timezone?: OffpeakTimezone;
    workdaysOnly?: boolean;
  };
}): string {
  const r = (v: number): number => Math.round(v * 1e6) / 1e6;
  return JSON.stringify([
    entryCurrency(e),
    r(e.input), r(e.output), r(e.cacheRead),
    e.contextTiers?.length
      ? [...e.contextTiers]
          .sort((a, b) => (a.max ?? Number.POSITIVE_INFINITY) - (b.max ?? Number.POSITIVE_INFINITY))
          .map((t) => [t.max ?? null, r(t.input), r(t.output), r(t.cacheRead)])
      : null,
    e.offpeak
      ? [
          r(e.offpeak.input), r(e.offpeak.output), r(e.offpeak.cacheRead),
          e.offpeak.windows.map((w) => [w.start, w.end]),
          // 日历条件参与指纹：仅「工作日高峰」与「全天高峰」是两种不同费率，
          // 不纳入会让「官方改成 workdaysOnly、用户沿用旧值」判成一致而漏提示。
          !!e.offpeak.workdaysOnly,
          // 时区参与指纹：缺省归一为 'utc'（与 sanitizeUserPricing 的存储口径一致）。
          e.offpeak.timezone === 'beijing' ? 'beijing' : 'utc',
        ]
      : null,
  ]);
}

// ------------------------------------------------------------- 在线刷新

const MODELS_DEV_URL = 'https://models.dev/api.json';
/** 自动刷新节流窗口。**刻意保持 7 天**（用户裁决 2026-11-13）：一次刷新是两个源
 *  合计约 10MB 的下行，把窗口压到天级/小时级只会让常驻进程反复拉同一份表。
 *  新模型「发布当天就空白」的问题由事件触发的补价刷新兜（见 requestPricingRefreshFor），
 *  不靠提高基础频率解决。 */
const REFRESH_EVERY_MS = 7 * 24 * 3_600_000;
/** 「有用量但查不到价」触发的补价刷新冷却：多个未定价模型同时出现时只拉一次。 */
const UNPRICED_REFRESH_COOLDOWN_MS = 6 * 3_600_000;
const FETCH_TIMEOUT_MS = 15_000;

/** models.dev 中「官网人民币标价」的国内厂商 id（开放目录无原币字段，只能按厂商归类）。
 *  `-cn` 后缀站与主站同币种口径（如 `moonshotai` / `moonshotai-cn` 都按人民币官网价回标）。
 *
 *  目录值全是 USD 归一价（实测 deepseek 闲时 0.15 USD × 7.2 ≈ 官方 ¥1），所以
 *  官方人民币计价的站一律入册、由 `toNative` 回标 CNY；`zhipuai`（国内站）与
 *  `zai`（国际站）都入册，避免同一厂商在设置页一半显示 ¥、一半显示 $。
 *  名单里有当前不在白名单的 id（`baidu` / `tencent` 等），保留只为放开时不必
 *  再想币种。 */
const CNY_MODELS_DEV_PROVIDERS = new Set([
  'alibaba',
  'alibaba-cn',
  'baidu',
  'baidu-cloud',
  'bytedance',
  'deepseek',
  'longcat',
  'minimax-cn',
  'moonshotai',
  'moonshotai-cn',
  'stepfun',
  'tencent',
  'tencent-tokenhub',
  'volcengine',
  'xiaomi',
  'zai',
  'zhipu',
  'zhipuai',
]);

interface PricingCacheFile {
  /** 缓存格式代数（缺省 = 1：全量 provider 未过滤的旧缓存）。 */
  version?: number;
  fetchedAt: number;
  models: PricingEntry[];
}

/** models.dev api.json 的最小结构（仅取需要的字段）。 */
interface ModelsDevModel {
  name?: string;
  status?: string;
  cost?: { input?: unknown; output?: unknown; cache_read?: unknown };
  modalities?: { output?: unknown };
}

let onlineEntries: PricingEntry[] = [];
/** 用户自定义覆盖（settings.userPricing，设置页编辑）— 最高优先级，
 *  连分段条目也可覆盖（用户自行核对官方双档后纠正）。 */
let userEntries: PricingEntry[] = [];
/** 用户排除的内置/在线模型 key（settings.pricingExcluded，设置页删除来源行）。 */
let excludedModels: string[] = [];
let mergedTable: PricingEntry[] | null = null;
let refreshInFlight: Promise<void> | undefined;

// ------------------------------------------------------------- 刷新运行态
// 只放「页面要展示的现状」与「补价刷新登记」，不参与任何计费判定。

/** 最近一次 refreshModelPricing 收到的缓存路径 —— 事件触发补价时的拉取入口。 */
let cacheFilePath: string | undefined;
/** 当前生效缓存的落盘时刻（ms）；0 = 从未成功拉过在线表。 */
let cacheFetchedAt = 0;
/** 当前缓存是否属于当代且已采信（false = 旧代数/无缓存 → 只有内置表）。 */
let cacheUsable = false;
/** 最近一次刷新失败摘要（已脱敏）；成功后清空。 */
let lastRefreshError: string | undefined;
/** 已登记过补价刷新的模型 key（本进程内每模型一次，防读路径把网络放大成风暴）。 */
const unpricedAttempted = new Set<string>();
/** 已记录 `pricing.unmatched` 告警的 `(engine, model)` → 上次告警时间（共用 6h 冷却）。 */
const unmatchedWarnAt = new Map<string, number>();
/** 上次补价刷新时刻（ms）：全局冷却，多模型同时未命中只拉一次。 */
let lastUnpricedRefreshAt = 0;

/** 错误摘要脱敏：剥掉 URL（镜像主机名不该进设置页），截断到一行。 */
function sanitizeFetchError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'fetch failed';
}

/** settings 加载/变更时注入用户覆盖（settings.set 消毒后条目，原样信任）。 */
export function setUserPricing(entries: PricingEntry[]): void {
  userEntries = entries;
  mergedTable = null;
}

/** settings 加载/变更时注入排除 key（消毒后的归一模型名列表）。 */
export function setPricingExcluded(entries: string[]): void {
  excludedModels = entries;
  mergedTable = null;
}

/** 合成表：内置 ← 在线（覆盖同 key 条目 / 新增；带 offpeak 的分段条目和
 *  内置 CNY 原价条目不被在线单值覆盖——models.dev 无高峰/错峰双档，也只
 *  提供 USD 归一价）← 用户自定义（始终覆盖，含分段与 CNY 原价条目）。
 *  最后应用用户排除：内置/在线行可被排除；同名用户覆盖优先并复活该 key。 */
export function pricingTable(): PricingEntry[] {
  if (mergedTable) return mergedTable;
  const byKey = new Map<string, PricingEntry>();
  for (const e of BUILTIN_PRICING) byKey.set(e.model, e);
  for (const e of onlineEntries) {
    const cur = byKey.get(e.model);
    if (cur?.offpeak || entryCurrency(cur) === 'cny') continue;
    byKey.set(e.model, e);
  }
  for (const e of userEntries) byKey.set(e.model, e);
  const userKeys = new Set(userEntries.map((e) => e.model));
  for (const model of excludedModels) {
    if (!userKeys.has(model)) byKey.delete(model);
  }
  mergedTable = [...byKey.values()];
  return mergedTable;
}

/** 设置页费率表：生效条目 + 来源标记（user > online > builtin）+ 官方最新值
 *  与用户值指纹（冲突提示用），按模型名排序便于浏览/搜索。 */
export function effectivePricingTable(): PricingSourceEntry[] {
  // 官方合成表（内置 ← 在线，同 pricingTable 规则：分段/内置 CNY 不被在线覆盖）。
  const officialByKey = new Map<string, { entry: PricingEntry; origin: 'builtin' | 'online' }>();
  for (const e of BUILTIN_PRICING) officialByKey.set(e.model, { entry: e, origin: 'builtin' });
  for (const e of onlineEntries) {
    const cur = officialByKey.get(e.model);
    if (cur?.entry.offpeak || entryCurrency(cur?.entry) === 'cny') continue;
    officialByKey.set(e.model, { entry: e, origin: 'online' });
  }
  const byKey = new Map<string, PricingSourceEntry>();
  for (const [model, { entry, origin }] of officialByKey) byKey.set(model, { ...entry, source: origin });
  for (const e of userEntries) {
    const official = officialByKey.get(e.model);
    byKey.set(e.model, {
      ...e,
      source: 'user',
      userFp: pricingFingerprint(e),
      official: official
        ? {
            input: official.entry.input,
            output: official.entry.output,
            cacheRead: official.entry.cacheRead,
            contextTiers: official.entry.contextTiers,
            offpeak: official.entry.offpeak,
            currency: entryCurrency(official.entry),
            origin: official.origin,
            fp: pricingFingerprint(official.entry),
          }
        : undefined,
    });
  }
  // 用户排除：与 pricingTable 同口径，用户覆盖优先并复活。
  const userKeys = new Set(userEntries.map((e) => e.model));
  for (const model of excludedModels) {
    if (!userKeys.has(model)) byKey.delete(model);
  }
  return [...byKey.values()].sort((a, b) => a.model.localeCompare(b.model));
}

/** 启动后台刷新（单飞 + 7 天节流；缓存文件 fetchedAt 未到期则只读不拉）。
 *  file 通常为 userData/model-pricing.json；失败静默降级内置表（不影响任何估算），
 *  但会把脱敏摘要挂到 `pricingRefreshStatus().lastError` 供设置页如实展示。
 *
 *  `force` = 手动刷新 / 未定价模型的补价刷新：只跳过 7 天节流，单飞与原子写不变。 */
export function refreshModelPricing(file: string, opts?: { force?: boolean }): Promise<void> {
  // 记录入口：事件触发的补价刷新需要知道往哪写（启动期一定先走一次本函数）。
  cacheFilePath = file;
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async (): Promise<void> => {
    let cache: PricingCacheFile | undefined;
    try {
      if (existsSync(file)) cache = JSON.parse(readFileSync(file, 'utf8')) as PricingCacheFile;
    } catch (err) {
      log.warn('usage', 'model pricing cache unreadable, refetching', { file }, err);
    }
    // **认代数，不认内容**：只有当代缓存可采信。旧缓存（无 version）混着聚合/
    // 转售渠道行，且条目已丢 provider 出处、无法再判定谁是官方 —— 整份不采信，
    // 重拉一次（拉不到就只用内置表）。future 代数同样视为未知：只重取、不迁移。
    // `usable` 只认「代数 + 数组」；`fetchedAt` 仅决定要不要重取（无效/过期都重取）。
    const usable = !!cache && Array.isArray(cache.models) && cache.version === PRICING_CACHE_VERSION;
    const fetchedAt = cache?.fetchedAt;
    // force = 手动刷新 / 未定价模型补价：跳过 7 天节流（单飞仍在，不会并发拉两份）。
    const stale = opts?.force === true || !usable || !Number.isFinite(fetchedAt) || Date.now() - fetchedAt! >= REFRESH_EVERY_MS;
    if (stale) {
      // **双源并行，各管一批模型**：美国四家走 LiteLLM（大陆可直连、USD 原生），
      // 国内厂商走 models.dev 白名单。任一源失败只丢该源（另一源照常更新并落盘）；
      // 两源都失败 → 保留旧缓存 / 内置表。合并顺序 = LiteLLM 优先（同 key 美国
      // 模型以它为准），models.dev 只补空位（国内模型 + LiteLLM 缺的型号）。
      const [litellm, modelsDev] = await Promise.all([
        fetchLitellm().catch((err) => {
          log.warn('usage', 'litellm pricing fetch failed', undefined, err);
          lastRefreshError = sanitizeFetchError(err);
          return undefined;
        }),
        fetchModelsDev().catch((err) => {
          log.warn('usage', 'models.dev pricing fetch failed', undefined, err);
          lastRefreshError = sanitizeFetchError(err);
          return undefined;
        }),
      ]);
      const fresh = mergeOnlineSources(litellm, modelsDev);
      // 两源全空 = 这次刷新没拉到任何东西：保留旧缓存并把失败摘要透出到设置页
      // （宁可显示「上次刷新失败」，也不能让用户以为表已经是最新的）。
      if (!fresh) lastRefreshError ??= 'online sources unavailable';
      if (fresh) {
        lastRefreshError = undefined;
        cache = { version: PRICING_CACHE_VERSION, fetchedAt: Date.now(), models: fresh };
        try {
          // 原子写：直写失败（ENOSPC 等）会把缓存截成半截 JSON，下次启动只能丢掉
          // 整份重拉（见 atomicFile.ts 记的截断事故）。
          await writeJsonAtomic(file, cache);
        } catch (err) {
          log.warn('usage', 'model pricing cache write failed', { file }, err);
        }
        log.info('usage', 'model pricing refreshed', {
          litellm: litellm?.length ?? 0,
          modelsDev: modelsDev?.length ?? 0,
          total: fresh.length,
        });
      }
    }
    // 空数组是**可信的当代缓存**（表达「在线表为空」），也要清表：留着上一轮的
    // onlineEntries 会让旧行复活。
    if (cache && Array.isArray(cache.models) && cache.version === PRICING_CACHE_VERSION) {
      onlineEntries = cache.models;
      mergedTable = null;
      cacheFetchedAt = cache.fetchedAt;
      cacheUsable = true;
    }
  })().catch((err) => {
    // 网络不可达等：静默降级内置表（不打扰用户，下次启动再试）。
    log.warn('usage', 'model pricing refresh failed, using builtin table', undefined, err);
  }).finally(() => {
    refreshInFlight = undefined;
  });
  return refreshInFlight;
}

/** 在线费率表现状（设置页费率面板）：更新时刻 / 在线条目数 / 在飞态 / 上次失败。
 *  纯读，不做任何网络或落盘动作。 */
export function pricingRefreshStatus(): PricingRefreshStatus {
  return {
    updatedAt: cacheFetchedAt,
    onlineCount: onlineEntries.length,
    refreshing: refreshInFlight !== undefined,
    usable: cacheUsable,
    refreshEveryMs: REFRESH_EVERY_MS,
    ...(lastRefreshError ? { lastError: lastRefreshError } : {}),
  };
}

/** 事件触发的补价刷新（用户裁决 2026-11-13）：用量里出现「有 token 但查不到价」的
 *  模型时，排队一次**跳过 7 天节流**的在线刷新 —— 上游发布新模型当天就能补上价，
 *  不必等下一个刷新窗口（实测 `gemini-4-hydrogen` 发布次日用量页仍是「—」，而缓存
 *  抓取早于发布一天，离下次自动刷新还有近 5 天）。
 *
 *  三重限量（一次刷新是约 10MB 下行，绝不能被读路径放大成风暴）：
 *   · 每模型本进程只登记一次（补到价后不会再走到这里）；
 *   · 全局冷却 6h：多个未定价模型同时出现只拉一次；
 *   · 单飞：refreshModelPricing 自身同一时刻只允许一个在飞。
 *  未登记缓存路径（启动 20s 之前 / 单测）直接返回 —— 读路径不引入网络副作用。 */
export function requestPricingRefreshFor(model: string): void {
  const file = cacheFilePath;
  if (!file || !model) return;
  const key = stripModelVariantSuffix(model).trim().toLowerCase();
  if (!key || unpricedAttempted.has(key)) return;
  const now = Date.now();
  if (now - lastUnpricedRefreshAt < UNPRICED_REFRESH_COOLDOWN_MS) return;
  unpricedAttempted.add(key);
  lastUnpricedRefreshAt = now;
  log.info('usage', 'unpriced model usage, refreshing pricing out of cycle', { model: key });
  void refreshModelPricing(file, { force: true });
}

/** 记录未命中费率表的实际用量样本（按 engine+model 6h 去重告警），并联动触发补价刷新。
 *  只应在聚合/结算消费侧调用，禁止放进底层 lookupModelPricing 防读风暴。 */
export function noteUnpricedModelUsage(
  model: string,
  opts?: { engine?: string; surface?: string },
): void {
  const normalized = stripModelVariantSuffix(model).trim().toLowerCase();
  if (!normalized || normalized === 'unknown') return;
  const engineKey = (opts?.engine ?? '').trim().toLowerCase();
  const warnKey = `${engineKey}\u0000${normalized}`;
  const now = Date.now();
  const prev = unmatchedWarnAt.get(warnKey);
  if (prev === undefined || now - prev >= UNPRICED_REFRESH_COOLDOWN_MS) {
    unmatchedWarnAt.set(warnKey, now);
    log.warn('usage', 'pricing.unmatched', {
      model: normalized,
      ...(opts?.engine ? { engine: opts.engine } : {}),
      ...(opts?.surface ? { surface: opts.surface } : {}),
    });
  }
  requestPricingRefreshFor(model);
}

/** 仅测试用：清空刷新运行态（缓存路径/在线表状态/失败摘要/补价登记与冷却），
 *  避免用例之间互相串味（缓存路径一旦登记，读路径就会真的发起网络）。 */
export function resetPricingRuntimeForTest(): void {
  cacheFilePath = undefined;
  cacheFetchedAt = 0;
  cacheUsable = false;
  lastRefreshError = undefined;
  unpricedAttempted.clear();
  unmatchedWarnAt.clear();
  lastUnpricedRefreshAt = 0;
}

/** models.dev 采信名单：**只收厂商自己的条目**，且按厂商限定模型家族。
 *
 *  用户裁决（2026-11-09）：费率估算只走厂商订的官方费率。
 *  - **聚合/转售渠道一律不采信**（openrouter / nearai / venice / 302ai / nano-gpt /
 *    llmgateway / requesty / kilo / deepinfra / novita / fireworks …）：它们的价是
 *    加价转售。此前从全量 provider 里「先到先得」，同一模型几十行转售价会把官方行
 *    顶掉 —— 实测 `k3.1-pro` 被 venice 的 $3.75/$18.75/$0.375 命中（官方
 *    $2/$10/$0.2 的 1.875 倍），单会话估算从 ¥1,664 虚高到 ¥3,449。
 *  - **平台一律只取自有模型家族**：百炼（alibaba*）只取 qwen/qwq/qvq，火山
 *    （volcengine）只取豆包；它们转售的 DeepSeek/Kimi/GLM 走各自厂商官方费率，
 *    不取平台加价。
 *  - **同厂镜像/转售平台整条不收**：`google-vertex` 被删掉 —— 它托管 llama /
 *    mistral / codestral / `glm-5.2-maas` / `deepseek-v3.x-maas` 与
 *    `claude-*-default`（别家模型，归一后的 key 会直接冒充官方），而 Gemini
 *    本体全部由 `google` 提供（实测 vertex 独有 key 无一不是转售行）。
 *    `google-vertex-anthropic` 与各 `*-coding-plan` / `*-token-plan` 同理。
 *    cost 全 0 的行另有 `num()` 兜底跳过（0 视作无值）。
 *
 *  数组顺序即优先级（同 key 先到先得）：国内官方站先于国际官方站。
 *  **美国四家的主力源是 LiteLLM**（`litellmPricing.ts`，可直连、USD 原生）；
 *  这里的 openai / anthropic / google / xai 只作 LiteLLM 失败时的兜底
 *  （合并时 LiteLLM 先入表，同 key 的 models.dev 行不会覆盖）。 */
const OFFICIAL_PRICING_PROVIDERS: ReadonlyArray<{ id: string; models: RegExp }> = [
  { id: 'moonshotai-cn', models: /^kimi-/ },
  { id: 'moonshotai', models: /^kimi-/ },
  { id: 'deepseek', models: /^deepseek-/ },
  { id: 'zhipuai', models: /^glm-/ },
  { id: 'zai', models: /^glm-/ },
  { id: 'minimax-cn', models: /^minimax-/ },
  { id: 'minimax', models: /^minimax-/ },
  // 平台侧：只取平台自有模型家族（不取平台转售的第三方模型）
  { id: 'alibaba-cn', models: /^q(wen|wq|vq)/ },
  { id: 'alibaba', models: /^q(wen|wq|vq)/ },
  { id: 'volcengine', models: /^doubao/ },
  // 腾讯 TokenHub（混元 hy* 自有模型）：本仓赛马真机角色模型 `hy4-preview`
  // 只有这里给价（hy3 系列 cost 全 0 → `num()` 天然跳过）。
  { id: 'tencent-tokenhub', models: /^hy/ },
  // 其余国内官方平台（自有模型只有这些家族；目录里没有转售行）
  { id: 'stepfun', models: /^step-/ },
  { id: 'xiaomi', models: /^mimo/ },
  { id: 'longcat', models: /^longcat/ },
  // 国际厂商官方（`mistral` 刻意不收：其官方目录混着 `glm-5-2` / `zai-glm-5-2`
  // 这类转售行，要收必须逐家族白名单；本机无用量，需要时再加）
  { id: 'openai', models: /./ },
  { id: 'anthropic', models: /./ },
  { id: 'google', models: /./ },
  { id: 'xai', models: /./ },
];

/** 缓存格式代数：升级后旧缓存里的聚合渠道行必须作废（见 `refreshModelPricing`
 *  的降级分支），否则「只取官方费率」要等 7 天节流后再生效。
 *  **改白名单/家族正则/在线源时必须 +1**：代数是缓存失效的唯一开关，缓存里不存
 *  出处，无法在加载时按新规则二次过滤 —— 漏 bump 会让跑过旧版本的机器继续带着
 *  旧行最长 7 天。
 *  4 = 美国四家改由 LiteLLM 供价（旧代缓存里是美国 models.dev 行）。 */
const PRICING_CACHE_VERSION = 4;

/** models.dev 原始数据 → 采信条目（纯函数，导出供单测：白名单、家族过滤、
 *  去重顺序、国内原价折算全在这里，`fetchModelsDev` 只负责网络）。
 *  models.dev 只提供 USD 归一价：国际厂商条目保持 USD；已知国内厂商条目按
 *  快照汇率回标 CNY（精确官网人民币原价优先使用内置表/用户覆盖）。 */
export function modelsDevPricingEntries(
  data: Record<string, { models?: Record<string, ModelsDevModel> }>,
): PricingEntry[] {
  const out = new Map<string, PricingEntry>();
  const aliasKeys = new Map<string, { entry: PricingEntry; stamp: string }>();
  for (const { id, models: matcher } of OFFICIAL_PRICING_PROVIDERS) {
    const provider = data[id];
    if (!provider) continue;
    const currency: PricingCurrency = CNY_MODELS_DEV_PROVIDERS.has(id) ? 'cny' : 'usd';
    const toNative = (v: number): number => (currency === 'cny' ? Number((v * CNY_SNAPSHOT_RATE).toFixed(2)) : v);
    for (const [modelId, m] of Object.entries(provider.models ?? {})) {
      if (m?.status?.toLowerCase() === 'deprecated') continue;
      const mods = Array.isArray(m?.modalities?.output) ? m.modalities.output : undefined;
      if (mods?.length && !mods.includes('text')) continue;
      const input = num(m?.cost?.input);
      const output = num(m?.cost?.output);
      if (input == null && output == null) continue;
      // 归一（**models.dev 目录专用简化版**，与 SessionManager.normalizeModelName 刻意分叉）：
      // 只做「去 provider 前缀 / 剥 ':' 段 / '@'→'-' / 转小写 / 剥尾部 [1M]」。
      // 差别：不解析 Claude 别名槽位、只剥一层前缀 —— 这里生成的是**费率表 key**，
      // 表内条目名必须保持目录原样，多归一反而会让同名条目互相覆盖。
      let key = modelId.slice(modelId.lastIndexOf('/') + 1).split(':')[0]!.replace(/@/g, '-').toLowerCase();
      if (key.endsWith('[1m]')) key = key.slice(0, -4);
      if (!key || key.includes('embed') || key.includes('whisper') || key.includes('tts') || key.includes('realtime')) continue;
      if (!matcher.test(key)) continue;
      if (out.has(key)) continue;
      const entry: PricingEntry = {
        model: key,
        currency,
        input: toNative(input ?? 0),
        output: toNative(output ?? 0),
        cacheRead: toNative(num(m?.cost?.cache_read) ?? 0),
      };
      out.set(key, entry);
      // 官方目录常用「-YYMMDD / -YYYYMMDD」版本后缀（火山 `doubao-seed-2-0-pro-260215`、
      // 智谱 `glm-4.6-260101`…），而引擎上报的是无后缀名；`findPricing` 只支持
      // 「查询名以条目名开头」的前缀匹配，条目更长时匹配不到 —— 故补一条去后缀
      // 别名。别名先入暂存表，结束时只补空缺，绝不覆盖真名条目（避免别名抢位
      // 把后面 provider 的同名真条目挡在 `out.has(key)` 之外）。
      // 同一 base 出现多个日期快照时**取日期最大的一条**（不能靠目录顺序：
      // 实测两个快照混排时差 9 倍价）。6 位年份补成 20xx 再比，避免 '251228'
      // 与 '20251228' 字符串序错位。
      const suffix = /-(\d{8}|\d{6})$/.exec(key);
      if (suffix) {
        const alias = key.slice(0, suffix.index);
        const stamp = suffix[1]!.length === 6 ? `20${suffix[1]}` : suffix[1]!;
        const prev = aliasKeys.get(alias);
        if (!prev || stamp > prev.stamp) aliasKeys.set(alias, { entry, stamp });
      }
    }
  }
  for (const [alias, { entry }] of aliasKeys) if (!out.has(alias)) out.set(alias, { ...entry, model: alias });
  return [...out.values()];
}

/** 合并两个在线源：`primary`（美国四家 / LiteLLM）优先，`secondary`（国内 /
 *  models.dev）只补空位。两源都空 → undefined（调用侧保留旧缓存与内置表）。 */
function mergeOnlineSources(
  primary: PricingEntry[] | undefined,
  secondary: PricingEntry[] | undefined,
): PricingEntry[] | undefined {
  const merged = new Map<string, PricingEntry>();
  for (const e of primary ?? []) merged.set(e.model, e);
  for (const e of secondary ?? []) if (!merged.has(e.model)) merged.set(e.model, e);
  return merged.size ? [...merged.values()] : undefined;
}

/** 依次尝试 LiteLLM 镜像，返回第一个成功的条目集；全部失败返回 undefined。 */
async function fetchLitellm(): Promise<PricingEntry[] | undefined> {
  for (const url of LITELLM_MIRRORS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as Record<string, Parameters<typeof litellmPricingEntries>[0][string]>;
      const entries = litellmPricingEntries(data);
      if (entries.length) return entries;
      throw new Error('empty litellm table');
    } catch (err) {
      log.warn('usage', 'litellm mirror failed', { url: url.split('/')[2] }, err);
    } finally {
      clearTimeout(timer);
    }
  }
  return undefined;
}

/** 拉取并归一 models.dev 文本模型费率（按 `OFFICIAL_PRICING_PROVIDERS` 白名单）；
 *  失败返回 undefined。 */
async function fetchModelsDev(): Promise<PricingEntry[] | undefined> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(MODELS_DEV_URL, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as Record<string, { models?: Record<string, ModelsDevModel> }>;
    return modelsDevPricingEntries(data);
  } finally {
    clearTimeout(timer);
  }
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}
