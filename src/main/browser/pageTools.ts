/**
 * 页面工具层（S1-WA）—— list/select/close/new_page 的编排从 BrowserService 搬出，
 * 用**结构注入**（PageToolHost）反向调用宿主能力，保证 BrowserService 热文件零增长
 * （契约 452；spec §4.4 的「先减法、后接线」）。
 *
 * 依赖方向（契约 448）：本模块零 electron / 零 playwright 运行时依赖（Page 仅 type），
 * 只 import policy 常量、pageIdentity 账本、pageRef 页面桶类型与 hostTypes 接口。
 */

import type { BrowserContext, CDPSession, Page } from "playwright-core";

import { BUDGET, redactUrlForTool, truncate } from "./policy";
import { maskSensitiveInlineText, redactTextUrls } from "../util/urlRedact";
import { formatPageTargetTag } from "./actionTargetEcho";
import {
  applyStaticHtmlHarness,
  degradedNavErrorResult,
  isAllowedNavUrl,
  parseNavWaitUntil,
  type NavWaitUntil,
} from "./navProbe";
import {
  pageIdSeq,
  type PageBuiltinKey,
  type PageLedger,
  type PageRecord,
} from "./pageIdentity";
import {
  builtinUrlHealthFields,
  filterUnclaimedBuiltinTargets,
  formatBuiltinNewPageError,
  formatCloseQuotaSuffix,
  isBuiltinTabClaimedByOther,
  markAgentTabClosed,
  matchesBuiltinOwnerFilter,
  parseListOwnerFilter,
  userTabSelectWarning,
} from "./builtinTargetPlan";
import {
  agentNewTabWithCleanup,
  isBuiltinHost,
  type BrowserHostLike,
} from "./hostTypes";
import { withNavEnhancements } from "./frameTools";
import { dismissPendingDialog } from "./inputTools";
import { clearSnapshotCaches, setPinnedPageViewport } from "./pageRuntime";
import type { PageRef } from "./pageRef";
import { staleSessionResult as staleResult, textResult, type PageToolResult } from "./toolResult";
import { L, mainLang } from "../i18n";

function safePageTitle(title: string | undefined): string {
  return title ? maskSensitiveInlineText(redactTextUrls(title, "full")) : "";
}

function safePageTitleOrUrl(title: string | undefined, url: string): string {
  return safePageTitle(title) || redactUrlForTool(url);
}

/**
 * 可选执行守卫（BrowserService 注入会话代次 + 桶身份 + abort 判据；缺省 =
 * 恒有效，保持既有直调语义）。每个 await 之后与关页/绑页/导航等副作用之前
 * 都要复核：releaseSession/stop 在 await 窗口内发生时，迟到页绝不入账/导航。
 */
export interface PageExecutionGuard {
  /** 当前执行是否仍属于同一会话代次与同一个页面桶。 */
  alive(ref: PageRef): boolean;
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
  readonly pages: Map<string, PageRef>;
  readonly settings: {
    get(): { browserUse: { agentTabs?: boolean } };
  };
  readonly sessionInfo?: (sessionId: string) => { root?: string } | undefined;
  refFor(sessionId: string): PageRef;
  context(): { pages(): Page[]; newPage(): Promise<Page> };
  bindRefPage(
    sessionId: string,
    ref: PageRef,
    page: Page,
    ownsPage: boolean,
  ): PageRecord;
  resetRef(
    ref: PageRef,
    reason?: string,
    preserveAlive?: boolean,
    preserveSessionMocks?: boolean,
  ): void;
  repointAppPage(sessionId: string, ref: PageRef): Page | undefined;
  clearBuiltinActionBinding(ref: PageRef): void;
  setBuiltinActionPage(sessionId: string, ref: PageRef, page: Page): void;
  syncBuiltinPage(
    sessionId: string,
    ref: PageRef,
    targetId: string,
  ): Promise<Page | undefined>;
  settleDomQuiet(page: Page): Promise<void>;
  pageActionPending(page: Page, exceptSessionId?: string): boolean;
  refreshPageInfo(ref: PageRef, page: Page): Promise<void>;
  dropPageCdp(ref: PageRef): void;
  applyBuiltinBackgroundViewport(
    sessionId: string,
    ref: PageRef,
    page: Page,
    opts?: {
      width?: number;
      height?: number;
      deviceScaleFactor?: number;
      mobile?: boolean;
      pinned?: boolean;
    },
  ): void;
  syncSessionMocksToPage?(ref: PageRef, page: Page): Promise<void> | void;
  setPageViewport?(
    sessionId: string,
    ref: PageRef,
    page: Page,
    opts: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
  ): Promise<void>;
  createIsolatedContext?(
    sessionId: string,
    ref: PageRef,
    isolatedSpec: boolean | string,
  ): Promise<{ context: BrowserContext; key: string; ephemeral: boolean }>;
  getPageCdp?(ref: PageRef, page: Page): Promise<CDPSession>;
  gotoResolvingLostLifecycle(
    page: Page,
    url: string,
    timeout: number,
    waitUntil?: NavWaitUntil,
  ): Promise<void>;
}

