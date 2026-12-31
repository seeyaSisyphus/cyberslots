/**
 * browserDomTools —— 从 BrowserService 拆出的 DOM / AX 快照与元素定位交互实现
 * （snapshot、降级探针、AX 归并、uid/selector 点击与填值、截图像素坐标归一化）。
 */

import type { CDPSession, Frame, Page } from "playwright-core";

import { L, truncateMain } from "../i18n";
import { log } from "../log/logger";
import { withTimeout } from "../util/async";
import { maskSensitiveInlineText, redactTextUrls } from "../util/urlRedact";
import { sanitizeTargetUrl } from "./actionTargetEcho";
import { computeSnapshotDiff, isIncludeSnapshotRequested } from "./actionDeltaHeader";
import { buildOutcomeUnknownPayload, isUnverifiedDispatchError } from "./actionReceipt";
import { BUDGET } from "./budget";
import {
  dispatchMouseClick,
  isPlainLeftSingleClick,
  normalizeClickOptions,
  type MouseButton,
} from "./inputClickOptions";
import {
  executeSpecialFillOutcome,
  hasRealInputChannel,
  ownerPageOf,
  type FillOptions,
  type SpecialFillProbe,
} from "./fillTrusted";
import { invokePageFn } from "./pageEval";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import {
  canUseSnapshotAsDiffBaseline,
  captureSnapshotSeq,
  cloneUidRegistryForStage,
  commitSnapshotIfCurrent,
  getSnapshotMeta,
  isDefaultFullSnapshotShape,
} from "./snapshotJournal";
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
  extractDomNodeTraits,
  loaderSignature,
  numArg,
  parseUidKey,
  type AxNodeWire,
  type DomInfoEntry,
  type DomNodeWire,
  type FrameTreeWire,
} from "./snapshotWire";
import {
  annotateSnapNodesFramePath,
  buildFramePathMap,
  collectDomIframeSrcHints,
  formatFrameTreeSummaryHeader,
  resolveSnapshotSelectorSubtree,
} from "./snapshotSelector";
import { enrichLiveFormStates, verifyResolvedNodeFingerprint } from "./snapshotStateEnrich";

