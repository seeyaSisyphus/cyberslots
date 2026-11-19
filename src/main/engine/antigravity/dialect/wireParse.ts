/**
 * antigravity/dialect/wireParse — Antigravity ACP / headless JSONL / catalog / warmup 纯解析边界。
 *
 * 将非 dialect 文件中的 `JSON.parse(...)` 与 raw-wire 对象断言收敛进 `dialect/`，
 * 保持 `antigravityProtocol.isRecord` 同源导出兼容，同时确保主适配层与子模块满足
 * `raw-wire-outside-dialect` 门禁。
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function agyRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function parseAgyJsonUnknown(raw: string): unknown {
  return JSON.parse(raw) as unknown;
}

export function parseAgyJsonRecord(raw: string): Record<string, unknown> {
  return JSON.parse(raw) as Record<string, unknown>;
}

/** 从 ACP request_permission rawInput 提取命令/描述摘要，收敛在 dialect 边界内。 */
export function extractAcpPermissionBody(rawInput: unknown): string | undefined {
  if (!isRecord(rawInput)) return undefined;
  for (const key of ['CommandLine', 'command', 'description'] as const) {
    const v = rawInput[key];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}
