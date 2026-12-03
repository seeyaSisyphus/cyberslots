/**
 * browserDomTools —— 从 BrowserService 拆出的 DOM / AX 快照与元素定位交互实现
 * （snapshot、降级探针、AX 归并、uid/selector 点击与填值、截图像素坐标归一化）。
 */

import type { CDPSession, Frame, Page } from "playwright-core";

import { L, truncateMain } from "../i18n";
import { log } from "../log/logger";
import { withTimeout } from "../util/async";
import { maskSensitiveInlineText, redactTextUrls, redactUrlForTool } from "../util/urlRedact";
import { computeSnapshotDiff, isIncludeSnapshotRequested } from "./actionDeltaHeader";
import { BUDGET } from "./budget";
import { invokePageFn } from "./pageEval";
import type { PageRef } from "./pageRef";
import { clearSnapshotCaches } from "./pageRuntime";
import {
  ATTR_WHITELIST,
  findSubtreeByUid,
  isPasswordField,
  renderSnapshot,
  type SnapNode,
  type SnapNodeBox,
} from "./snapshot";
import {
  axValueText,
  collectDomInfo,
  collectFrameLoaders,
  collectFrameParents,
  isPasswordDomNode,
  loaderSignature,
  numArg,
  type AxNodeWire,
  type DomInfoEntry,
  type DomNodeWire,
  type FrameTreeWire,
} from "./snapshotWire";

export class SnapshotTargetStaleError extends Error {
  constructor(
    readonly requestedUid: number,
    message: string,
  ) {
    super(message);
    this.name = "SnapshotTargetStaleError";
  }
}

/** snapshot 单次 CDP 采集（AX 树 / FrameTree / DOM.getDocument）的硬预算。 */
export const SNAPSHOT_COLLECT_TIMEOUT_MS = 10_000;
/** 内置模式：逐页 Target.getTargetInfo 探测与降级探针的单候选预算。 */
export const BUILTIN_CDP_PROBE_TIMEOUT_MS = 1_000;

export interface BrowserDomHost {
  getPageCdp: (ref: PageRef, page: Page) => Promise<CDPSession>;
  refreshPageInfo: (ref: PageRef, page: Page) => Promise<void>;
  resolvePageMarkers?: (
    ref: PageRef,
    page: Page,
  ) => Promise<{ pickedKeys?: Set<string>; annotatedKeys?: Set<string> } | undefined>;
}

/** 解析 `${loaderId}_${backendNodeId}` 或跨帧 `${frameId}@${loaderId}_${backendNodeId}`。 */
export function parseUidKey(key: string): {
  frameId?: string;
  loaderId: string;
  backendNodeId: number;
} {
  const sep = key.lastIndexOf("_");
  const prefix = sep >= 0 ? key.slice(0, sep) : "";
  const backendNodeId = Number(sep >= 0 ? key.slice(sep + 1) : key);
  const at = prefix.indexOf("@");
  if (at >= 0) {
    return {
      frameId: prefix.slice(0, at) || undefined,
      loaderId: prefix.slice(at + 1),
      backendNodeId,
    };
  }
  return { loaderId: prefix, backendNodeId };
}

function quadToRect(quad: number[]): { x: number; y: number; width: number; height: number } | undefined {
  if (!Array.isArray(quad) || quad.length < 8) return undefined;
  const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
  const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  if (![minX, minY, maxX, maxY].every(Number.isFinite)) return undefined;
  return { x: minX, y: minY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) };
}

async function resolveFrameChainOffset(
  cdp: CDPSession,
  frameParents: Map<string, string>,
  frameId: string | undefined,
  cache = new Map<string, { ox: number; oy: number }>(),
): Promise<{ ox: number; oy: number }> {
  if (!frameId || !frameParents.has(frameId)) return { ox: 0, oy: 0 };
  const cached = cache.get(frameId);
  if (cached) return cached;
  let ox = 0;
  let oy = 0;
  let cur: string | undefined = frameId;
  let guard = 0;
  while (cur && frameParents.has(cur) && guard++ < 8) {
    try {
      const owner = (await cdp.send("DOM.getFrameOwner", { frameId: cur })) as {
        backendNodeId?: number;
      };
      if (typeof owner?.backendNodeId === "number") {
        const box = (await cdp.send("DOM.getBoxModel", {
          backendNodeId: owner.backendNodeId,
        })) as { model?: { content?: number[] } };
        const rect = box?.model?.content ? quadToRect(box.model.content) : undefined;
        if (rect) {
          ox += rect.x;
          oy += rect.y;
        }
      }
    } catch {
      break;
    }
    cur = frameParents.get(cur);
  }
  const out = { ox, oy };
  cache.set(frameId, out);
  return out;
}

interface FillDomElement {
  tagName?: string;
  getAttribute?: (name: string) => string | null;
  focus: () => void;
  value?: string;
  checked?: boolean;
  isContentEditable?: boolean;
  textContent: string | null;
  options?: ArrayLike<{
    value: string;
    label?: string;
    textContent: string | null;
    disabled?: boolean;
  }>;
  dispatchEvent: (event: Event) => boolean;
}

const SINGLE_FRAME_SENSITIVE_ROLES = new Set(["textbox", "searchbox", "combobox"]);

/**
 * 采集完整可访问性树并结合 DOM password/loader 元数据渲染 UID 快照。
 * 换页时清空 uid 注册表与 DOM 缓存，避免跨文档 UID 错配。
 * 单帧场景跳过全树 DOM.getDocument(depth:-1)，仅对缺失 textbox 增量查 DOM.describeNode。
 */
