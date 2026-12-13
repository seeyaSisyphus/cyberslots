/**
 * browserActivityProjection —— 多会话浏览器活动状态投影与只读页面唤起叶子模块。
 *
 * 设计要点（高内聚 / 低耦合）：
 * - 零 electron / 零全局单例依赖；只读取宿主、PageRef 桶、PageLedger、ActingLedger 与
 *   ApprovalBroker 的只读快照，产出 `BrowserSessionActivity[]`。
 * - 严格过滤空 `PageRef` 桶：仅当存在活页、在途执行或挂起浏览器审批时才进入投影。
 * - `revealBuiltinSessionPage` 只在内置浏览器宿主下以 `(sessionId, pageId, epoch, tabId)`
 *   复核目标身份后只读激活用户可见页签，绝不调用 `setBuiltinActionPage` 篡改 Agent 目标绑定。
 */

import type { Page } from "playwright-core";

import type {
  BrowserActionRecord,
  BrowserRevealResult,
  BrowserSessionActivity,
  BrowserSessionActivityState,
  BrowserSessionTabSummary,
} from "@shared/types";
import type { ActingLedger } from "../actingLedger";
import type { PendingApprovalSnapshot } from "../infra/approvalBroker";
import type {
  BrowserHostLike,
  BuiltinAgentTabTarget,
  BuiltinBrowserHostLike,
} from "./hostTypes";
import { isBuiltinHost } from "./hostTypes";
import { pageIdSeq, type PageLedger, type PageRecord } from "./pageIdentity";
import type { PageRef } from "./pageRef";

const RECENT_ACTIONS_LIMIT = 5;

export interface BrowserProjectionContext {
  readonly host: BrowserHostLike;
  readonly pages: ReadonlyMap<string, PageRef>;
  readonly ledger: PageLedger;
  readonly acting: ActingLedger;
  readonly pendingApprovals: ReadonlyArray<PendingApprovalSnapshot>;
  readonly actions: ReadonlyArray<BrowserActionRecord>;
  readonly sessionInfo?: (
    sessionId: string,
  ) => { hostSessionId?: string; hostLabel?: string } | undefined;
}

interface InFlightEntry {
  token: number;
  tool: string;
  summary: string;
  startedAt: number;
}

function safePageUrl(page: Page): string | undefined {
  try {
    const url = page.url();
    return url ? url : undefined;
  } catch {
    return undefined;
  }
}

function safePageClosed(page: Page): boolean {
  try {
    return page.isClosed();
  } catch {
    return true;
  }
}

function nonEmptyTitle(title: string | undefined): string | undefined {
  const trimmed = title?.trim();
  return trimmed ? trimmed : undefined;
}

/** 轻量跟踪每会话的首次入桶序、在途工具摘要与页面标题缓存（供同步 getState 消费）。 */
export class BrowserActivityTracker {
  private nextOrder = 1;
  private inFlightSeq = 0;
  private readonly orders = new Map<string, number>();
  private readonly inFlight = new Map<string, Map<number, InFlightEntry>>();
  private readonly pageTitles = new WeakMap<object, string>();
  private readonly liveError = new Map<string, boolean>();

  touchOrder(sessionId: string): number {
    const existing = this.orders.get(sessionId);
    if (existing !== undefined) return existing;
    const assigned = this.nextOrder++;
    this.orders.set(sessionId, assigned);
    return assigned;
  }

  beginInFlight(sessionId: string, tool: string, summary: string): number {
    this.touchOrder(sessionId);
    const token = ++this.inFlightSeq;
    let bucket = this.inFlight.get(sessionId);
    if (!bucket) {
      bucket = new Map();
      this.inFlight.set(sessionId, bucket);
    }
    bucket.set(token, { token, tool, summary, startedAt: Date.now() });
    return token;
  }

  endInFlight(sessionId: string, token: number): void {
    const bucket = this.inFlight.get(sessionId);
    if (!bucket) return;
    bucket.delete(token);
    if (bucket.size === 0) this.inFlight.delete(sessionId);
  }

  clearInFlight(sessionId: string): void {
    this.inFlight.delete(sessionId);
  }

  noteTurnEnded(sessionId: string): void {
    if (!sessionId || (!this.orders.has(sessionId) && !this.liveError.has(sessionId))) return;
    this.liveError.set(sessionId, false);
  }

  clearSessionError(sessionId: string): void {
    if (!sessionId || (!this.orders.has(sessionId) && !this.liveError.has(sessionId))) return;
    this.liveError.set(sessionId, false);
  }

  noteRecordedOutcome(sessionId: string | undefined, ok: boolean, turnStale = false): void {
    if (!sessionId) return;
    if (!this.orders.has(sessionId) && !this.liveError.has(sessionId)) return;
    if (turnStale) {
      if (!this.liveError.has(sessionId)) {
        this.liveError.set(sessionId, false);
      }
      return;
    }
    this.liveError.set(sessionId, !ok);
  }

