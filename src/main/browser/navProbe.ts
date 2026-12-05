/**
 * navProbe —— 导航就绪探针（叶子模块；C-4 热文件零增长，spec §4.4 减法）。
 *
 * 从 BrowserService 搬出：`gotoResolvingLostLifecycle` + `probeNavigatedDocument`
 * 只依赖 page.evaluate / sleep / withTimeout，没有服务状态 —— 放叶子才能让
 * BrowserService.ts 的字节棘轮不涨（P0-5 上传接线的预算来源）。
 */

import type { CDPSession, Page } from "playwright-core";

import { cutText } from "@shared/text";
import { L } from "../i18n";
import { sleep, withTimeout } from "../util/async";
import { maskSensitiveInlineText, redactTextUrls } from "../util/urlRedact";
import { sanitizeTargetUrl } from "./actionTargetEcho";
import { actionConfirmationText } from "./actionScope";
import { invokePageFn } from "./pageEval";
import { BUDGET } from "./policy";
import { textResult, type PageToolResult } from "./toolResult";

export type NavWaitUntil = "commit" | "domcontentloaded" | "load" | "networkidle";

export const NAV_WAIT_UNTIL_VALUES: readonly NavWaitUntil[] = [
  "commit",
  "domcontentloaded",
  "load",
  "networkidle",
];

const MAX_DATA_HTML_CHARS = 512 * 1024;

export function parseNavWaitUntil(raw: unknown): NavWaitUntil | undefined {
  if (
    raw === "commit" ||
    raw === "domcontentloaded" ||
    raw === "load" ||
    raw === "networkidle"
  ) {
    return raw;
  }
  return undefined;
}

