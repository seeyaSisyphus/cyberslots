/**
 * 页面级 CDP 缓存与页面信息刷新（契约 448 叶子）：所有异步结果在写回前
 * 复核「会话桶 + 代次 + Page + pageId」，旧代 session 立即 detach。
 */

import type { CDPSession, Page } from "playwright-core";

import { L } from "../i18n";
import { withTimeout } from "../util/async";
import type { PageLedger } from "./pageIdentity";
import type { EmulationState } from "./emulateTool";
import type { PageRef } from "./pageRef";
import type { SessionGate } from "./sessionGate";
import { invalidateSnapshotJournal } from "./snapshotJournal";

/** BrowserService 的页面运行时宿主面（只读状态 + 面板推送）。 */
export interface PageRuntimeHost {
  readonly pages: Map<string, PageRef>;
  readonly ledger: PageLedger;
  readonly sessionGate: SessionGate;
  readonly focusSessionId: string | undefined;
  notePageTitle?(page: Page, title: string): boolean | void;
  pushState(): void;
}

interface PageSession {
  id: string;
  epoch: number;
}

function sessionOf(host: PageRuntimeHost, ref: PageRef): PageSession | undefined {
  for (const [id, candidate] of host.pages) {
    if (candidate === ref) return { id, epoch: host.sessionGate.epochOf(id) };
  }
  return undefined;
}

function current(
  host: PageRuntimeHost,
  ref: PageRef,
  page: Page,
  session: PageSession | undefined,
  expectedId: string | undefined,
): boolean {
  return !!session &&
    host.pages.get(session.id) === ref &&
    host.sessionGate.epochOf(session.id) === session.epoch &&
    ref.page === page &&
    !page.isClosed() &&
    host.ledger.idOf(page) === expectedId;
}

function trackedNonActive(
  host: PageRuntimeHost,
  ref: PageRef,
  page: Page,
  session: PageSession | undefined,
  expectedId: string | undefined,
): boolean {
  if (
    !session ||
    host.pages.get(session.id) !== ref ||
    host.sessionGate.epochOf(session.id) !== session.epoch ||
    page.isClosed() ||
    !expectedId ||
    host.ledger.idOf(page) !== expectedId
  ) {
    return false;
  }
  const rec = host.ledger.recordOf(page);
  return Boolean(rec && rec.owner === session.id);
}

function staleError(): Error {
  return new Error(L("页面已切换、关闭或会话已回收，CDP 结果已丢弃", "Page switched, closed, or session recycled; CDP result discarded"));
}

/** 清理会话桶中与快照/UID/DOM 绑定的缓存（切页、重置、清桶共用单一真源）。 */
export function clearSnapshotCaches(ref: PageRef): void {
  invalidateSnapshotJournal(ref);
  ref.uidRegistry.clear();
  ref.snapPage = undefined;
  ref.lastSnapshotText = undefined;
  ref.lastSnapshotFullText = undefined;
  ref.lastSnapshotFullTruncated = undefined;
  ref.lastSnapshotBoxes = undefined;
  ref.domInfo = undefined;
  ref.domInfoLoaders = undefined;
  ref.sensitiveUids.clear();
}

/** 仅丢弃 `lastSnapshotFullText`（内存压力回收专用），不递增 `snapshotCaptureSeq`、不破坏 uid/meta。 */
export function dropSnapshotFullTextOnly(ref: PageRef): boolean {
  if (ref.lastSnapshotFullText === undefined) return false;
  if (ref.lastSnapshotText && ref.lastSnapshotFullText.length > ref.lastSnapshotText.length) {
    ref.lastSnapshotFullTruncated = true;
  }
  ref.lastSnapshotFullText = undefined;
  return true;
}

/** 仅清框选坐标（视口变化后旧 boxes 失效，不影响快照正文与 UID 注册表）。 */
export function clearSnapshotBoxes(ref: PageRef): void {
  ref.lastSnapshotBoxes = undefined;
}

/** 清理页面级快照 / UID / DOM / 截图缓存（主文档导航、reload 或换页时共用）。 */
export function invalidatePageCaches(ref: PageRef): void {
  ref.screenshot = undefined;
  ref.screenshotUrl = undefined;
  ref.screenshotAt = 0;
  ref.shotScale = undefined;
  ref.shotClipMap = undefined;
  clearSnapshotCaches(ref);
}

