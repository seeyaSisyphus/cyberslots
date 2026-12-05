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
import { formatConsoleResult, formatErrorEntriesResult } from "./dataTools";
import { resolveConsoleSourceMaps } from "./diagnosticsTool";
import { markSkipErrorEnvProbe } from "./pageEnvironment";
import type { PageRef } from "./pageRef";
import type { PwDebugCollectorLike } from "./pwDebugCollector";
import { staleSessionText, textResult, type PageToolResult } from "./toolResult";
import type { PayloadSpiller } from "./payloadSpill";
import { BUDGET, maskSensitiveInlineText, redactTextUrls, truncate } from "./policy";
import { clampInt, hostOf, inspectOriginChanged, originKeyOfUrl, safePageUrl } from "./snapshotWire";

export interface ConsoleToolHost {
  readonly payloadSpill: PayloadSpiller;
  readonly pwDebug?: PwDebugCollectorLike;
  builtinWebBrowser(): WebBrowserService | undefined;
  builtinTabIdForPage(sessionId: string, ref: PageRef, page: Page): Promise<string | undefined>;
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
  ref: PageRef,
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
  const snap = wb && tabId
    ? await wb.agentDebugSnapshot(sessionId, tabId).catch(() => null)
    : await pwDebug!.consoleSnapshot(page).catch(() => null);
  const snapErr = ctxErr();
  if (snapErr) return markSkipErrorEnvProbe(textResult(snapErr, true));
  if (!snap) return textResult(L("目标标签页采集缓冲不可用", "Target tab capture buffer is unavailable"), true);
  if (inspectOriginChanged(page, snap.url, pageOriginBefore, opts?.expectedOrigin)) {
    return markSkipErrorEnvProbe(textResult(inspectOriginChangedText(), true));
  }
  let targetSnap = snap;
  if (args.resolveSourceMaps === true) {
    const levelFilter = level?.toLowerCase();
    const candidates = snap.console
      .filter((e) => {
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
      })
      .slice(-limit);
    const resolved = await resolveConsoleSourceMaps(page, candidates, opts?.signal);
    const postErr = ctxErr();
    if (postErr) return markSkipErrorEnvProbe(textResult(postErr, true));
    if (inspectOriginChanged(page, snap.url, pageOriginBefore, opts?.expectedOrigin)) {
      return markSkipErrorEnvProbe(textResult(inspectOriginChangedText(), true));
    }
    targetSnap = { ...snap, console: resolved };
  }
  const out = formatConsoleResult(
    targetSnap,
    limit,
    since !== undefined || level !== undefined || source !== undefined || args.includePreviousDocument !== true || opts?.pageId
      ? {
          since,
          level,
          ...(source ? { source } : {}),
          includePreviousDocument: args.includePreviousDocument === true,
          ...(opts?.pageId ? { pageId: opts.pageId } : {}),
        }
      : undefined,
  );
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
    host.payloadSpill.spillPayloadResult(sessionId, "get_console", out.text, BUDGET.payloadHeadMaxChars) ?? out.text,
  );
}

/** `get_console_errors`：console 错误摘要（与 get_console 同一 host 注入面）。 */
export async function runConsoleErrorsTool(
  host: ConsoleToolHost,
  sessionId: string,
  ref: PageRef,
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
  const entriesSource = snap.consoleErrorEntries?.length ? snap.consoleErrorEntries : snap.consoleErrors;
  const out = formatErrorEntriesResult(
    snap,
    entriesSource,
    since !== undefined || sourceFilter !== undefined || args.includePreviousDocument !== true || opts?.pageId
      ? {
          since,
          ...(sourceFilter ? { source: sourceFilter } : {}),
          includePreviousDocument: args.includePreviousDocument === true,
          ...(opts?.pageId ? { pageId: opts.pageId } : {}),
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
  ref: PageRef,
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
  ref: PageRef,
  page: Page,
  limit = 5,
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
    return snap.console.slice(-Math.max(1, limit)).map((entry) => ({
      level: entry.level,
      text: truncate(maskSensitiveInlineText(redactTextUrls(entry.text, "full")), 160),
      ts: entry.ts,
    }));
  } catch {
    return undefined;
  }
}
