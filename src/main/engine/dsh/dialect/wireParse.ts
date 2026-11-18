/**
 * dsh/dialect/wireParse — DSH WS / CLI / log-repair / host-registry / package.json 纯 JSON 解析边界。
 *
 * 将非 dialect 文件中的 `JSON.parse(...)` 收口进 `dialect/`，
 * 确保适配器、宿主与 helper 不直接裸解析 JSON，满足 `raw-wire-outside-dialect` 门禁。
 */

export function parseDshJsonUnknown(raw: string): unknown {
  return JSON.parse(raw) as unknown;
}

export function parseDshJsonTyped<T = unknown>(raw: string): T {
  return JSON.parse(raw) as T;
}
