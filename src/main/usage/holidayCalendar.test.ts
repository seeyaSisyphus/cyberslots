/**
 * holidayCalendar 单测：缓存读写、两源解析、降级、状态投影。
 *
 * 网络一律不打：`fetch` 用桩替换，覆盖「主源可用 / 主源挂备用源兜 / 两源全挂」
 * 三条分支 —— 降级是常态分支（新年份通知未发布、断网都常见），必须可测。
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __setHolidayCacheForTest,
  holidayCalendar,
  holidayCalendarStatus,
  loadHolidayCalendar,
  refreshHolidayCalendar,
} from './holidayCalendar';

const THIS_YEAR = new Date().getFullYear();
const NEXT_YEAR = THIS_YEAR + 1;
/** 刷新会回溯的历史年数（与 holidayCalendar.ts 的 HISTORY_YEARS 同口径）：
 *  费用对历史回合逐条重算，库外年份的法定节假日会被按高峰计价，故必须回溯补齐。 */
const HISTORY_YEARS = 3;
const PREV_YEARS = [THIS_YEAR - 3, THIS_YEAR - 2, THIS_YEAR - 1];
/** 一次成功刷新覆盖的全部年份。 */
const ALL_YEARS = [...PREV_YEARS, THIS_YEAR, NEXT_YEAR];

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cs-holiday-'));
  file = join(dir, 'holiday-cn.json');
  __setHolidayCacheForTest({ days: {}, years: [], updatedAt: 0, source: 'none', lastError: undefined });
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

/** holiday-cn 主源响应。 */
function cnBody(year: number): string {
  return JSON.stringify({
    year,
    days: [
      { name: '国庆节', date: `${year}-10-01`, isOffDay: true },
      { name: '国庆节', date: `${year}-10-10`, isOffDay: false },
    ],
  });
}

/** timor 备用源响应（MM-DD 键）。 */
function timorBody(): string {
  return JSON.stringify({ code: 0, holiday: { '01-01': { holiday: true, name: '元旦' } } });
}

describe('loadHolidayCalendar', () => {
  it('读缓存：只收合法日期键，年份与来源透传', () => {
    writeFileSync(
      file,
      JSON.stringify({
        updatedAt: 123,
        source: 'holiday-cn',
        days: { '2026-10-01': true, '2026-10-10': false, bad: true, '2026-13-99': 'yes' },
        years: [2026, 'x'],
      }),
      'utf8',
    );
    const cal = loadHolidayCalendar(file);
    expect(cal.days).toEqual({ '2026-10-01': true, '2026-10-10': false });
    const st = holidayCalendarStatus();
    expect(st.years).toEqual([{ year: 2026, offDays: 1, workDays: 1 }]);
    expect(st.updatedAt).toBe(123);
    expect(st.source).toBe('holiday-cn');
  });

  it('缓存缺失/损坏不抛：按空表起步（只认周末），状态标记当年未就绪', () => {
    expect(loadHolidayCalendar(join(dir, 'nope.json')).days).toEqual({});
    writeFileSync(file, '{ not json', 'utf8');
    expect(loadHolidayCalendar(file).days).toEqual({});
    expect(holidayCalendarStatus().currentYearReady).toBe(false);
    expect(holidayCalendarStatus().source).toBe('none');
  });
});

