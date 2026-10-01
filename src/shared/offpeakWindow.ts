import type { HolidayCalendar, OffpeakTimezone, OffpeakWindow } from './types';

/** 北京时区相对 UTC 的小时偏移。 */
export const BEIJING_UTC_OFFSET = 8;

const norm = (hour: number): number => ((hour % 24) + 24) % 24;

/** 单边小时按时区偏移换算（0–24，允许 24 表示次日零点）。
 *  偏移为 0 时保留 24（UTC 原样往返）；跨时区换算时 24 归一为次日 0 点。 */
export function shiftWindowHour(hour: number, delta: number): number {
  if (delta === 0) return hour;
  return norm(hour + delta);
}

/** 编辑/展示时区 → UTC 存储。 */
export function windowToUtc(w: OffpeakWindow, timezone: OffpeakTimezone): OffpeakWindow {
  const delta = timezone === 'beijing' ? -BEIJING_UTC_OFFSET : 0;
  return { start: shiftWindowHour(w.start, delta), end: shiftWindowHour(w.end, delta) };
}

/** UTC 存储 → 编辑/展示时区。 */
export function windowToDisplay(w: OffpeakWindow, timezone: OffpeakTimezone): OffpeakWindow {
  const delta = timezone === 'beijing' ? BEIJING_UTC_OFFSET : 0;
  return { start: shiftWindowHour(w.start, delta), end: shiftWindowHour(w.end, delta) };
}

// ------------------------------------------------- 非工作日（法定工作日口径）

/** 时区偏移（小时）：beijing = UTC+8，utc = 0。 */
const tzOffset = (timezone: OffpeakTimezone | undefined): number => (timezone === 'beijing' ? BEIJING_UTC_OFFSET : 0);

/** 时刻在给定时区下的本地日键 `YYYY-MM-DD` 与星期（0 = 周日）。
 *
 *  **为什么不能用 `getUTCDay()`**：DeepSeek 内置窗口恰好落在 UTC 同日
 *  （北京 09–18 = UTC 01–10）看不出问题，但用户自定义窗口如「北京 22–6」
 *  = UTC 14–22 时，周一 00:00–06:00 那一段在 UTC 仍属周日 —— 按 UTC 判星期
 *  会把周一凌晨误判成周末、错误地给谷价。 */
export function localDayKey(ts: number, timezone?: OffpeakTimezone): { key: string; weekday: number } {
  const shifted = new Date(ts + tzOffset(timezone) * 3_600_000);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth() + 1;
  const d = shifted.getUTCDate();
  return {
    key: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
    weekday: shifted.getUTCDay(),
  };
}

/** 该时刻是否为**非工作日**（法定工作日口径：周末休、法定节假日休、调休补班日上班）。
 *
 *  判定顺序：日历例外表命中即以其为准（`true` = 放假、`false` = 补班），
 *  未命中回退周末规则。`calendar` 缺失 = 只认周末（降级态，绝不当成工作日高峰）。 */
export function isNonWorkday(ts: number, timezone?: OffpeakTimezone, calendar?: HolidayCalendar): boolean {
  const { key, weekday } = localDayKey(ts, timezone);
  const override = calendar?.days?.[key];
  if (typeof override === 'boolean') return override;
  return weekday === 0 || weekday === 6;
}

/** UTC 小时是否命中任一窗口；start > end = 跨午夜环绕（如 22→6）。 */
export function inWindow(hourUtc: number, windows: readonly OffpeakWindow[]): boolean {
  return windows.some((w) =>
    w.start <= w.end ? hourUtc >= w.start && hourUtc < w.end : hourUtc >= w.start || hourUtc < w.end,
  );
}

/** 错峰档的时段判定（双端唯一真源：主进程计费与设置页说明同口径）。
 *
 *  - `workdaysOnly` 关闭（存量条目缺省）：windows 覆盖一周七天，旧行为不变；
 *  - `workdaysOnly` 开启：非工作日**全天谷价**（不受 windows 约束），
 *    工作日才按 windows 判 —— 即 windows 语义收窄为「工作日内的谷价时段」。
 *
 *  windows 数值恒为 UTC 绝对时刻，故窗口比较直接用 UTC 小时；
 *  「哪一天」则按 timezone 的本地日切分（见 localDayKey）。 */
export function inOffpeakAt(
  offpeak: { windows: readonly OffpeakWindow[]; timezone?: OffpeakTimezone; workdaysOnly?: boolean },
  ts: number,
  calendar?: HolidayCalendar,
): boolean {
  if (offpeak.workdaysOnly && isNonWorkday(ts, offpeak.timezone, calendar)) return true;
  return inWindow(new Date(ts).getUTCHours(), offpeak.windows);
}
