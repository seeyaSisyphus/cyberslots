/**
 * browserDomTools —— 从 BrowserService 拆出的 DOM / AX 快照与元素定位交互实现
 * （snapshot、降级探针、AX 归并、uid/selector 点击与填值、截图像素坐标归一化）。
 */

import type { CDPSession, Page } from "playwright-core";

import { log } from "../log/logger";
import { withTimeout } from "../util/async";
import type { PageRef } from "./pageRef";
import { BUDGET, truncate } from "./policy";
import {
  ATTR_WHITELIST,
  isPasswordField,
  renderSnapshot,
  type SnapNode,
} from "./snapshot";
import {
  axValueText,
  collectDomInfo,
  collectFrameLoaders,
  loaderSignature,
  numArg,
  type AxNodeWire,
  type DomInfoEntry,
  type DomNodeWire,
  type FrameTreeWire,
} from "./snapshotWire";

/** snapshot 单次 CDP 采集（AX 树 / FrameTree / DOM.getDocument）的硬预算。 */
export const SNAPSHOT_COLLECT_TIMEOUT_MS = 10_000;
/** 内置模式：逐页 Target.getTargetInfo 探测与降级探针的单候选预算。 */
export const BUILTIN_CDP_PROBE_TIMEOUT_MS = 1_000;

export interface BrowserDomHost {
  getPageCdp: (ref: PageRef, page: Page) => Promise<CDPSession>;
  refreshPageInfo: (ref: PageRef, page: Page) => Promise<void>;
}

interface FillDomElement {
  tagName?: string;
  getAttribute?: (name: string) => string | null;
  focus: () => void;
  value?: string;
  checked?: boolean;
  isContentEditable?: boolean;
  textContent: string | null;
  dispatchEvent: (event: Event) => boolean;
}

/**
 * 采集完整可访问性树并结合 DOM password/loader 元数据渲染 UID 快照。
 * 换页时清空 uid 注册表与 DOM 缓存，避免跨文档 UID 错配。
 */
export async function buildBrowserSnapshot(
  host: BrowserDomHost,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
): Promise<string> {
  if (ref.snapPage !== page) {
    ref.uidRegistry.clear();
    ref.lastSnapshotText = undefined;
    ref.domInfo = undefined;
    ref.domInfoLoaders = undefined;
    ref.sensitiveUids.clear();
  }
  ref.snapPage = page;
  const cdp = await host.getPageCdp(ref, page);
  const [axRes, frameRes] = (await withTimeout(
    Promise.all([
      cdp.send("Accessibility.getFullAXTree"),
      cdp.send("Page.getFrameTree"),
    ]),
    SNAPSHOT_COLLECT_TIMEOUT_MS,
    "快照 CDP 采集超时（AX 树/FrameTree 10s 未返回）",
  )) as [{ nodes: AxNodeWire[] }, { frameTree: FrameTreeWire }];

  const loaderByFrame = collectFrameLoaders(frameRes.frameTree);
  const signature = loaderSignature(loaderByFrame);
  const cacheHit =
    ref.domInfo !== undefined &&
    ref.domInfoLoaders === signature &&
    !axRes.nodes.some(
      (n) =>
        n.backendDOMNodeId !== undefined &&
        !ref.domInfo!.has(n.backendDOMNodeId),
    );
  let domInfo: Map<number, DomInfoEntry>;
  if (cacheHit) {
    domInfo = ref.domInfo!;
  } else {
    const docRes = (await withTimeout(
      cdp.send("DOM.getDocument", {
        depth: -1,
        pierce: true,
      }),
      SNAPSHOT_COLLECT_TIMEOUT_MS,
      "快照 CDP 采集超时（DOM.getDocument 10s 未返回）",
    )) as { root: DomNodeWire };
    domInfo = new Map<number, DomInfoEntry>();
    collectDomInfo(
      docRes.root,
      frameRes.frameTree.frame.loaderId,
      loaderByFrame,
      domInfo,
    );
    ref.domInfo = domInfo;
    ref.domInfoLoaders = signature;
  }

  const byId = new Map(axRes.nodes.map((n) => [n.nodeId, n]));
  const isChild = new Set<string>();
  for (const n of axRes.nodes)
    for (const c of n.childIds ?? []) isChild.add(c);
  const roots = axRes.nodes
    .filter((n) => !isChild.has(n.nodeId))
    .flatMap((n) => axToSnapNodes(n, byId, domInfo));

  const seen = new Set<string>();
  ref.sensitiveUids.clear();
  const assignAll = (nodes: SnapNode[]): void => {
    for (const n of nodes) {
      if (n.key) {
        seen.add(n.key);
        const uid = ref.uidRegistry.getOrAssign(n.key);
        if (n.sensitive) ref.sensitiveUids.add(uid);
      }
      assignAll(n.children);
    }
  };
  assignAll(roots);
  ref.uidRegistry.prune(seen);

  const rendered = renderSnapshot(roots, ref.uidRegistry, {
    depth: typeof args.depth === "number" ? args.depth : undefined,
    targetUid: typeof args.target === "number" ? args.target : undefined,
    interestingOnly: args.interestingOnly !== false,
    maxChars: BUDGET.snapshotMaxChars,
    valueMaxChars: BUDGET.snapshotValueMaxChars,
  });
  await host.refreshPageInfo(ref, page);
  const header = `# url: ${ref.pageUrl ?? page.url()}\n# title: ${ref.pageTitle ?? ""}`;
  const text = `${header}\n${rendered.text}`;
  ref.lastSnapshotText = text;
  return text;
}

