/**
 * 快照 CDP 线型 + 纯参数工具（从 BrowserService 搬出的减法叶子，契约 448/452）。
 *
 * 为什么单独成文件：`BrowserService.ts` 是 arch-budget 零余量的热文件；这些函数
 * 零 electron 运行时依赖（Page 仅 type），只做 DOM/AX 线型折算与入参夹取 —— 放成
 * 叶子既让热文件净减，又能被 vitest 直测。
 */

import type { Page } from "playwright-core";

/** DOM 信息缓存项：backendNodeId → 所属 frameId / loaderId + 是否 password 输入及控件特征。 */
export interface DomInfoEntry {
  loaderId?: string;
  frameId?: string;
  password: boolean;
  tagName?: string;
  inputType?: string;
  ariaHidden?: boolean;
}

/** CDP Accessibility.AXNode 的最小线型（只取用到的字段）。 */
export interface AxNodeWire {
  nodeId: string;
  ignored?: boolean;
  ignoredReasons?: Array<{ name: string; value?: { value?: unknown } }>;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  childIds?: string[];
  backendDOMNodeId?: number;
}

/** CDP DOM.Node 的最小线型（pierce:true 后含 contentDocument/shadowRoots）。 */
export interface DomNodeWire {
  nodeName: string;
  backendNodeId: number;
  /** 文档节点携带 frameId（loaderId 折算的依据）。 */
  frameId?: string;
  /** 扁平 [name, value, ...] 数组。 */
  attributes?: string[];
  children?: DomNodeWire[];
  contentDocument?: DomNodeWire;
  shadowRoots?: DomNodeWire[];
  templateContent?: DomNodeWire;
}

/** CDP Page.FrameTree 的最小线型。 */
export interface FrameTreeWire {
  frame: { id: string; loaderId: string; name?: string; url?: string };
  childFrames?: FrameTreeWire[];
}

export function axValueText(v: { value?: unknown } | undefined): string {
  const raw = v?.value;
  return raw === undefined || raw === null ? "" : String(raw);
}

/** frameId → loaderId（Page.getFrameTree 递归）。 */
export function collectFrameLoaders(
  tree: FrameTreeWire,
  out = new Map<string, string>(),
): Map<string, string> {
  if (tree?.frame?.id && tree.frame.loaderId) {
    out.set(tree.frame.id, tree.frame.loaderId);
  }
  for (const c of tree?.childFrames ?? []) collectFrameLoaders(c, out);
  return out;
}

/** frameId → parentFrameId（跨源 OOPIF 坐标累加祖先链查询）。 */
export function collectFrameParents(
  tree: FrameTreeWire,
  parentId?: string,
  out = new Map<string, string>(),
): Map<string, string> {
  if (parentId) out.set(tree.frame.id, parentId);
  for (const c of tree.childFrames ?? []) collectFrameParents(c, tree.frame.id, out);
  return out;
}

export function extractDomNodeTraits(
  node: { nodeName?: string; attributes?: string[] } | undefined,
): { tagName?: string; inputType?: string; ariaHidden?: boolean; password: boolean } {
  if (!node) return { password: false };
  const rawName = (node.nodeName ?? "").toLowerCase();
  const tagName = rawName && !rawName.startsWith("#") ? rawName : undefined;
  let inputType: string | undefined;
  let ariaHidden: boolean | undefined;
  const attrs = node.attributes;
  if (attrs) {
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      const k = attrs[i]?.toLowerCase();
      const v = attrs[i + 1]?.toLowerCase();
      if (k === "type" && tagName === "input") inputType = v || "text";
      else if (k === "aria-hidden" && v === "true") ariaHidden = true;
    }
  }
  const password = tagName === "input" && inputType === "password";
  return {
    ...(tagName ? { tagName } : {}),
    ...(inputType ? { inputType } : {}),
    ...(ariaHidden ? { ariaHidden } : {}),
    password,
  };
}

export function isPasswordDomNode(
  node: { nodeName?: string; attributes?: string[] } | undefined,
): boolean {
  return extractDomNodeTraits(node).password;
}

/** frame 树 loader 签名：frameId+loaderId 全量排序拼串 —— iframe 加载/主帧导航都会变。 */
export function loaderSignature(loaders: Map<string, string>): string {
  return [...loaders.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([frameId, loaderId]) => frameId + ":" + loaderId)
    .join("|");
}

