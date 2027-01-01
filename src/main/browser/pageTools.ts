/**
 * 页面工具层（S1-WA）—— list/select/close/new_page 的编排从 BrowserService 搬出，
 * 用**结构注入**（PageToolHost）反向调用宿主能力，保证 BrowserService 热文件零增长
 * （契约 452；spec §4.4 的「先减法、后接线」）。
 *
 * 依赖方向（契约 448）：本模块零 electron / 零 playwright 运行时依赖（Page 仅 type），
 * 只 import policy 常量、pageIdentity 账本、pageRef 页面桶类型与 hostTypes 接口。
 */

import type { BrowserContext, CDPSession, Dialog, Page } from "playwright-core";

import { truncate } from "@shared/text";
import type { SecretContextRegistry } from "../infra/secretContextRegistry";
import {
  httpsOriginOf,
  type AgentCertificateError,
  type AgentCertificateTrustResult,
  type AgentTabIdentity,
} from "../util/certificateTrust";
import {
  appendCertTrustScopeNote,
  buildCertTrustFailureResult,
  certRetryHintText,
  type CertTrustScope,
} from "./certApproval";
import { maskSensitiveInlineText, redactTextUrls, redactUrlForTool } from "../util/urlRedact";
import { BUDGET } from "./budget";
import { formatPageTargetTag } from "./actionTargetEcho";
import {
  applyStaticHtmlHarness,
  buildNetworkIdlePartialResult,
  degradedNavErrorResult,
  isAllowedNavUrl,
  parseNavWaitUntil,
  probeNetworkIdlePartial,
  toPlaywrightWaitUntil,
  type NavLifecycleOptions,
  type NavWaitUntil,
  type NetworkIdlePartialMeta,
} from "./navProbe";
import {
  beginNetworkQuietTracker,
  formatNetworkQuietNotice,
  type NetworkQuietResult,
} from "./networkQuietWait";
import {
  type PageLedger,
  type PageRecord,
} from "./pageIdentity";
import {
  formatBuiltinNewPageError,
  formatCloseQuotaSuffix,
  markAgentTabClosed,
  userTabSelectWarning,
} from "./builtinTargetPlan";
import type { BrowserHostLike } from "./hostTypes";
import { resolvePageDriver } from "./pageDriver";
import { withNavEnhancements } from "./frameTools";
import { dismissPendingDialog } from "./inputTools";
import { extractInlineDialogOpts, resolvePreexistingPendingDialog } from "./toolResponse";
import { isMockRuleActiveOnCurrentPage } from "./mockSafety";
import {
  allBrowserCandidatePages,
  runListPages,
  safePageTitleOrUrl,
  tryCloseDormantBuiltinAgentTab,
} from "./pageListTool";
import { clearSnapshotCaches, setPinnedPageViewport } from "./pageRuntime";
import { replayPageRuntimeOnRebuild } from "./pageReplay";
import { pageBusyText, pageStaleText, pageUnavailableText } from "./pageTargetRouter";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import type { SessionBucket } from "./sessionBucket";
import { staleSessionResult as staleResult, textResult, type PageToolResult } from "./toolResult";
import { L, mainLang } from "../i18n";

export { runListPages };

/**
 * 可选执行守卫（BrowserService 注入会话代次 + 桶身份 + abort 判据；缺省 =
 * 恒有效，保持既有直调语义）。每个 await 之后与关页/绑页/导航等副作用之前
 * 都要复核：releaseSession/stop 在 await 窗口内发生时，迟到页绝不入账/导航。
 */
export interface PageExecutionGuard {
  /** 当前执行是否仍属于同一会话代次与同一个页面桶。 */
  alive(ref: SessionBucket): boolean;
  /** 可选调用级中止信号（供 network-quiet 等有界等待及时中断）。 */
  readonly signal?: AbortSignal;
  /** 迟到页安全丢弃（已归他人绝不关；缺省 = 什么都不做）。 */
  discard(page: Page): Promise<void> | void;
  /** 新页绑定后进入真实写屏障，防止旧回合未终态时被新回合接管。 */
  track?(page: Page): void;
  /** 页面工具收尾；无 ActionScope 的屏障在此释放（scoped 屏障由 actionSettled 释放）。 */
  finish?(): void;
}

/** 缺省守卫：直调页面工具（无会话生命周期语义）时全部放行。 */
const NO_GUARD: PageExecutionGuard = {
  alive: () => true,
  discard: () => undefined,
};

/** BrowserService 私有能力的结构注入面（只列页面工具真正用到的成员）。 */
export interface PageToolHost {
  readonly ledger: PageLedger;
  readonly host: BrowserHostLike;
  readonly pages: Map<string, SessionBucket>;
  readonly secretRegistry?: SecretContextRegistry;
  readonly settings: {
    get(): { browserUse: { agentTabs?: boolean } };
  };
  readonly sessionInfo?: (sessionId: string) => { root?: string } | undefined;
  refFor(sessionId: string): SessionBucket;
  context(): { pages(): Page[]; newPage(): Promise<Page> };
  bindRefPage(
    sessionId: string,
    ref: SessionBucket,
    page: Page,
    ownsPage: boolean,
  ): PageRecord;
  resetRef(
    ref: SessionBucket,
    reason?: string,
    preserveAlive?: boolean,
    preserveSessionMocks?: boolean,
  ): void;
  repointAppPage(sessionId: string, ref: SessionBucket): Page | undefined;
  clearBuiltinActionBinding(ref: SessionBucket): void;
  setBuiltinActionPage(sessionId: string, ref: SessionBucket, page: Page): void;
  syncBuiltinPage(
    sessionId: string,
    ref: SessionBucket,
    targetId: string,
    opts?: { bindActiveIfEmpty?: boolean },
  ): Promise<Page | undefined>;
  settleDomQuiet(page: Page): Promise<void>;
  pageActionPending(page: Page, exceptSessionId?: string): boolean;
  refreshPageInfo(ps: PageRuntimeSession, page: Page): Promise<void>;
  dropPageCdp(ps: PageRuntimeSession | undefined): void;
  markHandledDialog?(dialog: Dialog): void;
  awaitDialogSettle?(sessionId: string): Promise<void>;
  applyBuiltinBackgroundViewport(
    sessionId: string,
    ref: SessionBucket,
    page: Page,
    opts?: {
      width?: number;
      height?: number;
      deviceScaleFactor?: number;
      mobile?: boolean;
      pinned?: boolean;
    },
  ): void;
  syncSessionMocksToPage?(ref: SessionBucket, page: Page): Promise<void> | void;
  syncSessionInitScriptsToPage?(ref: SessionBucket, page: Page): Promise<void> | void;
  certificateError?(
    sessionId: string,
    origin: string,
    identity: AgentTabIdentity,
  ): Promise<AgentCertificateError | undefined> | AgentCertificateError | undefined;
  trustCertificate?(
    sessionId: string,
    origin: string,
    fingerprint: string,
    identity: AgentTabIdentity,
    opts?: { sessionScope?: boolean },
  ): Promise<AgentCertificateTrustResult> | AgentCertificateTrustResult;
  setPageViewport?(
    sessionId: string,
    ref: SessionBucket,
    page: Page,
    opts: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
  ): Promise<void>;
  createIsolatedContext?(
    sessionId: string,
    ref: SessionBucket,
    isolatedSpec: boolean | string,
  ): Promise<{ context: BrowserContext; key: string; ephemeral: boolean; secretContextId?: string }>;
  closeIsolatedContext?(
    ref: SessionBucket,
    meta: { context: BrowserContext; key: string; ephemeral: boolean; secretContextId?: string },
  ): Promise<void>;
  getPageCdp?(ps: PageRuntimeSession, page: Page): Promise<CDPSession>;
  advanceDocumentSeq?(sessionId: string, ref: SessionBucket, page: Page, phase?: "begin" | "commit" | "abort"): void;
  gotoResolvingLostLifecycle(
    page: Page,
    url: string,
    timeout: number,
    waitUntil?: NavWaitUntil,
    opts?: NavLifecycleOptions,
  ): Promise<void>;
}

function droppedPageScopedMockIds(ref: SessionBucket): string[] {
  const active = ref.activePage();
  const ps = active ? ref.sessionFor(active) : undefined;
  if (!ps) return [];
  return ps.pageMocks
    .filter((entry) => isMockRuleActiveOnCurrentPage(ref, entry, active))
    .map((e) => e.id);
}

