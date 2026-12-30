/**
 * navArgs —— 导航与新建/刷新标签页的参数校验与审计摘要（纯零依赖叶子，供 policy.ts 委托）。
 */

import {
  firstValidationError,
  optionalBooleanArg,
  optionalEnumArg,
  optionalFiniteRangeArg,
  optionalNonEmptyStringArg,
} from "./argValidation";
import { L } from "../i18n";

const MAX_STATIC_HTML_CHARS = 512 * 1024;
const VALID_WAIT_UNTIL = new Set(["commit", "domcontentloaded", "load", "networkidle", "network-quiet"]);

export const NAV_WAIT_UNTIL_PROP = {
  type: "string",
  enum: ["commit", "domcontentloaded", "load", "networkidle", "network-quiet"],
} as const;

export const STATIC_HTML_PROP = {
  type: "string",
  maxLength: MAX_STATIC_HTML_CHARS,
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
  return optionalEnumArg(toolName, "waitUntil", raw, VALID_WAIT_UNTIL);
}

function validateStaticHtml(toolName: string, raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    return L(`${toolName} 的 html 需要非空字符串`, `${toolName} html must be a non-empty string`);
  }
  if (raw.length > MAX_STATIC_HTML_CHARS) {
    return L(
      `${toolName} 的 html 长度不能超过 ${MAX_STATIC_HTML_CHARS} 字符`,
      `${toolName} html must not exceed ${MAX_STATIC_HTML_CHARS} characters`,
    );
  }
  return undefined;
}

function formatNavTargetSummary(url: unknown, html: unknown): string {
  const htmlLen = typeof html === "string" && html.trim() ? html.length : 0;
  if (typeof url === "string" && url) {
    if (/^data:/i.test(url)) return L(`data:text/html（${url.length} 字符）`, `data:text/html (${url.length} chars)`);
    return htmlLen > 0 ? L(`${url} + 静态 HTML（${htmlLen} 字符）`, `${url} + static HTML (${htmlLen} chars)`) : url;
  }
  if (htmlLen > 0) return L(`静态 HTML（${htmlLen} 字符）`, `static HTML (${htmlLen} chars)`);
  return L("(无效 URL)", "(invalid URL)");
}

function validateInitScriptCombo(toolName: string, args: Record<string, unknown>): string | undefined {
  const err = firstValidationError(
    optionalNonEmptyStringArg(toolName, "initScript", args.initScript),
    optionalNonEmptyStringArg(toolName, "initScriptPath", args.initScriptPath),
    optionalBooleanArg(toolName, "persistInitScript", args.persistInitScript),
  );
  if (err) return err;
  if (typeof args.initScript === "string" && args.initScript.trim() && typeof args.initScriptPath === "string" && args.initScriptPath.trim()) {
    return L(`${toolName} 的 initScript 与 initScriptPath 不能同时提供`, `${toolName} initScript and initScriptPath cannot both be provided`);
  }
  return undefined;
}

export function validateNavigatePageArgs(args: Record<string, unknown>): string | undefined {
  const url = typeof args.url === "string" ? args.url : "";
  const htmlErr = validateStaticHtml("navigate_page", args.html);
  if (htmlErr) return htmlErr;
  const hasHtml = typeof args.html === "string" && args.html.trim().length > 0;
  if (!url && !hasHtml)
    return L("navigate_page 需要 url 或 html 参数", "navigate_page requires url or html parameter");
  if (url && !isAllowedPolicyNavUrl(url)) {
    return L(
      "仅允许 http(s)、about:blank 或 data:text/html 导航（file:/javascript: 等被禁止）",
      "Only http(s), about:blank, or data:text/html navigation is allowed (file:/javascript: etc. are forbidden)",
    );
  }
  if (args.certificateFingerprint !== undefined) {
    if (typeof args.certificateFingerprint !== "string" || !args.certificateFingerprint.trim() || args.certificateFingerprint.length > 512) {
      return L("certificateFingerprint 需为非空且不超过 512 字符的字符串", "certificateFingerprint must be a non-empty string of at most 512 characters");
    }
    if (!/^https:\/\//i.test(url)) {
      return L("certificateFingerprint 仅可用于 https 导航", "certificateFingerprint is only allowed for https navigation");
    }
  }
  return firstValidationError(
    validateWaitUntil("navigate_page", args.waitUntil),
    optionalEnumArg("navigate_page", "routeMode", args.routeMode, ["document", "spa"]),
    args.routeMode === "spa" && hasHtml
      ? L("routeMode='spa' 不能与 html 同时使用", "routeMode='spa' cannot be combined with html")
      : undefined,
    args.routeMode === "spa" && (args.ignoreCache === true || args.certificateFingerprint !== undefined)
      ? L("routeMode='spa' 不支持 ignoreCache 或 certificateFingerprint", "routeMode='spa' does not support ignoreCache or certificateFingerprint")
      : undefined,
    optionalBooleanArg("navigate_page", "ignoreCache", args.ignoreCache),
    validateInitScriptCombo("navigate_page", args),
  );
}

