/**
 * pricing — 模型费率表与费用估算（官方 pay-as-you-go 口径）。
 *
 * 数值币种规则（与 cc-switch 的 models.dev 方案的核心差异）：
 * - 费率按模型官方计价原币存储：国际模型 USD，国内官网人民币模型 CNY；
 * - 内置静态表：按各官方定价页核对的快照（cyberslots 常用模型 + 家族兜底），
 *   国内模型直接录人民币原价，含 DeepSeek 2026-08-16 起的高峰/错峰分段计价；
 * - 在线刷新：启动后台尝试拉 https://models.dev/api.json（开放数据源，
 *   15s 超时、7 天节流、失败静默）。models.dev 只提供 USD 归一价，因此
 *   在线 USD 条目不覆盖同名内置 CNY 原价条目；对已知国内厂商的在线条目按
 *   快照汇率回标 CNY（精确原价仍以官网/用户覆盖为准）；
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
import { writeFile as writeFileAsync } from 'node:fs/promises';

import type { HolidayCalendar, OffpeakTimezone, PricingCurrency, PricingEntry, PricingSourceEntry, PricingTier } from '@shared/types';
import { inOffpeakAt } from '@shared/offpeakWindow';
import { isModelVariantSuffix, stripGatewayPrefixOnce, stripModelVariantSuffix } from '@shared/modelName';
import { log } from '../log/logger';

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
  // Kimi（Moonshot，官网人民币标价）
  { model: 'kimi-k3', currency: 'cny', input: 20.0, output: 100.0, cacheRead: 2.0 },
  { model: 'k3-256k', currency: 'cny', input: 10.0, output: 50.0, cacheRead: 1.0 },
  { model: 'kimi-k2-thinking', currency: 'cny', input: cny(0.6), output: cny(2.5), cacheRead: cny(0.15) },
  { model: 'kimi-k2', currency: 'cny', input: cny(0.6), output: cny(2.5), cacheRead: cny(0.15) },
  // MiniMax（官网人民币标价；M3 按上下文长度分档，下为「永久五折」生效价）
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

/** 查询侧别名：Kimi 官方/CLI 常用裸名 `k3`（实际配置可能是 `kimi/k3`，
 *  归一后为 `k3`）等价于内置费率 key `kimi-k3`。仅用于查询名展开，
 *  避免给同一条费率在设置页生成重复行。 */
function queryVariants(model: string): string[] {
  const out = modelVariants(model);
  for (const v of [...out]) {
    if (v === 'k3' || v.startsWith('k3-')) out.push(`kimi-${v}`);
    if (v === 'kimi-k3' || v.startsWith('kimi-k3-')) out.push(v.slice('kimi-'.length));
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
const REFRESH_EVERY_MS = 7 * 24 * 3_600_000;
const FETCH_TIMEOUT_MS = 15_000;

/** models.dev 中官网人民币标价的国内厂商 id（开放目录无原币字段，只能按厂商归类）。 */
const CNY_MODELS_DEV_PROVIDERS = new Set([
  'alibaba',
  'baidu',
  'baidu-cloud',
  'bytedance',
  'deepseek',
  'longcat',
  'minimax-cn',
  'moonshotai',
  'stepfun',
  'tencent',
  'volcengine',
  'xiaomi',
  'zai',
  'zhipu',
]);

interface PricingCacheFile {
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
 *  file 通常为 userData/model-pricing.json；任何失败静默降级内置表。 */
export function refreshModelPricing(file: string): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async (): Promise<void> => {
    let cache: PricingCacheFile | undefined;
    try {
      if (existsSync(file)) cache = JSON.parse(readFileSync(file, 'utf8')) as PricingCacheFile;
    } catch (err) {
      log.warn('usage', 'model pricing cache unreadable, refetching', { file }, err);
    }
    if (!cache || !Array.isArray(cache.models) || Date.now() - cache.fetchedAt >= REFRESH_EVERY_MS) {
      const fresh = await fetchModelsDev();
      if (fresh) {
        cache = { fetchedAt: Date.now(), models: fresh };
        try {
          await writeFileAsync(file, JSON.stringify(cache), 'utf8');
        } catch (err) {
          log.warn('usage', 'model pricing cache write failed', { file }, err);
        }
        log.info('usage', 'model pricing refreshed from models.dev', { count: fresh.length });
      }
    }
    if (cache?.models?.length) {
      onlineEntries = cache.models;
      mergedTable = null;
    }
  })().catch((err) => {
    // 网络不可达等：静默降级内置表（不打扰用户，下次启动再试）。
    log.warn('usage', 'model pricing refresh failed, using builtin table', undefined, err);
  }).finally(() => {
    refreshInFlight = undefined;
  });
  return refreshInFlight;
}

/** 拉取并归一 models.dev 全量文本模型费率；失败返回 undefined。
 *  models.dev 只提供 USD 归一价：国际厂商条目保持 USD；已知国内厂商条目按
 *  快照汇率回标 CNY（精确官网人民币原价优先使用内置表/用户覆盖）。 */
async function fetchModelsDev(): Promise<PricingEntry[] | undefined> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(MODELS_DEV_URL, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as Record<string, { name?: string; models?: Record<string, ModelsDevModel> }>;
    const out = new Map<string, PricingEntry>();
    for (const [providerId, provider] of Object.entries(data)) {
      const currency: PricingCurrency = CNY_MODELS_DEV_PROVIDERS.has(providerId.toLowerCase()) ? 'cny' : 'usd';
      const toNative = (v: number): number => (currency === 'cny' ? Number((v * CNY_SNAPSHOT_RATE).toFixed(2)) : v);
      for (const [modelId, m] of Object.entries(provider.models ?? {})) {
        if (m?.status?.toLowerCase() === 'deprecated') continue;
        const mods = Array.isArray(m?.modalities?.output) ? m.modalities.output : undefined;
        if (mods?.length && !mods.includes('text')) continue;
        const input = num(m?.cost?.input);
        const output = num(m?.cost?.output);
        if (input == null && output == null) continue;
        // 归一与 normalizeModelName 同口径：去 provider 前缀、剥 ':' 段、转小写。
        let key = modelId.slice(modelId.lastIndexOf('/') + 1).split(':')[0]!.replace(/@/g, '-').toLowerCase();
        if (key.endsWith('[1m]')) key = key.slice(0, -4);
        if (!key || key.includes('embed') || key.includes('whisper') || key.includes('tts') || key.includes('realtime')) continue;
        if (!out.has(key)) {
          out.set(key, {
            model: key,
            currency,
            input: toNative(input ?? 0),
            output: toNative(output ?? 0),
            cacheRead: toNative(num(m?.cost?.cache_read) ?? 0),
          });
        }
      }
    }
    return [...out.values()];
  } finally {
    clearTimeout(timer);
  }
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}
