/**
 * claude/dialect/wireParse — Claude Code NDJSON / auth / settings / MCP / transcript 纯 JSON 解析边界。
 *
 * 收口非 dialect 文件中的 `JSON.parse(...)`，确保适配器、路由与配置探测
 * 不直接裸读 wire / 配置文件 JSON，满足 `raw-wire-outside-dialect` 门禁。
 */

export function parseClaudeWireLine(line: string): Record<string, unknown> {
  return JSON.parse(line) as Record<string, unknown>;
}

export function parseClaudeUnknownLine(line: string): unknown {
  return JSON.parse(line) as unknown;
}

export function parseClaudeBomJson<T = unknown>(raw: string): T {
  return JSON.parse(raw.replace(/^\uFEFF/, '')) as T;
}

export function parseClaudePlainJson<T = unknown>(raw: string): T {
  return JSON.parse(raw) as T;
}

export function parseClaudeRecordOrUndefined(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseClaudeAuthJsonTail(text: string): { loggedIn?: boolean; authMethod?: string } | undefined {
  const jsonStart = text.indexOf('{');
  if (jsonStart < 0) return undefined;
  return JSON.parse(text.slice(jsonStart)) as { loggedIn?: boolean; authMethod?: string };
}
