/**
 * pageTargetRouter —— 非粘性显式 `pageId` 权威路由叶子模块（Step 2.2）。
 *
 * 职责与不变量：
 * 1. 显式 `args.pageId` 直达目标 `PageRuntimeSession`，绝不修改 `SessionBucket.selectedPageId`、
 *    `SessionBucket.activePage()`、`userTabExplicit` 或用户 UI 活动页签；
 * 2. 内置冻结页在后台解冻（优先 `agentThawTab`，桩回退 `agentActivateTab(..., { focus: false })`）
 *    并经 `replayPageRuntimeOnRebuild` 重放运行态，通过 `wasThawed: true` 透出回执标记；
 * 3. `downloads({ pageId })` 复用同一 `PageLedger` 归属/墓碑/内置键校验，提取 `originTabKey`
 *    透传至宿主下载接口（跨会话/失效/越权一律 fail-closed）；
 * 4. 统一出口 `pageUnavailableText` / `pageStaleText` / `pageBusyText`（与 `pageTools.ts` 共用，零重复）。
 */

import type { CDPSession, Page } from "playwright-core";

import { L } from "../i18n";
import { buildPageMismatchError, buildTargetIdentity, sanitizeTargetUrl } from "./actionTargetEcho";
import type { BuiltinTargetIdentity } from "./builtinTargetPlan";
import { buildErrorEnvelope, errorEnvelopeResult } from "./errorEnvelope";
import type { BrowserHostLike } from "./hostTypes";
import { resolvePageDriver } from "./pageDriver";
import type { PageLedger, PageRecord, StaleTombstone } from "./pageIdentity";
import { replayPageRuntimeOnRebuild } from "./pageReplay";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import type { PendingDialogRegistryEntry, SessionBucket } from "./sessionBucket";
import { originKeyOfUrl } from "./snapshotWire";
import type { BrowserToolDef } from "./toolDefs";
import { staleSessionResult, textResult, type PageToolResult } from "./toolResult";

export interface ExplicitPageTarget {
  readonly pageId: string;
  readonly page: Page;
  readonly ps: PageRuntimeSession;
  readonly wasThawed: boolean;
  readonly initScriptReplayed?: boolean;
  readonly replayPartialNote?: string;
  readonly builtinTarget?: BuiltinTargetIdentity;
  /** 内置页签稳定身份键 `${epoch}:${tabId}`（供 downloads 等页身份接口消费）。 */
  readonly originTabKey?: string;
}

export interface PageTargetGuard {
  alive(ref: SessionBucket): boolean;
  finish?(): void;
}

export interface PageTargetRouterHost {
  readonly host: BrowserHostLike;
  readonly ledger: PageLedger;
  readonly pages: Map<string, SessionBucket>;
  refFor(sessionId: string): SessionBucket;
  watchPage(sessionId: string, ref: SessionBucket, page: Page): void;
  syncBuiltinPage(
    sessionId: string,
    ref: SessionBucket,
    targetId: string,
    opts?: { bindActiveIfEmpty?: boolean },
  ): Promise<Page | undefined>;
  syncSessionMocksToPage?(ref: SessionBucket, page: Page): Promise<void> | void;
  settleDomQuiet(page: Page): Promise<void>;
  pageActionPending(page: Page, exceptSessionId?: string): boolean;
  getPageCdp?(ps: PageRuntimeSession, page: Page): Promise<CDPSession>;
  setPageViewport?(
    sessionId: string,
    ref: SessionBucket,
    page: Page,
    vp: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
  ): Promise<void>;
  withSessionLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
    signal: AbortSignal,
    execution: PageTargetExecutionSink,
  ): Promise<T>;
  pageGuard(
    sessionId: string,
    signal: AbortSignal,
    execution: PageTargetExecutionSink,
  ): PageTargetGuard;
}

export interface PageTargetExecutionSink {
  explicitTarget?: ExplicitPageTarget;
  explicitDownloadOriginTabKey?: string;
  explicitPageId?: string;
}