function pageScopedMockDropSuffix(droppedIds: readonly string[]): string {
  return droppedIds.length > 0
    ? L(
        ` [mocksLost=${JSON.stringify(droppedIds)}]（提示：原标签页 ${droppedIds.length} 条 scope="page" Mock 规则在新页不生效；跨标签页拦截请传 scope:"session"）`,
        ` [mocksLost=${JSON.stringify(droppedIds)}] (Note: ${droppedIds.length} scope="page" mock rule(s) from the previous tab do not apply here; pass scope:"session" for cross-tab mocking)`,
      )
    : "";
}

function parseIsolatedContextArg(raw: unknown): boolean | string | undefined {
  if (raw === true) return true;
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  return undefined;
}

async function cleanupIsolatedPage(
  host: PageToolHost,
  ref: SessionBucket,
  page: Page,
): Promise<void> {
  const meta = ref.isolatedContextOfPage?.get(page);
  if (!meta) return;
  ref.isolatedContextOfPage?.delete(page);
  if (host.closeIsolatedContext) {
    await host.closeIsolatedContext(ref, meta);
    return;
  }
  if (meta.ephemeral && meta.context.pages().filter((p) => !p.isClosed()).length === 0) {
    ref.isolatedContexts?.delete(meta.key);
    await meta.context.close().catch(() => undefined);
  }
}

/**
 * select_page：把某会话的活动页切换到 list_pages 给出的 pageId（接续用户半截
 * 任务）。切换后该页保持账本里的 ownsPage —— releaseSession 只关本会话自建页。
 */
