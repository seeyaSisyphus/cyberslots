/**
 * browserBuiltinPages —— BrowserService 内置浏览器（builtin）多页桶解析、
 * 视口覆盖、CDP 目标探测与页面绑定叶子模块。
 *
 * 从 BrowserService.ts 拆出（契约 452），通过 BrowserBuiltinPagesHost 端口接收
 * 宿主状态与晚绑定回调（含 syncBuiltinPage / setBuiltinActionPage 等可测接缝）。
 */

import type { BrowserContext, CDPSession, Page } from "playwright-core";

import { log } from "../log/logger";
import { sleep, withTimeout } from "../util/async";
import { BUILTIN_CDP_PROBE_TIMEOUT_MS } from "./browserDomTools";
import {
  agentNewTabWithCleanup,
  isBuiltinHost,
  selectBuiltinActionTarget,
  type BrowserHostLike,
} from "./hostTypes";
import { rebindMockStateOnPageChange, syncSessionMockRoutesToPage } from "./mockTools";
import type { PageLedger, PageTargetCache } from "./pageIdentity";
import type { BuiltinPageMeta, PageRef } from "./pageRef";
import { BUDGET } from "./policy";
import type { SessionGate } from "./sessionGate";

const APP_ATTACH_WAIT_MS = 5_000;
const APP_ATTACH_POLL_MS = 250;
const BUILTIN_CDP_DETACH_TIMEOUT_MS = 250;

/** 内置模式页面解析策略：create = 工具动作可静默建后台页；reuse = 观测旁路只复用已有页。 */
export type BuiltinBackgroundMode = "create" | "reuse";

export interface BrowserBuiltinPagesHost {
  readonly host: BrowserHostLike;
  readonly pages: Map<string, PageRef>;
  readonly ledger: PageLedger;
  readonly targetCache: PageTargetCache;
  readonly sessionGate: SessionGate;
  readonly builtinTabEnsureTimeoutMs: number;
  readonly toolTimeoutMs: number;
  getSessionRoot: (sessionId: string) => string;
  context: () => BrowserContext;
  sessionCurrent: (sessionId: string, ref: PageRef, epoch: number) => boolean;
  staleSessionError: () => Error;
  syncBuiltinPage: (
    sessionId: string,
    ref: PageRef,
    targetId: string,
  ) => Promise<Page | undefined>;
  setBuiltinActionPage: (sessionId: string, ref: PageRef, page: Page) => void;
  dropPageCdp: (ref: PageRef) => Promise<void>;
  getPageCdp: (ref: PageRef, page: Page) => Promise<CDPSession>;
  refreshPageInfo: (ref: PageRef, page: Page) => Promise<void>;
  gotoResolvingLostLifecycle: (
    page: Page,
    url: string,
    timeout: number,
  ) => Promise<void>;
  settleDomQuiet: (page: Page) => Promise<void>;
  onPageGone: (sessionId: string, ref: PageRef, page: Page) => void;
}

/** builtin：可见操作用户活动 tab；不可见改用 agent 后台 tab（零 bounds）。
 *  reuse 只复用已有页，create 才允许建后台页。 */
export function builtinSessionPageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: PageRef,
  backgroundMode: BuiltinBackgroundMode,
  carryUrl?: string,
): Promise<Page> {
  if (!ref.creating) {
    const epoch = h.sessionGate.epochOf(sessionId);
    ref.creating = (async () => {
      const host = h.host;
      if (!isBuiltinHost(host)) throw new Error("宿主非内置浏览器模式");
      const root = h.getSessionRoot(sessionId);
      const result = host.agentViewReady(sessionId)
        ? { page: await ensureBuiltinVisiblePageImpl(h, sessionId, ref, root) }
        : await ensureBuiltinBackgroundPageImpl(
            h,
            sessionId,
            ref,
            root,
            backgroundMode,
            carryUrl,
          );
      if (!h.sessionCurrent(sessionId, ref, epoch)) {
        // 只回收本 attempt 新建的 tab，绝不清掉新回合已经接管的 tab。
        if (result.createdTabId)
          await host.agentCloseTab(sessionId, result.createdTabId);
        throw h.staleSessionError();
      }
      return result.page;
    })().finally(() => {
      ref.creating = undefined;
    });
  }
  return ref.creating;
}