/** 页面不可用统一文案（不存在 / 他人页同一出口，不泄漏对方 sessionId，I7）。 */
export function pageUnavailableText(pageId: string): string {
  return JSON.stringify(
    buildErrorEnvelope({
      errorCode: "PAGE_UNAVAILABLE",
      category: "stale",
      recoverable: false,
      pageId,
      error: L(
        `pageId=${pageId} 不可用（不存在或不属于本会话），请重新 list_pages`,
        `pageId=${pageId} is unavailable (does not exist or does not belong to this session); call list_pages again`,
      ),
      hint: L(
        "请调用 list_pages 获取当前会话可用的权威 pageId 后重试。",
        "Call list_pages to obtain an authoritative pageId available to this session.",
      ),
      extra: {
        retryable: false,
        lifecycleState: "unavailable",
        statePreserved: false,
      },
    }),
  );
}

/** 本会话已失效页文案（含 `PageLedger.staleMeta` 墓碑时间戳与冻结原因）。 */
export function pageStaleText(
  pageId: string,
  reason: string,
  tombstone?: Pick<StaleTombstone, "freezeReason" | "recycledAt">,
): string {
  return JSON.stringify(
    buildErrorEnvelope({
      errorCode: "PAGE_STALE",
      category: "stale",
      recoverable: false,
      pageId,
      error: L(
        `pageId=${pageId} 已失效（${reason}），请重新 list_pages`,
        `pageId=${pageId} is stale (${reason}); call list_pages again`,
      ),
      hint: L(
        "标签页已关闭或被回收；请重新调用 list_pages 或 new_page。",
        "Tab was closed or recycled; call list_pages or new_page again.",
      ),
      extra: {
        retryable: false,
        lifecycleState: "closed-or-recycled",
        statePreserved: false,
        reason,
        ...(tombstone?.freezeReason ? { freezeReason: tombstone.freezeReason } : {}),
        ...(tombstone?.recycledAt ? { recycledAt: tombstone.recycledAt } : {}),
      },
    }),
  );
}

export function pageBusyText(pageId: string): string {
  return L(
    `pageId=${pageId} 的上一动作仍未终态，暂不可认领或切换`,
    `Previous action on pageId=${pageId} is still in flight; cannot claim or switch yet`,
  );
}

const SKIP_EXPLICIT_PAGE_TARGET_TOOLS = new Set([
  "list_pages",
  "select_page",
  "show_page",
  "close_page",
  "new_page",
  "get_capabilities",
]);

export type ExistingPageLookupResult =
  | { kind: "live"; page: Page; rec: PageRecord }
  | { kind: "needs-prepare" }
  | { kind: "error"; result: PageToolResult };

/**
 * 纯只读快速查找显式 `pageId`（供早分发 `mockEarlyRouter` 与审批前探针使用，绝不写状态或解冻）。
 */
