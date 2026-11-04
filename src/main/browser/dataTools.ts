/**
 * browser 数据工具（get_console / get_network / get_storage）的结果整形与脱敏
 * —— 从 BrowserService 搬出的叶子模块（契约 448）。
 *
 * 边界：本模块**只做纯整形**（切片 + 脱敏 + 截断 + JSON 序列化），入参是
 * `agentDebugSnapshot` / `agentStorageSnapshot` 的结构化快照与（includeBody 时）
 * 已取到的正文；采集/取体/落盘/日志/错误文案的接线在 `consoleTool.ts` /
 * `networkTool.ts` / `storageTool.ts` 三个工具叶子里（本模块不持有宿主）。
 * 零 electron、零 playwright、零 fs —— 可直接单测（不需要 Chrome）；
 * 唯一外部依赖是 `./policy` 的脱敏原语与 `BUDGET` 常量。
 *
 * 脱敏单一真源是 `./policy` 的 `redactUrlForTool` / `redactHeaders` /
 * `redactTextUrls` / `redactPostDataLike` / `truncate`：本模块只调用，不复制规则；
 * 正文长度口径统一走 `BUDGET.networkBodyMaxChars`。
 */

import type { WebConsoleEntry, WebNetworkEntry } from "@shared/webBrowser";
import type { MockRequestHit } from "./mockRouteSpec";

import {
  BUDGET,
  cutText,
  maskSensitiveInlineText,
  redactErrorEntry,
  redactHeaders,
  redactPostDataLike,
  redactTextUrls,
  redactUrlForTool,
  stripUrlSensitive,
  truncate,
} from "./policy";

/** 整形结果：`text` = 交给 agent 的 JSON 正文（可能再进落盘），`count` = 日志摘要用条目数。 */
export interface DataToolOutput {
  text: string;
  count: number;
}

/** includeBody 现取不到正文时的既有兜底文案（S4 换成分类码文案时同出口）。 */
export const NETWORK_BODY_UNAVAILABLE_TEXT =
  "request 已滑出 network 缓冲窗口或已被 Chromium 缓存淘汰，无法现取 body";

/** `agentDebugSnapshot` 中 console 部分的最小结构（多余字段忽略）。 */
export interface ConsoleBufferSnapshot {
  url: string;
  title: string;
  console: readonly WebConsoleEntry[];
}

/** `agentDebugSnapshot` 中 network 部分的最小结构（多余字段忽略）。 */
export interface NetworkBufferSnapshot {
  url: string;
  title: string;
  network: readonly WebNetworkEntry[];
}

/** `agentStorageSnapshot` 的最小结构（entries = [key, value, chars]）。 */
export interface StorageBufferSnapshot {
  origin: string;
  entries: ReadonlyArray<readonly [key: string, value: string, chars: number]>;
}

/** includeBody 时单条正文的取体结果：取到正文，或取不到的明确原因。
 *  `code` = `netBodyFetch` 失败码（日志摘要 `failures:{code:n}` 的唯一来源）。 */
export type NetworkBodyOutcome =
  | { body: string; base64Encoded: boolean }
  | { unavailable: string; code?: string };

/** 失败码计数（日志摘要用；未取体 → undefined，日志里不写空对象）。 */
export function countNetworkBodyFailures(
  bodies: ReadonlyMap<string, NetworkBodyOutcome> | null | undefined,
): Record<string, number> | undefined {
  if (!bodies) return undefined;
  const failures: Record<string, number> = {};
  for (const outcome of bodies.values()) {
    if ("code" in outcome && outcome.code) failures[outcome.code] = (failures[outcome.code] ?? 0) + 1;
  }
  // 全成功 / 宿主未回传失败码 → 不写空对象（日志里出现 failures:{} 会被误读成「零失败」）。
  return Object.keys(failures).length > 0 ? failures : undefined;
}

/** console/network 错误摘要共用出口：最近 20 条，逐条行内掩码 + URL 脱敏 + 限长。 */
export function formatErrorEntriesResult(
  snap: { url: string; title: string },
  entries: readonly string[],
): DataToolOutput {
  const redacted = entries.slice(-20).map((entry) => redactErrorEntry(entry));
  return {
    count: redacted.length,
    text: JSON.stringify(
      {
        url: stripUrlSensitive(snap.url),
        title: snap.title,
        count: redacted.length,
        entries: redacted,
      },
      null,
      2,
    ),
  };
}

/** console 缓冲 → agent JSON：取最近 limit 条；正文 URL 脱敏（full 档）+ 行内密钥掩码、
 *  source 脱敏。 */
