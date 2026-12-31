/**
 * 审批前只读页面解析 + 敏感字段探测/执行段 fail-closed（R2b；契约 448 叶子）。
 *
 * 为什么单独成文件：`BrowserService.ts` 是 arch-budget 棘轮文件（契约 452），
 * 而这两段只依赖「页面桶 + 账本 + 宿主」的结构面与 `policy.isSensitiveTarget`，
 * 零 electron 运行时依赖 —— 放成叶子既让热文件回落到基线内，又能直测。
 *
 * 边界：不 import BrowserService；`Page` / 宿主均 type-only，`livePageOf` /
 * `isBlankPage` / `isSensitiveTarget` 都是既有叶子函数。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";
import { livePageOf } from "./actionScope";
import {
  filterUnclaimedBuiltinTargets,
  isAgentTabClosed,
  isBuiltinTabClaimedByOther,
  type BuiltinTargetIdentity,
  type BuiltinTargetPlan,
} from "./builtinTargetPlan";
import type { BrowserHostLike } from "./hostTypes";
import {
  isMixedFocusAndMutateKeySequence,
  isTextMutatingKeySequence,
  parseKeySequence,
} from "./keyAlias";
import { resolvePageDriver } from "./pageDriver";
import { invokePageFn } from "./pageEval";
import type { PageLedger } from "./pageIdentity";
import type { SessionBucket } from "./sessionBucket";
import { isSensitiveTarget } from "./policyRedaction";
import type { BrowserToolDef } from "./toolDefs";
import { isBlankPage, originKeyOfUrl } from "./snapshotWire";
import { SensitiveWriteApprovalRequired } from "./toolResult";
export { originKeyOfUrl, SensitiveWriteApprovalRequired };

/** `BrowserService` 的结构注入面（只列本模块用到的成员）。 */
export interface ProbePageHost {
  readonly host: BrowserHostLike;
  readonly pages: Map<string, SessionBucket>;
  readonly ledger: PageLedger;
  readonly settings?: { get(): { browserUse: { agentTabs?: boolean } } };
  refFor(sessionId: string): SessionBucket;
  context(): { pages(): Page[] };
  syncBuiltinPage(
    sessionId: string,
    ref: SessionBucket,
    targetId: string,
  ): Promise<Page | undefined>;
  /** 可选写屏障：审批探测不得选中仍在旧动作收口的页面。 */
  pageActionPending?(page: Page, exceptSessionId?: string): boolean;
}

function hostnameOfUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** 显式 pageId 的纯只读页解析（直查 PageLedger，绝不回退 activePage）。 */
function resolveExplicitProbePage(
  host: ProbePageHost,
  sessionId: string,
  args?: Record<string, unknown>,
): { explicit: false } | { explicit: true; page: Page | undefined } {
  const raw = typeof args?.pageId === "string" ? args.pageId.trim() : "";
  if (!raw) return { explicit: false };
  const rec = host.ledger.get(raw);
  if (!rec) return { explicit: true, page: undefined };
  if (rec.owner !== undefined && rec.owner !== sessionId) return { explicit: true, page: undefined };
  if (host.ledger.staleReason(raw)) return { explicit: true, page: undefined };
  return { explicit: true, page: livePageOf(rec.page as Page) };
}

function planProbeBuiltin(
  host: ProbePageHost,
  sessionId: string,
  toolName?: string,
  args?: Record<string, unknown>,
): {
  ref: SessionBucket | undefined;
  live: Page | undefined;
  legacyUnboundLive: boolean;
  plan: BuiltinTargetPlan;
} | undefined {
  const driver = resolvePageDriver(host.host);
  if (!driver.isBuiltin) return undefined;
  const ref = host.pages.get(sessionId);
  const live = livePageOf(ref?.activePage());
  const boundMeta = live ? ref?.builtinPageMeta.get(live) : undefined;
  const agentTabs = host.settings?.get().browserUse.agentTabs ?? true;
  const rawTargets = driver.listTabs(sessionId);
  const { targets } = filterUnclaimedBuiltinTargets(rawTargets, (t) =>
    isBuiltinTabClaimedByOther(host.ledger, host.pages, sessionId, t),
  );
  const plan = driver.planTarget({
    agentTabs,
    toolName,
    args,
    viewReady: driver.viewReady(sessionId),
    targets,
    boundMeta,
    boundUrl: live ? live.url() : undefined,
    userTabExplicit: ref?.userTabExplicit,
    agentTabClosed: isAgentTabClosed(ref),
  });
  return {
    ref,
    live,
    // 与执行段 browserBuiltinPages.ts 同源：宿主未暴露目标集且桶内已有活页、无 meta 时
    // 没有任何 (epoch, tabId, targetId) 身份可复核 → 沿用该页（旧单页兼容路径）。
    legacyUnboundLive: rawTargets.length === 0 && !!live && !boundMeta,
    plan,
  };
}