export function lookupExistingPageTarget(
  host: Pick<PageTargetRouterHost, "host" | "ledger" | "pages">,
  sessionId: string,
  rawPageId: string,
): ExistingPageLookupResult {
  const pageId = rawPageId.trim();
  const ref = host.pages.get(sessionId);
  if (ref?.origin === "app") {
    const active = ref.activePage();
    if (active && !active.isClosed() && host.ledger.idOf(active) === pageId) {
      const rec = host.ledger.get(pageId);
      if (rec) return { kind: "live", page: active, rec };
    }
    return {
      kind: "error",
      result: textResult(
        L(
          "桌面应用接管会话不支持切换/关闭页面",
          "Desktop app takeover sessions do not support switching/closing pages",
        ),
        true,
      ),
    };
  }
  const rec = host.ledger.get(pageId);
  if (!rec) {
    const dormantKey = host.ledger.builtinKeyOf(pageId);
    if (dormantKey) {
      const owner = host.ledger.ownerOfId(pageId);
      if (owner !== undefined && owner !== sessionId) {
        return { kind: "error", result: textResult(pageUnavailableText(pageId), true) };
      }
      const target = resolvePageDriver(host.host)
        .listTabs(sessionId, { includeFrozen: true })
        .find((t) => t.epoch === dormantKey.epoch && t.tabId === dormantKey.tabId);
      if (target) return { kind: "needs-prepare" };
      const reason = L("标签页已关闭或用户已切换", "Tab closed or user switched");
      host.ledger.markStale(pageId, reason);
      return {
        kind: "error",
        result: textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true),
      };
    }
    const stale = host.ledger.staleReason(pageId);
    if (stale) {
      const staleOwner = host.ledger.staleOwner(pageId);
      if (staleOwner === undefined || staleOwner === sessionId) {
        return {
          kind: "error",
          result: textResult(pageStaleText(pageId, stale, host.ledger.staleMeta(pageId)), true),
        };
      }
    }
    return { kind: "error", result: textResult(pageUnavailableText(pageId), true) };
  }
  if (rec.owner !== undefined && rec.owner !== sessionId) {
    return { kind: "error", result: textResult(pageUnavailableText(pageId), true) };
  }
  const stale = host.ledger.staleReason(pageId);
  if (stale) {
    return {
      kind: "error",
      result: textResult(pageStaleText(pageId, stale, host.ledger.staleMeta(pageId)), true),
    };
  }
  const page = rec.page as Page;
  const driver = resolvePageDriver(host.host);
  if (rec.builtin && driver.isBuiltin) {
    const target = driver
      .listTabs(sessionId, { includeFrozen: true })
      .find((t) => t.epoch === rec.builtin!.epoch && t.tabId === rec.builtin!.tabId);
    if (!target) {
      const reason = L("标签页已关闭或用户已切换", "Tab closed or user switched");
      host.ledger.markStale(pageId, reason);
      return {
        kind: "error",
        result: textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true),
      };
    }
    if (target.frozen || page.isClosed()) {
      return { kind: "needs-prepare" };
    }
  } else if (page.isClosed()) {
    const reason = L("页面已关闭", "Page closed");
    host.ledger.markStale(pageId, reason);
    return {
      kind: "error",
      result: textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true),
    };
  }
  return { kind: "live", page, rec };
}

/** 专用于 `downloads({ pageId })`：解析内置页签身份键 `originTabKey`，绝不解冻或切页。 */
function resolveDownloadsPageTarget(
  host: Pick<PageTargetRouterHost, "host" | "ledger" | "pages">,
  sessionId: string,
  pageId: string,
  execution: PageTargetExecutionSink,
): PageToolResult | undefined {
  const rec = host.ledger.get(pageId);
  if (rec) {
    if (rec.owner !== undefined && rec.owner !== sessionId) {
      return textResult(pageUnavailableText(pageId), true);
    }
    const stale = host.ledger.staleReason(pageId);
    if (stale) {
      return textResult(pageStaleText(pageId, stale, host.ledger.staleMeta(pageId)), true);
    }
    const driver = resolvePageDriver(host.host);
    if (driver.isBuiltin) {
      if (!rec.builtin) {
        const reason = L("内置浏览器页签缺少归属键", "Built-in browser tab is missing its tab identity key");
        return textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true);
      }
      const target = driver
        .listTabs(sessionId, { includeFrozen: true })
        .find((t) => t.epoch === rec.builtin!.epoch && t.tabId === rec.builtin!.tabId);
      if (!target) {
        const reason = L("标签页已关闭或用户已切换", "Tab closed or user switched");
        host.ledger.markStale(pageId, reason);
        return textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true);
      }
      execution.explicitDownloadOriginTabKey = `${rec.builtin.epoch}:${rec.builtin.tabId}`;
      execution.explicitPageId = pageId;
      return undefined;
    }
    const page = rec.page as Page;
    if (page.isClosed()) {
      const reason = L("页面已关闭", "Page closed");
      host.ledger.markStale(pageId, reason);
      return textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true);
    }
    execution.explicitPageId = pageId;
    return undefined;
  }
  const dormantKey = host.ledger.builtinKeyOf(pageId);
  if (dormantKey) {
    const owner = host.ledger.ownerOfId(pageId);
    if (owner !== undefined && owner !== sessionId) {
      return textResult(pageUnavailableText(pageId), true);
    }
    const target = resolvePageDriver(host.host)
      .listTabs(sessionId, { includeFrozen: true })
      .find((t) => t.epoch === dormantKey.epoch && t.tabId === dormantKey.tabId);
    if (!target) {
      const reason = L("标签页已关闭或用户已切换", "Tab closed or user switched");
      host.ledger.markStale(pageId, reason);
      return textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true);
    }
    execution.explicitDownloadOriginTabKey = `${dormantKey.epoch}:${dormantKey.tabId}`;
    execution.explicitPageId = pageId;
    return undefined;
  }
  const stale = host.ledger.staleReason(pageId);
  if (stale) {
    const staleOwner = host.ledger.staleOwner(pageId);
    if (staleOwner === undefined || staleOwner === sessionId) {
      return textResult(pageStaleText(pageId, stale, host.ledger.staleMeta(pageId)), true);
    }
  }
  return textResult(pageUnavailableText(pageId), true);
}