  forgetSession(sessionId: string): void {
    this.inFlight.delete(sessionId);
    this.orders.delete(sessionId);
    this.liveError.delete(sessionId);
  }

  clearAll(): void {
    this.inFlight.clear();
    this.orders.clear();
    this.liveError.clear();
  }

  notePageTitle(page: object, title: string): boolean {
    const prev = this.pageTitles.get(page);
    const clean = nonEmptyTitle(title);
    if (clean) this.pageTitles.set(page, clean);
    else this.pageTitles.delete(page);
    return prev !== clean;
  }

  private latestInFlight(sessionId: string): InFlightEntry | undefined {
    const bucket = this.inFlight.get(sessionId);
    if (!bucket || bucket.size === 0) return undefined;
    let latest: InFlightEntry | undefined;
    for (const entry of bucket.values()) latest = entry;
    return latest;
  }

  /** 构建按会话聚合的浏览器活动快照（跳过空 PageRef 桶；稳定序号防跳动）。 */
  buildSessions(ctx: BrowserProjectionContext): BrowserSessionActivity[] {
    const actionsBySession = new Map<string, BrowserActionRecord[]>();
    for (const rec of ctx.actions) {
      if (!rec.sessionId) continue;
      let list = actionsBySession.get(rec.sessionId);
      if (!list) {
        list = [];
        actionsBySession.set(rec.sessionId, list);
      }
      if (list.length < RECENT_ACTIONS_LIMIT) list.push(rec);
    }

    const pendingBySession = new Map<string, PendingApprovalSnapshot>();
    for (const p of ctx.pendingApprovals) {
      if (!pendingBySession.has(p.sessionId)) pendingBySession.set(p.sessionId, p);
    }

    const liveBySession = new Map<string, PageRecord[]>();
    for (const rec of ctx.ledger.liveRecords()) {
      if (!rec.owner) continue;
      if (safePageClosed(rec.page as Page)) continue;
      let list = liveBySession.get(rec.owner);
      if (!list) {
        list = [];
        liveBySession.set(rec.owner, list);
      }
      list.push(rec);
    }

    const candidates = new Set<string>([
      ...ctx.pages.keys(),
      ...ctx.acting.activeByKey.keys(),
      ...pendingBySession.keys(),
      ...liveBySession.keys(),
    ]);

    const builtinHost = isBuiltinHost(ctx.host) ? ctx.host : undefined;
    if (builtinHost) {
      for (const dormant of ctx.ledger.dormantRecords()) {
        if (dormant.owner) candidates.add(dormant.owner);
      }
    }
    const out: BrowserSessionActivity[] = [];

    for (const sessionId of candidates) {
      if (!sessionId) continue;
      const ref = ctx.pages.get(sessionId);
      const pending = pendingBySession.get(sessionId);
      const actingCount = ctx.acting.activeByKey.get(sessionId) ?? 0;
      const inFlight = actingCount > 0 ? this.latestInFlight(sessionId) : undefined;
      const liveRecords = liveBySession.get(sessionId) ?? [];
      const tabs = this.buildSessionTabs(sessionId, ref, liveRecords, builtinHost, ctx.ledger);

      // 排除空 PageRef 桶：只有持有活页、在途执行或挂起审批的会话才进入投影。
      if (tabs.length === 0 && actingCount === 0 && !pending) continue;

      const recentActions = actionsBySession.get(sessionId) ?? [];
      const lastAction = recentActions[0];
      const hasError = this.liveError.has(sessionId)
        ? Boolean(this.liveError.get(sessionId))
        : Boolean(lastAction && !lastAction.ok);
      const state: BrowserSessionActivityState = pending
        ? "awaiting"
        : actingCount > 0
          ? "acting"
          : hasError
            ? "error"
            : "idle";

      const activeTab = tabs.find((tab) => tab.active) ?? tabs[0];
      const order = this.touchOrder(sessionId);
      const info = ctx.sessionInfo?.(sessionId);
      const hostSessionId =
        info?.hostSessionId && info.hostSessionId !== sessionId
          ? info.hostSessionId
          : undefined;
      const hostLabel = hostSessionId && info?.hostLabel ? info.hostLabel : undefined;

      out.push({
        sessionId,
        ...(hostSessionId ? { hostSessionId } : {}),
        ...(hostLabel ? { hostLabel } : {}),
        order,
        state,
        ...(activeTab?.pageId ? { pageId: activeTab.pageId } : {}),
        ...(activeTab?.title ? { pageTitle: activeTab.title } : {}),
        ...(activeTab?.url ? { pageUrl: activeTab.url } : {}),
        tabCount: tabs.length,
        tabs,
        ...(inFlight
          ? {
              inFlight: {
                tool: inFlight.tool,
                summary: inFlight.summary,
                startedAt: inFlight.startedAt,
              },
            }
          : {}),
        ...(pending
          ? {
              pendingApproval: {
                requestId: pending.requestId,
                summary: pending.summary,
                requestedAt: pending.requestedAt,
              },
            }
          : {}),
        ...(lastAction ? { lastAction } : {}),
        recentActions,
        canReveal: Boolean(activeTab?.canReveal),
      });
    }

    out.sort((a, b) => a.order - b.order);
    return out;
  }