export async function buildBrowserSnapshot(
  host: BrowserDomHost,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
): Promise<string> {
  if (ref.snapPage !== page) {
    clearSnapshotCaches(ref);
  }
  ref.snapPage = page;
  const cdp = await host.getPageCdp(ref, page);
  const [axRes, frameRes] = (await withTimeout(
    Promise.all([
      cdp.send("Accessibility.getFullAXTree"),
      cdp.send("Page.getFrameTree"),
    ]),
    SNAPSHOT_COLLECT_TIMEOUT_MS,
    L(
      "快照 CDP 采集超时（AX 树/FrameTree 10s 未返回）",
      "Snapshot CDP collection timed out (AX tree / FrameTree did not return within 10s)",
    ),
  )) as [{ nodes: AxNodeWire[] }, { frameTree: FrameTreeWire }];

  const loaderByFrame = collectFrameLoaders(frameRes.frameTree);
  const frameParents = collectFrameParents(frameRes.frameTree);
  const mainFrameId = frameRes.frameTree.frame.id;
  const mainLoaderId = frameRes.frameTree.frame.loaderId;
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
  } else if (loaderByFrame.size <= 1) {
    domInfo = new Map<number, DomInfoEntry>(
      ref.domInfoLoaders === signature && ref.domInfo ? ref.domInfo : undefined,
    );
    const probeIds: number[] = [];
    for (const n of axRes.nodes) {
      const bid = n.backendDOMNodeId;
      if (bid === undefined || domInfo.has(bid)) continue;
      const role = axValueText(n.role);
      const isProtected = n.properties?.some(
        (p) => p.name === "protected" && p.value?.value === true,
      );
      if (SINGLE_FRAME_SENSITIVE_ROLES.has(role) && !isProtected) {
        probeIds.push(bid);
      } else {
        domInfo.set(bid, { loaderId: mainLoaderId, frameId: mainFrameId, password: false });
      }
    }
    const BATCH = 8;
    for (let i = 0; i < probeIds.length; i += BATCH) {
      const slice = probeIds.slice(i, i + BATCH);
      const results = await Promise.all(
        slice.map((backendNodeId) =>
          cdp
            .send("DOM.describeNode", { backendNodeId })
            .then((res) => ({
              backendNodeId,
              password: isPasswordDomNode((res as { node?: { nodeName?: string; attributes?: string[] } })?.node),
            }))
            .catch(() => ({ backendNodeId, password: false })),
        ),
      );
      for (const r of results) {
        domInfo.set(r.backendNodeId, {
          loaderId: mainLoaderId,
          frameId: mainFrameId,
          password: r.password,
        });
      }
    }
    ref.domInfo = domInfo;
    ref.domInfoLoaders = signature;
  } else {
    const docRes = (await withTimeout(
      cdp.send("DOM.getDocument", {
        depth: -1,
        pierce: true,
      }),
      SNAPSHOT_COLLECT_TIMEOUT_MS,
      L(
        "快照 CDP 采集超时（DOM.getDocument 10s 未返回）",
        "Snapshot CDP collection timed out (DOM.getDocument did not return within 10s)",
      ),
    )) as { root: DomNodeWire };
    domInfo = new Map<number, DomInfoEntry>();
    collectDomInfo(
      docRes.root,
      mainLoaderId,
      loaderByFrame,
      domInfo,
      mainFrameId,
    );
    ref.domInfo = domInfo;
    ref.domInfoLoaders = signature;
  }

  const markers = await host.resolvePageMarkers?.(ref, page).catch(() => undefined);
  const byId = new Map(axRes.nodes.map((n) => [n.nodeId, n]));
  const isChild = new Set<string>();
  for (const n of axRes.nodes)
    for (const c of n.childIds ?? []) isChild.add(c);
  const roots = axRes.nodes
    .filter((n) => !isChild.has(n.nodeId))
    .flatMap((n) => axToSnapNodes(n, byId, domInfo, mainFrameId, markers));

  const targetUid = typeof args.target === "number" ? args.target : undefined;
  if (targetUid !== undefined && !findSubtreeByUid(roots, ref.uidRegistry, targetUid)) {
    throw new SnapshotTargetStaleError(
      targetUid,
      `page_info: target uid=${targetUid} is stale (page changed); take a fresh snapshot.`,
    );
  }

  const seen = new Set<string>();
  ref.sensitiveUids.clear();
  const nodesByUid = new Map<number, SnapNode>();
  const assignAll = (nodes: SnapNode[]): void => {
    for (const n of nodes) {
      if (n.key) {
        seen.add(n.key);
        const uid = ref.uidRegistry.getOrAssign(n.key);
        nodesByUid.set(uid, n);
        if (n.sensitive) ref.sensitiveUids.add(uid);
      }
      assignAll(n.children);
    }
  };
  assignAll(roots);
  ref.uidRegistry.prune(seen);

  let targetSubtreeUids: Set<number> | undefined;
  if (targetUid !== undefined) {
    const sub = findSubtreeByUid(roots, ref.uidRegistry, targetUid);
    if (sub) {
      targetSubtreeUids = new Set<number>();
      const collectSubtree = (node: SnapNode): void => {
        if (node.key) targetSubtreeUids!.add(ref.uidRegistry.getOrAssign(node.key));
        for (const child of node.children) collectSubtree(child);
      };
      collectSubtree(sub);
    }
  }

  const showBoxes = args.boxes === true;
  if (showBoxes) {
    const vp = (await page
      .evaluate("({ w: window.innerWidth || 0, h: window.innerHeight || 0 })")
      .catch(() => ({ w: 0, h: 0 }))) as { w?: number; h?: number };
    const vw = typeof vp?.w === "number" ? vp.w : 0;
    const vh = typeof vp?.h === "number" ? vp.h : 0;
    const boxMap = new Map<
      number,
      { x: number; y: number; width: number; height: number; role?: string; name?: string }
    >();
    const offsetCache = new Map<string, { ox: number; oy: number }>();
    const candidates = [...nodesByUid.entries()]
      .filter(([uid, n]) => (!n.role || n.role !== "RootWebArea") && (!targetSubtreeUids || targetSubtreeUids.has(uid)))
      .slice(0, 250);
    const BATCH = 16;
    for (let i = 0; i < candidates.length; i += BATCH) {
      const slice = candidates.slice(i, i + BATCH);
      await Promise.all(
        slice.map(async ([uid, node]) => {
          if (!node.key) return;
          const parsed = parseUidKey(node.key);
          if (!Number.isInteger(parsed.backendNodeId) || parsed.backendNodeId <= 0) return;
          try {
            const boxRes = (await cdp.send("DOM.getBoxModel", {
              backendNodeId: parsed.backendNodeId,
            })) as { model?: { content?: number[] } };
            const rect = boxRes?.model?.content ? quadToRect(boxRes.model.content) : undefined;
            if (!rect) return;
            const fOff =
              parsed.frameId && parsed.frameId !== mainFrameId
                ? await resolveFrameChainOffset(cdp, frameParents, parsed.frameId, offsetCache)
                : { ox: 0, oy: 0 };
            const x = rect.x + fOff.ox;
            const y = rect.y + fOff.oy;
            const offscreen =
              vw > 0 && vh > 0 && (x + rect.width <= 0 || y + rect.height <= 0 || x >= vw || y >= vh);
            const snapBox: SnapNodeBox = {
              x,
              y,
              width: rect.width,
              height: rect.height,
              ...(offscreen ? { offscreen: true } : {}),
            };
            node.box = snapBox;
            boxMap.set(uid, {
              x: snapBox.x,
              y: snapBox.y,
              width: snapBox.width,
              height: snapBox.height,
              role: node.role,
              name: node.name,
            });
          } catch {
            /* detached/non-layout node: ignore */
          }
        }),
      );
    }
    ref.lastSnapshotBoxes = boxMap;
  } else {
    ref.lastSnapshotBoxes = undefined;
  }

  const offset =
    typeof args.offset === "number" && Number.isFinite(args.offset) && args.offset >= 0
      ? Math.floor(args.offset)
      : 0;
  const maxChars =
    typeof args.maxChars === "number" && Number.isFinite(args.maxChars)
      ? Math.max(
          BUDGET.snapshotMaxCharsMin,
          Math.min(BUDGET.snapshotMaxCharsCeiling, Math.floor(args.maxChars)),
        )
      : BUDGET.snapshotMaxChars;
  const rendered = renderSnapshot(roots, ref.uidRegistry, {
    depth: typeof args.depth === "number" ? args.depth : undefined,
    targetUid: typeof args.target === "number" ? args.target : undefined,
    interestingOnly: args.interestingOnly !== false,
    showBoxes,
    maxChars,
    valueMaxChars: BUDGET.snapshotValueMaxChars,
    offset,
    fullMaxChars: BUDGET.snapshotFullIndexMaxChars,
  });
  if (rendered.staleTargetUid !== undefined) {
    throw new SnapshotTargetStaleError(rendered.staleTargetUid, rendered.text);
  }
  await host.refreshPageInfo(ref, page);
  const safeSnapUrl = redactUrlForTool(ref.pageUrl ?? page.url());
  const safeSnapTitle = maskSensitiveInlineText(redactTextUrls(ref.pageTitle ?? "", "full"));
  const baseHeader = `# url: ${safeSnapUrl}\n# title: ${safeSnapTitle}`;
  const pageMeta =
    rendered.truncated || offset > 0
      ? `\n# lines: ${rendered.startLine}-${rendered.endLine}/${rendered.totalLines}` +
        (rendered.nextOffset !== undefined
          ? ` (nextOffset=${rendered.nextOffset}; pass offset=${rendered.nextOffset} or maxChars up to ${BUDGET.snapshotMaxCharsCeiling})`
          : "")
      : "";
  const text = `${baseHeader}${pageMeta}\n${rendered.text}`;
  lastSnapshotOffsetByRef.set(ref, offset);
  ref.lastSnapshotText = text;
  ref.lastSnapshotFullText = rendered.fullText ? `${baseHeader}\n${rendered.fullText}` : text;
  ref.lastSnapshotFullTruncated = rendered.fullTruncated === true;
  return text;
}

