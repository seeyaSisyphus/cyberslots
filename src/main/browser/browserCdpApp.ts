/**
 * browserCdpApp —— 从 BrowserService 拆出的桌面应用 CDP 接管协调器
 * （attachCdpApp / doAttachCdpApp / adoptAppPage / repointAppPage / onCdpAppGone）。
 */

import { chromium, type Browser, type Page } from "playwright-core";

import type { ActingLedger } from "../actingLedger";
import type { SettingsStore } from "../config/settings";
import { L } from "../i18n";
import type { ApprovalBroker } from "../infra/approvalBroker";
import { log } from "../log/logger";
import { sleep } from "../util/async";
import type { ActionScopeRegistry } from "./actionScopeRegistry";
import { recordCoverageLost } from "./coverageMigration";
import { rebindMockStateOnPageChange } from "./mockTools";
import type { PageLedger } from "./pageIdentity";
import type { AttachCdpRequest, AttachCdpResult, CdpAppRef, PageRef } from "./pageRef";
import { clearSnapshotCaches, syncEmulationViewportForPage } from "./pageRuntime";
import { originKeyOfUrl } from "./snapshotWire";
import type { SessionGate } from "./sessionGate";

const APP_ATTACH_POLL_MS = 250;

export interface BrowserCdpAppHost {
  readonly settings: SettingsStore;
  readonly sessionGate: SessionGate;
  readonly cdpApps: Map<number, CdpAppRef>;
  readonly attachingCdp: Map<
    number,
    { life: number; sessionId: string; task: Promise<AttachCdpResult> }
  >;
  readonly pages: Map<string, PageRef>;
  readonly ledger: PageLedger;
  readonly broker: ApprovalBroker;
  readonly actionScopes: ActionScopeRegistry;
  readonly acting: ActingLedger;
  getLifecycle: () => number;
  nextConnSeq: () => number;
  getAppAttachWaitMs: () => number;
  getFocusSessionId: () => string | undefined;
  setFocusSessionId: (sessionId: string) => void;
  refFor: (sessionId: string) => PageRef;
  resetRef: (ref: PageRef, reason?: string) => void;
  dropPageCdp: (ref: PageRef) => Promise<void>;
  refreshPageInfo: (ref: PageRef, page: Page) => Promise<void>;
  pushState: () => void;
  onPageGone: (sessionId: string, ref: PageRef, page: Page) => void;
  onAdoptPage?: (page: Page) => void;
  closeQuietly: (browser: Browser | undefined, what: string) => Promise<void>;
}

/** 将桌面应用调试端口接管进指定会话桶，共享同端口+同生命周期单飞连接。 */
export async function attachCdpAppImpl(
  h: BrowserCdpAppHost,
  req: AttachCdpRequest,
): Promise<AttachCdpResult> {
  if (!req.sessionId) return { ok: false, error: L("缺少 sessionId", "Missing sessionId") };
  if (!h.settings.get().browserUse.enabled) {
    return {
      ok: false,
      error: L(
        "browser use 未开启（settings.browserUse=false）：CDP 接管依赖 browser 工具集，请在设置中打开后重试",
        "browser use is disabled (settings.browserUse=false): CDP attach requires browser tools; enable it in Settings and retry",
      ),
    };
  }
  const life = h.getLifecycle();
  const sessionEpoch = h.sessionGate.epochOf(req.sessionId);
  const existing = h.cdpApps.get(req.port);
  if (existing && existing.browser.isConnected()) {
    if (existing.sessionId !== req.sessionId)
      return { ok: false, error: L("该 CDP 端口已由其他会话接管", "This CDP port is already attached to another session") };
    return { ok: true };
  }
  if (existing) {
    existing.offPage();
    h.cdpApps.delete(req.port);
  }
  const inflight = h.attachingCdp.get(req.port);
  if (inflight && inflight.life === life) {
    if (inflight.sessionId !== req.sessionId)
      return { ok: false, error: L("该 CDP 端口正在由其他会话接管", "Another session is currently attaching to this CDP port") };
    return inflight.task;
  }
  const task: Promise<AttachCdpResult> = doAttachCdpAppImpl(
    h,
    req,
    life,
    sessionEpoch,
  ).finally(() => {
    const cur = h.attachingCdp.get(req.port);
    if (cur?.task === task) h.attachingCdp.delete(req.port);
  });
  h.attachingCdp.set(req.port, { life, sessionId: req.sessionId, task });
  return task;
}