  private buildSessionTabs(
    sessionId: string,
    ref: PageRef | undefined,
    liveRecords: ReadonlyArray<PageRecord>,
    builtinHost: BuiltinBrowserHostLike | undefined,
    ledger: PageLedger,
  ): BrowserSessionTabSummary[] {
    const builtinTargets = builtinHost
      ? builtinHost.agentListTabs(sessionId, { includeFrozen: true })
      : [];
    const targetByKey = new Map<string, BuiltinAgentTabTarget>();
    for (const target of builtinTargets) {
      targetByKey.set(`${target.epoch}:${target.tabId}`, target);
    }

    const tabs: BrowserSessionTabSummary[] = [];
    const seenPages = new Set<object>();
    const seenBuiltinKeys = new Set<string>();
    const activePage = ref?.page && !safePageClosed(ref.page) ? ref.page : undefined;

    for (const rec of liveRecords) {
      const page = rec.page as Page;
      const isActive = page === activePage;
      const targetMeta = rec.builtin
        ? targetByKey.get(`${rec.builtin.epoch}:${rec.builtin.tabId}`)
        : ref?.builtinPageMeta.get(page);

      // builtin 下过滤掉用户自己打开且 Agent 未占用的旁观页签，只保留 Agent 页或当前动作绑定页。
      if (
        builtinHost &&
        rec.origin === "builtin" &&
        !isActive &&
        !rec.ownsPage &&
        targetMeta?.owner !== "agent"
      ) {
        continue;
      }

      seenPages.add(page);
      if (rec.builtin) seenBuiltinKeys.add(`${rec.builtin.epoch}:${rec.builtin.tabId}`);
      const url =
        safePageUrl(page) ??
        targetMeta?.url ??
        (isActive ? ref?.pageUrl : undefined);
      const title =
        nonEmptyTitle(targetMeta?.title) ??
        (isActive ? nonEmptyTitle(ref?.pageTitle) : undefined) ??
        this.pageTitles.get(page);
      const tabOwner =
        targetMeta?.owner ??
        (rec.origin === "builtin" ? (rec.ownsPage ? "agent" : "user") : undefined);
      const canRevealMatch =
        Boolean(builtinHost) &&
        rec.origin === "builtin" &&
        (Boolean(targetMeta) || (rec.owner === sessionId && isActive && builtinTargets.length > 0));

      tabs.push({
        pageId: rec.id,
        ...(title ? { title } : {}),
        ...(url ? { url } : {}),
        active: isActive,
        ...(tabOwner ? { tabOwner } : {}),
        canReveal: canRevealMatch,
      });
    }

    if (activePage && !seenPages.has(activePage)) {
      const recId = ledger.idOf(activePage);
      if (recId) {
        const fallbackMeta = ref?.builtinPageMeta.get(activePage);
        const targetMeta = fallbackMeta
          ? targetByKey.get(`${fallbackMeta.epoch}:${fallbackMeta.tabId}`)
          : builtinTargets.find((t) => t.active);
        if (fallbackMeta) seenBuiltinKeys.add(`${fallbackMeta.epoch}:${fallbackMeta.tabId}`);
        const url =
          safePageUrl(activePage) ??
          targetMeta?.url ??
          ref?.pageUrl;
        const title =
          nonEmptyTitle(targetMeta?.title) ??
          nonEmptyTitle(ref?.pageTitle) ??
          this.pageTitles.get(activePage);
        const tabOwner = fallbackMeta?.owner ?? targetMeta?.owner;

        tabs.push({
          pageId: recId,
          ...(title ? { title } : {}),
          ...(url ? { url } : {}),
          active: true,
          ...(tabOwner ? { tabOwner } : {}),
          canReveal: Boolean(builtinHost && targetMeta),
        });
      }
    }

    // builtin 跨进程导航或冻结期间，活页可能短暂 release 成 dormant；保留未重复且宿主仍暴露的页签。
    if (builtinHost) {
      for (const dormant of ledger.dormantRecords()) {
        if (dormant.owner !== sessionId) continue;
        const bKey = `${dormant.key.epoch}:${dormant.key.tabId}`;
        if (seenBuiltinKeys.has(bKey)) continue;
        const targetMeta = targetByKey.get(bKey);
        if (!targetMeta) continue;
        if (targetMeta.owner !== "agent") continue;
        seenBuiltinKeys.add(bKey);
        const title = nonEmptyTitle(targetMeta.title);
        tabs.push({
          pageId: dormant.id,
          ...(title ? { title } : {}),
          ...(targetMeta.url ? { url: targetMeta.url } : {}),
          active: false,
          tabOwner: targetMeta.owner,
          canReveal: true,
        });
      }
    }

    tabs.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      return pageIdSeq(a.pageId) - pageIdSeq(b.pageId);
    });

    return tabs;
  }
}

