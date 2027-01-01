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
import { cutDetachedText, cutText, detachDisplayText } from "@shared/text";
import { L, truncateMain } from "../i18n";
import {
  computeDebugFilterHash,
  CONSOLE_PROJECTABLE_FIELD_SET,
  NETWORK_PROJECTABLE_FIELD_SET,
  normalizeProjectionOrigin,
  projectRecordFields,
  resolveAllowedProjectionFields,
  sliceDebugWindow,
  truncateUtf8BytesDetached,
  type DebugCursorErrorReason,
  type DebugWindowCursorBinding,
} from "../util/debugWindowProjection";
import { isAboutBlankUrl, isPreviousDocument } from "../util/documentEvidence";
import { shapeOf } from "@shared/webBrowser";
import {
  classifyConsoleEntrySource,
  classifyNetworkInitiator,
  matchesSourceFilter,
  summarizeSourceKinds,
  type SourceFilter,
  type SourceKind,
} from "./consoleSourceKind";
import type { MockRequestHit } from "./mockRouteSpec";

import { maskSensitiveInlineText } from "@shared/sensitiveText";
import { redactTextUrls, redactUrlForTool, stripUrlSensitive } from "../util/urlRedact";
import { BUDGET } from "./budget";
import {
  redactErrorEntry,
  redactHeaders,
  redactPostDataLike,
} from "./policyRedaction";

/** 整形结果：`text` = 交给 agent 的 JSON 正文（可能再进落盘），`count` = 日志摘要用条目数。 */
export interface DataToolOutput {
  text: string;
  count: number;
  cursorError?: DebugCursorErrorReason;
}

/** includeBody 现取不到正文时的兜底文案（S4 换成分类码文案时同出口）。 */
export function networkBodyUnavailableText(): string {
  return L(
    "request 已滑出 network 缓冲窗口或已被 Chromium 缓存淘汰，无法现取 body",
    "Request rolled out of the network buffer or was evicted from Chromium cache; body unavailable",
  );
}

/** `agentDebugSnapshot` 中 console 部分的最小结构（多余字段忽略）。 */
export interface ConsoleBufferSnapshot {
  url: string;
  title: string;
  navigationId?: number;
  console: readonly WebConsoleEntry[];
  consoleLogEvictedSeq?: number;
  consoleBufferCap?: number;
}

/** 单条网络请求的分阶段耗时与协议/优先级摘要（与 shared WebNetworkEntry 解耦）。 */
export interface NetworkRequestTiming {
  dnsMs?: number;
  tcpMs?: number;
  tlsMs?: number;
  waitTtfbMs?: number;
  downloadMs?: number;
  totalMs?: number;
  protocol?: string;
  priority?: string;
  encodedDataLength?: number;
}

/** `agentDebugSnapshot` 中 network 部分的最小结构（多余字段忽略）。 */
export interface NetworkBufferSnapshot {
  url: string;
  title: string;
  navigationId?: number;
  network: readonly WebNetworkEntry[];
  timings?: Record<string, NetworkRequestTiming>;
  netEvictedSeq?: number;
  networkBufferCap?: number;
  /** 跨域过滤前原始缓冲首条 ID（避免过滤后误标 earliestRetainedId）。 */
  bufferEarliestId?: string;
}

/** `agentStorageSnapshot` 的最小结构（entries = [key, value, chars]）。 */
export interface StorageBufferSnapshot {
  origin: string;
  entries: ReadonlyArray<readonly [key: string, value: string, chars: number]>;
  databases?: ReadonlyArray<{
    name: string;
    version: number;
    stores: ReadonlyArray<{ name: string; keyPath: string | null; autoIncrement: boolean; indexes: string[] }>;
  }>;
  storageType?: string;
  scanned?: number;
  returned?: number;
  hasMore?: boolean;
  truncated?: boolean;
  errors?: string[];
}

/** includeBody 时单条正文的取体结果：取到正文，或取不到的明确原因。
 *  `code` = `netBodyFetch` 失败码（日志摘要 `failures:{code:n}` 的唯一来源）。 */
export type NetworkBodyOutcome =
  | {
      body: string;
      base64Encoded: boolean;
      truncated?: boolean;
      wsFrameCount?: number;
      wsCapturedFrameCount?: number;
      wsTruncated?: boolean;
    }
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

/** console/network 错误条目（带可选时间戳与元数据）。 */
export interface ErrorEntryInput {
  seq?: number;
  text: string;
  ts?: number;
  method?: string;
  url?: string;
  status?: number | string;
  navigationId?: number;
  source?: string;
  initiatorType?: string;
  initiatorUrl?: string;
}

export interface ErrorEntriesFilter {
  since?: number;
  methodExclude?: readonly string[];
  urlPattern?: string;
  source?: SourceFilter;
  includePreviousDocument?: boolean;
  pageId?: string;
  documentUrl?: string;
  contentHash?: string;
}

export interface ConsoleFilter {
  since?: number;
  level?: string;
  source?: SourceFilter;
  includePreviousDocument?: boolean;
  pageId?: string;
  sessionId?: string;
  fields?: readonly string[];
  cursor?: string;
  documentUrl?: string;
  contentHash?: string;
}