export class SnapshotTargetStaleError extends Error {
  constructor(
    readonly requestedUid: number,
    message: string,
    readonly requestedSelector?: string,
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
  getPageCdp: (ref: PageRuntimeSession, page: Page) => Promise<CDPSession>;
  refreshPageInfo: (ref: PageRuntimeSession, page: Page) => Promise<void>;
  resolvePageMarkers?: (
    ref: PageRuntimeSession,
    page: Page,
  ) => Promise<{ pickedKeys?: Set<string>; annotatedKeys?: Set<string> } | undefined>;
  pageIdOf?: (page: Page) => string | undefined;
}

export { parseUidKey } from "./snapshotWire";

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

function collectFrameOrigins(tree: FrameTreeWire, out = new Map<string, string>()): Map<string, string> {
  const origin = (tree.frame as { securityOrigin?: unknown }).securityOrigin;
  if (typeof origin === "string" && origin) {
    out.set(tree.frame.id, origin);
  }
  for (const child of tree.childFrames ?? []) collectFrameOrigins(child, out);
  return out;
}

function isConcreteOrigin(origin: string | undefined): origin is string {
  return Boolean(origin && origin !== "null" && origin !== "://");
}

function highestSameOriginAncestor(
  frameParents: Map<string, string>,
  frameOrigins: Map<string, string>,
  frameId: string,
  rootFrameId: string,
): string | undefined {
  const origin = frameOrigins.get(frameId);
  if (!isConcreteOrigin(origin)) return undefined;
  let top = frameId;
  let cur = frameParents.get(frameId);
  let guard = 0;
  while (cur && guard++ < 8) {
    if (frameOrigins.get(cur) !== origin) break;
    top = cur;
    if (cur === rootFrameId) break;
    cur = frameParents.get(cur);
  }
  return top !== frameId ? top : undefined;
}

async function resolveFrameChainOffset(
  cdp: CDPSession,
  frameParents: Map<string, string>,
  frameId: string | undefined,
  rootFrameId: string,
  cache = new Map<string, { ox: number; oy: number; complete: boolean }>(),
  frameOrigins?: Map<string, string>,
): Promise<{ ox: number; oy: number; complete: boolean }> {
  if (frameId === rootFrameId) return { ox: 0, oy: 0, complete: true };
  if (!frameId || !frameParents.has(frameId)) return { ox: 0, oy: 0, complete: false };
  const cached = cache.get(frameId);
  if (cached) return cached;
  let ox = 0;
  let oy = 0;
  let complete = true;
  let cur: string | undefined = frameId;
  let guard = 0;
  while (cur && cur !== rootFrameId && guard++ < 8) {
    if (!frameParents.has(cur)) {
      complete = false;
      break;
    }
    try {
      const owner = (await cdp.send("DOM.getFrameOwner", { frameId: cur })) as {
        backendNodeId?: number;
      };
      if (typeof owner?.backendNodeId !== "number") {
        complete = false;
        break;
      }
      const box = (await cdp.send("DOM.getBoxModel", {
        backendNodeId: owner.backendNodeId,
      })) as { model?: { content?: number[] } };
      const rect = box?.model?.content ? quadToRect(box.model.content) : undefined;
      if (!rect) {
        complete = false;
        break;
      }
      ox += rect.x;
      oy += rect.y;
    } catch {
      complete = false;
      break;
    }
    const parentId = frameParents.get(cur);
    // 同源父链下 DOM.getBoxModel 返回的是最近 local-root 坐标（兼容 F_main -> F_oopif(B) -> F_inner(B) -> F_leaf(C)），
    // 直接跳到该同源链最顶祖先避免重复叠加中间帧偏移。
    if (parentId && parentId !== rootFrameId && frameOrigins) {
      const localRoot = highestSameOriginAncestor(frameParents, frameOrigins, parentId, rootFrameId);
      if (localRoot) {
        cur = localRoot;
        continue;
      }
    }
    cur = parentId;
  }
  if (cur !== rootFrameId) complete = false;
  const out = { ox, oy, complete };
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
const HIDDEN_CONTROL_TAGS = new Set(["input", "select", "textarea"]);
const ARIA_HIDDEN_CANDIDATE_ROLES = new Set([
  "checkbox", "radio", "switch", "textbox", "searchbox", "combobox", "listbox", "spinbutton",
]);

function syntheticHiddenControlRole(tagName: string, inputType?: string): string {
  if (tagName === "select") return "combobox";
  if (tagName === "textarea") return "textbox";
  if (inputType === "checkbox") return "checkbox";
  if (inputType === "radio") return "radio";
  if (inputType === "number") return "spinbutton";
  if (inputType === "search") return "searchbox";
  return "textbox";
}

/**
 * 采集完整可访问性树并结合 DOM password/loader 元数据渲染 UID 快照。
 * 换页时清空 uid 注册表与 DOM 缓存，避免跨文档 UID 错配。
 * 单帧场景跳过全树 DOM.getDocument(depth:-1)，仅对缺失 textbox 增量查 DOM.describeNode。
 */
export async function buildBrowserSnapshot(
  host: BrowserDomHost,
  ref: PageRuntimeSession,
  page: Page,
  args: Record<string, unknown>,
): Promise<string> {
  const sameSnapPage = ref.snapPage === page;
  const expectedSeq = captureSnapshotSeq(ref);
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
  const frameOrigins = collectFrameOrigins(frameRes.frameTree);
  const mainFrameId = frameRes.frameTree.frame.id;
  const mainLoaderId = frameRes.frameTree.frame.loaderId;
  const signature = loaderSignature(loaderByFrame);
  const prevDomInfo = sameSnapPage ? ref.domInfo : undefined;
  const prevLoaders = sameSnapPage ? ref.domInfoLoaders : undefined;
  const cacheHit =
    prevDomInfo !== undefined &&
    prevLoaders === signature &&
    !axRes.nodes.some(
      (n) =>
        n.backendDOMNodeId !== undefined &&
        !prevDomInfo.has(n.backendDOMNodeId),
    );
  let domInfo: Map<number, DomInfoEntry>;
  if (cacheHit) {
    domInfo = prevDomInfo;
  } else if (loaderByFrame.size <= 1) {
    domInfo = new Map<number, DomInfoEntry>(
      prevLoaders === signature && prevDomInfo ? prevDomInfo : undefined,
    );
    const probeIds: number[] = [];
    for (const n of axRes.nodes) {
      const bid = n.backendDOMNodeId;
      if (bid === undefined || domInfo.has(bid)) continue;
      const role = axValueText(n.role);
      const isProtected = n.properties?.some(
        (p) => p.name === "protected" && p.value?.value === true,
      );
      const isIgnoredHiddenCandidate =
        n.ignored === true &&
        (ARIA_HIDDEN_CANDIDATE_ROLES.has(role) ||
          Boolean(n.ignoredReasons?.some((r) => /hidden/i.test(r.name))));
      if ((SINGLE_FRAME_SENSITIVE_ROLES.has(role) && !isProtected) || isIgnoredHiddenCandidate) {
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
              traits: extractDomNodeTraits(
                (res as { node?: { nodeName?: string; attributes?: string[] } })?.node,
              ),
            }))
            // 瞬态失败绝不写入 password:false 永久缓存，留待下次快照重探
            .catch(() => undefined),
        ),
      );
      for (const r of results) {
        if (!r) continue;
        domInfo.set(r.backendNodeId, {
          loaderId: mainLoaderId,
          frameId: mainFrameId,
          ...r.traits,
        });
      }
    }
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
  }

  const markers = await host.resolvePageMarkers?.(ref, page).catch(() => undefined);
  const byId = new Map(axRes.nodes.map((n) => [n.nodeId, n]));
  const isChild = new Set<string>();
  for (const n of axRes.nodes)
    for (const c of n.childIds ?? []) isChild.add(c);
  const roots = axRes.nodes
    .filter((n) => !isChild.has(n.nodeId))
    .flatMap((n) => axToSnapNodes(n, byId, domInfo, mainFrameId, markers));
  annotateSnapNodesFramePath(roots, buildFramePathMap(frameRes.frameTree), mainFrameId);

  // 全流程使用克隆的 staged UidRegistry，避免 await 失败或 targetUid 过期污染共享 ref
  const stagedUidRegistry = cloneUidRegistryForStage(ref.uidRegistry, sameSnapPage);
  const targetUid = typeof args.target === "number" ? args.target : undefined;
  const selectorSub = await resolveSnapshotSelectorSubtree(cdp, roots, args.selector);
  if (selectorSub.error) {
    throw new SnapshotTargetStaleError(0, selectorSub.error, selectorSub.selector);
  }
  if (targetUid !== undefined && !findSubtreeByUid(roots, stagedUidRegistry, targetUid)) {
    throw new SnapshotTargetStaleError(
      targetUid,
      `page_info: target uid=${targetUid} is stale (page changed); take a fresh snapshot.`,
    );
  }

  const seen = new Set<string>();
  const nodesByUid = new Map<number, SnapNode>();
  const assignAll = (nodes: SnapNode[]): void => {
    for (const n of nodes) {
      if (n.key) {
        seen.add(n.key);
        const uid = stagedUidRegistry.getOrAssign(n.key);
        nodesByUid.set(uid, n);
        const bid = parseUidKey(n.key).backendNodeId;
        const entryInfo = domInfo.get(bid);
        stagedUidRegistry.setFingerprint(uid, {
          role: n.role,
          ...(entryInfo?.tagName ? { tagName: entryInfo.tagName } : {}),
          ...(n.name ? { name: n.name } : {}),
          ...(entryInfo?.inputType ? { inputType: entryInfo.inputType } : {}),
        });
      }
      assignAll(n.children);
    }
  };
  assignAll(roots);
  stagedUidRegistry.prune(seen);

  let targetSubtreeUids: Set<number> | undefined;
  const scopedRoot =
    targetUid !== undefined
      ? findSubtreeByUid(roots, stagedUidRegistry, targetUid)
      : selectorSub.targetNode;
  if (scopedRoot) {
    targetSubtreeUids = new Set<number>();
    const collectSubtree = (node: SnapNode): void => {
      if (node.key) targetSubtreeUids!.add(stagedUidRegistry.getOrAssign(node.key));
      for (const child of node.children) collectSubtree(child);
    };
    collectSubtree(scopedRoot);
  }

  const showBoxes = args.boxes === true;
  let stagedBoxes:
    | Map<number, { x: number; y: number; width: number; height: number; role?: string; name?: string }>
    | undefined;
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
    const offsetCache = new Map<string, { ox: number; oy: number; complete: boolean }>();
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
                ? await resolveFrameChainOffset(cdp, frameParents, parsed.frameId, mainFrameId, offsetCache, frameOrigins)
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
    stagedBoxes = boxMap;
  }

  if (args.includeValues === true) {
    // 必须显式传入本轮局部 domInfo，防止原子提交前直读旧 ref.domInfo 漏判密码框
    await enrichLiveFormStates(cdp, ref, roots, true, undefined, domInfo);
  }
  // 在 enrichLiveFormStates 完成之后再收集敏感 UID，完整纳入运行期探测发现的密码框
  const stagedSensitiveUids = new Set<number>();
  const collectSensitive = (nodes: SnapNode[]): void => {
    for (const n of nodes) {
      if (n.key && n.sensitive) {
        stagedSensitiveUids.add(stagedUidRegistry.getOrAssign(n.key));
      }
      collectSensitive(n.children);
    }
  };
  collectSensitive(roots);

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
  const rendered = renderSnapshot(roots, stagedUidRegistry, {
    depth: typeof args.depth === "number" ? args.depth : undefined,
    targetUid: typeof args.target === "number" ? args.target : undefined,
    targetNode: selectorSub.targetNode,
    interestingOnly: args.interestingOnly !== false,
    showBoxes,
    maxChars,
    valueMaxChars: BUDGET.snapshotValueMaxChars,
    offset,
    fullMaxChars: BUDGET.snapshotFullIndexMaxChars,
    includeValues: args.includeValues === true,
  });
  if (rendered.staleTargetUid !== undefined) {
    throw new SnapshotTargetStaleError(rendered.staleTargetUid, rendered.text);
  }
  await host.refreshPageInfo(ref, page);
  const pageId = host.pageIdOf?.(page);
  const safeSnapUrl = sanitizeTargetUrl(ref.pageUrl ?? page.url());
  const safeSnapTitle = maskSensitiveInlineText(redactTextUrls(ref.pageTitle ?? "", "full"));
  const baseHeader =
    `# url: ${safeSnapUrl}\n` +
    `# title: ${safeSnapTitle}` +
    (pageId ? `\n# pageId: ${pageId}` : "") +
    formatFrameTreeSummaryHeader(frameRes.frameTree, ref.pageUrl ?? page.url(), sanitizeTargetUrl, {
      frameOrigins,
      mainFrameId,
      page,
      domIframeSrcs: await collectDomIframeSrcHints(page),
    });
  const pageMeta =
    rendered.truncated || offset > 0
      ? `\n# lines: ${rendered.startLine}-${rendered.endLine}/${rendered.totalLines}` +
        (rendered.nextOffset !== undefined
          ? ` (nextOffset=${rendered.nextOffset}; pass offset=${rendered.nextOffset} or maxChars up to ${BUDGET.snapshotMaxCharsCeiling})`
          : "")
      : "";
  const bottomNextLine =
    rendered.truncated && rendered.nextOffset !== undefined
      ? `\n# next: snapshot({ offset: ${rendered.nextOffset} })`
      : "";
  const text = `${baseHeader}${pageMeta}\n${rendered.text}${bottomNextLine}`;
  const fullText = rendered.fullText ? `${baseHeader}\n${rendered.fullText}` : text;
  const fullTruncated = rendered.fullTruncated === true;
  const committed = commitSnapshotIfCurrent(ref, {
    expectedSeq,
    page,
    mainLoaderId: mainLoaderId ?? "",
    domInfo,
    domInfoLoaders: signature,
    uidRegistry: stagedUidRegistry,
    sensitiveUids: stagedSensitiveUids,
    boxes: stagedBoxes,
    text,
    fullText,
    fullTruncated,
    offset,
    maxChars,
    isDefaultFullShape: isDefaultFullSnapshotShape(args, offset, maxChars),
  });
  if (!committed) {
    throw new SnapshotTargetStaleError(
      targetUid ?? 0,
      L(
        "快照采集期间页面已更新，旧快照结果已丢弃，请重试 snapshot",
        "Page updated during snapshot collection; stale snapshot discarded, retry snapshot",
      ),
    );
  }
  return text;
}