function droppedPageScopedMockIds(ref: PageRef): string[] {
  return (ref.mockRoutes ?? [])
    .filter((e) => e.active && e.enabled && e.scope !== "session")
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

function allBrowserCandidatePages(host: PageToolHost, ref: PageRef | undefined): Page[] {
  const seen = new Set<Page>();
  const out: Page[] = [];
  for (const p of host.context().pages()) {
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  if (ref?.isolatedContexts) {
    for (const isoCtx of ref.isolatedContexts.values()) {
      for (const p of isoCtx.pages()) {
        if (seen.has(p)) continue;
        seen.add(p);
        out.push(p);
      }
    }
  }
  return out;
}

async function cleanupIsolatedPage(ref: PageRef, page: Page): Promise<void> {
  const meta = ref.isolatedContextOfPage?.get(page);
  if (!meta) return;
  ref.isolatedContextOfPage?.delete(page);
  if (meta.ephemeral && meta.context.pages().filter((p) => !p.isClosed()).length === 0) {
    ref.isolatedContexts?.delete(meta.key);
    await meta.context.close().catch(() => undefined);
  }
}

/** 页面不可用统一文案（不存在 / 他人页同一出口，不泄漏对方 sessionId，I7）。 */
function pageUnavailableText(pageId: string): string {
  return JSON.stringify({
    ok: false,
    errorCode: "PAGE_UNAVAILABLE",
    pageId,
    lifecycleState: "unavailable",
    statePreserved: false,
    error: L(
      `pageId=${pageId} 不可用（不存在或不属于本会话），请重新 list_pages`,
      `pageId=${pageId} is unavailable (does not exist or does not belong to this session); call list_pages again`,
    ),
  });
}

/** 本会话已失效页文案（stale 原因来自账本；跨会话 stale 在 resolvePage 已归入不可用）。 */
function pageStaleText(pageId: string, reason: string): string {
  return JSON.stringify({
    ok: false,
    errorCode: "PAGE_STALE",
    pageId,
    lifecycleState: "closed-or-recycled",
    statePreserved: false,
    reason,
    error: L(
      `pageId=${pageId} 已失效（${reason}），请重新 list_pages`,
      `pageId=${pageId} is stale (${reason}); call list_pages again`,
    ),
  });
}

function pageBusyText(pageId: string): string {
  return L(
    `pageId=${pageId} 的上一动作仍未终态，暂不可认领或切换`,
    `Previous action on pageId=${pageId} is still in flight; cannot claim or switch yet`,
  );
}

/** list_pages 前置分流：不调用 sessionPage/newPage，也不 mount/sync builtin 目标。 */
export async function runListPages(
  host: PageToolHost,
  sessionId: string,
  args?: Record<string, unknown>,
): Promise<PageToolResult> {
  const ref = host.pages.get(sessionId);
  const ownerFilter = parseListOwnerFilter(args);
  if (isBuiltinHost(host.host)) {
    // 单页模式（agentTabs=false）：恢复旧语义 —— 只列本会话活动 tab 一行，
    // 不 mount/不建页/不列出其他 tab（spec §5.3 list 纯读）。
    if (!host.settings.get().browserUse.agentTabs)
      return runBuiltinSinglePage(host, sessionId, ref, ownerFilter);
    return runBuiltinListPages(host, sessionId, ownerFilter);
  }
  if (ref?.origin === "app") return listAppPages(host, sessionId, ref, ownerFilter);
  return listBrowserPages(host, sessionId, ref, ownerFilter);
}

/** builtin 单页模式：本会话活动 tab 一行（已绑定才发 pageId/ready:true）。 */
async function runBuiltinSinglePage(
  host: PageToolHost,
  sessionId: string,
  ref: PageRef | undefined,
  ownerFilter: "agent" | "user" | "all",
): Promise<PageToolResult> {
  if (!isBuiltinHost(host.host))
    return textResult(L("宿主非内置浏览器模式", "Host is not in built-in browser mode"), true);
  const bound =
    ref?.page &&
    !ref.page.isClosed() &&
    !host.pageActionPending(ref.page, sessionId)
      ? ref.page
      : undefined;
  const { targets: raw } = filterUnclaimedBuiltinTargets(
    host.host.agentListTabs(sessionId, { includeFrozen: true }),
    (t) => isBuiltinTabClaimedByOther(host.ledger, host.pages, sessionId, t),
  );
  const rec = bound ? host.ledger.recordOf(bound) : undefined;
  const tab =
    (rec?.builtin ? raw.find((t) => t.tabId === rec.builtin!.tabId) : undefined) ??
    raw.find((t) => t.active) ??
    raw[0];
  if (!bound && !tab) return textResult("[]");
  const owner = tab?.owner ?? (bound ? ref?.builtinPageMeta.get(bound)?.owner ?? (ref?.ownsPage ? "agent" : "user") : "user");
  if (!matchesBuiltinOwnerFilter(owner, ownerFilter)) return textResult("[]");
  const rawUrl = bound ? bound.url() : tab!.url;
  const singlePageId =
    rec?.id ??
    (tab?.frozen
      ? host.ledger.ensureDormantBuiltin(sessionId, { epoch: tab.epoch, tabId: tab.tabId }, owner === "agent")
      : undefined);
  const isVisible = tab?.visible ?? host.host.agentViewReady(sessionId);
  const list = [
    {
      ...(singlePageId ? { pageId: singlePageId } : {}),
      ...(tab ? { tabId: tab.tabId } : {}),
      url: redactUrlForTool(rawUrl),
      title: safePageTitle(
        bound ? (await bound.title().catch(() => "")) || tab?.title || "" : tab!.title,
      ),
      active: true,
      visible: isVisible,
      owner,
      origin: "builtin",
      ready: tab?.frozen ? false : bound !== undefined,
      ...(tab?.frozen ? { frozen: true } : {}),
      lifecycleState: tab?.frozen ? "frozen" : bound ? (isVisible ? "active" : "background") : "unbound",
      statePreserved: !tab?.frozen && bound !== undefined,
      viewDiscarded: Boolean(tab?.frozen),
      ...builtinUrlHealthFields(rawUrl, tab?.lastValidUrl, redactUrlForTool),
    },
  ];
  return textResult(JSON.stringify(list, null, 2));
}

/** 受管/日常：本会话 live 页（pageId 升序）+ 未被任何会话认领的页（追加）。 */
async function listBrowserPages(
  host: PageToolHost,
  sessionId: string,
  ref: PageRef | undefined,
  ownerFilter: "agent" | "user" | "all",
): Promise<PageToolResult> {
  host.ledger.sweepClosed((p) => (p as Page).isClosed());
  const self: PageRecord[] = [];
  const unclaimed: PageRecord[] = [];
  for (const p of allBrowserCandidatePages(host, ref)) {
    if (p.isClosed() || host.pageActionPending(p, sessionId)) continue;
    const rec =
      host.ledger.recordOf(p) ??
      host.ledger.bind(p, { origin: "browser", ownsPage: false });
    if (rec.owner === sessionId) self.push(rec);
    else if (rec.owner === undefined) unclaimed.push(rec);
  }
  const bySeq = (a: PageRecord, b: PageRecord) =>
    pageIdSeq(a.id) - pageIdSeq(b.id);
  self.sort(bySeq);
  unclaimed.sort(bySeq);
  const selected =
    ownerFilter === "agent"
      ? self.filter((rec) => rec.ownsPage)
      : ownerFilter === "user"
        ? [...self.filter((rec) => !rec.ownsPage), ...unclaimed]
        : [...self, ...unclaimed];
  const active = ref?.page;
  const list = await Promise.all(
    selected.map(async (rec) => {
      const p = rec.page as Page;
      const isoMeta = ref?.isolatedContextOfPage?.get(p);
      return {
        pageId: rec.id,
        url: redactUrlForTool(p.url()),
        title: safePageTitle(await p.title().catch(() => "")),
        active: p === active,
        owned: rec.ownsPage,
        origin: "browser",
        owner: rec.owner === sessionId ? "self" : "unclaimed",
        ...(isoMeta
          ? {
              isolatedContext: isoMeta.ephemeral ? true : isoMeta.key.slice(5),
            }
          : {}),
      };
    }),
  );
  return textResult(JSON.stringify(list, null, 2));
}

/** CDP 接管的 app 会话：只列本桶 appPages（不暴露其他会话的受管页）。 */
async function listAppPages(
  host: PageToolHost,
  sessionId: string,
  ref: PageRef,
  ownerFilter: "agent" | "user" | "all",
): Promise<PageToolResult> {
  if (ownerFilter === "agent") return textResult("[]");
  const list: Array<Record<string, unknown>> = [];
  for (const p of ref.appPages) {
    if (p.isClosed() || host.pageActionPending(p, sessionId)) continue;
    list.push({
      pageId: host.ledger.idOf(p) ?? "",
      url: redactUrlForTool(p.url()),
      title: safePageTitle(await p.title().catch(() => "")),
      active: p === ref.page,
      origin: "app",
      label: ref.appLabel ?? "",
    });
  }
  return textResult(JSON.stringify(list, null, 2));
}

/** builtin：纯读 host.agentListTabs；已绑定 Page 的行才发 pageId（ready=true）。 */
async function runBuiltinListPages(
  host: PageToolHost,
  sessionId: string,
  ownerFilter: "agent" | "user" | "all",
): Promise<PageToolResult> {
  if (!isBuiltinHost(host.host))
    return textResult(L("宿主非内置浏览器模式", "Host is not in built-in browser mode"), true);
  const current = host.pages.get(sessionId)?.page;
  const byTab = new Map<
    string,
    { id: string; builtin: PageBuiltinKey; page?: object }
  >();
  for (const rec of host.ledger.liveRecords()) {
    if (rec.owner === sessionId && rec.builtin)
      byTab.set(`${rec.builtin.epoch}:${rec.builtin.tabId}`, {
        id: rec.id,
        builtin: rec.builtin,
        page: rec.page,
      });
  }
  for (const rec of host.ledger.dormantRecords()) {
    const key = `${rec.key.epoch}:${rec.key.tabId}`;
    if (rec.owner === sessionId && !byTab.has(key))
      byTab.set(key, { id: rec.id, builtin: rec.key });
  }
  const { targets: raw } = filterUnclaimedBuiltinTargets(
    host.host.agentListTabs(sessionId, { includeFrozen: true }),
    (t) => isBuiltinTabClaimedByOther(host.ledger, host.pages, sessionId, t),
  );
  const ordered = [
    ...raw.filter((t) => t.owner === "agent"),
    ...raw.filter((t) => t.owner === "user"),
  ].filter((t) => matchesBuiltinOwnerFilter(t.owner, ownerFilter));
  const ref = host.pages.get(sessionId);
  const builtinHost = host.host;
  const list = await Promise.all(
    ordered.map(async (t) => {
      const rec = byTab.get(`${t.epoch}:${t.tabId}`);
      const page = rec?.page as Page | undefined;
      const live =
        page && !page.isClosed() && !host.pageActionPending(page, sessionId)
          ? page
          : undefined;
      const pageId =
        rec?.id ??
        (t.frozen
          ? host.ledger.ensureDormantBuiltin(
              sessionId,
              { epoch: t.epoch, tabId: t.tabId },
              t.owner === "agent",
            )
          : undefined);
      const isVisible =
        t.visible ?? (t.active && builtinHost.agentViewReady(sessionId));
      const rawUrl = live ? live.url() : t.url;
      const keepAlive = Boolean(ref?.keepAliveTabs?.has(`${t.epoch}:${t.tabId}`));
      return {
        ...(pageId ? { pageId } : {}),
        tabId: t.tabId,
        url: redactUrlForTool(rawUrl),
        ...builtinUrlHealthFields(rawUrl, t.lastValidUrl, redactUrlForTool),
        title: safePageTitle(
          live ? (await live.title().catch(() => "")) || t.title : t.title,
        ),
        active: live !== undefined && live === current,
        visible: isVisible,
        owner: t.owner,
        origin: "builtin",
        ready: t.frozen ? false : live !== undefined,
        ...(t.frozen ? { frozen: true } : {}),
        lifecycleState: t.frozen ? "frozen" : isVisible ? "active" : "background",
        statePreserved: !t.frozen && live !== undefined,
        viewDiscarded: Boolean(t.frozen),
        ...(keepAlive ? { keepAlive: true } : {}),
        evidenceScope: isVisible ? "visible-page" : "agent-virtual-viewport",
          ...(!isVisible
          ? {
              interactionNote: t.frozen
                ? L(
                    "已冻结标签页（view 已回收，visible=false）；调用 select_page 或导航动作将自动解冻恢复页面。",
                    "Frozen tab (view reclaimed, visible=false); calling select_page or a navigation action will automatically thaw and restore it.",
                  )
                : t.active
                  ? L(
                      "当前活动标签页（内置浏览器面板未展开或窗口最小化）：visible=false；布局与截图自动走后台虚拟视口（fromSurface=true，surface=page），无需展开面板即可捕获真实页面图像。",
                      "Current active tab (built-in browser panel collapsed or window minimized): visible=false; layout and screenshots automatically use the background virtual viewport (fromSurface=true, surface=page) without needing to open the panel.",
                    )
                  : t.owner === "user"
                    ? L(
                        "后台用户标签页（非当前激活标签，visible=false，owner=user）；归属用户资产，agent 无法关闭，调用 select_page 前请确认不打断用户。",
                        "Background user tab (inactive, visible=false, owner=user); owned by the user and protected from close_page.",
                      )
                    : L(
                        "后台 agent 页：visible=false（非用户当前活动页）；布局与截图自动走后台虚拟视口（fromSurface=true，surface=page），document.visibilityState 需以 env 实测为准。",
                        "Background agent tab: visible=false (not the user's active tab); layout and screenshots automatically use the background virtual viewport (fromSurface=true, surface=page). Check document.visibilityState via env evaluation if needed.",
                      ),
            }
          : {}),
      };
    }),
  );
  return textResult(JSON.stringify(list, null, 2));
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
): Promise<PageToolResult> {
  if (isBuiltinHost(host.host) && !host.settings.get().browserUse.agentTabs)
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
  const droppedMockIds =
    ref.page && ref.page !== page ? droppedPageScopedMockIds(ref) : [];
  const mockNote = pageScopedMockDropSuffix(droppedMockIds);
  if (rec.origin === "builtin") {
    // 只切 CDP 动作目标页；用户可视活动 tab 不变（明确选择 user tab 时记标以备折叠保留）。
    host.setBuiltinActionPage(sessionId, ref, page);
    await host.syncSessionMocksToPage?.(ref, page);
    const selectedOwner = ref.builtinPageMeta.get(page)?.owner;
    if (selectedOwner === "user") {
      ref.userTabExplicit = true;
    }
    let initScriptReplayed = false;
    if (wasThawed && rec.builtin) {
      const persisted = ref.tabInitScripts?.get(`${rec.builtin.epoch}:${rec.builtin.tabId}`);
      if (persisted && host.getPageCdp) {
        const cdp = await host.getPageCdp(ref, page).catch(() => undefined);
        if (cdp) {
          await cdp.send("Page.enable").catch(() => undefined);
          await cdp
            .send("Page.addScriptToEvaluateOnNewDocument", {
              source: `${persisted}\n//# sourceURL=cyberslots-init.js`,
            })
            .catch(() => undefined);
          await page.reload({ waitUntil: "domcontentloaded" }).catch(() => undefined);
          initScriptReplayed = true;
        }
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
        thawNote +
        mockNote +
        userTabSelectWarning(selectedOwner) +
        targetTag,
    );
  }
  if (ref.page === page) {
    // select 当前页：只清 uid/快照/DOM 缓存，不关页、不重挂监听（修 C14）。
    void host.dropPageCdp(ref);
    clearSnapshotCaches(ref);
  } else {
    if (ref.creating) await ref.creating.catch(() => undefined);
    // 绑定/关旧页都是副作用：等待期间会话可能已回收，先复核再动手。
    if (!guard.alive(ref)) return staleResult();
    const oldPage = ref.page;
    const oldOwns = ref.ownsPage;
    // 先绑定新页（归属冲突会抛错，旧页保持原样），成功后再关本会话旧自建页；
    // 用户原有标签与隔离上下文页均不因切换而被误关。
    const keepOldForIso =
      oldPage !== undefined &&
      (Boolean(ref.isolatedContextOfPage?.has(oldPage)) ||
        Boolean(ref.isolatedContextOfPage?.has(page)));
    host.bindRefPage(sessionId, ref, page, rec.ownsPage);
    await host.syncSessionMocksToPage?.(ref, page);
    if (oldPage && !oldPage.isClosed() && oldOwns && !keepOldForIso) {
      if (!guard.alive(ref)) return staleResult();
      await oldPage.close().catch(() => undefined);
    }
  }
  // 切到的既有页可能仍在加载/渲染中：有上限 DOM 静默后再回执。
  await host.settleDomQuiet(page);
  if (!guard.alive(ref)) return staleResult();
  const drift = revalidateOwnedPage(host, sessionId, rec.id, page);
  if (drift) return textResult(drift, true);
  await host.refreshPageInfo(ref, page);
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

/** new_page：受管/日常新建受管标签页；app 接管会话明确拒绝；builtin 走后台 agent tab。 */
export async function runNewPage(
  host: PageToolHost,
  sessionId: string,
  args: Record<string, unknown>,
  timeout: number,
  viewport: { width: number; height: number },
  tabEnsureTimeoutMs: number,
  guard: PageExecutionGuard = NO_GUARD,
): Promise<PageToolResult> {
  const ref = host.refFor(sessionId);
  if (!guard.alive(ref)) return staleResult();
  const url =
    typeof args.url === "string" && args.url.trim() ? args.url.trim() : "";
  const html =
    typeof args.html === "string" && args.html.trim() ? args.html : undefined;
  const explicitWaitUntil = parseNavWaitUntil(args.waitUntil);
  const waitUntil: NavWaitUntil = explicitWaitUntil ?? "domcontentloaded";
  const skipSettle = explicitWaitUntil === "commit" || explicitWaitUntil === "domcontentloaded";
  if (url && html)
    return textResult(L("new_page 的 url 与 html 参数不能同时提供", "new_page url and html cannot both be provided"), true);
  if (url && !isAllowedNavUrl(url))
    return textResult(L("new_page 的 url 仅允许 http(s)、about:blank 或 data:text/html", "new_page url only allows http(s), about:blank, or data:text/html"), true);
  if (isBuiltinHost(host.host)) {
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
  if (ref.creating) await ref.creating.catch(() => undefined);
  // 等建页期间会话可能已被回收：副作用（关旧页/建新页/导航）前一律复核。
  if (!guard.alive(ref)) return staleResult();
  const droppedMockIds = ref.page ? droppedPageScopedMockIds(ref) : [];
  const mockNote = pageScopedMockDropSuffix(droppedMockIds);
  const isolatedSpec = parseIsolatedContextArg(args.isolatedContext);
  if (isolatedSpec === undefined && ref.page && !ref.page.isClosed() && ref.ownsPage && !ref.isolatedContextOfPage?.has(ref.page))
    await ref.page.close().catch(() => undefined);
  if (!guard.alive(ref)) return staleResult();
  let isoInfo: { context: BrowserContext; key: string; ephemeral: boolean } | undefined;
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
  const initScript =
    typeof args.initScript === "string" && args.initScript.trim() ? args.initScript : undefined;
  const persistInitScript = args.persistInitScript === true;
  const runNewNav = async (): Promise<PageToolResult | undefined> => {
    if (html && host.getPageCdp) {
      if (!guard.alive(ref)) {
        await guard.discard(np);
        return staleResult();
      }
      await applyStaticHtmlHarness((p) => host.getPageCdp!(ref, p), np, html, timeout);
      if (!skipSettle) await host.settleDomQuiet(np);
      if (!guard.alive(ref)) return staleResult();
    } else if (url) {
      // 导航是副作用：先复核，已回收则绝不导航。
      if (!guard.alive(ref)) {
        await guard.discard(np);
        return staleResult();
      }
      try {
        await np.goto(url, { waitUntil, timeout });
      } catch (navErr) {
        const curUrl = typeof np.url === "function" ? np.url() : "";
        if (
          !(navErr instanceof Error && navErr.name === "AbortError") &&
          curUrl.toLowerCase().startsWith("chrome-error://")
        ) {
          await host.refreshPageInfo(ref, np).catch(() => undefined);
          return degradedNavErrorResult(rec.id, redactUrlForTool(curUrl), url);
        }
        throw navErr;
      }
      if (!skipSettle) await host.settleDomQuiet(np);
      if (!guard.alive(ref)) return staleResult();
      if (np.url().toLowerCase().startsWith("chrome-error://")) {
        await host.refreshPageInfo(ref, np).catch(() => undefined);
        return degradedNavErrorResult(rec.id, redactUrlForTool(np.url()), url);
      }
    }
    return undefined;
  };
  const newNavErr = initScript && host.getPageCdp
    ? await withNavEnhancements(
        (r, p) => host.getPageCdp!(r, p),
        ref,
        np,
        { initScript, persistInitScript, tagSourceUrl: true },
        runNewNav,
      )
    : await runNewNav();
  if (newNavErr) return newNavErr;
  await host.refreshPageInfo(ref, np);
  if (!guard.alive(ref)) return staleResult();
  const safeNewUrl = redactUrlForTool(np.url());
  return textResult(
    truncate(
      L(
        `已新建标签页 pageId=${rec.id}（${safeNewUrl}）`,
        `Created tab pageId=${rec.id} (${safeNewUrl})`,
      ),
      BUDGET.confirmMaxChars,
      mainLang(),
    ) + mockNote,
  );
}

/** syncBuiltinPageViewport：为新建内置页签应用后台虚拟视口并同步写入逐页固定映射。 */
function syncBuiltinPageViewport(
  host: PageToolHost,
  sessionId: string,
  ref: PageRef,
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
  ref: PageRef,
  args: Record<string, unknown>,
  url: string,
  html: string | undefined,
  waitUntil: NavWaitUntil,
  skipSettle: boolean,
  timeout: number,
  tabEnsureTimeoutMs: number,
  guard: PageExecutionGuard,
): Promise<PageToolResult> {
  if (!isBuiltinHost(host.host))
    return textResult(L("宿主非内置浏览器模式", "Host is not in built-in browser mode"), true);
  const droppedMockIds = ref.page ? droppedPageScopedMockIds(ref) : [];
  const mockNote = pageScopedMockDropSuffix(droppedMockIds);
  const root = host.sessionInfo?.(sessionId)?.root ?? "";
  const isolatedSpec = parseIsolatedContextArg(args.isolatedContext);
  const created = await agentNewTabWithCleanup(
    host.host,
    sessionId,
    root,
    tabEnsureTimeoutMs,
    L("内置浏览器 agent tab 创建超时", "Built-in browser agent tab creation timed out"),
    isolatedSpec !== undefined ? { isolatedContext: isolatedSpec } : undefined,
  );
  if (!created)
    return textResult(formatBuiltinNewPageError(host.host.agentTabQuota?.(sessionId)), true);
  const closeCreated = async (): Promise<void> => {
    if (isBuiltinHost(host.host))
      await host.host.agentCloseTab(sessionId, created.tabId).catch(() => false);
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
  host.setBuiltinActionPage(sessionId, ref, page);
  await host.syncSessionMocksToPage?.(ref, page);
  const createdMeta = ref.builtinPageMeta.get(page);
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
    const fgRes = host.host.agentActivateTab?.(sessionId, created.tabId, { focus: false });
    fgActivated = fgRes?.ok === true;
    fgVisible = fgRes?.visible === true;
    fgPopped = fgRes?.popped === true;
  }
  const initScript =
    typeof args.initScript === "string" && args.initScript.trim() ? args.initScript : undefined;
  const persistInitScript = args.persistInitScript === true;
  const runBuiltinInitNav = async (): Promise<PageToolResult | undefined> => {
    if (html && host.getPageCdp) {
      if (!guard.alive(ref)) {
        await closeCreated();
        return staleResult();
      }
      await applyStaticHtmlHarness((p) => host.getPageCdp!(ref, p), page, html, timeout);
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
        await host.gotoResolvingLostLifecycle(page, url, timeout, waitUntil);
      } catch (navErr) {
        const curUrl = typeof page.url === "function" ? page.url() : "";
        if (
          !(navErr instanceof Error && navErr.name === "AbortError") &&
          curUrl.toLowerCase().startsWith("chrome-error://")
        ) {
          await host.refreshPageInfo(ref, page).catch(() => undefined);
          const failPageId = host.ledger.idOf(page) ?? "";
          return degradedNavErrorResult(failPageId || undefined, redactUrlForTool(curUrl), url);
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
        await host.refreshPageInfo(ref, page).catch(() => undefined);
        const failPageId = host.ledger.idOf(page) ?? "";
        return degradedNavErrorResult(failPageId || undefined, redactUrlForTool(page.url()), url);
      }
    }
    return undefined;
  };
  const builtinNavErr = initScript && host.getPageCdp
    ? await withNavEnhancements(
        (r, p) => host.getPageCdp!(r, p),
        ref,
        page,
        { initScript, persistInitScript, tagSourceUrl: true },
        runBuiltinInitNav,
      )
    : await runBuiltinInitNav();
  if (builtinNavErr) return builtinNavErr;
  await host.refreshPageInfo(ref, page);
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
  const keepNote =
    args.keepAlive === true
      ? L(" [keepAlive=true；跨回合保留]", " [keepAlive=true; preserved across turns]")
      : "";
  return textResult(
    truncate(
      L(
        `已新建${args.foreground === true && fgActivated ? "前台" : "后台"} agent 标签页 pageId=${pageId}（${safePageUrl}）`,
        `Created ${args.foreground === true && fgActivated ? "foreground" : "background"} agent tab pageId=${pageId} (${safePageUrl})`,
      ),
      BUDGET.confirmMaxChars,
      mainLang(),
    ) +
      keepNote +
      fgNote +
      mockNote,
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
  if (isBuiltinHost(host.host) && !host.settings.get().browserUse.agentTabs)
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
    const droppedMockIds =
      ref.page && ref.page !== page ? droppedPageScopedMockIds(ref) : [];
    host.setBuiltinActionPage(sessionId, ref, page);
    const activated = isBuiltinHost(host.host)
      ? host.host.agentActivateTab?.(sessionId, rec.builtin.tabId, { focus: false })
      : undefined;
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
  if (isBuiltinHost(host.host) && !host.settings.get().browserUse.agentTabs)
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
  const resolved = await resolvePage(host, sessionId, ref, pageId, "close");
  if (!guard.alive(ref)) return staleResult();
  if ("error" in resolved) return textResult(resolved.error, true);
  const { rec, page } = resolved;
  if (rec.origin === "builtin")
    return closeBuiltinPage(host, sessionId, ref, rec, page, guard);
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
  try {
    await dismissPendingDialog(ref, page);
    if (args.dialogAction === "accept" || args.dialogAction === "dismiss") {
      const dialogAction = args.dialogAction;
      const promptText =
        typeof args.dialogPromptText === "string" ? args.dialogPromptText : undefined;
      let handled = false;
      const onUnload = (d: import("playwright-core").Dialog): void => {
        if (handled) return;
        handled = true;
        if (dialogAction === "accept") void d.accept(promptText).catch(() => undefined);
        else void d.dismiss().catch(() => undefined);
      };
      page.once("dialog", onUnload);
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
  host.ledger.markStale(rec.id, L("页面已关闭", "Page closed"));
  host.ledger.release(page);
  await cleanupIsolatedPage(ref, page);
  if (ref.page === page) {
    const nextPages = sessionBrowserPages(host, sessionId);
    if (ref.isolatedContexts?.size && nextPages.length > 0) {
      const next = nextPages[0]!;
      const nextRec = host.ledger.recordOf(next);
      host.bindRefPage(sessionId, ref, next, nextRec?.ownsPage ?? true);
      await host.settleDomQuiet(next);
    } else {
      host.resetRef(ref, undefined, false, true);
    }
  } else if (ref.page && !ref.page.isClosed()) {
    await host.settleDomQuiet(ref.page);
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
  ref: PageRef,
  rec: PageRecord,
  page: Page,
  guard: PageExecutionGuard,
): Promise<PageToolResult> {
  if (!isBuiltinHost(host.host) || !rec.builtin)
    return textResult(L("宿主非内置浏览器模式", "Host is not in built-in browser mode"), true);
  const target = host.host
    .agentListTabs(sessionId)
    .find(
      (t) =>
        t.epoch === rec.builtin!.epoch && t.tabId === rec.builtin!.tabId,
    );
  if (!target) {
    const reason = L("标签页已关闭或用户已切换", "Tab closed or user switched");
    host.ledger.markStale(rec.id, reason);
    return textResult(pageStaleText(rec.id, reason), true);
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
  await dismissPendingDialog(ref, page);
  const ok = await host.host.agentCloseTab(sessionId, target.tabId);
  if (!ok) {
    return textResult(
      L(`关闭 agent 标签页失败：${target.tabId}`, `Failed to close agent tab: ${target.tabId}`),
      true,
    );
  }
  ref.appPages.delete(page);
  ref.builtinPageMeta.delete(page);
  ref.pageViewports?.delete(page);
  ref.builtinTabViewports?.delete(`${rec.builtin.epoch}:${rec.builtin.tabId}`);
  if (ref.page === page) {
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
  } else if (ref.page && !ref.page.isClosed()) {
    // 关 tab 可能联动剩余页（opener 关系等）：活动页仍在则做有上限静默。
    await host.settleDomQuiet(ref.page);
  }
  host.ledger.markStale(rec.id, L("标签页已关闭", "Tab closed"));
  host.ledger.release(page);
  const quotaSuffix = formatCloseQuotaSuffix(host.host.agentTabQuota?.(sessionId));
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
  if (stale) return pageStaleText(pageId, stale);
  if (page.isClosed()) return pageStaleText(pageId, L("页面已关闭", "Page closed"));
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
  ref: PageRef,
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
  const dormantKey = rec ? undefined : host.ledger.builtinKeyOf(pageId);
  if (!rec && dormantKey) {
    const owner = host.ledger.ownerOfId(pageId);
    if (owner !== undefined && owner !== sessionId)
      return { error: pageUnavailableText(pageId) };
    let target = isBuiltinHost(host.host)
      ? host.host
          .agentListTabs(sessionId, op === "select" ? { includeFrozen: true } : undefined)
          .find(
            (t) =>
              t.epoch === dormantKey.epoch && t.tabId === dormantKey.tabId,
          )
      : undefined;
    if (!target) {
      const reason = L("标签页已关闭或用户已切换", "Tab closed or user switched");
      host.ledger.markStale(pageId, reason);
      return { error: pageStaleText(pageId, reason) };
    }
    if (target.frozen && op === "select" && isBuiltinHost(host.host)) {
      wasThawed = true;
      host.host.agentActivateTab?.(sessionId, target.tabId, { focus: false });
      target =
        host.host
          .agentListTabs(sessionId)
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
    let target = isBuiltinHost(host.host)
      ? host.host
          .agentListTabs(sessionId, op === "select" ? { includeFrozen: true } : undefined)
          .find(
            (t) =>
              t.epoch === rec.builtin!.epoch &&
              t.tabId === rec.builtin!.tabId,
          )
      : undefined;
    if (!target) {
      const reason = L("标签页已关闭或用户已切换", "Tab closed or user switched");
      host.ledger.markStale(pageId, reason);
      return { error: pageStaleText(pageId, reason) };
    }
    if (target.frozen && op === "select" && isBuiltinHost(host.host)) {
      wasThawed = true;
      host.host.agentActivateTab?.(sessionId, target.tabId, { focus: false });
      target =
        host.host
          .agentListTabs(sessionId)
          .find((t) => t.epoch === rec.builtin!.epoch && t.tabId === rec.builtin!.tabId) ?? target;
    }
    if (page.isClosed()) {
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
