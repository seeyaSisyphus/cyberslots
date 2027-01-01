import type { Page } from "playwright-core";

import { L } from "../i18n";
import { log } from "../log/logger";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { redactUrlForTool } from "../util/urlRedact";
import { shapeOf } from "@shared/webBrowser";
import { inspectOriginChangedText } from "./approvalText";
import { SOURCE_FILTER_VALUES, type SourceFilter } from "./consoleSourceKind";
import {
  buildNetworkCursorBinding,
  countNetworkBodyFailures,
  filterNetworkEntries,
  formatErrorEntriesResult,
  formatNetworkResult,
  networkBodyUnavailableText,
  type NetworkFilter,
} from "./dataTools";
import { sliceDebugWindow } from "../util/debugWindowProjection";
import { filterActiveMethodMismatches, isMockRuleActiveOnCurrentPage } from "./mockSafety";
import { markSkipErrorEnvProbe } from "./pageEnvironment";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { resolveEffectiveUnmatchedPolicy } from "./sessionBucket";
import type { PwDebugCollectorLike } from "./pwDebugCollector";
import type { SaveTargetLike } from "../infra/approvalGate";
import { writeAtomic, type SavePathDeps } from "./artifactBroker";
import { staleSessionText, textResult, type PageToolResult } from "./toolResult";
import type { PayloadSpiller } from "./payloadSpill";
import { hostMatchesWhitelist } from "../infra/approvalGate";
import { BUDGET } from "./budget";
import { redactErrorEntry } from "./policyRedaction";
import { clampInt, hostOf, inspectOriginChanged, originKeyOfUrl, safePageUrl } from "./snapshotWire";

