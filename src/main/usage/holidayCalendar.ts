/**
 * holidayCalendar — 中国法定节假日日历（费率「非工作日全天谷价」的判定依据）。
 *
 * 为什么需要它：DeepSeek 官方口径是「北京时间周一至周五（**不含中国法定节假日**）
 * 09:00–12:00、14:00–18:00 为高峰时段；其余时段，包括周末及中国法定节假日全天
 * 均为空闲时段」。仅凭星期判定的错峰窗口会把「周六日 09–12 / 14–18」与「法定
 * 节假日里的工作日」按高峰计费 —— 实测 2026 年日历共 39 条例外（33 天法定放假
 * + 6 天调休补班），其中 **19 天法定节假日落在工作日**，旧口径会把这些天按高峰
 * 计费（高估一倍）。
 *
 * 数据源（均为国务院办公厅年度通知的开放镜像，**非官方 API**）：
 *  - 主源 holiday-cn：`raw.githubusercontent.com/NateScarlet/holiday-cn/master/<年>.json`
 *    → `days[]: { date, name, isOffDay }`（含调休补班日，isOffDay=false）；
 *    其 `papers[]` 直接回指 gov.cn 通知原文，可溯源。
 *  - 备用 timor.tech：`/api/holiday/year/<年>` → `holiday{ "MM-DD": { holiday } }`。
 *
 * **降级是常态分支而非异常**：新年份通知通常要到前一年 11 月才发布（实测 2027
 * 现为空表），断网也常见。拿不到数据时一律回退「只认周末」（比按高峰算更接近
 * 真实，且绝不高估），并由 `holidayCalendarStatus()` 把降级态透出到设置页 —— 不静默。
 *
 * 缓存：`userData/holiday-cn.json`，按年累积（换年不清旧年，历史回合重算口径稳定），
 * 7 天 TTL 节流，任何失败静默降级。
 */

import { existsSync, readFileSync } from 'node:fs';
import { writeFile as writeFileAsync } from 'node:fs/promises';

import type { HolidayCalendar, HolidayCalendarStatus } from '@shared/types';
import { log } from '../log/logger';

const HOLIDAY_CN_URL = (year: number): string =>
  `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`;
const TIMOR_URL = (year: number): string => `https://timor.tech/api/holiday/year/${year}`;

const FETCH_TIMEOUT_MS = 10_000;
/** 刷新节流：与 models.dev 费率同思路，但更短 —— 节假日表一年才变一次，
 *  7 天足够覆盖「补班日临时调整」的修正窗口。 */
const REFRESH_EVERY_MS = 7 * 24 * 3_600_000;
/** 回溯补齐的历史年数。
 *
 *  **为什么必须回溯**：费用是对**历史回合**逐条重算的（SessionManager 用
 *  turn.createdAt 调 estimateRowCost），所以库外年份的法定节假日会被按高峰
 *  计价 —— 实测 2025 年有 18 个落在工作日的法定放假日，这些天费用翻倍。
 *  只取「当年 + 次年」时，首装用户此前的历史永远补不回来（手动刷新也不请求往年）。
 *  取 3 年：覆盖绝大多数「还在翻看的旧对话」，且一次性成本极低（每年 ~4KB）。 */
const HISTORY_YEARS = 3;

interface HolidayCacheFile {
  updatedAt: number;
  source: HolidayCalendarStatus['source'];
  /** 'YYYY-MM-DD' → 是否休息（只收例外日，见 HolidayCalendar 注释）。 */
  days: Record<string, boolean>;
  /** 已取得权威数据的年份（空年份不算「拿到过」—— 新年份通知未发布时如此）。 */
  years: number[];
}

let cache: HolidayCacheFile = { updatedAt: 0, source: 'none', days: {}, years: [] };
let lastError: string | undefined;
let refreshing = false;
let refreshInFlight: Promise<void> | undefined;

/** 计费侧消费的日历视图（pricing 注入用）。 */
export function holidayCalendar(): HolidayCalendar {
  return { days: cache.days };
}

/** 状态投影内部用的年度统计（只统计确有数据的年份）。 */
function yearStats(): Array<{ year: number; offDays: number; workDays: number }> {
  const byYear = new Map<number, { offDays: number; workDays: number }>();
  for (const [date, off] of Object.entries(cache.days)) {
    const year = Number(date.slice(0, 4));
    if (!Number.isFinite(year)) continue;
    const cur = byYear.get(year) ?? { offDays: 0, workDays: 0 };
    if (off) cur.offDays += 1;
    else cur.workDays += 1;
    byYear.set(year, cur);
  }
  return [...byYear.entries()]
    .map(([year, c]) => ({ year, offDays: c.offDays, workDays: c.workDays }))
    .sort((a, b) => a.year - b.year);
}