/**
 * snapshot 降级链：CDP 采集失败或超时时依次回退到最近一次成功快照或轻量页面探针。
 */
export async function snapshotResilientImpl(
  buildSnap: (ref: PageRef, page: Page, args: Record<string, unknown>) => Promise<string>,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
): Promise<string> {
  try {
    return await buildSnap(ref, page, args);
  } catch (err) {
    const msg = truncate(err instanceof Error ? err.message : String(err), 120);
    log.warn("browser", "snapshot 采集失败，走降级链", {
      sessionId,
      stale: ref.lastSnapshotText !== undefined,
      error: msg,
    });
    if (ref.lastSnapshotText)
      return (
        `# page_info: 快照采集失败（${msg}）；以下为最近一次成功快照，可能已过期（stale），` +
        `uid 回指可能失效（操作失败时请稍后重试 snapshot）：\n${ref.lastSnapshotText}`
      );
    try {
      const st = (await withTimeout(
        page.evaluate(
          `(() => ({ url: location.href, title: document.title, readyState: document.readyState }))()`,
        ),
        BUILTIN_CDP_PROBE_TIMEOUT_MS,
        "降级探针超时",
      )) as { url?: unknown; title?: unknown; readyState?: unknown };
      return (
        `# page_info: 快照不可用（采集失败：${msg}），这是降级状态 —— 仅页面结构信息，无 uid 树：\n` +
        `# url: ${typeof st?.url === "string" ? st.url : page.url()}\n` +
        `# title: ${typeof st?.title === "string" ? st.title : ""}\n` +
        `# readyState: ${typeof st?.readyState === "string" ? st.readyState : "unknown"}\n` +
        `请稍后重试 snapshot，或用 take_screenshot 查看页面。`
      );
    } catch {
      return (
        `# page_info: 快照不可用（采集失败：${msg}），页面状态探针亦失败（页面可能已关闭或正在导航）。` +
        `请稍后重试 snapshot；持续失败可 navigate_page 重载页面。`
      );
    }
  }
}