export function formatConsoleResult(
  snap: ConsoleBufferSnapshot,
  limit: number,
): DataToolOutput {
  const entries = snap.console.slice(-limit).map((e) => ({
    id: e.id,
    level: e.level,
    text: redactTextUrls(maskSensitiveInlineText(e.text), "full"),
    source:
      typeof e.source === "string" ? redactUrlForTool(e.source) : undefined,
    ts: e.ts,
  }));
  return {
    count: entries.length,
    text: JSON.stringify(
      {
        url: redactUrlForTool(snap.url),
        title: snap.title,
        count: entries.length,
        entries,
      },
      null,
      2,
    ),
  };
}

const MOCK_HIT_MATCH_WINDOW_MS = 1_000;

export function mockHitForNetworkEntry(
  entry: Pick<WebNetworkEntry, "method" | "url" | "ts">,
  hits: readonly MockRequestHit[] | undefined,
  consumed?: Set<MockRequestHit>,
): MockRequestHit | undefined {
  let nearest: MockRequestHit | undefined;
  let nearestDelta = MOCK_HIT_MATCH_WINDOW_MS + 1;
  for (const hit of hits ?? []) {
    if (consumed?.has(hit)) continue;
    if (hit.method.toUpperCase() !== entry.method.toUpperCase() || hit.url !== entry.url) continue;
    const delta = Math.abs(hit.ts - entry.ts);
    if (delta <= MOCK_HIT_MATCH_WINDOW_MS && delta < nearestDelta) {
      nearest = hit;
      nearestDelta = delta;
    }
  }
  if (nearest) consumed?.add(nearest);
  return nearest;
}

/** network 缓冲 → agent JSON：取最近 limit 条；URL/头/postData 脱敏。
 *  `includeBody` 时逐条挂 `body`（base64 就地解码 + 行内密钥掩码 + URL 脱敏 + 按 BUDGET 截断）
 *  或 `bodyUnavailable`（取体失败/未提供的原因文案，统一走 redactErrorEntry 出口）。 */
export function formatNetworkResult(
  snap: NetworkBufferSnapshot,
  limit: number,
  includeBody: boolean,
  bodies?: ReadonlyMap<string, NetworkBodyOutcome> | null,
  mockHits?: readonly MockRequestHit[],
): DataToolOutput {
  const entries: Array<Record<string, unknown>> = [];
  const consumedHits = new Set<MockRequestHit>();
  for (const e of snap.network.slice(-limit)) {
    const entry: Record<string, unknown> = {
      id: e.id,
      method: e.method,
      url: redactUrlForTool(e.url),
      type: e.type,
      status: e.status,
      error: typeof e.error === "string" ? redactErrorEntry(e.error) : e.error,
      reqHeaders: redactHeaders(e.reqHeaders),
      resHeaders: redactHeaders(e.resHeaders),
      postData: redactPostDataLike(e.postData),
      bodyTruncated: e.bodyTruncated,
      ts: e.ts,
    };
    const mockHit = mockHitForNetworkEntry(e, mockHits, consumedHits);
    if (mockHit) {
      entry.mocked = true;
      entry.mockRuleId = mockHit.ruleId;
      entry.mockHitCount = mockHit.hitCount;
      entry.mockSequenceIndex = mockHit.stepIndex;
    }
    if (includeBody) {
      const outcome = bodies?.get(e.id);
      if (outcome && "body" in outcome) {
        const text = outcome.base64Encoded
          ? Buffer.from(outcome.body, "base64").toString("utf8")
          : outcome.body;
        // 脱敏必须**先于**截断：否则密钥/URL query 可能落在截断点之后被原样漏出；
        // bodyTruncated 仍按原文真实长度（脱敏会缩短正文，不能用脱敏后的长度判）。
        const redacted = redactTextUrls(
          maskSensitiveInlineText(cutText(text, BUDGET.networkBodyMaxChars * 4)),
          "full",
        );
        entry.body = truncate(redacted, BUDGET.networkBodyMaxChars);
        entry.bodyTruncated = text.length > BUDGET.networkBodyMaxChars;
      } else {
        entry.bodyUnavailable = redactErrorEntry(
          (outcome && "unavailable" in outcome && outcome.unavailable) || NETWORK_BODY_UNAVAILABLE_TEXT,
        );
      }
    }
    entries.push(entry);
  }
  return {
    count: entries.length,
    text: JSON.stringify(
      {
        url: redactUrlForTool(snap.url),
        title: snap.title,
        count: entries.length,
        entries,
      },
      null,
      2,
    ),
  };
}

/** localStorage 缓冲 → agent JSON：`values=false` 时不回传 value（只给 key/chars）。 */
export function formatStorageResult(
  snap: StorageBufferSnapshot,
  values: boolean,
): DataToolOutput {
  const entries = snap.entries.map(([key, value, chars]) => ({
    key,
    chars,
    ...(values ? { value } : {}),
  }));
  return {
    count: entries.length,
    text: JSON.stringify(
      { origin: snap.origin, count: entries.length, values, entries },
      null,
      2,
    ),
  };
}
