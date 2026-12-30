/**
 * toolArgSpecs/inspectArgs —— get_css_styles / code_coverage / get_issues / memory_snapshot /
 * audit_page / downloads 参数校验与摘要纯叶子（L0）。
 */

import { pathBaseName } from "@shared/remote";

import { L } from "../../i18n";
import {
  firstValidationError,
  optionalBooleanArg,
  optionalIntRangeArg,
} from "../argValidation";

export const MAX_CSS_PAGE_SIZE = 500;

export function validateCssStylesArgs(args: Record<string, unknown>): string | undefined {
  const hasUid = args.uid !== undefined;
  const hasSelector = args.selector !== undefined;
  if (!hasUid && !hasSelector) {
    return L(
      "get_css_styles 需要 uid 或 selector 参数",
      "get_css_styles requires uid or selector",
    );
  }
  if (hasUid && hasSelector) {
    return L(
      "get_css_styles 的 uid 与 selector 不能同时提供",
      "get_css_styles uid and selector cannot both be provided",
    );
  }
  if (hasUid && (typeof args.uid !== "number" || !Number.isInteger(args.uid) || args.uid < 1)) {
    return L("get_css_styles 需要有效的正整数 uid 参数", "get_css_styles requires a valid positive integer uid");
  }
  if (hasSelector && (typeof args.selector !== "string" || !args.selector.trim())) {
    return L("get_css_styles 的 selector 需要非空字符串", "get_css_styles selector must be a non-empty string");
  }
  if (
    args.pageSize !== undefined &&
    (typeof args.pageSize !== "number" ||
      !Number.isInteger(args.pageSize) ||
      args.pageSize < 1 ||
      args.pageSize > MAX_CSS_PAGE_SIZE)
  ) {
    return L(`pageSize 需为 1-${MAX_CSS_PAGE_SIZE} 的整数`, `pageSize must be an integer between 1 and ${MAX_CSS_PAGE_SIZE}`);
  }
  if (
    args.pageIdx !== undefined &&
    (typeof args.pageIdx !== "number" || !Number.isInteger(args.pageIdx) || args.pageIdx < 0)
  ) {
    return L("pageIdx 需为非负整数", "pageIdx must be a non-negative integer");
  }
  return undefined;
}

export function summarizeCssStylesArgs(args: Record<string, unknown>): string {
  const target =
    typeof args.uid === "number"
      ? `uid=${args.uid}`
      : typeof args.selector === "string" && args.selector.trim()
        ? `selector=${args.selector.trim()}`
        : "";
  const pageIdx = typeof args.pageIdx === "number" && args.pageIdx > 0 ? ` page=${args.pageIdx}` : "";
  return `${target}${pageIdx}`.trim();
}

export function validateCoverageArgs(args: Record<string, unknown>): string | undefined {
  if (args.action !== undefined && args.action !== "snapshot" && args.action !== "start" && args.action !== "stop") {
    return L("code_coverage 的 action 仅支持 snapshot/start/stop", "code_coverage action only supports snapshot/start/stop");
  }
  for (const k of ["js", "css", "reload", "callCount"] as const) {
    if (args[k] !== undefined && typeof args[k] !== "boolean") {
      return L(`code_coverage 的 ${k} 需要布尔值`, `code_coverage ${k} must be a boolean`);
    }
  }
  if (
    args.limit !== undefined &&
    (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)
  ) {
    return L("code_coverage 的 limit 需为 1-100 的整数", "code_coverage limit must be an integer between 1 and 100");
  }
  if (args.exclude !== undefined) {
    if (!Array.isArray(args.exclude) || args.exclude.length > 20 || args.exclude.some((item) => typeof item !== "string" || !item.trim() || item.length > 200)) {
      return L("code_coverage 的 exclude 需为最多 20 个非空 URL 子串（每个不超过 200 字符）", "code_coverage exclude must contain at most 20 non-empty URL substrings of at most 200 characters each");
    }
  }
  if (args.js === false && args.css === false) {
    return L("code_coverage 的 js 与 css 不能同时为 false", "code_coverage js and css cannot both be false");
  }
  return undefined;
}

export function summarizeCoverageArgs(args: Record<string, unknown>): string {
  const action = typeof args.action === "string" ? args.action : "snapshot";
  const targets = [args.js !== false ? "JS" : undefined, args.css !== false ? "CSS" : undefined]
    .filter(Boolean)
    .join("+");
  const reload = args.reload === true ? L("，含 reload", ", with reload") : "";
  return L(`采集代码覆盖率（${action} ${targets}${reload}）`, `Collect code coverage (${action} ${targets}${reload})`);
}

export function validateGetIssuesArgs(args: Record<string, unknown>): string | undefined {
  if (
    args.limit !== undefined &&
    (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200)
  ) {
    return L("get_issues 的 limit 需为 1-200 的整数", "get_issues limit must be an integer between 1 and 200");
  }
  if (args.code !== undefined && typeof args.code !== "string") {
    return L("get_issues 的 code 需要字符串", "get_issues code must be a string");
  }
  if (args.clear !== undefined && typeof args.clear !== "boolean") {
    return L("get_issues 的 clear 需要布尔值", "get_issues clear must be a boolean");
  }
  return undefined;
}

