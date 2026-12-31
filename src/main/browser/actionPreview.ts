/**
 * 审批卡动作预览（契约 448 叶子）：只读现有页面桶，截图/数据访问与外发知悉
 * 在同一处组装；不 import BrowserService、Electron 或全局单例。
 */

import type { Page } from "playwright-core";

import type { BrowserActionPreview, EngineId } from "@shared/types";

import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { L } from "../i18n";
import { buildTaintedApprovalPreview, taintedActionSummary } from "./browserSecretTaintGuard";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import type { SessionBucket } from "./sessionBucket";
import { BUDGET } from "./budget";
import { redactUrlForTool } from "../util/urlRedact";
import type { BrowserToolDef } from "./toolDefs";
import { effectiveTier } from "./toolSpec";
import { clampInt, originKeyOfUrl } from "./snapshotWire";
import { extractMockBodyPathBasenames } from "./mockRouteSpec";
import { parseStorageType } from "./storageArgs";

/** 连续写动作复用最近截图的窗口。 */
export const PREVIEW_SCREENSHOT_REUSE_MS = 2_500;

interface PreviewCast {
  hideOverlay(): Promise<void>;
}

/** BrowserService 的结构注入面（只列预览真正消费的成员）。 */
export interface ActionPreviewHost {
  readonly pages: Map<string, SessionBucket>;
  readonly screencasts: Map<string, PreviewCast>;
  readonly sessionInfo?: (
    sessionId: string,
  ) => { engine?: EngineId } | undefined;
  resolveProbePage(
    sessionId: string,
    toolName?: string,
    args?: Record<string, unknown>,
  ): Promise<Page | undefined>;
  probeActionSensitive(
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
  ): Promise<boolean>;
  captureJpeg(ref: PageRuntimeSession, page: Page): Promise<string | undefined>;
  builtinWebBrowser(): WebBrowserService | undefined;
  builtinTabIdForPage(
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
  ): Promise<string | undefined>;
  isActionContextTainted?(
    sessionId: string,
    args: Record<string, unknown>,
    toolName?: string,
  ): boolean;
}

