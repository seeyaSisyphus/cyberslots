/**
 * snapshotSelector —— `snapshot({ selector })` 局部子树解析与跨帧 `framePath` 构建纯叶子（Step 3.1）。
 *
 * 独立成叶以保持 `browserDomTools.ts` 分支余量，不引入任何额外状态或 Electron 依赖。
 */

import type { CDPSession } from "playwright-core";

import { cutText } from "@shared/text";
import { evaluateCdpObjectHandle } from "./pageEval";
import type { SnapNode } from "./snapshot";
import { parseUidKey, type FrameTreeWire } from "./snapshotWire";

const SAFE_FRAME_NAME_RE = /^[A-Za-z0-9_.-]{1,48}$/;

/**
 * 为 `FrameTreeWire` 中的每个非主帧生成可读且可用于定位的 `framePath`
 * （如 `iframe[0]`、`iframe[name="checkout"]` 或 `iframe[0] > iframe[1]`）。
 * 页面可控的 `frame.name` 严格白名单过滤，杜绝换行或 `]` 伪造快照行。
 */
export function buildFramePathMap(tree: FrameTreeWire): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (node: FrameTreeWire, prefix: string): void => {
    const kids = node.childFrames ?? [];
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i]!;
      const rawName = child.frame.name?.trim();
      const seg = rawName && SAFE_FRAME_NAME_RE.test(rawName)
        ? `iframe[name="${rawName}"]`
        : `iframe[${i}]`;
      const path = prefix ? `${prefix} > ${seg}` : seg;
      out.set(child.frame.id, path);
      walk(child, path);
    }
  };
  walk(tree, "");
  return out;
}

/** 将 `framePath` 标注到所有归属子帧的 `SnapNode`（仅非主帧节点写入，主帧保持省略）。 */
export function annotateSnapNodesFramePath(
  nodes: SnapNode[],
  framePaths: ReadonlyMap<string, string>,
  mainFrameId: string,
): void {
  if (framePaths.size === 0) return;
  const visit = (list: SnapNode[]): void => {
    for (const n of list) {
      if (n.key) {
        const { frameId } = parseUidKey(n.key);
        if (frameId && frameId !== mainFrameId) {
          const fp = framePaths.get(frameId);
          if (fp) n.framePath = fp;
        }
      }
      if (n.children.length > 0) visit(n.children);
    }
  };
  visit(nodes);
}

const MAX_FRAME_SUMMARY_ITEMS = 8;
const MAX_FRAME_URL_CHARS = 160;

function isConcreteFrameOrigin(origin: string | undefined): origin is string {
  return Boolean(origin && origin !== "null" && origin !== "://");
}

export interface DomIframeSrcHint {
  name: string;
  src: string;
}

/**
 * 仅当 `page.frames()` 存在 URL 为空或 `about:blank` 的非主帧时，轻探 DOM `<iframe>` 的 `src` 属性
 * 补齐 OOPIF 暂态 `about:blank` 丢失的真实地址（正常页面零额外往返）。
 */
export async function collectDomIframeSrcHints(
  page: {
    frames?: () => Array<{ url?: () => string }>;
    mainFrame?: () => unknown;
    evaluate?: <R>(fn: string) => Promise<R>;
  },
): Promise<DomIframeSrcHint[] | undefined> {
  if (typeof page.frames !== "function" || typeof page.evaluate !== "function") return undefined;
  try {
    const mainFrameObj = typeof page.mainFrame === "function" ? page.mainFrame() : undefined;
    const all = page.frames();
    let hasBlankChild = false;
    for (let i = 0; i < all.length; i++) {
      const f = all[i]!;
      if (mainFrameObj !== undefined ? f === mainFrameObj : i === 0) continue;
      const u = typeof f.url === "function" ? (f.url() ?? "").trim() : "";
      if (!u || u === "about:blank") {
        hasBlankChild = true;
        break;
      }
    }
    if (!hasBlankChild) return undefined;
    const rows = await Promise.race([
      page.evaluate<DomIframeSrcHint[]>(`(() => {
        const list = [];
        const els = document.querySelectorAll("iframe");
        for (let i = 0; i < els.length && i < 32; i++) {
          const el = els[i];
          const rawSrc = (el.getAttribute("src") || "").trim();
          let resolved = rawSrc;
          if (rawSrc && !/^(?:about|data|blob|javascript):/i.test(rawSrc)) {
            try { resolved = new URL(rawSrc, location.href).href; } catch {}
          }
          list.push({ name: (el.getAttribute("name") || "").trim(), src: resolved });
        }
        return list;
      })()`),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 500)),
    ]);
    return Array.isArray(rows) ? rows : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 为 `snapshot` 顶部生成子帧/iframe 提示行（复用 `frameOrigins` 与 `cutText` 限长，opaque origin 标为 cross-origin）。
 * 当传入 `opts.page` 时，额外补齐 `Page.getFrameTree` 未覆盖的 OOPIF（跨进程子帧）条目（按 URL 与 name 去重），
 * 并可经 `opts.domIframeSrcs` 回填 OOPIF 暂态 `about:blank` 丢失的真实 `src`。
 */