/**
 * 审批前只读解析「将要使用的现有页」：绝不 claim / newPage / 新建 tab。
 * - builtin：`planBuiltinTarget` 解析现有目标 → `syncBuiltinPage`（只绑定已有 tab）；
 * - managed/everyday：`context().pages()` 首个未认领页（everyday 只认空白页）。
 * 这是 C6「审批路径不建页」与敏感探测的共同前提：解析只读，执行段才认领。
 */
export async function resolveProbePage(
  host: ProbePageHost,
  sessionId: string,
  toolName?: string,
  args?: Record<string, unknown>,
): Promise<Page | undefined> {
  const explicit = resolveExplicitProbePage(host, sessionId, args);
  if (explicit.explicit) return explicit.page;
  const builtin = planProbeBuiltin(host, sessionId, toolName, args);
  if (builtin) {
    const { ref, live, legacyUnboundLive, plan } = builtin;
    if (legacyUnboundLive && live) return live;
    if (plan.kind === "existing") {
      if (plan.reuseBound && live) return live;
      const bound = await host.syncBuiltinPage(
        sessionId,
        ref ?? host.refFor(sessionId),
        plan.target.targetId,
      );
      return livePageOf(bound);
    }
    return undefined;
  }
  const ref = host.pages.get(sessionId);
  const live = livePageOf(ref?.activePage());
  if (live) return live;
  try {
    for (const p of host.context().pages()) {
      if (p.isClosed() || host.pageActionPending?.(p, sessionId)) continue;
      const rec = host.ledger.recordOf(p);
      if (rec?.owner && rec.owner !== sessionId) continue;
      if (host.host.mode === "everyday" && !isBlankPage(p)) continue;
      return p;
    }
  } catch {
    /* 无上下文/连接已断：没有可探测的现有页 */
  }
  return undefined;
}

export interface InspectContextSnapshot {
  page?: Page;
  host: string;
  origin: string;
  hadPage: boolean;
  builtinTargetId?: string;
  builtinTarget?: BuiltinTargetIdentity;
  expectCreateAgent?: boolean;
}

/** 只读快照 inspect 动作将作用的目标页与规范化 origin（不建桶、不建页、不绑定新 tab）。 */
export async function probeInspectContext(
  host: ProbePageHost,
  sessionId: string,
  toolName?: string,
  args?: Record<string, unknown>,
): Promise<InspectContextSnapshot> {
  try {
    const ref = host.pages.get(sessionId);
    const explicit = resolveExplicitProbePage(host, sessionId, args);
    if (explicit.explicit) {
      const page = explicit.page;
      if (!page) return { host: "", origin: "", hadPage: false };
      const url = page.url();
      const meta = ref?.builtinPageMeta.get(page);
      const target: BuiltinTargetIdentity | undefined = meta
        ? {
            epoch: meta.epoch,
            tabId: meta.tabId,
            targetId: meta.targetId,
            owner: meta.owner,
            url,
            origin: originKeyOfUrl(url),
          }
        : undefined;
      return {
        page,
        host: hostnameOfUrl(url),
        origin: originKeyOfUrl(url),
        hadPage: true,
        ...(target ? { builtinTargetId: target.targetId, builtinTarget: target } : {}),
      };
    }
    if (toolName === "code_coverage" && args?.action === "stop") {
      const covPage = livePageOf(ref?.activePageSession()?.coverage?.page ?? ref?.activePage());
      if (!covPage) return { host: "", origin: "", hadPage: false };
      const url = covPage.url();
      let h = "";
      try {
        h = new URL(url).hostname.toLowerCase();
      } catch {
        /* non-url */
      }
      return { page: covPage, host: h, origin: originKeyOfUrl(url), hadPage: true };
    }
    const builtin = planProbeBuiltin(host, sessionId, toolName, args);
    if (builtin) {
      const { live, legacyUnboundLive, plan } = builtin;
      if (legacyUnboundLive && live) {
        const url = live.url();
        return { page: live, host: hostnameOfUrl(url), origin: originKeyOfUrl(url), hadPage: true };
      }
      if (plan.kind === "existing") {
        const page = plan.reuseBound ? live : undefined;
        const url = page ? page.url() : plan.target.url;
        const target: BuiltinTargetIdentity = page
          ? { ...plan.target, url, origin: originKeyOfUrl(url) }
          : plan.target;
        return {
          ...(page ? { page } : {}),
          host: hostnameOfUrl(url),
          origin: target.origin,
          hadPage: true,
          builtinTargetId: target.targetId,
          builtinTarget: target,
        };
      }
      if (plan.kind === "createAgent") {
        return { host: "", origin: "", hadPage: false, expectCreateAgent: true };
      }
      return { host: "", origin: "", hadPage: false };
    }
    const page = livePageOf(ref?.activePage());
    if (page) {
      const url = page.url();
      let h = "";
      try {
        h = new URL(url).hostname.toLowerCase();
      } catch {
        /* non-url */
      }
      return { page, host: h, origin: originKeyOfUrl(url), hadPage: true };
    }
    if (!host.pages.has(sessionId)) {
      const probe = await resolveProbePage(host, sessionId, toolName, args);
      if (probe) {
        const url = probe.url();
        let h = "";
        try {
          h = new URL(url).hostname.toLowerCase();
        } catch {
          /* non-url */
        }
        return { page: probe, host: h, origin: originKeyOfUrl(url), hadPage: true };
      }
    }
    return { host: "", origin: "", hadPage: false };
  } catch {
    return { host: "", origin: "", hadPage: false };
  }
}