export interface NetworkFilter {
  since?: number;
  method?: string;
  urlPattern?: string;
  requestId?: string;
  source?: SourceFilter;
  resourceTypes?: readonly string[];
  includePreviousDocument?: boolean;
  currentNavigationId?: number;
}

export function buildConsoleCursorBinding(
  snap: { url: string; navigationId?: number },
  filter?: ConsoleFilter,
): DebugWindowCursorBinding {
  return {
    sessionId: filter?.sessionId ?? "",
    pageId: filter?.pageId ?? "",
    navigationId: snap.navigationId ?? 0,
    origin: normalizeProjectionOrigin(snap.url),
    filterHash: computeDebugFilterHash({
      kind: "console",
      since: filter?.since,
      level: typeof filter?.level === "string" ? filter.level.trim().toLowerCase() : undefined,
      source: filter?.source,
      includePreviousDocument: filter?.includePreviousDocument === true,
    }),
  };
}

export function buildNetworkCursorBinding(
  snap: { url: string; navigationId?: number },
  filter?: NetworkFilter,
  ctx?: { sessionId?: string; pageId?: string },
): DebugWindowCursorBinding {
  return {
    sessionId: ctx?.sessionId ?? "",
    pageId: ctx?.pageId ?? "",
    navigationId: snap.navigationId ?? 0,
    origin: normalizeProjectionOrigin(snap.url),
    filterHash: computeDebugFilterHash({
      kind: "network",
      since: filter?.since,
      method: typeof filter?.method === "string" ? filter.method.trim().toUpperCase() : undefined,
      urlPattern: filter?.urlPattern?.trim(),
      requestId: filter?.requestId?.trim(),
      source: filter?.source,
      resourceTypes: filter?.resourceTypes?.map((t) => t.trim().toLowerCase()).sort(),
      includePreviousDocument: filter?.includePreviousDocument === true,
    }),
  };
}

function navigationFields(entry: { navigationId?: number }, currentNavigationId: number | undefined): Record<string, unknown> {
  return {
    ...(entry.navigationId !== undefined ? { navigationId: entry.navigationId } : {}),
    ...(isPreviousDocument(entry, currentNavigationId) ? { fromPreviousDocument: true } : {}),
  };
}

function matchGlob(hay: string, normPattern: string): boolean {
  const segs = normPattern.split("*");
  if (segs.length === 1) return hay.includes(normPattern);
  const first = segs[0]!;
  if (first && !hay.startsWith(first)) return false;
  let pos = first.length;
  const lastIdx = segs.length - 1;
  for (let i = 1; i < lastIdx; i++) {
    const seg = segs[i]!;
    if (!seg) continue;
    const idx = hay.indexOf(seg, pos);
    if (idx < 0) return false;
    pos = idx + seg.length;
  }
  const last = segs[lastIdx]!;
  return !last || (hay.endsWith(last) && hay.length - last.length >= pos);
}

function matchSimplePattern(text: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase().replace(/\*+/g, "*");
  if (!p) return true;
  const hay = text.toLowerCase();
  if (matchGlob(hay, p)) return true;
  if (p.startsWith("/")) {
    try {
      const u = new URL(text);
      if (matchGlob((u.pathname + u.search).toLowerCase(), p)) return true;
    } catch {
      /* 非完整 URL，跳过 path 提取 */
    }
  }
  return false;
}