/** 计算结构化完整签名，避免非工具宿主刷新丢失页签标题/URL或状态细节。 */
export function sessionActivitiesSignature(list: ReadonlyArray<BrowserSessionActivity>): string {
  return JSON.stringify(
    list.map((s) => [
      s.sessionId,
      s.hostSessionId ?? "",
      s.hostLabel ?? "",
      s.state,
      s.pageId ?? "",
      s.pageTitle ?? "",
      s.pageUrl ?? "",
      s.tabCount,
      s.canReveal,
      s.inFlight?.tool ?? "",
      s.inFlight?.summary ?? "",
      s.pendingApproval?.requestId ?? "",
      s.pendingApproval?.summary ?? "",
      s.lastAction?.id ?? "",
      s.lastAction?.ok ?? true,
      s.lastAction?.error ?? "",
      s.tabs.map((t) => [
        t.pageId,
        t.title ?? "",
        t.url ?? "",
        t.active,
        t.tabOwner ?? "",
        t.canReveal,
      ]),
    ]),
  );
}

/**
 * 只读查看内置浏览器会话目标页（严禁复用 runShowPage / setBuiltinActionPage）：
 * - 验证 `builtin` 宿主 + `sessionId` 归属 + `(epoch, tabId)` 未失效或换代；
 * - 调用只读切页 `agentActivateTab`，popup 态只置前独立窗、dock 态交渲染层切会话并开 web 面板。
 */
export function revealBuiltinSessionPage(
  host: BrowserHostLike,
  pages: ReadonlyMap<string, PageRef>,
  ledger: PageLedger,
  sessionId: string,
  expectedPageId?: string,
  hostSessionId?: string,
): BrowserRevealResult {
  if (!sessionId) return { ok: false, reason: "unavailable" };
  if (!isBuiltinHost(host)) return { ok: false, reason: "unsupported" };

  const ref = pages.get(sessionId);
  const targets = host.agentListTabs(sessionId, { includeFrozen: true });
  let targetPageId = expectedPageId?.trim() || undefined;

  if (!targetPageId) {
    const live = ref?.page && !safePageClosed(ref.page) ? ref.page : undefined;
    if (!live) return { ok: false, reason: "stale" };
    targetPageId = ledger.idOf(live);
  }

  if (!targetPageId) return { ok: false, reason: "stale" };
  if (ledger.staleReason(targetPageId)) return { ok: false, reason: "stale" };
  if (ledger.ownerOfId(targetPageId) !== sessionId) return { ok: false, reason: "stale" };
  const rec = ledger.get(targetPageId);
  const liveRec = rec ? ledger.recordOf(rec.page) : undefined;
  if (liveRec && safePageClosed(liveRec.page as Page)) return { ok: false, reason: "stale" };

  let matchedTab: BuiltinAgentTabTarget | undefined;
  const builtinKey = rec?.builtin ?? ledger.builtinKeyOf(targetPageId);
  if (builtinKey) {
    matchedTab = targets.find(
      (t) => t.epoch === builtinKey.epoch && t.tabId === builtinKey.tabId,
    );
    if (!matchedTab) return { ok: false, reason: "stale" };
  } else if (
    rec &&
    rec.origin === "builtin" &&
    rec.owner === sessionId &&
    rec.page === ref?.page &&
    !safePageClosed(rec.page as Page)
  ) {
    matchedTab = targets.find((t) => t.active) ?? targets[0];
  } else {
    return { ok: false, reason: "stale" };
  }

  if (!matchedTab) return { ok: false, reason: "stale" };
  const activated = host.agentActivateTab?.(sessionId, matchedTab.tabId);
  if (!activated?.ok) return { ok: false, reason: "unavailable" };

  return {
    ok: true,
    mode: activated.popped ? "popup" : "dock",
    tabId: matchedTab.tabId,
    pageId: targetPageId,
    ...(hostSessionId && hostSessionId !== sessionId ? { hostSessionId } : {}),
  };
}
