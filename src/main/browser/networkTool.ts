import type { Page } from "playwright-core";

import { L } from "../i18n";
import { log } from "../log/logger";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { inspectOriginChangedText } from "./approvalText";
import {
  countNetworkBodyFailures,
  filterNetworkEntries,
  formatErrorEntriesResult,
  formatNetworkResult,
  type NetworkFilter,
} from "./dataTools";
import { filterActiveMethodMismatches } from "./mockSafety";
import { markSkipErrorEnvProbe } from "./pageEnvironment";
import type { PageRef } from "./pageRef";
import type { PwDebugCollectorLike } from "./pwDebugCollector";
import { staleSessionText, textResult, type PageToolResult } from "./toolResult";
import type { PayloadSpiller } from "./payloadSpill";
import { BUDGET, hostMatchesWhitelist } from "./policy";
import { clampInt, hostOf, inspectOriginChanged, originKeyOfUrl, safePageUrl } from "./snapshotWire";

export interface NetworkToolHost {
  readonly payloadSpill: PayloadSpiller;
  readonly pwDebug?: PwDebugCollectorLike;
  builtinWebBrowser(): WebBrowserService | undefined;
  builtinTabIdForPage(sessionId: string, ref: PageRef, page: Page): Promise<string | undefined>;
}

export interface NetworkOriginFilter {
  expectedOrigin: string;
  whitelist?: readonly string[];
}

export interface NetworkToolOptions {
  assertContext?: () => string | undefined;
  expectedOrigin?: string;
  originFilter?: NetworkOriginFilter;
  signal?: AbortSignal;
  pageId?: string;
}