export async function runSelectPage(
  host: PageToolHost,
  sessionId: string,
  args: Record<string, unknown>,
  guard: PageExecutionGuard = NO_GUARD,
  options?: { preserveOwnedPage?: boolean },
): Promise<PageToolResult> {
  if (resolvePageDriver(host.host).isBuiltin && !host.settings.get().browserUse.agentTabs)
    return textResult(
      L(
        "内置浏览器单页模式不支持 select_page：工具固定操作本会话后台页",
        "select_page is not supported in built-in single-tab mode: tools always target this session's background tab",
      ),
      true,
    );
  const pageId = String(args.pageId ?? "");
  const ref = host.refFor(sessionId);
  if (!guard.alive(ref)) return staleResult();
  const resolved = await resolvePage(host, sessionId, ref, pageId, "select");
  if (!guard.alive(ref)) return staleResult();
  if ("error" in resolved) return textResult(resolved.error, true);
  const { rec, page, wasThawed } = resolved;
  const activeNow = ref.activePage();
  const droppedMockIds =
    activeNow && activeNow !== page ? droppedPageScopedMockIds(ref) : [];
  const mockNote = pageScopedMockDropSuffix(droppedMockIds);
  if (rec.origin === "builtin") {
    // 只切 CDP 动作目标页；用户可视活动 tab 不变（明确选择 user tab 时记标以备折叠保留）。
    host.setBuiltinActionPage(sessionId, ref, page);
    await host.syncSessionMocksToPage?.(ref, page);
    const selectedOwner = ref.builtinPageMeta.get(page)?.owner;
    if (selectedOwner === "user") {
      ref.userTabExplicit = true;
    }
    let keepAliveNote = "";
    if (typeof args.keepAlive === "boolean" && rec.builtin) {
      const tabKey = `${rec.builtin.epoch}:${rec.builtin.tabId}`;
      const keepOk = resolvePageDriver(host.host).setTabKeepAlive(sessionId, rec.builtin.tabId, args.keepAlive);
      if (keepOk) {
        if (args.keepAlive) {
          (ref.keepAliveTabs ??= new Set()).add(tabKey);
          keepAliveNote = " [keepAlive=true]";
        } else {
          ref.keepAliveTabs?.delete(tabKey);
          keepAliveNote = " [keepAlive=false]";
        }
      } else {
        keepAliveNote = L(" [keepAlive=未生效]", " [keepAlive=failed]");
      }
    }
    let initScriptReplayed = false;
    let replayPartialNote = "";
    if (wasThawed && rec.builtin) {
      const replayRes = await replayPageRuntimeOnRebuild({
        bucket: ref,
        ps: ref.ensurePageSession(page, rec.id),
        page,
        tabKey: `${rec.builtin.epoch}:${rec.builtin.tabId}`,
        sameOrigin: true,
        sameRenderer: false,
        reloadAfterInitScript: true,
        isCurrent: () => guard.alive(ref) && !page.isClosed(),
        getPageCdp: host.getPageCdp ? (ps, p) => host.getPageCdp!(ps, p) : undefined,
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
    }
    await host.settleDomQuiet(page);
    if (!guard.alive(ref)) return staleResult();
    const title = safePageTitleOrUrl(await page.title().catch(() => ""), page.url());
    if (!guard.alive(ref)) return staleResult();
    const thawNote = wasThawed
      ? ` [thawed=true, statePreserved=false${initScriptReplayed ? ", initScriptReplayed=true" : ""}]`
      : "";
    const targetTag = formatPageTargetTag(page, rec.id, title);
    return textResult(
      truncate(
        L(
          `已切换动作目标到内置浏览器标签页 pageId=${rec.id}（${title}）`,
          `Switched target to built-in browser tab pageId=${rec.id} (${title})`,
        ),
        BUDGET.confirmMaxChars,
        mainLang(),
      ) +
        keepAliveNote +
        thawNote +
        replayPartialNote +
        mockNote +
        userTabSelectWarning(selectedOwner) +
        targetTag,
    );
  }
  if (ref.activePage() === page) {
    // select 当前页：只清 uid/快照/DOM 缓存，不关页、不重挂监听（修 C14）。
    const ps = ref.ensurePageSession(page, rec.id);
    void host.dropPageCdp(ps);
    clearSnapshotCaches(ps);
  } else {
    if (ref.creatingInitialPage) await ref.creatingInitialPage.catch(() => undefined);
    // 绑定/关旧页都是副作用：等待期间会话可能已回收，先复核再动手。
    if (!guard.alive(ref)) return staleResult();
    const oldPage = ref.activePage();
    const oldOwns = oldPage ? Boolean(host.ledger.recordOf(oldPage)?.ownsPage) : false;
    // 显式 select_page 保留旧清理语义；动作参数 pageId 的隐式绑定绝不销毁旧自建页。
    const preserveOwnedPage = options?.preserveOwnedPage === true;
    // 先绑定新页（归属冲突会抛错，旧页保持原样），成功后再关本会话旧自建页；
    // 用户原有标签与隔离上下文页均不因切换而被误关。
    const keepOldForIso =
      oldPage !== undefined &&
      (Boolean(ref.isolatedContextOfPage?.has(oldPage)) ||
        Boolean(ref.isolatedContextOfPage?.has(page)));
    host.bindRefPage(sessionId, ref, page, rec.ownsPage);
    await host.syncSessionMocksToPage?.(ref, page);
    if (oldPage && !oldPage.isClosed() && oldOwns && !keepOldForIso && !preserveOwnedPage) {
      if (!guard.alive(ref)) return staleResult();
      await oldPage.close().catch(() => undefined);
    }
  }
  // 切到的既有页可能仍在加载/渲染中：有上限 DOM 静默后再回执。
  await host.settleDomQuiet(page);
  if (!guard.alive(ref)) return staleResult();
  const drift = revalidateOwnedPage(host, sessionId, rec.id, page);
  if (drift) return textResult(drift, true);
  await host.refreshPageInfo(ref.ensurePageSession(page, rec.id), page);
  if (!guard.alive(ref)) return staleResult();
  const title = safePageTitleOrUrl(await page.title().catch(() => ""), page.url());
  if (!guard.alive(ref)) return staleResult();
  const drift2 = revalidateOwnedPage(host, sessionId, rec.id, page);
  if (drift2) return textResult(drift2, true);
  const targetTag = formatPageTargetTag(page, rec.id, title);
  return textResult(
    truncate(
      L(
        `已切换到标签页 pageId=${rec.id}（${title}）`,
        `Switched to tab pageId=${rec.id} (${title})`,
      ),
      BUDGET.confirmMaxChars,
      mainLang(),
    ) +
      mockNote +
      targetTag,
  );
}

const MANAGED_PAGE_LIMIT = 20;

async function evictOldestManagedPageIfFull(
  host: PageToolHost,
  sessionId: string,
  ref: SessionBucket,
  curActive: Page | undefined,
): Promise<string> {
  const liveOwned: Page[] = [];
  for (const p of ref.appPages) {
    if (p.isClosed()) continue;
    const rec = host.ledger.recordOf(p);
    if (rec?.origin === "browser" && rec.ownsPage && rec.owner === sessionId) {
      liveOwned.push(p);
    }
  }
  if (liveOwned.length < MANAGED_PAGE_LIMIT) return "";
  const victim = liveOwned.find(
    (p) => p !== curActive && !ref.isolatedContextOfPage?.has(p),
  );
  if (!victim) return "";
  const victimId = host.ledger.idOf(victim);
  if (victimId) host.ledger.markStale(victimId, L("达到受管页签上限，已回收最旧非活动页", "Managed page cap reached; evicted oldest inactive tab"));
  host.dropPageCdp(ref.sessionFor(victim));
  ref.appPages.delete(victim);
  ref.deletePageSession(victim);
  host.ledger.release(victim);
  await victim.close().catch(() => undefined);
  return victimId
    ? L(`（已达受管页上限 ${MANAGED_PAGE_LIMIT}，回收最旧非活动页 pageId=${victimId}）`, ` (managed page cap ${MANAGED_PAGE_LIMIT} reached; evicted oldest inactive pageId=${victimId})`)
    : "";
}

/** new_page：受管/日常新建受管标签页；app 接管会话明确拒绝；builtin 走后台 agent tab。 */
export async function runNewPage(
  host: PageToolHost,
  sessionId: string,
  args: Record<string, unknown>,
  timeout: number,
  viewport: { width: number; height: number },
  tabEnsureTimeoutMs: number,
  guard: PageExecutionGuard = NO_GUARD,
  certSessionScope?: boolean,
): Promise<PageToolResult> {
  const ref = host.refFor(sessionId);
  if (!guard.alive(ref)) return staleResult();
  const url =
    typeof args.url === "string" && args.url.trim() ? args.url.trim() : "";
  const html =
    typeof args.html === "string" && args.html.trim() ? args.html : undefined;
  const explicitWaitUntil = parseNavWaitUntil(args.waitUntil);
  const waitUntil: NavWaitUntil = explicitWaitUntil ?? "domcontentloaded";
  const skipSettle =
    explicitWaitUntil === "commit" ||
    explicitWaitUntil === "domcontentloaded" ||
    explicitWaitUntil === "network-quiet";
  if (url && html)
    return textResult(L("new_page 的 url 与 html 参数不能同时提供", "new_page url and html cannot both be provided"), true);
  if (url && !isAllowedNavUrl(url))
    return textResult(L("new_page 的 url 仅允许 http(s)、about:blank 或 data:text/html", "new_page url only allows http(s), about:blank, or data:text/html"), true);
  if (resolvePageDriver(host.host).isBuiltin) {
    if (!host.settings.get().browserUse.agentTabs) {
      return textResult(
        L(
          "内置浏览器单页模式不支持 new_page：agent 复用本会话后台页（可在设置开启多页签能力）",
          "new_page is not supported in built-in single-tab mode: the agent reuses this session's background tab (enable multi-tab in settings)",
        ),
        true,
      );
    }
    return runBuiltinNewPage(
      host,
      sessionId,
      ref,
      args,
      url,
      html,
      waitUntil,
      skipSettle,
      timeout,
      tabEnsureTimeoutMs,
      guard,
      certSessionScope,
    );
  }
  if (ref.origin === "app") {
    return textResult(
      L(
        "桌面应用接管会话不支持 new_page；请在目标应用中新建窗口后由 list_pages 查看",
        "new_page is not supported in desktop app takeover sessions; open a new window in the target app and inspect via list_pages",
      ),
      true,
    );
  }
  if (typeof args.certificateFingerprint === "string" && args.certificateFingerprint.trim()) {
    return textResult(
      JSON.stringify({
        ok: false,
        errorCode: "CAPABILITY_UNSUPPORTED",
        error: L(
          "new_page 的 certificateFingerprint 仅内置浏览器模式支持单页签临时信任",
          "new_page certificateFingerprint per-tab trust is only supported in built-in browser mode",
        ),
      }),
      true,
    );
  }
  if (ref.creatingInitialPage) await ref.creatingInitialPage.catch(() => undefined);
  // 等建页期间会话可能已被回收：副作用（关旧页/建新页/导航）前一律复核。
  if (!guard.alive(ref)) return staleResult();
  const curActive = ref.activePage();
  const droppedMockIds = curActive ? droppedPageScopedMockIds(ref) : [];
  const mockNote = pageScopedMockDropSuffix(droppedMockIds);
  const isolatedSpec = parseIsolatedContextArg(args.isolatedContext);
  // P0-1：new_page 默认保留已有受管页（与内置浏览器行为一致），超上限仅回收最旧非活动页防进程泄漏。
  const evictedNote =
    isolatedSpec === undefined ? await evictOldestManagedPageIfFull(host, sessionId, ref, curActive) : "";
  if (!guard.alive(ref)) return staleResult();
  let isoInfo: { context: BrowserContext; key: string; ephemeral: boolean; secretContextId?: string } | undefined;
  let np: Page;
  if (isolatedSpec !== undefined) {
    if (!host.createIsolatedContext) {
      return textResult(
        L("当前宿主不支持 isolatedContext（Browser.newContext 不可用）", "isolatedContext is not supported by the current host (Browser.newContext unavailable)"),
        true,
      );
    }
    isoInfo = await host.createIsolatedContext(sessionId, ref, isolatedSpec);
    if (!guard.alive(ref)) return staleResult();
    np = await isoInfo.context.newPage();
  } else {
    np = await host.context().newPage();
  }
  if (!guard.alive(ref)) {
    await guard.discard(np);
    if (isoInfo?.ephemeral && isoInfo.context.pages().filter((p) => !p.isClosed()).length === 0) {
      ref.isolatedContexts?.delete(isoInfo.key);
      await isoInfo.context.close().catch(() => undefined);
    }
    return staleResult();
  }
  let rec: PageRecord;
  try {
    rec = host.bindRefPage(sessionId, ref, np, true);
    guard.track?.(np);
    if (isoInfo) {
      (ref.isolatedContextOfPage ??= new Map()).set(np, isoInfo);
      if (isoInfo.secretContextId) {
        ref.ensurePageSession(np, rec.id).secretContextId = isoInfo.secretContextId;
      }
    }
  } catch (err) {
    const owner = host.ledger.ownerOf(np);
    if (owner === undefined || owner === sessionId) await guard.discard(np);
    if (isoInfo?.ephemeral && isoInfo.context.pages().filter((p) => !p.isClosed()).length === 0) {
      ref.isolatedContexts?.delete(isoInfo.key);
      await isoInfo.context.close().catch(() => undefined);
    }
    throw err;
  }
  if (host.host.mode !== "everyday") {
    const hasCustomVp =
      typeof args.width === "number" && Number.isFinite(args.width) &&
      typeof args.height === "number" && Number.isFinite(args.height);
    const customVp = hasCustomVp
      ? {
          width: Math.min(4096, Math.max(1, Math.round(args.width as number))),
          height: Math.min(4096, Math.max(1, Math.round(args.height as number))),
        }
      : viewport;
    const dsf = typeof args.deviceScaleFactor === "number" && Number.isFinite(args.deviceScaleFactor) ? args.deviceScaleFactor : undefined;
    const mobile = typeof args.mobile === "boolean" ? args.mobile : undefined;
    if ((dsf !== undefined || mobile !== undefined) && host.setPageViewport) {
      await host.setPageViewport(sessionId, ref, np, { ...customVp, ...(dsf !== undefined ? { deviceScaleFactor: dsf } : {}), ...(mobile !== undefined ? { mobile } : {}) }).catch(() => undefined);
    } else {
      await np.setViewportSize(customVp).catch(() => undefined);
    }
    if (hasCustomVp) {
      setPinnedPageViewport(ref, np, {
        ...customVp,
        ...(dsf !== undefined ? { deviceScaleFactor: dsf } : {}),
        ...(mobile !== undefined ? { mobile } : {}),
      });
    } else {
      setPinnedPageViewport(ref, np, undefined);
    }
  }
  if (!guard.alive(ref)) {
    await guard.discard(np);
    return staleResult();
  }
  if (args.foreground === true) {
    await np.bringToFront().catch(() => undefined);
  }
  await host.syncSessionMocksToPage?.(ref, np);
  await host.syncSessionInitScriptsToPage?.(ref, np);
  const initScript =
    typeof args.initScript === "string" && args.initScript.trim() ? args.initScript : undefined;
  const persistInitScript = args.persistInitScript === true;
  const npPs = ref.ensurePageSession(np, rec.id);
  let networkQuietResult: NetworkQuietResult | undefined;
  let networkIdlePartial: NetworkIdlePartialMeta | undefined;
  const runNewNav = async (): Promise<PageToolResult | undefined> => {
    if (html && host.getPageCdp) {
      if (!guard.alive(ref)) {
        await guard.discard(np);
        return staleResult();
      }
      const htmlQuiet = waitUntil === "network-quiet" ? beginNetworkQuietTracker(np) : undefined;
      try {
        await applyStaticHtmlHarness((p) => host.getPageCdp!(npPs, p), np, html, timeout, {
          onBeforeSetContent: () => host.advanceDocumentSeq?.(sessionId, ref, np, "begin"),
          onAfterSetContent: (identity) => {
            host.advanceDocumentSeq?.(sessionId, ref, np, "commit");
            npPs.syntheticDocumentUrl = identity.documentUrl;
            npPs.syntheticDocumentHash = identity.contentHash;
          },
          onAbortSetContent: () => host.advanceDocumentSeq?.(sessionId, ref, np, "abort"),
        });
      } catch (err) {
        htmlQuiet?.dispose();
        throw err;
      }
      if (htmlQuiet) {
        networkQuietResult = await htmlQuiet.waitQuiet(
          guard.signal ? { signal: guard.signal } : undefined,
        );
      }
      if (!skipSettle) await host.settleDomQuiet(np);
      if (!guard.alive(ref)) return staleResult();
    } else if (url) {
      // 导航是副作用：先复核，已回收则绝不导航。
      if (!guard.alive(ref)) {
        await guard.discard(np);
        return staleResult();
      }
      const quietTracker = waitUntil === "network-quiet" ? beginNetworkQuietTracker(np) : undefined;
      try {
        await np.goto(url, { waitUntil: toPlaywrightWaitUntil(waitUntil), timeout });
      } catch (navErr) {
        quietTracker?.dispose();
        const curUrl = typeof np.url === "function" ? np.url() : "";
        if (
          !(navErr instanceof Error && navErr.name === "AbortError") &&
          curUrl.toLowerCase().startsWith("chrome-error://")
        ) {
          await host.refreshPageInfo(npPs, np).catch(() => undefined);
          return degradedNavErrorResult(rec.id, redactUrlForTool(curUrl), url);
        }
        const partialMeta = await probeNetworkIdlePartial(np, waitUntil, navErr, timeout, {
          source: "goto",
          pageId: rec.id,
          requestedUrl: url,
          getCdp: host.getPageCdp ? (p) => host.getPageCdp!(npPs, p) : undefined,
        });
        if (partialMeta) {
          networkIdlePartial = partialMeta;
          await host.refreshPageInfo(npPs, np).catch(() => undefined);
          return undefined;
        }
        throw navErr;
      }
      if (quietTracker) {
        networkQuietResult = await quietTracker.waitQuiet(
          guard.signal ? { signal: guard.signal } : undefined,
        );
      }
      if (!skipSettle) await host.settleDomQuiet(np);
      if (!guard.alive(ref)) return staleResult();
      if (np.url().toLowerCase().startsWith("chrome-error://")) {
        await host.refreshPageInfo(npPs, np).catch(() => undefined);
        return degradedNavErrorResult(rec.id, redactUrlForTool(np.url()), url);
      }
    }
    return undefined;
  };
  const newNavErr = initScript && host.getPageCdp
    ? await withNavEnhancements(
        (r, p) => host.getPageCdp!(r, p),
        npPs,
        np,
        { initScript, persistInitScript, tagSourceUrl: true },
        runNewNav,
      )
    : await runNewNav();
  if (newNavErr) return newNavErr;
  await host.refreshPageInfo(npPs, np);
  if (!guard.alive(ref)) return staleResult();
  if (networkIdlePartial) {
    return buildNetworkIdlePartialResult(networkIdlePartial, {
      pageId: rec.id,
      title: npPs.pageTitle ?? "",
      note: `${evictedNote}${mockNote}`.trim() || undefined,
    });
  }
  const safeNewUrl = redactUrlForTool(np.url());
  const docUrlNote =
    npPs.syntheticDocumentUrl && /^about:blank$/i.test(np.url())
      ? ` [documentUrl=${npPs.syntheticDocumentUrl}]`
      : "";
  return textResult(
    truncate(
      L(
        `已新建标签页 pageId=${rec.id}（${safeNewUrl}）`,
        `Created tab pageId=${rec.id} (${safeNewUrl})`,
      ),
      BUDGET.confirmMaxChars,
      mainLang(),
    ) +
      docUrlNote +
      formatNetworkQuietNotice(networkQuietResult) +
      evictedNote +
      mockNote,
  );
}

/** syncBuiltinPageViewport：为新建内置页签应用后台虚拟视口并同步写入逐页固定映射。 */
function syncBuiltinPageViewport(
  host: PageToolHost,
  sessionId: string,
  ref: SessionBucket,
  page: Page,
  vpOpts:
    | {
        width: number;
        height: number;
        deviceScaleFactor?: number;
        mobile?: boolean;
        pinned: boolean;
      }
    | undefined,
): void {
  host.applyBuiltinBackgroundViewport(sessionId, ref, page, vpOpts);
  setPinnedPageViewport(
    ref,
    page,
    vpOpts
      ? {
          width: vpOpts.width,
          height: vpOpts.height,
          ...(vpOpts.deviceScaleFactor !== undefined ? { deviceScaleFactor: vpOpts.deviceScaleFactor } : {}),
          ...(vpOpts.mobile !== undefined ? { mobile: vpOpts.mobile } : {}),
        }
      : undefined,
  );
}

/** builtin 后台 agent tab：创建 → 桥目标同步 → 绑定动作页（pageId 回执）。 */
async function runBuiltinNewPage(
  host: PageToolHost,
  sessionId: string,
  ref: SessionBucket,
  args: Record<string, unknown>,
  url: string,
  html: string | undefined,
  waitUntil: NavWaitUntil,
  skipSettle: boolean,
  timeout: number,
  tabEnsureTimeoutMs: number,
  guard: PageExecutionGuard,
  certSessionScope?: boolean,
): Promise<PageToolResult> {
  const driver = resolvePageDriver(host.host);
  if (!driver.isBuiltin)
    return textResult(L("宿主非内置浏览器模式", "Host is not in built-in browser mode"), true);
  const droppedMockIds = ref.activePage() ? droppedPageScopedMockIds(ref) : [];
  const mockNote = pageScopedMockDropSuffix(droppedMockIds);
  const root = host.sessionInfo?.(sessionId)?.root ?? "";
  const isolatedSpec = parseIsolatedContextArg(args.isolatedContext);
  const newTabOpts = {
    ...(isolatedSpec !== undefined ? { isolatedContext: isolatedSpec } : {}),
    ...(args.keepAlive === true ? { keepAlive: true } : {}),
  };
  const created = await driver.newTabWithCleanup(
    sessionId,
    root,
    tabEnsureTimeoutMs,
    L("内置浏览器 agent tab 创建超时", "Built-in browser agent tab creation timed out"),
    Object.keys(newTabOpts).length > 0 ? newTabOpts : undefined,
  );
  if (!created)
    return textResult(formatBuiltinNewPageError(driver.tabQuota(sessionId)), true);
  const closeCreated = async (): Promise<boolean> => {
    return driver.closeTab(sessionId, created.tabId).catch(() => false);
  };
  if (!guard.alive(ref)) {
    await closeCreated();
    return staleResult();
  }
  const page = await host.syncBuiltinPage(sessionId, ref, created.targetId);
  if (!guard.alive(ref)) {
    await closeCreated();
    return staleResult();
  }
  if (!page) {
    await closeCreated();
    return textResult(
      L(
        "内置浏览器 agent tab 已创建但 CDP 桥未暴露目标",
        "Built-in browser agent tab created, but CDP bridge did not expose the target",
      ),
      true,
    );
  }
  const prevActivePage = ref.activePage();
  const prevActivePageId = ref.selectedPageId;
  host.setBuiltinActionPage(sessionId, ref, page);
  await host.syncSessionMocksToPage?.(ref, page);
  await host.syncSessionInitScriptsToPage?.(ref, page);
  const createdMeta = ref.builtinPageMeta.get(page);
  if (createdMeta) {
    if (created.secretContextId && !createdMeta.secretContextId) {
      createdMeta.secretContextId = created.secretContextId;
    }
    if (created.partitionOverride && !createdMeta.partitionOverride) {
      createdMeta.partitionOverride = created.partitionOverride;
    }
  }
  if (created.secretContextId) {
    ref.ensurePageSession(page, host.ledger.idOf(page)).secretContextId = created.secretContextId;
  }
  if (args.keepAlive === true && createdMeta) {
    (ref.keepAliveTabs ??= new Set()).add(`${createdMeta.epoch}:${createdMeta.tabId}`);
  }
  const vpOpts =
    typeof args.width === "number" && typeof args.height === "number"
      ? {
          width: Math.min(4096, Math.max(1, Math.round(args.width))),
          height: Math.min(4096, Math.max(1, Math.round(args.height))),
          ...(typeof args.deviceScaleFactor === "number" ? { deviceScaleFactor: args.deviceScaleFactor } : {}),
          ...(typeof args.mobile === "boolean" ? { mobile: args.mobile } : {}),
          pinned: true,
        }
      : undefined;
  syncBuiltinPageViewport(host, sessionId, ref, page, vpOpts);
  let fgActivated = false;
  let fgVisible = false;
  let fgPopped = false;
  if (args.foreground === true) {
    const fgRes = driver.activateTab(sessionId, created.tabId, { focus: false });
    fgActivated = fgRes?.ok === true;
    fgVisible = fgRes?.visible === true;
    fgPopped = fgRes?.popped === true;
  }
  const initScript =
    typeof args.initScript === "string" && args.initScript.trim() ? args.initScript : undefined;
  const persistInitScript = args.persistInitScript === true;
  const pagePs = ref.ensurePageSession(page, host.ledger.idOf(page));
  let networkQuietResult: NetworkQuietResult | undefined;
  let networkIdlePartial: NetworkIdlePartialMeta | undefined;
  const runBuiltinInitNav = async (): Promise<PageToolResult | undefined> => {
    if (html && host.getPageCdp) {
      if (!guard.alive(ref)) {
        await closeCreated();
        return staleResult();
      }
      const htmlQuiet = waitUntil === "network-quiet" ? beginNetworkQuietTracker(page) : undefined;
      try {
        await applyStaticHtmlHarness((p) => host.getPageCdp!(pagePs, p), page, html, timeout, {
          onBeforeSetContent: () => host.advanceDocumentSeq?.(sessionId, ref, page, "begin"),
          onAfterSetContent: (identity) => {
            host.advanceDocumentSeq?.(sessionId, ref, page, "commit");
            pagePs.syntheticDocumentUrl = identity.documentUrl;
            pagePs.syntheticDocumentHash = identity.contentHash;
          },
          onAbortSetContent: () => host.advanceDocumentSeq?.(sessionId, ref, page, "abort"),
        });
      } catch (err) {
        htmlQuiet?.dispose();
        throw err;
      }
      if (htmlQuiet) {
        networkQuietResult = await htmlQuiet.waitQuiet(
          guard.signal ? { signal: guard.signal } : undefined,
        );
      }
      if (!skipSettle) await host.settleDomQuiet(page);
      if (!guard.alive(ref)) {
        await closeCreated();
        return staleResult();
      }
      syncBuiltinPageViewport(host, sessionId, ref, page, vpOpts);
    } else if (url) {
      // 导航是副作用：先复核再 goto。
      if (!guard.alive(ref)) {
        await closeCreated();
        return staleResult();
      }
      // 与 navigate_page 同用「导航就绪探针」：内置桥在跨域重定向链上会丢
      // Page.lifecycleEvent，raw page.goto 的 domcontentloaded 档位可能永远不满足。
      try {
        await host.gotoResolvingLostLifecycle(
          page,
          url,
          timeout,
          waitUntil,
          waitUntil === "network-quiet"
            ? {
                ...(guard.signal ? { signal: guard.signal } : {}),
                onNetworkQuiet: (r) => { networkQuietResult = r; },
              }
            : undefined,
        );
      } catch (navErr) {
        const curUrl = typeof page.url === "function" ? page.url() : "";
        if (
          !(navErr instanceof Error && navErr.name === "AbortError") &&
          curUrl.toLowerCase().startsWith("chrome-error://")
        ) {
          await host.refreshPageInfo(pagePs, page).catch(() => undefined);
          const failPageId = host.ledger.idOf(page) ?? "";
          return degradedNavErrorResult(failPageId || undefined, redactUrlForTool(curUrl), url);
        }
        const partialMeta = await probeNetworkIdlePartial(page, waitUntil, navErr, timeout, {
          source: "goto",
          pageId: host.ledger.idOf(page) ?? undefined,
          requestedUrl: url,
          getCdp: host.getPageCdp ? (p) => host.getPageCdp!(pagePs, p) : undefined,
        });
        if (partialMeta) {
          networkIdlePartial = partialMeta;
          await host.refreshPageInfo(pagePs, page).catch(() => undefined);
          return undefined;
        }
        throw navErr;
      }
      if (!skipSettle) await host.settleDomQuiet(page);
      if (!guard.alive(ref)) {
        await closeCreated();
        return staleResult();
      }
      // 导航后再次补设视口（防止跨域/跨进程导航重建 RenderFrameHost 后视口丢失）
      syncBuiltinPageViewport(host, sessionId, ref, page, vpOpts);
      if (page.url().toLowerCase().startsWith("chrome-error://")) {
        await host.refreshPageInfo(pagePs, page).catch(() => undefined);
        const failPageId = host.ledger.idOf(page) ?? "";
        return degradedNavErrorResult(failPageId || undefined, redactUrlForTool(page.url()), url);
      }
    }
    return undefined;
  };
  const certFp =
    typeof args.certificateFingerprint === "string" && args.certificateFingerprint.trim()
      ? args.certificateFingerprint.trim()
      : undefined;
  const certOrigin = url ? httpsOriginOf(url) : "";
  const abortCreatedOnCertFailure = async (): Promise<void> => {
    const closed = await closeCreated();
    if (closed) {
      host.clearBuiltinActionBinding(ref);
      ref.deletePageSession(page);
      if (prevActivePage && prevActivePage !== page && !prevActivePage.isClosed()) {
        ref.setActivePage(prevActivePage, prevActivePageId ?? host.ledger.idOf(prevActivePage));
      }
    } else {
      const createdId = host.ledger.idOf(page);
      if (createdId) host.ledger.markStale(createdId, "new_page failed");
    }
  };
  const runNavWithOptionalInit = () =>
    initScript && host.getPageCdp
      ? withNavEnhancements(
          (r, p) => host.getPageCdp!(r, p),
          pagePs,
          page,
          { initScript, persistInitScript, tagSourceUrl: true },
          runBuiltinInitNav,
        )
      : runBuiltinInitNav();

  let builtinNavErr: PageToolResult | undefined;
  let appliedCertTrustScope: CertTrustScope | undefined;
  if (certFp && url) {
    let firstFailed = false;
    let firstThrowErr: unknown;
    try {
      builtinNavErr = await runNavWithOptionalInit();
      firstFailed = Boolean(builtinNavErr?.isError);
    } catch (firstErr) {
      if (firstErr instanceof Error && firstErr.name === "AbortError") {
        await abortCreatedOnCertFailure();
        throw firstErr;
      }
      firstFailed = true;
      firstThrowErr = firstErr;
    }
    if (firstFailed) {
      const liveMeta = ref.builtinPageMeta.get(page);
      const identity: AgentTabIdentity | undefined = liveMeta
        ? { epoch: liveMeta.epoch, tabId: liveMeta.tabId }
        : undefined;
      let trusted: AgentCertificateTrustResult;
      try {
        trusted =
          host.trustCertificate && identity && certOrigin
            ? await host.trustCertificate(sessionId, certOrigin, certFp, identity, {
                sessionScope: certSessionScope === true,
              })
            : { ok: false as const, reason: "not-found" as const };
      } catch (trustErr) {
        await abortCreatedOnCertFailure();
        throw trustErr;
      }
      if (!trusted.ok) {
        await abortCreatedOnCertFailure();
        if (trusted.reason === "not-found") {
          if (firstThrowErr !== undefined) throw firstThrowErr;
          if (builtinNavErr !== undefined) {
            return textResult(
              JSON.stringify({
                ok: false,
                errorCode: "DEGRADED_PAGE",
                category: "navigation",
                recoverable: false,
                tabClosed: true,
                error: L(
                  "新建标签页导航落入错误页且未检测到可信证书错误，已关闭该新建页",
                  "New tab navigation landed on an error page with no trustable certificate error; the new tab was closed",
                ),
                hint: L(
                  "请排查目标站点可达性后重新调用 new_page（勿复用已关闭的新建页 ID）。",
                  "Verify target reachability and call new_page again (do not reuse the closed tab ID).",
                ),
              }),
              true,
            );
          }
        }
        return buildCertTrustFailureResult(certOrigin, trusted.reason, true);
      }
      appliedCertTrustScope = trusted.scope ?? (certSessionScope === true ? "session" : "tab");
      try {
        builtinNavErr = await runNavWithOptionalInit();
      } catch (retryErr) {
        await abortCreatedOnCertFailure();
        throw retryErr;
      }
      if (builtinNavErr?.isError) {
        await abortCreatedOnCertFailure();
        return builtinNavErr;
      }
    }
  } else {
    try {
      builtinNavErr = await runNavWithOptionalInit();
    } catch (navErr) {
      await abortCreatedOnCertFailure();
      throw navErr;
    }
  }
  if (builtinNavErr) {
    if (!certFp && certOrigin && host.certificateError && builtinNavErr.isError) {
      const liveMeta = ref.builtinPageMeta.get(page);
      const identity: AgentTabIdentity | undefined = liveMeta
        ? { epoch: liveMeta.epoch, tabId: liveMeta.tabId }
        : undefined;
      const cert = identity ? await host.certificateError(sessionId, certOrigin, identity) : undefined;
      const first = builtinNavErr.content[0];
      if (cert && first?.type === "text") {
        try {
          const parsed = JSON.parse(first.text) as Record<string, unknown>;
          if (parsed && parsed.errorCode === "DEGRADED_PAGE") {
            return textResult(
              JSON.stringify({
                ...parsed,
                certificate: {
                  origin: cert.origin,
                  host: cert.host,
                  fingerprint: cert.fingerprint,
                  error: maskSensitiveInlineText(redactTextUrls(cert.error, "full")),
                  retryUrl: redactUrlForTool(cert.retryUrl),
                },
                trustCertificateHint: certRetryHintText("new_page"),
              }),
              true,
            );
          }
        } catch {
          /* ignore non-JSON */
        }
      }
    }
    return builtinNavErr;
  }
  await host.refreshPageInfo(pagePs, page);
  if (!guard.alive(ref)) {
    await closeCreated();
    return staleResult();
  }
  const pageId = host.ledger.idOf(page) ?? "";
  const fgNote =
    args.foreground === true && fgActivated && !fgVisible
      ? L(
          `（${builtinInactiveVisibilityNote(fgPopped)}）`,
          ` (${builtinInactiveVisibilityNote(fgPopped)})`,
        )
      : "";
  const safePageUrl = redactUrlForTool(page.url());
  const docUrlNote =
    pagePs.syntheticDocumentUrl && /^about:blank$/i.test(page.url())
      ? ` [documentUrl=${pagePs.syntheticDocumentUrl}]`
      : "";
  const keepNote =
    args.keepAlive === true
      ? L(" [keepAlive=true；跨回合与 LRU 冻结保留，releaseSession/重启仍回收]", " [keepAlive=true; preserved across turns and LRU freezing; releaseSession/restart still reclaim]")
      : "";
  if (networkIdlePartial) {
    return appendCertTrustScopeNote(
      buildNetworkIdlePartialResult(networkIdlePartial, {
        pageId,
        title: pagePs.pageTitle ?? "",
        note: `${keepNote}${fgNote}${mockNote}`.trim() || undefined,
      }),
      appliedCertTrustScope,
    );
  }
  return appendCertTrustScopeNote(
    textResult(
      truncate(
        L(
          `已新建${args.foreground === true && fgActivated ? "前台" : "后台"} agent 标签页 pageId=${pageId}（${safePageUrl}）`,
          `Created ${args.foreground === true && fgActivated ? "foreground" : "background"} agent tab pageId=${pageId} (${safePageUrl})`,
        ),
        BUDGET.confirmMaxChars,
        mainLang(),
      ) +
        docUrlNote +
        formatNetworkQuietNotice(networkQuietResult) +
        keepNote +
        fgNote +
        mockNote,
    ),
    appliedCertTrustScope,
  );
}

/** 内置页签切至前台后物理仍不可见（collapsed / popped minimized）时的统一提示（契约 605）。 */
function builtinInactiveVisibilityNote(popped: boolean): string {
  return popped
    ? L(
        "已切换为当前活动页签，但独立弹出窗口当前处于最小化或不可见状态（visible=false，未强制唤起以避免抢占输入焦点）；take_screenshot 将自动走后台虚拟视口（fromSurface=true，surface=page）采集目标页面图像。",
        "Switched to the active tab, but the popped-out browser window is currently minimized or hidden (visible=false; not forcefully restored to avoid stealing focus); take_screenshot will automatically use the background virtual viewport (fromSurface=true, surface=page).",
      )
    : L(
        "已切换为当前活动页签，但内置浏览器面板当前未展开（visible=false）；take_screenshot 将自动走后台虚拟视口（fromSurface=true，surface=page）采集目标页面图像。",
        "Switched to the active tab, but the built-in browser panel is collapsed (visible=false); take_screenshot will automatically use the background virtual viewport (fromSurface=true, surface=page).",
      );
}

/** show_page：将指定 pageId 切为当前动作页并置前台/激活页签。 */
export async function runShowPage(
  host: PageToolHost,
  sessionId: string,
  args: Record<string, unknown>,
  guard: PageExecutionGuard = NO_GUARD,
): Promise<PageToolResult> {
  if (resolvePageDriver(host.host).isBuiltin && !host.settings.get().browserUse.agentTabs)
    return textResult(
      L(
        "内置浏览器单页模式不支持 show_page：工具固定操作本会话活动页",
        "show_page is not supported in built-in single-tab mode: tools always target this session's active tab",
      ),
      true,
    );
  const pageId = String(args.pageId ?? "");
  const ref = host.refFor(sessionId);
  if (!guard.alive(ref)) return staleResult();
  const resolved = await resolvePage(host, sessionId, ref, pageId, "select");
  if (!guard.alive(ref)) return staleResult();
  if ("error" in resolved) return textResult(resolved.error, true);
  const { rec, page } = resolved;
  if (rec.origin === "builtin" && rec.builtin) {
    const showActive = ref.activePage();
    const droppedMockIds =
      showActive && showActive !== page ? droppedPageScopedMockIds(ref) : [];
    host.setBuiltinActionPage(sessionId, ref, page);
    const activated = resolvePageDriver(host.host).activateTab(sessionId, rec.builtin.tabId, {
      focus: false,
    });
    await host.settleDomQuiet(page);
    if (!guard.alive(ref)) return staleResult();
    const title = safePageTitleOrUrl(await page.title().catch(() => ""), page.url());
    const isVisible = activated?.visible ?? false;
    const payload = {
      pageId: rec.id,
      tabId: rec.builtin.tabId,
      activated: activated?.ok ?? false,
      visible: isVisible,
      popped: activated?.popped ?? false,
      title,
      url: redactUrlForTool(page.url()),
      ...(droppedMockIds.length > 0 ? { mocksLost: droppedMockIds } : {}),
      ...(activated?.ok && !isVisible
        ? {
            note: builtinInactiveVisibilityNote(activated.popped),
          }
        : {}),
    };
    return textResult(JSON.stringify(payload), !payload.activated);
  }
  const selected = await runSelectPage(host, sessionId, args, guard);
  if (selected.isError) return selected;
  let brought = true;
  try {
    await page.bringToFront();
  } catch {
    brought = false;
  }
  const title = safePageTitleOrUrl(await page.title().catch(() => ""), page.url());
  return textResult(
    JSON.stringify({
      pageId: rec.id,
      activated: brought,
      visible: brought,
      title,
      url: redactUrlForTool(page.url()),
    }),
    !brought,
  );
}

/**
 * close_page：按宿主分档（managed 可关本会话认领页 / everyday 只关自建页 /
 * builtin 只关 agent tab / app 拒绝），最后一个本会话页不可关。
 */
export async function runClosePage(
  host: PageToolHost,
  sessionId: string,
  args: Record<string, unknown>,
  guard: PageExecutionGuard = NO_GUARD,
): Promise<PageToolResult> {
  if (resolvePageDriver(host.host).isBuiltin && !host.settings.get().browserUse.agentTabs)
    return textResult(
      L(
        "内置浏览器单页模式不支持 close_page：后台页由回合结束统一回收",
        "close_page is not supported in built-in single-tab mode: the background tab is recycled at turn end",
      ),
      true,
    );
  const pageId = String(args.pageId ?? "");
  const ref = host.refFor(sessionId);
  if (!guard.alive(ref)) return staleResult();
  const staleReason = host.ledger.staleReason(pageId);
  const knownRec = host.ledger.get(pageId);
  if (
    (staleReason === "回合结束，agent 标签页已回收" || staleReason === "Turn ended; agent tab recycled") &&
    (knownRec?.owner === sessionId ||
      host.ledger.ownerOfId(pageId) === sessionId ||
      host.ledger.staleOwner(pageId) === sessionId)
  ) {
    return textResult(
      JSON.stringify({
        pageId,
        closed: true,
        alreadyClosed: true,
        reason: staleReason,
        message: L(
          `标签页 pageId=${pageId} 已在上一回合结束时自动回收，无需重复关闭`,
          `Tab pageId=${pageId} was already recycled at the end of the previous turn; no need to close again`,
        ),
      }),
    );
  }
  if (!knownRec) {
    const dormantClosed = await tryCloseDormantBuiltinAgentTab(host, sessionId, ref, pageId);
    if (dormantClosed) return dormantClosed;
  }
  const resolved = await resolvePage(host, sessionId, ref, pageId, "close");
  if (!guard.alive(ref)) return staleResult();
  if ("error" in resolved) return textResult(resolved.error, true);
  const { rec, page } = resolved;
  if (rec.origin === "builtin")
    return closeBuiltinPage(host, sessionId, ref, rec, page, args, guard);
  if (sessionBrowserPages(host, sessionId).length <= 1) {
    return textResult(
      L("本会话最后一页不能关闭（可先 new_page 再关闭）", "Cannot close the last page of this session (call new_page first)"),
      true,
    );
  }
  if (host.host.mode === "everyday" && !rec.ownsPage) {
    return textResult(
      L(
        "日常模式只允许关闭本会话新建的标签页；用户原有标签页受保护",
        "Everyday mode only allows closing tabs created by this session; existing user tabs are protected",
      ),
      true,
    );
  }
  const title = safePageTitleOrUrl(await page.title().catch(() => ""), page.url());
  // title() 是 await：期间可能被 releaseSession/其他会话改变归属或页数；副作用前复核。
  if (!guard.alive(ref)) return staleResult();
  const drift = revalidateOwnedPage(host, sessionId, rec.id, page);
  if (drift) return textResult(drift, true);
  if (sessionBrowserPages(host, sessionId).length <= 1) {
    return textResult(
      L("本会话最后一页不能关闭（可先 new_page 再关闭）", "Cannot close the last page of this session (call new_page first)"),
      true,
    );
  }
  if (!guard.alive(ref)) return staleResult();
  const closePs = ref.sessionFor(page);
  const closeDialogOpts = extractInlineDialogOpts("close_page", args);
  if (closeDialogOpts && closePs) {
    const preErr = await resolvePreexistingPendingDialog(closePs, page, closeDialogOpts, () =>
      host.awaitDialogSettle?.(sessionId),
    );
    if (preErr) return preErr;
  } else {
    await dismissPendingDialog(ref, page);
  }
  try {
    if (closeDialogOpts) {
      let handled = false;
      const onUnload = (d: Dialog): void => {
        if (handled) return;
        handled = true;
        host.markHandledDialog?.(d);
        ref.clearPendingDialog(page, d);
        if (closeDialogOpts.action === "accept") {
          void d.accept(closeDialogOpts.promptText).catch(() => undefined);
        } else {
          void d.dismiss().catch(() => undefined);
        }
      };
      const prependOnce = (page as { prependOnceListener?: (ev: "dialog", fn: (d: Dialog) => void) => void })
        .prependOnceListener;
      if (typeof prependOnce === "function") prependOnce.call(page, "dialog", onUnload);
      else page.once("dialog", onUnload);
      try {
        await page.close({ runBeforeUnload: true } as Parameters<Page["close"]>[0]);
      } finally {
        page.off?.("dialog", onUnload);
      }
    } else {
      await page.close();
    }
  } catch (err) {
    return textResult(
      L(
        `关闭标签页失败：${err instanceof Error ? err.message : String(err)}`,
        `Failed to close tab: ${err instanceof Error ? err.message : String(err)}`,
      ),
      true,
    );
  }
  if (!page.isClosed()) {
    return textResult(
      JSON.stringify({
        pageId: rec.id,
        closed: false,
        reason: "beforeunload-dismissed",
        title,
        message: L(
          `标签页 pageId=${rec.id}（${title}）因 beforeunload 对话框取消而保持打开`,
          `Tab pageId=${rec.id} (${title}) remained open because beforeunload dialog was dismissed`,
        ),
      }),
    );
  }
  host.ledger.markStale(rec.id, L("页面已关闭", "Page closed"));
  host.ledger.release(page);
  const closedActive = ref.activePage() === page;
  ref.deletePageSession(page);
  await cleanupIsolatedPage(host, ref, page);
  if (closedActive) {
    const nextPages = sessionBrowserPages(host, sessionId);
    if (nextPages.length > 0) {
      const next = nextPages[0]!;
      const nextRec = host.ledger.recordOf(next);
      host.bindRefPage(sessionId, ref, next, nextRec?.ownsPage ?? true);
      await host.settleDomQuiet(next);
    } else {
      host.resetRef(ref, undefined, false, true);
    }
  } else {
    const activeAfter = ref.activePage();
    if (activeAfter && !activeAfter.isClosed()) {
      await host.settleDomQuiet(activeAfter);
    }
  }
  return textResult(
    truncate(
      L(`已关闭标签页 pageId=${rec.id}（${title}）`, `Closed tab pageId=${rec.id} (${title})`),
      BUDGET.confirmMaxChars,
      mainLang(),
    ),
  );
}

async function closeBuiltinPage(
  host: PageToolHost,
  sessionId: string,
  ref: SessionBucket,
  rec: PageRecord,
  page: Page,
  args: Record<string, unknown>,
  guard: PageExecutionGuard,
): Promise<PageToolResult> {
  const driver = resolvePageDriver(host.host);
  if (!driver.isBuiltin || !rec.builtin)
    return textResult(L("宿主非内置浏览器模式", "Host is not in built-in browser mode"), true);
  const target = driver
    .listTabs(sessionId)
    .find(
      (t) =>
        t.epoch === rec.builtin!.epoch && t.tabId === rec.builtin!.tabId,
    );
  if (!target) {
    const reason = L("标签页已关闭或用户已切换", "Tab closed or user switched");
    host.ledger.markStale(rec.id, reason);
    return textResult(pageStaleText(rec.id, reason, host.ledger.staleMeta(rec.id)), true);
  }
  if (target.owner !== "agent") {
    return textResult(
      L(
        "close_page 仅允许关闭 agent 标签页；用户手动打开的标签页不能由 agent 关闭",
        "close_page can only close agent tabs; user-opened tabs cannot be closed by the agent",
      ),
      true,
    );
  }
  if (!guard.alive(ref)) return staleResult();
  const builtinClosePs = ref.sessionFor(page);
  const builtinDialogOpts = extractInlineDialogOpts("close_page", args);
  if (builtinDialogOpts && builtinClosePs) {
    const preErr = await resolvePreexistingPendingDialog(builtinClosePs, page, builtinDialogOpts, () =>
      host.awaitDialogSettle?.(sessionId),
    );
    if (preErr) return preErr;
  } else {
    await dismissPendingDialog(ref, page);
  }
  const ok = await driver.closeTab(sessionId, target.tabId);
  if (!ok) {
    return textResult(
      L(`关闭 agent 标签页失败：${target.tabId}`, `Failed to close agent tab: ${target.tabId}`),
      true,
    );
  }
  const wasActiveBuiltin = ref.activePage() === page;
  ref.appPages.delete(page);
  ref.builtinPageMeta.delete(page);
  ref.deletePageSession(page);
  ref.builtinTabViewports?.delete(`${rec.builtin.epoch}:${rec.builtin.tabId}`);
  if (wasActiveBuiltin) {
    host.clearBuiltinActionBinding(ref);
    const nextAgent = [...ref.appPages].find(
      (p) => !p.isClosed() && ref.builtinPageMeta.get(p)?.owner === "agent",
    );
    if (nextAgent) {
      host.setBuiltinActionPage(sessionId, ref, nextAgent);
    } else {
      if (ref.appPages.size === 0) {
        host.resetRef(ref, undefined, false, true);
      }
      markAgentTabClosed(ref);
    }
  } else {
    const activeAfter = ref.activePage();
    if (activeAfter && !activeAfter.isClosed()) {
      // 关 tab 可能联动剩余页（opener 关系等）：活动页仍在则做有上限静默。
      await host.settleDomQuiet(activeAfter);
    }
  }
  host.ledger.markStale(rec.id, L("标签页已关闭", "Tab closed"));
  host.ledger.release(page);
  const quotaSuffix = formatCloseQuotaSuffix(driver.tabQuota(sessionId));
  const closedLabel = safePageTitleOrUrl(target.title, target.url);
  return textResult(
    truncate(
      L(
        `已关闭 agent 标签页 pageId=${rec.id}（${closedLabel}）`,
        `Closed agent tab pageId=${rec.id} (${closedLabel})`,
      ),
      BUDGET.confirmMaxChars,
      mainLang(),
    ) + quotaSuffix,
  );
}

/** 本会话 live 的受管页（close 的「最后一页」判据；覆盖默认与隔离上下文）。 */
function sessionBrowserPages(
  host: PageToolHost,
  sessionId: string,
): Page[] {
  return allBrowserCandidatePages(host, host.pages.get(sessionId)).filter((p) => {
    if (p.isClosed()) return false;
    const rec = host.ledger.recordOf(p);
    return rec?.origin === "browser" && rec.owner === sessionId;
  });
}

/** await 后复核：pageId/Page/owner/stale 任一漂移即拒绝副作用（TOCTOU 防线）。 */
function revalidateOwnedPage(
  host: PageToolHost,
  sessionId: string,
  pageId: string,
  page: Page,
): string | undefined {
  const rec = host.ledger.get(pageId);
  if (!rec || rec.owner !== sessionId || rec.page !== page)
    return pageUnavailableText(pageId);
  const stale = host.ledger.staleReason(pageId);
  if (stale) return pageStaleText(pageId, stale, host.ledger.staleMeta(pageId));
  if (page.isClosed()) return pageStaleText(pageId, L("页面已关闭", "Page closed"), host.ledger.staleMeta(pageId));
  return undefined;
}

/**
 * select/close 的唯一解析入口（spec §5.3）：owner/stale 判据 → app 拒绝 →
 * 未认领同步 claim → builtin 按 (epoch,tabId) 重解析（Page 换代复用 pageId）。
 * 不存在与他人页**同一文案**，不泄漏对方 sessionId（I7）。
 */
export async function resolvePage(
  host: PageToolHost,
  sessionId: string,
  ref: SessionBucket,
  pageId: string,
  op: "select" | "close",
): Promise<{ rec: PageRecord; page: Page; wasThawed?: boolean } | { error: string }> {
  let wasThawed = false;
  // app 接管会话不支持切换/关闭（无论传入的 pageId 指向哪类页）。
  if (ref.origin === "app")
    return {
      error: L(
        "桌面应用接管会话不支持切换/关闭页面",
        "Desktop app takeover sessions do not support switching/closing pages",
      ),
    };
  let rec = host.ledger.get(pageId);
  // builtin 休眠 id：Page 已随跨进程导航销毁，但 tab 还在 → 先按 (epoch,tabId)
  // 重解析并复用 pageId；归属他人的休眠 id 绝不转让。
  const driver = resolvePageDriver(host.host);
  const dormantKey = rec ? undefined : host.ledger.builtinKeyOf(pageId);
  if (!rec && dormantKey) {
    const owner = host.ledger.ownerOfId(pageId);
    if (owner !== undefined && owner !== sessionId)
      return { error: pageUnavailableText(pageId) };
    let target = driver
      .listTabs(sessionId, op === "select" ? { includeFrozen: true } : undefined)
      .find(
        (t) =>
          t.epoch === dormantKey.epoch && t.tabId === dormantKey.tabId,
      );
    if (!target) {
      const reason = L("标签页已关闭或用户已切换", "Tab closed or user switched");
      host.ledger.markStale(pageId, reason);
      return { error: pageStaleText(pageId, reason) };
    }
    if (target.frozen && op === "select" && driver.isBuiltin) {
      const thawed = driver.thawTab(sessionId, target.tabId);
      if (!thawed) {
        return {
          error: L(
            `解冻标签页失败（pageId=${pageId}）`,
            `Failed to thaw frozen tab (pageId=${pageId})`,
          ),
        };
      }
      wasThawed = true;
      target =
        driver
          .listTabs(sessionId)
          .find((t) => t.epoch === dormantKey.epoch && t.tabId === dormantKey.tabId) ?? target;
    }
    const rebound = await host.syncBuiltinPage(
      sessionId,
      ref,
      target.targetId,
    );
    if (!rebound)
      return {
        error: L(
          `pageId=${pageId} 尚未就绪（CDP 桥未暴露目标）`,
          `pageId=${pageId} is not ready yet (target not exposed by CDP bridge)`,
        ),
      };
    rec = host.ledger.get(pageId);
    if (!rec || rec.owner !== sessionId)
      return { error: pageUnavailableText(pageId) };
  }
  if (!rec) {
    const stale = host.ledger.staleReason(pageId);
    if (stale) {
      const staleOwner = host.ledger.staleOwner(pageId);
      if (staleOwner === undefined || staleOwner === sessionId) {
        return { error: pageStaleText(pageId, stale) };
      }
    }
    return { error: pageUnavailableText(pageId) };
  }
  if (rec.owner !== undefined && rec.owner !== sessionId)
    return { error: pageUnavailableText(pageId) };
  const stale = host.ledger.staleReason(pageId);
  if (stale) return { error: pageStaleText(pageId, stale) };
  if (rec.origin === "app")
    return {
      error: L(
        "桌面应用接管会话不支持切换/关闭页面",
        "Desktop app takeover sessions do not support switching/closing pages",
      ),
    };
  if (host.pageActionPending(rec.page as Page))
    return { error: pageBusyText(pageId) };
  if (op === "close" && rec.owner !== sessionId)
    return { error: pageUnavailableText(pageId) };
  if (op === "select" && rec.owner === undefined) {
    if (!host.ledger.claim(pageId, sessionId))
      return { error: pageUnavailableText(pageId) };
  }
  let page = rec.page as Page;
  if (rec.builtin) {
    let target = driver
      .listTabs(sessionId, op === "select" ? { includeFrozen: true } : undefined)
      .find(
        (t) =>
          t.epoch === rec.builtin!.epoch &&
          t.tabId === rec.builtin!.tabId,
      );
    if (!target) {
      const reason = L("标签页已关闭或用户已切换", "Tab closed or user switched");
      host.ledger.markStale(pageId, reason);
      return { error: pageStaleText(pageId, reason) };
    }
    if (target.frozen && op === "select" && driver.isBuiltin) {
      const thawed = driver.thawTab(sessionId, target.tabId);
      if (!thawed) {
        return {
          error: L(
            `解冻标签页失败（pageId=${pageId}）`,
            `Failed to thaw frozen tab (pageId=${pageId})`,
          ),
        };
      }
      wasThawed = true;
      target =
        driver
          .listTabs(sessionId)
          .find((t) => t.epoch === rec!.builtin!.epoch && t.tabId === rec!.builtin!.tabId) ?? target;
    }
    if (page.isClosed() || wasThawed) {
      const rebound = await host.syncBuiltinPage(
        sessionId,
        ref,
        target.targetId,
      );
      if (!rebound)
        return {
          error: L(
            `pageId=${pageId} 尚未就绪（CDP 桥未暴露目标）`,
            `pageId=${pageId} is not ready yet (target not exposed by CDP bridge)`,
          ),
        };
      const latest = host.ledger.get(pageId);
      if (!latest || latest.owner !== sessionId || latest.page !== rebound)
        return { error: pageUnavailableText(pageId) };
      page = rebound;
    }
  }
  if (page.isClosed()) {
    const reason = L("页面已关闭", "Page closed");
    host.ledger.markStale(pageId, reason);
    return { error: pageStaleText(pageId, reason) };
  }
  if (host.pageActionPending(page)) return { error: pageBusyText(pageId) };
  return { rec, page, ...(wasThawed ? { wasThawed: true } : {}) };
}
