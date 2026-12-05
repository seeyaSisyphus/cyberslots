/**
 * coverageTool —— `code_coverage` CDP JS/CSS 代码覆盖率采集工具（对标 Chrome DevTools Coverage 面板）。
 *
 * 支持两种模式：
 *  - `action="snapshot"`（默认）：开启采集 → 可选 `reload=true` 测冷启动 → 读取精准字节覆盖率并关闭追踪；
 *  - `action="start"` / `"stop"`：跨交互流程分段测量 JS (`Profiler.startPreciseCoverage`) 与 CSS
 *    (`CSS.startRuleUsageTracking`) 覆盖率。
 *
 * 区间合并严谨性：V8 ScriptCoverage 存在嵌套函数/块级子区间，CSS ruleUsage 亦可能有重叠规则；
 * 统一用边界扫描 / 区间归并精确统计已用字节数，绝不重复计费；所有脚本/样式表 URL 均经 `redactUrlForTool` 脱敏。
 */

import { createHash } from "node:crypto";
import type { CDPSession, Page } from "playwright-core";

import { cutText } from "@shared/text";
import { maskSensitiveInlineText } from "@shared/sensitiveText";
import { L } from "../i18n";
import { withTimeout } from "../util/async";
import { redactUrlForTool } from "../util/urlRedact";
import { buildTargetIdentity, sanitizeTargetTitle, sanitizeTargetUrl } from "./actionTargetEcho";
import { settleDomQuiet } from "./domQuiet";
import { inspectOriginChangedText } from "./approvalText";
import { invalidatePageCaches } from "./pageRuntime";
import type { BrowserToolDef } from "./policy";
import { PAGE_ID_GUARD_PROP } from "./policyCoreSchemas";
import type { CoverageCarryoverSegment } from "./coverageMigration";
import type { PageRef } from "./pageRef";
import { originKeyOfUrl } from "./snapshotWire";
import { textResult, type PageToolResult } from "./toolResult";

export interface ScriptCoverageRange {
  startOffset: number;
  endOffset: number;
  count: number;
}

export interface ScriptCoverageFunction {
  functionName?: string;
  ranges: ScriptCoverageRange[];
  isBlockCoverage?: boolean;
}

export interface CssRuleUsageEntry {
  styleSheetId: string;
  startOffset: number;
  endOffset: number;
  used: boolean;
}

export interface CoverageResourceReport {
  type: "js" | "css";
  url: string;
  totalBytes: number;
  usedBytes: number;
  unusedBytes: number;
  usedPct: number;
  rangesCount: number;
  unit?: "utf8-bytes" | "utf16-code-units";
  protocolAnomaly?: boolean;
  /** 内部字段：已覆盖区间与源版本签名（供跨导航多段归并去重，对外报告剥除）。 */
  usedIntervals?: Array<[number, number]>;
  sourceSig?: string;
}

export interface CodeCoverageSession {
  cdp: CDPSession;
  page: Page;
  js: boolean;
  css: boolean;
  callCount?: boolean;
  jsStarted?: boolean;
  cssStarted?: boolean;
  metaTruncated?: boolean;
  stopping?: boolean;
  expectedOrigin?: string;
  startedAt: number;
  originalStartedAt?: number;
  resumedCount?: number;
  carriedSegments?: CoverageCarryoverSegment[];
  scripts: Map<string, { url: string; length?: number }>;
  stylesheets: Map<string, { url: string; length?: number }>;
  offListeners: () => void;
  disposed?: boolean;
}

export interface CoverageGuardOptions {
  expectedOrigin?: string;
  assertContext?: () => string | undefined;
  pageId?: string;
}

class CoverageGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoverageGuardError";
  }
}

const MAX_COVERAGE_META = 2_000;
const COVERAGE_CDP_OP_TIMEOUT_MS = 8_000;
const COVERAGE_SOURCE_TIMEOUT_MS = 1_500;
const COVERAGE_SOURCE_TOTAL_BUDGET_MS = 5_000;

export interface CoverageToolHost {
  cdpSession: (ref: PageRef, page: Page) => Promise<CDPSession>;
  refreshPageInfo: (ref: PageRef, page: Page) => Promise<void>;
  spill?: (tool: string, text: string) => string;
}

export const CODE_COVERAGE_TOOL_DEF: BrowserToolDef = {
  name: "code_coverage",
  tier: "inspect",
  description:
    "Measure JS/CSS byte coverage via CDP Profiler/CSS tracking ('snapshot' with optional reload, or 'start'/'stop').",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      action: {
        type: "string",
        enum: ["snapshot", "start", "stop"],
        description: "Mode: 'snapshot' (default), 'start', or 'stop'.",
      },
      js: { type: "boolean", description: "Track JS (default true)." },
      css: { type: "boolean", description: "Track CSS (default true)." },
      reload: {
        type: "boolean",
        description: "Reload after start (snapshot/start, default false).",
      },
      callCount: {
        type: "boolean",
        description: "Include JS call counts (default false).",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "Max entries sorted by unusedBytes desc (default 30).",
      },
    },
  },
};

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

