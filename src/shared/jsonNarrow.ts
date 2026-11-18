/**
 * jsonNarrow — 跨端纯 TypeScript JSON 动态值安全窄化原语。
 *
 * 收口全仓引擎适配器 / IR / 解码器中重复编写的 Record / 非空字符串 / 有限数字窄化函数，
 * 严守 R2 纯净性（零 Node / Electron / React / 平台全局依赖）。
 */

/** 纯平面对象判别（非 null、非数组；可窄化为键值字典）。 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 仅当入参为非 null 非数组对象时返回窄化后的字典，否则返回 `undefined`。 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isPlainRecord(value) ? value : undefined;
}

/** `isPlainRecord` 语义别名（与适配器内既有命名对齐）。 */
export const isRecord = isPlainRecord;

/** 非空字符串窄化（空串返回 `undefined`）。 */
export function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** `optStr` 语义别名。 */
export const str = optStr;

/** 剥除首尾空白后的非空字符串窄化。 */
export function trimmedStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 宽容字符串提取（非字符串回落 `''`，保留空串）。 */
export function strOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 有限数字窄化（排除 NaN / ±Infinity）。 */
export function optNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** `optNum` 语义别名。 */
export const num = optNum;

/** 有限数字提取（非数字 / NaN / ±Infinity 回落 `0`）。 */
export function numOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** 非负安全整数窄化。 */
export function optSafeNonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** 严格布尔窄化。 */
export function optBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}