function buildBuiltinTargetIdentityFromMeta(
  ref: SessionBucket,
  page: Page,
): BuiltinTargetIdentity | undefined {
  const meta = ref.builtinPageMeta.get(page);
  if (!meta) return undefined;
  let url = meta.url;
  try {
    url = page.url() || meta.url;
  } catch {
    /* keep meta.url */
  }
  return {
    epoch: meta.epoch,
    tabId: meta.tabId,
    targetId: meta.targetId,
    owner: meta.owner,
    url,
    origin: originKeyOfUrl(url),
  };
}

/**
 * 审批探测前解析显式 `pageId` 到 `execution.explicitTarget`（非粘性，绝不改 `selectedPageId`）。
 */
export async function prepareExplicitPageTargetImpl(
  host: PageTargetRouterHost,
  sessionId: string,
  def: BrowserToolDef,
  args: Record<string, unknown>,
  execution: PageTargetExecutionSink,
  signal: AbortSignal,
): Promise<PageToolResult | undefined> {
  if (SKIP_EXPLICIT_PAGE_TARGET_TOOLS.has(def.name)) return undefined;
  const schema = def.inputSchema as { properties?: Record<string, unknown> };
  if (!schema.properties?.pageId || typeof args.pageId !== "string") return undefined;
  const pageId = args.pageId.trim();
  if (!pageId) return undefined;

  if (def.name === "downloads" && args.action !== "read") {
    return resolveDownloadsPageTarget(host, sessionId, pageId, execution);
  }

  return host.withSessionLock(
    sessionId,
    async () => {
      const ref = host.refFor(sessionId);
      const guard = host.pageGuard(sessionId, signal, execution);
      try {
        if (!guard.alive(ref)) return staleSessionResult();

        // app 接管会话仅允许指向当前唯一 app 页，不可切换至其他页
        if (ref.origin === "app") {
          const active = ref.activePage();
          if (active && !active.isClosed() && host.ledger.idOf(active) === pageId) {
            execution.explicitTarget = {
              pageId,
              page: active,
              ps: ref.ensurePageSession(active, pageId),
              wasThawed: false,
            };
            execution.explicitPageId = pageId;
            return undefined;
          }
          return textResult(
            L(
              "桌面应用接管会话不支持切换/关闭页面",
              "Desktop app takeover sessions do not support switching/closing pages",
            ),
            true,
          );
        }

        const driver = resolvePageDriver(host.host);
        let wasThawed = false;
        let rec = host.ledger.get(pageId);
        const dormantKey = rec ? undefined : host.ledger.builtinKeyOf(pageId);

        if (!rec && dormantKey) {
          const owner = host.ledger.ownerOfId(pageId);
          if (owner !== undefined && owner !== sessionId) {
            return textResult(pageUnavailableText(pageId), true);
          }
          if (def.name === "downloads" && args.action === "read") {
            const reason = L(
              "目标标签页已冻结，downloads read 不会自动解冻或重载页面",
              "Target tab is frozen; downloads read will not automatically thaw or reload the tab",
            );
            return textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true);
          }
          let target = driver
            .listTabs(sessionId, { includeFrozen: true })
            .find((t) => t.epoch === dormantKey.epoch && t.tabId === dormantKey.tabId);
          if (!target) {
            const reason = L("标签页已关闭或用户已切换", "Tab closed or user switched");
            host.ledger.markStale(pageId, reason);
            return textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true);
          }
          if (target.frozen && driver.isBuiltin) {
            const thawed = driver.thawTab(sessionId, target.tabId);
            if (!thawed) {
              return textResult(
                L(
                  `解冻标签页失败（pageId=${pageId}）`,
                  `Failed to thaw frozen tab (pageId=${pageId})`,
                ),
                true,
              );
            }
            wasThawed = true;
            target =
              driver
                .listTabs(sessionId)
                .find((t) => t.epoch === dormantKey.epoch && t.tabId === dormantKey.tabId) ??
              target;
          }
          const rebound = await host.syncBuiltinPage(sessionId, ref, target.targetId, {
            bindActiveIfEmpty: false,
          });
          if (!guard.alive(ref)) return staleSessionResult();
          if (!rebound) {
            return textResult(
              L(
                `pageId=${pageId} 尚未就绪（CDP 桥未暴露目标）`,
                `pageId=${pageId} is not ready yet (target not exposed by CDP bridge)`,
              ),
              true,
            );
          }
          rec = host.ledger.get(pageId);
          if (!rec || rec.owner !== sessionId) {
            return textResult(pageUnavailableText(pageId), true);
          }
        }

        if (!rec) {
          const stale = host.ledger.staleReason(pageId);
          if (stale) {
            const staleOwner = host.ledger.staleOwner(pageId);
            if (staleOwner === undefined || staleOwner === sessionId) {
              return textResult(
                pageStaleText(pageId, stale, host.ledger.staleMeta(pageId)),
                true,
              );
            }
          }
          return textResult(pageUnavailableText(pageId), true);
        }

        if (rec.owner !== undefined && rec.owner !== sessionId) {
          return textResult(pageUnavailableText(pageId), true);
        }
        const stale = host.ledger.staleReason(pageId);
        if (stale) {
          return textResult(pageStaleText(pageId, stale, host.ledger.staleMeta(pageId)), true);
        }
        if (rec.origin === "app") {
          return textResult(
            L(
              "桌面应用接管会话不支持切换/关闭页面",
              "Desktop app takeover sessions do not support switching/closing pages",
            ),
            true,
          );
        }

        let page = rec.page as Page;
        if (host.pageActionPending(page, sessionId)) {
          return textResult(pageBusyText(pageId), true);
        }
        if (rec.owner === undefined) {
          if (!host.ledger.claim(pageId, sessionId)) {
            return textResult(pageUnavailableText(pageId), true);
          }
          // 仅挂生命周期/dialog 监听，绝不修改 selectedPageId 或 activePage()
          host.watchPage(sessionId, ref, page);
        }

        if (rec.builtin && driver.isBuiltin) {
          let target = driver
            .listTabs(sessionId, { includeFrozen: true })
            .find((t) => t.epoch === rec!.builtin!.epoch && t.tabId === rec!.builtin!.tabId);
          if (!target) {
            const reason = L("标签页已关闭或用户已切换", "Tab closed or user switched");
            host.ledger.markStale(pageId, reason);
            return textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true);
          }
          if (target.frozen) {
            if (def.name === "downloads" && args.action === "read") {
              const reason = L(
                "目标标签页已冻结，downloads read 不会自动解冻或重载页面",
                "Target tab is frozen; downloads read will not automatically thaw or reload the tab",
              );
              return textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true);
            }
            const thawed = driver.thawTab(sessionId, target.tabId);
            if (!thawed) {
              return textResult(
                L(
                  `解冻标签页失败（pageId=${pageId}）`,
                  `Failed to thaw frozen tab (pageId=${pageId})`,
                ),
                true,
              );
            }
            wasThawed = true;
            target =
              driver
                .listTabs(sessionId)
                .find((t) => t.epoch === rec!.builtin!.epoch && t.tabId === rec!.builtin!.tabId) ??
              target;
          }
          if (page.isClosed() || wasThawed) {
            const rebound = await host.syncBuiltinPage(sessionId, ref, target.targetId, {
              bindActiveIfEmpty: false,
            });
            if (!guard.alive(ref)) return staleSessionResult();
            if (!rebound) {
              return textResult(
                L(
                  `pageId=${pageId} 尚未就绪（CDP 桥未暴露目标）`,
                  `pageId=${pageId} is not ready yet (target not exposed by CDP bridge)`,
                ),
                true,
              );
            }
            const latest = host.ledger.get(pageId);
            if (!latest || latest.owner !== sessionId || latest.page !== rebound) {
              return textResult(pageUnavailableText(pageId), true);
            }
            page = rebound;
          }
        }

        if (page.isClosed()) {
          const reason = L("页面已关闭", "Page closed");
          host.ledger.markStale(pageId, reason);
          return textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true);
        }
        if (host.pageActionPending(page, sessionId)) {
          return textResult(pageBusyText(pageId), true);
        }

        const ps = ref.ensurePageSession(page, pageId);
        await host.syncSessionMocksToPage?.(ref, page);

        let initScriptReplayed = false;
        let replayPartialNote: string | undefined;
        if (wasThawed && rec.builtin) {
          const replayRes = await replayPageRuntimeOnRebuild({
            bucket: ref,
            ps,
            page,
            tabKey: `${rec.builtin.epoch}:${rec.builtin.tabId}`,
            sameOrigin: true,
            sameRenderer: false,
            reloadAfterInitScript: true,
            isCurrent: () => guard.alive(ref) && !page.isClosed(),
            getPageCdp: host.getPageCdp ? (s, p) => host.getPageCdp!(s, p) : undefined,
            applyViewport: async (p, vp) => {
              if (host.setPageViewport) {
                await host.setPageViewport(sessionId, ref, p, vp);
              } else {
                await p.setViewportSize({ width: vp.width, height: vp.height });
              }
            },
          });
          initScriptReplayed = replayRes.initScriptReplayed;
          if (!replayRes.ok) {
            replayPartialNote = ` [contextReset=partial, failedStage=${replayRes.failedStage}]`;
          }
          await host.settleDomQuiet(page);
          if (!guard.alive(ref)) return staleSessionResult();
        }

        const builtinTarget = buildBuiltinTargetIdentityFromMeta(ref, page);
        const originTabKey = rec.builtin
          ? `${rec.builtin.epoch}:${rec.builtin.tabId}`
          : builtinTarget
            ? `${builtinTarget.epoch}:${builtinTarget.tabId}`
            : undefined;
        if (def.name === "downloads" && args.action === "read" && driver.isBuiltin && !originTabKey) {
          const reason = L("内置浏览器页签缺少归属键", "Built-in browser tab is missing its tab identity key");
          return textResult(pageStaleText(pageId, reason, host.ledger.staleMeta(pageId)), true);
        }

        execution.explicitTarget = {
          pageId,
          page,
          ps,
          wasThawed,
          ...(initScriptReplayed ? { initScriptReplayed: true } : {}),
          ...(replayPartialNote ? { replayPartialNote } : {}),
          ...(builtinTarget ? { builtinTarget } : {}),
          ...(originTabKey ? { originTabKey } : {}),
        };
        if (originTabKey) execution.explicitDownloadOriginTabKey = originTabKey;
        execution.explicitPageId = pageId;
        return undefined;
      } finally {
        guard.finish?.();
      }
    },
    signal,
    execution,
  );
}

