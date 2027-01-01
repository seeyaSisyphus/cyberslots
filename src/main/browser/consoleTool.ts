import type { Page } from "playwright-core";

import { L } from "../i18n";
import { log } from "../log/logger";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { inspectOriginChangedText } from "./approvalText";
import {
  classifyConsoleEntrySource,
  matchesSourceFilter,
  SOURCE_FILTER_VALUES,
  type SourceFilter,
} from "./consoleSourceKind";
import {
  buildConsoleCursorBinding,
  formatConsoleResult,
  formatErrorEntriesResult,
  type ConsoleFilter,
} from "./dataTools";
import { sliceDebugWindow } from "../util/debugWindowProjection";
import { resolveConsoleSourceMaps } from "./diagnosticsTool";
import type { ErrorEnvelopeDiagnostics } from "./errorEnvelope";
import { markSkipErrorEnvProbe } from "./pageEnvironment";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import type { PwDebugCollectorLike } from "./pwDebugCollector";
import { staleSessionText, textResult, type PageToolResult } from "./toolResult";
import type { PayloadSpiller } from "./payloadSpill";
import { maskSensitiveInlineText } from "@shared/sensitiveText";
import { truncate } from "@shared/text";
import { redactTextUrls } from "../util/urlRedact";
import { BUDGET } from "./budget";
import { clampInt, hostOf, inspectOriginChanged, originKeyOfUrl, safePageUrl } from "./snapshotWire";

export interface ConsoleToolHost {
  readonly payloadSpill: PayloadSpiller;
  readonly pwDebug?: PwDebugCollectorLike;
  builtinWebBrowser(): WebBrowserService | undefined;
  builtinTabIdForPage(sessionId: string, ref: PageRuntimeSession, page: Page): Promise<string | undefined>;
}

export interface ConsoleToolOptions {
  assertContext?: () => string | undefined;
  expectedOrigin?: string;
  signal?: AbortSignal;
  pageId?: string;
}

function parseSourceArg(raw: unknown): SourceFilter | undefined {
  return typeof raw === "string" && (SOURCE_FILTER_VALUES as readonly string[]).includes(raw)
    ? (raw as SourceFilter)
    : undefined;
}