export type PinnedPageViewport = NonNullable<EmulationState["viewport"]>;

function builtinTabViewportKey(ref: PageRef, page: Page): string | undefined {
  const meta = ref.builtinPageMeta.get(page);
  return meta ? `${meta.epoch}:${meta.tabId}` : undefined;
}

/** 读取指定 Page 独立记录的自定义视口（支持 builtin 跨进程导航重建 Page 后按 `(epoch, tabId)` 续接）。 */
export function getPinnedPageViewport(ref: PageRef, page: Page): PinnedPageViewport | undefined {
  const direct = ref.pageViewports?.get(page);
  if (direct) return direct;
  const tabKey = builtinTabViewportKey(ref, page);
  const byTab = tabKey ? ref.builtinTabViewports?.get(tabKey) : undefined;
  if (byTab) {
    (ref.pageViewports ??= new WeakMap()).set(page, byTab);
    return byTab;
  }
  return ref.page === page ? ref.emulation?.viewport : undefined;
}

/** 写入或清除指定 Page 的自定义视口，并在该页为当前页（或尚未指定他页）时同步 ref.emulation.viewport。 */
export function setPinnedPageViewport(
  ref: PageRef,
  page: Page,
  vp: PinnedPageViewport | undefined,
): void {
  const tabKey = builtinTabViewportKey(ref, page);
  if (vp) {
    (ref.pageViewports ??= new WeakMap()).set(page, vp);
    if (tabKey) (ref.builtinTabViewports ??= new Map()).set(tabKey, vp);
    if (!ref.page || ref.page === page) {
      (ref.emulation ??= {}).viewport = vp;
    }
    return;
  }
  ref.pageViewports?.delete(page);
  if (tabKey) ref.builtinTabViewports?.delete(tabKey);
  if ((!ref.page || ref.page === page) && ref.emulation?.viewport) {
    delete ref.emulation.viewport;
  }
}

/** 切页后按目标 Page 自身的 pageViewports 同步 ref.emulation.viewport（绝不把旧页视口带到新页）。 */
export function syncEmulationViewportForPage(ref: PageRef, page: Page): void {
  const direct = ref.pageViewports?.get(page);
  const tabKey = builtinTabViewportKey(ref, page);
  const vp = direct ?? (tabKey ? ref.builtinTabViewports?.get(tabKey) : undefined);
  if (vp) {
    if (!direct) (ref.pageViewports ??= new WeakMap()).set(page, vp);
    (ref.emulation ??= {}).viewport = vp;
  } else if (ref.emulation?.viewport) {
    delete ref.emulation.viewport;
  }
}

/** 页面级 CDP 清理串行登记（按桶隔离，记捕获的旧页以防跨页清理误伤新页 CDP 或阻断新页建连）。 */
const cdpDropping = new WeakMap<
  PageRef,
  { page: Page | undefined; promise: Promise<void> }
>();

/** detach 并失效缓存会话（幂等；捕获同步时刻旧 CDP 引用，确保跨 await 后绝不误 detach 新页 CDP）。 */
export function dropPageCdp(
  ref: PageRef,
  startDispose?: () => Array<Promise<unknown>>,
): Promise<void> {
  const oldCdp = ref.cdp;
  const oldPage = ref.cdpForPage;
  ref.cdp = undefined;
  ref.cdpForPage = undefined;
  const disposePromises = startDispose ? startDispose() : [];
  const prevEntry = cdpDropping.get(ref);
  const next =
    !prevEntry && disposePromises.length === 0
      ? oldCdp
        ? withTimeout(oldCdp.detach(), 3_000, "CDP detach timed out").catch(
            () => undefined,
          )
        : Promise.resolve()
      : (prevEntry?.promise ?? Promise.resolve())
          .catch(() => undefined)
          .then(async () => {
            if (disposePromises.length > 0) await Promise.all(disposePromises);
            if (oldCdp) {
              await withTimeout(oldCdp.detach(), 3_000, "CDP detach timed out").catch(
                () => undefined,
              );
            }
          });
  const tracked = next.finally(() => {
    if (cdpDropping.get(ref)?.promise === tracked) cdpDropping.delete(ref);
  });
  cdpDropping.set(ref, { page: oldPage, promise: tracked });
  return tracked;
}

