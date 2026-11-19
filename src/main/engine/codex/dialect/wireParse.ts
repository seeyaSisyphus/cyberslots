/**
 * codex/dialect/wireParse — codex NDJSON / rollout / direct-catalog 纯 JSON 解码边界。
 *
 * 将非 dialect 文件中的 `JSON.parse(...)` 收口到 dialect 目录，
 * 确保适配器、transport 与 metadata helper 不直接触碰 raw wire 解析。
 */

export type CodexRawJson = Record<string, unknown>;

export function parseCodexRpcLine(line: string): CodexRawJson | undefined {
  return JSON.parse(line) as CodexRawJson;
}

export function parseCodexJsonLineOrUndefined(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
}

export function parseCodexJsonRecordOrUndefined(line: string): CodexRawJson | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as CodexRawJson)
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseCodexDirectCatalogDoc(raw: string): unknown {
  return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw) as unknown;
}