/**
 * 为 `screencast_stop` / `performance_stop_trace` / `performance_analyze_insight` / `code_coverage(stop)`
 * 按显式 `pageId` 路由对应 `PageRuntimeSession`：
 * - 显式 `pageId` 命中且该页持有目标态 → 直达该页；
 * - 显式 `pageId` 指向他页且另一页持有目标态 → 返回结构化 `PAGE_TARGET_MISMATCH`；
 * - 未传 `pageId` → 沿用会话内首个匹配 `PageRuntimeSession`。
 */
export function resolveRunnerPageSessionOrMismatch(
  ref: SessionBucket,
  ledger: PageLedger,
  execution: PageTargetExecutionSink,
  hasState: (ps: PageRuntimeSession) => boolean,
): { ps: PageRuntimeSession | undefined } | { mismatchError: PageToolResult } {
  const explicit = execution.explicitTarget;
  if (!explicit) {
    return { ps: ref.findPageSession(hasState) };
  }
  if (hasState(explicit.ps)) {
    return { ps: explicit.ps };
  }
  const activeOther = ref.findPageSession((s) => s !== explicit.ps && hasState(s));
  if (activeOther) {
    const actualId = activeOther.pageId ?? ledger.idOf(activeOther.page);
    return {
      mismatchError: textResult(
        buildPageMismatchError(
          explicit.pageId,
          buildTargetIdentity(activeOther.page, actualId, activeOther.pageTitle),
        ),
        true,
      ),
    };
  }
  return { ps: explicit.ps };
}