/** 面板可见路径：确保该会话的活动（用户正在看的）tab 就位后接入。 */
async function ensureBuiltinVisiblePageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: PageRef,
  root: string,
): Promise<Page> {
  const host = h.host;
  if (!isBuiltinHost(host)) throw new Error("宿主非内置浏览器模式");
  const ensured = await withTimeout(
    host.ensureAgentTab(sessionId, root),
    h.builtinTabEnsureTimeoutMs,
    "内置浏览器标签页接入超时（ensureAgentTab 未在预算内返回）",
  );
  if (!ensured) throw new Error("内置浏览器没有可用标签页（建组失败）");
  const page = await h.syncBuiltinPage(sessionId, ref, ensured.targetId);
  if (page) return page;
  throw new Error("内置浏览器标签页接入超时（CDP 桥未暴露该目标）");
}

/**
 * 面板不可见路径：复用/新建 agent 后台 tab（零 bounds 保活，不打断用户）。
 * create = 工具执行，可静默建页；reuse = 观测旁路，只跟随已有后台页。
 * carryUrl = 面板中途收起时的原可见页 URL：新后台页仍是空白时带过去续跑。
 */
async function ensureBuiltinBackgroundPageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: PageRef,
  root: string,
  mode: BuiltinBackgroundMode,
  carryUrl?: string,
): Promise<{ page: Page; createdTabId?: string }> {
  const host = h.host;
  if (!isBuiltinHost(host)) throw new Error("宿主非内置浏览器模式");
  const existing = selectBuiltinActionTarget(host, sessionId);
  let page: Page | undefined;
  let createdTabId: string | undefined;
  let reused = false;
  if (existing) {
    page = await h.syncBuiltinPage(sessionId, ref, existing.targetId);
    if (page) reused = true;
    else if (mode === "reuse")
      throw new Error("内置浏览器后台页面接入超时（CDP 桥未暴露该目标）");
  } else if (mode === "reuse") {
    throw new Error("内置浏览器面板未展开，且该会话没有后台页面可观测");
  }
  if (!page) {
    const created = await agentNewTabWithCleanup(
      host,
      sessionId,
      root,
      h.builtinTabEnsureTimeoutMs,
      "内置浏览器后台标签页创建超时（agentNewTab 未在预算内返回）",
    );
    if (!created)
      throw new Error(
        "内置浏览器后台标签页创建失败（标签页数量已达上限或页面初始化失败）",
      );
    createdTabId = created.tabId;
    page = await h.syncBuiltinPage(sessionId, ref, created.targetId);
    if (!page) {
      await host.agentCloseTab(sessionId, created.tabId);
      throw new Error("内置浏览器后台标签页接入超时（CDP 桥未暴露该目标）");
    }
  }
  applyBuiltinBackgroundViewportImpl(h, sessionId, ref, page);
  await carryBuiltinBackgroundUrlImpl(h, sessionId, ref, page, carryUrl);
  log.info("browser", "builtin background page ready", { sessionId, reused });
  return { page, createdTabId };
}

/** 后台 agent 页判定：内置模式下动作页是 agent tab 且当前不在可视活动位。 */
export function isBackgroundAgentPageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
): boolean {
  const host = h.host;
  if (!isBuiltinHost(host)) return false;
  const meta = ref.builtinPageMeta.get(page);
  if (!meta || meta.owner !== "agent") return false;
  const live = host
    .agentListTabs(sessionId)
    .find((t) => t.targetId === meta.targetId);
  const isVisible = live ? (live.visible ?? (live.active && host.agentViewReady(sessionId))) : false;
  return !isVisible;
}

