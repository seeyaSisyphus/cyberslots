/**
 * 页面清单投影叶子（Step 2.1）—— 从 `pageTools.ts` 拆分 `list_pages` 四路投影，
 * 严守 `arch-budget-guard` 400 分支红线并保持零运行时环（对 `pageTools` 仅 `import type`）。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";
import { isAboutBlankUrl } from "../util/documentEvidence";
import { maskSensitiveInlineText, redactTextUrls, redactUrlForTool } from "../util/urlRedact";
import {
  builtinUrlHealthFields,
  filterUnclaimedBuiltinTargets,
  isBuiltinTabClaimedByOther,
  matchesBuiltinOwnerFilter,
  parseListOwnerFilter,
} from "./builtinTargetPlan";
import { resolvePageDriver } from "./pageDriver";
import {
  pageIdSeq,
  type PageBuiltinKey,
  type PageRecord,
} from "./pageIdentity";
import type { PageToolHost } from "./pageTools";
import type { SessionBucket } from "./sessionBucket";
import { textResult, type PageToolResult } from "./toolResult";

export function safePageTitle(title: string | undefined): string {
  return title ? maskSensitiveInlineText(redactTextUrls(title, "full")) : "";
}

export function safePageTitleOrUrl(title: string | undefined, url: string): string {
  return safePageTitle(title) || redactUrlForTool(url);
}

export function allBrowserCandidatePages(host: PageToolHost, ref: SessionBucket | undefined): Page[] {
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

/** 构造稳定可读短别名（如 `p1`/`p2`，便于模型在回复与规划中区分，同时真实调用仍传权威 `pageId`）。 */
function pageShortAlias(pageId: string | undefined): string | undefined {
  if (!pageId) return undefined;
  const seq = pageIdSeq(pageId);
  return Number.isFinite(seq) && seq < Number.MAX_SAFE_INTEGER ? `p${seq}` : undefined;
}