/** 允许 http(s)、about:blank 与不透明源 data:text/html（拒绝 file:/javascript: 等高危协议）。 */
export function isAllowedNavUrl(url: string): boolean {
  if (/^https?:\/\//i.test(url)) return true;
  if (/^about:blank$/i.test(url)) return true;
  if (/^data:text\/html(?:[;,]|$)/i.test(url) && url.length <= MAX_DATA_HTML_CHARS) {
    return true;
  }
  return false;
}

export async function applyStaticHtmlHarness(
  getCdp: (page: Page) => Promise<CDPSession>,
  page: Page,
  html: string,
  timeoutMs: number,
  opts?: { preserveCurrentUrl?: boolean },
): Promise<void> {
  const cur = page.url();
  if (!opts?.preserveCurrentUrl && (!cur || cur !== "about:blank")) {
    await page.goto("about:blank", { waitUntil: "domcontentloaded", timeout: timeoutMs }).catch(() => undefined);
  }
  const cdp = await getCdp(page);
  const tree = (await withTimeout(
    cdp.send("Page.getFrameTree"),
    NAV_PROBE_TIMEOUT_MS * 3,
    L("读取主帧失败", "Failed to read main frame"),
  )) as { frameTree?: { frame?: { id?: string } } };
  const frameId = tree?.frameTree?.frame?.id;
  if (!frameId) throw new Error(L("无法获取主帧 ID，无法注入静态 HTML", "Unable to determine main frame ID to inject static HTML"));
  await withTimeout(
    cdp.send("Page.setDocumentContent", { frameId, html }),
    timeoutMs,
    L("注入静态 HTML 超时", "Timed out injecting static HTML"),
  );
}

/** 探针轮询间隔（动作作用域 waitActionNavigated 复用同一节奏）。 */
export const NAV_READY_POLL_MS = 500;
const NAV_COMMIT_POLL_MS = 80;
/** 「新文档」年龄余量（见 probeNavigatedDocument 的 requireFresh）。 */
const NAV_READY_FRESH_MS = 250;
/** 单次探针预算：逐页 CDP 探测 1s（与宿主探测同档，防坏页挂死整条链路）。 */
const NAV_PROBE_TIMEOUT_MS = 1_000;

/** 导航与「文档就绪探针」赛跑。内置宿主（CDP 外接 Electron webContents）在跨域
 *  重定向链上会丢 Page.lifecycleEvent —— playwright 的 domcontentloaded 档位永远
 *  不满足，goto 必然等满超时并误报失败（2026-08-22 sample-web 会话实测：web.nav
 *  did-finish-load +0.2~1.6s，goto 四连 30s 超时；独立浏览器与 connectOverCDP
 *  探针均 <750ms 排除服务器慢）。探针走 page.evaluate 读当前文档状态 ——
 *  execution context 不依赖生命周期事件（同会话 goto 超时后 evaluate 秒回）。
 *  三条件齐备判「本次导航已完成」：
 *    1) 已落在目标 host —— 重定向中间跳的短暂 complete 被此挡住；
 *    2) readyState 按 waitUntil 分档（commit 接受 loading/interactive/complete；load 要求 complete）；
 *    3) 当前文档年龄 < goto 已耗时-余量 —— 文档须在本次导航开始后才出现，
 *       防同 host 慢导航时旧文档误判（前两条它同样满足）。
 *  探针命中即放弃 goto 的 promise；goto 自身先 settle 则以它为准 —— 真实网络
 *  错误照常抛出。 */
function isSpecialNavUrl(url: string): boolean {
  return /^about:blank$/i.test(url) || /^data:text\/html/i.test(url) || /^chrome-error:\/\//i.test(url);
}

async function probeSpecialNavReady(
  page: Page,
  targetUrl: string,
  elapsedMs: number,
  waitUntil: NavWaitUntil,
): Promise<boolean> {
  const st = (await withTimeout(
    page.evaluate(
      `(() => { const nav = performance.getEntriesByType('navigation')[0];` +
        ` return { href: location.href, rs: document.readyState,` +
        ` ageMs: nav ? Math.round(performance.now() - nav.startTime) : null }; })()`,
    ),
    NAV_PROBE_TIMEOUT_MS,
    "special url probe",
  ).catch(() => undefined)) as { href?: unknown; rs?: unknown; ageMs?: unknown } | undefined;
  if (!st || typeof st !== "object" || typeof st.rs !== "string") return false;
  const rsOk =
    waitUntil === "commit"
      ? st.rs === "loading" || st.rs === "interactive" || st.rs === "complete"
      : waitUntil === "load" || waitUntil === "networkidle"
        ? st.rs === "complete"
        : st.rs === "interactive" || st.rs === "complete";
  if (!rsOk || typeof st.href !== "string") return false;
  const hrefLower = st.href.toLowerCase();
  const targetLower = targetUrl.toLowerCase();
  const freshSlack = waitUntil === "commit" ? 20 : NAV_READY_FRESH_MS;
  if (typeof st.ageMs !== "number" || st.ageMs > elapsedMs - freshSlack) return false;
  if (targetLower.startsWith("data:text/html")) {
    if (!hrefLower.startsWith("data:text/html")) return false;
  } else if (targetLower === "about:blank") {
    if (hrefLower !== "about:blank") return false;
  } else if (targetLower.startsWith("chrome-error://")) {
    if (!hrefLower.startsWith("chrome-error://")) return false;
  }
  return true;
}

export async function gotoResolvingLostLifecycle(
  page: Page,
  url: string,
  timeoutMs: number,
  waitUntil: NavWaitUntil = "domcontentloaded",
): Promise<void> {
  const isSpecial = isSpecialNavUrl(url);
  let targetHost = "";
  if (!isSpecial) {
    try {
      targetHost = new URL(url).hostname.toLowerCase();
    } catch {
      targetHost = ""; // 不可解析 → 探针恒 false，交回 goto 自行报错
    }
  }
  const startedAt = Date.now();
  const gotoPromise = page.goto(url, {
    waitUntil,
    timeout: timeoutMs,
  });
  const gotoSettled = gotoPromise.then(
    () => true as const,
    () => true as const,
  );
  const pollMs = waitUntil === "commit" ? NAV_COMMIT_POLL_MS : NAV_READY_POLL_MS;
  for (;;) {
    const settled = await Promise.race([
      gotoSettled,
      sleep(pollMs).then(() => false as const),
    ]);
    if (settled) break;
    const elapsed = Date.now() - startedAt;
    if (waitUntil === "networkidle" && elapsed < Math.min(timeoutMs, 3_000)) {
      continue;
    }
    if (isSpecial) {
      if (await probeSpecialNavReady(page, url, elapsed, waitUntil)) {
        gotoPromise.catch(() => undefined);
        return;
      }
      continue;
    }
    if (await probeNavigatedDocument(page, targetHost, elapsed, true, waitUntil)) {
      gotoPromise.catch(() => undefined); // 早退后其超时错误无人接 —— 显式吞掉防 unhandled rejection
      return;
    }
  }
  await gotoPromise;
}

/** reload 同享 waitUntil 分档与内置宿主生命周期丢失探针兜底。 */
export async function reloadResolvingLostLifecycle(
  page: Page,
  timeoutMs: number,
  waitUntil: NavWaitUntil = "domcontentloaded",
): Promise<void> {
  const curUrl = typeof page.url === "function" ? page.url() : "";
  const isErrorPage = /^chrome-error:\/\//i.test(curUrl);
  const isSpecial = !isErrorPage && isSpecialNavUrl(curUrl);
  let targetHost = "";
  if (!isSpecial) {
    try {
      targetHost = new URL(curUrl).hostname.toLowerCase();
    } catch {
      targetHost = "";
    }
  }
  const startedAt = Date.now();
  const reloadPromise = page.reload({
    waitUntil,
    timeout: timeoutMs,
  });
  const reloadSettled = reloadPromise.then(
    () => true as const,
    () => true as const,
  );
  const pollMs = waitUntil === "commit" ? NAV_COMMIT_POLL_MS : NAV_READY_POLL_MS;
  for (;;) {
    const settled = await Promise.race([
      reloadSettled,
      sleep(pollMs).then(() => false as const),
    ]);
    if (settled) break;
    const elapsed = Date.now() - startedAt;
    if (waitUntil === "networkidle" && elapsed < Math.min(timeoutMs, 3_000)) {
      continue;
    }
    if (isSpecial) {
      if (await probeSpecialNavReady(page, curUrl, elapsed, waitUntil)) {
        reloadPromise.catch(() => undefined);
        return;
      }
      continue;
    }
    if (await probeNavigatedDocument(page, targetHost, elapsed, true, waitUntil)) {
      reloadPromise.catch(() => undefined);
      return;
    }
  }
  await reloadPromise;
}

async function probeHistoryNavReady(
  page: Page,
  beforeUrl: string,
  elapsedMs: number,
  waitUntil: NavWaitUntil = "domcontentloaded",
): Promise<boolean> {
  try {
    const st = (await withTimeout(
      page.evaluate(
        `(() => { const nav = performance.getEntriesByType('navigation')[0];` +
          ` return { href: location.href, rs: document.readyState,` +
          ` ageMs: nav ? Math.round(performance.now() - nav.startTime) : null }; })()`,
      ),
      NAV_PROBE_TIMEOUT_MS,
      L("历史导航探针超时", "History navigation probe timed out"),
    )) as { href?: unknown; rs?: unknown; ageMs?: unknown } | undefined;
    if (!st || typeof st.href !== "string" || typeof st.rs !== "string") return false;
    const rsOk =
      waitUntil === "commit"
        ? st.rs === "loading" || st.rs === "interactive" || st.rs === "complete"
        : waitUntil === "load" || waitUntil === "networkidle"
          ? st.rs === "complete"
          : st.rs === "interactive" || st.rs === "complete";
    if (!rsOk) return false;
    const freshSlack = waitUntil === "commit" ? 20 : NAV_READY_FRESH_MS;
    if (typeof st.ageMs === "number" && st.ageMs <= elapsedMs - freshSlack) return true;
    return st.href !== beforeUrl && st.rs !== "loading";
  } catch {
    return false;
  }
}

/** go_back / go_forward 同享内置宿主生命周期丢失探针兜底；无历史时立即随 Playwright settle 返回。 */
export async function historyNavResolvingLostLifecycle(
  page: Page,
  direction: "back" | "forward",
  timeoutMs: number,
  waitUntil: NavWaitUntil = "domcontentloaded",
): Promise<void> {
  const beforeUrl = typeof page.url === "function" ? page.url() : "";
  const startedAt = Date.now();
  const navPromise =
    direction === "back"
      ? page.goBack({ waitUntil, timeout: timeoutMs })
      : page.goForward({ waitUntil, timeout: timeoutMs });
  const navSettled = navPromise.then(
    () => true as const,
    () => true as const,
  );
  const pollMs = waitUntil === "commit" ? NAV_COMMIT_POLL_MS : NAV_READY_POLL_MS;
  for (;;) {
    const settled = await Promise.race([
      navSettled,
      sleep(pollMs).then(() => false as const),
    ]);
    if (settled) break;
    const elapsed = Date.now() - startedAt;
    if (await probeHistoryNavReady(page, beforeUrl, elapsed, waitUntil)) {
      navPromise.catch(() => undefined);
      return;
    }
  }
  await navPromise;
}

/** 文档就绪探针：evaluate 挂了/超时/条件不齐一律视为「未就绪」（false）。
 *  requireFresh=false 供动作作用域使用：动作期已观察到 framenavigated（新文档
 *  必然在动作开始后出现），只需 host+readyState；沿用 goto 的「文档年龄」判据
 *  会把每次内置导航都拖到总预算（年龄≈动作耗时，恒大于 elapsed-余量）。 */
export async function probeNavigatedDocument(
  page: Page,
  targetHost: string,
  elapsedMs: number,
  requireFresh = true,
  waitUntil: NavWaitUntil = "domcontentloaded",
): Promise<boolean> {
  if (!targetHost) return false;
  try {
    const st = (await withTimeout(
      page.evaluate(
        `(() => { const nav = performance.getEntriesByType('navigation')[0];` +
          ` return { href: location.href, rs: document.readyState,` +
          ` ageMs: nav ? Math.round(performance.now() - nav.startTime) : null }; })()`,
      ),
      NAV_PROBE_TIMEOUT_MS,
      L("导航就绪探针超时", "Navigation readiness probe timed out"),
    )) as { href?: unknown; rs?: unknown; ageMs?: unknown } | undefined;
    if (!st || typeof st.href !== "string" || typeof st.rs !== "string")
      return false;
    let host = "";
    try {
      host = new URL(st.href).hostname.toLowerCase();
    } catch {
      return false;
    }
    if (host !== targetHost) return false;
    const rsOk =
      waitUntil === "commit"
        ? st.rs === "loading" || st.rs === "interactive" || st.rs === "complete"
        : waitUntil === "load" || waitUntil === "networkidle"
          ? st.rs === "complete"
          : st.rs === "interactive" || st.rs === "complete";
    if (!rsOk) return false;
    const freshSlack = waitUntil === "commit" ? 20 : NAV_READY_FRESH_MS;
    if (
      requireFresh &&
      (typeof st.ageMs !== "number" ||
        st.ageMs > elapsedMs - freshSlack)
    )
      return false;
    return true;
  } catch {
    return false;
  }
}

let navInitMarkerSeq = 0;

/** 生成本次导航一次性 initScript 执行探针的唯一全局标记键。 */
export function nextNavInitMarker(): { key: string; value: string } {
  return { key: `__csInit_${++navInitMarkerSeq}`, value: "1" };
}

/** 同源/路径/查询下且请求绕过缓存或注入 initScript 时走 reload，避免 raw goto 静默空转或同文档 hash 跳转跳过 initScript。 */
export function shouldReloadSameUrlNavigation(
  currentUrl: string,
  targetUrl: string,
  hasHtml: boolean,
  opts: { ignoreCache?: boolean; initScript?: string },
): boolean {
  if (hasHtml || !currentUrl || !targetUrl) return false;
  if (!(opts.ignoreCache === true || Boolean(opts.initScript))) return false;
  if (currentUrl === targetUrl) return true;
  try {
    const cur = new URL(currentUrl);
    const tgt = new URL(targetUrl);
    return cur.origin === tgt.origin && cur.pathname === tgt.pathname && cur.search === tgt.search;
  } catch {
    return false;
  }
}

function hasSameOriginPathDifferentHash(currentUrl: string, targetUrl: string): boolean {
  try {
    const cur = new URL(currentUrl);
    const tgt = new URL(targetUrl);
    return (
      cur.origin === tgt.origin &&
      cur.pathname === tgt.pathname &&
      cur.search === tgt.search &&
      cur.hash !== tgt.hash
    );
  } catch {
    return false;
  }
}

export interface NavigateVerificationResult {
  readonly initScriptExecuted?: boolean;
  readonly degradedPage?: boolean;
  readonly currentUrl: string;
  readonly redactedUrl: string;
}

/** 导航完成后的健康复核：探测 initScript 是否实际执行，以及是否落入 chrome-error:// 降级页。 */
export async function verifyPostNavigationState(
  page: Page,
  initMarkerKey?: string,
  initMarkerValue = "1",
  opts?: { waitUntil?: NavWaitUntil },
): Promise<NavigateVerificationResult> {
  let initScriptExecuted: boolean | undefined;
  if (initMarkerKey) {
    try {
      const probeTimeoutMs = opts?.waitUntil === "commit" ? 1_500 : 500;
      const matched = await withTimeout(
        invokePageFn<boolean>(
          page,
          `(key, expected) => {
            const ok = globalThis[key] === expected;
            try {
              delete globalThis[key];
            } catch {
              try {
                globalThis[key] = undefined;
              } catch {
                /* ignore readonly */
              }
            }
            return ok;
          }`,
          initMarkerKey,
          initMarkerValue,
        ),
        probeTimeoutMs,
        "",
      );
      initScriptExecuted = matched === true;
    } catch {
      initScriptExecuted = false;
    }
  }
  const currentUrl = typeof page.url === "function" ? page.url() : "";
  const degradedPage = currentUrl.toLowerCase().startsWith("chrome-error://");
  return {
    ...(initScriptExecuted !== undefined ? { initScriptExecuted } : {}),
    ...(degradedPage ? { degradedPage: true } : {}),
    currentUrl,
    redactedUrl: sanitizeTargetUrl(currentUrl),
  };
}

export interface NavOrReloadHost {
  readonly pageId?: string;
  scopedRun: (fn: () => Promise<void>) => Promise<void>;
  withEnhancements: (
    marker: { key: string; value: string } | undefined,
    action: () => Promise<void>,
  ) => Promise<void>;
  settleDomQuiet: (page: Page) => Promise<void>;
  applyBuiltinBackgroundViewport: () => void;
  pinnedViewport:
    | { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean }
    | undefined;
  setPageViewport: (vp: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
    mobile?: boolean;
  }) => Promise<void>;
  refreshPageInfo: () => Promise<void>;
  getPageTitle: () => string | undefined;
  outcomeSuffix: () => string;
  getCdp: (p: Page) => Promise<CDPSession>;
  getDroppedMocks?: () => readonly string[];
  clearSnapshotCaches?: () => void;
}