export async function runConsoleTool(
  host: ConsoleToolHost,
  sessionId: string,
  ref: PageRuntimeSession,
  page: Page,
  args: Record<string, unknown>,
  opts?: ConsoleToolOptions,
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
  const limit = clampInt(args.limit, BUDGET.devtoolsMaxLimit, BUDGET.devtoolsDefaultLimit);
  const since = typeof args.since === "number" && Number.isFinite(args.since) ? args.since : undefined;
  const level = typeof args.level === "string" && args.level.trim() ? args.level.trim() : undefined;
  const source = parseSourceArg(args.source);
  const fields = Array.isArray(args.fields)
    ? (args.fields as unknown[]).filter((f): f is string => typeof f === "string" && !!f.trim()).map((f) => f.trim())
    : undefined;
  const cursor = typeof args.cursor === "string" && args.cursor.trim() ? args.cursor.trim() : undefined;
  const snap = wb && tabId
    ? await wb.agentDebugSnapshot(sessionId, tabId).catch(() => null)
    : await pwDebug!.consoleSnapshot(page).catch(() => null);
  const snapErr = ctxErr();
  if (snapErr) return markSkipErrorEnvProbe(textResult(snapErr, true));
  if (!snap) return textResult(L("目标标签页采集缓冲不可用", "Target tab capture buffer is unavailable"), true);
  if (inspectOriginChanged(page, snap.url, pageOriginBefore, opts?.expectedOrigin)) {
    return markSkipErrorEnvProbe(textResult(inspectOriginChangedText(), true));
  }
  const consoleFilter: ConsoleFilter = {
    since,
    level,
    ...(source ? { source } : {}),
    includePreviousDocument: args.includePreviousDocument === true,
    ...(opts?.pageId ? { pageId: opts.pageId } : {}),
    sessionId,
    ...(fields?.length ? { fields } : {}),
    ...(cursor ? { cursor } : {}),
    ...(ref.syntheticDocumentUrl ? { documentUrl: ref.syntheticDocumentUrl } : {}),
    ...(ref.syntheticDocumentHash ? { contentHash: ref.syntheticDocumentHash } : {}),
  };
  let targetSnap = snap;
  if (args.resolveSourceMaps === true) {
    const levelFilter = level?.toLowerCase();
    const filteredForMaps = snap.console.filter((e) => {
      const navEntry = e as typeof e & { navigationId?: number };
      if (args.includePreviousDocument !== true && navEntry.navigationId !== undefined && snap.navigationId !== undefined && navEntry.navigationId !== snap.navigationId) return false;
      if (since !== undefined && e.ts < since) return false;
      if (levelFilter && e.level.toLowerCase() !== levelFilter) return false;
      if (
        source &&
        source !== "all" &&
        !matchesSourceFilter(classifyConsoleEntrySource({ source: e.source, text: e.text }, snap.url), source)
      ) {
        return false;
      }
      return true;
    });
    const mapSlice = sliceDebugWindow(filteredForMaps, {
      limit,
      cursor,
      binding: buildConsoleCursorBinding(snap, consoleFilter),
    });
    if (!mapSlice.ok) {
      const earlyErr = formatConsoleResult(snap, limit, consoleFilter);
      return textResult(earlyErr.text, true);
    }
    const candidates = mapSlice.items;
    const resolved = await resolveConsoleSourceMaps(page, candidates, opts?.signal);
    const postErr = ctxErr();
    if (postErr) return markSkipErrorEnvProbe(textResult(postErr, true));
    if (inspectOriginChanged(page, snap.url, pageOriginBefore, opts?.expectedOrigin)) {
      return markSkipErrorEnvProbe(textResult(inspectOriginChangedText(), true));
    }
    if (snap.navigationId !== undefined) {
      let navStillMatches = true;
      if (wb && tabId) {
        if (typeof wb.agentEvidenceProjection === "function") {
          const meta = ref.bucket.builtinPageMeta.get(page);
          const proj = meta ? wb.agentEvidenceProjection(sessionId, meta.epoch, tabId) : undefined;
          navStillMatches = Boolean(proj && proj.documentSeq === snap.navigationId);
        }
      } else if (pwDebug?.currentNavigationId) {
        const curNavId = pwDebug.currentNavigationId(page);
        navStillMatches = curNavId !== undefined && curNavId === snap.navigationId;
      }
      if (!navStillMatches) {
        return markSkipErrorEnvProbe(
          textResult(
            L(
              "SourceMap 解析期间页面已发生新文档导航或页签失配，请重新调用 get_console 获取最新文档快照",
              "Page navigated to a new document or tab identity changed while resolving source maps; re-call get_console for the current document",
            ),
            true,
          ),
        );
      }
    }
    // 只解析候选，但把结果合并回原快照：若直接用 resolved 替换 console，total 会被预先 slice 的 limit 截小。
    const resolvedById = new Map(resolved.map((entry) => [entry.id, entry]));
    targetSnap = { ...snap, console: snap.console.map((entry) => resolvedById.get(entry.id) ?? entry) };
  }
  const out = formatConsoleResult(targetSnap, limit, consoleFilter);
  if (out.cursorError) {
    return textResult(out.text, true);
  }
  if (args.clear === true) {
    let upToTs = 0;
    for (const e of snap.console) if (e.ts > upToTs) upToTs = e.ts;
    if (wb && tabId) wb.agentClearDebug?.(sessionId, tabId, "console", upToTs > 0 ? upToTs : undefined);
    else pwDebug?.clear(page, "console", upToTs > 0 ? upToTs : undefined);
  }
  log.info("browser", "console buffer exported", {
    sessionId,
    origin: hostOf(snap.url),
    count: out.count,
  });
  return textResult(
    (await host.payloadSpill.spillPayloadResult(sessionId, "get_console", out.text, BUDGET.payloadHeadMaxChars)) ?? out.text,
  );
}

/** `get_console_errors`：console 错误摘要（与 get_console 同一 host 注入面）。 */
export async function runConsoleErrorsTool(
  host: ConsoleToolHost,
  sessionId: string,
  ref: PageRuntimeSession,
  page: Page,
  args: Record<string, unknown> = {},
  opts?: ConsoleToolOptions,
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
  const snap = wb && tabId
    ? await wb.agentDebugSnapshot(sessionId, tabId).catch(() => null)
    : await pwDebug!.consoleSnapshot(page).catch(() => null);
  const snapErr = ctxErr();
  if (snapErr) return markSkipErrorEnvProbe(textResult(snapErr, true));
  if (!snap) return textResult(L("目标标签页采集缓冲不可用", "Target tab capture buffer is unavailable"), true);
  if (inspectOriginChanged(page, snap.url, pageOriginBefore, opts?.expectedOrigin)) {
    return markSkipErrorEnvProbe(textResult(inspectOriginChangedText(), true));
  }
  const since = typeof args.since === "number" && Number.isFinite(args.since) ? args.since : undefined;
  const sourceFilter = parseSourceArg(args.source);
  const hasStructuredErrors = (snap.consoleErrorEntries?.length ?? 0) > 0;
  const entriesSource = hasStructuredErrors || (snap.navigationId ?? 0) > 1
    ? (snap.consoleErrorEntries ?? [])
    : snap.consoleErrors;
  const out = formatErrorEntriesResult(
    snap,
    entriesSource,
    since !== undefined ||
      sourceFilter !== undefined ||
      args.includePreviousDocument !== true ||
      opts?.pageId ||
      ref.syntheticDocumentUrl
      ? {
          since,
          ...(sourceFilter ? { source: sourceFilter } : {}),
          includePreviousDocument: args.includePreviousDocument === true,
          ...(opts?.pageId ? { pageId: opts.pageId } : {}),
          ...(ref.syntheticDocumentUrl ? { documentUrl: ref.syntheticDocumentUrl } : {}),
          ...(ref.syntheticDocumentHash ? { contentHash: ref.syntheticDocumentHash } : {}),
        }
      : undefined,
  );
  if (args.clear === true) {
    if (wb && tabId) wb.agentClearDebug?.(sessionId, tabId, "console");
    else pwDebug?.clear(page, "console");
  }
  return textResult(out.text);
}