/** 审批前 host 归域：只读现有活动页或既有目标元数据；不建桶、不建页、不绑定新 tab。 */
export async function probeContextHost(
  host: ProbePageHost,
  sessionId: string,
  toolName?: string,
  args?: Record<string, unknown>,
): Promise<string> {
  return (await probeInspectContext(host, sessionId, toolName, args)).host;
}

/** 敏感字段探测（对指定页）：取元素属性快照走 isSensitiveTarget，失败不强求。 */
export async function probeSensitiveSelector(page: Page, selector: string): Promise<boolean> {
  try {
    const attrs = await page
      .$eval(selector, (el) => ({
        type: el.getAttribute("type"),
        name: el.getAttribute("name"),
        id: el.getAttribute("id"),
        autocomplete: el.getAttribute("autocomplete"),
        "aria-label": el.getAttribute("aria-label"),
        placeholder: el.getAttribute("placeholder"),
      }))
      .catch(() => null);
    return !!attrs && isSensitiveTarget(attrs);
  } finally {
    // 每次探测都刷新本次 URL 基线；同一 Page 跨导航复用时，不能冻结首次 URL。
    const probeKey = Symbol.for("cs_probe_url");
    Object.defineProperty(page, probeKey, {
      value: page.url(),
      writable: false,
      configurable: true,
    });
  }
}

export type ActiveElementSensitiveState = "sensitive" | "not-sensitive" | "unknown";

/**
 * 三态探测当前聚焦元素（穿透开放 Shadow DOM 与同源 iframe/frame）是否属于敏感输入字段：
 * - `"sensitive"`：聚焦在可编辑敏感控件（password / 支付 / 验证码等）；
 * - `"not-sensitive"`：已确认聚焦在非敏感或不可编辑控件；
 * - `"unknown"`：跨源/不可读 iframe/frame、穿透深度耗尽或探测异常（fail-closed 按敏感处理）。
 */
export async function probeActiveElementSensitiveState(
  page: Page,
): Promise<ActiveElementSensitiveState> {
  const probedUrl = (() => {
    try {
      return page.url();
    } catch {
      return undefined;
    }
  })();
  try {
    const res = await invokePageFn<{
      state: "ok" | "unknown";
      editable?: boolean;
      attrs?: Record<string, string | null>;
    } | null>(
      page,
      `() => {
        let el = document.activeElement;
        let depth = 0;
        const maxDepth = 16;
        for (; depth < maxDepth && el; depth++) {
          if (el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
            continue;
          }
          const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
          if (tag === "IFRAME" || tag === "FRAME") {
            try {
              const doc = el.contentDocument;
              if (!doc || !doc.activeElement) return { state: "unknown" };
              el = doc.activeElement;
              continue;
            } catch {
              return { state: "unknown" };
            }
          }
          break;
        }
        if (depth >= maxDepth) return { state: "unknown" };
        if (!el || typeof el.getAttribute !== "function") return { state: "ok", editable: false };
        const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
        const role = (el.getAttribute("role") || "").toLowerCase();
        const editable =
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          Boolean(el.isContentEditable) ||
          role === "textbox" ||
          role === "searchbox" ||
          role === "spinbutton";
        if (!editable) return { state: "ok", editable: false };
        return {
          state: "ok",
          editable: true,
          attrs: {
            type: el.getAttribute("type"),
            name: el.getAttribute("name"),
            id: el.getAttribute("id"),
            autocomplete: el.getAttribute("autocomplete"),
            "aria-label": el.getAttribute("aria-label"),
            placeholder: el.getAttribute("placeholder"),
          },
        };
      }`,
    ).catch(() => null);
    if (!res || res.state === "unknown") return "unknown";
    if (!res.editable || !res.attrs) return "not-sensitive";
    return isSensitiveTarget(res.attrs) ? "sensitive" : "not-sensitive";
  } finally {
    if (probedUrl !== undefined) {
      try {
        const probeKey = Symbol.for("cs_probe_url");
        Object.defineProperty(page, probeKey, {
          value: probedUrl,
          writable: false,
          configurable: true,
        });
      } catch {
        /* 忽略只读/已关闭页 */
      }
    }
  }
}