/**
 * snapshot 降级链：CDP 采集失败或超时时依次回退到最近一次成功快照或轻量页面探针。
 */
export async function snapshotResilientImpl(
  buildSnap: (ref: PageRuntimeSession, page: Page, args: Record<string, unknown>) => Promise<string>,
  sessionId: string,
  ref: PageRuntimeSession,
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
      const u = sanitizeTargetUrl(typeof st?.url === "string" ? st.url : page.url());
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

/** 将 AX 节点递归映射为 SnapNode（ignored 节点提升子节点、保留 aria-hidden 表单控件、password 字段值剥离、跨帧键含 frameId）。 */
export function axToSnapNodes(
  node: AxNodeWire,
  byId: Map<string, AxNodeWire>,
  domInfo: Map<number, DomInfoEntry>,
  mainFrameId?: string,
  markers?: { pickedKeys?: Set<string>; annotatedKeys?: Set<string> },
  includeHiddenControls = true,
): SnapNode[] {
  const children = (node.childIds ?? [])
    .map((id) => byId.get(id))
    .filter((c): c is AxNodeWire => !!c)
    .flatMap((c) => axToSnapNodes(c, byId, domInfo, mainFrameId, markers, includeHiddenControls));
  const backend = node.backendDOMNodeId;
  const info = backend !== undefined ? domInfo.get(backend) : undefined;
  const syntheticHidden =
    node.ignored === true &&
    includeHiddenControls &&
    info?.ariaHidden === true &&
    info.tagName !== undefined &&
    HIDDEN_CONTROL_TAGS.has(info.tagName);
  if (node.ignored && !syntheticHidden) return children;

  const props: Record<string, unknown> = {};
  for (const p of node.properties ?? []) props[p.name] = p.value?.value;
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
  if (syntheticHidden) attrs.ariaHidden = true;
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
  const rawRole = axValueText(node.role);
  const role =
    syntheticHidden && (!rawRole || rawRole === "none" || rawRole === "generic")
      ? syntheticHiddenControlRole(info!.tagName!, info?.inputType)
      : rawRole;
  return [
    {
      key,
      role,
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

/** 将快照 uid 解析为当前 CDP 文档的 Runtime objectId（含 loaderId 与节点指纹防陈旧校验）。 */
export async function resolveUidObjectId(
  ref: PageRuntimeSession,
  cdp: CDPSession,
  uid: number,
): Promise<string> {
  const key = ref.uidRegistry.resolve(uid);
  if (!key)
    throw new SnapshotTargetStaleError(
      uid,
      L(
        `SNAPSHOT_STALE: uid=${uid} 不存在（尚未 snapshot 或已清理），请先调用 snapshot`,
        `SNAPSHOT_STALE: uid=${uid} does not exist (not yet snapshotted or already cleared); call snapshot first`,
      ),
    );
  const { frameId, loaderId, backendNodeId } = parseUidKey(key);
  if (!loaderId) {
    throw new SnapshotTargetStaleError(
      uid,
      L(
        `SNAPSHOT_STALE: uid=${uid} 键缺少有效 loaderId，请重新调用 snapshot`,
        `SNAPSHOT_STALE: uid=${uid} key lacks a valid loaderId; call snapshot again`,
      ),
    );
  }
  let ft: { frameTree?: FrameTreeWire } | undefined;
  try {
    ft = (await cdp.send("Page.getFrameTree")) as { frameTree?: FrameTreeWire } | undefined;
  } catch {
    throw new SnapshotTargetStaleError(
      uid,
      L(
        `SNAPSHOT_STALE: uid=${uid} 文档帧状态不可用（页面可能已跳转或关闭），请重新调用 snapshot`,
        `SNAPSHOT_STALE: uid=${uid} document frame state unavailable (page may have navigated or closed); call snapshot again`,
      ),
    );
  }
  if (!ft?.frameTree?.frame?.loaderId) {
    throw new SnapshotTargetStaleError(
      uid,
      L(
        `SNAPSHOT_STALE: uid=${uid} 文档帧缺少 loaderId（页面可能已跳转或状态异常），请重新调用 snapshot`,
        `SNAPSHOT_STALE: uid=${uid} document frame tree missing loaderId (page may have navigated or failed); call snapshot again`,
      ),
    );
  }
  const loaders = collectFrameLoaders(ft.frameTree);
  const liveLoader = frameId ? loaders.get(frameId) : ft.frameTree.frame.loaderId;
  if (!liveLoader || liveLoader !== loaderId) {
    throw new SnapshotTargetStaleError(
      uid,
      L(
        `SNAPSHOT_STALE: uid=${uid} 所属文档已导航切换（loaderId 过期或子帧已移除），请重新调用 snapshot`,
        `SNAPSHOT_STALE: uid=${uid} belongs to an expired document or removed frame (loaderId mismatch); call snapshot again`,
      ),
    );
  }
  let objectId: string | undefined;
  try {
    const { object } = await cdp.send("DOM.resolveNode", { backendNodeId });
    objectId = object?.objectId;
  } catch {
    // 统一按陈旧快照处理：不得让调用方继续读取/点击可能属于旧文档的节点。
  }
  if (!objectId) {
    throw new SnapshotTargetStaleError(
      uid,
      L(
        `SNAPSHOT_STALE: uid=${uid} 对应节点无法在当前文档解析，请重新调用 snapshot`,
        `SNAPSHOT_STALE: uid=${uid} could not be resolved in the current document; call snapshot again`,
      ),
    );
  }
  const fp = ref.uidRegistry.fingerprintOf(uid);
  if (fp) {
    const fpCheck = await verifyResolvedNodeFingerprint(cdp, objectId, fp);
    if (!fpCheck.ok) {
      await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
      throw new SnapshotTargetStaleError(
        uid,
        L(
          `SNAPSHOT_STALE: uid=${uid} 对应 DOM 节点已变化（当前 ${fpCheck.actualTag ?? "unknown"}/${fpCheck.actualRole ?? "unknown"}），请重新调用 snapshot`,
          `SNAPSHOT_STALE: uid=${uid} resolved node changed (now ${fpCheck.actualTag ?? "unknown"}/${fpCheck.actualRole ?? "unknown"}); call snapshot again`,
        ),
      );
    }
  }
  return objectId;
}

/** 页面坐标归一：默认把最近截图像素坐标（整页视口或局部裁剪图）换算回 CSS 视口，space='css' 原样返回。 */
export function pointerCoordsImpl(
  ref: PageRuntimeSession,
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
export const SELECTOR_POINT_PROBE_FN = `(sel, ox, oy, msgs, localOnly, noScroll) => {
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
  if (!noScroll) {
    try {
      chosen.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    } catch {
      if (typeof chosen.scrollIntoView === 'function') chosen.scrollIntoView(false);
    }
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
  opts?: { noScroll?: boolean },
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
    opts?.noScroll === true,
  )) as { x?: number; y?: number; width?: number; height?: number; error?: string } | null;
  if (!res) return undefined;
  if (typeof res.error === "string") return { error: res.error };
  if (typeof res.x !== "number" || typeof res.y !== "number") return undefined;
  return { x: res.x, y: res.y, width: res.width ?? 0, height: res.height ?? 0 };
}

/** 同源/跨源 iframe 祖先视口累加：同源 via frameElement；跨源停在无 frameElement 时标注 needsCdpFrameOffset 交 CDP getFrameOwner 补累加。 */
const SAME_ORIGIN_FRAME_OFFSET_FN = `function scrollAndFrameOffset(el) {
  let ox = 0, oy = 0, needsCdp = false, sameOriginHops = 0;
  const inView = (node, w) => {
    try {
      if (!node || !node.getBoundingClientRect || !w) return false;
      const vw = w.innerWidth || 0;
      const vh = w.innerHeight || 0;
      if (vw <= 0 || vh <= 0) return false;
      const r = node.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0 && r.bottom <= vh && r.right <= vw;
    } catch { return false; }
  };
  try {
    const ancestors = [];
    let win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    while (win && win.parent && win !== win.parent) {
      let fe = null;
      try { fe = win.frameElement; } catch { fe = null; }
      if (!fe) { needsCdp = true; break; }
      ancestors.push({ fe, pwin: win.parent });
      win = win.parent;
    }
    sameOriginHops = ancestors.length;
    for (let i = ancestors.length - 1; i >= 0; i--) {
      if (!inView(ancestors[i].fe, ancestors[i].pwin)) {
        try { ancestors[i].fe.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' }); } catch {}
      }
    }
    const elWin = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    if (!inView(el, elWin)) {
      try { el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' }); } catch {
        if (typeof el.scrollIntoView === 'function') el.scrollIntoView();
      }
    }
    for (let i = 0; i < ancestors.length; i++) {
      const { fe, pwin } = ancestors[i];
      const fr = fe.getBoundingClientRect();
      const fs = pwin.getComputedStyle ? pwin.getComputedStyle(fe) : null;
      ox += fr.left + (fs ? (parseFloat(fs.borderLeftWidth) || 0) + (parseFloat(fs.paddingLeft) || 0) : 0);
      oy += fr.top + (fs ? (parseFloat(fs.borderTopWidth) || 0) + (parseFloat(fs.paddingTop) || 0) : 0);
    }
  } catch {
    needsCdp = true;
  }
  return needsCdp ? { ox, oy, needsCdp, sameOriginHops } : { ox, oy, needsCdp };
}`;

async function addCrossOriginFrameOffsetIfNeeded(
  cdp: CDPSession,
  ref: PageRuntimeSession,
  uid: number,
  x: number,
  y: number,
  needsCdp?: boolean,
  sameOriginHops = 0,
): Promise<{ x: number; y: number; resolved: boolean }> {
  if (!needsCdp) return { x, y, resolved: true };
  const key = ref.uidRegistry.resolve(uid);
  const frameId = key ? parseUidKey(key).frameId : undefined;
  if (!frameId) return { x, y, resolved: false };
  try {
    const ft = (await cdp.send("Page.getFrameTree")) as { frameTree?: FrameTreeWire };
    if (!ft?.frameTree) return { x, y, resolved: false };
    const frameParents = collectFrameParents(ft.frameTree);
    const frameOrigins = collectFrameOrigins(ft.frameTree);
    let startFrameId: string | undefined = frameId;
    for (let i = 0; i < sameOriginHops && startFrameId; i++) {
      startFrameId = frameParents.get(startFrameId);
    }
    const off = await resolveFrameChainOffset(
      cdp,
      frameParents,
      startFrameId,
      ft.frameTree.frame.id,
      undefined,
      frameOrigins,
    );
    return { x: x + off.ox, y: y + off.oy, resolved: off.complete };
  } catch {
    return { x, y, resolved: false };
  }
}

/** 在已复核元素所属的 execution context 执行 invokePageFn 表达式（OOPIF 不退回主帧）。 */
function cdpFrameEvalTarget(cdp: CDPSession, objectId: string): Page {
  return {
    evaluate: async (expression: unknown) => {
      if (typeof expression !== "string") throw new Error("CDP frame evaluation requires compiled expression text");
      const res = (await cdp.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function(){ return (${expression}); }`,
        returnByValue: true,
        awaitPromise: true,
      })) as {
        result?: { value?: unknown };
        exceptionDetails?: { exception?: { description?: string } };
      };
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || "CDP frame evaluation failed");
      }
      return res.result?.value;
    },
  } as unknown as Page;
}