/** 计费实际会碰到的年份：有历史回合可能落在的区间（回溯 HISTORY_YEARS 年）。
 *  缺失年份 = 这些年的法定节假日会被按高峰计价。 */
function missingYearsFor(stats: ReadonlyArray<{ year: number }>): number[] {
  const have = new Set(stats.map((s) => s.year));
  const thisYear = new Date().getFullYear();
  const out: number[] = [];
  for (let y = thisYear - HISTORY_YEARS; y <= thisYear; y += 1) {
    if (!have.has(y)) out.push(y);
  }
  return out;
}

/** 设置页展示用的状态快照。
 *
 *  **`currentYearReady` 必须是「该年确有例外日数据」而非「years 里有这个年份」**：
 *  缓存被外部破坏 / 迁移中断导致 days 丢失而 years 残留时，后者会谎报「已收录」、
 *  把降级黄标压掉 —— 而计费实际已退化为只认周末，正是本功能要避免的静默失败。 */
export function holidayCalendarStatus(): HolidayCalendarStatus {
  const stats = yearStats();
  const currentYear = new Date().getFullYear();
  const currentHasData = stats.some((s) => s.year === currentYear);
  const missingYears = missingYearsFor(stats);
  return {
    years: stats,
    updatedAt: cache.updatedAt,
    source: cache.source,
    currentYearReady: currentHasData,
    missingYears,
    ...(lastError ? { lastError } : {}),
    refreshing,
  };
}

/** 日期键是否合法（形状 + 真实日历日）。
 *  只校验 `\d{4}-\d{2}-\d{2}` 会放进 `2026-13-99` / `2026-02-30` 这类键：
 *  它们永不匹配真实日期却会虚增界面「已收录」计数，故再与 `Date` 往返比对。 */
function isRealDateKey(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 启动期读缓存（同步、零网络）。文件损坏/缺失一律按空表起步（= 只认周末）。 */
export function loadHolidayCalendar(file: string): HolidayCalendar {
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<HolidayCacheFile>;
      const days: Record<string, boolean> = {};
      if (parsed.days && typeof parsed.days === 'object') {
        for (const [date, off] of Object.entries(parsed.days)) {
          if (typeof off === 'boolean' && isRealDateKey(date)) days[date] = off;
        }
      }
      const years = Array.isArray(parsed.years)
        ? parsed.years.filter((y): y is number => typeof y === 'number' && Number.isFinite(y))
        : [];
      cache = {
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
        source: parsed.source === 'holiday-cn' || parsed.source === 'timor' ? parsed.source : 'cache',
        days,
        years,
      };
      if (Object.keys(days).length > 0) {
        log.info('usage', 'holiday calendar cache loaded', {
          years: years.join(','),
          days: Object.keys(days).length,
        });
      }
    }
  } catch (err) {
    // 缓存不可读不是故障：下一次刷新会重建它，期间按周末规则降级。
    log.warn('usage', 'holiday calendar cache unreadable, falling back to weekend rule', { file }, err);
  }
  return holidayCalendar();
}

/** 拉取一个年份的例外日；两个源都失败返回 undefined（**不**抛）。
 *  `yearMissing` 区分「该年份通知尚未发布」与「网络故障」—— 前者不算错误。 */
async function fetchYear(year: number): Promise<{ days: Record<string, boolean>; source: 'holiday-cn' | 'timor' } | undefined> {
  const fromCn = await fetchYearFromHolidayCn(year);
  if (fromCn) return { days: fromCn, source: 'holiday-cn' };
  const fromTimor = await fetchYearFromTimor(year);
  if (fromTimor) return { days: fromTimor, source: 'timor' };
  return undefined;
}

