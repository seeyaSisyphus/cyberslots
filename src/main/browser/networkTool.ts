import type { Page } from "playwright-core";

import { log } from "../log/logger";
import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { countNetworkBodyFailures, formatErrorEntriesResult, formatNetworkResult } from "./dataTools";
import type { PageRef } from "./pageRef";
import { textResult, type PageToolResult } from "./toolResult";
import type { PayloadSpiller } from "./payloadSpill";
import { BUDGET } from "./policy";
import { clampInt, hostOf } from "./snapshotWire";

export interface NetworkToolHost {
  readonly payloadSpill: PayloadSpiller;
  builtinWebBrowser(): WebBrowserService | undefined;
  builtinTabIdForPage(sessionId: string, ref: PageRef, page: Page): Promise<string | undefined>;
}

export async function runNetworkTool(
  host: NetworkToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
): Promise<PageToolResult> {
  const wb = host.builtinWebBrowser();
  const tabId = wb ? await host.builtinTabIdForPage(sessionId, ref, page) : undefined;
  if (!wb || !tabId) return textResult("数据采集工具仅在 builtin 浏览器模式可用", true);
  const limit = clampInt(args.limit, 100, BUDGET.devtoolsDefaultLimit);
  const includeBody = args.includeBody === true;
  const snap = await wb.agentDebugSnapshot(sessionId, tabId).catch(() => null);
  if (!snap) return textResult("目标标签页采集缓冲不可用", true);
  const bodies = includeBody
    ? await wb.agentNetworkBodies(sessionId, tabId, snap.network.slice(-limit).map((entry) => entry.id))
    : undefined;
  const out = formatNetworkResult(snap, limit, includeBody, bodies, ref.mockHits);
  log.info("browser", "network buffer exported", {
    sessionId,
    origin: hostOf(snap.url),
    count: out.count,
    includeBody,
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
): Promise<PageToolResult> {
  const wb = host.builtinWebBrowser();
  const tabId = wb ? await host.builtinTabIdForPage(sessionId, ref, page) : undefined;
  if (!wb || !tabId) return textResult("数据采集工具仅在 builtin 浏览器模式可用", true);
  const snap = await wb.agentDebugSnapshot(sessionId, tabId).catch(() => null);
  if (!snap) return textResult("目标标签页采集缓冲不可用", true);
  return textResult(formatErrorEntriesResult(snap, snap.netErrors).text);
}