/** 通过 uid 获取元素视口中心矩形（hover 用；支持同源+跨源 iframe 视口偏移累加）。 */
export async function rectBrowserByUid(
  host: Pick<BrowserDomHost, "getPageCdp">,
  ref: PageRuntimeSession,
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
      if (!adj.resolved) return undefined;
      return { x: adj.x, y: adj.y, width: v.width ?? 0, height: v.height ?? 0 };
    }
    return undefined;
  } catch (err) {
    if (err instanceof SnapshotTargetStaleError) throw err;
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
  button?: MouseButton;
}

/** 通过 uid 点击元素（命中测试 + 真实鼠标事件 / force 回退 / <option> 选中）；失效或被遮挡时返回引导文案。 */
export async function clickBrowserUid(
  host: Pick<BrowserDomHost, "getPageCdp">,
  ref: PageRuntimeSession,
  page: Page,
  uid: number,
  opts?: ClickUidOptions,
): Promise<string | undefined> {
  const clickOpts = normalizeClickOptions(opts);
  const force = clickOpts.force;
  const allowDomShortcut = isPlainLeftSingleClick(clickOpts);
  const cdp = await host.getPageCdp(ref, page);
  let objectId: string | undefined;
  let probe:
    | {
        ok?: boolean;
        reason?: string;
        blocker?: string;
        labelHint?: string;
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
      arguments: [{ value: force }, { value: allowDomShortcut }],
      functionDeclaration: `function(forceClick, allowDomShortcut){
        const el = this;
        if (!el || !el.isConnected) return { ok: false, reason: 'detached' };
        const tag = el.tagName ? el.tagName.toLowerCase() : '';
        if (tag === 'option') {
          if (!allowDomShortcut) return { ok: false, reason: 'non-left-or-multi-option' };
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
        const findLabelHint = () => {
          if (tag !== 'input') return undefined;
          let lbl = (el.labels && el.labels[0]) || (el.closest ? el.closest('label') : null);
          if (!lbl && el.id && typeof doc.querySelector === 'function') {
            try { lbl = doc.querySelector('label[for="' + String(el.id).replace(/"/g, '\\"') + '"]'); } catch {}
          }
          if (!lbl || !lbl.getBoundingClientRect) return undefined;
          const lr = lbl.getBoundingClientRect();
          if (lr.width <= 0 || lr.height <= 0) return undefined;
          const txt = String(lbl.innerText || lbl.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
          return txt ? '<label> "' + txt + '"' : '<label>';
        };
        const st = typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
        if (!forceClick && st && (st.display === 'none' || st.visibility === 'hidden')) {
          const labelHint = findLabelHint();
          return { ok: false, reason: 'hidden', ...(labelHint ? { labelHint } : {}) };
        }
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (!r || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
          if (forceClick && typeof el.click === 'function') {
            if (!allowDomShortcut) return { ok: false, reason: 'non-left-or-multi-dom-click' };
            el.click();
            return { ok: true, mode: 'dom-click' };
          }
          const labelHint = findLabelHint();
          return { ok: false, reason: 'zero-size', ...(labelHint ? { labelHint } : {}) };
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
      return buildOutcomeUnknownPayload({
        action: "click",
        reason: L(
          `uid=${uid} 元素点击脚本执行异常（结果未知 / OUTCOME_UNKNOWN），请先重新核对页面状态后再试`,
          `Click script threw an exception for uid=${uid} (OUTCOME_UNKNOWN); reobserve page state before retrying`,
        ),
      });
    }
    probe = res?.result?.value;
  } catch (err) {
    if (err instanceof SnapshotTargetStaleError) return err.message;
    if (isUnverifiedDispatchError(err)) {
      return buildOutcomeUnknownPayload({
        action: "click",
        reason: L(
          `uid=${uid} 点击期间上下文变化或超时（结果未知 / OUTCOME_UNKNOWN），请先重新核对页面状态后再试`,
          `Click on uid=${uid} lost context or timed out (OUTCOME_UNKNOWN); reobserve page state before retrying`,
        ),
      });
    }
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
      const labelSuffix = probe.labelHint
        ? L(
            `；检测到关联可见标签 ${probe.labelHint}，建议改为点击该 <label> 元素`,
            `; found associated visible ${probe.labelHint} — consider clicking that <label> instead`,
          )
        : "";
      return L(
        `uid=${uid} 当前不可见或尺寸为 0（${probe.reason}），无法点击${labelSuffix}；如确认需强制触发可传 force: true`,
        `Element uid=${uid} is hidden or zero-sized (${probe.reason})${labelSuffix}; pass force: true to trigger anyway`,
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
    if (probe.reason === "non-left-or-multi-option") {
      return L(
        `uid=${uid} 为 <option> 元素，不支持右键/中键或双击快捷选中（未修改选中态）`,
        `Element uid=${uid} is an <option>; right/middle/double click shortcut is unsupported (selection unchanged)`,
      );
    }
    if (probe.reason === "non-left-or-multi-dom-click") {
      return L(
        `uid=${uid} 当前尺寸为 0，force DOM click 兜底不支持右键/中键或双击（未触发点击）`,
        `Element uid=${uid} has zero size; force DOM click fallback does not support right/middle/double click (click not dispatched)`,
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
    if (!pt.resolved) {
      return L(
        `uid=${uid} 跨源 iframe 坐标链无法完整解析，已按 fail-closed 拦截点击；请改用 frame 选择器或重新 snapshot`,
        `Cross-origin iframe coordinate chain for uid=${uid} could not be fully resolved; click blocked fail-closed`,
      );
    }
    if (typeof page.mouse?.move === "function") await page.mouse.move(pt.x, pt.y);
    await dispatchMouseClick(page.mouse, pt.x, pt.y, clickOpts);
  }
  return undefined;
}

const FILL_FAILURE_REASON_TEXT: Record<string, () => string> = {
  "no-matching-option": () =>
    L("没有匹配的 option 值或文本", "no matching option value or text"),
  "file-input": () =>
    L("file 类型输入框请改用 upload_file 工具", "file input requires upload_file tool"),
  disabled: () =>
    L("目标控件处于 disabled 禁用状态，无法输入", "Target control is disabled and cannot be filled"),
  readonly: () =>
    L("目标输入框处于 readonly 只读状态，无法直接输入", "Target input is readonly and cannot be filled"),
  "not-fillable": () =>
    L("目标元素不是可填写的表单控件（非 input/textarea/select/contentEditable）", "Target element is not a fillable form control"),
  "custom-select-no-rect": () =>
    L("自定义下拉框无有效可见坐标，无法展开选择", "Custom dropdown has no visible bounding box"),
};

function fillFailureReasonText(reason: string | undefined): string {
  const mapped = reason ? FILL_FAILURE_REASON_TEXT[reason] : undefined;
  if (mapped) return mapped();
  return reason || L("不支持的控件", "unsupported control");
}

/** 通过 uid 向控件填值（原生 setter + input/change 事件；支持 trusted 与自定义下拉框）；失效或控件不支持时返回引导文案。 */
export async function fillBrowserUid(
  host: Pick<BrowserDomHost, "getPageCdp">,
  ref: PageRuntimeSession,
  page: Page,
  uid: number,
  value: string,
  opts?: FillOptions,
): Promise<string | undefined> {
  const cdp = await host.getPageCdp(ref, page);
  let objectId: string | undefined;
  let fillOut:
    | (SpecialFillProbe & { ok?: boolean; needsCdp?: boolean; sameOriginHops?: number })
    | undefined;
  let scriptException = false;
  let retainObjectForSpecial = false;
  const wantTrustedChannel = opts?.trusted === true || (opts?.trusted !== false && hasRealInputChannel(page));
  try {
    objectId = await resolveUidObjectId(ref, cdp, uid);
    const res = (await cdp.send("Runtime.callFunctionOn", {
      objectId,
      returnByValue: true,
      arguments: [{ value }, { value: wantTrustedChannel }],
      functionDeclaration: `function(v, trusted){
          const el = this;
          if (!el || !el.isConnected) return { ok: false, reason: 'detached' };
          ${SAME_ORIGIN_FRAME_OFFSET_FN}
          const { ox, oy, needsCdp, sameOriginHops } = scrollAndFrameOffset(el);
          const tag = el.tagName ? el.tagName.toLowerCase() : '';
          const type = el.getAttribute ? (el.getAttribute('type') || '').toLowerCase() : '';
          const role = el.getAttribute ? (el.getAttribute('role') || '').toLowerCase() : '';
          if (el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')) {
            return { ok: false, reason: 'disabled' };
          }
          const ceAttr = el.getAttribute ? el.getAttribute('contenteditable') : null;
          const isEditableCombo =
            tag === 'input'
            || tag === 'textarea'
            || Boolean(el.isContentEditable)
            || ceAttr === 'true'
            || ceAttr === '';
          const isComboReadOnly = Boolean(
            el.readOnly
            || (el.hasAttribute && el.hasAttribute('readonly'))
            || (el.getAttribute && el.getAttribute('aria-readonly') === 'true'),
          );
          const customTrigger = (el.closest && el.closest('.el-select, .el-cascader, .ant-select'))
            || (role === 'combobox' && (!isEditableCombo || isComboReadOnly) ? el : null);
          if (customTrigger && tag !== 'select') {
            const tr = customTrigger.getBoundingClientRect ? customTrigger.getBoundingClientRect() : null;
            if (!tr || tr.width <= 0 || tr.height <= 0) return { ok: false, reason: 'custom-select-no-rect' };
            return {
              ok: false,
              reason: 'custom-select',
              x: tr.left + tr.width / 2 + ox,
              y: tr.top + tr.height / 2 + oy,
              localX: tr.left + tr.width / 2,
              localY: tr.top + tr.height / 2,
              crossOriginFrame: needsCdp,
              needsCdp,
              sameOriginHops,
            };
          }
          if ((tag === 'input' || tag === 'textarea') && (el.readOnly || (el.hasAttribute && el.hasAttribute('readonly')))) {
            return { ok: false, reason: 'readonly' };
          }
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
          if (tag !== 'input' && (role === 'checkbox' || role === 'switch' || role === 'radio')) {
            const want = v === true || v === 'true' || v === 'checked' || v === '1' || v === 1;
            const cur = el.getAttribute('aria-checked') === 'true';
            if (trusted) {
              const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
              if (r && r.width > 0 && r.height > 0) {
                return { ok: false, reason: 'trusted-toggle', x: r.left + r.width / 2 + ox, y: r.top + r.height / 2 + oy, localX: r.left + r.width / 2, localY: r.top + r.height / 2, crossOriginFrame: needsCdp, wantChecked: want, currentChecked: cur, needsCdp, sameOriginHops };
              }
            }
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
            if (trusted) {
              const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
              if (r && r.width > 0 && r.height > 0) {
                return { ok: false, reason: 'trusted-toggle', x: r.left + r.width / 2 + ox, y: r.top + r.height / 2 + oy, localX: r.left + r.width / 2, localY: r.top + r.height / 2, crossOriginFrame: needsCdp, wantChecked: !!checked, currentChecked: Boolean(el.checked), needsCdp, sameOriginHops };
              }
            }
            el.checked = !!checked;
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
            return { ok: true, checked: el.checked };
          }
          if (tag === 'input' && type === 'file') {
            return { ok: false, reason: 'file-input' };
          }
          const isFillable = tag === 'input' || tag === 'textarea' || Boolean(el.isContentEditable) || (el.getAttribute && el.getAttribute('contenteditable') === 'true');
          if (!isFillable) {
            return { ok: false, reason: 'not-fillable' };
          }
          if (trusted) {
            const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
            if (r && r.width > 0 && r.height > 0) {
              return { ok: false, reason: 'trusted-text', combobox: role === 'combobox', contentEditable: Boolean(el.isContentEditable || (el.getAttribute && el.getAttribute('contenteditable') === 'true')), x: r.left + r.width / 2 + ox, y: r.top + r.height / 2 + oy, localX: r.left + r.width / 2, localY: r.top + r.height / 2, crossOriginFrame: needsCdp, needsCdp, sameOriginHops };
            }
          }
          setTextLike();
          return { ok: true };
        }`,
    })) as { result?: { value?: typeof fillOut }; exceptionDetails?: unknown } | undefined;
    scriptException = Boolean(res?.exceptionDetails);
    fillOut = res?.result?.value;
    retainObjectForSpecial = Boolean(
      !scriptException && fillOut?.ok === false && typeof fillOut.x === "number" && typeof fillOut.y === "number",
    );
  } catch (err) {
    if (err instanceof SnapshotTargetStaleError) return err.message;
    if (isUnverifiedDispatchError(err)) {
      return buildOutcomeUnknownPayload({
        action: "fill",
        reason: L(
          `uid=${uid} 填值期间上下文变化或超时（结果未知 / OUTCOME_UNKNOWN），请先重新核对页面状态后再试`,
          `Fill on uid=${uid} lost context or timed out (OUTCOME_UNKNOWN); reobserve page state before retrying`,
        ),
      });
    }
    return L(
      `uid=${uid} 元素已失效（页面已变化或快照过期），请重新调用 snapshot 获取最新 uid`,
      `Element uid=${uid} is stale (page changed or snapshot expired); call snapshot again for updated uids`,
    );
  } finally {
    if (objectId && !retainObjectForSpecial) {
      await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
      objectId = undefined;
    }
  }
  if (scriptException) {
    return buildOutcomeUnknownPayload({
      action: "fill",
      reason: L(
        `uid=${uid} 填值脚本执行异常（结果未知 / OUTCOME_UNKNOWN），请先重新核对页面状态后再试`,
        `Fill script threw an exception for uid=${uid} (OUTCOME_UNKNOWN); reobserve page state before retrying`,
      ),
    });
  }
  if (fillOut && fillOut.ok === false && typeof fillOut.x === "number" && typeof fillOut.y === "number") {
    try {
      const adj = await addCrossOriginFrameOffsetIfNeeded(cdp, ref, uid, fillOut.x, fillOut.y, fillOut.needsCdp, fillOut.sameOriginHops);
      if (!adj.resolved) {
        return L(
          `CROSS_ORIGIN_FRAME_COORDINATES_UNAVAILABLE: uid=${uid} 的跨源 iframe 坐标无法安全映射，已拒绝点击；请改用该帧内可定位的 selector`,
          `CROSS_ORIGIN_FRAME_COORDINATES_UNAVAILABLE: cannot safely map cross-origin iframe coordinates for uid=${uid}; refused to click; use a selector that resolves inside that frame`,
        );
      }
      if (!objectId) return L(`uid=${uid} 元素上下文已释放`, `Element context for uid=${uid} was released`);
      const localPoint = {
        x: typeof fillOut.localX === "number" ? fillOut.localX : fillOut.x,
        y: typeof fillOut.localY === "number" ? fillOut.localY : fillOut.y,
      };
      const special = await executeSpecialFillOutcome(
        page,
        value,
        { ...fillOut, x: adj.x, y: adj.y },
        cdpFrameEvalTarget(cdp, objectId),
        { localPoint, dropdownWaitMs: opts?.dropdownWaitMs, strictTrusted: opts?.trusted === true },
      );
      if (special.handled) return special.error;
      if (special.fallbackSynthetic) {
        return fillBrowserUid(host, ref, page, uid, value, { ...opts, trusted: false });
      }
    } finally {
      if (objectId) {
        await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
        objectId = undefined;
      }
    }
  }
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
}

/** 通过 CSS selector 向表单控件填值/勾选/选择（同时支持 Page 与 iframe Frame）。 */
export async function fillBrowserSelector(
  page: Page | Frame,
  selector: string,
  value: string,
  opts?: FillOptions,
): Promise<string | undefined> {
  try {
    const ownerPage = ownerPageOf(page);
    const wantTrustedChannel =
      opts?.trusted === true || (opts?.trusted !== false && hasRealInputChannel(ownerPage));
    const evalArg = wantTrustedChannel ? { v: value, trusted: true } : value;
    const outcome = (await page.$eval(
      selector,
      (rawEl, arg: string | { v: string; trusted: boolean }) => {
        type ProbeRect = { left: number; top: number; width: number; height: number };
        type ProbeWin = {
          parent: ProbeWin;
          frameElement: {
            getBoundingClientRect: () => { left: number; top: number };
          } | null;
          getComputedStyle?: (el: unknown) => {
            borderLeftWidth: string;
            paddingLeft: string;
            borderTopWidth: string;
            paddingTop: string;
          };
        };
        type ProbeEl = FillDomElement & {
          disabled?: boolean;
          readOnly?: boolean;
          closest?: (s: string) => { getBoundingClientRect?: () => ProbeRect } | null;
          hasAttribute?: (n: string) => boolean;
          getBoundingClientRect?: () => ProbeRect;
          ownerDocument?: { defaultView?: ProbeWin | null };
        };
        const v = typeof arg === "object" && arg !== null ? arg.v : arg;
        const trusted = typeof arg === "object" && arg !== null ? Boolean(arg.trusted) : false;
        const el = rawEl as unknown as ProbeEl;
        const tag = el.tagName ? el.tagName.toLowerCase() : "";
        const type = el.getAttribute
          ? (el.getAttribute("type") || "").toLowerCase()
          : "";
        const role = el.getAttribute ? (el.getAttribute("role") || "").toLowerCase() : "";
        if (el.disabled || el.getAttribute?.("aria-disabled") === "true") {
          return { ok: false, reason: "disabled" };
        }
        const frameOffset = (): { ox: number; oy: number; crossOrigin: boolean } => {
          let ox = 0;
          let oy = 0;
          let crossOrigin = false;
          try {
            let win: ProbeWin | null = el.ownerDocument?.defaultView ?? null;
            while (win && win.parent && win !== win.parent) {
              const fe = win.frameElement;
              if (!fe) {
                crossOrigin = true;
                break;
              }
              const fr = fe.getBoundingClientRect();
              const fs = win.parent.getComputedStyle ? win.parent.getComputedStyle(fe) : null;
              ox += fr.left + (fs ? (parseFloat(fs.borderLeftWidth) || 0) + (parseFloat(fs.paddingLeft) || 0) : 0);
              oy += fr.top + (fs ? (parseFloat(fs.borderTopWidth) || 0) + (parseFloat(fs.paddingTop) || 0) : 0);
              win = win.parent;
            }
          } catch {
            crossOrigin = true;
          }
          return { ox, oy, crossOrigin };
        };
        const ceAttr = el.getAttribute?.("contenteditable");
        const isEditableCombo =
          tag === "input"
          || tag === "textarea"
          || Boolean(el.isContentEditable)
          || ceAttr === "true"
          || ceAttr === "";
        const isComboReadOnly = Boolean(
          el.readOnly
          || el.hasAttribute?.("readonly")
          || el.getAttribute?.("aria-readonly") === "true",
        );
        const customTrigger =
          el.closest?.(".el-select, .el-cascader, .ant-select") ??
          (role === "combobox" && (!isEditableCombo || isComboReadOnly)
            ? el
            : null);
        if (customTrigger && tag !== "select") {
          const tr = customTrigger.getBoundingClientRect?.();
          if (!tr || tr.width <= 0 || tr.height <= 0) {
            return { ok: false, reason: "custom-select-no-rect" };
          }
          const { ox, oy, crossOrigin } = frameOffset();
          return {
            ok: false,
            reason: "custom-select",
            x: tr.left + tr.width / 2 + ox,
            y: tr.top + tr.height / 2 + oy,
            localX: tr.left + tr.width / 2,
            localY: tr.top + tr.height / 2,
            crossOriginFrame: crossOrigin,
          };
        }
        if ((tag === "input" || tag === "textarea") && (el.readOnly || el.hasAttribute?.("readonly"))) {
          return { ok: false, reason: "readonly" };
        }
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
        if (tag !== "input" && (role === "checkbox" || role === "switch" || role === "radio")) {
          const want = v === "true" || v === "checked" || v === "1";
          const cur = el.getAttribute?.("aria-checked") === "true";
          if (trusted) {
            const r = el.getBoundingClientRect?.();
            if (r && r.width > 0 && r.height > 0) {
              const { ox, oy, crossOrigin } = frameOffset();
              return { ok: false, reason: "trusted-toggle", x: r.left + r.width / 2 + ox, y: r.top + r.height / 2 + oy, localX: r.left + r.width / 2, localY: r.top + r.height / 2, crossOriginFrame: crossOrigin, wantChecked: want, currentChecked: cur };
            }
          }
          const clickable = rawEl as { click?: () => void };
          if (cur !== want && typeof clickable.click === "function") clickable.click();
          return { ok: true, checked: want };
        }
        if (tag === "select") {
          const optsList = el.options ? Array.from(el.options) : [];
          if (optsList.length > 0) {
            const matched =
              optsList.find((o) => !o.disabled && o.value === v) ??
              optsList.find(
                (o) =>
                  !o.disabled &&
                  ((o.label || o.textContent || "") === v ||
                    (o.label || o.textContent || "").trim() === v),
              ) ??
              optsList.find(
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
          if (trusted) {
            const r = el.getBoundingClientRect?.();
            if (r && r.width > 0 && r.height > 0) {
              const { ox, oy, crossOrigin } = frameOffset();
              return { ok: false, reason: "trusted-toggle", x: r.left + r.width / 2 + ox, y: r.top + r.height / 2 + oy, localX: r.left + r.width / 2, localY: r.top + r.height / 2, crossOriginFrame: crossOrigin, wantChecked: checked, currentChecked: Boolean(el.checked) };
            }
          }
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
        const isFillable =
          tag === "input" ||
          tag === "textarea" ||
          Boolean(el.isContentEditable) ||
          el.getAttribute?.("contenteditable") === "true";
        if (!isFillable) {
          return { ok: false, reason: "not-fillable" };
        }
        if (trusted) {
          const r = el.getBoundingClientRect?.();
          if (r && r.width > 0 && r.height > 0) {
            const { ox, oy, crossOrigin } = frameOffset();
            return { ok: false, reason: "trusted-text", combobox: role === "combobox", contentEditable: Boolean(el.isContentEditable || el.getAttribute?.("contenteditable") === "true"), x: r.left + r.width / 2 + ox, y: r.top + r.height / 2 + oy, localX: r.left + r.width / 2, localY: r.top + r.height / 2, crossOriginFrame: crossOrigin };
          }
        }
        setTextLike();
        return { ok: true };
      },
      evalArg as unknown as string,
    )) as (SpecialFillProbe & { ok?: boolean }) | null;
    if (outcome && outcome.ok === false) {
      const ownerPage = ownerPageOf(page);
      if (outcome.crossOriginFrame) {
        return `${selector}: ${L(
          "CROSS_ORIGIN_FRAME_COORDINATES_UNAVAILABLE: 无法安全映射跨源 iframe 的 trusted fill 坐标，已拒绝点击；请改用 uid 让 CDP 绑定帧上下文",
          "CROSS_ORIGIN_FRAME_COORDINATES_UNAVAILABLE: cannot safely map trusted fill coordinates for a cross-origin iframe; refused to click; use uid so CDP can bind the frame context",
        )}`;
      }
      const localPoint = typeof outcome.localX === "number" && typeof outcome.localY === "number"
        ? { x: outcome.localX, y: outcome.localY }
        : undefined;
      const special = await executeSpecialFillOutcome(ownerPage, value, outcome, page, {
        localPoint,
        dropdownWaitMs: opts?.dropdownWaitMs,
        strictTrusted: opts?.trusted === true,
      });
      if (special.handled) return special.error ? `${selector}: ${special.error}` : undefined;
      if (special.fallbackSynthetic) {
        return fillBrowserSelector(page, selector, value, { ...opts, trusted: false });
      }
      return `${selector}: ${fillFailureReasonText(outcome.reason ? String(outcome.reason) : undefined)}`;
    }
    return undefined;
  } catch (err) {
    if (isUnverifiedDispatchError(err)) {
      return buildOutcomeUnknownPayload({
        action: "fill",
        reason: L(
          `${selector}: 填值期间上下文变化或超时（结果未知 / OUTCOME_UNKNOWN），请先重新核对页面状态后再试`,
          `${selector}: Fill lost context or timed out (OUTCOME_UNKNOWN); reobserve page state before retrying`,
        ),
      });
    }
    return `${selector}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** includeSnapshot=true 时追加全量快照；includeSnapshot='diff' 时追加紧凑 diff 摘要；采集失败则回退原回执。 */
export async function maybeAppendBrowserSnapshot(
  buildSnap: (ref: PageRuntimeSession, page: Page, args: Record<string, unknown>) => Promise<string>,
  ref: PageRuntimeSession,
  page: Page,
  base: string,
  args: Record<string, unknown>,
): Promise<string> {
  if (!isIncludeSnapshotRequested(args.includeSnapshot)) return base;
  if (ref.pendingDialog?.page === page) {
    return `${base}\n\n${L("（页面正等待对话框处理，跳过快照）", "(Page is awaiting dialog handling; snapshot skipped)")}`;
  }
  const prevMeta = getSnapshotMeta(ref);
  const seqBefore = captureSnapshotSeq(ref);
  const prevLoaderId = canUseSnapshotAsDiffBaseline(prevMeta, ref, page)
    ? prevMeta!.mainLoaderId
    : "";
  const prev = prevLoaderId ? ref.lastSnapshotText : undefined;
  try {
    const next = await buildSnap(ref, page, {});
    if (args.includeSnapshot === "diff") {
      const nextMeta = getSnapshotMeta(ref);
      const committedThisCall =
        nextMeta !== undefined &&
        nextMeta.captureSeq === seqBefore + 1 &&
        nextMeta.captureSeq === captureSnapshotSeq(ref);
      const sameDoc =
        committedThisCall &&
        prev !== undefined &&
        Boolean(prevLoaderId && nextMeta?.mainLoaderId && prevLoaderId === nextMeta.mainLoaderId);
      if (!sameDoc) return `${base}\n\n${next}`;
      return `${base}\n\n${computeSnapshotDiff(prev, next, { maxChars: BUDGET.snapshotMaxChars })}`;
    }
    return `${base}\n\n${next}`;
  } catch {
    return base;
  }
}