/** 审批卡动作回放素材：截图 + 敏感字段探测 + inspect 数据访问 + 外发知悉。 */
export async function buildActionPreview(
  host: ActionPreviewHost,
  def: BrowserToolDef,
  args: Record<string, unknown>,
  summary: string,
  sessionId: string,
  taintedOverride?: boolean,
): Promise<BrowserActionPreview> {
  if (taintedOverride === true || host.isActionContextTainted?.(sessionId, args, def.name)) {
    return buildTaintedApprovalPreview(
      def,
      args,
      taintedActionSummary(def.name),
      host.sessionInfo?.(sessionId)?.engine,
    );
  }
  const tier = effectiveTier(def, args);
  const preview: BrowserActionPreview = {
    tool: def.name,
    tier,
    summary,
  };
  if (typeof args.selector === "string") preview.selector = args.selector;
  if (typeof args.x === "number") preview.x = args.x;
  if (typeof args.y === "number") preview.y = args.y;

  if (await host.probeActionSensitive(sessionId, def, args))
    preview.sensitive = true;

  // 审批路径不建页：只读解析实际动作页；失败时只降级为无截图，不阻断审批。
  const page = await host.resolveProbePage(sessionId, def.name, args).catch(() => undefined);
  const bucket = page ? host.pages.get(sessionId) : undefined;
  const ref = bucket && page ? bucket.ensurePageSession(page) : undefined;
  if (bucket && ref && page) {
    // 探测窗口内可能有并行 annotate；hide 必须紧贴截图/复用，不能把标注拍进审批卡。
    await Promise.all([
      host.screencasts.get(sessionId)?.hideOverlay(),
      ref.recording?.cast.hideOverlay(),
    ]);
    try {
      const cacheCurrent = bucket.activePage() === page;
      const currentUrl = page.url();
      if (
        cacheCurrent &&
        ref.screenshot &&
        ref.screenshotUrl !== undefined &&
        ref.screenshotUrl === currentUrl &&
        ref.screenshotAt > 0 &&
        Date.now() - ref.screenshotAt < PREVIEW_SCREENSHOT_REUSE_MS
      ) {
        preview.previewImage = ref.screenshot;
      } else {
        const data = await host.captureJpeg(ref, page);
        if (data) {
          const image = `data:image/jpeg;base64,${data}`;
          if (cacheCurrent) {
            ref.screenshot = image;
            ref.screenshotUrl = currentUrl;
            ref.screenshotAt = Date.now();
          }
          // 绑定页与动作页不同：只展示本次正确截图，不写共享缓存。
          preview.previewImage = image;
        }
      }
      const isDataAccessTool =
        def.name === "get_console" ||
        def.name === "get_console_errors" ||
        def.name === "get_network" ||
        def.name === "get_network_errors" ||
        def.name === "get_storage";
      if (tier === "inspect" && isDataAccessTool) {
        const wb = host.builtinWebBrowser();
        const tabId = wb
          ? await host.builtinTabIdForPage(sessionId, ref, page)
          : undefined;
        const snap = wb && tabId
          ? await wb.agentDebugSnapshot(sessionId, tabId).catch(() => null)
          : null;
        const storageKindType =
          def.name === "get_storage" ? parseStorageType(args.storageType) : undefined;
        const category: NonNullable<BrowserActionPreview["dataAccess"]>["category"] =
          def.name === "get_console" || def.name === "get_console_errors"
            ? "console"
            : def.name === "get_network" || def.name === "get_network_errors"
              ? "network"
              : storageKindType === "session"
                ? "sessionStorage"
                : storageKindType === "cookies"
                  ? "cookies"
                  : storageKindType === "indexeddb"
                    ? "indexeddb"
                    : "localStorage";
        const count =
          def.name === "get_console"
            ? clampInt(args.limit, BUDGET.devtoolsMaxLimit, BUDGET.devtoolsDefaultLimit)
            : def.name === "get_network"
              ? clampInt(args.limit, 1000, BUDGET.devtoolsDefaultLimit)
              : undefined;
        let crossOriginHosts: string[] | undefined;
        if (category === "network" && snap) {
          const pageOrigin = originKeyOfUrl(snap.url || currentUrl);
          const urls =
            def.name === "get_network_errors"
              ? (snap.netErrorEntries?.map((e) => e.url) ?? [])
              : (snap.network?.map((e) => e.url) ?? []);
          const hosts = new Set<string>();
          for (const rawUrl of urls) {
            if (!rawUrl || !/^https?:/i.test(rawUrl)) continue;
            const entryOrigin = originKeyOfUrl(rawUrl);
            if (entryOrigin && pageOrigin && entryOrigin !== pageOrigin) {
              try {
                const h = new URL(rawUrl).hostname.toLowerCase();
                if (h) hosts.add(h);
              } catch {
                /* ignore invalid url */
              }
            }
          }
          if (hosts.size > 0) {
            crossOriginHosts = [...hosts].sort().slice(0, 12);
          }
        }
        const netHasResponseFile =
          def.name === "get_network" &&
          typeof args.responseFilePath === "string" &&
          args.responseFilePath.trim().length > 0;
        preview.dataAccess = {
          category,
          title:
            snap?.title ??
            ((await page.title().catch(() => "")) || redactUrlForTool(page.url())),
          url: redactUrlForTool(snap?.url ?? page.url()),
          count,
          ...(crossOriginHosts ? { crossOriginHosts } : {}),
          values: def.name === "get_storage" && args.values === true,
          includeBody:
            def.name === "get_network" && (args.includeBody === true || netHasResponseFile),
        };
        if (def.name === "get_storage" && wb && tabId && storageKindType && storageKindType !== "indexeddb") {
          const st = storageKindType;
          const storage =
            st !== "local"
              ? await wb
                  .agentStorageSnapshot(sessionId, tabId, false, undefined, undefined, st)
                  .catch(() => null)
              : await wb
                  .agentStorageSnapshot(sessionId, tabId, false)
                  .catch(() => null);
          const requestedKeys = Array.isArray(args.keys)
            ? (args.keys as unknown[])
                .filter(
                  (k): k is string => typeof k === "string" && !!k.trim(),
                )
                .map((k) => k.trim())
            : undefined;
          const prefix =
            typeof args.prefix === "string" && args.prefix.trim().length > 0
              ? args.prefix
              : undefined;
          const allKeys = storage?.entries.map(([key]) => key) ?? [];
          const filteredKeys = prefix
            ? allKeys.filter((k) => k.startsWith(prefix))
            : allKeys;
          const targetKeys = requestedKeys
            ? prefix
              ? requestedKeys.filter((k) => k.startsWith(prefix))
              : requestedKeys
            : filteredKeys;
          preview.dataAccess.count = targetKeys.length;
          preview.dataAccess.keys = targetKeys.slice(0, 12);
        }
      }
    } catch {
      /* 截图/数据访问失败不阻塞审批 */
    }
  }

  const engine = host.sessionInfo?.(sessionId)?.engine;
  const hostLabel = host.builtinWebBrowser()
    ? L("内置浏览器目标页", "Built-in browser target page")
    : L("目标页", "Target page");
  const storageKind =
    args.storageType === "session"
      ? "sessionStorage"
      : args.storageType === "cookies"
        ? "Cookies"
        : args.storageType === "indexeddb"
          ? "IndexedDB"
          : "localStorage";
  const mockBodyFiles = def.name === "mock_route" ? extractMockBodyPathBasenames(args) : [];
  preview.outbound = {
    captures:
      tier === "inspect"
        ? def.name === "downloads"
          ? L(
              "读取已完成下载文件内容（downloads read，上限 8 KB，敏感文本与 URL 自动脱敏，不回传绝对路径；可按该来源域本会话授权）",
              "Read completed downloaded file contents (downloads read, <= 8 KB cap, sensitive text and URLs redacted, no absolute path returned; session-grantable per source origin)",
            )
          : def.name === "memory_snapshot"
          ? args.mode === "heap"
            ? L(
                "目标页完整 V8 堆快照文件（.heapsnapshot，仅写盘路径回执，不回传原始堆数据；恒逐次审批）",
                "Full V8 heap snapshot file (.heapsnapshot) for target page (only returns saved path, not raw heap data; per-call approval required)",
              )
            : L(
                "目标页内存指标 / GC 差值 / V8 分配采样摘要",
                "Target page memory metrics / GC diff / V8 allocation sampling summary",
              )
          : def.name === "code_coverage"
            ? L(
                `目标页 JS/CSS 代码覆盖率统计与脱敏资源 URL 清单${args.reload === true ? "（将 reload 页面）" : ""}`,
                `Target page JS/CSS code coverage stats and redacted asset URLs${args.reload === true ? " (will reload page)" : ""}`,
              )
            : def.name === "get_storage"
              ? args.values === true
                ? L(
                    `${hostLabel} ${storageKind} 键值（逐次审批放行后按有界摘要/原文返回，不自动打码）`,
                    `${hostLabel} ${storageKind} keys and values (returned bounded/raw after per-call approval; not redacted)`,
                  )
                : L(
                    `${hostLabel} ${storageKind} 键清单与长度（不回传键值）`,
                    `${hostLabel} ${storageKind} key list and lengths (values not returned)`,
                  )
              : def.name === "get_network" || def.name === "get_network_errors"
                ? def.name === "get_network" &&
                  typeof args.responseFilePath === "string" &&
                  args.responseFilePath.trim().length > 0
                  ? L(
                      `${hostLabel} network 响应正文将被抓取并写入本地文件（脱敏处理，回执仅返回路径与摘要）`,
                      `${hostLabel} network response body will be captured and written to a local file (redacted; receipt returns path and summary only)`,
                    )
                  : args.includeBody === true
                    ? L(
                        `${hostLabel} network 请求与响应正文摘要（URL/头/正文经脱敏）`,
                        `${hostLabel} network requests and response bodies summary (URLs/headers/bodies redacted)`,
                      )
                    : L(
                        `${hostLabel} network 请求元数据摘要（不回传响应正文）`,
                        `${hostLabel} network request metadata summary (response bodies not returned)`,
                      )
                : L(
                    `${hostLabel} console 日志缓冲摘要（URL 与行内敏感信息经脱敏）`,
                    `${hostLabel} console log buffer summary (URLs and inline secrets redacted)`,
                  )
        : mockBodyFiles.length > 0
          ? L(
              `读取本地文件（${mockBodyFiles.join(", ")}）并作为页面响应外发，以及当前页面截图与动作结果（恒逐次审批）`,
              `Read local file(s) (${mockBodyFiles.join(", ")}) and deliver as page response, plus current page screenshot and action result (per-call approval)`,
            )
          : L(
              "当前页面截图与动作结果（回执文本/截图）",
              "Current page screenshot and action result (receipt text/screenshot)",
            ),
    endpoint: engine
      ? L(`${engine} 引擎的模型端点`, `Model endpoint of ${engine} engine`)
      : L("当前会话引擎的模型端点", "Model endpoint of current session engine"),
  };
  return preview;
}
