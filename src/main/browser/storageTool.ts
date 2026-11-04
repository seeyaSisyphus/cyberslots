import type { Page } from "playwright-core";

import { log } from "../log/logger";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { formatStorageResult } from "./dataTools";
import type { PageRef } from "./pageRef";
import { textResult, type PageToolResult } from "./toolResult";

export interface StorageToolHost {
  builtinWebBrowser(): WebBrowserService | undefined;
  builtinTabIdForPage(sessionId: string, ref: PageRef, page: Page): Promise<string | undefined>;
}

export async function runStorageTool(
  host: StorageToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
): Promise<PageToolResult> {
  const wb = host.builtinWebBrowser();
  const tabId = wb ? await host.builtinTabIdForPage(sessionId, ref, page) : undefined;
  if (!wb || !tabId) return textResult("数据采集工具仅在 builtin 浏览器模式可用", true);
  const values = args.values === true;
  const keys = Array.isArray(args.keys)
    ? (args.keys as unknown[])
        .filter((key): key is string => typeof key === "string" && !!key.trim())
        .map((key) => key.trim())
    : undefined;
  const snap = await wb.agentStorageSnapshot(sessionId, tabId, values, keys).catch(() => null);
  if (!snap) return textResult("localStorage 不可用（非 http(s) 页或 CDP DOMStorage 域失败）", true);
  const out = formatStorageResult(snap, values);
  log.info("browser", "localStorage exported", {
    sessionId,
    origin: snap.origin,
    count: out.count,
    values,
    keys: keys?.length ?? 0,
  });
  return textResult(out.text);
}