/** list_pages 前置分流：不调用 sessionPage/newPage，也不 mount/sync builtin 目标。 */
export async function runListPages(
  host: PageToolHost,
  sessionId: string,
  args?: Record<string, unknown>,
): Promise<PageToolResult> {
  const ref = host.pages.get(sessionId);
  const ownerFilter = parseListOwnerFilter(args);
  if (resolvePageDriver(host.host).isBuiltin) {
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
  ref: SessionBucket | undefined,
  ownerFilter: "agent" | "user" | "all",
): Promise<PageToolResult> {
  const driver = resolvePageDriver(host.host);
  if (!driver.isBuiltin)
    return textResult(L("宿主非内置浏览器模式", "Host is not in built-in browser mode"), true);
  const rawActive = ref?.activePage();
  const bound =
    rawActive &&
    !rawActive.isClosed() &&
    !host.pageActionPending(rawActive, sessionId)
      ? rawActive
      : undefined;
  const { targets: raw } = filterUnclaimedBuiltinTargets(
    driver.listTabs(sessionId, { includeFrozen: true }),
    (t) => isBuiltinTabClaimedByOther(host.ledger, host.pages, sessionId, t),
  );
  const rec = bound ? host.ledger.recordOf(bound) : undefined;
  const tab =
    (rec?.builtin ? raw.find((t) => t.tabId === rec.builtin!.tabId) : undefined) ??
    raw.find((t) => t.active) ??
    raw[0];
  if (!bound && !tab) return textResult("[]");
  const owner =
    tab?.owner ??
    (bound
      ? ref?.builtinPageMeta.get(bound)?.owner ?? (rec?.ownsPage ? "agent" : "user")
      : "user");
  if (!matchesBuiltinOwnerFilter(owner, ownerFilter)) return textResult("[]");
  const rawUrl = bound ? bound.url() : tab!.url;
  const singlePageId =
    rec?.id ??
    (tab?.frozen
      ? host.ledger.ensureDormantBuiltin(sessionId, { epoch: tab.epoch, tabId: tab.tabId }, owner === "agent")
      : undefined);
  const singleSecretCtx =
    tab?.secretContextId ??
    (bound ? ref?.sessionFor(bound)?.secretContextId ?? ref?.builtinPageMeta.get(bound)?.secretContextId : undefined);
  if (singleSecretCtx && host.secretRegistry?.isContextTainted(singleSecretCtx)) {
    const taintedSingleId =
      singlePageId ??
      (tab
        ? host.ledger.ensureDormantBuiltin(
            sessionId,
            { epoch: tab.epoch, tabId: tab.tabId },
            owner === "agent",
          )
        : undefined);
    return textResult(
      JSON.stringify([{ ...(taintedSingleId ? { pageId: taintedSingleId } : {}), tainted: true }], null, 2),
    );
  }
  const alias = pageShortAlias(singlePageId);
  const isVisible = tab?.visible ?? driver.viewReady(sessionId);
  const isActive = Boolean(!tab?.frozen && bound !== undefined);
  const singlePending = Boolean(bound && host.pageActionPending(bound, sessionId));
  const singlePs = bound ? ref?.sessionFor(bound) : undefined;
  const singleDocIdentity =
    singlePs?.syntheticDocumentUrl && isAboutBlankUrl(rawUrl)
      ? {
          documentUrl: singlePs.syntheticDocumentUrl,
          ...(singlePs.syntheticDocumentHash ? { contentHash: singlePs.syntheticDocumentHash } : {}),
        }
      : undefined;
  const list = [
    {
      ...(singlePageId ? { pageId: singlePageId } : {}),
      ...(alias ? { shortAlias: alias } : {}),
      ...(tab ? { tabId: tab.tabId } : {}),
      url: redactUrlForTool(rawUrl),
      ...(singleDocIdentity ?? {}),
      title: safePageTitle(
        bound ? (await bound.title().catch(() => "")) || tab?.title || "" : tab!.title,
      ),
      active: isActive,
      canOperate: Boolean(!tab?.frozen && !singlePending),
      visible: isVisible,
      owner,
      origin: "builtin",
      ready: tab?.frozen ? false : bound !== undefined,
      ...(tab?.frozen ? { frozen: true } : {}),
      ...(ref?.lastReconnectNotice ? { reconnectNotice: ref.lastReconnectNotice } : {}),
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
  ref: SessionBucket | undefined,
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
  const active = ref?.activePage();
  const list = await Promise.all(
    selected.map(async (rec) => {
      const p = rec.page as Page;
      const isoMeta = ref?.isolatedContextOfPage?.get(p);
      const pageSecretCtx = isoMeta?.secretContextId ?? ref?.sessionFor(p)?.secretContextId;
      if (pageSecretCtx && host.secretRegistry?.isContextTainted(pageSecretCtx)) {
        return { pageId: rec.id, tainted: true };
      }
      const alias = pageShortAlias(rec.id);
      const rawUrl = p.url();
      const ps = ref?.sessionFor(p);
      return {
        pageId: rec.id,
        ...(alias ? { shortAlias: alias } : {}),
        url: redactUrlForTool(rawUrl),
        ...(ps?.syntheticDocumentUrl && isAboutBlankUrl(rawUrl)
          ? {
              documentUrl: ps.syntheticDocumentUrl,
              ...(ps.syntheticDocumentHash ? { contentHash: ps.syntheticDocumentHash } : {}),
            }
          : {}),
        title: safePageTitle(await p.title().catch(() => "")),
        active: p === active,
        canOperate: !p.isClosed() && !host.pageActionPending(p, sessionId),
        owned: rec.ownsPage,
        origin: "browser",
        owner: rec.owner === sessionId ? "self" : "unclaimed",
        ...(p === active && ref?.lastReconnectNotice ? { reconnectNotice: ref.lastReconnectNotice } : {}),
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
  ref: SessionBucket,
  ownerFilter: "agent" | "user" | "all",
): Promise<PageToolResult> {
  if (ownerFilter === "agent") return textResult("[]");
  const active = ref.activePage();
  const list: Array<Record<string, unknown>> = [];
  for (const p of ref.appPages) {
    if (p.isClosed() || host.pageActionPending(p, sessionId)) continue;
    const pid = host.ledger.idOf(p) ?? "";
    const alias = pageShortAlias(pid || undefined);
    list.push({
      pageId: pid,
      ...(alias ? { shortAlias: alias } : {}),
      url: redactUrlForTool(p.url()),
      title: safePageTitle(await p.title().catch(() => "")),
      active: p === active,
      canOperate: true,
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
  const driver = resolvePageDriver(host.host);
  if (!driver.isBuiltin)
    return textResult(L("宿主非内置浏览器模式", "Host is not in built-in browser mode"), true);
  const current = host.pages.get(sessionId)?.activePage();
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
    driver.listTabs(sessionId, { includeFrozen: true }),
    (t) => isBuiltinTabClaimedByOther(host.ledger, host.pages, sessionId, t),
  );
  const ordered = [
    ...raw.filter((t) => t.owner === "agent"),
    ...raw.filter((t) => t.owner === "user"),
  ].filter((t) => matchesBuiltinOwnerFilter(t.owner, ownerFilter));
  const ref = host.pages.get(sessionId);
  const list = await Promise.all(
    ordered.map(async (t) => {
      const rec = byTab.get(`${t.epoch}:${t.tabId}`);
      const page = rec?.page as Page | undefined;
      const pagePending = Boolean(page && !page.isClosed() && host.pageActionPending(page, sessionId));
      const live =
        page && !page.isClosed() && !pagePending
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
      const tabSecretCtx =
        t.secretContextId ??
        (live ? ref?.sessionFor(live)?.secretContextId ?? ref?.builtinPageMeta.get(live)?.secretContextId : undefined);
      if (tabSecretCtx && host.secretRegistry?.isContextTainted(tabSecretCtx)) {
        const taintedPageId =
          pageId ??
          host.ledger.ensureDormantBuiltin(
            sessionId,
            { epoch: t.epoch, tabId: t.tabId },
            t.owner === "agent",
          );
        return {
          pageId: taintedPageId,
          tainted: true,
        };
      }
      const alias = pageShortAlias(pageId);
      const isVisible =
        t.visible ?? (t.active && driver.viewReady(sessionId));
      const rawUrl = live ? live.url() : t.url;
      const livePs = live ? ref?.sessionFor(live) : undefined;
      const keepAlive = Boolean(ref?.keepAliveTabs?.has(`${t.epoch}:${t.tabId}`));
      return {
        ...(pageId ? { pageId } : {}),
        ...(alias ? { shortAlias: alias } : {}),
        tabId: t.tabId,
        url: redactUrlForTool(rawUrl),
        ...(livePs?.syntheticDocumentUrl && isAboutBlankUrl(rawUrl)
          ? {
              documentUrl: livePs.syntheticDocumentUrl,
              ...(livePs.syntheticDocumentHash ? { contentHash: livePs.syntheticDocumentHash } : {}),
            }
          : {}),
        ...builtinUrlHealthFields(rawUrl, t.lastValidUrl, redactUrlForTool),
        title: safePageTitle(
          live ? (await live.title().catch(() => "")) || t.title : t.title,
        ),
        active: Boolean(!t.frozen && live !== undefined && (live === current || (pageId !== undefined && pageId === ref?.selectedPageId))),
        canOperate: Boolean(!pagePending && (t.frozen || live !== undefined || !page)),
        visible: isVisible,
        owner: t.owner,
        origin: "builtin",
        ready: t.frozen ? false : live !== undefined,
        ...(t.frozen ? { frozen: true } : {}),
        ...(live === current && ref?.lastReconnectNotice ? { reconnectNotice: ref.lastReconnectNotice } : {}),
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
 * 关闭尚未绑定到 Playwright `Page` 的内置休眠/后台 agent 页签（如 `window.open` 派生的隔离页签或已冻结页签）：
 * 无需先经 `syncBuiltinPage` 重连 CDP 即可直接由宿主 `driver.closeTab` 关闭并释放污点分区，
 * 避免不可达 URL 或未绑定后台隔离页签把上下文永久锁死在 tainted 态。
 */
export async function tryCloseDormantBuiltinAgentTab(
  host: PageToolHost,
  sessionId: string,
  ref: SessionBucket,
  pageId: string,
): Promise<PageToolResult | undefined> {
  const driver = resolvePageDriver(host.host);
  if (!driver.isBuiltin) return undefined;
  const dormantKey = host.ledger.builtinKeyOf(pageId);
  if (!dormantKey) return undefined;
  const owner = host.ledger.ownerOfId(pageId);
  if (owner !== undefined && owner !== sessionId) return undefined;
  const target = driver
    .listTabs(sessionId, { includeFrozen: true })
    .find((t) => t.epoch === dormantKey.epoch && t.tabId === dormantKey.tabId);
  if (!target) return undefined;
  if (target.owner !== "agent") {
    return textResult(
      L(
        "close_page 仅允许关闭 agent 标签页；用户手动打开的标签页不能由 agent 关闭",
        "close_page can only close agent tabs; user-opened tabs cannot be closed by the agent",
      ),
      true,
    );
  }
  const ok = await driver.closeTab(sessionId, target.tabId);
  if (!ok) {
    return textResult(
      L(`关闭 agent 标签页失败：${target.tabId}`, `Failed to close agent tab: ${target.tabId}`),
      true,
    );
  }
  ref.builtinTabViewports?.delete(`${dormantKey.epoch}:${dormantKey.tabId}`);
  host.ledger.markStale(pageId, L("标签页已关闭", "Tab closed"));
  const isTainted = Boolean(target.secretContextId && host.secretRegistry?.isContextTainted(target.secretContextId));
  if (isTainted) {
    return textResult(JSON.stringify({ ok: true, pageId }));
  }
  return textResult(
    L(`已关闭 agent 标签页 pageId=${pageId}`, `Closed agent tab pageId=${pageId}`),
  );
}