export function formatFrameTreeSummaryHeader(
  tree: FrameTreeWire | undefined,
  mainFrameUrl: string,
  sanitizeUrl: (url: string) => string,
  opts?: {
    frameOrigins?: ReadonlyMap<string, string>;
    mainFrameId?: string;
    page?: {
      frames?: () => Array<{ name?: () => string; url?: () => string }>;
      mainFrame?: () => unknown;
    };
    domIframeSrcs?: ReadonlyArray<DomIframeSrcHint>;
  },
): string {
  const framePaths = tree?.childFrames?.length ? buildFramePathMap(tree) : new Map<string, string>();
  const items: string[] = [];
  const treeUrlCounts = new Map<string, number>();
  const treeNameCounts = new Map<string, number>();
  const mainOriginFromMap = opts?.mainFrameId ? opts.frameOrigins?.get(opts.mainFrameId) : undefined;
  let mainOrigin = isConcreteFrameOrigin(mainOriginFromMap) ? mainOriginFromMap : "";
  if (!mainOrigin) {
    try {
      const parsed = mainFrameUrl ? new URL(mainFrameUrl).origin : "";
      if (isConcreteFrameOrigin(parsed)) mainOrigin = parsed;
    } catch {
      mainOrigin = "";
    }
  }
  const isCrossOriginByUrl = (rawUrl: string): boolean => {
    if (!rawUrl) return false;
    if (/^(?:data|blob):/i.test(rawUrl)) return true;
    if (mainOrigin && !rawUrl.startsWith("about:")) {
      try {
        const co = new URL(rawUrl).origin;
        return !isConcreteFrameOrigin(co) || co !== mainOrigin;
      } catch {
        return true;
      }
    }
    return false;
  };
  const collect = (node: FrameTreeWire): void => {
    for (const child of node.childFrames ?? []) {
      const fp = framePaths.get(child.frame.id) ?? "iframe";
      const rawUrl = child.frame.url ?? "";
      treeUrlCounts.set(rawUrl, (treeUrlCounts.get(rawUrl) ?? 0) + 1);
      const childName = child.frame.name?.trim();
      if (childName) treeNameCounts.set(childName, (treeNameCounts.get(childName) ?? 0) + 1);
      const safeUrl = cutText(sanitizeUrl(rawUrl) || "about:blank", MAX_FRAME_URL_CHARS);
      const childSecurityOrigin = opts?.frameOrigins?.get(child.frame.id);
      const crossOrigin =
        opts?.frameOrigins && childSecurityOrigin !== undefined
          ? !isConcreteFrameOrigin(childSecurityOrigin) ||
            !mainOrigin ||
            childSecurityOrigin !== mainOrigin
          : isCrossOriginByUrl(rawUrl);
      if (items.length < MAX_FRAME_SUMMARY_ITEMS) {
        items.push(`${fp} (${safeUrl}${crossOrigin ? ", cross-origin" : ""})`);
      }
      collect(child);
    }
  };
  if (tree?.childFrames?.length) collect(tree);
  const availableHints = opts?.domIframeSrcs ? [...opts.domIframeSrcs] : [];
  let extraCount = 0;
  if (typeof opts?.page?.frames === "function") {
    try {
      const mainFrameObj = typeof opts.page.mainFrame === "function" ? opts.page.mainFrame() : undefined;
      const allFrames = opts.page.frames();
      for (let i = 0; i < allFrames.length; i++) {
        const f = allFrames[i]!;
        if (mainFrameObj !== undefined ? f === mainFrameObj : i === 0) continue;
        const rawName = typeof f.name === "function" ? (f.name()?.trim() ?? "") : "";
        let rawUrl = typeof f.url === "function" ? (f.url() ?? "") : "";
        const seenName = rawName ? (treeNameCounts.get(rawName) ?? 0) : 0;
        if (seenName > 0) {
          treeNameCounts.set(rawName, seenName - 1);
          const seenU = treeUrlCounts.get(rawUrl) ?? 0;
          if (seenU > 0) treeUrlCounts.set(rawUrl, seenU - 1);
          continue;
        }
        const seen = treeUrlCounts.get(rawUrl) ?? 0;
        if (seen > 0) {
          treeUrlCounts.set(rawUrl, seen - 1);
          continue;
        }
        if ((!rawUrl || rawUrl === "about:blank") && availableHints.length > 0) {
          const hintIdx = rawName
            ? availableHints.findIndex((h) => h.name === rawName && h.src)
            : availableHints.findIndex((h) => h.src && !treeUrlCounts.has(h.src));
          if (hintIdx >= 0) {
            const matched = availableHints.splice(hintIdx, 1)[0]!;
            rawUrl = matched.src;
          }
        }
        const fp = rawName && SAFE_FRAME_NAME_RE.test(rawName)
          ? `iframe[name="${rawName}"]`
          : `oopif[${extraCount}]`;
        extraCount++;
        const safeUrl = cutText(sanitizeUrl(rawUrl) || "about:blank", MAX_FRAME_URL_CHARS);
        const crossOrigin = isCrossOriginByUrl(rawUrl);
        if (items.length < MAX_FRAME_SUMMARY_ITEMS) {
          items.push(`${fp} (${safeUrl}${crossOrigin ? ", cross-origin" : ""})`);
        }
      }
    } catch {
      /* 忽略页面已关闭或 frame 列表瞬时不可读 */
    }
  }
  const total = framePaths.size + extraCount;
  if (total === 0) return "";
  const more = total > items.length ? ` (+${total - items.length} more)` : "";
  return `\n# frames: ${total} — ${items.join("; ")}${more} (child frame DOM is not expanded by default; inspect via evaluate_script({ frameSelector }))`;
}