/** 后台 agent 页虚拟视口：0×0 WCV 下给页面正常布局视口；meta 缺失时静默跳过。 */
export function applyBuiltinBackgroundViewportImpl(
  h: BrowserBuiltinPagesHost,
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
): void {
  const host = h.host;
  if (!isBuiltinHost(host)) return;
  const meta = ref.builtinPageMeta.get(page);
  if (!meta) return;
  const width = opts?.width ?? BUDGET.viewport.width;
  const height = opts?.height ?? BUDGET.viewport.height;
  const hasExtra =
    opts?.deviceScaleFactor !== undefined ||
    opts?.mobile !== undefined ||
    opts?.pinned !== undefined;
  if (hasExtra) {
    host.agentSetBackgroundViewport(sessionId, meta.tabId, width, height, {
      ...(opts?.deviceScaleFactor !== undefined ? { deviceScaleFactor: opts.deviceScaleFactor } : {}),
      ...(opts?.mobile !== undefined ? { mobile: opts.mobile } : {}),
      ...(opts?.pinned !== undefined ? { pinned: opts.pinned } : {}),
    });
  } else {
    host.agentSetBackgroundViewport(sessionId, meta.tabId, width, height);
  }
  if (meta.owner === "agent" && ref.emulation?.emulateFocus !== false) {
    void h.getPageCdp(ref, page)
      .then((cdp) => cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }))
      .catch(() => undefined);
  }
}

/** 显式设置当前页逻辑视口（builtin 走 enableDeviceEmulation + CDP；browser 走 setViewportSize + CDP）。 */
export async function setPageViewportImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  opts: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
): Promise<void> {
  const width = Math.max(1, Math.min(4096, Math.round(opts.width)));
  const height = Math.max(1, Math.min(4096, Math.round(opts.height)));
  const dsf = opts.deviceScaleFactor ?? 1;
  const mobile = opts.mobile ?? false;
  // 视口/DPR 改变使既有截图像素→CSS 缩放基准失效；清空以防后续 space:"shot" 错算。
  ref.shotScale = undefined;
  ref.shotClipMap = undefined;
  ref.screenshot = undefined;
  ref.screenshotUrl = undefined;
  ref.screenshotAt = 0;
  let applied = false;
  if (isBuiltinHost(h.host) && ref.builtinPageMeta.get(page)) {
    applyBuiltinBackgroundViewportImpl(h, sessionId, ref, page, {
      width,
      height,
      deviceScaleFactor: dsf,
      mobile,
      pinned: true,
    });
    applied = true;
  } else {
    try {
      await page.setViewportSize({ width, height });
      applied = true;
    } catch {
      /* 继续尝试 CDP 覆盖 */
    }
  }
  const cdp = await h.getPageCdp(ref, page).catch(() => undefined);
  if (cdp) {
    const cdpOk = await cdp
      .send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: dsf,
        mobile,
        screenWidth: width,
        screenHeight: height,
      })
      .then(() => true)
      .catch(() => false);
    if (cdpOk) applied = true;
  }
  if (!applied) {
    throw new Error("设置视口失败（页面可能正处于导航或 CDP 未就绪）");
  }
}

/** 面板中途收起的后台交接：仅当后台页仍是空白页时把原 URL 带过去续跑。 */
async function carryBuiltinBackgroundUrlImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  carryUrl: string | undefined,
): Promise<void> {
  if (!carryUrl || !/^https?:\/\//i.test(carryUrl)) return;
  const current = page.url();
  if (current && current !== "about:blank") return;
  try {
    await h.gotoResolvingLostLifecycle(page, carryUrl, h.toolTimeoutMs);
    await h.settleDomQuiet(page);
    await h.refreshPageInfo(ref, page);
  } catch {
    log.warn("browser", "builtin background handoff navigation failed", {
      sessionId,
    });
  }
}

/** 同步桥目标到 builtin 多页桶，并返回目标 Page（找不到时可 mount zero-bounds 降级后重试一次）。 */
export async function syncBuiltinPageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: PageRef,
  targetId: string,
): Promise<Page | undefined> {
  const host = h.host;
  if (!isBuiltinHost(host)) return undefined;
  await syncBuiltinPagesImpl(h, sessionId, ref);
  const byId = new Map(
    [...ref.builtinPageMeta.entries()].map(([p, m]) => [m.targetId, p]),
  );
  const existing = byId.get(targetId);
  if (existing && !existing.isClosed()) {
    if (!ref.page || ref.page.isClosed())
      h.setBuiltinActionPage(sessionId, ref, existing);
    return existing;
  }
  const deadline = Date.now() + APP_ATTACH_WAIT_MS;
  for (;;) {
    let page = await findBuiltinPageImpl(h, targetId);
    if (!page) {
      const target = host
        .agentListTabs(sessionId)
        .find((t) => t.targetId === targetId);
      if (target) {
        host.agentMountZeroBounds(sessionId, target.tabId);
        await sleep(APP_ATTACH_POLL_MS);
        page = await findBuiltinPageImpl(h, targetId);
      }
    }
    if (page) {
      adoptBuiltinPageImpl(h, sessionId, ref, page, targetId);
      if (!ref.page || ref.page.isClosed())
        h.setBuiltinActionPage(sessionId, ref, page);
      return page;
    }
    if (Date.now() > deadline) return undefined;
    await sleep(APP_ATTACH_POLL_MS);
  }
}