/** 带超时的 JSON 拉取；非 2xx / 解析失败 / 超时返回 undefined。 */
async function fetchJson(url: string): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return undefined;
    return (await res.json()) as unknown;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchYearFromHolidayCn(year: number): Promise<Record<string, boolean> | undefined> {
  const data = (await fetchJson(HOLIDAY_CN_URL(year))) as { days?: Array<{ date?: unknown; isOffDay?: unknown }> } | undefined;
  if (!data || !Array.isArray(data.days)) return undefined;
  const days: Record<string, boolean> = {};
  for (const d of data.days) {
    if (typeof d?.date !== 'string' || typeof d.isOffDay !== 'boolean') continue;
    if (!d.date.startsWith(`${year}-`)) continue;
    days[d.date] = d.isOffDay;
  }
  return Object.keys(days).length > 0 ? days : undefined;
}

async function fetchYearFromTimor(year: number): Promise<Record<string, boolean> | undefined> {
  const data = (await fetchJson(TIMOR_URL(year))) as
    | { code?: unknown; holiday?: Record<string, { holiday?: unknown }> }
    | undefined;
  if (!data || data.code !== 0 || !data.holiday || typeof data.holiday !== 'object') return undefined;
  const days: Record<string, boolean> = {};
  for (const [md, info] of Object.entries(data.holiday)) {
    if (!/^\d{2}-\d{2}$/.test(md) || typeof info?.holiday !== 'boolean') continue;
    days[`${year}-${md}`] = info.holiday;
  }
  return Object.keys(days).length > 0 ? days : undefined;
}

/** 启动/手动刷新（单飞 + 7 天节流）。file 通常为 userData/holiday-cn.json。
 *
 *  取「当年 + 次年 + 回溯 HISTORY_YEARS 年」：次年通知未发布时静默跳过
 *  （不算失败），发布后自然纳入；历史年份用于让**历史回合**的费用重算不偏高。
 *  任何失败只记日志并保留旧数据 —— 计费口径退化到「上次成功的表 / 只认周末」，
 *  绝不因此中断任何估算。`force` = 手动刷新，跳过节流。 */
export function refreshHolidayCalendar(file: string, force = false): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  if (!force && cache.updatedAt > 0 && Date.now() - cache.updatedAt < REFRESH_EVERY_MS) return Promise.resolve();
  refreshInFlight = (async (): Promise<void> => {
    refreshing = true;
    const thisYear = new Date().getFullYear();
    const wanted: number[] = [];
    for (let y = thisYear - HISTORY_YEARS; y <= thisYear + 1; y += 1) wanted.push(y);
    const days: Record<string, boolean> = { ...cache.days };
    const years = new Set(cache.years);
    // 来源按「本年实际用到哪个源」聚合：混源时报 mixed 而不是最后一次覆盖值，
    // 否则界面会把「当年来自 holiday-cn、次年来自 timor」谎报成单一 timor。
    const sources = new Set<'holiday-cn' | 'timor'>();
    let got = 0;
    for (const year of wanted) {
      const r = await fetchYear(year);
      if (!r) continue;
      for (const [date, off] of Object.entries(r.days)) days[date] = off;
      years.add(year);
      sources.add(r.source);
      got += 1;
    }
    if (got === 0) {
      lastError = 'fetch failed';
      log.warn('usage', 'holiday calendar refresh failed, keeping previous data', {
        years: [...years].join(','),
        cachedDays: Object.keys(cache.days).length,
      });
      return;
    }
    const source: HolidayCalendarStatus['source'] =
      sources.size === 0 ? cache.source : sources.size === 1 ? [...sources][0]! : 'mixed';
    cache = { updatedAt: Date.now(), source, days, years: [...years] };
    lastError = undefined;
    try {
      await writeFileAsync(file, JSON.stringify(cache), 'utf8');
    } catch (err) {
      log.warn('usage', 'holiday calendar cache write failed', { file }, err);
    }
    log.info('usage', 'holiday calendar refreshed', { years: [...years].join(','), days: Object.keys(days).length, source });
  })()
    .catch((err) => {
      lastError = 'unexpected';
      log.warn('usage', 'holiday calendar refresh error, using weekend rule', undefined, err);
    })
    .finally(() => {
      refreshing = false;
      refreshInFlight = undefined;
    });
  return refreshInFlight;
}

/** 仅测试用：注入日历状态（不触网）。 */
export function __setHolidayCacheForTest(next: Partial<HolidayCacheFile> & { lastError?: string }): void {
  cache = {
    updatedAt: next.updatedAt ?? 0,
    source: next.source ?? 'cache',
    days: next.days ?? {},
    years: next.years ?? [],
  };
  lastError = next.lastError;
  refreshing = false;
  refreshInFlight = undefined;
}