export function degradedNavErrorResult(
  pageId: string | undefined,
  redactedUrl: string,
  requestedUrl?: string,
): PageToolResult {
  return textResult(
    JSON.stringify({
      errorCode: "DEGRADED_PAGE",
      ...(pageId ? { pageId } : {}),
      url: redactedUrl,
      ...(requestedUrl ? { requestedUrl: sanitizeTargetUrl(requestedUrl) } : {}),
      error: L(
        "导航落入浏览器错误页（chrome-error://），目标页面不可用",
        "Navigation landed on a browser error page (chrome-error://); target page is unavailable",
      ),
    }),
    true,
  );
}

async function readMainFrameLoaderId(
  getCdp: (p: Page) => Promise<CDPSession>,
  page: Page,
): Promise<string | undefined> {
  try {
    const cdp = await withTimeout(getCdp(page), 120, "loaderId cdp");
    const tree = (await withTimeout(cdp.send("Page.getFrameTree"), 120, "loaderId tree")) as
      | { frameTree?: { frame?: { loaderId?: string } } }
      | undefined;
    const id = tree?.frameTree?.frame?.loaderId;
    return typeof id === "string" && id.trim() ? id.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** navigate_page / reload 共用执行路径：URL/html 校验、同页 reload 分流、did-fail-load 降级页检测、initScript 复核与逐页视口重放。 */
export async function runNavOrReloadAction(
  h: NavOrReloadHost,
  page: Page,
  params: {
    kind: "navigate" | "reload";
    url?: string;
    html?: string;
    ignoreCache: boolean;
    initScript?: string;
    waitUntil?: NavWaitUntil;
    timeoutMs: number;
  },
): Promise<PageToolResult> {
  const url = params.url ?? "";
  const html = params.html;
  if (
    params.kind === "navigate" &&
    ((!html && !isAllowedNavUrl(url)) || (url && !isAllowedNavUrl(url)))
  ) {
    return textResult(
      L(
        "仅允许 http(s)、about:blank 或 data:text/html 导航（file:/javascript: 等被禁止）",
        "Only http(s), about:blank, or data:text/html URLs are allowed (file:/javascript: etc. are blocked)",
      ),
      true,
    );
  }
  const waitUntil = params.waitUntil;
  const effectiveWaitUntil = waitUntil ?? "domcontentloaded";
  const droppedMocksBefore = new Set(h.getDroppedMocks?.() ?? []);
  let preNavLoaderId: string | undefined;
  const previousUrlRaw = params.kind === "navigate" && typeof page.url === "function" ? page.url() : "";
  const previousUrl =
    previousUrlRaw && !/^about:blank$/i.test(previousUrlRaw) ? sanitizeTargetUrl(previousUrlRaw) : "";
  const maybeSameDocHash =
    params.kind === "navigate" &&
    !html &&
    !params.ignoreCache &&
    !params.initScript &&
    hasSameOriginPathDifferentHash(previousUrlRaw, url);
  if (maybeSameDocHash) {
    preNavLoaderId = await readMainFrameLoaderId(h.getCdp, page);
  }
  const marker = params.initScript ? nextNavInitMarker() : undefined;
  try {
    await h.scopedRun(() =>
      h.withEnhancements(marker, async () => {
        if (params.kind === "reload") {
          await reloadResolvingLostLifecycle(page, params.timeoutMs, effectiveWaitUntil);
          return;
        }
        if (html) {
          const hasExplicitUrl = Boolean(url && !/^about:blank$/i.test(url));
          if (hasExplicitUrl) {
            await gotoResolvingLostLifecycle(page, url, params.timeoutMs, effectiveWaitUntil);
          }
          await applyStaticHtmlHarness(h.getCdp, page, html, params.timeoutMs, {
            preserveCurrentUrl: hasExplicitUrl,
          });
          return;
        }
        const curBefore = typeof page.url === "function" ? page.url() : "";
        if (
          shouldReloadSameUrlNavigation(curBefore, url, false, {
            ignoreCache: params.ignoreCache,
            initScript: params.initScript,
          })
        ) {
          const hashChanged = hasSameOriginPathDifferentHash(curBefore, url);
          if (hashChanged) {
            // 同文档 hash 变更先在同源文档内替换为目标 hash（含去 hash），再单次 reload 使 initScript/ignoreCache 生效
            const replaced = await page
              .evaluate(`((u) => { history.replaceState(null, "", u); return true; })(${JSON.stringify(url)})`)
              .then(() => true)
              .catch(() => false);
            if (replaced) {
              await reloadResolvingLostLifecycle(page, params.timeoutMs, effectiveWaitUntil);
            } else {
              await gotoResolvingLostLifecycle(page, url, params.timeoutMs, effectiveWaitUntil);
            }
            return;
          }
          await reloadResolvingLostLifecycle(page, params.timeoutMs, effectiveWaitUntil);
          return;
        }
        await gotoResolvingLostLifecycle(page, url, params.timeoutMs, effectiveWaitUntil);
      }),
    );
  } catch (navErr) {
    const isAbortOrPreNav =
      navErr instanceof Error &&
      (navErr.name === "AbortError" || /INIT_SCRIPT_TOO_LARGE/i.test(navErr.message));
    if (isAbortOrPreNav) {
      throw navErr;
    }
    const curUrl = typeof page.url === "function" ? page.url() : "";
    if (curUrl.toLowerCase().startsWith("chrome-error://")) {
      await withTimeout(h.refreshPageInfo(), 250, "refresh degraded").catch(() => undefined);
      return degradedNavErrorResult(
        h.pageId,
        sanitizeTargetUrl(curUrl),
        params.kind === "navigate" ? url : undefined,
      );
    }
    throw navErr;
  }

  if (waitUntil !== "commit" && waitUntil !== "domcontentloaded") {
    await h.settleDomQuiet(page);
  }
  h.applyBuiltinBackgroundViewport();
  if (h.pinnedViewport) {
    await h.setPageViewport(h.pinnedViewport).catch(() => undefined);
  }
  let titleRefreshed = true;
  if (waitUntil === "commit") {
    titleRefreshed = await withTimeout(h.refreshPageInfo().then(() => true), 250, "refresh title").catch(() => false);
  } else {
    await h.refreshPageInfo();
  }
  const postNavUrl = typeof page.url === "function" ? page.url() : "";
  let clearCaches = true;
  if (
    maybeSameDocHash &&
    hasSameOriginPathDifferentHash(previousUrlRaw, postNavUrl)
  ) {
    const postNavLoaderId = preNavLoaderId ? await readMainFrameLoaderId(h.getCdp, page) : undefined;
    if (preNavLoaderId && postNavLoaderId && preNavLoaderId === postNavLoaderId) {
      clearCaches = false;
    }
  }
  if (clearCaches) {
    h.clearSnapshotCaches?.();
  }
  const postNav = await verifyPostNavigationState(page, marker?.key, marker?.value, {
    waitUntil,
  });
  if (postNav.degradedPage) {
    return degradedNavErrorResult(
      h.pageId,
      postNav.redactedUrl,
      params.kind === "navigate" ? url : undefined,
    );
  }
  const pageIdNote = h.pageId ? ` pageId=${h.pageId}` : "";
  const markerNote =
    postNav.initScriptExecuted !== undefined
      ? ` initScriptExecuted=${postNav.initScriptExecuted}`
      : "";
  const title = titleRefreshed
    ? maskSensitiveInlineText(redactTextUrls(h.getPageTitle() ?? "", "full"))
    : "";
  const newlyLostMocks = (h.getDroppedMocks?.() ?? []).filter((id) => !droppedMocksBefore.has(id));
  const mocksLostNote =
    newlyLostMocks.length > 0
      ? L(
          ` [mocksLost=${JSON.stringify(newlyLostMocks)}；原页面 scope="page" Mock 已失效，跨文档/跨页请改用 scope="session"]`,
          ` [mocksLost=${JSON.stringify(newlyLostMocks)}; page-scoped mocks expired, use scope="session" across navigations/tabs]`,
        )
      : "";
  const replacedNote =
    params.kind === "navigate" && previousUrl && previousUrl !== postNav.redactedUrl
      ? L(` [replacedPrevious=${cutText(previousUrl, 80)}]`, ` [replacedPrevious=${cutText(previousUrl, 80)}]`)
      : "";
  const confirmBody =
    params.kind === "reload"
      ? L(
          `已刷新 ${postNav.redactedUrl}（${title}）${pageIdNote}${markerNote}${mocksLostNote}`,
          `Reloaded ${postNav.redactedUrl} (${title})${pageIdNote}${markerNote}${mocksLostNote}`,
        )
      : L(
          `已导航到 ${postNav.redactedUrl}（${title}）${pageIdNote}${markerNote}${mocksLostNote}${replacedNote}`,
          `Navigated to ${postNav.redactedUrl} (${title})${pageIdNote}${markerNote}${mocksLostNote}${replacedNote}`,
        );
  return textResult(
    actionConfirmationText(confirmBody, h.outcomeSuffix(), BUDGET.confirmMaxChars),
  );
}