/** 将 AX 节点递归映射为 SnapNode（ignored 节点提升子节点、password 字段值剥离）。 */
export function axToSnapNodes(
  node: AxNodeWire,
  byId: Map<string, AxNodeWire>,
  domInfo: Map<number, DomInfoEntry>,
): SnapNode[] {
  const children = (node.childIds ?? [])
    .map((id) => byId.get(id))
    .filter((c): c is AxNodeWire => !!c)
    .flatMap((c) => axToSnapNodes(c, byId, domInfo));
  if (node.ignored) return children;

  const props: Record<string, unknown> = {};
  for (const p of node.properties ?? []) props[p.name] = p.value?.value;
  const backend = node.backendDOMNodeId;
  const info = backend !== undefined ? domInfo.get(backend) : undefined;
  const attrs: SnapNode["attrs"] = {};
  for (const [k, v] of Object.entries(props)) {
    if (!ATTR_WHITELIST.has(k)) continue;
    if (
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "boolean"
    )
      attrs[k] = v;
  }
  const rawValue = node.value?.value;
  const sensitive = isPasswordField(
    info?.password ? "password" : undefined,
    props.protected,
  );
  const value = sensitive
    ? undefined
    : rawValue === undefined || rawValue === null
      ? undefined
      : String(rawValue);
  return [
    {
      key:
        backend !== undefined && info?.loaderId
          ? `${info.loaderId}_${backend}`
          : undefined,
      role: axValueText(node.role),
      name: axValueText(node.name),
      value,
      sensitive,
      attrs,
      children,
    },
  ];
}

/** 将快照 uid 解析为当前 CDP 文档的 Runtime objectId。 */
export async function resolveUidObjectId(
  ref: PageRef,
  cdp: CDPSession,
  uid: number,
): Promise<string> {
  const key = ref.uidRegistry.resolve(uid);
  if (!key)
    throw new Error(
      `uid=${uid} 不存在（尚未 snapshot 或已清理），请先调用 snapshot`,
    );
  const backendNodeId = Number(key.slice(key.lastIndexOf("_") + 1));
  const { object } = await cdp.send("DOM.resolveNode", { backendNodeId });
  if (!object?.objectId) throw new Error("no objectId");
  return object.objectId;
}

/** 页面坐标归一：默认把最近截图像素坐标换算回 CSS 视口，space='css' 原样返回。 */
export function pointerCoordsImpl(
  ref: PageRef,
  args: Record<string, unknown>,
): { x: number; y: number } {
  const x = numArg(args.x, 0);
  const y = numArg(args.y, 0);
  if (args.space === "css" || !ref.shotScale) return { x, y };
  const sc = ref.shotScale;
  return { x: (x * sc.cssW) / sc.shotW, y: (y * sc.cssH) / sc.shotH };
}

/** 通过 uid 获取元素视口中心矩形（hover 用）。 */
export async function rectBrowserByUid(
  host: Pick<BrowserDomHost, "getPageCdp">,
  ref: PageRef,
  page: Page,
  uid: number,
): Promise<{ x: number; y: number; width: number; height: number } | undefined> {
  const cdp = await host.getPageCdp(ref, page);
  let objectId: string | undefined;
  try {
    objectId = await resolveUidObjectId(ref, cdp, uid);
    const res = (await cdp.send("Runtime.callFunctionOn", {
      objectId,
      returnByValue: true,
      functionDeclaration: `function(){
          this.scrollIntoView({block:'center',inline:'center'});
          const r = this.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }`,
    })) as {
      result?: {
        value?: { x?: number; y?: number; width?: number; height?: number };
      };
    };
    const v = res.result?.value;
    if (v && typeof v.x === "number" && typeof v.y === "number") {
      return { x: v.x, y: v.y, width: v.width ?? 0, height: v.height ?? 0 };
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (objectId)
      await cdp
        .send("Runtime.releaseObject", { objectId })
        .catch(() => undefined);
  }
}

/** 通过 uid 点击元素（scrollIntoView + click）；失效时返回引导文案。 */
export async function clickBrowserUid(
  host: Pick<BrowserDomHost, "getPageCdp">,
  ref: PageRef,
  page: Page,
  uid: number,
): Promise<string | undefined> {
  const cdp = await host.getPageCdp(ref, page);
  let objectId: string | undefined;
  try {
    objectId = await resolveUidObjectId(ref, cdp, uid);
    await cdp.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration:
        'function(){this.scrollIntoView({block:"center",inline:"center"});this.click();}',
    });
    return undefined;
  } catch {
    return `uid=${uid} 元素已失效（页面已变化或快照过期），请重新调用 snapshot 获取最新 uid`;
  } finally {
    if (objectId)
      await cdp
        .send("Runtime.releaseObject", { objectId })
        .catch(() => undefined);
  }
}