async function doAttachCdpAppImpl(
  h: BrowserCdpAppHost,
  req: AttachCdpRequest,
  life: number,
  sessionEpoch: number,
): Promise<AttachCdpResult> {
  const current = (): boolean =>
    life === h.getLifecycle() &&
    h.sessionGate.epochOf(req.sessionId) === sessionEpoch;
  const cancelled = async (
    appBrowser: Browser | undefined,
    stage: string,
  ): Promise<AttachCdpResult> => {
    await h.closeQuietly(appBrowser, "stale-attach");
    log.info("browser", "cdp app attach cancelled by lifecycle", {
      port: req.port,
      label: req.label,
      sessionId: req.sessionId,
      stage,
    });
    return {
      ok: false,
      error: L(
        "CDP 接管已取消（会话已回收或服务已停止）",
        "CDP attach was canceled (session recycled or service stopped)",
      ),
    };
  };
  let appBrowser: Browser;
  try {
    appBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${req.port}`);
  } catch (err) {
    log.debug("browser", "cdp app attach failed: connect over CDP", {
      port: req.port,
      label: req.label,
      sessionId: req.sessionId,
    });
    return {
      ok: false,
      error: L(
        `CDP 连接失败（127.0.0.1:${req.port}）：${err instanceof Error ? err.message : String(err)}`,
        `CDP connection failed (127.0.0.1:${req.port}): ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  }
  let disconnected = false;
  appBrowser.on("disconnected", () => {
    disconnected = true;
    onCdpAppGoneImpl(h, req.port, appBrowser);
  });
  const connected = (): boolean =>
    current() && !disconnected && appBrowser.isConnected();
  if (!connected()) return cancelled(appBrowser, "connect");
  const deadline = Date.now() + h.getAppAttachWaitMs();
  let ctx = appBrowser.contexts()[0];
  let bucketPages = ctx?.pages().filter((p) => !p.isClosed()) ?? [];
  while (!bucketPages.length && Date.now() < deadline) {
    await sleep(APP_ATTACH_POLL_MS);
    if (!connected()) return cancelled(appBrowser, "wait-pages");
    ctx = appBrowser.contexts()[0];
    bucketPages = ctx?.pages().filter((p) => !p.isClosed()) ?? [];
  }
  if (!ctx || !bucketPages.length) {
    await appBrowser.close().catch(() => undefined);
    log.debug("browser", "cdp app attach failed: no page within wait budget", {
      port: req.port,
      label: req.label,
      sessionId: req.sessionId,
    });
    return { ok: false, error: L("未找到可接管页面", "No attachable page found") };
  }

  const pendingRef = h.pages.get(req.sessionId);
  if (pendingRef?.creating)
    await pendingRef.creating.catch(() => undefined);
  if (!connected()) return cancelled(appBrowser, "wait-creating");
  const main = bucketPages[0]!;
  const title = (await main.title().catch(() => "")) || req.label;
  if (!connected()) return cancelled(appBrowser, "title");

  const replaced: CdpAppRef[] = [];
  for (const [port, appRef] of [...h.cdpApps]) {
    if (appRef.sessionId !== req.sessionId) continue;
    h.cdpApps.delete(port);
    appRef.offPage();
    replaced.push(appRef);
  }
  for (const old of replaced) await old.browser.close().catch(() => undefined);
  if (!connected()) return cancelled(appBrowser, "replace-old");
  bucketPages = ctx.pages().filter((p) => !p.isClosed());
  if (!connected()) return cancelled(appBrowser, "commit");
  if (!bucketPages.length) {
    await appBrowser.close().catch(() => undefined);
    return { ok: false, error: L("未找到可接管页面", "No attachable page found") };
  }
  const committedMain = bucketPages[0]!;

  const connId = h.nextConnSeq();
  const ref = h.refFor(req.sessionId);
  h.resetRef(ref);
  ref.page = committedMain;
  ref.origin = "app";
  ref.appLabel = req.label;
  ref.appConnId = connId;
  ref.pageUrl = committedMain.url();
  ref.pageTitle = committedMain === main ? title : committedMain.url();
  for (const p of bucketPages)
    adoptAppPageImpl(h, req.sessionId, ref, p, connId);
  const onCtxPage = (p: Page) => {
    if (adoptAppPageImpl(h, req.sessionId, ref, p, connId)) {
      log.info("browser", "cdp app new page adopted", {
        port: req.port,
        label: req.label,
        sessionId: req.sessionId,
      });
    }
  };
  ctx.on("page", onCtxPage);
  h.cdpApps.set(req.port, {
    browser: appBrowser,
    sessionId: req.sessionId,
    port: req.port,
    label: req.label,
    pid: req.pid,
    connId,
    offPage: () => ctx.off("page", onCtxPage),
  });
  h.setFocusSessionId(req.sessionId);
  log.info("browser", "cdp app attached", {
    port: req.port,
    label: req.label,
    pid: req.pid,
    sessionId: req.sessionId,
    pages: bucketPages.length,
  });
  h.pushState();
  return { ok: true };
}