/** 把桥当前暴露的本会话目标全量纳入 builtin 多页桶。 */
async function syncBuiltinPagesImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: PageRef,
): Promise<void> {
  const host = h.host;
  if (!isBuiltinHost(host)) return;
  for (const target of host.agentListTabs(sessionId)) {
    const existing = [...ref.builtinPageMeta.entries()].find(
      ([, m]) => m.targetId === target.targetId,
    )?.[0];
    let page =
      existing && !existing.isClosed()
        ? existing
        : await findBuiltinPageImpl(h, target.targetId);
    if (!page) {
      host.agentMountZeroBounds(sessionId, target.tabId);
      await sleep(APP_ATTACH_POLL_MS);
      page = await findBuiltinPageImpl(h, target.targetId);
    }
    if (page)
      adoptBuiltinPageImpl(h, sessionId, ref, page, target.targetId, target);
  }
}

/** 单页入 builtin 多页桶：挂 close/crash 监听 + 记录桥元数据（owner/tabId/targetId）。 */
function adoptBuiltinPageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  targetId: string,
  target?: BuiltinPageMeta,
): void {
  if (h.pages.get(sessionId) !== ref || page.isClosed()) return;
  const meta = target ?? builtinMetaForTargetImpl(h.host, sessionId, targetId);
  if (!meta) return;
  const rec = h.ledger.bind(page, {
    origin: "builtin",
    ownsPage: meta.owner === "agent",
    owner: sessionId,
    builtin: { epoch: meta.epoch, tabId: meta.tabId },
  });
  if (rec.owner !== undefined && rec.owner !== sessionId) return;
  if (rec.owner === undefined) h.ledger.claim(rec.id, sessionId);
  if (ref.appPages.has(page)) {
    ref.builtinPageMeta.set(page, { ...meta });
    void syncSessionMockRoutesToPage(ref, page);
    return;
  }
  ref.appPages.add(page);
  ref.builtinPageMeta.set(page, { ...meta });
  if (!ref.origin || ref.origin !== "builtin") ref.origin = "builtin";
  void syncSessionMockRoutesToPage(ref, page);
  page.on("close", () => h.onPageGone(sessionId, ref, page));
  page.on("crash", () => h.onPageGone(sessionId, ref, page));
}

export function builtinMetaForTargetImpl(
  host: BrowserHostLike,
  sessionId: string,
  targetId: string,
): BuiltinPageMeta | undefined {
  if (!isBuiltinHost(host)) return undefined;
  const t = host
    .agentListTabs(sessionId)
    .find((x) => x.targetId === targetId);
  return t
    ? {
        targetId: t.targetId,
        tabId: t.tabId,
        epoch: t.epoch,
        owner: t.owner,
        active: t.active,
        ...(typeof t.visible === "boolean" ? { visible: t.visible } : {}),
        url: t.url,
        title: t.title,
      }
    : undefined;
}

/** 清 builtin 动作页绑定与页级缓存（不关任何 tab；换页/转后台页共用）。 */
export function clearBuiltinActionBindingImpl(
  h: BrowserBuiltinPagesHost,
  ref: PageRef,
): void {
  void h.dropPageCdp(ref);
  ref.page = undefined;
  ref.origin = "builtin";
  ref.ownsPage = false;
  ref.screenshot = undefined;
  ref.screenshotUrl = undefined;
  ref.screenshotAt = 0;
  ref.shotScale = undefined;
  ref.shotClipMap = undefined;
  ref.uidRegistry.clear();
  ref.snapPage = undefined;
  ref.lastSnapshotText = undefined;
  ref.lastSnapshotBoxes = undefined;
  ref.userTabExplicit = undefined;
  ref.domInfo = undefined;
  ref.domInfoLoaders = undefined;
  ref.sensitiveUids.clear();
  ref.pageUrl = undefined;
  ref.pageTitle = undefined;
}