function buildUtf16ToUtf8Map(src: string, sortedPts: readonly number[]): { map: Map<number, number>; totalUtf8: number } {
  const map = new Map<number, number>();
  const totalUtf8 = Buffer.byteLength(src, "utf8");
  if (totalUtf8 === src.length) {
    for (const p of sortedPts) map.set(p, Math.min(p, src.length));
    return { map, totalUtf8 };
  }
  let prevU16 = 0;
  let utf8Pos = 0;
  for (const p of sortedPts) {
    let clamped = Math.max(0, Math.min(src.length, p));
    if (
      clamped > 0 &&
      clamped < src.length &&
      src.charCodeAt(clamped) >= 0xdc00 &&
      src.charCodeAt(clamped) <= 0xdfff &&
      src.charCodeAt(clamped - 1) >= 0xd800 &&
      src.charCodeAt(clamped - 1) <= 0xdbff
    ) {
      clamped--;
    }
    if (clamped > prevU16) {
      utf8Pos += Buffer.byteLength(src.slice(prevU16, clamped), "utf8");
      prevU16 = clamped;
    }
    map.set(p, utf8Pos);
  }
  return { map, totalUtf8 };
}

interface HeapItem {
  end: number;
  len: number;
  order: number;
  count: number;
}

function heapLess(a: HeapItem, b: HeapItem): boolean {
  return a.len !== b.len ? a.len < b.len : a.order > b.order;
}

function heapPush(heap: HeapItem[], item: HeapItem): void {
  heap.push(item);
  let i = heap.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (heapLess(heap[i]!, heap[p]!)) {
      [heap[i], heap[p]] = [heap[p]!, heap[i]!];
      i = p;
    } else break;
  }
}

function heapPop(heap: HeapItem[]): void {
  const last = heap.pop();
  if (heap.length === 0 || !last) return;
  heap[0] = last;
  let i = 0;
  for (;;) {
    const l = i * 2 + 1;
    const r = l + 1;
    let best = i;
    if (l < heap.length && heapLess(heap[l]!, heap[best]!)) best = l;
    if (r < heap.length && heapLess(heap[r]!, heap[best]!)) best = r;
    if (best === i) break;
    [heap[i], heap[best]] = [heap[best]!, heap[i]!];
    i = best;
  }
}

/** O(N log N) 扫描线精确计算嵌套 V8 ScriptCoverage ranges 的已用字节数，支持 UTF-16→UTF-8 映射与交叉异常检出。 */
export function computeJsUsedBytes(
  functions: readonly ScriptCoverageFunction[],
  sourceText?: string,
): {
  usedBytes: number;
  maxEndOffset: number;
  rangesCount: number;
  usedIntervals: Array<[number, number]>;
  totalSourceBytes?: number;
  protocolAnomaly?: boolean;
} {
  const allRanges: Array<{ start: number; end: number; count: number; len: number; order: number }> = [];
  const pointsSet = new Set<number>();
  let maxEndOffset = 0;
  let protocolAnomaly = false;
  let order = 0;

  for (const fn of functions) {
    for (const r of fn.ranges ?? []) {
      if (!Number.isFinite(r.startOffset) || !Number.isFinite(r.endOffset) || !Number.isFinite(r.count)) {
        protocolAnomaly = true;
        continue;
      }
      if (r.startOffset < 0 || r.endOffset < r.startOffset) protocolAnomaly = true;
      if (typeof sourceText === "string" && r.endOffset > sourceText.length) protocolAnomaly = true;
      const start = Math.max(0, Math.floor(r.startOffset));
      const end = Math.max(start, Math.floor(r.endOffset));
      if (end <= start) continue;
      allRanges.push({ start, end, count: r.count, len: end - start, order: order++ });
      pointsSet.add(start);
      pointsSet.add(end);
      if (end > maxEndOffset) maxEndOffset = end;
    }
  }
  if (allRanges.length === 0) {
    const totalSourceBytes = typeof sourceText === "string" ? Buffer.byteLength(sourceText, "utf8") : undefined;
    return {
      usedBytes: 0,
      maxEndOffset: 0,
      rangesCount: 0,
      usedIntervals: [],
      ...(totalSourceBytes !== undefined ? { totalSourceBytes } : {}),
      ...(protocolAnomaly ? { protocolAnomaly } : {}),
    };
  }

  allRanges.sort((a, b) => a.start - b.start || b.len - a.len || a.order - b.order);
  // 检测非嵌套交叉区间
  const nestStack: number[] = [];
  for (const r of allRanges) {
    while (nestStack.length > 0 && nestStack[nestStack.length - 1]! <= r.start) nestStack.pop();
    if (nestStack.length > 0 && r.end > nestStack[nestStack.length - 1]!) {
      protocolAnomaly = true;
    }
    nestStack.push(r.end);
  }

  const pts = [...pointsSet].sort((a, b) => a - b);
  const utfMap = typeof sourceText === "string" ? buildUtf16ToUtf8Map(sourceText, pts) : undefined;
  const uPos = (pt: number): number => (utfMap ? utfMap.map.get(pt)! : pt);

  const heap: HeapItem[] = [];
  let rIdx = 0;
  let usedBytes = 0;
  const usedIntervals: Array<[number, number]> = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const p = pts[i]!;
    const pNext = pts[i + 1]!;
    while (rIdx < allRanges.length && allRanges[rIdx]!.start <= p) {
      const r = allRanges[rIdx++]!;
      if (r.end > p) heapPush(heap, { end: r.end, len: r.len, order: r.order, count: r.count });
    }
    while (heap.length > 0 && heap[0]!.end <= p) heapPop(heap);
    if (heap.length > 0 && heap[0]!.count > 0) {
      const segS = uPos(p);
      const segE = uPos(pNext);
      if (segE > segS) {
        usedBytes += segE - segS;
        const last = usedIntervals[usedIntervals.length - 1];
        if (last && last[1] >= segS) {
          if (segE > last[1]) last[1] = segE;
        } else {
          usedIntervals.push([segS, segE]);
        }
      }
    }
  }

  return {
    usedBytes,
    maxEndOffset: utfMap ? utfMap.totalUtf8 : maxEndOffset,
    rangesCount: allRanges.length,
    usedIntervals,
    ...(utfMap ? { totalSourceBytes: utfMap.totalUtf8 } : {}),
    ...(protocolAnomaly ? { protocolAnomaly } : {}),
  };
}

