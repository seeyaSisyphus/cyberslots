/**
 * kimi/dialect/wireParse — Kimi KAP wire JSON / 对象结构解析边界。
 *
 * 将非 dialect 文件中的 `JSON.parse(...)` 与 raw-wire 对象断言收敛进 `dialect/`，
 * 保持 `kapCommon.asRecord` 同源导出兼容，同时确保主适配层与子路由满足
 * `raw-wire-outside-dialect` 门禁。
 */

export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function kapRecord(v: unknown): Record<string, unknown> | undefined {
  return asRecord(v);
}

export function kapRecordList(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== undefined);
}

export function parseKapJsonRecord(raw: string): Record<string, unknown> {
  return JSON.parse(raw) as Record<string, unknown>;
}

export function parseKapJsonValue(raw: string): unknown {
  return JSON.parse(raw) as unknown;
}