describe('refreshHolidayCalendar', () => {
  it('主源可用：历史 3 年 + 当年 + 次年一次拉齐并落盘', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(String(url));
      const year = Number(String(url).match(/(\d{4})\.json$/)?.[1] ?? 0);
      return { ok: true, json: async () => JSON.parse(cnBody(year)) };
    });
    await refreshHolidayCalendar(file, true);
    // 回溯补齐历史年：费用对历史回合逐条重算，库外年份会被按高峰计价。
    expect(calls.filter((u) => u.includes('holiday-cn')).length).toBe(ALL_YEARS.length);
    const expected: Record<string, boolean> = {};
    for (const y of ALL_YEARS) {
      expected[`${y}-10-01`] = true;
      expected[`${y}-10-10`] = false;
    }
    expect(holidayCalendar().days).toEqual(expected);
    const st = holidayCalendarStatus();
    expect(st.source).toBe('holiday-cn');
    expect(st.currentYearReady).toBe(true);
    expect(st.years.map((y) => y.year)).toEqual(ALL_YEARS);
    expect(st.missingYears).toEqual([]); // 历史年份已补齐
    // 落盘可被下次启动读回（换年不清旧年）
    expect(JSON.parse(readFileSync(file, 'utf8')).years).toEqual(ALL_YEARS);
  });

  it('只回收到当年（历史年拉取失败）→ missingYears 如实报缺口', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url);
      const year = Number(u.match(/(\d{4})\.json$/)?.[1] ?? 0);
      // 历史年份一律失败；当年与次年正常
      if (year < THIS_YEAR) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, json: async () => JSON.parse(cnBody(year)) };
    });
    await refreshHolidayCalendar(file, true);
    const st = holidayCalendarStatus();
    expect(st.currentYearReady).toBe(true);
    expect(st.years.map((y) => y.year)).toEqual([THIS_YEAR, NEXT_YEAR]);
    // 缺口必须显式透出（UI 据此出黄标：历史回合费用偏高）
    expect(st.missingYears).toEqual(PREV_YEARS);
  });

  it('主源挂 → 备用源兜底（source 如实标 timor）', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).includes('holiday-cn')) throw new Error('network down');
      return { ok: true, json: async () => JSON.parse(timorBody()) };
    });
    await refreshHolidayCalendar(file, true);
    const st = holidayCalendarStatus();
    expect(st.source).toBe('timor');
    expect(st.currentYearReady).toBe(true);
    expect(holidayCalendar().days[`${THIS_YEAR}-01-01`]).toBe(true);
  });

  it('两源混用（当年主源、其余备用源）→ source 报 mixed 而非最后一次覆盖值', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url);
      const year = Number(u.match(/(\d{4})\.json$/)?.[1] ?? 0);
      if (year === THIS_YEAR) {
        return u.includes('holiday-cn')
          ? { ok: true, json: async () => JSON.parse(cnBody(year)) }
          : { ok: true, json: async () => JSON.parse(timorBody()) };
      }
      // 其余年份主源挂 → 走备用源
      if (u.includes('holiday-cn')) throw new Error('down');
      return { ok: true, json: async () => JSON.parse(timorBody()) };
    });
    await refreshHolidayCalendar(file, true);
    // 混源必须报 mixed：报单一源会把「当年来自 holiday-cn」谎报成 timor
    expect(holidayCalendarStatus().source).toBe('mixed');
  });

  it('两源全挂：保留旧数据、置 lastError、状态标当年未就绪（不抛不阻断）', async () => {
    __setHolidayCacheForTest({
      days: { '2020-01-01': true },
      years: [2020],
      updatedAt: 1,
      source: 'holiday-cn',
    });
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline');
    });
    await expect(refreshHolidayCalendar(file, true)).resolves.toBeUndefined();
    const st = holidayCalendarStatus();
    expect(holidayCalendar().days).toEqual({ '2020-01-01': true }); // 旧数据仍在
    expect(st.lastError).toBe('fetch failed');
    expect(st.currentYearReady).toBe(false);
    expect(st.refreshing).toBe(false);
  });

  it('非 2xx 与畸形响应都算失败（不写入半截数据）', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 404, json: async () => ({}) }));
    await refreshHolidayCalendar(file, true);
    expect(holidayCalendar().days).toEqual({});
    expect(holidayCalendarStatus().currentYearReady).toBe(false);
  });

  it('节流：7 天内非强制刷新直接返回，不发请求', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      calls += 1;
      const year = Number(String(url).match(/(\d{4})\.json$/)?.[1] ?? 0);
      return { ok: true, json: async () => JSON.parse(cnBody(year)) };
    });
    __setHolidayCacheForTest({ days: { '2026-01-01': true }, years: [2026], updatedAt: Date.now(), source: 'holiday-cn' });
    await refreshHolidayCalendar(file, false);
    expect(calls).toBe(0);
    // force 绕过节流：全部目标年份各一次
    await refreshHolidayCalendar(file, true);
    expect(calls).toBe(ALL_YEARS.length);
  });

  it('次年通知未发布（源只返回当年与历史年）：只收有数据的年份，空年份静默跳过不算失败', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url);
      // 主源对次年返回「没有该年份的 days」，备用源同样无数据
      if (u.includes('holiday-cn')) {
        const year = Number(u.match(/(\d{4})\.json$/)?.[1] ?? 0);
        return { ok: true, json: async () => (year === NEXT_YEAR ? { year, days: [] } : JSON.parse(cnBody(year))) };
      }
      return { ok: true, json: async () => ({ code: -1 }) };
    });
    await refreshHolidayCalendar(file, true);
    const st = holidayCalendarStatus();
    expect(st.years.map((y) => y.year)).toEqual([...PREV_YEARS, THIS_YEAR]);
    expect(st.currentYearReady).toBe(true);
    expect(st.lastError).toBeUndefined();
  });
});