/** 合并重叠 CSS 已用规则区间，计算样式表已用字节数（支持 UTF-16→UTF-8 映射）。 */
export function computeCssUsedBytes(
  rules: readonly Pick<CssRuleUsageEntry, "startOffset" | "endOffset" | "used">[],
  sourceText?: string,
): {
  usedBytes: number;
  maxEndOffset: number;
  rangesCount: number;
  usedIntervals: Array<[number, number]>;
  totalSourceBytes?: number;
  protocolAnomaly?: boolean;
} {
  const usedSpans: Array<[number, number]> = [];
  const ptsSet = new Set<number>();
  let maxEndOffset = 0;
  let rangesCount = 0;
  let protocolAnomaly = false;
  for (const r of rules) {
    if (!Number.isFinite(r.startOffset) || !Number.isFinite(r.endOffset)) {
      protocolAnomaly = true;
      continue;
    }
    if (r.startOffset < 0 || r.endOffset < r.startOffset) protocolAnomaly = true;
    if (typeof sourceText === "string" && r.endOffset > sourceText.length) protocolAnomaly = true;
    const start = Math.max(0, Math.floor(r.startOffset));
    const end = Math.max(start, Math.floor(r.endOffset));
    if (end > maxEndOffset) maxEndOffset = end;
    rangesCount++;
    if (r.used && end > start) {
      usedSpans.push([start, end]);
      ptsSet.add(start);
      ptsSet.add(end);
    }
  }
  if (usedSpans.length === 0) {
    const totalSourceBytes = typeof sourceText === "string" ? Buffer.byteLength(sourceText, "utf8") : undefined;
    return {
      usedBytes: 0,
      maxEndOffset: totalSourceBytes ?? maxEndOffset,
      rangesCount,
      usedIntervals: [],
      ...(totalSourceBytes !== undefined ? { totalSourceBytes } : {}),
      ...(protocolAnomaly ? { protocolAnomaly } : {}),
    };
  }

  usedSpans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const pts = [...ptsSet].sort((a, b) => a - b);
  const utfMap = typeof sourceText === "string" ? buildUtf16ToUtf8Map(sourceText, pts) : undefined;
  const uPos = (pt: number): number => (utfMap ? utfMap.map.get(pt)! : pt);

  let usedBytes = 0;
  const usedIntervals: Array<[number, number]> = [];
  const pushInterval = (segS: number, segE: number): void => {
    if (segE <= segS) return;
    usedBytes += segE - segS;
    const last = usedIntervals[usedIntervals.length - 1];
    if (last && last[1] >= segS) {
      if (segE > last[1]) last[1] = segE;
    } else {
      usedIntervals.push([segS, segE]);
    }
  };
  let [curS, curE] = usedSpans[0]!;
  for (let i = 1; i < usedSpans.length; i++) {
    const [s, e] = usedSpans[i]!;
    if (s <= curE) {
      if (e > curE) curE = e;
    } else {
      pushInterval(uPos(curS), uPos(curE));
      curS = s;
      curE = e;
    }
  }
  pushInterval(uPos(curS), uPos(curE));
  return {
    usedBytes,
    maxEndOffset: utfMap ? utfMap.totalUtf8 : maxEndOffset,
    rangesCount,
    usedIntervals,
    ...(utfMap ? { totalSourceBytes: utfMap.totalUtf8 } : {}),
    ...(protocolAnomaly ? { protocolAnomaly } : {}),
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function redactCoverageUrl(rawUrl: string, kind: "script" | "style", id: string): string {
  const cleaned = rawUrl.replace(/[\x00-\x1f\x7f]+/g, "").trim();
  if (!cleaned) return `<inline-${kind}#${id}>`;
  const lower = cleaned.toLowerCase();
  if (lower.startsWith("data:")) return `<data-${kind}#${id}>`;
  if (lower.startsWith("blob:")) return `<blob-${kind}#${id}>`;
  if (lower.startsWith("file:")) return `<file-${kind}#${id}>`;
  if (lower.startsWith("javascript:") || lower.startsWith("vbscript:")) return `<javascript-${kind}#${id}>`;
  let out = redactUrlForTool(cleaned);
  // 非 http(s)/ws(s) 自定义源 URL（如 webpack://...?token=...）剥除 hash 并脱敏敏感 query/行内秘密
  if (!/^https?:\/\//i.test(out)) {
    const hashIdx = out.indexOf("#");
    if (hashIdx >= 0) out = out.slice(0, hashIdx);
    const qIdx = out.indexOf("?");
    if (qIdx >= 0) {
      const head = out.slice(0, qIdx + 1);
      const query = out.slice(qIdx + 1).replace(
        /(^|&)((?:token|auth|secret|session|key|password|passwd|pwd|credential|cookie|jwt|api[_-]?key|code|ticket|sig|signature)=)([^&]*)/gi,
        "$1$2***",
      );
      out = `${head}${query}`;
    }
    out = maskSensitiveInlineText(out);
  }
  return cutText(out, 240);
}

function sendCdpBudget<T = unknown>(
  cdp: CDPSession,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = COVERAGE_CDP_OP_TIMEOUT_MS,
): Promise<T> {
  return withTimeout(
    cdp.send(method as never, params as never) as Promise<T>,
    timeoutMs,
    L(`code_coverage CDP 命令超时：${method}`, `code_coverage CDP command timed out: ${method}`),
  );
}

function putBoundedMeta(
  map: Map<string, { url: string; length?: number }>,
  id: string,
  val: { url: string; length?: number },
  session: CodeCoverageSession,
): void {
  if (!map.has(id) && map.size >= MAX_COVERAGE_META) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
    session.metaTruncated = true;
  }
  map.set(id, val);
}

const MAX_COVERAGE_RESOURCES = MAX_COVERAGE_META;

function assertCoverageContext(
  page: Page,
  expectedOrigin: string | undefined,
  guardOpts?: CoverageGuardOptions,
  signal?: AbortSignal,
): void {
  if (signal?.aborted) {
    throw new CoverageGuardError(L("代码覆盖率采集已因中止而取消", "Code coverage collection canceled due to abort"));
  }
  const ctxErr = guardOpts?.assertContext?.();
  if (ctxErr) {
    throw new CoverageGuardError(ctxErr);
  }
  const expected = guardOpts?.expectedOrigin ?? expectedOrigin;
  if (expected !== undefined && originKeyOfUrl(page.url()) !== expected) {
    throw new CoverageGuardError(inspectOriginChangedText());
  }
}

function insertTopCoverageResource(
  top: CoverageResourceReport[],
  item: CoverageResourceReport,
  limit: number,
): void {
  let idx = top.length;
  while (idx > 0) {
    const prev = top[idx - 1]!;
    if (
      item.unusedBytes > prev.unusedBytes ||
      (item.unusedBytes === prev.unusedBytes && item.totalBytes > prev.totalBytes)
    ) {
      idx--;
    } else {
      break;
    }
  }
  if (idx >= limit) return;
  top.splice(idx, 0, item);
  if (top.length > limit) top.pop();
}

export async function beginCoverageSession(
  host: CoverageToolHost,
  ref: PageRef,
  page: Page,
  opts: { js: boolean; css: boolean; callCount: boolean; reload: boolean },
  timeout: number,
  signal?: AbortSignal,
  guardOpts?: CoverageGuardOptions,
): Promise<CodeCoverageSession> {
  assertCoverageContext(page, undefined, guardOpts, signal);
  const initialOrigin = guardOpts?.expectedOrigin ?? originKeyOfUrl(page.url());
  const cdp = await withTimeout(
    host.cdpSession(ref, page),
    timeout,
    L("获取 CDP 会话超时", "Timed out acquiring CDP session"),
  );
  assertCoverageContext(page, initialOrigin, guardOpts, signal);
  if (ref.coverage) {
    throw new CoverageGuardError(
      L(
        "当前会话已有代码覆盖率采集进行中，请先调用 code_coverage({ action: 'stop' })",
        "Code coverage collection is already active for this session; call code_coverage({ action: 'stop' }) first",
      ),
    );
  }
  const scripts = new Map<string, { url: string; length?: number }>();
  const stylesheets = new Map<string, { url: string; length?: number }>();

  const session: CodeCoverageSession = {
    cdp,
    page,
    js: opts.js,
    css: opts.css,
    callCount: opts.callCount,
    expectedOrigin: initialOrigin,
    startedAt: Date.now(),
    scripts,
    stylesheets,
    offListeners: () => undefined,
  };

  const onScriptParsed = (ev: unknown): void => {
    if (session.disposed) return;
    const p = ev as { scriptId?: string; url?: string; length?: number } | undefined;
    if (!p?.scriptId) return;
    putBoundedMeta(
      scripts,
      p.scriptId,
      {
        url: typeof p.url === "string" ? p.url : "",
        ...(typeof p.length === "number" ? { length: p.length } : {}),
      },
      session,
    );
  };
  const onStyleSheetAdded = (ev: unknown): void => {
    if (session.disposed) return;
    const h = (ev as { header?: { styleSheetId?: string; sourceURL?: string; length?: number } } | undefined)?.header;
    if (!h?.styleSheetId) return;
    putBoundedMeta(
      stylesheets,
      h.styleSheetId,
      {
        url: typeof h.sourceURL === "string" ? h.sourceURL : "",
        ...(typeof h.length === "number" ? { length: h.length } : {}),
      },
      session,
    );
  };

  if (opts.js) cdp.on?.("Debugger.scriptParsed", onScriptParsed);
  if (opts.css) cdp.on?.("CSS.styleSheetAdded", onStyleSheetAdded);

  const onAbort = (): void => {
    session.disposed = true;
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  session.offListeners = (): void => {
    signal?.removeEventListener("abort", onAbort);
    if (opts.js) cdp.off?.("Debugger.scriptParsed", onScriptParsed);
    if (opts.css) cdp.off?.("CSS.styleSheetAdded", onStyleSheetAdded);
  };

  const checkAlive = (): void => {
    if (session.disposed || signal?.aborted || ref.coverage !== session) {
      const err = new Error(
        L(
          "代码覆盖率采集已因中止、换页或会话回收而取消",
          "Code coverage collection canceled due to abort, navigation, or session recycle",
        ),
      );
      err.name = "AbortError";
      throw err;
    }
    assertCoverageContext(page, session.expectedOrigin, guardOpts, signal);
  };

  ref.coverage = session;
  try {
    checkAlive();
    if (opts.js) {
      await sendCdpBudget(cdp, "Debugger.enable", undefined, timeout).catch(() => undefined);
      checkAlive();
      await sendCdpBudget(cdp, "Profiler.enable", undefined, timeout);
      checkAlive();
      await sendCdpBudget(
        cdp,
        "Profiler.startPreciseCoverage",
        { callCount: opts.callCount, detailed: true },
        timeout,
      );
      session.jsStarted = true;
      checkAlive();
    }
    if (opts.css) {
      await sendCdpBudget(cdp, "DOM.enable", undefined, timeout);
      checkAlive();
      await sendCdpBudget(cdp, "CSS.enable", undefined, timeout);
      checkAlive();
      await sendCdpBudget(cdp, "CSS.startRuleUsageTracking", undefined, timeout);
      session.cssStarted = true;
      checkAlive();
    }
    if (opts.reload) {
      invalidatePageCaches(ref);
      await page.reload({ waitUntil: "domcontentloaded", timeout });
      checkAlive();
      await settleDomQuiet(page);
      checkAlive();
      await host.refreshPageInfo(ref, page);
      checkAlive();
    }
    return session;
  } catch (err) {
    if (ref.coverage === session) ref.coverage = undefined;
    session.offListeners();
    await stopSessionDomains(session);
    throw err;
  }
}

/** 仅停止本工具开启的采集追踪；绝不在共享 ref.cdp / webContents.debugger 上调用 DOM/CSS/Debugger/Profiler.disable。 */
export async function stopSessionDomains(session: CodeCoverageSession, cssTrackingAlreadyStopped = false): Promise<void> {
  if (session.js && session.jsStarted) {
    session.jsStarted = false;
    await sendCdpBudget(session.cdp, "Profiler.stopPreciseCoverage", undefined, 3_000).catch(() => undefined);
  }
  if (session.css && session.cssStarted && !cssTrackingAlreadyStopped) {
    session.cssStarted = false;
    await sendCdpBudget(session.cdp, "CSS.stopRuleUsageTracking", undefined, 3_000).catch(() => undefined);
  }
}

function mergeNormalizedIntervals(
  intervals: ReadonlyArray<readonly [number, number]>,
): Array<[number, number]> {
  const sorted = intervals
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .map(([s, e]) => [s, e] as [number, number])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length === 0) return [];
  const merged: Array<[number, number]> = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (s <= last[1]) {
      if (e > last[1]) last[1] = e;
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

function stripInternalCoverageFields(item: CoverageResourceReport): CoverageResourceReport {
  if (item.usedIntervals === undefined && item.sourceSig === undefined) return item;
  const { usedIntervals: _ui, sourceSig: _ss, ...clean } = item;
  return clean;
}

function sourceSignatureOf(sourceText: string | undefined): string | undefined {
  if (typeof sourceText === "string") {
    return `sha256:${createHash("sha256").update(sourceText).digest("hex").slice(0, 16)}`;
  }
  return undefined;
}

export function mergeCarryoverResourcesIntoReport(
  segments: readonly CoverageCarryoverSegment[],
  currentResources: readonly CoverageResourceReport[],
  limit: number,
): {
  resources: CoverageResourceReport[];
  jsTotals: { files: number; totalBytes: number; usedBytes: number };
  cssTotals: { files: number; totalBytes: number; usedBytes: number };
  totalResources: number;
} {
  let unhashedSeq = 0;
  const byKey = new Map<string, CoverageResourceReport>();
  const absorb = (item: CoverageResourceReport): void => {
    const hasReliableHash =
      typeof item.sourceSig === "string" && item.sourceSig.startsWith("sha256:");
    const versionKey = hasReliableHash
      ? item.sourceSig!
      : `unhashed:${unhashedSeq++}`;
    const key = `${item.type}|${item.url}|${versionKey}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { ...item });
      return;
    }
    const totalBytes = Math.max(prev.totalBytes, item.totalBytes);
    let usedIntervals: Array<[number, number]> | undefined;
    let usedBytes: number;
    if (prev.usedIntervals && item.usedIntervals) {
      usedIntervals = mergeNormalizedIntervals([...prev.usedIntervals, ...item.usedIntervals]);
      const sum = usedIntervals.reduce((acc, [s, e]) => acc + (e - s), 0);
      usedBytes = Math.min(totalBytes, sum);
    } else {
      usedBytes = Math.min(totalBytes, Math.max(prev.usedBytes, item.usedBytes));
    }
    const unusedBytes = Math.max(0, totalBytes - usedBytes);
    byKey.set(key, {
      ...prev,
      totalBytes,
      usedBytes,
      unusedBytes,
      usedPct: totalBytes > 0 ? round1((usedBytes / totalBytes) * 100) : 0,
      rangesCount: prev.rangesCount + item.rangesCount,
      ...(usedIntervals ? { usedIntervals } : {}),
      ...(prev.protocolAnomaly || item.protocolAnomaly ? { protocolAnomaly: true } : {}),
    });
  };
  for (const seg of segments) {
    for (const r of seg.resources ?? []) absorb(r);
  }
  for (const cur of currentResources) absorb(cur);
  const top: CoverageResourceReport[] = [];
  const jsTotals = { files: 0, totalBytes: 0, usedBytes: 0 };
  const cssTotals = { files: 0, totalBytes: 0, usedBytes: 0 };
  for (const item of byKey.values()) {
    if (item.type === "js") {
      jsTotals.files++;
      jsTotals.totalBytes += item.totalBytes;
      jsTotals.usedBytes += item.usedBytes;
    } else {
      cssTotals.files++;
      cssTotals.totalBytes += item.totalBytes;
      cssTotals.usedBytes += item.usedBytes;
    }
    insertTopCoverageResource(top, stripInternalCoverageFields(item), limit);
  }
  return { resources: top, jsTotals, cssTotals, totalResources: byKey.size };
}

export async function finalizeCoverageSession(
  ref: PageRef,
  session: CodeCoverageSession,
  limit: number,
  signal?: AbortSignal,
  guardOpts?: CoverageGuardOptions,
  opts?: { forCarryoverHarvest?: boolean },
): Promise<Record<string, unknown>> {
  const { cdp } = session;
  session.stopping = true;
  const hasCarryoverMeta = Boolean(session.carriedSegments?.length) || (session.resumedCount ?? 0) > 0;
  const topResources: CoverageResourceReport[] = [];
  const allCurrentResources: CoverageResourceReport[] = [];
  const jsTotals = { files: 0, totalBytes: 0, usedBytes: 0 };
  const cssTotals = { files: 0, totalBytes: 0, usedBytes: 0 };
  let processedResources = 0;
  let resourcesTruncated = false;
  let cssTrackingStopped = false;
  const sourceDeadline = Date.now() + COVERAGE_SOURCE_TOTAL_BUDGET_MS;

  const checkFinalizeAlive = (): void => {
    if (session.disposed || ref.coverage !== session) {
      throw new CoverageGuardError(
        L(
          "代码覆盖率采集已因中止、换页或会话回收而取消",
          "Code coverage collection canceled due to abort, navigation, or session recycle",
        ),
      );
    }
    assertCoverageContext(session.page, session.expectedOrigin, guardOpts, signal);
  };

  try {
    checkFinalizeAlive();
    if (session.js) {
      const jsRes = (await sendCdpBudget(cdp, "Profiler.takePreciseCoverage")) as
        | { result?: Array<{ scriptId: string; url?: string; functions?: ScriptCoverageFunction[] }> }
        | undefined;
      checkFinalizeAlive();
      for (const sc of jsRes?.result ?? []) {
        checkFinalizeAlive();
        const meta = session.scripts.get(sc.scriptId);
        const rawUrl = (sc.url || meta?.url || "").trim();
        if (rawUrl.startsWith("extensions::") || rawUrl.startsWith("chrome-extension://") || rawUrl.startsWith("devtools://")) {
          continue;
        }
        if (processedResources >= MAX_COVERAGE_RESOURCES) {
          resourcesTruncated = true;
          break;
        }
        let sourceText: string | undefined;
        if (Date.now() < sourceDeadline && !session.disposed) {
          const src = (await sendCdpBudget<{ scriptSource?: string }>(
            cdp,
            "Debugger.getScriptSource",
            { scriptId: sc.scriptId },
            COVERAGE_SOURCE_TIMEOUT_MS,
          ).catch(() => undefined));
          checkFinalizeAlive();
          if (typeof src?.scriptSource === "string") sourceText = src.scriptSource;
        }
        const computed = computeJsUsedBytes(sc.functions ?? [], sourceText);
        let totalBytes = computed.totalSourceBytes ?? meta?.length ?? 0;
        let anomaly = Boolean(computed.protocolAnomaly);
        if (totalBytes <= 0) totalBytes = computed.maxEndOffset;
        else if (computed.maxEndOffset > totalBytes) {
          totalBytes = computed.maxEndOffset;
          anomaly = true;
        }
        if (totalBytes <= 0 && !anomaly) continue;
        const clampedUsed = Math.min(totalBytes, computed.usedBytes);
        const unusedBytes = Math.max(0, totalBytes - clampedUsed);
        const unit: "utf8-bytes" | "utf16-code-units" = sourceText !== undefined ? "utf8-bytes" : "utf16-code-units";
        const sourceSig = sourceSignatureOf(sourceText);
        const entry: CoverageResourceReport = {
          type: "js",
          url: redactCoverageUrl(rawUrl, "script", sc.scriptId),
          totalBytes,
          usedBytes: clampedUsed,
          unusedBytes,
          usedPct: totalBytes > 0 ? round1((clampedUsed / totalBytes) * 100) : 0,
          rangesCount: computed.rangesCount,
          unit,
          ...(anomaly ? { protocolAnomaly: true } : {}),
          usedIntervals: computed.usedIntervals,
          ...(sourceSig ? { sourceSig } : {}),
        };
        processedResources++;
        jsTotals.files++;
        jsTotals.totalBytes += totalBytes;
        jsTotals.usedBytes += clampedUsed;
        insertTopCoverageResource(topResources, stripInternalCoverageFields(entry), limit);
        allCurrentResources.push(entry);
      }
    }

    if (session.css) {
      checkFinalizeAlive();
      session.cssStarted = false;
      const cssRes = (await sendCdpBudget(cdp, "CSS.stopRuleUsageTracking")) as
        | { ruleUsage?: CssRuleUsageEntry[] }
        | undefined;
      cssTrackingStopped = true;
      checkFinalizeAlive();
      const bySheet = new Map<string, CssRuleUsageEntry[]>();
      for (const entry of cssRes?.ruleUsage ?? []) {
        const list = bySheet.get(entry.styleSheetId) ?? [];
        list.push(entry);
        bySheet.set(entry.styleSheetId, list);
      }
      for (const sheetId of session.stylesheets.keys()) {
        if (!bySheet.has(sheetId)) bySheet.set(sheetId, []);
      }
      for (const [sheetId, rules] of bySheet) {
        checkFinalizeAlive();
        const meta = session.stylesheets.get(sheetId);
        const rawUrl = (meta?.url ?? "").trim();
        if (rawUrl.startsWith("devtools://") || rawUrl.startsWith("chrome-extension://")) continue;
        if (processedResources >= MAX_COVERAGE_RESOURCES) {
          resourcesTruncated = true;
          break;
        }
        let sourceText: string | undefined;
        if (Date.now() < sourceDeadline && !session.disposed) {
          const txt = (await sendCdpBudget<{ text?: string }>(
            cdp,
            "CSS.getStyleSheetText",
            { styleSheetId: sheetId },
            COVERAGE_SOURCE_TIMEOUT_MS,
          ).catch(() => undefined));
          checkFinalizeAlive();
          if (typeof txt?.text === "string") sourceText = txt.text;
        }
        const computed = computeCssUsedBytes(rules, sourceText);
        let totalBytes = computed.totalSourceBytes ?? meta?.length ?? 0;
        let anomaly = Boolean(computed.protocolAnomaly);
        if (totalBytes <= 0) totalBytes = computed.maxEndOffset;
        else if (computed.maxEndOffset > totalBytes) {
          totalBytes = computed.maxEndOffset;
          anomaly = true;
        }
        if (totalBytes <= 0 && !anomaly) continue;
        const clampedUsed = Math.min(totalBytes, computed.usedBytes);
        const unusedBytes = Math.max(0, totalBytes - clampedUsed);
        const unit: "utf8-bytes" | "utf16-code-units" = sourceText !== undefined ? "utf8-bytes" : "utf16-code-units";
        const sourceSig = sourceSignatureOf(sourceText);
        const entry: CoverageResourceReport = {
          type: "css",
          url: redactCoverageUrl(rawUrl, "style", sheetId),
          totalBytes,
          usedBytes: clampedUsed,
          unusedBytes,
          usedPct: totalBytes > 0 ? round1((clampedUsed / totalBytes) * 100) : 0,
          rangesCount: computed.rangesCount,
          unit,
          ...(anomaly ? { protocolAnomaly: true } : {}),
          usedIntervals: computed.usedIntervals,
          ...(sourceSig ? { sourceSig } : {}),
        };
        processedResources++;
        cssTotals.files++;
        cssTotals.totalBytes += totalBytes;
        cssTotals.usedBytes += clampedUsed;
        insertTopCoverageResource(topResources, stripInternalCoverageFields(entry), limit);
        allCurrentResources.push(entry);
      }
    }
  } finally {
    if (ref.coverage === session) ref.coverage = undefined;
    session.offListeners();
    await stopSessionDomains(session, cssTrackingStopped);
  }

  const buildSummary = (totals: { files: number; totalBytes: number; usedBytes: number }) => ({
    files: totals.files,
    totalBytes: totals.totalBytes,
    usedBytes: totals.usedBytes,
    unusedBytes: Math.max(0, totals.totalBytes - totals.usedBytes),
    usedPct: totals.totalBytes > 0 ? round1((totals.usedBytes / totals.totalBytes) * 100) : 100,
  });

  if (opts?.forCarryoverHarvest) {
    return {
      ok: true,
      url: sanitizeTargetUrl(session.page.url()),
      durationMs: Math.max(0, Date.now() - session.startedAt),
      ...(session.metaTruncated ? { metaTruncated: true } : {}),
      ...(resourcesTruncated || session.metaTruncated ? { resourcesTruncated: true } : {}),
      summary: {
        ...(session.js ? { js: buildSummary(jsTotals) } : {}),
        ...(session.css ? { css: buildSummary(cssTotals) } : {}),
      },
      totalResources: allCurrentResources.length,
      resources: allCurrentResources,
    };
  }

  const hasCarryover = hasCarryoverMeta;
  const merged = hasCarryover && session.carriedSegments?.length
    ? mergeCarryoverResourcesIntoReport(session.carriedSegments, allCurrentResources, limit)
    : undefined;
  const finalJsTotals = merged ? merged.jsTotals : jsTotals;
  const finalCssTotals = merged ? merged.cssTotals : cssTotals;
  const finalResources = merged ? merged.resources : topResources;
  const finalTotalResources = merged ? merged.totalResources : processedResources;

  return {
    ok: true,
    url: sanitizeTargetUrl(session.page.url()),
    durationMs: Math.max(0, Date.now() - (session.originalStartedAt ?? session.startedAt)),
    ...(hasCarryover
      ? {
          resumedAfterNavigation: true,
          navigationSegments: (session.resumedCount ?? 0) + 1,
        }
      : {}),
    ...(session.metaTruncated ? { metaTruncated: true } : {}),
    ...(resourcesTruncated || session.metaTruncated ? { resourcesTruncated: true } : {}),
    summary: {
      ...(session.js ? { js: buildSummary(finalJsTotals) } : {}),
      ...(session.css ? { css: buildSummary(finalCssTotals) } : {}),
    },
    totalResources: finalTotalResources,
    resources: finalResources,
  };
}

export async function runCodeCoverageTool(
  host: CoverageToolHost,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  timeout: number,
  signal?: AbortSignal,
  guardOpts?: CoverageGuardOptions,
): Promise<PageToolResult> {
  const action = args.action === "start" || args.action === "stop" ? args.action : "snapshot";
  const js = args.js !== false;
  const css = args.css !== false;
  const reload = args.reload === true;
  const callCount = args.callCount === true;
  const limit = typeof args.limit === "number" ? args.limit : 30;

  try {
    if (action === "stop") {
      const active = ref.coverage;
      if (!active) {
        if (ref.lastCoverageLost) {
          const lost = ref.lastCoverageLost;
          ref.lastCoverageLost = undefined;
          ref.lastCoverageLostReason = undefined;
          return textResult(
            JSON.stringify({
              ...lost,
              error: L(
                `代码覆盖率采集已中断（${lost.reason}）：请从目标源站重新启动 code_coverage`,
                `Code coverage collection lost (${lost.reason}); restart code_coverage on the target origin`,
              ),
            }),
            true,
          );
        }
        return textResult(
          L(
            "当前会话没有进行中的代码覆盖率采集，请先调用 code_coverage({ action: 'start' })",
            "No active code coverage session in progress; call code_coverage({ action: 'start' }) first",
          ),
          true,
        );
      }
      if (active.stopping) {
        return textResult(
          L(
            "当前会话代码覆盖率采集正在停止，请稍后再试",
            "Code coverage session is currently stopping; please retry shortly",
          ),
          true,
        );
      }
      try {
        assertCoverageContext(page, active.expectedOrigin, guardOpts, signal);
      } catch (err) {
        await disposeCodeCoverage(ref);
        throw err;
      }
      const report = await finalizeCoverageSession(ref, active, limit, signal, guardOpts);
      const title = sanitizeTargetTitle(ref.pageTitle);
      const outReport = {
        ...(guardOpts?.pageId ? { pageId: guardOpts.pageId } : {}),
        ...(title ? { title } : {}),
        ...report,
      };
      const text = JSON.stringify(outReport, null, 2);
      return textResult(host.spill ? host.spill("code_coverage", text) : text);
    }

    if (ref.coverage) {
      return textResult(
        L(
          "当前会话已有代码覆盖率采集进行中，请先调用 code_coverage({ action: 'stop' })",
          "Code coverage collection is already active for this session; call code_coverage({ action: 'stop' }) first",
        ),
        true,
      );
    }
    ref.lastCoverageLost = undefined;
    ref.lastCoverageLostReason = undefined;
    ref.pendingCoverageMigration = undefined;

    const session = await beginCoverageSession(host, ref, page, { js, css, callCount, reload }, timeout, signal, guardOpts);
    if (action === "start") {
      const target = buildTargetIdentity(page, guardOpts?.pageId, ref.pageTitle);
      return textResult(
        JSON.stringify({
          capturing: true,
          startedAt: session.startedAt,
          ...(target.pageId ? { pageId: target.pageId } : {}),
          ...(target.url ? { url: target.url } : {}),
          ...(target.title ? { title: target.title } : {}),
          js,
          css,
          reload,
        }),
      );
    }

    const report = await finalizeCoverageSession(ref, session, limit, signal, guardOpts);
    const title = sanitizeTargetTitle(ref.pageTitle);
    const outReport = {
      ...(guardOpts?.pageId ? { pageId: guardOpts.pageId } : {}),
      ...(title ? { title } : {}),
      ...report,
    };
    const text = JSON.stringify(outReport, null, 2);
    return textResult(host.spill ? host.spill("code_coverage", text) : text);
  } catch (err) {
    if (err instanceof CoverageGuardError) {
      return textResult(err.message, true);
    }
    throw err;
  }
}

export async function disposeCodeCoverage(ref: PageRef): Promise<void> {
  const active = ref.coverage;
  if (!active) return;
  ref.coverage = undefined;
  active.disposed = true;
  active.offListeners();
  await stopSessionDomains(active);
}
