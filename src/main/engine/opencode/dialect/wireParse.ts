/**
 * opencode/dialect/wireParse — opencode HTTP JSON / SSE / 配置与恢复列表纯解码边界。
 *
 * 将非 dialect 文件中的 `JSON.parse(...)` / `isRecord(...)` 收口到 dialect 目录，
 * 确保主适配层与 host 传输层零 raw wire 直接解构，满足 `raw-wire-outside-dialect` 门禁。
 */

import { tokensOf } from '../opencodeFrames';
import type { OpencodeSseEvent } from '../OpencodeEventHub';

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseOpencodeJsonOrUndefined(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function parseOpencodeJsonStrict<T = unknown>(text: string): T {
  return JSON.parse(text) as T;
}

export function parseOpencodeConfigPayload(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

export function parseOpencodeCatalogJson(raw: string): Json {
  return JSON.parse(raw) as Json;
}

/** 白名单解码 `/api/model/default`：只取 `providerID` 与 `modelID`/`id`，严禁把 `settings`/`headers`（含 apiKey）带出 dialect。 */
export function parseOpencodeDefaultModel(
  raw: string,
): { providerID: string; modelID: string; slug: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const data = isRecord(parsed.data) ? parsed.data : undefined;
  if (!data) return undefined;
  const providerID = typeof data.providerID === 'string' ? data.providerID.trim() : '';
  const rawModelID =
    typeof data.modelID === 'string'
      ? data.modelID.trim()
      : typeof data.id === 'string'
        ? data.id.trim()
        : '';
  if (!providerID || !rawModelID) return undefined;
  const modelID = rawModelID.startsWith(`${providerID}/`)
    ? rawModelID.slice(providerID.length + 1)
    : rawModelID;
  if (!modelID) return undefined;
  return { providerID, modelID, slug: `${providerID}/${modelID}` };
}

export function parseOpencodePluginRegistryRows(raw: string): unknown[] | undefined {
  const body = JSON.parse(raw) as Json;
  return Array.isArray(body.data) ? (body.data as unknown[]) : undefined;
}

export function parseOpencodeSsePayload(data: string): OpencodeSseEvent | undefined {
  return JSON.parse(data) as OpencodeSseEvent;
}

export function parseOpencodeInjectContextIds(text: string): string[] {
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    return [];
  }
  const rows = Array.isArray(json)
    ? json
    : typeof json === 'object' && json !== null && !Array.isArray(json) && Array.isArray((json as Json).data)
      ? ((json as Json).data as unknown[])
      : [];
  return rows
    .map((r) => (typeof r === 'object' && r !== null && !Array.isArray(r) ? String((r as Json).id ?? '') : ''))
    .filter(Boolean);
}

export function parseOpencodePlainJsonObject(trimmed: string): Record<string, unknown> | 'invalid' {
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : 'invalid';
  } catch {
    return 'invalid';
  }
}

export type PiLikeTokens = ReturnType<typeof tokensOf>;

export type ResumeContextUsage =
  | { kind: 'hit'; tokens: PiLikeTokens; used: number }
  /** 遇到 completed 压缩：只认压缩边界之后的 assistant（本次不发帧）。 */
  | { kind: 'stopped-at-compaction' }
  /** 找到行但可用水位 <= 0（或列表为空）：不发帧。 */
  | { kind: 'none' };

export function pickResumeContextUsage(rows: readonly unknown[]): ResumeContextUsage {
  for (const raw of rows) {
    if (!isRecord(raw)) continue;
    const row: Json = raw;
    const type = String(row.type ?? '');
    // 压缩边界：最后一条 completed 压缩之后的 assistant 才是当前上下文。
    if (type === 'compaction') {
      if (String(row.status ?? '') === 'completed') return { kind: 'stopped-at-compaction' };
      continue;
    }
    if (type !== 'assistant') continue;
    const tokens = isRecord(row.tokens) ? row.tokens : undefined;
    if (!tokens) continue;
    const parsed = tokensOf(tokens);
    // 跳过夭折/未产出的 assistant（零输出），取更旧一条。
    if (parsed.output <= 0) continue;
    const used = parsed.input + parsed.output + parsed.reasoning + parsed.cacheRead + parsed.cacheWrite;
    if (used <= 0) return { kind: 'none' };
    return { kind: 'hit', tokens: parsed, used };
  }
  return { kind: 'none' };
}