const lastSnapshotOffsetByRef = new WeakMap<PageRef, number>();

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
    if (err instanceof SnapshotTargetStaleError) throw err;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const msg = truncateMain(maskSensitiveInlineText(redactTextUrls(rawMsg, "full")), 120);
    log.warn("browser", "snapshot 采集失败，走降级链", {
      sessionId,
      stale: ref.lastSnapshotText !== undefined,
      error: msg,
    });
    if (ref.lastSnapshotText)
      return L(
        `# page_info: 快照采集失败（${msg}）；以下为最近一次成功快照，可能已过期（stale），` +
          `uid 回指可能失效（操作失败时请稍后重试 snapshot）：\n${ref.lastSnapshotText}`,
        `# page_info: Snapshot collection failed (${msg}); returning the last successful snapshot (may be stale, ` +
          `so uid references could fail — retry snapshot later if an action fails):\n${ref.lastSnapshotText}`,
      );
    try {
      const st = (await withTimeout(
        page.evaluate(
          `(() => ({ url: location.href, title: document.title, readyState: document.readyState }))()`,
        ),
        BUILTIN_CDP_PROBE_TIMEOUT_MS,
        L("降级探针超时", "Fallback page probe timed out"),
      )) as { url?: unknown; title?: unknown; readyState?: unknown };
      const u = redactUrlForTool(typeof st?.url === "string" ? st.url : page.url());
      const t = maskSensitiveInlineText(
        redactTextUrls(typeof st?.title === "string" ? st.title : "", "full"),
      );
      const rs = typeof st?.readyState === "string" ? st.readyState : "unknown";
      return (
        L(
          `# page_info: 快照不可用（采集失败：${msg}），这是降级状态 —— 仅页面结构信息，无 uid 树：\n`,
          `# page_info: Snapshot unavailable (collection failed: ${msg}); degraded state — page metadata only, no uid tree:\n`,
        ) +
        `# url: ${u}\n` +
        `# title: ${t}\n` +
        `# readyState: ${rs}\n` +
        L(
          "请稍后重试 snapshot，或用 take_screenshot 查看页面。",
          "Please retry snapshot later, or call take_screenshot to inspect the page.",
        )
      );
    } catch {
      return (
        L(
          `# page_info: 快照不可用（采集失败：${msg}），页面状态探针亦失败（页面可能已关闭或正在导航）。`,
          `# page_info: Snapshot unavailable (collection failed: ${msg}); page state probe also failed (page may be closed or navigating). `,
        ) +
        L(
          "请稍后重试 snapshot；持续失败可 navigate_page 重载页面。",
          "Retry snapshot shortly, or call navigate_page to reload if failures persist.",
        )
      );
    }
  }
}

