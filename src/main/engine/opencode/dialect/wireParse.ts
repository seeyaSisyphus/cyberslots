/**
 * opencode/dialect/wireParse — opencode HTTP JSON / SSE / 配置与恢复列表纯解码边界。
 *
 * 将非 dialect 文件中的 `JSON.parse(...)` / `isRecord(...)` 收口到 dialect 目录，
 * 确保主适配层与 host 传输层零 raw wire 直接解构，满足 `raw-wire-outside-dialect` 门禁。
 */

import type { OpencodeIntegrationConnectionView, OpencodeIntegrationEntry } from '@shared/types';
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

export function parseSafeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function parseNeedsAuthStatus(raw: unknown): { message: string; url?: string } | undefined {
  if (!isRecord(raw) || raw.status !== 'needs_auth') return undefined;
  const message = typeof raw.message === 'string' ? raw.message : '';
  const url = parseSafeHttpUrl(raw.url);
  return { message, ...(url ? { url } : {}) };
}

/**
 * 白名单解码 `/api/integration`：只保留只读连接元数据（id/label/method/needsAuth），
 * 严禁复制 metadata、form 或任何潜在凭据字段。
 */
export function parseOpencodeIntegrationsJson(raw: string): OpencodeIntegrationEntry[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.data)
      ? parsed.data
      : undefined;
  if (!rows) return undefined;

  const out: OpencodeIntegrationEntry[] = [];
  for (const item of rows) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
    const methods = Array.isArray(item.methods) ? item.methods : [];
    const supportsOAuth = methods.some((m) => isRecord(m) && m.type === 'oauth');
    const rawConns = Array.isArray(item.connections) ? item.connections : [];
    const connections: OpencodeIntegrationConnectionView[] = [];
    for (const conn of rawConns) {
      if (!isRecord(conn)) continue;
      const needsAuth = parseNeedsAuthStatus(conn.status);
      if (conn.type === 'credential') {
        const cid = typeof conn.id === 'string' ? conn.id.trim() : '';
        if (!cid) continue;
        const method: 'key' | 'oauth' | 'external' =
          conn.method === 'oauth' || conn.method === 'external' || conn.method === 'key' ? conn.method : 'key';
        const label = typeof conn.label === 'string' && conn.label.trim() ? conn.label.trim() : cid;
        connections.push({ type: 'credential', id: cid, label, method, ...(needsAuth ? { needsAuth } : {}) });
      } else if (conn.type === 'env') {
        const envName = typeof conn.name === 'string' ? conn.name.trim() : '';
        if (!envName) continue;
        connections.push({ type: 'env', id: envName, label: envName, method: 'env', ...(needsAuth ? { needsAuth } : {}) });
      }
    }
    out.push({ id, name, ...(supportsOAuth ? { supportsOAuth: true } : {}), connections });
  }
  return out;
}

/**
 * 仅对持久化凭据连接（`type === 'credential'`）生成保序指纹（index 0 为激活凭据）。
 * 忽略 `env` 与 `needsAuth` 状态，避免瞬态网络/重认证状态触发无限重启。
 */
export function opencodeCredentialFingerprint(entries: readonly OpencodeIntegrationEntry[]): string {
  return entries
    .map((entry) => ({
      id: entry.id,
      creds: entry.connections.filter((c) => c.type === 'credential'),
    }))
    .filter((item) => item.creds.length > 0)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((item) => `${item.id}=${item.creds.map((c) => `${c.id}:${c.method}`).join(',')}`)
    .join('|');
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