/** 切换 builtin 动作目标页：只换 ref.page + 清 uid/domInfo/快照缓存，绝不切用户可视 tab。 */
export function setBuiltinActionPageImpl(
  h: BrowserBuiltinPagesHost,
  ref: PageRef,
  page: Page,
): void {
  if (ref.page !== page) {
    void rebindMockStateOnPageChange(ref, page);
  }
  clearBuiltinActionBindingImpl(h, ref);
  ref.page = page;
  ref.pageUrl = page.url();
  void h.refreshPageInfo(ref, page);
}

/** 在 playwright 默认上下文中找桥 targetId 对应的 Page。 */
async function findBuiltinPageImpl(
  h: BrowserBuiltinPagesHost,
  targetId: string,
): Promise<Page | undefined> {
  const claimed = new Set<Page>();
  for (const r of h.pages.values()) if (r.page) claimed.add(r.page);
  const cached = h.targetCache.get(targetId) as Page | undefined;
  if (cached) {
    if (!cached.isClosed() && !claimed.has(cached) && (await isPageOperationalImpl(cached))) {
      return cached;
    }
    h.targetCache.deletePage(cached);
  }
  for (const p of [...h.context().pages()].reverse()) {
    const mapped = h.targetCache.targetOf(p);
    if (p.isClosed() || claimed.has(p) || (mapped !== undefined && mapped !== targetId)) continue;
    let cdp: CDPSession | undefined;
    try {
      cdp = await withTimeout(
        h.context().newCDPSession(p),
        BUILTIN_CDP_PROBE_TIMEOUT_MS,
        "CDP attach 超时（候选页面未在预算内就绪）",
      );
      const info = (await withTimeout(
        cdp.send("Target.getTargetInfo"),
        BUILTIN_CDP_PROBE_TIMEOUT_MS,
        "Target.getTargetInfo 超时（候选页面未在预算内就绪）",
      )) as { targetInfo?: { targetId?: string } };
      const discoveredId = info.targetInfo?.targetId;
      if (discoveredId) h.targetCache.bind(discoveredId, p);
      if (
        discoveredId === targetId &&
        (await isPageOperationalImpl(p))
      )
        return p;
    } catch {
      /* 页面正在关闭/桥目标切换的竞态：跳过该候选 */
    } finally {
      if (cdp) {
        await withTimeout(
          cdp.detach(),
          BUILTIN_CDP_DETACH_TIMEOUT_MS,
          "CDP detach 超时",
        ).catch(() => undefined);
      }
    }
  }
  return undefined;
}

/** 页面可用性探测：CRPage 初始化失败时 frame 是 dummy，evaluate 不会返回。 */
async function isPageOperationalImpl(page: Page): Promise<boolean> {
  try {
    return (
      (await withTimeout(
        page.evaluate("true"),
        BUILTIN_CDP_PROBE_TIMEOUT_MS,
        "页面可用性探测超时",
      )) === true
    );
  } catch {
    return false;
  }
}

export async function builtinTabIdForPageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
): Promise<string | undefined> {
  const cached = ref.builtinPageMeta.get(page);
  if (cached) return cached.tabId;
  const targetId = await builtinTargetIdForPageImpl(h, ref, page);
  if (!targetId) return undefined;
  return builtinMetaForTargetImpl(h.host, sessionId, targetId)?.tabId;
}

export async function builtinTargetIdForPageImpl(
  h: BrowserBuiltinPagesHost,
  ref: PageRef,
  page: Page,
): Promise<string | undefined> {
  for (const [p, meta] of ref.builtinPageMeta) {
    if (p === page) return meta.targetId;
  }
  try {
    const cdp = await h.getPageCdp(ref, page);
    const info = (await cdp.send("Target.getTargetInfo")) as {
      targetInfo?: { targetId?: string };
    };
    return info.targetInfo?.targetId;
  } catch {
    return undefined;
  }
}