describe('状态投影的诚实性（防「years 在册但 days 为空」谎报）', () => {
  it('days 为空但 years 含当年 → currentYearReady 必须为 false', () => {
    writeFileSync(file, JSON.stringify({ updatedAt: Date.now(), source: 'holiday-cn', days: {}, years: [THIS_YEAR] }), 'utf8');
    loadHolidayCalendar(file);
    const st = holidayCalendarStatus();
    // 若为 true，界面会显示「已收录」并把降级黄标压掉，而计费实际已退化为只认周末。
    expect(st.currentYearReady).toBe(false);
    expect(st.years).toEqual([]); // 空年份不入册
  });

  it('days 键全非法（被过滤）+ years 在册 → 同样不得谎报', () => {
    writeFileSync(
      file,
      JSON.stringify({ updatedAt: Date.now(), source: 'holiday-cn', days: { '2026-13-99': true, '2026-02-30': true }, years: [THIS_YEAR] }),
      'utf8',
    );
    loadHolidayCalendar(file);
    const st = holidayCalendarStatus();
    expect(Object.keys(holidayCalendar().days)).toEqual([]); // 非法日期全被剔除
    expect(st.currentYearReady).toBe(false);
  });

  it('当年有数据 → currentYearReady 为 true，且历史缺口如实列出', () => {
    writeFileSync(file, JSON.stringify({ updatedAt: Date.now(), source: 'holiday-cn', days: { [`${THIS_YEAR}-10-01`]: true }, years: [THIS_YEAR] }), 'utf8');
    loadHolidayCalendar(file);
    const st = holidayCalendarStatus();
    expect(st.currentYearReady).toBe(true);
    expect(st.missingYears).toEqual(PREV_YEARS);
  });
});

describe('非法日期过滤（防虚增计数）', () => {
  it('2026-13-99 / 2026-02-30 / 2026-00-00 一律剔除，合法日期保留', () => {
    writeFileSync(
      file,
      JSON.stringify({
        updatedAt: Date.now(),
        source: 'holiday-cn',
        days: { '2026-13-99': true, '2026-02-30': true, '2026-00-00': true, '2026-99-01': true, '2026-10-01': true, '2026-10-10': false },
        years: [2026],
      }),
      'utf8',
    );
    loadHolidayCalendar(file);
    expect(holidayCalendar().days).toEqual({ '2026-10-01': true, '2026-10-10': false });
    // 闰日必须放行（2028-02-29 是真实日期）
    writeFileSync(file, JSON.stringify({ updatedAt: 1, source: 'cache', days: { '2028-02-29': true }, years: [2028] }), 'utf8');
    loadHolidayCalendar(file);
    expect(holidayCalendar().days).toEqual({ '2028-02-29': true });
  });
});