/** 通过 CDP `DOM.querySelector`（含深层穿透回退）解析 CSS `selector` 对应的 `backendNodeId`。 */
export async function resolveSelectorToBackendNodeId(
  cdp: CDPSession,
  selector: string,
): Promise<{ backendNodeId?: number; nodeId?: number; error?: string }> {
  try {
    await cdp.send("DOM.enable").catch(() => undefined);
    const doc = (await cdp.send("DOM.getDocument", { depth: 0 })) as {
      root?: { nodeId?: number };
    };
    const rootId = doc?.root?.nodeId;
    if (rootId) {
      const queried = (await cdp
        .send("DOM.querySelector", { nodeId: rootId, selector })
        .catch(() => undefined)) as { nodeId?: number } | undefined;
      if (queried?.nodeId && queried.nodeId > 0) {
        const desc = (await cdp
          .send("DOM.describeNode", { nodeId: queried.nodeId })
          .catch(() => undefined)) as { node?: { backendNodeId?: number } } | undefined;
        if (desc?.node?.backendNodeId && desc.node.backendNodeId > 0) {
          return { backendNodeId: desc.node.backendNodeId, nodeId: queried.nodeId };
        }
      }
    }
    // 兜底：经契约 766 统一原语穿透 shadowRoot 查找首个匹配元素并经 DOM.requestNode 获取 backendNodeId
    const objectId = await evaluateCdpObjectHandle(
      cdp,
      `(sel) => {
        const findDeep = (root) => {
          try {
            const hit = root.querySelector(sel);
            if (hit) return hit;
          } catch {
            return null;
          }
          const q = Array.from(root.children || []);
          let visited = 0;
          while (q.length > 0 && visited < 400) {
            const cur = q.shift();
            visited++;
            if (cur && cur.shadowRoot) {
              const sub = findDeep(cur.shadowRoot);
              if (sub) return sub;
            }
            if (cur && cur.children) {
              for (let i = 0; i < cur.children.length; i++) q.push(cur.children[i]);
            }
          }
          return null;
        };
        return findDeep(document);
      }`,
      selector,
    );
    if (!objectId) return {};
    try {
      const reqNode = (await cdp
        .send("DOM.requestNode", { objectId })
        .catch(() => undefined)) as { nodeId?: number } | undefined;
      if (reqNode?.nodeId && reqNode.nodeId > 0) {
        const desc = (await cdp
          .send("DOM.describeNode", { nodeId: reqNode.nodeId })
          .catch(() => undefined)) as { node?: { backendNodeId?: number } } | undefined;
        if (desc?.node?.backendNodeId && desc.node.backendNodeId > 0) {
          return { backendNodeId: desc.node.backendNodeId, nodeId: reqNode.nodeId };
        }
      }
      const descObj = (await cdp
        .send("DOM.describeNode", { objectId })
        .catch(() => undefined)) as { node?: { backendNodeId?: number } } | undefined;
      if (descObj?.node?.backendNodeId && descObj.node.backendNodeId > 0) {
        return { backendNodeId: descObj.node.backendNodeId };
      }
      return {};
    } finally {
      await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** 在 SnapNode 树中按 `backendNodeId` 查找局部子树根。 */
export function findSnapNodeByBackendNodeId(
  roots: SnapNode[],
  backendNodeId: number,
): SnapNode | undefined {
  const stack = [...roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.key && parseUidKey(node.key).backendNodeId === backendNodeId) {
      return node;
    }
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push(node.children[i]!);
    }
  }
  return undefined;
}

/** 结合 `selector` 定位局部快照子树（无 `selector` 时零开销返回空对象）。 */
export async function resolveSnapshotSelectorSubtree(
  cdp: CDPSession,
  roots: SnapNode[],
  rawSelector: unknown,
): Promise<{ targetNode?: SnapNode; selector?: string; error?: string }> {
  if (typeof rawSelector !== "string" || !rawSelector.trim()) return {};
  const selector = rawSelector.trim();
  const resolved = await resolveSelectorToBackendNodeId(cdp, selector);
  if (resolved.error) {
    return {
      selector,
      error: `SELECTOR_NOT_FOUND: failed to resolve selector "${selector}": ${resolved.error}`,
    };
  }
  if (!resolved.backendNodeId) {
    return {
      selector,
      error: `SELECTOR_NOT_FOUND: no DOM element matched selector "${selector}"`,
    };
  }
  const targetNode = findSnapNodeByBackendNodeId(roots, resolved.backendNodeId);
  if (!targetNode) {
    return {
      selector,
      error: `SELECTOR_NOT_FOUND: element matched by "${selector}" is not present in the accessibility tree (it may be hidden or ignored)`,
    };
  }
  return { targetNode, selector };
}

/** 构造 `snapshot` 的 uid 过期或 selector 未命中结构化错误 JSON。 */
export function formatSnapshotTargetErrorJson(params: {
  requestedUid: number;
  requestedSelector?: string;
  pageId?: string;
  url: string;
  message: string;
}): string {
  if (params.requestedSelector) {
    return JSON.stringify({
      ok: false,
      errorCode: "SELECTOR_NOT_FOUND",
      category: "arg",
      recoverable: true,
      retryable: false,
      selector: params.requestedSelector,
      ...(params.pageId ? { pageId: params.pageId } : {}),
      url: params.url,
      message: params.message,
    });
  }
  return JSON.stringify({
    ok: false,
    errorCode: "SNAPSHOT_STALE",
    category: "stale",
    recoverable: true,
    retryable: true,
    stale: true,
    requestedUid: params.requestedUid,
    ...(params.pageId ? { pageId: params.pageId } : {}),
    url: params.url,
    message: params.message,
  });
}