export function validateMemorySnapshotArgs(args: Record<string, unknown>): string | undefined {
  if (
    args.mode !== undefined &&
    args.mode !== "metrics" &&
    args.mode !== "gc" &&
    args.mode !== "sampling" &&
    args.mode !== "heap"
  ) {
    return L(
      "memory_snapshot 的 mode 仅支持 metrics/gc/sampling/heap",
      "memory_snapshot mode only supports metrics/gc/sampling/heap",
    );
  }
  if (
    args.durationMs !== undefined &&
    (typeof args.durationMs !== "number" || !Number.isInteger(args.durationMs) || args.durationMs < 0 || args.durationMs > 5000)
  ) {
    return L("memory_snapshot 的 durationMs 需为 0-5000 的整数", "memory_snapshot durationMs must be an integer between 0 and 5000");
  }
  if (args.mode !== "heap" && args.filePath !== undefined) {
    return L("memory_snapshot 仅 mode='heap' 支持指定 filePath", "memory_snapshot only supports filePath when mode='heap'");
  }
  if (
    args.filePath !== undefined &&
    (typeof args.filePath !== "string" || !args.filePath.trim() || args.filePath.includes("\0"))
  ) {
    return L("memory_snapshot 的 filePath 需为非空合法路径", "memory_snapshot filePath must be a non-empty valid path");
  }
  return undefined;
}

export function summarizeMemoryArgs(args: Record<string, unknown>): string {
  const mode = typeof args.mode === "string" ? args.mode : "metrics";
  if (mode === "heap") {
    return typeof args.filePath === "string" && args.filePath.trim()
      ? L(`导出 V8 堆快照（file=${pathBaseName(args.filePath.trim())}）`, `Export V8 heap snapshot (file=${pathBaseName(args.filePath.trim())})`)
      : L("导出 V8 堆快照（heap）", "Export V8 heap snapshot (heap)");
  }
  return L(`检查页面内存与 DOM 指标（${mode}）`, `Inspect page memory & DOM metrics (${mode})`);
}

export type AuditCategory =
  | "accessibility"
  | "contrast"
  | "best-practices"
  | "seo"
  | "performance";

export const ALL_AUDIT_CATEGORIES: readonly AuditCategory[] = [
  "accessibility",
  "contrast",
  "best-practices",
  "seo",
  "performance",
];

export function validateAuditArgs(args: Record<string, unknown>): string | undefined {
  if (args.categories !== undefined) {
    if (
      !Array.isArray(args.categories) ||
      args.categories.length === 0 ||
      args.categories.some((c) => !ALL_AUDIT_CATEGORIES.includes(String(c) as AuditCategory))
    ) {
      return L(
        `audit_page 的 categories 需为非空子集：${ALL_AUDIT_CATEGORIES.join("/")}`,
        `audit_page categories must be a non-empty subset of: ${ALL_AUDIT_CATEGORIES.join("/")}`,
      );
    }
  }
  return firstValidationError(
    optionalIntRangeArg("audit_page", "maxNodes", args.maxNodes, 1, 20),
    optionalBooleanArg("audit_page", "includePasses", args.includePasses),
  );
}

export function summarizeAuditArgs(args: Record<string, unknown>): string {
  const cats = Array.isArray(args.categories) ? args.categories.join(",") : "all";
  return L(`审计页面质量（${cats}）`, `Audit page quality (${cats})`);
}

export function validateDownloadsArgs(args: Record<string, unknown>): string | undefined {
  const action = args.action;
  if (action !== "list" && action !== "wait" && action !== "verify" && action !== "read") {
    return L(
      "downloads 的 action 需为 list/wait/verify/read",
      "downloads action must be list, wait, verify, or read",
    );
  }
  if ((action === "verify" || action === "read") && (typeof args.id !== "string" || !args.id.trim())) {
    return L(`downloads ${action} 需要非空 id`, `downloads ${action} requires a non-empty id`);
  }
  if (args.id !== undefined) {
    if (typeof args.id !== "string" || !args.id.trim()) {
      return L("downloads 的 id 需为非空字符串", "downloads id must be a non-empty string");
    }
    if (/[/\\\0:]|\.\./.test(args.id.trim())) {
      return L(
        `downloads ${action} 仅接受下载记录 id，禁止传入文件路径`,
        `downloads ${action} only accepts a download record id; file paths are forbidden`,
      );
    }
  }
  if (
    args.timeoutMs !== undefined &&
    (typeof args.timeoutMs !== "number" || !Number.isInteger(args.timeoutMs) || args.timeoutMs < 1000 || args.timeoutMs > 120_000)
  ) {
    return L("downloads 的 timeoutMs 需为 1000-120000 整数", "downloads timeoutMs must be an integer between 1000 and 120000");
  }
  return undefined;
}