/** 布尔版敏感聚焦探测（fail-closed：`"unknown"` 与 `"sensitive"` 一律返回 `true`）。 */
export async function probeActiveElementSensitive(page: Page): Promise<boolean> {
  return (await probeActiveElementSensitiveState(page)) !== "not-sensitive";
}

/** 审批前敏感目标判定所需的宿主面（实际 selector 探测复用宿主只读解析）。 */
export interface ActionSensitiveHost extends ProbePageHost {
  probeSensitive(
    sessionId: string,
    selector: string,
    toolName?: string,
    args?: Record<string, unknown>,
  ): Promise<boolean>;
  probeSensitiveActiveElement?(
    sessionId: string,
    toolName?: string,
    args?: Record<string, unknown>,
  ): Promise<boolean>;
}

/** fill/fill_form/press_key 的审批前敏感目标判定：uid 读现有桶，selector/activeElement 走只读页面探测。 */
export async function probeActionSensitive(
  host: ActionSensitiveHost,
  sessionId: string,
  def: BrowserToolDef,
  args: Record<string, unknown>,
): Promise<boolean> {
  const ref = host.pages.get(sessionId);
  const explicit = resolveExplicitProbePage(host, sessionId, args);
  const targetPs = explicit.explicit
    ? (explicit.page ? ref?.sessionFor(explicit.page) : undefined)
    : ref?.activePageSession();
  if (def.name === "press_key") {
    const rawKeys = typeof args.keys === "string" ? args.keys : "";
    const parsed = rawKeys ? parseKeySequence(rawKeys) : undefined;
    if (!parsed?.ok) return false;
    // 多键混含移焦键与编辑键时直接走审批，杜绝起点非敏感、Tab 后落入密码框的绕过。
    if (isMixedFocusAndMutateKeySequence(parsed.keys)) return true;
    if (!isTextMutatingKeySequence(parsed.keys)) return false;
    if (host.probeSensitiveActiveElement) {
      return host.probeSensitiveActiveElement(sessionId, def.name, args);
    }
    const probePage = explicit.explicit ? explicit.page : ref?.activePage();
    return probePage && !probePage.isClosed() ? probeActiveElementSensitive(probePage) : true;
  }
  if (def.name === "fill") {
    if (typeof args.uid === "number" && targetPs?.sensitiveUids.has(args.uid))
      return true;
    if (
      typeof args.selector === "string" &&
      args.selector &&
      (await host.probeSensitive(sessionId, args.selector, def.name, args))
    )
      return true;
  }
  if (def.name === "fill_form" && Array.isArray(args.fields)) {
    for (const field of args.fields as Array<Record<string, unknown>>) {
      if (
        typeof field?.uid === "number" &&
        targetPs?.sensitiveUids.has(field.uid)
      )
        return true;
      if (
        typeof field?.selector === "string" &&
        field.selector &&
        (await host.probeSensitive(sessionId, field.selector, def.name, args))
      )
        return true;
    }
  }
  return false;
}

/** fill/fill_form 的 selector 列表（uid 走快照敏感集合，不在此列）。 */
export function sensitiveSelectorsOf(
  tool: string,
  args: Record<string, unknown>,
): string[] {
  const selectors: string[] = [];
  if (tool === "fill") {
    if (typeof args.selector === "string" && args.selector)
      selectors.push(args.selector);
  } else if (tool === "fill_form" && Array.isArray(args.fields)) {
    for (const field of args.fields as Array<Record<string, unknown>>) {
      if (typeof field?.selector === "string" && field.selector)
        selectors.push(field.selector);
    }
  }
  return selectors;
}

/**
 * 执行段防御（fail-closed）：真正写值前用实际 page 复核 selector。审批前的
 * 探测可能因会话尚无桶/页面尚未认领而漏判；命中敏感且本次未经敏感审批
 * （`sensitiveApproved`）时返回内部信号文案，调用方在任何写动作之前抛出。
 */
export async function sensitiveWriteBlocked(
  page: Page,
  tool: string,
  args: Record<string, unknown>,
  sensitiveApproved: boolean,
): Promise<string | undefined> {
  if (sensitiveApproved) return undefined;
  for (const selector of sensitiveSelectorsOf(tool, args)) {
    if (await probeSensitiveSelector(page, selector))
      return L(
        "敏感字段（password/支付）需要审批（可按该源站本会话授权）：本次未获敏感审批，已拒绝写入",
        "Sensitive fields (password/payment) require approval (can be granted per origin for this session): write rejected without sensitive approval",
      );
  }
  return undefined;
}
