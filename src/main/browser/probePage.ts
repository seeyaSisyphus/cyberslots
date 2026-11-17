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

import { livePageOf } from "./actionScope";
import { isBuiltinHost, selectBuiltinActionTarget, type BrowserHostLike } from "./hostTypes";
import type { PageLedger } from "./pageIdentity";
import type { PageRef } from "./pageRef";
import { isSensitiveTarget, type BrowserToolDef } from "./policy";
import { isBlankPage, originKeyOfUrl } from "./snapshotWire";
export { originKeyOfUrl };

/** `BrowserService` 的结构注入面（只列本模块用到的成员）。 */
export interface ProbePageHost {
  readonly host: BrowserHostLike;
  readonly pages: Map<string, PageRef>;
  readonly ledger: PageLedger;
  refFor(sessionId: string): PageRef;
  context(): { pages(): Page[] };
  syncBuiltinPage(
    sessionId: string,
    ref: PageRef,
    targetId: string,
  ): Promise<Page | undefined>;
  /** 可选写屏障：审批探测不得选中仍在旧动作收口的页面。 */
  pageActionPending?(page: Page, exceptSessionId?: string): boolean;
}

/** 与 sessionPage 同源：面板隐藏且绑定的是用户 tab 时，实际动作会切到 agent 后台页。 */
function hiddenBuiltinUserPage(host: ProbePageHost, sessionId: string, page: Page): boolean {
  if (!isBuiltinHost(host.host) || host.host.agentViewReady(sessionId)) return false;
  return host.pages.get(sessionId)?.builtinPageMeta.get(page)?.owner === "user";
}

/**
 * 审批前只读解析「将要使用的现有页」：绝不 claim / newPage / 新建 tab。
 * - builtin：`agentListTabs` 的 active/first target → `syncBuiltinPage`（只绑定已有 tab）；
 * - managed/everyday：`context().pages()` 首个未认领页（everyday 只认空白页）。
 * 这是 C6「审批路径不建页」与敏感探测的共同前提：解析只读，执行段才认领。
 */
export async function resolveProbePage(
  host: ProbePageHost,
  sessionId: string,
): Promise<Page | undefined> {
  const ref = host.pages.get(sessionId);
  const live = livePageOf(ref?.page);
  if (live && !hiddenBuiltinUserPage(host, sessionId, live)) return live;
  if (isBuiltinHost(host.host)) {
    const target = selectBuiltinActionTarget(host.host, sessionId);
    if (!target) return undefined;
    const bound = await host.syncBuiltinPage(
      sessionId,
      ref ?? host.refFor(sessionId),
      target.targetId,
    );
    return livePageOf(bound);
  }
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
    if (toolName === "code_coverage" && args?.action === "stop") {
      const covPage = livePageOf(ref?.coverage?.page ?? ref?.page);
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
    const page = livePageOf(ref?.page);
    if (page && !hiddenBuiltinUserPage(host, sessionId, page)) {
      const url = page.url();
      let h = "";
      try {
        h = new URL(url).hostname.toLowerCase();
      } catch {
        /* non-url */
      }
      return { page, host: h, origin: originKeyOfUrl(url), hadPage: true };
    }
    if (isBuiltinHost(host.host)) {
      const target = selectBuiltinActionTarget(host.host, sessionId);
      if (!target) return { host: "", origin: "", hadPage: false };
      let h = "";
      try {
        h = new URL(target.url).hostname.toLowerCase();
      } catch {
        /* non-url */
      }
      return {
        host: h,
        origin: originKeyOfUrl(target.url),
        hadPage: true,
        builtinTargetId: target.targetId,
      };
    }
    if (!host.pages.has(sessionId)) {
      const probe = await resolveProbePage(host, sessionId);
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
): Promise<string> {
  return (await probeInspectContext(host, sessionId)).host;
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

/** 审批前敏感目标判定所需的宿主面（实际 selector 探测复用宿主只读解析）。 */
export interface ActionSensitiveHost extends ProbePageHost {
  probeSensitive(sessionId: string, selector: string): Promise<boolean>;
}

/** fill/fill_form 的审批前敏感目标判定：uid 读现有桶，selector 走只读页面探测。 */
export async function probeActionSensitive(
  host: ActionSensitiveHost,
  sessionId: string,
  def: BrowserToolDef,
  args: Record<string, unknown>,
): Promise<boolean> {
  const ref = host.pages.get(sessionId);
  if (def.name === "fill") {
    if (typeof args.uid === "number" && ref?.sensitiveUids.has(args.uid))
      return true;
    if (
      typeof args.selector === "string" &&
      args.selector &&
      (await host.probeSensitive(sessionId, args.selector))
    )
      return true;
  }
  if (def.name === "fill_form" && Array.isArray(args.fields)) {
    for (const field of args.fields as Array<Record<string, unknown>>) {
      if (
        typeof field?.uid === "number" &&
        ref?.sensitiveUids.has(field.uid)
      )
        return true;
      if (
        typeof field?.selector === "string" &&
        field.selector &&
        (await host.probeSensitive(sessionId, field.selector))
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

/** 仅在执行页上发现未审批敏感写入时抛出；由 execute 在锁外转成审批。 */
export class SensitiveWriteApprovalRequired extends Error {
  override readonly name = "SensitiveWriteApprovalRequired";

  constructor(
    readonly page: Page,
    readonly url: string,
  ) {
    super("敏感字段（password/支付）必须逐次审批：本次未获敏感审批，已拒绝写入");
  }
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
      return "敏感字段（password/支付）必须逐次审批：本次未获敏感审批，已拒绝写入";
  }
  return undefined;
}