/** console/network 错误摘要共用出口：过滤后最近 20 条，逐条行内掩码 + URL 脱敏 + 限长。 */
export function formatErrorEntriesResult(
  snap: { url: string; title: string; navigationId?: number },
  entries: ReadonlyArray<string | ErrorEntryInput>,
  filter?: ErrorEntriesFilter,
): DataToolOutput {
  const normalized: ErrorEntryInput[] = entries.map((e) =>
    typeof e === "string" ? { text: e } : e,
  );
  const excludeSet = filter?.methodExclude?.length
    ? new Set(filter.methodExclude.map((m) => m.trim().toUpperCase()).filter(Boolean))
    : undefined;
  let legacyOmitted = 0;
  let previousDocumentOmittedCount = 0;
  const classifyErrorKind = (item: ErrorEntryInput): SourceKind => {
    if (item.initiatorType || item.initiatorUrl) {
      return classifyNetworkInitiator({ type: item.initiatorType, url: item.initiatorUrl }, snap.url).initiatorSourceKind;
    }
    return classifyConsoleEntrySource({ source: item.source, text: item.text }, snap.url);
  };
  const filtered = normalized.filter((item) => {
    if (typeof filter?.since === "number" && Number.isFinite(filter.since)) {
      if (typeof item.ts !== "number") {
        legacyOmitted++;
        return false;
      }
      if (item.ts < filter.since) return false;
    }
    if (excludeSet) {
      const m = (item.method ?? item.text.split(/\s+/, 1)[0] ?? "").toUpperCase();
      if (m && excludeSet.has(m)) return false;
    }
    if (filter?.urlPattern) {
      const target = item.url ? stripUrlSensitive(item.url) : redactErrorEntry(item.text);
      if (!matchSimplePattern(target, filter.urlPattern)) return false;
    }
    if (filter?.source && filter.source !== "all" && !matchesSourceFilter(classifyErrorKind(item), filter.source)) {
      return false;
    }
    if (filter?.includePreviousDocument === false && isPreviousDocument(item, snap.navigationId)) {
      previousDocumentOmittedCount++;
      return false;
    }
    return true;
  });
  const total = filtered.length;
  const sliced = filtered.slice(-20);
  const kinds = sliced.map(classifyErrorKind);
  const hasExplicitSource = sliced.some(
    (e) => e.source !== undefined || e.initiatorType !== undefined || e.initiatorUrl !== undefined,
  );
  const sourceSummary = hasExplicitSource ? summarizeSourceKinds(kinds) : undefined;
  const redacted = sliced.map((entry) => redactErrorEntry(entry.text));
  const hasAnyTs = sliced.some((e) => typeof e.ts === "number");
  const errorEntries = sliced.map((e, i) => ({
    text: redacted[i]!,
    ts: typeof e.ts === "number" ? e.ts : 0,
    sourceKind: kinds[i] ?? "unknown",
    navigationId: e.navigationId ?? snap.navigationId ?? 0,
    fromPreviousDocument: isPreviousDocument(e, snap.navigationId),
  }));
  // 旧 items 仅恢复原有条件字段；entryDetails 才提供统一、完整的现代投影。
  const legacyItems = sliced.map((e, i) => ({
    text: redacted[i]!,
    ...(typeof e.ts === "number" ? { ts: e.ts } : {}),
    ...(e.source !== undefined || e.initiatorType !== undefined || e.initiatorUrl !== undefined
      ? { sourceKind: kinds[i] }
      : {}),
    ...navigationFields(e, snap.navigationId),
  }));
  const omitted = total - errorEntries.length;
  const maxTs = sliced.reduce((acc, e) => (typeof e.ts === "number" && e.ts > acc ? e.ts : acc), 0);
  return {
    count: errorEntries.length,
    text: JSON.stringify(
      {
        ...(filter?.pageId ? { pageId: filter.pageId } : {}),
        url: stripUrlSensitive(snap.url),
        ...(filter?.documentUrl && isAboutBlankUrl(snap.url)
          ? {
              documentUrl: filter.documentUrl,
              ...(filter.contentHash ? { contentHash: filter.contentHash } : {}),
            }
          : {}),
        title: maskSensitiveInlineText(redactTextUrls(snap.title, "error")),
        ...(snap.navigationId !== undefined ? { navigationId: snap.navigationId } : {}),
        ...(previousDocumentOmittedCount > 0
          ? {
              evidenceWarnings: [
                L(
                  `已隐藏 ${previousDocumentOmittedCount} 条上一文档错误；includePreviousDocument=true 可回看历史证据。`,
                  `Hid ${previousDocumentOmittedCount} error(s) from previous document; pass includePreviousDocument=true to inspect prior evidence.`,
                ),
              ],
              previousDocumentOmittedCount,
            }
          : {}),
        count: errorEntries.length,
        total,
        returned: errorEntries.length,
        omitted,
        truncated: omitted > 0,
        ...(sourceSummary && Object.keys(sourceSummary).length > 0 ? { sourceSummary } : {}),
        entries: redacted,
        entryDetails: errorEntries,
        ...(hasAnyTs ? { items: legacyItems } : {}),
        ...(hasAnyTs ? { nextSince: maxTs > 0 ? maxTs : Date.now() } : {}),
        ...(legacyOmitted > 0 ? { legacyOmitted } : {}),
      },
      null,
      2,
    ),
  };
}

function redactConsoleSource(raw: string): string {
  const m = /^(https?:\/\/[^/]+\/.*):(\d+(?::\d+)?)$/.exec(raw);
  if (m) {
    const base = m[1]!;
    const suffix = m[2]!;
    // 仅当末尾确实为 :line:col，或 base 本身不含 ?query / #hash（路径级 :line）时拆出位置后缀，防止 ?token=abc:123 绕过脱敏
    if (suffix.includes(":") || (!base.includes("?") && !base.includes("#"))) {
      return `${redactUrlForTool(base)}:${suffix}`;
    }
  }
  return redactUrlForTool(raw);
}

/** console 缓冲 → agent JSON：按 since/level 过滤后取最近 limit 条；正文 URL 脱敏（full 档）+ 行内密钥掩码、
 *  source 脱敏。 */