/** `clear_console`：清空 console / network 错误与事件缓冲，便于在交互前复位基线。 */
export async function runClearConsoleTool(
  host: ConsoleToolHost,
  sessionId: string,
  ref: PageRuntimeSession,
  page: Page,
  args: Record<string, unknown> = {},
): Promise<PageToolResult> {
  const wb = host.builtinWebBrowser();
  const tabId = wb ? await host.builtinTabIdForPage(sessionId, ref, page) : undefined;
  const pwDebug = !wb ? host.pwDebug : undefined;
  if ((!wb || !tabId) && !pwDebug) return textResult(L("数据采集工具仅在 builtin 浏览器模式可用", "Data collection tools are only available in built-in browser mode"), true);
  const rawTarget = typeof args.target === "string" ? args.target : "all";
  const target: "console" | "network" | "all" =
    rawTarget === "console" || rawTarget === "network" ? rawTarget : "all";
  const ok = wb && tabId
    ? (wb.agentClearDebug?.(sessionId, tabId, target) ?? false)
    : (pwDebug?.clear(page, target) ?? false);
  if (!ok) return textResult(L("目标标签页采集缓冲不可用", "Target tab capture buffer is unavailable"), true);
  if (target === "network" || target === "all") {
    ref.mockHits = undefined;
    ref.mockMethodMismatches = undefined;
    ref.mockBlockedRequests = undefined;
  }
  return textResult(JSON.stringify({ cleared: true, target, ts: Date.now() }));
}

/** 供 evaluate_script 超时诊断读取最近脱敏 console 摘要（best-effort，不抛错）。 */
export async function readRecentConsoleSummary(
  host: Pick<ConsoleToolHost, "builtinWebBrowser" | "builtinTabIdForPage" | "pwDebug">,
  sessionId: string,
  ref: PageRuntimeSession,
  page: Page,
  limit = 5,
  levelFilter?: "error",
): Promise<Array<{ level: string; text: string; ts: number }> | undefined> {
  try {
    const wb = host.builtinWebBrowser();
    const tabId = wb ? await host.builtinTabIdForPage(sessionId, ref, page) : undefined;
    const pwDebug = !wb ? host.pwDebug : undefined;
    const snap =
      wb && tabId
        ? await wb.agentDebugSnapshot(sessionId, tabId).catch(() => null)
        : pwDebug
          ? await pwDebug.consoleSnapshot(page).catch(() => null)
          : null;
    if (!snap?.console?.length) return undefined;
    const currentDocument = typeof snap.navigationId === "number"
      ? snap.console.filter((entry) => (entry as typeof entry & { navigationId?: number }).navigationId === snap.navigationId)
      : snap.console;
    const filtered = levelFilter
      ? currentDocument.filter((entry) => entry.level === levelFilter)
      : currentDocument;
    if (filtered.length === 0) return undefined;
    return filtered.slice(-Math.max(1, limit)).map((entry) => ({
      level: entry.level,
      text: truncate(maskSensitiveInlineText(redactTextUrls(entry.text, "full")), 160),
      ts: entry.ts,
    }));
  } catch {
    return undefined;
  }
}

/** 供 ToolPipeline 结构化错误信封附着只读脱敏 console 错误摘要（零页面求值、不抛错；先按 error 过滤再切片）。 */
export async function sampleBrowserDiagnostics(
  host: Pick<ConsoleToolHost, "builtinWebBrowser" | "builtinTabIdForPage" | "pwDebug">,
  sessionId: string,
  ref: PageRuntimeSession | undefined,
  page: Page | undefined,
  limit = 5,
): Promise<ErrorEnvelopeDiagnostics | undefined> {
  if (!ref || !page) return undefined;
  const recentConsoleErrors = await readRecentConsoleSummary(
    host,
    sessionId,
    ref,
    page,
    limit,
    "error",
  );
  if (!recentConsoleErrors?.length) return undefined;
  return { recentConsoleErrors };
}
