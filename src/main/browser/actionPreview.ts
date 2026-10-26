/**
 * 审批卡动作预览（契约 448 叶子）：只读现有页面桶，截图/数据访问与外发知悉
 * 在同一处组装；不 import BrowserService、Electron 或全局单例。
 */

import type { Page } from "playwright-core";

import type { BrowserActionPreview, EngineId } from "@shared/types";

import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import type { PageRef } from "./pageRef";
import {
  BUDGET,
  redactUrlForTool,
  type BrowserToolDef,
} from "./policy";
import { clampInt } from "./snapshotWire";

/** 连续写动作复用最近截图的窗口。 */
export const PREVIEW_SCREENSHOT_REUSE_MS = 2_500;

interface PreviewCast {
  hideOverlay(): Promise<void>;
}

/** BrowserService 的结构注入面（只列预览真正消费的成员）。 */
export interface ActionPreviewHost {
  readonly pages: Map<string, PageRef>;
  readonly screencasts: Map<string, PreviewCast>;
  readonly sessionInfo?: (
    sessionId: string,
  ) => { engine?: EngineId } | undefined;
  resolveProbePage(sessionId: string): Promise<Page | undefined>;
  probeActionSensitive(
    sessionId: string,
    def: BrowserToolDef,
    args: Record<string, unknown>,
  ): Promise<boolean>;
  captureJpeg(ref: PageRef, page: Page): Promise<string | undefined>;
  builtinWebBrowser(): WebBrowserService | undefined;
  builtinTabIdForPage(
    sessionId: string,
    ref: PageRef,
    page: Page,
  ): Promise<string | undefined>;
}

/** 审批卡动作回放素材：截图 + 敏感字段探测 + inspect 数据访问 + 外发知悉。 */
export async function buildActionPreview(
  host: ActionPreviewHost,
  def: BrowserToolDef,
  args: Record<string, unknown>,
  summary: string,
  sessionId: string,
): Promise<BrowserActionPreview> {
  const preview: BrowserActionPreview = {
    tool: def.name,
    tier: def.tier,
    summary,
  };
  if (typeof args.selector === "string") preview.selector = args.selector;
  if (typeof args.x === "number") preview.x = args.x;
  if (typeof args.y === "number") preview.y = args.y;

  if (await host.probeActionSensitive(sessionId, def, args))
    preview.sensitive = true;

  // 审批路径不建页：只读解析实际动作页；失败时只降级为无截图，不阻断审批。
  const page = await host.resolveProbePage(sessionId).catch(() => undefined);
  const ref = page ? host.pages.get(sessionId) : undefined;
  if (ref && page) {
    // 探测窗口内可能有并行 annotate；hide 必须紧贴截图/复用，不能把标注拍进审批卡。
    await host.screencasts.get(sessionId)?.hideOverlay();
    try {
      const cacheCurrent = ref.page === page;
      if (
        cacheCurrent &&
        ref.screenshot &&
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
            ref.screenshotAt = Date.now();
          }
          // 绑定页与动作页不同：只展示本次正确截图，不写共享缓存。
          preview.previewImage = image;
        }
      }
      if (def.tier === "inspect") {
        const wb = host.builtinWebBrowser();
        const tabId = wb
          ? await host.builtinTabIdForPage(sessionId, ref, page)
          : undefined;
        if (wb && tabId) {
          const snap = await wb
            .agentDebugSnapshot(sessionId, tabId)
            .catch(() => null);
          const category =
            def.name === "get_console" || def.name === "get_console_errors"
              ? "console"
              : def.name === "get_network" || def.name === "get_network_errors"
                ? "network"
                : "localStorage";
          const count =
            def.name === "get_console" || def.name === "get_network"
              ? clampInt(
                  args.limit,
                  BUDGET.devtoolsMaxLimit,
                  BUDGET.devtoolsDefaultLimit,
                )
              : undefined;
          preview.dataAccess = {
            category,
            title:
              snap?.title ??
              ((await page.title().catch(() => "")) || page.url()),
            url: redactUrlForTool(snap?.url ?? page.url()),
            count,
            values: def.name === "get_storage" && args.values === true,
            includeBody:
              def.name === "get_network" && args.includeBody === true,
          };
          if (category === "localStorage") {
            const storage = await wb
              .agentStorageSnapshot(sessionId, tabId, false)
              .catch(() => null);
            const requestedKeys = Array.isArray(args.keys)
              ? (args.keys as unknown[])
                  .filter(
                    (k): k is string => typeof k === "string" && !!k.trim(),
                  )
                  .map((k) => k.trim())
              : undefined;
            const allKeys = storage?.entries.map(([key]) => key) ?? [];
            preview.dataAccess.count = requestedKeys
              ? requestedKeys.length
              : allKeys.length;
            preview.dataAccess.keys = (requestedKeys ?? allKeys).slice(0, 12);
          }
        }
      }
    } catch {
      /* 截图/数据访问失败不阻塞审批 */
    }
  }

  const engine = host.sessionInfo?.(sessionId)?.engine;
  preview.outbound = {
    captures:
      def.tier === "inspect"
        ? preview.dataAccess?.category === "localStorage"
          ? "内置浏览器目标页 localStorage 键清单/键值（经脱敏兜底）"
          : `内置浏览器目标页 ${preview.dataAccess?.category ?? "console/network"} 缓冲摘要`
        : "当前页面截图与动作结果（回执文本/截图）",
    endpoint: engine ? `${engine} 引擎的模型端点` : "当前会话引擎的模型端点",
  };
  return preview;
}
