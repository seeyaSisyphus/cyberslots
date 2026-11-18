/**
 * navArgs —— 导航与新建/刷新标签页的参数校验与审计摘要（纯零依赖叶子，供 policy.ts 委托）。
 */

const MAX_STATIC_HTML_CHARS = 512 * 1024;
const VALID_WAIT_UNTIL = new Set(["commit", "domcontentloaded", "load", "networkidle"]);

export const NAV_WAIT_UNTIL_PROP = {
  type: "string",
  enum: ["commit", "domcontentloaded", "load", "networkidle"],
  description:
    "Lifecycle stage to wait for (default 'domcontentloaded'; pass 'commit' to inspect initial skeleton/loading states before in-flight API requests finish).",
} as const;

export const STATIC_HTML_PROP = {
  type: "string",
  maxLength: MAX_STATIC_HTML_CHARS,
  description:
    "Optional self-contained HTML harness injected via CDP Page.setDocumentContent without hitting SPA router fallback (url becomes optional when html is set).",
} as const;

export function isAllowedPolicyNavUrl(url: string): boolean {
  if (/^https?:\/\//i.test(url)) return true;
  if (/^about:blank$/i.test(url)) return true;
  if (/^data:text\/html(?:[;,]|$)/i.test(url) && url.length <= MAX_STATIC_HTML_CHARS) {
    return true;
  }
  return false;
}

function validateWaitUntil(toolName: string, raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !VALID_WAIT_UNTIL.has(raw)) {
    return `${toolName} 的 waitUntil 仅支持 commit/domcontentloaded/load/networkidle`;
  }
  return undefined;
}

function validateStaticHtml(toolName: string, raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    return `${toolName} 的 html 需要非空字符串`;
  }
  if (raw.length > MAX_STATIC_HTML_CHARS) {
    return `${toolName} 的 html 长度不能超过 ${MAX_STATIC_HTML_CHARS} 字符`;
  }
  return undefined;
}

function formatNavTargetSummary(url: unknown, html: unknown): string {
  const htmlLen = typeof html === "string" && html.trim() ? html.length : 0;
  if (typeof url === "string" && url) {
    if (/^data:/i.test(url)) return `data:text/html（${url.length} 字符）`;
    return htmlLen > 0 ? `${url} + 静态 HTML（${htmlLen} 字符）` : url;
  }
  if (htmlLen > 0) return `静态 HTML（${htmlLen} 字符）`;
  return "(无效 URL)";
}

export function validateNavigatePageArgs(args: Record<string, unknown>): string | undefined {
  const url = typeof args.url === "string" ? args.url : "";
  const htmlErr = validateStaticHtml("navigate_page", args.html);
  if (htmlErr) return htmlErr;
  const hasHtml = typeof args.html === "string" && args.html.trim().length > 0;
  if (!url && !hasHtml) return "navigate_page 需要 url 或 html 参数";
  if (url && !isAllowedPolicyNavUrl(url)) {
    return "仅允许 http(s)、about:blank 或 data:text/html 导航（file:/javascript: 等被禁止）";
  }
  const waitErr = validateWaitUntil("navigate_page", args.waitUntil);
  if (waitErr) return waitErr;
  if (args.ignoreCache !== undefined && typeof args.ignoreCache !== "boolean") {
    return "navigate_page 的 ignoreCache 需要布尔值";
  }
  if (args.initScript !== undefined && (typeof args.initScript !== "string" || !args.initScript.trim())) {
    return "navigate_page 的 initScript 需要非空字符串";
  }
  return undefined;
}

export function validateReloadArgs(args: Record<string, unknown>): string | undefined {
  if (args.ignoreCache !== undefined && typeof args.ignoreCache !== "boolean") {
    return "reload 的 ignoreCache 需要布尔值";
  }
  return validateWaitUntil("reload", args.waitUntil);
}

export function validateNewPageArgs(args: Record<string, unknown>): string | undefined {
  const url = typeof args.url === "string" ? args.url : "";
  if (url && !isAllowedPolicyNavUrl(url)) {
    return "new_page 的 url 仅允许 http(s)、about:blank 或 data:text/html";
  }
  const htmlErr = validateStaticHtml("new_page", args.html);
  if (htmlErr) return htmlErr;
  const waitErr = validateWaitUntil("new_page", args.waitUntil);
  if (waitErr) return waitErr;
  if (
    (args.width !== undefined || args.height !== undefined) &&
    (typeof args.width !== "number" ||
      !Number.isFinite(args.width) ||
      !Number.isInteger(args.width) ||
      args.width < 1 ||
      args.width > 4096 ||
      typeof args.height !== "number" ||
      !Number.isFinite(args.height) ||
      !Number.isInteger(args.height) ||
      args.height < 1 ||
      args.height > 4096)
  ) {
    return "new_page 的 width/height 必须同时为 1-4096 整数";
  }
  if (
    args.deviceScaleFactor !== undefined &&
    (typeof args.deviceScaleFactor !== "number" ||
      !Number.isFinite(args.deviceScaleFactor) ||
      args.deviceScaleFactor < 0.25 ||
      args.deviceScaleFactor > 4)
  ) {
    return "new_page 的 deviceScaleFactor 需在 0.25-4 之间";
  }
  if (args.mobile !== undefined && typeof args.mobile !== "boolean") {
    return "new_page 的 mobile 需要布尔值";
  }
  if (args.foreground !== undefined && typeof args.foreground !== "boolean") {
    return "new_page 的 foreground 需要布尔值";
  }
  if (
    args.isolatedContext !== undefined &&
    typeof args.isolatedContext !== "boolean" &&
    (typeof args.isolatedContext !== "string" || !args.isolatedContext.trim())
  ) {
    return "new_page 的 isolatedContext 需要布尔值或非空上下文名称字符串";
  }
  return undefined;
}

export function summarizeNavigatePageArgs(args: Record<string, unknown>): string {
  const wait = typeof args.waitUntil === "string" ? ` (${args.waitUntil})` : "";
  return `导航 → ${formatNavTargetSummary(args.url, args.html)}${wait}`;
}

export function summarizeReloadArgs(args: Record<string, unknown>): string {
  return typeof args.waitUntil === "string" ? `刷新页面 (${args.waitUntil})` : "刷新页面";
}

export function summarizeNewPageArgs(args: Record<string, unknown>): string {
  const fg = args.foreground === true ? "前台" : "";
  const hasUrl = typeof args.url === "string" && args.url.length > 0;
  const hasHtml = typeof args.html === "string" && args.html.trim().length > 0;
  if (hasUrl || hasHtml) {
    return `新建${fg}标签页并导航 ${formatNavTargetSummary(args.url, args.html)}`;
  }
  return `新建${fg}标签页`;
}