/** 走 pierce 后的 DOM 树：backendNodeId → loaderId/frameId（文档节点携带 frameId，
 *  子节点继承；根 #document 在新版 Chrome 下可能缺 frameId —— 调用侧传入
 *  主帧 loaderId 兜底）与 password 标记（input type=password 的 value 必须剥离）。 */
export function collectDomInfo(
  node: DomNodeWire,
  inheritedLoader: string | undefined,
  loaderByFrame: Map<string, string>,
  out: Map<number, DomInfoEntry>,
  inheritedFrameId?: string,
): void {
  let loader = inheritedLoader;
  let frameId = inheritedFrameId;
  if (
    node.nodeName === "#document" &&
    node.frameId &&
    loaderByFrame.has(node.frameId)
  ) {
    loader = loaderByFrame.get(node.frameId);
    frameId = node.frameId;
  }
  const traits = extractDomNodeTraits(node);
  out.set(node.backendNodeId, {
    loaderId: loader,
    ...(frameId ? { frameId } : {}),
    ...traits,
  });
  for (const c of node.children ?? [])
    collectDomInfo(c, loader, loaderByFrame, out, frameId);
  if (node.contentDocument)
    collectDomInfo(node.contentDocument, loader, loaderByFrame, out, frameId);
  for (const sr of node.shadowRoots ?? [])
    collectDomInfo(sr, loader, loaderByFrame, out, frameId);
  if (node.templateContent)
    collectDomInfo(node.templateContent, loader, loaderByFrame, out, frameId);
}

/** 空白/新标签页判定（日常模式只认领这类页，绝不抢用户正在用的标签）。 */
export function isBlankPage(page: Page): boolean {
  const u = page.url();
  return (
    !u ||
    u === "about:blank" ||
    u.startsWith("chrome://newtab") ||
    u.startsWith("edge://newtab")
  );
}

/** 坐标参数归一：非有限数回落 0（validateArgs 已拦硬错，这里是防御）。 */
export function numArg(v: unknown, dflt: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : dflt;
}

/** 整数入参夹取：非有限数回落 fallback，结果夹在 [1, max]。 */
export function clampInt(v: unknown, max: number, fallback: number): number {
  const n =
    typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : fallback;
  return Math.max(1, Math.min(n, max));
}

/** 日志摘要用：URL → 小写 host；非法 URL 返回空。 */
export function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** wait_for 超时预算：夹在 500ms 与调用方上限（工具预算）之间。 */
export function clampWaitMs(v: unknown, max: number): number {
  const n =
    typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 10_000;
  return Math.max(500, Math.min(n, max));
}

/** extract_content 字符预算：夹在 500 与上限之间。 */
export function clampChars(v: unknown, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : max;
  return Math.max(500, Math.min(n, max));
}

/** 源站比对键：常规 origin 归一小写，opaque origin 退化到去 fragment 的 URL。 */
export function originKeyOfUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return u.origin === "null" ? rawUrl.split("#")[0] || "" : u.origin.toLowerCase();
  } catch {
    return rawUrl.split("#")[0] || "";
  }
}

/** 安全读取 page.url()（兼容仅 mock 部分方法的极简替身）。 */
export function safePageUrl(page: Page | undefined): string {
  return page && typeof page.url === "function" ? page.url() : "";
}

/** 校验 inspect/read 异步快照期间页面或快照源站是否已发生非预期切换。 */
export function inspectOriginChanged(
  page: Page,
  snapUrl: string,
  pageOriginBefore: string,
  expectedOrigin?: string,
): boolean {
  const hasUrl = typeof page?.url === "function";
  const curPageOrigin = hasUrl ? originKeyOfUrl(page.url()) : "";
  const snapOrigin = originKeyOfUrl(snapUrl);
  if (expectedOrigin !== undefined) {
    return (hasUrl && curPageOrigin !== expectedOrigin) || snapOrigin !== expectedOrigin;
  }
  return (
    (hasUrl && curPageOrigin !== pageOriginBefore) ||
    (!!pageOriginBefore && pageOriginBefore !== "about:blank" && snapOrigin !== pageOriginBefore)
  );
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