/** 同 Page 创建单飞：调用方可并发截图/快照，但只允许一个 newCDPSession 在途。 */
const cdpCreating = new WeakMap<
  PageRef,
  { page: Page; promise: Promise<CDPSession> }
>();

/** 页面级 CDP 会话缓存：复用当前 Page；任何迟到创建都不能覆盖新页缓存。 */
export async function getPageCdp(
  host: PageRuntimeHost,
  ref: PageRef,
  page: Page,
): Promise<CDPSession> {
  const session = sessionOf(host, ref);
  const expectedId = host.ledger.idOf(page);
  if (ref.cdp && ref.cdpForPage === page) {
    if (current(host, ref, page, session, expectedId)) return ref.cdp;
    await dropPageCdp(ref);
    throw staleError();
  }
  if (!current(host, ref, page, session, expectedId)) throw staleError();
  const pending = cdpCreating.get(ref);
  if (pending) {
    if (pending.page !== page) throw staleError();
    const shared = await pending.promise;
    if (ref.cdp !== shared || !current(host, ref, page, session, expectedId))
      throw staleError();
    return shared;
  }
  const creating = (async (): Promise<CDPSession> => {
    const dropping = cdpDropping.get(ref);
    if (dropping && (!dropping.page || dropping.page === page)) {
      await dropping.promise;
      if (!current(host, ref, page, session, expectedId)) throw staleError();
    }
    if (ref.cdp && ref.cdpForPage !== page) {
      await dropPageCdp(ref);
      if (!current(host, ref, page, session, expectedId)) throw staleError();
    }
    const cdp = await page.context().newCDPSession(page);
    if (!current(host, ref, page, session, expectedId)) {
      await cdp.detach().catch(() => undefined);
      throw staleError();
    }
    ref.cdp = cdp;
    ref.cdpForPage = page;
    return cdp;
  })();
  cdpCreating.set(ref, { page, promise: creating });
  try {
    const cdp = await creating;
    if (ref.cdp !== cdp || !current(host, ref, page, session, expectedId))
      throw staleError();
    return cdp;
  } finally {
    if (cdpCreating.get(ref)?.promise === creating) cdpCreating.delete(ref);
  }
}

/** 完整刷新：title await 后仍属同一代才写回；非活动纳管页只缓存标题不改 ref.pageUrl。
 *  返回值表示是否已因非活动纳管页标题变化触发过 pushState。 */
export async function refreshPageInfo(
  host: PageRuntimeHost,
  ref: PageRef,
  page: Page,
): Promise<boolean> {
  const session = sessionOf(host, ref);
  const expectedId = host.ledger.idOf(page);
  const title = await page.title().catch(() => "");
  if (current(host, ref, page, session, expectedId)) {
    ref.pageUrl = page.url();
    ref.pageTitle = title;
    host.notePageTitle?.(page, title);
    return false;
  }
  if (trackedNonActive(host, ref, page, session, expectedId)) {
    if (host.notePageTitle?.(page, title) === true) {
      host.pushState();
      return true;
    }
  }
  return false;
}

/** 快速路径只同步 URL，标题异步补；旧标题不得覆盖换页后的桶。 */
export function refreshPageInfoAsync(
  host: PageRuntimeHost,
  ref: PageRef,
  page: Page,
  sessionId: string,
): void {
  if (host.pages.get(sessionId) !== ref) return;
  const session = { id: sessionId, epoch: host.sessionGate.epochOf(sessionId) };
  const expectedId = host.ledger.idOf(page);
  if (!current(host, ref, page, session, expectedId)) return;
  const prevUrl = ref.pageUrl;
  const nextUrl = page.url();
  ref.pageUrl = nextUrl;
  void page
    .title()
    .then((title) => {
      if (!current(host, ref, page, session, expectedId)) return;
      const changed = prevUrl !== nextUrl || ref.pageTitle !== title;
      ref.pageTitle = title;
      host.notePageTitle?.(page, title);
      if (host.focusSessionId === sessionId || changed) host.pushState();
    })
    .catch(() => undefined);
}