/** 通过 uid 向控件填值（原生 setter + input/change 事件）；失效或控件不支持时返回引导文案。 */
export async function fillBrowserUid(
  host: Pick<BrowserDomHost, "getPageCdp">,
  ref: PageRef,
  page: Page,
  uid: number,
  value: string,
): Promise<string | undefined> {
  const cdp = await host.getPageCdp(ref, page);
  let objectId: string | undefined;
  try {
    objectId = await resolveUidObjectId(ref, cdp, uid);
    const res = (await cdp.send("Runtime.callFunctionOn", {
      objectId,
      arguments: [{ value }],
      functionDeclaration: `function(v){
          const el = this;
          el.scrollIntoView({block:'center',inline:'center'});
          const tag = el.tagName ? el.tagName.toLowerCase() : '';
          const type = el.getAttribute ? (el.getAttribute('type') || '').toLowerCase() : '';
          const setTextLike = () => {
            if (tag === 'input' || tag === 'textarea') {
              el.focus();
              const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
              setter.call(el, v);
            } else if (el.isContentEditable) {
              el.focus();
              el.textContent = v;
            } else if ('value' in el) {
              el.value = v;
            }
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
          };
          if (tag === 'select') {
            const before = el.value;
            el.value = v;
            el.dispatchEvent(new Event('change', {bubbles: true}));
            return { ok: true, before, after: el.value };
          }
          if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
            const checked = v === true || v === 'true' || v === 'checked' || v === '1' || v === 1;
            el.checked = !!checked;
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
            return { ok: true, checked: el.checked };
          }
          if (tag === 'input' && type === 'file') {
            return { ok: false, reason: 'file input requires upload_file tool' };
          }
          setTextLike();
          return { ok: true };
        }`,
    })) as { result?: { value?: { ok?: boolean; reason?: string } } };
    if (res.result?.value?.ok === false) {
      return `uid=${uid} 填值失败：${res.result.value.reason ?? "不支持的控件"}`;
    }
    return undefined;
  } catch {
    return `uid=${uid} 元素已失效（页面已变化或快照过期），请重新调用 snapshot 获取最新 uid`;
  } finally {
    if (objectId)
      await cdp
        .send("Runtime.releaseObject", { objectId })
        .catch(() => undefined);
  }
}

/** 通过 CSS selector 向表单控件填值/勾选/选择。 */
export async function fillBrowserSelector(
  page: Page,
  selector: string,
  value: string,
): Promise<string | undefined> {
  try {
    const outcome = await page.$eval(
      selector,
      (rawEl, v: string) => {
        const el = rawEl as unknown as FillDomElement;
        const tag = el.tagName ? el.tagName.toLowerCase() : "";
        const type = el.getAttribute
          ? (el.getAttribute("type") || "").toLowerCase()
          : "";
        const setTextLike = () => {
          if (tag === "input" || tag === "textarea") {
            el.focus();
            el.value = v;
          } else if (el.isContentEditable) {
            el.focus();
            el.textContent = v;
          } else if ("value" in el) {
            el.value = v;
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        };
        if (tag === "select") {
          el.value = v;
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, applied: el.value === v };
        }
        if (tag === "input" && (type === "checkbox" || type === "radio")) {
          const checked = v === "true" || v === "checked" || v === "1";
          el.checked = checked;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, applied: el.checked === checked };
        }
        if (tag === "input" && type === "file") {
          return {
            ok: false,
            reason: "file input requires upload_file tool",
          };
        }
        setTextLike();
        return { ok: true };
      },
      value,
    );
    if (outcome && outcome.ok === false)
      return `${selector}：${String(outcome.reason ?? "不支持的控件")}`;
    return undefined;
  } catch (err) {
    return `${selector}：${err instanceof Error ? err.message : String(err)}`;
  }
}

/** includeSnapshot=true 时在动作回执后追加最新快照，采集失败则回退原回执。 */
export async function maybeAppendBrowserSnapshot(
  buildSnap: (ref: PageRef, page: Page, args: Record<string, unknown>) => Promise<string>,
  ref: PageRef,
  page: Page,
  base: string,
  args: Record<string, unknown>,
): Promise<string> {
  if (args.includeSnapshot !== true) return base;
  try {
    return `${base}\n\n${await buildSnap(ref, page, {})}`;
  } catch {
    return base;
  }
}