/** 将 AX 节点递归映射为 SnapNode（ignored 节点提升子节点、password 字段值剥离、跨帧键含 frameId）。 */
export function axToSnapNodes(
  node: AxNodeWire,
  byId: Map<string, AxNodeWire>,
  domInfo: Map<number, DomInfoEntry>,
  mainFrameId?: string,
  markers?: { pickedKeys?: Set<string>; annotatedKeys?: Set<string> },
): SnapNode[] {
  const children = (node.childIds ?? [])
    .map((id) => byId.get(id))
    .filter((c): c is AxNodeWire => !!c)
    .flatMap((c) => axToSnapNodes(c, byId, domInfo, mainFrameId, markers));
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
  const key =
    backend !== undefined && info?.loaderId
      ? mainFrameId && info.frameId && info.frameId !== mainFrameId
        ? `${info.frameId}@${info.loaderId}_${backend}`
        : `${info.loaderId}_${backend}`
      : undefined;
  return [
    {
      key,
      role: axValueText(node.role),
      name: axValueText(node.name),
      value,
      sensitive,
      ...(key && markers?.pickedKeys?.has(key) ? { picked: true } : {}),
      ...(key && markers?.annotatedKeys?.has(key) ? { annotated: true } : {}),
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
      L(
        `uid=${uid} 不存在（尚未 snapshot 或已清理），请先调用 snapshot`,
        `uid=${uid} does not exist (not yet snapshotted or already cleared); call snapshot first`,
      ),
    );
  const { backendNodeId } = parseUidKey(key);
  const { object } = await cdp.send("DOM.resolveNode", { backendNodeId });
  if (!object?.objectId) throw new Error("no objectId");
  return object.objectId;
}

/** 页面坐标归一：默认把最近截图像素坐标（整页视口或局部裁剪图）换算回 CSS 视口，space='css' 原样返回。 */
export function pointerCoordsImpl(
  ref: PageRef,
  args: Record<string, unknown>,
): { x: number; y: number } {
  const x = numArg(args.x, 0);
  const y = numArg(args.y, 0);
  if (args.space === "css") return { x, y };
  if (ref.shotScale) {
    const sc = ref.shotScale;
    return { x: (x * sc.cssW) / sc.shotW, y: (y * sc.cssH) / sc.shotH };
  }
  if (ref.shotClipMap && ref.shotClipMap.shotW > 0 && ref.shotClipMap.shotH > 0) {
    const cm = ref.shotClipMap;
    const scrollX = cm.beyondViewport ? (cm.scrollX ?? 0) : 0;
    const scrollY = cm.beyondViewport ? (cm.scrollY ?? 0) : 0;
    return {
      x: cm.originX - scrollX + (x * cm.cssW) / cm.shotW,
      y: cm.originY - scrollY + (y * cm.cssH) / cm.shotH,
    };
  }
  return { x, y };
}

/** 主文档与子 iframe 共用的选择器→几何中心探测函数（单一真源，区分 matched:0 / hidden / zeroSize + 候选摘要）。 */
export const SELECTOR_POINT_PROBE_FN = `(sel, ox, oy, msgs, localOnly) => {
  let nodes = [];
  try {
    nodes = Array.from(document.querySelectorAll(sel));
  } catch {
    return { error: msgs.notFound + ' (invalid selector)', matched: 0 };
  }
  const matched = nodes.length;
  if (matched === 0) return { error: msgs.notFound + ' (matched=0)', matched: 0 };
  const summarize = (el) => {
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    const tag = el.tagName ? el.tagName.toLowerCase() : 'el';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
      : '';
    return tag + cls + '(' + Math.round(r ? r.width : 0) + 'x' + Math.round(r ? r.height : 0) + ',' + (cs ? cs.display : '?') + ')';
  };
  let chosen = null;
  let chosenIndex = 0;
  let firstHidden = false;
  let firstZero = false;
  for (let i = 0; i < nodes.length; i++) {
    const candidate = nodes[i];
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(candidate) : null;
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) {
      firstHidden = true;
      continue;
    }
    const preRect = candidate.getBoundingClientRect ? candidate.getBoundingClientRect() : null;
    if (preRect && (preRect.width <= 0 || preRect.height <= 0)) {
      firstZero = true;
      continue;
    }
    chosen = candidate;
    chosenIndex = i;
    break;
  }
  if (!chosen) {
    const preview = nodes.slice(0, 3).map(summarize).join('; ');
    const base = firstHidden && !firstZero ? msgs.hidden : firstZero ? msgs.zeroSize : msgs.hidden;
    return { error: base + ' (matched=' + matched + (preview ? '; candidates=' + preview : '') + ')', matched };
  }
  try {
    chosen.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
  } catch {
    if (typeof chosen.scrollIntoView === 'function') chosen.scrollIntoView(false);
  }
  const r = chosen.getBoundingClientRect();
  if (!r || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
    return { error: msgs.zeroSize + ' (matched=' + matched + ')', matched };
  }
  if (typeof ox === 'number' && (!Number.isFinite(ox) || ox < 0 || ox > r.width)) {
    return { error: msgs.oxOutOfRange };
  }
  if (typeof oy === 'number' && (!Number.isFinite(oy) || oy < 0 || oy > r.height)) {
    return { error: msgs.oyOutOfRange };
  }
  if (localOnly) {
    const relX = typeof ox === 'number' ? ox : r.width / 2;
    const relY = typeof oy === 'number' ? oy : r.height / 2;
    return { localX: r.left + relX, localY: r.top + relY, relX, relY, chosenIndex, width: r.width, height: r.height, matched };
  }
  const x = typeof ox === 'number' ? r.left + ox : r.left + r.width / 2;
  const y = typeof oy === 'number' ? r.top + oy : r.top + r.height / 2;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { error: msgs.nonFinite };
  }
  if (window.innerWidth > 0 && window.innerHeight > 0 && (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight)) {
    return { error: msgs.outsideViewport };
  }
  return { x, y, width: r.width, height: r.height, matched };
}`;

export function selectorPointMessages(): Record<string, string> {
  return {
    notFound: L("未找到选择器元素", "Element not found for selector"),
    hidden: L("目标元素不可见（display:none / visibility:hidden）", "Target element is hidden (display:none / visibility:hidden)"),
    zeroSize: L("目标元素几何尺寸为 0（未渲染或已被折叠）", "Target element has zero size (not rendered or collapsed)"),
    oxOutOfRange: L("offsetX 超出元素宽度范围", "offsetX is outside element width bounds"),
    oyOutOfRange: L("offsetY 超出元素高度范围", "offsetY is outside element height bounds"),
    nonFinite: L("目标坐标非有限数值", "Target coordinates are non-finite numbers"),
    outsideViewport: L("目标点击坐标超出当前视口边界", "Target click coordinates are outside the current viewport"),
  };
}

/** 通过 selector 滚动到视口并计算点击/悬停坐标（拒收 display:none / 0×0 / 越界偏移）。 */
export async function resolveSelectorPoint(
  page: Page,
  selector: string,
  offsetX?: number,
  offsetY?: number,
): Promise<{ x: number; y: number; width: number; height: number } | { error: string } | undefined> {
  const errMsgs = selectorPointMessages();
  const res = (await invokePageFn<{ x?: number; y?: number; width?: number; height?: number; error?: string } | null>(
    page,
    SELECTOR_POINT_PROBE_FN,
    selector,
    offsetX ?? null,
    offsetY ?? null,
    errMsgs,
    false,
  )) as { x?: number; y?: number; width?: number; height?: number; error?: string } | null;
  if (!res) return undefined;
  if (typeof res.error === "string") return { error: res.error };
  if (typeof res.x !== "number" || typeof res.y !== "number") return undefined;
  return { x: res.x, y: res.y, width: res.width ?? 0, height: res.height ?? 0 };
}

/** 同源/跨源 iframe 祖先视口累加：同源 via frameElement；跨源停在无 frameElement 时标注 needsCdpFrameOffset 交 CDP getFrameOwner 补累加。 */
const SAME_ORIGIN_FRAME_OFFSET_FN = `function scrollAndFrameOffset(el) {
  let ox = 0, oy = 0, needsCdp = false, sameOriginHops = 0;
  try {
    const ancestors = [];
    let win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    while (win && win !== win.parent) {
      let fe = null;
      try { fe = win.frameElement; } catch { fe = null; }
      if (!fe) { needsCdp = true; break; }
      ancestors.push({ fe, pwin: win.parent });
      win = win.parent;
    }
    sameOriginHops = ancestors.length;
    for (let i = ancestors.length - 1; i >= 0; i--) {
      try { ancestors[i].fe.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' }); } catch {}
    }
    try { el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' }); } catch {
      if (typeof el.scrollIntoView === 'function') el.scrollIntoView();
    }
    for (let i = 0; i < ancestors.length; i++) {
      const { fe, pwin } = ancestors[i];
      const fr = fe.getBoundingClientRect();
      const fs = pwin.getComputedStyle ? pwin.getComputedStyle(fe) : null;
      ox += fr.left + (fs ? (parseFloat(fs.borderLeftWidth) || 0) + (parseFloat(fs.paddingLeft) || 0) : 0);
      oy += fr.top + (fs ? (parseFloat(fs.borderTopWidth) || 0) + (parseFloat(fs.paddingTop) || 0) : 0);
    }
  } catch {}
  return needsCdp ? { ox, oy, needsCdp, sameOriginHops } : { ox, oy, needsCdp };
}`;

async function addCrossOriginFrameOffsetIfNeeded(
  cdp: CDPSession,
  ref: PageRef,
  uid: number,
  x: number,
  y: number,
  needsCdp?: boolean,
  sameOriginHops = 0,
): Promise<{ x: number; y: number }> {
  if (!needsCdp) return { x, y };
  const key = ref.uidRegistry.resolve(uid);
  const frameId = key ? parseUidKey(key).frameId : undefined;
  if (!frameId) return { x, y };
  try {
    const ft = (await cdp.send("Page.getFrameTree")) as { frameTree?: FrameTreeWire };
    if (!ft?.frameTree) return { x, y };
    const frameParents = collectFrameParents(ft.frameTree);
    let startFrameId: string | undefined = frameId;
    for (let i = 0; i < sameOriginHops && startFrameId; i++) {
      startFrameId = frameParents.get(startFrameId);
    }
    const off = await resolveFrameChainOffset(cdp, frameParents, startFrameId);
    return { x: x + off.ox, y: y + off.oy };
  } catch {
    return { x, y };
  }
}

/** 通过 uid 获取元素视口中心矩形（hover 用；支持同源+跨源 iframe 视口偏移累加）。 */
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
          ${SAME_ORIGIN_FRAME_OFFSET_FN}
          const { ox, oy, needsCdp, sameOriginHops } = scrollAndFrameOffset(this);
          const r = this.getBoundingClientRect();
          return { x: r.x + ox, y: r.y + oy, width: r.width, height: r.height, needsCdp, sameOriginHops };
        }`,
    })) as {
      result?: {
        value?: { x?: number; y?: number; width?: number; height?: number; needsCdp?: boolean; sameOriginHops?: number };
      };
    };
    const v = res.result?.value;
    if (v && typeof v.x === "number" && typeof v.y === "number") {
      const adj = await addCrossOriginFrameOffsetIfNeeded(cdp, ref, uid, v.x, v.y, v.needsCdp, v.sameOriginHops);
      return { x: adj.x, y: adj.y, width: v.width ?? 0, height: v.height ?? 0 };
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

export interface ClickUidOptions {
  dblClick?: boolean;
  force?: boolean;
}

/** 通过 uid 点击元素（命中测试 + 真实鼠标事件 / force 回退 / <option> 选中）；失效或被遮挡时返回引导文案。 */
export async function clickBrowserUid(
  host: Pick<BrowserDomHost, "getPageCdp">,
  ref: PageRef,
  page: Page,
  uid: number,
  opts?: ClickUidOptions,
): Promise<string | undefined> {
  const force = opts?.force === true;
  const dblClick = opts?.dblClick === true;
  const cdp = await host.getPageCdp(ref, page);
  let objectId: string | undefined;
  let probe:
    | {
        ok?: boolean;
        reason?: string;
        blocker?: string;
        mode?: "mouse" | "option" | "dom-click";
        x?: number;
        y?: number;
        needsCdp?: boolean;
        sameOriginHops?: number;
      }
    | undefined;
  try {
    objectId = await resolveUidObjectId(ref, cdp, uid);
    const res = (await cdp.send("Runtime.callFunctionOn", {
      objectId,
      arguments: [{ value: force }],
      functionDeclaration: `function(forceClick){
        const el = this;
        if (!el || !el.isConnected) return { ok: false, reason: 'detached' };
        const tag = el.tagName ? el.tagName.toLowerCase() : '';
        if (tag === 'option') {
          const sel = el.closest ? el.closest('select') : null;
          el.selected = true;
          if (sel) {
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return { ok: true, mode: 'option' };
        }
        ${SAME_ORIGIN_FRAME_OFFSET_FN}
        const { ox, oy, needsCdp, sameOriginHops } = scrollAndFrameOffset(el);
        const doc = el.ownerDocument || document;
        const win = doc.defaultView || window;
        const st = typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
        if (!forceClick && st && (st.display === 'none' || st.visibility === 'hidden')) {
          return { ok: false, reason: 'hidden' };
        }
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (!r || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
          if (forceClick && typeof el.click === 'function') {
            el.click();
            return { ok: true, mode: 'dom-click' };
          }
          return { ok: false, reason: 'zero-size' };
        }
        const vw = win.innerWidth || 0;
        const vh = win.innerHeight || 0;
        if (!forceClick && (vw <= 0 || vh <= 0)) {
          return { ok: false, reason: 'zero-viewport' };
        }
        const hitAt = (px, py) => {
          let hit = doc.elementFromPoint(px, py);
          while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
            const inner = hit.shadowRoot.elementFromPoint(px, py);
            if (!inner || inner === hit) break;
            hit = inner;
          }
          if (!hit) return { ok: false, hit: null };
          const root = el.getRootNode ? el.getRootNode() : doc;
          const ok = hit === el || (typeof el.contains === 'function' && el.contains(hit))
            || (root && typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot && root.host && (root.host === hit || (typeof hit.contains === 'function' && hit.contains(root.host))));
          return { ok, hit };
        };
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (forceClick) {
          return { ok: true, mode: 'mouse', x: cx + ox, y: cy + oy, needsCdp, sameOriginHops };
        }
        const primary = hitAt(cx, cy);
        if (primary.ok) {
          return { ok: true, mode: 'mouse', x: cx + ox, y: cy + oy, needsCdp, sameOriginHops };
        }
        const rects = typeof el.getClientRects === 'function' ? el.getClientRects() : [];
        for (let i = 0; i < rects.length; i++) {
          const cr = rects[i];
          if (cr && cr.width > 0 && cr.height > 0) {
            const rx = cr.left + cr.width / 2;
            const ry = cr.top + cr.height / 2;
            if (hitAt(rx, ry).ok) {
              return { ok: true, mode: 'mouse', x: rx + ox, y: ry + oy, needsCdp, sameOriginHops };
            }
          }
        }
        const b = primary.hit;
        const blocker = b && b.tagName ? b.tagName.toLowerCase() + (b.id ? '#' + b.id : '') : 'unknown';
        return { ok: false, reason: primary.hit ? 'occluded' : 'outside-viewport', blocker };
      }`,
      returnByValue: true,
    })) as { result?: { value?: typeof probe }; exceptionDetails?: unknown } | undefined;
    if (res?.exceptionDetails) {
      return L(
        `uid=${uid} 元素点击探测异常（节点可能已失效），请重新调用 snapshot 获取最新 uid`,
        `Click probe failed for uid=${uid} (element may be stale); call snapshot again for updated uids`,
      );
    }
    probe = res?.result?.value;
  } catch {
    return L(
      `uid=${uid} 元素已失效（页面已变化或快照过期），请重新调用 snapshot 获取最新 uid`,
      `Element uid=${uid} is stale (page changed or snapshot expired); call snapshot again for updated uids`,
    );
  } finally {
    if (objectId)
      await cdp
        .send("Runtime.releaseObject", { objectId })
        .catch(() => undefined);
  }

  if (!probe) {
    return L(
      `uid=${uid} 点击探测未返回有效结果（节点可能已失效），请重新调用 snapshot 获取最新 uid`,
      `Click hit-test for uid=${uid} returned no result (element may be stale); call snapshot again for updated uids`,
    );
  }
  if (probe.ok === false) {
    if (probe.reason === "occluded") {
      return L(
        `uid=${uid} 被其他元素遮挡（命中 <${probe.blocker ?? "unknown"}>），无法直接点击；如确认需强行点击可传 force: true`,
        `Element uid=${uid} is occluded by <${probe.blocker ?? "unknown"}>; pass force: true to click anyway`,
      );
    }
    if (probe.reason === "hidden" || probe.reason === "zero-size") {
      return L(
        `uid=${uid} 当前不可见或尺寸为 0（${probe.reason}），无法点击；如确认需强制触发可传 force: true`,
        `Element uid=${uid} is hidden or zero-sized (${probe.reason}); pass force: true to trigger anyway`,
      );
    }
    if (probe.reason === "zero-viewport") {
      return L(
        `uid=${uid} 所在页面视口宽高为 0，无法执行命中点击；请先 show_page / set_viewport，或传 force: true`,
        `Element uid=${uid} is in a zero-sized viewport and cannot be hit-tested; call show_page / set_viewport first, or pass force: true`,
      );
    }
    if (probe.reason === "outside-viewport") {
      return L(
        `uid=${uid} 滚动后仍未落入可点击视口区域（${probe.reason}），无法点击；如确认需强制点击可传 force: true`,
        `Element uid=${uid} remained outside the clickable viewport after scrolling (${probe.reason}); pass force: true to click anyway`,
      );
    }
    return L(
      `uid=${uid} 元素已失效（页面已变化或快照过期），请重新调用 snapshot 获取最新 uid`,
      `Element uid=${uid} is stale (page changed or snapshot expired); call snapshot again for updated uids`,
    );
  }
  const isValidMode =
    probe.mode === "option" ||
    probe.mode === "dom-click" ||
    (probe.mode === "mouse" && Number.isFinite(probe.x) && Number.isFinite(probe.y));
  if (probe.ok !== true || !isValidMode) {
    return L(
      `uid=${uid} 点击探测返回无效结果（节点状态异常），请重新调用 snapshot 获取最新 uid`,
      `Click hit-test for uid=${uid} returned an invalid result; call snapshot again for updated uids`,
    );
  }
  if (probe.mode === "mouse" && typeof probe.x === "number" && typeof probe.y === "number") {
    const pt = await addCrossOriginFrameOffsetIfNeeded(
      cdp,
      ref,
      uid,
      probe.x,
      probe.y,
      probe.needsCdp,
      probe.sameOriginHops,
    );
    if (dblClick) await page.mouse.dblclick(pt.x, pt.y);
    else await page.mouse.click(pt.x, pt.y);
  }
  return undefined;
}

const FILL_FAILURE_REASON_TEXT: Record<string, () => string> = {
  "no-matching-option": () =>
    L("没有匹配的 option 值或文本", "no matching option value or text"),
  "file-input": () =>
    L("file 类型输入框请改用 upload_file 工具", "file input requires upload_file tool"),
};

function fillFailureReasonText(reason: string | undefined): string {
  const mapped = reason ? FILL_FAILURE_REASON_TEXT[reason] : undefined;
  if (mapped) return mapped();
  return reason || L("不支持的控件", "unsupported control");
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
      returnByValue: true,
      arguments: [{ value }],
      functionDeclaration: `function(v){
          const el = this;
          if (typeof el.scrollIntoView === 'function') el.scrollIntoView({block:'center',inline:'center'});
          const tag = el.tagName ? el.tagName.toLowerCase() : '';
          const type = el.getAttribute ? (el.getAttribute('type') || '').toLowerCase() : '';
          const setTextLike = () => {
            if (tag === 'input' || tag === 'textarea') {
              el.focus();
              const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(el, v);
              else el.value = v;
            } else if (el.isContentEditable) {
              el.focus();
              el.textContent = v;
            } else if ('value' in el) {
              el.value = v;
            }
            const ev = typeof InputEvent === 'function'
              ? new InputEvent('input', { bubbles: true, data: String(v), inputType: 'insertText' })
              : new Event('input', { bubbles: true });
            el.dispatchEvent(ev);
            el.dispatchEvent(new Event('change', {bubbles: true}));
          };
          const role = el.getAttribute ? (el.getAttribute('role') || '').toLowerCase() : '';
          if (tag !== 'input' && (role === 'checkbox' || role === 'switch' || role === 'radio')) {
            const want = v === true || v === 'true' || v === 'checked' || v === '1' || v === 1;
            const cur = el.getAttribute('aria-checked') === 'true';
            if (cur !== want && typeof el.click === 'function') el.click();
            return { ok: true, checked: want };
          }
          if (tag === 'select') {
            const opts = Array.from(el.options || []);
            if (opts.length > 0) {
              const matched = opts.find((o) => !o.disabled && o.value === v)
                || opts.find((o) => !o.disabled && ((o.label || o.textContent || '') === v || (o.label || o.textContent || '').trim() === v))
                || opts.find((o) => !o.disabled && (o.label || o.textContent || '').trim() === String(v).trim());
              if (!matched) {
                return { ok: false, reason: 'no-matching-option' };
              }
              el.value = matched.value;
            } else {
              el.value = v;
            }
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
            return { ok: true, after: el.value };
          }
          if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
            const checked = v === true || v === 'true' || v === 'checked' || v === '1' || v === 1;
            el.checked = !!checked;
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
            return { ok: true, checked: el.checked };
          }
          if (tag === 'input' && type === 'file') {
            return { ok: false, reason: 'file-input' };
          }
          setTextLike();
          return { ok: true };
        }`,
    })) as { result?: { value?: { ok?: boolean; reason?: string } }; exceptionDetails?: unknown } | undefined;
    if (res?.exceptionDetails) {
      return L(
        `uid=${uid} 填值失败：页面脚本异常（节点可能已失效，请重新调用 snapshot）`,
        `Failed to fill uid=${uid}: page exception (element may be stale; re-run snapshot)`,
      );
    }
    const fillOut = res?.result?.value;
    if (!fillOut || fillOut.ok !== true) {
      const reasonText =
        fillOut?.ok === false
          ? fillFailureReasonText(fillOut.reason)
          : L("页面未返回有效结果", "no valid result returned");
      return L(
        `uid=${uid} 填值失败：${reasonText}`,
        `Failed to fill uid=${uid}: ${reasonText}`,
      );
    }
    return undefined;
  } catch {
    return L(
      `uid=${uid} 元素已失效（页面已变化或快照过期），请重新调用 snapshot 获取最新 uid`,
      `Element uid=${uid} is stale (page changed or snapshot expired); call snapshot again for updated uids`,
    );
  } finally {
    if (objectId)
      await cdp
        .send("Runtime.releaseObject", { objectId })
        .catch(() => undefined);
  }
}

/** 通过 CSS selector 向表单控件填值/勾选/选择（同时支持 Page 与 iframe Frame）。 */
export async function fillBrowserSelector(
  page: Page | Frame,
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
            const winRec = globalThis as unknown as Record<string, { prototype?: object } | undefined>;
            const proto = winRec[tag === "textarea" ? "HTMLTextAreaElement" : "HTMLInputElement"]?.prototype;
            const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : undefined;
            if (setter) setter.call(el, v);
            else el.value = v;
          } else if (el.isContentEditable) {
            el.focus();
            el.textContent = v;
          } else if ("value" in el) {
            el.value = v;
          }
          const InputEventCtor = (globalThis as unknown as {
            InputEvent?: new (type: string, init?: { bubbles?: boolean; data?: string; inputType?: string }) => Event;
          }).InputEvent;
          const ev = typeof InputEventCtor === "function"
            ? new InputEventCtor("input", { bubbles: true, data: v, inputType: "insertText" })
            : new Event("input", { bubbles: true });
          el.dispatchEvent(ev);
          el.dispatchEvent(new Event("change", { bubbles: true }));
        };
        const role = el.getAttribute ? (el.getAttribute("role") || "").toLowerCase() : "";
        if (tag !== "input" && (role === "checkbox" || role === "switch" || role === "radio")) {
          const want = v === "true" || v === "checked" || v === "1";
          const cur = el.getAttribute?.("aria-checked") === "true";
          const clickable = rawEl as { click?: () => void };
          if (cur !== want && typeof clickable.click === "function") clickable.click();
          return { ok: true, checked: want };
        }
        if (tag === "select") {
          const opts = el.options ? Array.from(el.options) : [];
          if (opts.length > 0) {
            const matched =
              opts.find((o) => !o.disabled && o.value === v) ??
              opts.find(
                (o) =>
                  !o.disabled &&
                  ((o.label || o.textContent || "") === v ||
                    (o.label || o.textContent || "").trim() === v),
              ) ??
              opts.find(
                (o) =>
                  !o.disabled &&
                  (o.label || o.textContent || "").trim() === v.trim(),
              );
            if (!matched) {
              return { ok: false, reason: "no-matching-option" };
            }
            el.value = matched.value;
          } else {
            el.value = v;
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, after: el.value };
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
            reason: "file-input",
          };
        }
        setTextLike();
        return { ok: true };
      },
      value,
    );
    if (outcome && outcome.ok === false) {
      return `${selector}: ${fillFailureReasonText(outcome.reason ? String(outcome.reason) : undefined)}`;
    }
    return undefined;
  } catch (err) {
    return `${selector}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** includeSnapshot=true 时追加全量快照；includeSnapshot='diff' 时追加紧凑 diff 摘要；采集失败则回退原回执。 */
export async function maybeAppendBrowserSnapshot(
  buildSnap: (ref: PageRef, page: Page, args: Record<string, unknown>) => Promise<string>,
  ref: PageRef,
  page: Page,
  base: string,
  args: Record<string, unknown>,
): Promise<string> {
  if (!isIncludeSnapshotRequested(args.includeSnapshot)) return base;
  if (ref.pendingDialog?.page === page) {
    return `${base}\n\n${L("（页面正等待对话框处理，跳过快照）", "(Page is awaiting dialog handling; snapshot skipped)")}`;
  }
  const prev =
    ref.snapPage === page && (lastSnapshotOffsetByRef.get(ref) ?? 0) === 0
      ? ref.lastSnapshotText
      : undefined;
  try {
    const next = await buildSnap(ref, page, {});
    if (args.includeSnapshot === "diff") {
      return `${base}\n\n${computeSnapshotDiff(prev, next, { maxChars: BUDGET.snapshotMaxChars })}`;
    }
    return `${base}\n\n${next}`;
  } catch {
    return base;
  }
}