export type RunnerDialogResolution =
  | {
      readonly kind: "target";
      readonly page: Page | undefined;
      readonly ps: PageRuntimeSession | undefined;
      readonly entry?: PendingDialogRegistryEntry;
    }
  | {
      readonly kind: "ambiguous";
      readonly result: PageToolResult;
    };

/**
 * 为 `handle_dialog` 仲裁目标页：
 * - 传显式 `pageId`（`execution.explicitTarget`）→ 直达该页；
 * - 省略 `pageId` → 先查 `SessionBucket.pendingDialogRegistry`：
 *   - 唯一活弹窗 → 直达该页；
 *   - 多个页同时持挂起弹窗 → 返回结构化 `DIALOG_AMBIGUOUS` 与候选 `pageId` 列表（绝不盲猜）；
 *   - 无挂起弹窗 → 落至当前活动页交由 `runHandleDialogToolOutcome` 报无弹窗。
 */
export function resolveRunnerDialogTarget(
  ref: SessionBucket,
  ledger: PageLedger,
  execution: PageTargetExecutionSink,
): RunnerDialogResolution {
  const explicit = execution.explicitTarget;
  if (explicit) {
    return {
      kind: "target",
      page: explicit.page,
      ps: explicit.ps,
      entry: ref.pendingDialogForPage(explicit.page),
    };
  }
  const live = ref.livePendingDialogs();
  if (live.length > 1) {
    const candidates = live.map((entry) => {
      let url = "";
      try {
        url = sanitizeTargetUrl(entry.page.url());
      } catch {
        /* closed */
      }
      return {
        pageId: entry.pageId ?? ledger.idOf(entry.page) ?? null,
        dialogType: entry.type,
        url,
      };
    });
    const ids = candidates.map((c) => c.pageId ?? "unknown").join(", ");
    return {
      kind: "ambiguous",
      result: errorEnvelopeResult({
        errorCode: "DIALOG_AMBIGUOUS",
        category: "runtime",
        recoverable: true,
        error: L(
          `当前会话有 ${live.length} 个标签页同时存在未处理的 JavaScript 对话框（pageId: ${ids}）；请显式传入 pageId 指定要处理的页面`,
          `${live.length} tabs have pending JavaScript dialogs (${ids}); pass explicit pageId to handle_dialog`,
        ),
        hint: L(
          "请调用 handle_dialog({ pageId, action }) 显式指定目标页。",
          "Call handle_dialog({ pageId, action }) with the intended pageId.",
        ),
        extra: { candidates },
      }),
    };
  }
  if (live.length === 1) {
    const only = live[0]!;
    return {
      kind: "target",
      page: only.page,
      ps: ref.ensurePageSession(only.page, only.pageId ?? ledger.idOf(only.page)),
      entry: only,
    };
  }
  const page = ref.activePage();
  const ps = page ? ref.ensurePageSession(page, ledger.idOf(page)) : undefined;
  return { kind: "target", page, ps };
}