export function formatConsoleResult(
  snap: ConsoleBufferSnapshot,
  limit: number,
  filter?: ConsoleFilter,
): DataToolOutput {
  const levelFilter = typeof filter?.level === "string" && filter.level.trim() ? filter.level.trim().toLowerCase() : undefined;
  let previousDocumentOmittedCount = 0;
  const filtered = snap.console.filter((e) => {
    const navEntry = e as typeof e & { navigationId?: number; mappedSource?: string };
    if (typeof filter?.since === "number" && Number.isFinite(filter.since) && e.ts < filter.since) return false;
    if (levelFilter && e.level.toLowerCase() !== levelFilter) return false;
    if (
      filter?.source &&
      filter.source !== "all" &&
      !matchesSourceFilter(classifyConsoleEntrySource({ source: e.source, mappedSource: navEntry.mappedSource, text: e.text }, snap.url), filter.source)
    ) {
      return false;
    }
    if (filter?.includePreviousDocument === false && isPreviousDocument(navEntry, snap.navigationId)) {
      previousDocumentOmittedCount++;
      return false;
    }
    return true;
  });
  const binding = buildConsoleCursorBinding(snap, filter);
  const windowSlice = sliceDebugWindow(filtered, {
    limit,
    cursor: filter?.cursor,
    binding,
  });
  if (!windowSlice.ok) {
    return {
      count: 0,
      cursorError: windowSlice.reason,
      text: JSON.stringify({
        ok: false,
        errorCode: "INVALID_CURSOR",
        reason: windowSlice.reason,
        error:
          windowSlice.reason === "cursor-context-mismatch"
            ? L(
                "cursor 与当前会话/页面/导航文档/源站或过滤条件不匹配，请不带 cursor 重新查询",
                "cursor does not match current session/page/navigation/origin/filter; re-query without cursor",
              )
            : L("cursor 格式无效，请不带 cursor 重新查询", "Malformed cursor; re-query without cursor"),
      }),
    };
  }
  const { fields: allowedFields } = resolveAllowedProjectionFields(
    filter?.fields,
    CONSOLE_PROJECTABLE_FIELD_SET,
  );
  const kinds: SourceKind[] = [];
  const total = windowSlice.total;
  const maxTs = windowSlice.items.reduce((acc, e) => (e.ts > acc ? e.ts : acc), 0);
  const entries = windowSlice.items.map((e) => {
    const ext = e as typeof e & { mappedSource?: string; mappedStack?: string[]; navigationId?: number };
    const sourceKind = classifyConsoleEntrySource(
      { source: e.source, mappedSource: ext.mappedSource, text: e.text },
      snap.url,
    );
    kinds.push(sourceKind);
    const fullEntry: Record<string, unknown> = {
      id: e.id,
      ...navigationFields(ext, snap.navigationId),
      level: e.level,
      text: detachDisplayText(maskSensitiveInlineText(redactTextUrls(e.text, "full"))),
      source:
        typeof e.source === "string" ? redactConsoleSource(e.source) : undefined,
      sourceKind,
      ...(ext.mappedSource
        ? { mappedSource: detachDisplayText(maskSensitiveInlineText(redactTextUrls(ext.mappedSource, "full"))) }
        : {}),
      ...(ext.mappedStack?.length
        ? { mappedStack: ext.mappedStack.map((s) => detachDisplayText(maskSensitiveInlineText(redactTextUrls(s, "full")))) }
        : {}),
      ts: e.ts,
    };
    return projectRecordFields(fullEntry, allowedFields);
  });
  const sourceSummary = summarizeSourceKinds(kinds);
  const omitted = windowSlice.omitted;
  return {
    count: entries.length,
    text: JSON.stringify(
      {
        ...(filter?.pageId ? { pageId: filter.pageId } : {}),
        url: redactUrlForTool(snap.url),
        ...(filter?.documentUrl && isAboutBlankUrl(snap.url)
          ? {
              documentUrl: filter.documentUrl,
              ...(filter.contentHash ? { contentHash: filter.contentHash } : {}),
            }
          : {}),
        title: maskSensitiveInlineText(redactTextUrls(snap.title, "full")),
        ...(snap.navigationId !== undefined ? { navigationId: snap.navigationId } : {}),
        ...(previousDocumentOmittedCount > 0 || (snap.consoleLogEvictedSeq ?? 0) > 0
          ? {
              evidenceWarnings: [
                ...(previousDocumentOmittedCount > 0
                  ? [
                      L(
                        `已隐藏 ${previousDocumentOmittedCount} 条上一文档日志；includePreviousDocument=true 可回看历史证据。`,
                        `Hid ${previousDocumentOmittedCount} log entry/entries from previous document; pass includePreviousDocument=true to inspect prior evidence.`,
                      ),
                    ]
                  : []),
                ...((snap.consoleLogEvictedSeq ?? 0) > 0
                  ? [
                      L(
                        `console 环形缓冲已达上限（${snap.consoleBufferCap ?? 300} 条），已淘汰最早的 ${snap.consoleLogEvictedSeq} 条日志。`,
                        `Console ring buffer reached cap (${snap.consoleBufferCap ?? 300}); dropped ${snap.consoleLogEvictedSeq} oldest entries.`,
                      ),
                    ]
                  : []),
              ],
              ...(previousDocumentOmittedCount > 0 ? { previousDocumentOmittedCount } : {}),
            }
          : {}),
        ...((snap.consoleLogEvictedSeq ?? 0) > 0
          ? {
              bufferCap: snap.consoleBufferCap ?? 300,
              droppedCount: snap.consoleLogEvictedSeq,
              ...(snap.console[0]?.id !== undefined ? { earliestRetainedId: snap.console[0].id } : {}),
            }
          : {}),
        count: entries.length,
        total,
        returned: entries.length,
        omitted,
        truncated: omitted > 0,
        ...(windowSlice.nextCursor
          ? { nextCursor: windowSlice.nextCursor, nextOffset: windowSlice.omitted }
          : {}),
        ...(Object.keys(sourceSummary).length > 0 ? { sourceSummary } : {}),
        ...(maxTs > 0 ? { nextSince: maxTs } : {}),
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
export function filterNetworkEntries(
  network: readonly WebNetworkEntry[],
  filter?: NetworkFilter,
): WebNetworkEntry[] {
  const methodFilter = typeof filter?.method === "string" && filter.method.trim()
    ? filter.method.trim().toUpperCase()
    : undefined;
  const typeFilter = filter?.resourceTypes?.length
    ? new Set(filter.resourceTypes.map((t) => t.trim().toLowerCase()).filter(Boolean))
    : undefined;
  return network.filter((e) => {
    const navEntry = e as typeof e & { navigationId?: number };
    if (filter?.requestId && e.id !== filter.requestId) return false;
    if (filter?.includePreviousDocument === false && isPreviousDocument(navEntry, filter.currentNavigationId)) return false;
    if (typeof filter?.since === "number" && Number.isFinite(filter.since) && e.ts < filter.since) return false;
    if (methodFilter && e.method.toUpperCase() !== methodFilter) return false;
    if (filter?.urlPattern && !matchSimplePattern(e.url, filter.urlPattern)) return false;
    if (typeFilter && !typeFilter.has((e.type || "other").toLowerCase())) return false;
    if (filter?.source && filter.source !== "all") {
      const kind = classifyNetworkInitiator({ type: e.initiatorType, url: e.initiatorUrl }).initiatorSourceKind;
      if (!matchesSourceFilter(kind, filter.source)) return false;
    }
    return true;
  });
}

export interface NetworkResultMeta {
  pageId?: string;
  sessionId?: string;
  fields?: readonly string[];
  maxBodyBytes?: number;
  cursor?: string;
  includeShape?: boolean;
  includeHeaders?: boolean;
  crossOriginFilteredCount?: number;
  crossOriginFilteredHosts?: string[];
  inactivePageMockCount?: number;
  hasActiveMocks?: boolean;
  mockMethodMismatches?: ReadonlyArray<{ ruleId: string; expectedMethod: string; actualMethod: string; url: string; ts: number }>;
  mockBlockedCount?: number;
  mockBlockedRequests?: ReadonlyArray<{ method: string; url: string; ts: number }>;
  mockUnmatchedPassthroughCount?: number;
  mocksLost?: readonly string[];
  mockUnmatchedPolicy?: string;
  documentUrl?: string;
  contentHash?: string;
}

export function formatNetworkResult(
  snap: NetworkBufferSnapshot,
  limit: number,
  includeBody: boolean,
  bodies?: ReadonlyMap<string, NetworkBodyOutcome> | null,
  mockHits?: readonly MockRequestHit[],
  filter?: NetworkFilter,
  meta?: NetworkResultMeta,
): DataToolOutput {
  const entries: Array<Record<string, unknown>> = [];
  const consumedHits = new Set<MockRequestHit>();
  const effectiveFilter = filter
    ? { ...filter, currentNavigationId: filter.currentNavigationId ?? snap.navigationId }
    : undefined;
  const candidates = effectiveFilter
    ? filterNetworkEntries(snap.network, { ...effectiveFilter, includePreviousDocument: true })
    : snap.network;
  const previousDocumentOmittedCount = effectiveFilter?.includePreviousDocument === false
    ? candidates.filter((e) => isPreviousDocument(e as typeof e & { navigationId?: number }, snap.navigationId)).length
    : 0;
  const filtered = effectiveFilter?.includePreviousDocument === false
    ? candidates.filter((e) => !isPreviousDocument(e as typeof e & { navigationId?: number }, snap.navigationId))
    : candidates;
  const binding = buildNetworkCursorBinding(snap, effectiveFilter, {
    sessionId: meta?.sessionId,
    pageId: meta?.pageId,
  });
  const windowSlice = sliceDebugWindow(filtered, {
    limit,
    cursor: meta?.cursor,
    binding,
  });
  if (!windowSlice.ok) {
    return {
      count: 0,
      cursorError: windowSlice.reason,
      text: JSON.stringify({
        ok: false,
        errorCode: "INVALID_CURSOR",
        reason: windowSlice.reason,
        error:
          windowSlice.reason === "cursor-context-mismatch"
            ? L(
                "cursor 与当前会话/页面/导航文档/源站或过滤条件不匹配，请不带 cursor 重新查询",
                "cursor does not match current session/page/navigation/origin/filter; re-query without cursor",
              )
            : L("cursor 格式无效，请不带 cursor 重新查询", "Malformed cursor; re-query without cursor"),
      }),
    };
  }
  const { fields: allowedFields, strippedForApproval } = resolveAllowedProjectionFields(
    meta?.fields,
    NETWORK_PROJECTABLE_FIELD_SET,
    { allowBody: includeBody, allowHeaders: meta?.includeHeaders === true },
  );
  const total = windowSlice.total;
  const sliced = windowSlice.items;
  const netKinds: SourceKind[] = [];
  for (const e of sliced) {
    const timing = snap.timings?.[e.id];
    const initAttr = classifyNetworkInitiator(
      { type: e.initiatorType, url: e.initiatorUrl },
      snap.url,
    );
    netKinds.push(initAttr.initiatorSourceKind);
    const omitRawPayloadForShape = meta?.includeShape === true && !includeBody;
    const entry: Record<string, unknown> = {
      id: e.id,
      ...navigationFields(e as typeof e & { navigationId?: number }, snap.navigationId),
      method: e.method,
      url: redactUrlForTool(e.url),
      type: e.type,
      status: e.status,
      error: typeof e.error === "string" ? redactErrorEntry(e.error) : e.error,
      ...(meta?.includeHeaders === true
        ? { reqHeaders: redactHeaders(e.reqHeaders), resHeaders: redactHeaders(e.resHeaders) }
        : {}),
      ...(omitRawPayloadForShape ? {} : { postData: redactPostDataLike(e.postData) }),
      bodyTruncated: e.bodyTruncated,
      initiatorType: initAttr.initiatorType,
      initiatorSourceKind: initAttr.initiatorSourceKind,
      ...(e.initiatorUrl ? { initiatorUrl: redactUrlForTool(e.initiatorUrl) } : {}),
      ...(timing ? { timings: timing } : {}),
      ts: e.ts,
    };
    const mockHit = mockHitForNetworkEntry(e, mockHits, consumedHits);
    if (mockHit) {
      entry.mocked = true;
      entry.mockRuleId = mockHit.ruleId;
      entry.mockHitCount = mockHit.hitCount;
      entry.mockSequenceIndex = mockHit.stepIndex;
    } else if (
      meta?.hasActiveMocks ||
      meta?.mockUnmatchedPolicy ||
      meta?.mockBlockedCount ||
      meta?.mocksLost?.length ||
      e.status === 499
    ) {
      if (meta?.hasActiveMocks || meta?.mockUnmatchedPolicy || meta?.mockBlockedCount || e.status === 499) {
        entry.mocked = false;
      }
      entry.unmatched = true;
      const blockedByPolicy =
        e.status === 499 ||
        Boolean(
          meta?.mockBlockedRequests?.some(
            (b) =>
              b.method.toUpperCase() === e.method.toUpperCase() &&
              b.url === entry.url &&
              Math.abs(b.ts - e.ts) <= 2_000,
          ),
        );
      if (blockedByPolicy) entry.blockedByMockPolicy = true;
    }
    if (includeBody) {
      const outcome = bodies?.get(e.id);
      if (outcome && "body" in outcome) {
        const text = outcome.base64Encoded
          ? Buffer.from(outcome.body, "base64").toString("utf8")
          : outcome.body;
        // 脱敏必须**先于**截断（防密钥/URL query 落在截断点之后漏出），
        // 同时对超大全文先做有界预截断（防 40MB 正文正则阻塞主线程，P1-5）；
        // bodyTruncated 仍按原文真实长度。
        const requestedMaxBytes =
          typeof meta?.maxBodyBytes === "number" && Number.isFinite(meta.maxBodyBytes) && meta.maxBodyBytes >= 0
            ? Math.floor(meta.maxBodyBytes)
            : undefined;
        const preCap = Math.max(
          BUDGET.networkBodyMaxChars * 2,
          BUDGET.networkBodyMaxChars + 65_536,
          requestedMaxBytes ? requestedMaxBytes + 65_536 : 0,
        );
        const preTruncated = text.length > preCap;
        const preInput = preTruncated ? cutText(text, preCap) : text;
        const redacted = redactTextUrls(maskSensitiveInlineText(preInput), "full");
        let byteTruncated = false;
        if (requestedMaxBytes !== undefined) {
          const origBytes = Buffer.byteLength(text, "utf8");
          const probeOut = truncateUtf8BytesDetached(redacted, requestedMaxBytes);
          byteTruncated = probeOut.truncated || preTruncated;
          if (byteTruncated) {
            const removedBytes = Math.max(0, origBytes - probeOut.keptBytes);
            const suffix = `…${L(`[已截断 ${removedBytes} 字节]`, `[truncated ${removedBytes} bytes]`)}`;
            const suffixBytes = Buffer.byteLength(suffix, "utf8");
            if (requestedMaxBytes > suffixBytes) {
              const bodyHead = truncateUtf8BytesDetached(redacted, requestedMaxBytes - suffixBytes);
              const exactRemoved = Math.max(0, origBytes - bodyHead.keptBytes);
              const exactSuffix = `…${L(`[已截断 ${exactRemoved} 字节]`, `[truncated ${exactRemoved} bytes]`)}`;
              const combined = `${bodyHead.text}${exactSuffix}`;
              entry.body =
                Buffer.byteLength(combined, "utf8") <= requestedMaxBytes
                  ? combined
                  : truncateUtf8BytesDetached(combined, requestedMaxBytes).text;
            } else {
              entry.body = probeOut.text;
            }
          } else {
            entry.body = probeOut.text;
          }
        } else if (preTruncated) {
          const head = cutDetachedText(redacted, BUDGET.networkBodyMaxChars);
          const removed = Math.max(0, text.length - head.length);
          entry.body = `${head}…${L(`[已截断 ${removed} 字符]`, `[truncated ${removed} chars]`)}`;
        } else {
          entry.body = detachDisplayText(truncateMain(redacted, BUDGET.networkBodyMaxChars));
        }
        entry.bodyTruncated =
          byteTruncated ||
          text.length > BUDGET.networkBodyMaxChars ||
          e.bodyTruncated === true ||
          outcome.truncated === true ||
          outcome.wsTruncated === true;
        if (meta?.includeShape) {
          const reqShape = shapeOf(e.postData);
          if (reqShape) entry.reqShape = reqShape;
          const resShape =
            entry.bodyTruncated || text.length > 512 * 1024 ? "(unparsed)" : shapeOf(text);
          if (resShape) entry.resShape = resShape;
        }
        if (e.type.toLowerCase() === "websocket") {
          if (typeof outcome.wsFrameCount === "number") {
            entry.wsFrameCount = outcome.wsFrameCount;
            if (
              typeof outcome.wsCapturedFrameCount === "number" &&
              outcome.wsCapturedFrameCount !== outcome.wsFrameCount
            ) {
              entry.wsCapturedFrameCount = outcome.wsCapturedFrameCount;
            }
          } else {
            const frameMatches = text.match(
              /^\[(sent|received)\]\s(?:Text|Binary|Ping|Pong|Close|Continuation|opcode=\d+|frame)(?:\s|$)/gm,
            );
            entry.wsFrameCount = frameMatches ? frameMatches.length : 0;
          }
        }
      } else {
        entry.bodyUnavailable = redactErrorEntry(
          (outcome && "unavailable" in outcome && outcome.unavailable) || networkBodyUnavailableText(),
        );
      }
    } else if (meta?.includeShape) {
      const reqShape = shapeOf(e.postData);
      if (reqShape) entry.reqShape = reqShape;
      const outcome = bodies?.get(e.id);
      if (outcome && "body" in outcome) {
        const text = outcome.base64Encoded
          ? Buffer.from(outcome.body, "base64").toString("utf8")
          : outcome.body;
        const truncated = outcome.truncated === true || e.bodyTruncated === true;
        if (truncated) entry.bodyTruncated = true;
        const resShape = truncated || text.length > 512 * 1024 ? "(unparsed)" : shapeOf(text);
        if (resShape) entry.resShape = resShape;
      } else if (outcome && "unavailable" in outcome) {
        entry.resShapeUnavailable = redactErrorEntry(outcome.unavailable);
      }
    }
    entries.push(projectRecordFields(entry, allowedFields));
  }
  const netSourceSummary = summarizeSourceKinds(netKinds);
  const maxTs = sliced.reduce((acc, e) => (e.ts > acc ? e.ts : acc), 0);
  const omitted = windowSlice.omitted;
  const evidenceWarnings: string[] = [];
  if (strippedForApproval.length > 0) {
    evidenceWarnings.push(
      L(
        `字段 ${strippedForApproval.join(", ")} 因未启用对应审批开关（includeBody/includeHeaders）已被自动剔除。`,
        `Field(s) ${strippedForApproval.join(", ")} omitted because corresponding approval flag (includeBody/includeHeaders) was not enabled.`,
      ),
    );
  }
  if (previousDocumentOmittedCount > 0) {
    evidenceWarnings.push(
      L(
        `已隐藏 ${previousDocumentOmittedCount} 条上一文档请求；includePreviousDocument=true 可回看跳转前证据。`,
        `Hid ${previousDocumentOmittedCount} request(s) from previous document; pass includePreviousDocument=true to inspect pre-navigation evidence.`,
      ),
    );
  }
  if (meta?.crossOriginFilteredCount) {
    const hostsNote = meta.crossOriginFilteredHosts?.length ? ` (hosts: ${meta.crossOriginFilteredHosts.join(", ")})` : "";
    evidenceWarnings.push(
      L(
        `有 ${meta.crossOriginFilteredCount} 条请求确实发生，但被当前源站授权范围过滤${meta.crossOriginFilteredHosts?.length ? `（hosts: ${meta.crossOriginFilteredHosts.join(", ")}）` : ""}；不能据此断言“未发请求”。`,
        `${meta.crossOriginFilteredCount} request(s) occurred but were filtered out by current origin permissions${hostsNote}; do not treat their absence as “no requests sent”.`,
      ),
    );
  }
  if (meta?.inactivePageMockCount) {
    evidenceWarnings.push(
      L(
        `当前会话有 ${meta.inactivePageMockCount} 条 Mock 规则仅绑定在其他标签页（当前页无生效 Mock）；跨标签页拦截请在 mock_route 传入 scope:"session"。`,
        `${meta.inactivePageMockCount} mock rule(s) in this session are bound only to other tab(s) (no active mocks on this page); pass scope:"session" to mock_route for cross-tab interception.`,
      ),
    );
  }
  if (meta?.mockMethodMismatches?.length) {
    const latest = meta.mockMethodMismatches[meta.mockMethodMismatches.length - 1]!;
    evidenceWarnings.push(
      L(
        `检测到 ${meta.mockMethodMismatches.length} 次 Mock method 不符（最近：${latest.ruleId} 期望 ${latest.expectedMethod}，页面实发 ${latest.actualMethod}）；请检查 mock_route.method。`,
        `Detected ${meta.mockMethodMismatches.length} mock method mismatch(es) (latest: ${latest.ruleId} expected ${latest.expectedMethod}, saw ${latest.actualMethod}); check mock_route.method.`,
      ),
    );
  }
  if (meta?.mockBlockedCount) {
    evidenceWarnings.push(
      L(
        `已有 ${meta.mockBlockedCount} 条未命中请求被 unmatchedPolicy (${meta.mockUnmatchedPolicy ?? "block-writes"}) 阻断，未发往真实后端。`,
        `${meta.mockBlockedCount} unmatched request(s) blocked locally by unmatchedPolicy (${meta.mockUnmatchedPolicy ?? "block-writes"}).`,
      ),
    );
  }
  return {
    count: entries.length,
    text: JSON.stringify(
      {
        ...(meta?.pageId ? { pageId: meta.pageId } : {}),
        url: redactUrlForTool(snap.url),
        ...(meta?.documentUrl && isAboutBlankUrl(snap.url)
          ? {
              documentUrl: meta.documentUrl,
              ...(meta.contentHash ? { contentHash: meta.contentHash } : {}),
            }
          : {}),
        title: maskSensitiveInlineText(redactTextUrls(snap.title, "full")),
        ...(evidenceWarnings.length > 0 || (snap.netEvictedSeq ?? 0) > 0
          ? {
              evidenceWarnings: [
                ...evidenceWarnings,
                ...((snap.netEvictedSeq ?? 0) > 0
                  ? [
                      L(
                        `network 环形缓冲已达上限（${snap.networkBufferCap ?? 1000} 条），已淘汰最早的 ${snap.netEvictedSeq} 条请求。`,
                        `Network ring buffer reached cap (${snap.networkBufferCap ?? 1000}); dropped ${snap.netEvictedSeq} oldest entries.`,
                      ),
                    ]
                  : []),
              ],
            }
          : {}),
        ...((snap.netEvictedSeq ?? 0) > 0
          ? {
              bufferCap: snap.networkBufferCap ?? 1000,
              droppedCount: snap.netEvictedSeq,
              ...((snap.bufferEarliestId ?? snap.network[0]?.id) !== undefined
                ? { earliestRetainedId: snap.bufferEarliestId ?? snap.network[0]?.id }
                : {}),
            }
          : {}),
        ...(snap.navigationId !== undefined ? { navigationId: snap.navigationId } : {}),
        ...(previousDocumentOmittedCount > 0 ? { previousDocumentOmittedCount } : {}),
        ...(meta?.mocksLost?.length ? { mocksLost: meta.mocksLost } : {}),
        ...(meta?.mockUnmatchedPolicy ? { unmatchedPolicy: meta.mockUnmatchedPolicy } : {}),
        ...(meta?.mockBlockedCount ? { mockBlockedCount: meta.mockBlockedCount } : {}),
        ...(meta?.mockUnmatchedPassthroughCount ? { unmatchedPassthroughCount: meta.mockUnmatchedPassthroughCount } : {}),
        ...(meta?.mockMethodMismatches?.length ? { mockMethodMismatches: meta.mockMethodMismatches.slice(-10) } : {}),
        count: entries.length,
        total,
        returned: entries.length,
        omitted,
        truncated: omitted > 0,
        ...(windowSlice.nextCursor
          ? { nextCursor: windowSlice.nextCursor, nextOffset: windowSlice.omitted }
          : {}),
        ...(Object.keys(netSourceSummary).length > 0 ? { sourceSummary: netSourceSummary } : {}),
        ...(maxTs > 0 ? { nextSince: maxTs } : {}),
        ...(meta?.crossOriginFilteredCount
          ? {
              crossOriginFilteredCount: meta.crossOriginFilteredCount,
              ...(meta.crossOriginFilteredHosts?.length
                ? { crossOriginFilteredHosts: meta.crossOriginFilteredHosts }
                : {}),
            }
          : {}),
        entries,
      },
      null,
      2,
    ),
  };
}

/** localStorage/sessionStorage/Cookies/IndexedDB 缓冲 → agent JSON：`values=false` 时不回传 value（只给 key/chars）。 */
export function formatStorageResult(
  snap: StorageBufferSnapshot,
  values: boolean,
  pageId?: string,
): DataToolOutput {
  const entries = snap.entries.map(([key, value, chars]) => ({
    key,
    chars,
    ...(values ? { value, ...(chars > value.length ? { valueTruncated: true } : {}) } : {}),
  }));
  return {
    count: entries.length,
    text: JSON.stringify(
      {
        ...(pageId ? { pageId } : {}),
        origin: snap.origin,
        ...(snap.storageType ? { storageType: snap.storageType } : {}),
        ...(snap.databases ? { databases: snap.databases } : {}),
        count: entries.length,
        ...(snap.scanned !== undefined ? { scanned: snap.scanned } : {}),
        ...(snap.returned !== undefined ? { returned: snap.returned } : {}),
        ...(snap.hasMore ? { hasMore: true } : {}),
        ...(snap.truncated ? { truncated: true } : {}),
        ...(snap.errors?.length ? { errors: snap.errors } : {}),
        values,
        entries,
      },
      null,
      2,
    ),
  };
}
