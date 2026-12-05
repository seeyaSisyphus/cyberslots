/**
 * consoleSourceKind —— Console 与 Network 条目的来源归因（page / eval / extension / browser / unknown）与过滤（B-17）。
 *
 * 职责单一：纯函数，零 Electron / 零 Playwright / 零文件系统依赖；
 * 准确剥除末尾 `:line[:col]` 后再按协议与特征串分类，绝不把 `http://localhost:5173/...` 端口号误认作行号。
 */

export const SOURCE_KIND_VALUES = ["page", "eval", "extension", "browser", "unknown"] as const;
export type SourceKind = (typeof SOURCE_KIND_VALUES)[number];

export const SOURCE_FILTER_VALUES = ["all", "page", "eval", "extension", "browser"] as const;
export type SourceFilter = (typeof SOURCE_FILTER_VALUES)[number];

const EVAL_SOURCE_RE =
  /cyberslots-(?:eval|init)\.js|__puppeteer_evaluation_script__|^pptr:|^playwright|<anonymous>|debugger eval code|\bVM\d+\b/i;

const EXTENSION_SCHEME_RE = /^(?:chrome-extension|moz-extension|safari-extension|safari-web-extension|devtools):\/\//i;
const BROWSER_SCHEME_RE = /^(?:chrome|edge|electron):\/\/|^about:|^view-source:/i;
const PAGE_SCHEME_RE = /^(?:https?|file|blob|data|wss?):/i;

/** 剥除位置后缀 `:line[:col]`（保留 `https://host:5173/a.js` 中的端口）。 */
function stripSourceLocationSuffix(raw: string): string {
  const s = raw.trim();
  const schemeWithPath = /^([a-z][a-z0-9+.-]*:\/\/[^/]+(?:\/[^:]*)?)(?::\d+(?::\d+)?)?$/i.exec(s);
  if (schemeWithPath) return schemeWithPath[1]!;
  // 非 URL（如 `cyberslots-eval.js:12:3` 或 `VM42:1`）仅剥除纯数字行号尾段
  const bareLoc = /^(.+?)(?::\d+(?::\d+)?)$/.exec(s);
  if (bareLoc && !/^[a-z]+:\/\//i.test(bareLoc[1]!)) {
    return bareLoc[1]!;
  }
  return s;
}

/** 按来源 URL / 位置标识别归属类别。 */
export function classifySourceUrl(rawUrl?: string, _pageOrigin?: string): SourceKind {
  if (typeof rawUrl !== "string") return "unknown";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "unknown";
  if (trimmed.toLowerCase() === "eval") return "eval";
  if (EVAL_SOURCE_RE.test(trimmed)) return "eval";
  const clean = stripSourceLocationSuffix(trimmed);
  if (EVAL_SOURCE_RE.test(clean)) return "eval";
  if (EXTENSION_SCHEME_RE.test(clean)) return "extension";
  if (
    BROWSER_SCHEME_RE.test(clean) ||
    clean === "browser" ||
    clean === "renderer" ||
    clean === "internal"
  ) {
    return "browser";
  }
  if (PAGE_SCHEME_RE.test(clean) || clean === "pageerror") return "page";
  return "unknown";
}

/** 对 Console 条目做来源归因（优先 mappedSource / source，未命中时兜底从堆栈摘要文本识别）。 */
export function classifyConsoleEntrySource(
  entry: { source?: string; mappedSource?: string; text?: string },
  pageOrigin?: string,
): SourceKind {
  const fromMapped = classifySourceUrl(entry.mappedSource, pageOrigin);
  if (fromMapped !== "unknown") return fromMapped;
  const fromSource = classifySourceUrl(entry.source, pageOrigin);
  if (fromSource !== "unknown") return fromSource;
  if (typeof entry.text === "string" && entry.text) {
    if (EVAL_SOURCE_RE.test(entry.text)) return "eval";
    if (/(?:chrome-extension|moz-extension|devtools):\/\//i.test(entry.text)) return "extension";
    if (/(?:chrome|edge|electron):\/\//i.test(entry.text)) return "browser";
  }
  return "unknown";
}

/** 对 Network CDP `initiator` 做类型与发起源类别归因。 */
export function classifyNetworkInitiator(
  initiator?: { type?: string; url?: string; stackTopUrl?: string },
  pageOrigin?: string,
): { initiatorType: string; initiatorSourceKind: SourceKind } {
  const rawType = typeof initiator?.type === "string" && initiator.type.trim() ? initiator.type.trim() : "other";
  const candidateUrl = initiator?.url || initiator?.stackTopUrl;
  let kind = classifySourceUrl(candidateUrl, pageOrigin);
  if (kind === "unknown" && (rawType === "parser" || rawType === "navigation" || rawType === "Preflight")) {
    kind = "page";
  }
  return { initiatorType: rawType, initiatorSourceKind: kind };
}

/** 统计各类来源出现次数（仅输出非零计数，保持摘要紧凑）。 */
export function summarizeSourceKinds(kinds: Iterable<SourceKind>): Partial<Record<SourceKind, number>> {
  const out: Partial<Record<SourceKind, number>> = {};
  for (const kind of kinds) {
    out[kind] = (out[kind] ?? 0) + 1;
  }
  return out;
}

/** 按 Tool 参数 `source` 判断是否命中保留条件。 */
export function matchesSourceFilter(kind: SourceKind, filter?: SourceFilter): boolean {
  if (!filter || filter === "all") return true;
  return kind === filter;
}