export interface NetworkToolHost {
  readonly payloadSpill: PayloadSpiller;
  readonly pwDebug?: PwDebugCollectorLike;
  builtinWebBrowser(): WebBrowserService | undefined;
  builtinTabIdForPage(sessionId: string, ref: PageRuntimeSession, page: Page): Promise<string | undefined>;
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
  approvedResponseFilePath?: string;
  saveTarget?: SaveTargetLike;
  admitDeps?: SavePathDeps;
  isolatedRoot?: string;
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

function parseSourceFilterArg(raw: unknown): SourceFilter | undefined {
  return typeof raw === "string" && (SOURCE_FILTER_VALUES as readonly string[]).includes(raw)
    ? (raw as SourceFilter)
    : undefined;
}

function isNavGenerationStillMatching(
  snapNavId: number | undefined,
  sessionId: string,
  ref: PageRuntimeSession,
  page: Page,
  wb: WebBrowserService | undefined,
  tabId: string | undefined,
  pwDebug: PwDebugCollectorLike | undefined,
): boolean {
  if (snapNavId === undefined) return true;
  if (wb && tabId) {
    if (typeof wb.agentEvidenceProjection !== "function") return true;
    const meta = ref.bucket.builtinPageMeta.get(page);
    if (!meta) return false;
    const proj = wb.agentEvidenceProjection(sessionId, meta.epoch, tabId);
    if (!proj) return false;
    return proj.documentSeq === snapNavId;
  }
  if (pwDebug && typeof pwDebug.currentNavigationId === "function") {
    const curNavId = pwDebug.currentNavigationId(page);
    return curNavId !== undefined && curNavId === snapNavId;
  }
  return true;
}

export async function runNetworkTool(
  host: NetworkToolHost,
  sessionId: string,
  ref: PageRuntimeSession,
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
  const includeShape = args.includeShape === true;
  const includeHeaders = args.includeHeaders === true;
  const fields = Array.isArray(args.fields)
    ? (args.fields as unknown[]).filter((f): f is string => typeof f === "string" && !!f.trim()).map((f) => f.trim())
    : undefined;
  const maxBodyBytes =
    typeof args.maxBodyBytes === "number" && Number.isInteger(args.maxBodyBytes)
      ? args.maxBodyBytes
      : undefined;
  const cursor = typeof args.cursor === "string" && args.cursor.trim() ? args.cursor.trim() : undefined;
  const requestId = typeof args.requestId === "string" && args.requestId.trim() ? args.requestId.trim() : undefined;
  const source = parseSourceFilterArg(args.source);
  const since = typeof args.since === "number" && Number.isFinite(args.since) ? args.since : undefined;
  const method = typeof args.method === "string" && args.method.trim() ? args.method.trim() : undefined;
  const urlPattern = typeof args.urlPattern === "string" && args.urlPattern.trim() ? args.urlPattern.trim() : undefined;
  const resourceTypes = Array.isArray(args.resourceTypes)
    ? (args.resourceTypes as unknown[]).filter((t): t is string => typeof t === "string" && !!t.trim()).map((t) => t.trim())
    : undefined;
  const filter: NetworkFilter | undefined =
    since !== undefined ||
    method !== undefined ||
    urlPattern !== undefined ||
    requestId !== undefined ||
    source !== undefined ||
    resourceTypes?.length ||
    args.includePreviousDocument !== true
      ? {
          since,
          method,
          urlPattern,
          ...(requestId ? { requestId } : {}),
          ...(source ? { source } : {}),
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
  const scopedSnap =
    crossOriginFilteredCount > 0
      ? { ...snap, network: scopedNetwork, bufferEarliestId: snap.network[0]?.id }
      : snap;
  const filteredEntries = filter ? filterNetworkEntries(scopedNetwork, filter) : scopedNetwork;
  const preSlice = sliceDebugWindow(filteredEntries, {
    limit,
    cursor,
    binding: buildNetworkCursorBinding(scopedSnap, filter, { sessionId, pageId: opts?.pageId }),
  });
  if (!preSlice.ok) {
    const errOut = formatNetworkResult(scopedSnap, limit, false, undefined, undefined, filter, {
      sessionId,
      ...(opts?.pageId ? { pageId: opts.pageId } : {}),
      cursor,
    });
    return textResult(errOut.text, true);
  }
  const targetEntries = preSlice.items;
  const targetIds = targetEntries.map((entry) => entry.id);
  const fetchBodies = includeBody || includeShape || Boolean(opts?.approvedResponseFilePath);
  const bodies = fetchBodies
    ? (wb && tabId
        ? await wb.agentNetworkBodies(sessionId, tabId, targetIds)
        : await pwDebug!.networkBodies(page, targetIds))
    : undefined;
  const postErr = ctxErr();
  if (postErr) return markSkipErrorEnvProbe(textResult(postErr, true));
  if (inspectOriginChanged(page, snap.url, pageOriginBefore, opts?.expectedOrigin)) {
    return markSkipErrorEnvProbe(textResult(inspectOriginChangedText(), true));
  }
  if (
    fetchBodies &&
    !isNavGenerationStillMatching(snap.navigationId, sessionId, ref, page, wb, tabId, pwDebug)
  ) {
    return markSkipErrorEnvProbe(
      textResult(
        L(
          "网络正文读取期间页面已发生新文档导航或页签失配，请重新调用 get_network 获取最新文档快照",
          "Page navigated to a new document or tab identity changed while fetching network bodies; re-call get_network for the current document",
        ),
        true,
      ),
    );
  }
  if (opts?.approvedResponseFilePath) {
    if (targetEntries.length === 0) {
      return textResult(
        JSON.stringify({
          errorCode: "NETWORK_REQUEST_NOT_FOUND",
          ...(opts.pageId ? { pageId: opts.pageId } : {}),
          ...(requestId ? { requestId } : {}),
          error: L("未找到匹配的网络请求条目", "No matching network request entry found"),
        }),
        true,
      );
    }
    if (targetEntries.length > 1) {
      return textResult(
        JSON.stringify({
          errorCode: "AMBIGUOUS_REQUEST",
          ...(opts.pageId ? { pageId: opts.pageId } : {}),
          count: targetEntries.length,
          error: L("responseFilePath 需要传入 requestId 精确指定单条请求", "responseFilePath requires requestId to select a single request"),
        }),
        true,
      );
    }
    const targetEntry = targetEntries[0]!;
    const outcome = bodies?.get(targetEntry.id);
    if (!outcome || !("body" in outcome)) {
      return textResult(
        JSON.stringify({
          errorCode: "NETWORK_BODY_UNAVAILABLE",
          ...(opts.pageId ? { pageId: opts.pageId } : {}),
          requestId: targetEntry.id,
          error: redactErrorEntry(
            (outcome && "unavailable" in outcome && outcome.unavailable) || networkBodyUnavailableText(),
          ),
        }),
        true,
      );
    }
    const buf = outcome.base64Encoded
      ? Buffer.from(outcome.body, "base64")
      : Buffer.from(outcome.body, "utf8");
    await writeAtomic(opts.approvedResponseFilePath, buf, {
      ...(opts.saveTarget ? { saveTarget: opts.saveTarget } : {}),
      ...(opts.admitDeps ? { admitDeps: opts.admitDeps } : {}),
      ...(opts.isolatedRoot ? { isolatedRoot: opts.isolatedRoot } : {}),
      tmpPrefix: ".cs-netbody",
    });
    const postWriteErr = ctxErr();
    if (postWriteErr) return markSkipErrorEnvProbe(textResult(postWriteErr, true));
    if (
      inspectOriginChanged(page, snap.url, pageOriginBefore, opts?.expectedOrigin) ||
      !isNavGenerationStillMatching(snap.navigationId, sessionId, ref, page, wb, tabId, pwDebug)
    ) {
      return markSkipErrorEnvProbe(
        textResult(
          L(
            "网络正文落盘期间页面已发生导航或文档换代，已跳过清理，请重新调用 get_network",
            "Page navigated or document changed while writing network body; skipped clear, re-call get_network",
          ),
          true,
        ),
      );
    }
    const contentTypeKey = Object.keys(targetEntry.resHeaders ?? {}).find((k) => k.toLowerCase() === "content-type");
    const contentType = contentTypeKey ? targetEntry.resHeaders?.[contentTypeKey] : undefined;
    const textPreviewShape = !outcome.base64Encoded ? shapeOf(outcome.body) : undefined;
    if (args.clear === true) {
      const upToTs = maxSnapTs > 0 ? maxSnapTs : readStartedAt;
      if (wb && tabId) wb.agentClearDebug?.(sessionId, tabId, "network", upToTs);
      else pwDebug?.clear(page, "network", upToTs);
    }
    log.info("browser", "network response written to file", {
      sessionId,
      origin: hostOf(snap.url),
      requestId: targetEntry.id,
      bytes: buf.byteLength,
      file: opts.approvedResponseFilePath,
    });
    return textResult(
      JSON.stringify(
        {
          ok: true,
          ...(opts.pageId ? { pageId: opts.pageId } : {}),
          requestId: targetEntry.id,
          method: targetEntry.method,
          url: redactUrlForTool(targetEntry.url),
          ...(targetEntry.status !== undefined ? { status: targetEntry.status } : {}),
          ...(contentType ? { contentType } : {}),
          bytes: buf.byteLength,
          base64Encoded: outcome.base64Encoded,
          ...(textPreviewShape ? { resShape: textPreviewShape } : {}),
          savedTo: opts.approvedResponseFilePath,
        },
        null,
        2,
      ),
    );
  }
  const bucket = ref.bucket;
  const allEntries = bucket.allMockEntries();
  const activeOnCurrent = allEntries.some(
    (m) => isMockRuleActiveOnCurrentPage(bucket, m, page),
  );
  const inactiveFromEntries = allEntries.filter(
    (m) => m.active === true && m.enabled === true && m.scope !== "session" && m.page !== page,
  ).length;
  const inactivePageMockCount = activeOnCurrent
    ? 0
    : Math.max(inactiveFromEntries, ref.droppedPageMockCount ?? 0);
  const liveRoutes = bucket.allMockEntries(page);
  const methodMismatches = filterActiveMethodMismatches(ref.mockMethodMismatches, liveRoutes, bucket, page);
  const blockedCount = ref.mockBlockedRequests?.length ?? 0;
  const passthroughCount = ref.mockUnmatchedPassthroughCount ?? 0;
  const runtimeAttached = Boolean(!page.isClosed() && ref.mockRuntime);
  const effectivePolicy = resolveEffectiveUnmatchedPolicy(bucket, ref);
  const blockedPolicy =
    runtimeAttached && effectivePolicy !== "passthrough"
      ? effectivePolicy
      : ref.mockBlockedRequests?.at(-1)?.policy;
  const mocksLost = ref.droppedPageMockIds;
  const out = formatNetworkResult(
    scopedSnap,
    limit,
    includeBody,
    bodies,
    ref.mockHits,
    filter,
    {
      sessionId,
      ...(opts?.pageId ? { pageId: opts.pageId } : {}),
      ...(fields?.length ? { fields } : {}),
      ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
      ...(cursor ? { cursor } : {}),
      ...(includeShape ? { includeShape: true } : {}),
      ...(includeHeaders ? { includeHeaders: true } : {}),
      ...(crossOriginFilteredCount > 0 ? { crossOriginFilteredCount, crossOriginFilteredHosts } : {}),
      ...(inactivePageMockCount > 0 ? { inactivePageMockCount } : {}),
      ...(activeOnCurrent ? { hasActiveMocks: true } : {}),
      ...(blockedPolicy ? { mockUnmatchedPolicy: blockedPolicy } : {}),
      ...(methodMismatches.length > 0 ? { mockMethodMismatches: methodMismatches } : {}),
      ...(blockedCount > 0 ? { mockBlockedCount: blockedCount, mockBlockedRequests: ref.mockBlockedRequests } : {}),
      ...(passthroughCount > 0 ? { mockUnmatchedPassthroughCount: passthroughCount } : {}),
      ...(mocksLost?.length ? { mocksLost } : {}),
      ...(ref.syntheticDocumentUrl ? { documentUrl: ref.syntheticDocumentUrl } : {}),
      ...(ref.syntheticDocumentHash ? { contentHash: ref.syntheticDocumentHash } : {}),
    },
  );
  if (out.cursorError) {
    return textResult(out.text, true);
  }
  if (args.clear === true) {
    const upToTs = includeBody || includeShape ? (maxSnapTs > 0 ? maxSnapTs : readStartedAt) : undefined;
    if (wb && tabId) wb.agentClearDebug?.(sessionId, tabId, "network", upToTs);
    else pwDebug?.clear(page, "network", upToTs);
    ref.mockHits = undefined;
    ref.mockMethodMismatches = undefined;
    ref.mockBlockedRequests = undefined;
    ref.mockUnmatchedPassthroughCount = undefined;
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
    (await host.payloadSpill.spillPayloadResult(sessionId, "get_network", out.text, BUDGET.payloadHeadMaxChars)) ?? out.text,
  );
}

/** `get_network_errors`：network 错误摘要（与 get_network 同一 host 注入面）。 */
export async function runNetworkErrorsTool(
  host: NetworkToolHost,
  sessionId: string,
  ref: PageRuntimeSession,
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
  const sourceFilter = parseSourceFilterArg(args.source);
  const filter =
    since !== undefined ||
    methodExclude?.length ||
    urlPattern !== undefined ||
    sourceFilter !== undefined ||
    args.includePreviousDocument !== true ||
    opts?.pageId ||
    ref.syntheticDocumentUrl
      ? {
          since,
          methodExclude,
          urlPattern,
          ...(sourceFilter ? { source: sourceFilter } : {}),
          includePreviousDocument: args.includePreviousDocument === true,
          ...(opts?.pageId ? { pageId: opts.pageId } : {}),
          ...(ref.syntheticDocumentUrl ? { documentUrl: ref.syntheticDocumentUrl } : {}),
          ...(ref.syntheticDocumentHash ? { contentHash: ref.syntheticDocumentHash } : {}),
        }
      : undefined;
  const hasStructuredErrors = (snap.netErrorEntries?.length ?? 0) > 0;
  const entriesSource = hasStructuredErrors || (snap.navigationId ?? 0) > 1
    ? (snap.netErrorEntries ?? [])
    : snap.netErrors;
  const out = formatErrorEntriesResult(snap, entriesSource, filter);
  if (args.clear === true) {
    if (wb && tabId) wb.agentClearDebug?.(sessionId, tabId, "network");
    else pwDebug?.clear(page, "network");
    ref.mockHits = undefined;
    ref.mockMethodMismatches = undefined;
    ref.mockBlockedRequests = undefined;
  }
  return textResult(out.text);
}