function isNetworkEntryAllowedByOrigin(rawUrl: string, filter: NetworkOriginFilter): boolean {
  const entryOrigin = originKeyOfUrl(rawUrl);
  if (filter.expectedOrigin && entryOrigin === filter.expectedOrigin) return true;
  if (filter.whitelist?.length) {
    try {
      const u = new URL(rawUrl);
      const host = u.hostname.toLowerCase();
      if (!host || !hostMatchesWhitelist(host, [...filter.whitelist])) return false;
      if (filter.expectedOrigin.startsWith("https://") && u.protocol !== "https:") return false;
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function runNetworkTool(
  host: NetworkToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  opts?: NetworkToolOptions,
): Promise<PageToolResult> {
  const ctxErr = (): string | undefined => {
    if (opts?.signal?.aborted) return staleSessionText();
    return opts?.assertContext?.();
  };
  const preErr = ctxErr();
  if (preErr) return markSkipErrorEnvProbe(textResult(preErr, true));
  const pageOriginBefore = safePageUrl(page) ? originKeyOfUrl(safePageUrl(page)) : "";

  const wb = host.builtinWebBrowser();
  const tabId = wb ? await host.builtinTabIdForPage(sessionId, ref, page) : undefined;
  const tabErr = ctxErr();
  if (tabErr) return markSkipErrorEnvProbe(textResult(tabErr, true));
  const pwDebug = !wb ? host.pwDebug : undefined;
  if ((!wb || !tabId) && !pwDebug) return textResult(L("数据采集工具仅在 builtin 浏览器模式可用", "Data collection tools are only available in built-in browser mode"), true);
  const limit = clampInt(args.limit, 1000, BUDGET.devtoolsDefaultLimit);
  const includeBody = args.includeBody === true;
  const since = typeof args.since === "number" && Number.isFinite(args.since) ? args.since : undefined;
  const method = typeof args.method === "string" && args.method.trim() ? args.method.trim() : undefined;
  const urlPattern = typeof args.urlPattern === "string" && args.urlPattern.trim() ? args.urlPattern.trim() : undefined;
  const resourceTypes = Array.isArray(args.resourceTypes)
    ? (args.resourceTypes as unknown[]).filter((t): t is string => typeof t === "string" && !!t.trim()).map((t) => t.trim())
    : undefined;
  const filter: NetworkFilter | undefined =
    since !== undefined || method !== undefined || urlPattern !== undefined || resourceTypes?.length || args.includePreviousDocument !== true
      ? {
          since,
          method,
          urlPattern,
          ...(resourceTypes?.length ? { resourceTypes } : {}),
          includePreviousDocument: args.includePreviousDocument === true,
        }
      : undefined;
  const readStartedAt = Date.now();
  const snap = wb && tabId
    ? await wb.agentDebugSnapshot(sessionId, tabId).catch(() => null)
    : await pwDebug!.networkSnapshot(page).catch(() => null);
  const snapErr = ctxErr();
  if (snapErr) return markSkipErrorEnvProbe(textResult(snapErr, true));
  if (!snap) return textResult(L("目标标签页采集缓冲不可用", "Target tab capture buffer is unavailable"), true);
  if (filter) filter.currentNavigationId = snap.navigationId;
  if (inspectOriginChanged(page, snap.url, pageOriginBefore, opts?.expectedOrigin)) {
    return markSkipErrorEnvProbe(textResult(inspectOriginChangedText(), true));
  }
  let maxSnapTs = 0;
  for (const entry of snap.network) if (entry.ts > maxSnapTs) maxSnapTs = entry.ts;
  let scopedNetwork = snap.network;
  let crossOriginFilteredCount = 0;
  let crossOriginFilteredHosts: string[] = [];
  if (opts?.originFilter) {
    const kept: Array<(typeof snap.network)[number]> = [];
    const filteredHosts = new Set<string>();
    for (const entry of snap.network) {
      if (isNetworkEntryAllowedByOrigin(entry.url, opts.originFilter)) {
        kept.push(entry);
      } else {
        crossOriginFilteredCount++;
        const h = hostOf(entry.url);
        if (h) filteredHosts.add(h);
      }
    }
    scopedNetwork = kept;
    crossOriginFilteredHosts = [...filteredHosts].slice(0, 10);
  }
  const scopedSnap = crossOriginFilteredCount > 0 ? { ...snap, network: scopedNetwork } : snap;
  const targetEntries = (filter ? filterNetworkEntries(scopedNetwork, filter) : scopedNetwork).slice(-limit);
  const targetIds = targetEntries.map((entry) => entry.id);
  const bodies = includeBody
    ? (wb && tabId
        ? await wb.agentNetworkBodies(sessionId, tabId, targetIds)
        : await pwDebug!.networkBodies(page, targetIds))
    : undefined;
  const postErr = ctxErr();
  if (postErr) return markSkipErrorEnvProbe(textResult(postErr, true));
  if (inspectOriginChanged(page, snap.url, pageOriginBefore, opts?.expectedOrigin)) {
    return markSkipErrorEnvProbe(textResult(inspectOriginChangedText(), true));
  }
  const activeOnCurrent = (ref.mockRoutes ?? []).some(
    (m) => m.active !== false && m.enabled && (m.scope === "session" || m.page === page),
  );
  const inactiveFromEntries = (ref.mockRoutes ?? []).filter(
    (m) => m.active !== false && m.enabled && m.scope !== "session" && m.page !== page,
  ).length;
  const inactivePageMockCount = activeOnCurrent
    ? 0
    : Math.max(inactiveFromEntries, ref.droppedPageMockCount ?? 0);
  const liveRoutes = (ref.mockRoutes ?? []).filter((m) => m.scope === "session" || !m.page.isClosed());
  const methodMismatches = filterActiveMethodMismatches(ref.mockMethodMismatches, liveRoutes);
  const blockedCount = ref.mockBlockedRequests?.length ?? 0;
  const blockedPolicy = ref.mockUnmatchedPolicy ?? ref.mockBlockedRequests?.at(-1)?.policy;
  const mocksLost = ref.droppedPageMockIds;
  const hasMockDiagnostics =
    methodMismatches.length > 0 || blockedCount > 0 || Boolean(mocksLost?.length);
  const out = formatNetworkResult(
    scopedSnap,
    limit,
    includeBody,
    bodies,
    ref.mockHits,
    filter,
    crossOriginFilteredCount > 0 || inactivePageMockCount > 0 || hasMockDiagnostics || opts?.pageId
      ? {
          ...(opts?.pageId ? { pageId: opts.pageId } : {}),
          ...(crossOriginFilteredCount > 0 ? { crossOriginFilteredCount, crossOriginFilteredHosts } : {}),
          ...(inactivePageMockCount > 0 ? { inactivePageMockCount } : {}),
          ...(methodMismatches.length > 0 ? { mockMethodMismatches: methodMismatches } : {}),
          ...(blockedCount > 0 ? { mockBlockedCount: blockedCount, mockUnmatchedPolicy: blockedPolicy } : {}),
          ...(mocksLost?.length ? { mocksLost } : {}),
        }
      : undefined,
  );
  if (args.clear === true) {
    const upToTs = includeBody ? (maxSnapTs > 0 ? maxSnapTs : readStartedAt) : undefined;
    if (wb && tabId) wb.agentClearDebug?.(sessionId, tabId, "network", upToTs);
    else pwDebug?.clear(page, "network", upToTs);
    ref.mockHits = undefined;
    ref.mockMethodMismatches = undefined;
    ref.mockBlockedRequests = undefined;
  }
  log.info("browser", "network buffer exported", {
    sessionId,
    origin: hostOf(snap.url),
    count: out.count,
    includeBody,
    ...(crossOriginFilteredCount > 0 ? { crossOriginFilteredCount } : {}),
    failures: countNetworkBodyFailures(bodies),
  });
  return textResult(
    host.payloadSpill.spillPayloadResult(sessionId, "get_network", out.text, BUDGET.payloadHeadMaxChars) ?? out.text,
  );
}

/** `get_network_errors`：network 错误摘要（与 get_network 同一 host 注入面）。 */
export async function runNetworkErrorsTool(
  host: NetworkToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown> = {},
  opts?: { pageId?: string },
): Promise<PageToolResult> {
  const wb = host.builtinWebBrowser();
  const tabId = wb ? await host.builtinTabIdForPage(sessionId, ref, page) : undefined;
  const pwDebug = !wb ? host.pwDebug : undefined;
  if ((!wb || !tabId) && !pwDebug) return textResult(L("数据采集工具仅在 builtin 浏览器模式可用", "Data collection tools are only available in built-in browser mode"), true);
  const snap = wb && tabId
    ? await wb.agentDebugSnapshot(sessionId, tabId).catch(() => null)
    : await pwDebug!.networkSnapshot(page).catch(() => null);
  if (!snap) return textResult(L("目标标签页采集缓冲不可用", "Target tab capture buffer is unavailable"), true);
  const since = typeof args.since === "number" && Number.isFinite(args.since) ? args.since : undefined;
  const methodExclude = Array.isArray(args.methodExclude)
    ? (args.methodExclude as unknown[]).filter((m): m is string => typeof m === "string" && !!m.trim())
    : undefined;
  const urlPattern = typeof args.urlPattern === "string" && args.urlPattern.trim() ? args.urlPattern.trim() : undefined;
  const filter = since !== undefined || methodExclude?.length || urlPattern !== undefined || args.includePreviousDocument !== true || opts?.pageId
    ? {
        since,
        methodExclude,
        urlPattern,
        includePreviousDocument: args.includePreviousDocument === true,
        ...(opts?.pageId ? { pageId: opts.pageId } : {}),
      }
    : undefined;
  const source = snap.netErrorEntries?.length ? snap.netErrorEntries : snap.netErrors;
  const out = formatErrorEntriesResult(snap, source, filter);
  if (args.clear === true) {
    if (wb && tabId) wb.agentClearDebug?.(sessionId, tabId, "network");
    else pwDebug?.clear(page, "network");
    ref.mockHits = undefined;
    ref.mockMethodMismatches = undefined;
    ref.mockBlockedRequests = undefined;
  }
  return textResult(out.text);
}