export function validateReloadArgs(args: Record<string, unknown>): string | undefined {
  return firstValidationError(
    optionalBooleanArg("reload", "ignoreCache", args.ignoreCache),
    validateInitScriptCombo("reload", args),
    validateWaitUntil("reload", args.waitUntil),
  );
}

export function validateHistoryNavArgs(
  toolName: "go_back" | "go_forward",
  args: Record<string, unknown>,
): string | undefined {
  return firstValidationError(
    validateWaitUntil(toolName, args.waitUntil),
    validateInitScriptCombo(toolName, args),
  );
}

export function validateNewPageArgs(args: Record<string, unknown>): string | undefined {
  const url = typeof args.url === "string" ? args.url : "";
  const hasHtml = typeof args.html === "string" && args.html.trim().length > 0;
  if (url && hasHtml) {
    return L("new_page 的 url 与 html 参数不能同时提供", "new_page url and html cannot both be provided");
  }
  if (url && !isAllowedPolicyNavUrl(url)) {
    return L(
      "new_page 的 url 仅允许 http(s)、about:blank 或 data:text/html",
      "new_page url only allows http(s), about:blank, or data:text/html",
    );
  }
  if (args.certificateFingerprint !== undefined) {
    if (
      typeof args.certificateFingerprint !== "string" ||
      !args.certificateFingerprint.trim() ||
      args.certificateFingerprint.length > 512
    ) {
      return L(
        "certificateFingerprint 需为非空且不超过 512 字符的字符串",
        "certificateFingerprint must be a non-empty string of at most 512 characters",
      );
    }
    if (!/^https:\/\//i.test(url)) {
      return L(
        "certificateFingerprint 仅可用于 https 导航",
        "certificateFingerprint is only allowed for https navigation",
      );
    }
  }
  const err = firstValidationError(
    validateStaticHtml("new_page", args.html),
    validateWaitUntil("new_page", args.waitUntil),
    validateInitScriptCombo("new_page", args),
  );
  if (err) return err;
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
    return L("new_page 的 width/height 必须同时为 1-4096 整数", "new_page width/height must both be integers between 1 and 4096");
  }
  const optErr = firstValidationError(
    optionalFiniteRangeArg("new_page", "deviceScaleFactor", args.deviceScaleFactor, 0.25, 4),
    optionalBooleanArg("new_page", "mobile", args.mobile),
    optionalBooleanArg("new_page", "foreground", args.foreground),
    optionalBooleanArg("new_page", "keepAlive", args.keepAlive),
  );
  if (optErr) return optErr;
  if (
    args.isolatedContext !== undefined &&
    typeof args.isolatedContext !== "boolean" &&
    (typeof args.isolatedContext !== "string" || !args.isolatedContext.trim())
  ) {
    return L(
      "new_page 的 isolatedContext 需要布尔值或非空上下文名称字符串",
      "new_page isolatedContext must be a boolean or non-empty context name string",
    );
  }
  return undefined;
}

function certTrustSummaryBadge(args: Record<string, unknown>): string {
  return typeof args.certificateFingerprint === "string" && args.certificateFingerprint.trim()
    ? L(" [信任自签证书]", " [trust self-signed cert]")
    : "";
}

export function summarizeNavigatePageArgs(args: Record<string, unknown>): string {
  const wait = typeof args.waitUntil === "string" ? ` (${args.waitUntil})` : "";
  const target = formatNavTargetSummary(args.url, args.html);
  return `${L(`导航 → ${target}${wait}`, `Navigate -> ${target}${wait}`)}${certTrustSummaryBadge(args)}`;
}

export function summarizeReloadArgs(args: Record<string, unknown>): string {
  return typeof args.waitUntil === "string"
    ? L(`刷新页面 (${args.waitUntil})`, `Reload page (${args.waitUntil})`)
    : L("刷新页面", "Reload page");
}

export function summarizeNewPageArgs(args: Record<string, unknown>): string {
  const fg = args.foreground === true ? L("前台", "foreground ") : "";
  const hasUrl = typeof args.url === "string" && args.url.length > 0;
  const hasHtml = typeof args.html === "string" && args.html.trim().length > 0;
  const certBadge = certTrustSummaryBadge(args);
  if (hasUrl || hasHtml) {
    const target = formatNavTargetSummary(args.url, args.html);
    return `${L(`新建${fg}标签页并导航 ${target}`, `Open ${fg}tab and navigate to ${target}`)}${certBadge}`;
  }
  return `${L(`新建${fg}标签页`, `Open ${fg}tab`)}${certBadge}`;
}