/** 认领应用页面入会话多页桶并绑定 close/crash 清理。 */
export function adoptAppPageImpl(
  h: Pick<BrowserCdpAppHost, "pages" | "ledger" | "onPageGone" | "onAdoptPage">,
  sessionId: string,
  ref: PageRef,
  page: Page,
  connId: number,
): boolean {
  if (h.pages.get(sessionId) !== ref || ref.origin !== "app") return false;
  if (ref.appConnId !== connId) return false;
  if (page.isClosed() || ref.appPages.has(page)) return false;
  const rec = h.ledger.bind(page, {
    origin: "app",
    ownsPage: false,
    owner: sessionId,
  });
  if (rec.owner !== undefined && rec.owner !== sessionId) return false;
  if (rec.owner === undefined) h.ledger.claim(rec.id, sessionId);
  ref.appPages.add(page);
  h.onAdoptPage?.(page);
  const off = (): void => {
    page.off("close", gone);
    page.off("crash", gone);
    ref.appPageOff?.delete(page);
  };
  const gone = (): void => {
    off();
    h.onPageGone(sessionId, ref, page);
  };
  (ref.appPageOff ??= new Map()).set(page, off);
  page.on("close", gone);
  page.on("crash", gone);
  return true;
}

/** app 活动页落位：清已关页并换页清 UID/快照；桶空返回 undefined。 */
export function repointAppPageImpl(
  h: Pick<
    BrowserCdpAppHost,
    "dropPageCdp" | "refreshPageInfo" | "pages" | "getFocusSessionId" | "pushState"
  >,
  sessionId: string,
  ref: PageRef,
): Page | undefined {
  for (const p of [...ref.appPages]) {
    if (!p.isClosed()) continue;
    ref.appPages.delete(p);
    ref.builtinPageMeta.delete(p);
  }
  if (ref.page && !ref.page.isClosed() && ref.appPages.has(ref.page))
    return ref.page;
  const next = [...ref.appPages].find((p) => !p.isClosed());
  if (!next) return undefined;
  if (ref.page !== next) {
    if (ref.page && ref.coverage && !ref.coverage.stopping && !ref.pendingCoverageMigration && !ref.lastCoverageLost) {
      let toOrigin = "";
      try {
        toOrigin = originKeyOfUrl(next.url());
      } catch {
        toOrigin = "";
      }
      recordCoverageLost(
        ref,
        ref.page.isClosed() ? "page-closed" : "page-switched",
        ref.coverage.expectedOrigin ?? originKeyOfUrl(ref.pageUrl ?? ""),
        toOrigin || undefined,
      );
    }
    void rebindMockStateOnPageChange(ref, next);
  }
  void h.dropPageCdp(ref);
  ref.page = next;
  ref.screenshot = undefined;
  ref.screenshotUrl = undefined;
  ref.screenshotAt = 0;
  ref.shotScale = undefined;
  ref.shotClipMap = undefined;
  ref.lastScreenshotProvenanceRecord = undefined;
  clearSnapshotCaches(ref);
  syncEmulationViewportForPage(ref, next);
  ref.pageUrl = next.url();
  ref.pageTitle = undefined;
  void h.refreshPageInfo(ref, next).then(() => {
    if (
      h.pages.get(sessionId) === ref &&
      ref.page === next &&
      h.getFocusSessionId() === sessionId
    )
      h.pushState();
  });
  return next;
}

/** app 断连：只清当前连接的桶与监听，旧连接断开不误伤新连接。 */
export function onCdpAppGoneImpl(
  h: BrowserCdpAppHost,
  port: number,
  browser: Browser,
): void {
  const appRef = h.cdpApps.get(port);
  if (!appRef) return;
  if (appRef.browser !== browser) return;
  const sessionRef = h.pages.get(appRef.sessionId);
  if (
    sessionRef &&
    sessionRef.origin === "app" &&
    sessionRef.appConnId !== appRef.connId
  )
    return;
  const replacing = [...h.attachingCdp.values()].some(
    (attempt) => attempt.sessionId === appRef.sessionId,
  );
  if (replacing && sessionRef?.appConnId === appRef.connId) {
    h.cdpApps.delete(port);
    appRef.offPage();
    return;
  }
  h.cdpApps.delete(port);
  appRef.offPage();
  h.broker.rejectSession(appRef.sessionId);
  h.sessionGate.abort(appRef.sessionId);
  h.actionScopes.abort(appRef.sessionId, "disconnected");
  h.acting.reset(appRef.sessionId);
  h.ledger.clearWhere(
    (r) => r.origin === "app" && r.owner === appRef.sessionId,
    L("桌面应用连接已断开", "Desktop application connection lost"),
  );
  const ref = h.pages.get(appRef.sessionId);
  if (ref && ref.origin === "app") h.resetRef(ref);
  log.warn("browser", "cdp app disconnected", {
    port,
    label: appRef.label,
    sessionId: appRef.sessionId,
  });
  h.pushState();
}