/** 判断审批期锚定的 `expectedPage` 是否已发生跨页漂移（显式 `pageId` 不要求等于 `activePage()`）。 */
export function isExpectedPageDrifted(
  pages: Map<string, SessionBucket>,
  sessionId: string,
  targetPage: Page | undefined,
  expectedPage: Page | undefined,
  execution: PageTargetExecutionSink,
): boolean {
  if (!expectedPage) return false;
  if (!targetPage || targetPage !== expectedPage || expectedPage.isClosed()) return true;
  if (execution.explicitTarget) {
    return execution.explicitTarget.page !== expectedPage;
  }
  return pages.get(sessionId)?.activePage() !== expectedPage;
}

/** 构造 `runMockTool` 的页绑定选项（显式 `pageId` 明确透传 `explicitPageTarget: true`）。 */
export function buildMockToolTargetOpts(
  execution: PageTargetExecutionSink,
  ledger: PageLedger,
  page: Page | undefined,
): { targetPageId?: string; explicitPageTarget?: boolean } {
  const explicit = execution.explicitTarget;
  if (explicit) {
    return { targetPageId: explicit.pageId, explicitPageTarget: true };
  }
  const pageId = page ? ledger.idOf(page) : undefined;
  return pageId ? { targetPageId: pageId } : {};
}
