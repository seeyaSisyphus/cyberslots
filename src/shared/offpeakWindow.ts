import type { OffpeakTimezone, OffpeakWindow } from './types';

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
