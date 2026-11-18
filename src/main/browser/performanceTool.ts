/**
 * performanceTool —— Core Web Vitals 性能 Trace 录制与 Insights 分析（Deliverable 9A）。
 *
 * 工具集：`performance_start_trace` / `performance_stop_trace` / `performance_analyze_insight`
 *  - 主链路：CDP `Tracing.start` + `Tracing.end` + `IO.read` 读流（同时兼容 `Tracing.dataCollected`）
 *  - 双路融合：结合页内 `PerformanceObserver` / `PerformanceNavigationTiming` / `paint` / `resource`
 *    实测值（在 headless/mock CDP 缺少某些 trace mark 时提供精确 CWV 指标与资源瀑布）
 *  - 隐私与资源上限：trace URL 经 `redactUrlForTool` 脱敏；内存缓冲限制 150,000 事件；原文件
 *    只在传 `filePath`（经 `admitSavePath`）或 `saveRawTrace=true` 时写入。
 */

import { randomBytes } from "node:crypto";
import { createWriteStream, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import type { CDPSession, Page } from "playwright-core";

import { pathBaseName } from "@shared/remote";
import { cutText } from "@shared/text";
import { withTimeout } from "../util/async";
import { redactUrlForTool } from "../util/urlRedact";
import { settleDomQuiet } from "./domQuiet";
import type { BrowserToolDef } from "./policy";
import { textResult, type PageToolResult } from "./toolResult";
import type { PageRef } from "./pageRef";
import {
  buildPerfInsights,
  computeCriticalChain,
  computeLcpBreakdown,
  computeSessionWindowCls,
  extractTraceNetworkHintsWithKeys,
  type PerfCriticalChain,
  type PerfInsightFinding,
  type PerfLcpBreakdown,
  type PerfLiveInput,
  type PerfNavigationPhaseTiming,
  type PerfResourceTimingInput,
} from "./perfInsights";

export type {
  PerfCriticalChain,
  PerfInsightFinding,
  PerfLcpBreakdown,
  PerfNavigationPhaseTiming,
  PerfResourceTimingInput,
};

const MAX_TRACE_EVENTS = 150_000;
const MAX_TRACE_STREAM_CHARS = 48 * 1024 * 1024;
const TRACE_COMPLETE_TIMEOUT_MS = 10_000;
const PERF_LIVE_PROBE_TIMEOUT_MS = 3_000;
const PERF_IO_CHUNK_TIMEOUT_MS = 3_000;
const PERF_IO_STREAM_TIMEOUT_MS = 15_000;
const PERF_IO_CLOSE_TIMEOUT_MS = 2_000;

export const DEFAULT_TRACE_CATEGORIES = [
  "-*",
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "loading",
  "blink.user_timing",
  "v8.execute",
] as const;

export interface TraceEventRaw {
  name?: string;
  cat?: string;
  ph?: string;
  ts?: number;
  dur?: number;
  pid?: number;
  tid?: number;
  args?: Record<string, unknown>;
}

export interface LivePerfVitals extends PerfLiveInput {
  longTasks?: Array<{ name: string; durationMs: number; startOffsetMs: number }>;
}

export interface PerfTraceReport {
  traceId: string;
  url: string;
  capturedAt: number;
  durationMs: number;
  eventCount: number;
  truncated?: boolean;
  warning?: string;
  rawTracePath?: string;
  cwv: {
    ttfbMs?: number;
    fcpMs?: number;
    lcpMs?: number;
    lcpElement?: string;
    cls: number;
    inpMs?: number;
    tbtMs: number;
    domContentLoadedMs?: number;
    loadMs?: number;
  };
  lcpBreakdown?: PerfLcpBreakdown;
  criticalChain?: PerfCriticalChain;
  longTasks: Array<{
    name: string;
    durationMs: number;
    blockingMs: number;
    startOffsetMs: number;
    url?: string;
    functionName?: string;
  }>;
  layoutShifts: Array<{
    score: number;
    startOffsetMs: number;
    hadRecentInput: boolean;
  }>;
  mainThreadBreakdown: {
    scriptingMs: number;
    layoutMs: number;
    paintingMs: number;
    parsingMs: number;
    gcMs: number;
    otherMs: number;
    totalMainThreadMs: number;
  };
  networkSummary: {
    totalRequests: number;
    totalTransferBytes: number;
    slowestRequests: Array<{
      url: string;
      initiatorType: string;
      durationMs: number;
      transferSize: number;
      renderBlockingStatus?: string;
      timings?: PerfResourceTimingInput["timings"];
    }>;
  };
  insights: PerfInsightFinding[];
}

export interface BuiltinTracingHooks {
  start(sessionId: string, categories: readonly string[]): Promise<void>;
  stop(sessionId: string, opts?: { maxEvents?: number; keepRawJson?: boolean }): Promise<{ events: TraceEventRaw[]; truncated: boolean }>;
  cancel(sessionId: string): Promise<void>;
}

export interface ActivePerfTrace {
  cdp: CDPSession;
  page: Page;
  startedAt: number;
  categories: string[];
  events: TraceEventRaw[];
  initScriptId?: string;
  offCollected: () => void;
  disposed?: boolean;
  stopping?: boolean;
  endSent?: boolean;
  abortWait?: () => void;
  onAbortStop?: (cb: () => void) => () => void;
  abortStop?: () => void;
  builtinStop?: (opts?: { maxEvents?: number }) => Promise<{ events: TraceEventRaw[]; truncated: boolean }>;
  builtinCancel?: () => Promise<void>;
}

export interface PerformanceToolHost {
  cdpSession: (ref: PageRef, page: Page) => Promise<CDPSession>;
  refreshPageInfo: (ref: PageRef, page: Page) => Promise<void>;
  spill?: (tool: string, text: string) => string;
  builtinTracing?: BuiltinTracingHooks;
}

export const PERFORMANCE_START_TRACE_TOOL_DEF: BrowserToolDef = {
  name: "performance_start_trace",
  tier: "write",
  description:
    "Start Chrome Performance Tracing and Core Web Vitals (FCP, LCP, CLS, INP, TBT, Long Tasks) capture on the current page. Set reload=true to measure cold load, and autoStop=true to automatically finish & return insights.",
  inputSchema: {
    type: "object",
    properties: {
      reload: { type: "boolean", description: "Reload the page after starting tracing (default false)." },
      autoStop: { type: "boolean", description: "Automatically settle and stop tracing in one call (default false)." },
      ignoreCache: { type: "boolean", description: "Disable cache during reload when reload=true (default false)." },
      waitMs: {
        type: "integer",
        minimum: 0,
        maximum: 15000,
        description: "Optional settle wait ms before autoStop ends the trace.",
      },
      categories: {
        type: "array",
        items: { type: "string" },
        description: "Optional custom Chromium Tracing categories.",
      },
    },
  },
};

export const PERFORMANCE_STOP_TRACE_TOOL_DEF: BrowserToolDef = {
  name: "performance_stop_trace",
  tier: "write",
  description:
    "Stop the active performance trace, parse Core Web Vitals / Long Tasks / Layout Shifts / Main Thread breakdown, and optionally save raw Chrome trace JSON to filePath.",
  inputSchema: {
    type: "object",
    properties: {
      filePath: {
        type: "string",
        description: "Optional path inside workspace, downloads, or browser payload dir to write raw trace JSON.",
      },
      saveRawTrace: {
        type: "boolean",
        description: "Save raw trace JSON into the session browser-payloads directory (default false).",
      },
    },
  },
};

export const PERFORMANCE_ANALYZE_INSIGHT_TOOL_DEF: BrowserToolDef = {
  name: "performance_analyze_insight",
  tier: "read",
  description:
    "Inspect detailed metrics and bottleneck recommendations from the latest stopped performance trace.",
  inputSchema: {
    type: "object",
    properties: {
      section: {
        type: "string",
        enum: ["all", "cwv", "lcp-breakdown", "long-tasks", "layout-shifts", "breakdown", "network", "critical-chain", "insights"],
        description: "Report section to return (default 'all').",
      },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "Max items for list sections (default 15)." },
    },
  },
};

export const VITALS_INIT_SCRIPT = `(() => {
  const prevObservers = Array.isArray(window.__csVitalsObservers) ? window.__csVitalsObservers : [];
  for (const obs of prevObservers) {
    try { obs && typeof obs.disconnect === 'function' && obs.disconnect(); } catch {}
  }
  const observers = [];
  window.__csVitalsObservers = observers;
  const reset = () => {
    window.__csVitals = {
      lcp: null,
      lcpLoadTime: 0,
      lcpEl: null,
      lcpUrl: null,
      cls: 0,
      clsWinStart: 0,
      clsWinPrev: 0,
      clsWinSum: 0,
      inpById: Object.create(null),
      longTasks: [],
    };
    return window.__csVitals;
  };
  window.__csVitalsReset = reset;
  window.__csVitalsInstalled = true;
  const st = reset();
  if (typeof PerformanceObserver !== 'function') return;
  const reg = (opts, cb) => {
    try {
      const po = new PerformanceObserver(cb);
      po.observe(opts);
      observers.push(po);
    } catch {}
  };
  reg({ type: 'largest-contentful-paint', buffered: true }, (list) => {
    for (const e of list.getEntries()) {
      window.__csVitals.lcp = e.startTime;
      window.__csVitals.lcpLoadTime = typeof e.loadTime === 'number' && e.loadTime > 0 ? e.loadTime : 0;
      if (typeof e.url === 'string' && e.url) window.__csVitals.lcpUrl = e.url;
      const el = e.element;
      window.__csVitals.lcpEl = el && el.tagName ? el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') : window.__csVitals.lcpEl;
    }
  });
  reg({ type: 'layout-shift', buffered: true }, (list) => {
    for (const e of list.getEntries()) {
      if (e.hadRecentInput) continue;
      const val = Number(e.value) || 0;
      if (val <= 0) continue;
      const cs = window.__csVitals;
      const t = Number(e.startTime) || 0;
      if (cs.clsWinSum > 0 && t - cs.clsWinPrev <= 1000 && t - cs.clsWinStart <= 5000) {
        cs.clsWinSum += val;
      } else {
        cs.clsWinStart = t;
        cs.clsWinSum = val;
      }
      cs.clsWinPrev = t;
      if (cs.clsWinSum > cs.cls) cs.cls = cs.clsWinSum;
    }
  });
  reg({ type: 'event', durationThreshold: 16, buffered: true }, (list) => {
    for (const e of list.getEntries()) {
      const iid = e.interactionId;
      if (!iid) continue;
      const map = window.__csVitals.inpById;
      if (!(iid in map) || e.duration > map[iid]) map[iid] = e.duration;
    }
  });
  reg({ type: 'longtask', buffered: true }, (list) => {
    for (const e of list.getEntries()) {
      if (window.__csVitals.longTasks.length < 50) {
        window.__csVitals.longTasks.push({ name: e.name || 'longtask', durationMs: e.duration, startOffsetMs: e.startTime });
      }
    }
  });
  void st;
})();`;

const LIVE_VITALS_PROBE_EXPR = `(() => {
  const out = {};
  const rd = (v) => Math.round(v * 10) / 10;
  try {
    const nav = performance.getEntriesByType('navigation')[0];
    if (nav) {
      if (Number.isFinite(nav.responseStart) && nav.responseStart >= 0) out.ttfbMs = rd(nav.responseStart);
      if (Number.isFinite(nav.domContentLoadedEventEnd) && nav.domContentLoadedEventEnd > 0) out.domContentLoadedMs = rd(nav.domContentLoadedEventEnd);
      if (Number.isFinite(nav.loadEventEnd) && nav.loadEventEnd > 0) out.loadMs = rd(nav.loadEventEnd);
      const navT = {};
      if (nav.redirectEnd > nav.redirectStart) navT.redirectMs = rd(nav.redirectEnd - nav.redirectStart);
      if (nav.domainLookupEnd > nav.domainLookupStart) navT.dnsMs = rd(nav.domainLookupEnd - nav.domainLookupStart);
      if (nav.connectEnd > nav.connectStart) navT.tcpMs = rd(nav.connectEnd - nav.connectStart);
      if (nav.secureConnectionStart > 0 && nav.connectEnd > nav.secureConnectionStart) navT.tlsMs = rd(nav.connectEnd - nav.secureConnectionStart);
      if (nav.responseStart >= nav.requestStart && nav.requestStart > 0) navT.ttfbMs = rd(nav.responseStart - nav.requestStart);
      else if (Number.isFinite(nav.responseStart) && nav.responseStart >= 0) navT.ttfbMs = rd(nav.responseStart);
      if (nav.responseEnd > nav.responseStart && nav.responseStart > 0) navT.docDownloadMs = rd(nav.responseEnd - nav.responseStart);
      if (Object.keys(navT).length > 0) out.navigationTiming = navT;
    }
    const paints = performance.getEntriesByType('paint');
    const fcp = paints.find((p) => p.name === 'first-contentful-paint');
    if (fcp) out.fcpMs = rd(fcp.startTime);
    const cs = window.__csVitals;
    if (cs) {
      if (typeof cs.lcp === 'number') out.lcpMs = rd(cs.lcp);
      if (typeof cs.lcpLoadTime === 'number' && cs.lcpLoadTime > 0) out.lcpLoadTimeMs = rd(cs.lcpLoadTime);
      if (typeof cs.lcpEl === 'string') out.lcpElement = cs.lcpEl;
      if (typeof cs.lcpUrl === 'string' && cs.lcpUrl) out.lcpUrl = cs.lcpUrl;
      if (typeof cs.cls === 'number') out.cls = Math.round(cs.cls * 10000) / 10000;
      if (cs.inpById) {
        const durs = Object.values(cs.inpById).filter((v) => typeof v === 'number' && v > 0).sort((a, b) => b - a);
        if (durs.length > 0) out.inpMs = rd(durs[Math.min(durs.length - 1, Math.floor(durs.length / 50))]);
      }
      if (Array.isArray(cs.longTasks) && cs.longTasks.length) out.longTasks = cs.longTasks;
    }
    const rawRes = performance.getEntriesByType('resource');
    const picked = rawRes.slice(0, 200);
    if (cs && typeof cs.lcpUrl === 'string' && cs.lcpUrl && rawRes.length > 200) {
      let lcpNorm = cs.lcpUrl;
      try { const u = new URL(cs.lcpUrl); u.hash = ''; lcpNorm = u.toString(); } catch {}
      const seen = new Set(picked);
      let extra = 0;
      for (let i = 200; i < rawRes.length && extra < 5; i++) {
        const r = rawRes[i];
        let rNorm = r.name;
        try { const u = new URL(r.name); u.hash = ''; rNorm = u.toString(); } catch {}
        if (rNorm === lcpNorm && !seen.has(r)) {
          picked.push(r);
          extra++;
        }
      }
    }
    const resources = picked.map((r) => {
      const timings = {};
      if (r.domainLookupStart > r.startTime) timings.queueMs = rd(Math.max(0, (r.requestStart || r.connectStart || r.domainLookupStart) - r.startTime));
      if (r.domainLookupEnd > r.domainLookupStart) timings.dnsMs = rd(r.domainLookupEnd - r.domainLookupStart);
      if (r.connectEnd > r.connectStart) timings.tcpMs = rd(r.connectEnd - r.connectStart);
      if (r.secureConnectionStart > 0 && r.connectEnd > r.secureConnectionStart) timings.tlsMs = rd(r.connectEnd - r.secureConnectionStart);
      if (r.responseStart > 0 && r.requestStart > 0 && r.responseStart >= r.requestStart) timings.ttfbMs = rd(r.responseStart - r.requestStart);
      if (r.responseEnd > r.responseStart && r.responseStart > 0) timings.downloadMs = rd(r.responseEnd - r.responseStart);
      return {
        url: r.name,
        initiatorType: r.initiatorType || 'other',
        durationMs: rd(r.duration || 0),
        transferSize: Number(r.transferSize) || 0,
        startTimeMs: rd(r.startTime || 0),
        responseEndMs: rd(r.responseEnd || 0),
        ...(typeof r.encodedBodySize === 'number' ? { encodedBodySize: r.encodedBodySize } : {}),
        ...(typeof r.decodedBodySize === 'number' ? { decodedBodySize: r.decodedBodySize } : {}),
        ...(typeof r.nextHopProtocol === 'string' && r.nextHopProtocol ? { protocol: r.nextHopProtocol } : {}),
        ...(typeof r.renderBlockingStatus === 'string' ? { renderBlockingStatus: r.renderBlockingStatus } : {}),
        ...(Object.keys(timings).length > 0 ? { timings } : {}),
      };
    });
    out.resources = resources;
  } catch {}
  return out;
})()`;

export function validatePerfStartArgs(args: Record<string, unknown>): string | undefined {
  for (const key of ["reload", "autoStop", "ignoreCache"] as const) {
    if (args[key] !== undefined && typeof args[key] !== "boolean") {
      return `performance_start_trace 的 ${key} 需要布尔值`;
    }
  }
  if (
    args.waitMs !== undefined &&
    (typeof args.waitMs !== "number" || !Number.isInteger(args.waitMs) || args.waitMs < 0 || args.waitMs > 15000)
  ) {
    return "performance_start_trace 的 waitMs 需为 0-15000 的整数";
  }
  if (args.categories !== undefined) {
    if (!Array.isArray(args.categories) || args.categories.some((c) => typeof c !== "string" || !c.trim())) {
      return "performance_start_trace 的 categories 需为非空字符串数组";
    }
  }
  return undefined;
}

export function validatePerfStopArgs(args: Record<string, unknown>): string | undefined {
  if (
    args.filePath !== undefined &&
    (typeof args.filePath !== "string" || !args.filePath.trim() || args.filePath.includes("\0"))
  ) {
    return "performance_stop_trace 的 filePath 需为非空合法路径";
  }
  if (args.saveRawTrace !== undefined && typeof args.saveRawTrace !== "boolean") {
    return "performance_stop_trace 的 saveRawTrace 需要布尔值";
  }
  return undefined;
}

export function validatePerfAnalyzeArgs(args: Record<string, unknown>): string | undefined {
  const sections = ["all", "cwv", "lcp-breakdown", "long-tasks", "layout-shifts", "breakdown", "network", "critical-chain", "insights"];
  if (args.section !== undefined && !sections.includes(String(args.section))) {
    return `performance_analyze_insight 的 section 仅支持 ${sections.join("/")}`;
  }
  if (
    args.limit !== undefined &&
    (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)
  ) {
    return "performance_analyze_insight 的 limit 需为 1-50 的整数";
  }
  return undefined;
}

export function summarizePerfArgs(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "performance_start_trace") {
    const bits = [args.reload === true ? "reload" : undefined, args.autoStop === true ? "autoStop" : undefined].filter(Boolean);
    return bits.length ? `启动性能 Trace（${bits.join(", ")}）` : "启动性能 Trace";
  }
  if (toolName === "performance_stop_trace") {
    return typeof args.filePath === "string" && args.filePath.trim()
      ? `停止性能 Trace 并保存（file=${pathBaseName(args.filePath.trim())}）`
      : "停止性能 Trace 并分析 CWV";
  }
  return `查看性能 Trace 洞察（${typeof args.section === "string" ? args.section : "all"}）`;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function classifyMainThreadTask(name: string): keyof PerfTraceReport["mainThreadBreakdown"] {
  if (name === "EvaluateScript" || name === "v8.callFunction" || name === "FunctionCall" || name === "v8.compile") {
    return "scriptingMs";
  }
  if (name === "Layout" || name === "UpdateLayoutTree" || name === "RecalculateStyles") {
    return "layoutMs";
  }
  if (name === "Paint" || name === "CompositeLayers" || name === "RasterTask") {
    return "paintingMs";
  }
  if (name === "ParseHTML" || name === "ParseAuthorStyleSheet") {
    return "parsingMs";
  }
  if (name === "MajorGC" || name === "MinorGC" || name === "V8.GC_SCAVENGER") {
    return "gcMs";
  }
  return "otherMs";
}

function eventFrameId(ev: TraceEventRaw): string | undefined {
  if (typeof ev.args?.frame === "string" && ev.args.frame) return ev.args.frame;
  const data = ev.args?.data as { frame?: unknown } | undefined;
  return typeof data?.frame === "string" && data.frame ? data.frame : undefined;
}

function pickScriptMeta(data: Record<string, unknown> | undefined): { url?: string; functionName?: string } {
  if (!data) return {};
  const url = typeof data.url === "string" && data.url ? cutText(redactUrlForTool(data.url), 240) : undefined;
  const functionName = typeof data.functionName === "string" && data.functionName ? cutText(data.functionName, 120) : undefined;
  return { url, functionName };
}

/** 纯函数分析 TraceEventRaw[] + 实时 Web Vitals 探针，产出台账报告（零 CDP 依赖，可直接单测）。 */
export function analyzeTraceEvents(
  events: readonly TraceEventRaw[],
  live: LivePerfVitals,
  pageUrl: string,
  elapsedWallMs: number,
  extra?: { truncated?: boolean; warning?: string },
): PerfTraceReport {
  let baseTs = Number.POSITIVE_INFINITY;
  let maxTs = 0;
  let fcpFromTrace: number | undefined;
  let lcpFromTrace: number | undefined;
  let navStartTs: number | undefined;
  let navStartFrame: string | undefined;
  let navStartThreadKey: string | undefined;
  let tracingPageFrameId: string | undefined;
  let clsTotal = 0;
  let tbtMs = 0;

  const crRendererMainKeys = new Set<string>();
  const crRendererMainByPid = new Map<number, string>();
  for (const ev of events) {
    if (
      ev.ph === "M" &&
      ev.name === "thread_name" &&
      ev.args?.name === "CrRendererMain" &&
      typeof ev.pid === "number" &&
      typeof ev.tid === "number"
    ) {
      const key = `${ev.pid}:${ev.tid}`;
      crRendererMainKeys.add(key);
      if (!crRendererMainByPid.has(ev.pid)) crRendererMainByPid.set(ev.pid, key);
    }
    if (ev.name === "TracingStartedInPage" && !tracingPageFrameId) {
      const p = (ev.args?.data as { page?: unknown } | undefined)?.page;
      if (typeof p === "string" && p) tracingPageFrameId = p;
    }
  }

  for (const ev of events) {
    if (typeof ev.ts === "number" && ev.ts > 0) {
      if (ev.ts < baseTs) baseTs = ev.ts;
      const end = ev.ts + (typeof ev.dur === "number" ? ev.dur : 0);
      if (end > maxTs) maxTs = end;
    }
    if (ev.name === "navigationStart" && typeof ev.ts === "number" && ev.ts > 0) {
      const frame = eventFrameId(ev);
      if (tracingPageFrameId && frame && frame !== tracingPageFrameId) continue;
      if (
        crRendererMainKeys.size > 0 &&
        typeof ev.pid === "number" &&
        typeof ev.tid === "number" &&
        !crRendererMainKeys.has(`${ev.pid}:${ev.tid}`)
      ) {
        continue;
      }
      if (navStartTs === undefined || ev.ts >= navStartTs) {
        navStartTs = ev.ts;
        navStartFrame = frame;
        if (typeof ev.pid === "number" && typeof ev.tid === "number") {
          navStartThreadKey = `${ev.pid}:${ev.tid}`;
        }
      }
    }
  }

  const hasNavWindow = navStartTs !== undefined;
  const mainFrameId = navStartFrame ?? tracingPageFrameId;
  let mainThreadKey: string | undefined;
  if (crRendererMainKeys.size > 0) {
    if (navStartThreadKey && crRendererMainKeys.has(navStartThreadKey)) {
      mainThreadKey = navStartThreadKey;
    } else if (navStartThreadKey) {
      const pid = Number(navStartThreadKey.split(":")[0]);
      mainThreadKey = crRendererMainByPid.get(pid) ?? crRendererMainKeys.values().next().value;
    } else {
      mainThreadKey = crRendererMainKeys.values().next().value;
    }
  }

  const isMainThreadEvent = (ev: TraceEventRaw): boolean => {
    if (!mainThreadKey) return true;
    if (typeof ev.pid !== "number" || typeof ev.tid !== "number") return true;
    return `${ev.pid}:${ev.tid}` === mainThreadKey;
  };
  const isMainFrameEvent = (ev: TraceEventRaw): boolean => {
    if (!mainFrameId) return true;
    const f = eventFrameId(ev);
    return !f || f === mainFrameId;
  };

  const originTs = navStartTs ?? (Number.isFinite(baseTs) ? baseTs : 0);

  const longTasks: PerfTraceReport["longTasks"] = [];
  const layoutShifts: PerfTraceReport["layoutShifts"] = [];
  const breakdown: PerfTraceReport["mainThreadBreakdown"] = {
    scriptingMs: 0,
    layoutMs: 0,
    paintingMs: 0,
    parsingMs: 0,
    gcMs: 0,
    otherMs: 0,
    totalMainThreadMs: 0,
  };

  type SpanEntry = {
    name: string;
    ts: number;
    dur: number;
    end: number;
    data?: Record<string, unknown>;
  };
  const xSpans: SpanEntry[] = [];

  for (const ev of events) {
    const name = ev.name ?? "";
    const ts = typeof ev.ts === "number" ? ev.ts : 0;
    if (hasNavWindow && ts > 0 && ts < originTs) continue;
    const offsetMs = originTs > 0 && ts >= originTs ? round1((ts - originTs) / 1000) : 0;

    if (name === "firstContentfulPaint" && ts > 0 && originTs > 0 && ts >= originTs && isMainThreadEvent(ev) && isMainFrameEvent(ev)) {
      fcpFromTrace = round1((ts - originTs) / 1000);
    }
    if (
      name === "largestContentfulPaint::Candidate" &&
      ts > 0 &&
      originTs > 0 &&
      ts >= originTs &&
      isMainThreadEvent(ev) &&
      isMainFrameEvent(ev)
    ) {
      lcpFromTrace = round1((ts - originTs) / 1000);
    }
    if (name === "LayoutShift" && isMainThreadEvent(ev)) {
      const data = (ev.args?.data ?? ev.args) as
        | { score?: number; had_recent_input?: boolean; is_main_frame?: boolean }
        | undefined;
      if (data?.is_main_frame === false) continue;
      const score = typeof data?.score === "number" ? data.score : 0;
      const hadInput = Boolean(data?.had_recent_input);
      if (score > 0) {
        layoutShifts.push({ score: round4(score), startOffsetMs: offsetMs, hadRecentInput: hadInput });
      }
    }
    if (ev.ph === "X" && typeof ev.dur === "number" && ev.dur > 0 && isMainThreadEvent(ev)) {
      xSpans.push({
        name,
        ts,
        dur: ev.dur,
        end: ts + ev.dur,
        data: ev.args?.data as Record<string, unknown> | undefined,
      });
    }
  }
  clsTotal = computeSessionWindowCls(layoutShifts);

  xSpans.sort((a, b) => a.ts - b.ts || b.dur - a.dur);

  // 用区间栈对已分类 span 扣减子 span 时长，避免 EvaluateScript > FunctionCall > Layout 重复计费
  type StackFrame = {
    bucket: Exclude<keyof PerfTraceReport["mainThreadBreakdown"], "otherMs" | "totalMainThreadMs">;
    ts: number;
    dur: number;
    end: number;
    coveredChildUs: number;
    lastChildEnd: number;
  };
  const stack: StackFrame[] = [];
  const flushCompleted = (upToTs: number): void => {
    for (;;) {
      const top = stack[stack.length - 1];
      if (!top || top.end > upToTs) break;
      stack.pop();
      const selfMs = Math.max(0, top.dur - top.coveredChildUs) / 1000;
      breakdown[top.bucket] += selfMs;
      const parent = stack[stack.length - 1];
      if (parent) {
        const covStart = Math.max(parent.ts, parent.lastChildEnd, top.ts);
        const covEnd = Math.min(parent.end, top.end);
        if (covEnd > covStart) {
          parent.coveredChildUs = Math.min(parent.dur, parent.coveredChildUs + (covEnd - covStart));
          parent.lastChildEnd = Math.max(parent.lastChildEnd, covEnd);
        }
      }
    }
  };

  let lastRunTaskEnd = -1;
  for (let i = 0; i < xSpans.length; i++) {
    const span = xSpans[i];
    if (!span) continue;
    if (span.name === "RunTask") {
      if (span.end > lastRunTaskEnd) {
        const effectiveDurUs = span.ts < lastRunTaskEnd ? span.end - lastRunTaskEnd : span.dur;
        const durMs = span.dur / 1000;
        breakdown.totalMainThreadMs += effectiveDurUs / 1000;
        if (span.ts >= lastRunTaskEnd && durMs > 50) {
          tbtMs += durMs - 50;
          const offsetMs = originTs > 0 && span.ts >= originTs ? round1((span.ts - originTs) / 1000) : 0;
          let meta = pickScriptMeta(span.data);
          if (!meta.url || !meta.functionName) {
            for (let j = i + 1; j < xSpans.length; j++) {
              const child = xSpans[j];
              if (!child || child.ts >= span.end) break;
              if (
                child.name === "EvaluateScript" ||
                child.name === "FunctionCall" ||
                child.name === "v8.callFunction"
              ) {
                const cm = pickScriptMeta(child.data);
                if (!meta.url && cm.url) meta = { ...meta, url: cm.url };
                if (!meta.functionName && cm.functionName) meta = { ...meta, functionName: cm.functionName };
                if (meta.url && meta.functionName) break;
              }
            }
          }
          longTasks.push({
            name: "RunTask",
            durationMs: round1(durMs),
            blockingMs: round1(durMs - 50),
            startOffsetMs: offsetMs,
            ...(meta.url ? { url: meta.url } : {}),
            ...(meta.functionName ? { functionName: meta.functionName } : {}),
          });
        }
        lastRunTaskEnd = span.end;
      }
      continue;
    }

    const bucket = classifyMainThreadTask(span.name);
    if (bucket !== "otherMs" && bucket !== "totalMainThreadMs") {
      flushCompleted(span.ts);
      stack.push({
        bucket,
        ts: span.ts,
        dur: span.dur,
        end: span.end,
        coveredChildUs: 0,
        lastChildEnd: span.ts,
      });
    }
  }
  flushCompleted(Number.POSITIVE_INFINITY);

  // 若 trace 未带 RunTask 但页内 PerformanceObserver 捕获了 longtask，补充计入 TBT
  if (longTasks.length === 0 && live.longTasks?.length) {
    for (const lt of live.longTasks) {
      if (lt.durationMs > 50) {
        const blk = lt.durationMs - 50;
        tbtMs += blk;
        longTasks.push({
          name: cutText(lt.name, 80),
          durationMs: round1(lt.durationMs),
          blockingMs: round1(blk),
          startOffsetMs: round1(lt.startOffsetMs),
        });
      }
    }
  }

  const accounted =
    breakdown.scriptingMs + breakdown.layoutMs + breakdown.paintingMs + breakdown.parsingMs + breakdown.gcMs;
  if (breakdown.totalMainThreadMs < accounted) breakdown.totalMainThreadMs = accounted;
  breakdown.otherMs = Math.max(0, round1(breakdown.totalMainThreadMs - accounted));
  breakdown.scriptingMs = round1(breakdown.scriptingMs);
  breakdown.layoutMs = round1(breakdown.layoutMs);
  breakdown.paintingMs = round1(breakdown.paintingMs);
  breakdown.parsingMs = round1(breakdown.parsingMs);
  breakdown.gcMs = round1(breakdown.gcMs);
  breakdown.totalMainThreadMs = round1(breakdown.totalMainThreadMs);

  longTasks.sort((a, b) => b.durationMs - a.durationMs);
  layoutShifts.sort((a, b) => b.score - a.score);

  const resources = (live.resources ?? []).map((r) => ({
    url: cutText(redactUrlForTool(r.url), 240),
    initiatorType: r.initiatorType,
    durationMs: r.durationMs,
    transferSize: r.transferSize,
    ...(r.renderBlockingStatus ? { renderBlockingStatus: r.renderBlockingStatus } : {}),
    ...(r.timings ? { timings: r.timings } : {}),
  }));
  const traceHintEntries = extractTraceNetworkHintsWithKeys(events, {
    originTs,
    mainFrameId,
    requireNavWindow: hasNavWindow,
  });
  const traceNetHints = traceHintEntries.map((x) => x.hint);
  const netList = resources.length > 0 ? resources : traceNetHints;
  const totalTransferBytes = netList.reduce((acc, r) => acc + r.transferSize, 0);
  const slowestRequests = [...netList].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);

  const clsFinal = clsTotal > 0 ? round4(clsTotal) : round4(live.cls ?? 0);
  const durationMs =
    Number.isFinite(baseTs) && maxTs > baseTs ? round1((maxTs - baseTs) / 1000) : Math.max(0, elapsedWallMs);
  // 仅当 trace 含真实主帧 navigationStart 时才优先使用 trace 的 FCP/LCP；非 reload 场景由 live 探针主导
  const fcpFinal = navStartTs !== undefined ? (fcpFromTrace ?? live.fcpMs) : (live.fcpMs ?? fcpFromTrace);
  const lcpFinal = navStartTs !== undefined ? (lcpFromTrace ?? live.lcpMs) : (live.lcpMs ?? lcpFromTrace);
  const lcpBreakdown = computeLcpBreakdown(live, lcpFinal, live.ttfbMs);
  const criticalChain = computeCriticalChain(live, traceHintEntries, fcpFinal, { hasNavWindow });

  const baseReport: Omit<PerfTraceReport, "insights"> = {
    traceId: `trace-${Date.now()}-${randomBytes(2).toString("hex")}`,
    url: cutText(redactUrlForTool(pageUrl), 512),
    capturedAt: Date.now(),
    durationMs,
    eventCount: events.length,
    ...(extra?.truncated ? { truncated: true } : {}),
    ...(extra?.warning ? { warning: extra.warning } : {}),
    cwv: {
      ...(live.ttfbMs !== undefined ? { ttfbMs: live.ttfbMs } : {}),
      ...(fcpFinal !== undefined ? { fcpMs: fcpFinal } : {}),
      ...(lcpFinal !== undefined ? { lcpMs: lcpFinal } : {}),
      ...(live.lcpElement ? { lcpElement: cutText(live.lcpElement, 160) } : {}),
      cls: clsFinal,
      ...(live.inpMs !== undefined ? { inpMs: live.inpMs } : {}),
      tbtMs: round1(tbtMs),
      ...(live.domContentLoadedMs !== undefined ? { domContentLoadedMs: live.domContentLoadedMs } : {}),
      ...(live.loadMs !== undefined ? { loadMs: live.loadMs } : {}),
    },
    ...(lcpBreakdown ? { lcpBreakdown } : {}),
    ...(criticalChain ? { criticalChain } : {}),
    longTasks: longTasks.slice(0, 15),
    layoutShifts: layoutShifts.slice(0, 10),
    mainThreadBreakdown: breakdown,
    networkSummary: {
      totalRequests: netList.length,
      totalTransferBytes,
      slowestRequests,
    },
  };

  return { ...baseReport, insights: buildPerfInsights(baseReport) };
}

function salvageTraceEventsFromPrefix(raw: string): TraceEventRaw[] {
  const headerMatch = /"traceEvents"\s*:\s*\[/.exec(raw);
  let scanStart = -1;
  if (headerMatch) {
    scanStart = headerMatch.index + headerMatch[0].length;
  } else {
    const trimmed = raw.trimStart();
    if (trimmed.startsWith("[")) scanStart = raw.indexOf("[") + 1;
  }
  if (scanStart < 0) return [];

  const slices: string[] = [];
  let inStr = false;
  let escaped = false;
  let depth = 0;
  let objStart = -1;
  for (let i = scanStart; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && objStart !== -1) {
        slices.push(raw.slice(objStart, i + 1));
        objStart = -1;
        if (slices.length >= MAX_TRACE_EVENTS) break;
      } else if (depth < 0) {
        depth = 0;
      }
    } else if (depth === 0 && ch === "]") {
      break;
    }
  }
  if (slices.length === 0) return [];
  try {
    const parsed = JSON.parse(`[${slices.join(",")}]`) as TraceEventRaw[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    const recovered: TraceEventRaw[] = [];
    for (const s of slices) {
      try {
        recovered.push(JSON.parse(s) as TraceEventRaw);
      } catch {
        /* 跳过损坏片段 */
      }
    }
    return recovered;
  }
}

interface TraceStreamReadResult {
  events: TraceEventRaw[];
  truncated: boolean;
  warning?: string;
}

function raceTraceAbort<T>(promise: Promise<T>, active?: ActivePerfTrace): Promise<T> {
  if (!active?.onAbortStop) return promise;
  if (active.disposed) return Promise.reject(new Error("Trace disposed"));
  return new Promise<T>((resolve, reject) => {
    const off = active.onAbortStop!(() => reject(new Error("Trace disposed")));
    promise.then(
      (v) => {
        off();
        resolve(v);
      },
      (err) => {
        off();
        reject(err);
      },
    );
  });
}

export async function readTraceStream(
  cdp: CDPSession,
  streamHandle: string,
  active?: ActivePerfTrace,
): Promise<TraceStreamReadResult> {
  const parts: string[] = [];
  const decoder = new StringDecoder("utf8");
  let totalChars = 0;
  let hitByteLimit = false;
  let hitTimeout = false;
  const streamDeadline = Date.now() + PERF_IO_STREAM_TIMEOUT_MS;
  try {
    for (;;) {
      if (active?.disposed) break;
      const remaining = streamDeadline - Date.now();
      if (remaining <= 0) {
        hitTimeout = true;
        break;
      }
      const chunkTimeout = Math.min(PERF_IO_CHUNK_TIMEOUT_MS, remaining);
      let chunk: { data?: string; eof?: boolean; base64Encoded?: boolean } | undefined;
      try {
        chunk = (await raceTraceAbort(
          withTimeout(
            cdp.send("IO.read", { handle: streamHandle, size: 65536 }) as Promise<
              { data?: string; eof?: boolean; base64Encoded?: boolean } | undefined
            >,
            chunkTimeout,
            "Trace IO.read 超时",
          ),
          active,
        ));
      } catch {
        if (!active?.disposed) hitTimeout = true;
        break;
      }
      if (chunk?.data) {
        const text = chunk.base64Encoded ? decoder.write(Buffer.from(chunk.data, "base64")) : chunk.data;
        if (text) {
          parts.push(text);
          totalChars += text.length;
        }
        if (totalChars > MAX_TRACE_STREAM_CHARS) {
          hitByteLimit = true;
          break;
        }
      }
      if (!chunk || chunk.eof) break;
    }
    const tail = decoder.end();
    if (tail) parts.push(tail);
  } finally {
    await withTimeout(
      cdp.send("IO.close", { handle: streamHandle }),
      PERF_IO_CLOSE_TIMEOUT_MS,
      "Trace IO.close 超时",
    ).catch(() => undefined);
  }

  if (active?.disposed) {
    return { events: [], truncated: true, warning: "Trace 读取已因页面或会话中止而中断" };
  }

  const joined = parts.join("");
  if (!joined.trim()) {
    return hitTimeout
      ? { events: [], truncated: true, warning: "Trace 流读取超时，已回退实时事件/探针数据" }
      : { events: [], truncated: false };
  }

  if (hitByteLimit || hitTimeout) {
    const salvaged = salvageTraceEventsFromPrefix(joined).slice(0, MAX_TRACE_EVENTS);
    return {
      events: salvaged,
      truncated: true,
      warning: hitByteLimit
        ? `Trace 流超过 ${Math.round(MAX_TRACE_STREAM_CHARS / (1024 * 1024))}MB 上限，已从前缀恢复 ${salvaged.length} 条完整事件`
        : `Trace 流读取超时，已从已收前缀恢复 ${salvaged.length} 条完整事件`,
    };
  }

  try {
    const parsed = JSON.parse(joined) as TraceEventRaw[] | { traceEvents?: TraceEventRaw[] };
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.traceEvents) ? parsed.traceEvents : [];
    if (arr.length > MAX_TRACE_EVENTS) {
      return {
        events: arr.slice(0, MAX_TRACE_EVENTS),
        truncated: true,
        warning: `Trace 事件数（${arr.length}）超过 ${MAX_TRACE_EVENTS} 上限，已截断保留前 ${MAX_TRACE_EVENTS} 条`,
      };
    }
    return { events: arr, truncated: false };
  } catch {
    const salvaged = salvageTraceEventsFromPrefix(joined).slice(0, MAX_TRACE_EVENTS);
    return {
      events: salvaged,
      truncated: true,
      warning:
        salvaged.length > 0
          ? `Trace JSON 解析异常，已从前缀恢复 ${salvaged.length} 条完整事件`
          : "Trace JSON 解析失败，已回退实时事件/探针数据",
    };
  }
}

function assertTargetNotSymlink(targetPath: string): void {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error("目标路径存在符号链接或非普通文件，拒绝覆盖");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}

async function writeChunkWithDrain(stream: ReturnType<typeof createWriteStream>, chunk: string): Promise<void> {
  if (stream.write(chunk, "utf8")) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onErr = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const cleanup = (): void => {
      stream.off("drain", onDrain);
      stream.off("error", onErr);
    };
    stream.once("drain", onDrain);
    stream.once("error", onErr);
  });
}

async function writeRawTraceAtomic(targetPath: string, events: readonly TraceEventRaw[]): Promise<void> {
  mkdirSync(dirname(targetPath), { recursive: true });
  assertTargetNotSymlink(targetPath);
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const stream = createWriteStream(tmpPath, { encoding: "utf8", flags: "wx", mode: 0o600 });
  let streamErr: Error | undefined;
  stream.once("error", (err) => {
    streamErr = err;
  });

  try {
    await writeChunkWithDrain(stream, '{"traceEvents":[\n');
    const batch: string[] = [];
    for (let i = 0; i < events.length; i++) {
      batch.push((i > 0 ? ",\n" : "") + JSON.stringify(events[i]));
      if (batch.length >= 250) {
        if (streamErr) throw streamErr;
        await writeChunkWithDrain(stream, batch.join(""));
        batch.length = 0;
      }
    }
    if (batch.length > 0) {
      if (streamErr) throw streamErr;
      await writeChunkWithDrain(stream, batch.join(""));
    }
    await writeChunkWithDrain(stream, "\n]}\n");
    await new Promise<void>((resolve, reject) => {
      if (streamErr) {
        reject(streamErr);
        return;
      }
      stream.once("error", reject);
      stream.end(resolve);
    });
    assertTargetNotSymlink(targetPath);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    stream.destroy();
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

async function stopActiveTraceAndAnalyze(
  sessionId: string,
  ref: PageRef,
  active: ActivePerfTrace,
  opts: { approvedSavePath?: string; saveRawTrace?: boolean; defaultSaveDir?: string },
): Promise<PerfTraceReport | null> {
  const { cdp, page } = active;
  if (active.builtinStop) {
    active.endSent = true;
    const live = !page.isClosed?.() && !active.disposed
      ? await withTimeout(page.evaluate(LIVE_VITALS_PROBE_EXPR), PERF_LIVE_PROBE_TIMEOUT_MS, "实时探针超时")
          .then((res) => (res ?? {}) as LivePerfVitals)
          .catch(() => ({} as LivePerfVitals))
      : {};
    const out = await active.builtinStop({ maxEvents: MAX_TRACE_EVENTS });
    if (active.disposed) return null;
    const warning = out.truncated ? `宿主 Trace 事件达到 ${MAX_TRACE_EVENTS} 上限，已截断` : undefined;
    const report = analyzeTraceEvents(out.events, live, page.url(), Date.now() - active.startedAt, {
      truncated: out.truncated,
      warning,
    });
    if (opts.approvedSavePath || opts.saveRawTrace) {
      const safeSid = sessionId.replace(/[^A-Za-z0-9_-]/g, "_") || "anon";
      const baseDir = opts.defaultSaveDir ?? join(tmpdir(), "cyberslots-browser-traces", safeSid);
      const targetPath =
        opts.approvedSavePath ??
        join(baseDir, `trace-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(2).toString("hex")}.json`);
      await writeRawTraceAtomic(targetPath, out.events);
      report.rawTracePath = targetPath;
    }
    ref.lastPerfReport = report;
    return report;
  }
  let streamHandle: string | undefined;
  let frozenLive: LivePerfVitals = {};
  try {
    let completeResolve: ((ev: { stream?: string }) => void) | undefined;
    const completePromise = new Promise<{ stream?: string }>((resolve) => {
      completeResolve = resolve;
    });
    const onComplete = (ev: unknown): void => {
      completeResolve?.((ev as { stream?: string }) ?? {});
    };
    cdp.once?.("Tracing.tracingComplete", onComplete);
    let endOk = true;
    active.endSent = true;
    await withTimeout(cdp.send("Tracing.end"), TRACE_COMPLETE_TIMEOUT_MS, "Tracing.end 超时").catch(() => {
      endOk = false;
    });
    // 在读取可能耗时的 IO 流前先冻结实时页面探针快照，保证停止边界一致
    const livePromise = !page.isClosed?.() && !active.disposed
      ? raceTraceAbort(
          withTimeout(page.evaluate(LIVE_VITALS_PROBE_EXPR), PERF_LIVE_PROBE_TIMEOUT_MS, "实时探针超时"),
          active,
        )
          .then((res) => (res ?? {}) as LivePerfVitals)
          .catch(() => ({} as LivePerfVitals))
      : Promise.resolve({} as LivePerfVitals);

    let timer: NodeJS.Timeout | undefined;
    const abortStopPromise = new Promise<{ stream?: string }>((resolve) => {
      if (active.disposed) {
        resolve({});
        return;
      }
      const off = active.onAbortStop?.(() => resolve({}));
      void completePromise.finally(() => off?.());
    });
    const done = endOk
      ? await Promise.race([
          completePromise,
          abortStopPromise,
          new Promise<{ stream?: string }>((resolve) => {
            timer = setTimeout(() => resolve({}), TRACE_COMPLETE_TIMEOUT_MS);
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
          cdp.off?.("Tracing.tracingComplete", onComplete);
        })
      : await Promise.race([completePromise, abortStopPromise, Promise.resolve({} as { stream?: string })]).finally(
          () => {
            cdp.off?.("Tracing.tracingComplete", onComplete);
          },
        );
    streamHandle = done.stream;

    frozenLive = active.disposed ? {} : ((await livePromise) ?? {});
  } finally {
    active.offCollected();
    if (active.initScriptId) {
      const scriptId = active.initScriptId;
      active.initScriptId = undefined;
      await withTimeout(
        cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }),
        PERF_IO_CLOSE_TIMEOUT_MS,
        "removeScriptToEvaluateOnNewDocument 超时",
      ).catch(() => undefined);
    }
  }

  if (active.disposed) return null;

  let events = active.events;
  let truncated = events.length >= MAX_TRACE_EVENTS;
  let warning: string | undefined = truncated
    ? `实时收集事件达到 ${MAX_TRACE_EVENTS} 上限，已截断`
    : undefined;

  if (streamHandle) {
    try {
      const streamRes = await readTraceStream(cdp, streamHandle, active);
      if (active.disposed) return null;
      if (streamRes.events.length > 0) {
        events = streamRes.events;
        truncated = streamRes.truncated;
        warning = streamRes.warning;
      } else if (streamRes.warning) {
        truncated = streamRes.truncated;
        warning = streamRes.warning;
      }
    } catch {
      /* 回落已收集的 Tracing.dataCollected 事件 */
    }
  }

  if (active.disposed) return null;

  const live = frozenLive;
  const report = analyzeTraceEvents(events, live, page.url(), Date.now() - active.startedAt, {
    truncated,
    warning,
  });

  if (opts.approvedSavePath || opts.saveRawTrace) {
    const safeSid = sessionId.replace(/[^A-Za-z0-9_-]/g, "_") || "anon";
    const baseDir = opts.defaultSaveDir ?? join(tmpdir(), "cyberslots-browser-traces", safeSid);
    const targetPath =
      opts.approvedSavePath ??
      join(baseDir, `trace-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(2).toString("hex")}.json`);
    await writeRawTraceAtomic(targetPath, events);
    report.rawTracePath = targetPath;
  }

  ref.lastPerfReport = report;
  return report;
}

function spillPerfText(
  tool: string,
  text: string,
  spill?: (tool: string, text: string) => string,
): string {
  return spill ? spill(tool, text) : text;
}

function waitAbortableMs(ms: number, active: ActivePerfTrace): Promise<void> {
  if (ms <= 0 || active.disposed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      if (active.abortWait === abort) active.abortWait = undefined;
      resolve();
    };
    const abort = (): void => {
      done();
    };
    const timer = setTimeout(done, ms);
    active.abortWait = abort;
  });
}

export async function runPerformanceStartTrace(
  host: PerformanceToolHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  timeout: number,
): Promise<PageToolResult> {
  if (ref.perfTrace) {
    return textResult("当前会话已有性能 Trace 进行中，请先调用 performance_stop_trace", true);
  }
  const cdp = await host.cdpSession(ref, page);
  const categories =
    Array.isArray(args.categories) && args.categories.length > 0
      ? (args.categories as string[])
      : [...DEFAULT_TRACE_CATEGORIES];
  const reload = args.reload === true;
  const autoStop = args.autoStop === true;
  const ignoreCache = args.ignoreCache === true;
  const waitMs = typeof args.waitMs === "number" ? args.waitMs : reload ? 500 : 1000;

  const events: TraceEventRaw[] = [];
  const onCollected = (ev: unknown): void => {
    const val = (ev as { value?: TraceEventRaw[] })?.value;
    if (!Array.isArray(val) || events.length >= MAX_TRACE_EVENTS) return;
    const take = Math.min(val.length, MAX_TRACE_EVENTS - events.length);
    for (let i = 0; i < take; i++) {
      const item = val[i];
      if (item) events.push(item);
    }
  };
  cdp.on?.("Tracing.dataCollected", onCollected);

  let initScriptId: string | undefined;
  let cacheChanged = false;
  let tracingActive = false;
  let active: ActivePerfTrace | undefined;
  try {
    if (reload) {
      await cdp.send("Page.enable").catch(() => undefined);
      const reg = (await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: VITALS_INIT_SCRIPT }).catch(() => undefined)) as
        | { identifier?: string }
        | undefined;
      initScriptId = reg?.identifier;
      if (ignoreCache) {
        await cdp.send("Network.enable").catch(() => undefined);
        await cdp.send("Network.setCacheDisabled", { cacheDisabled: true }).catch(() => undefined);
        cacheChanged = true;
      }
    } else {
      await page.evaluate(VITALS_INIT_SCRIPT).catch(() => undefined);
    }

    let usedBuiltinTracing = false;
    try {
      await cdp.send("Tracing.start", {
        transferMode: "ReturnAsStream",
        traceConfig: { includedCategories: categories },
      });
    } catch (cdpErr) {
      if (ref.origin === "builtin" && host.builtinTracing) {
        await host.builtinTracing.start(sessionId, categories);
        usedBuiltinTracing = true;
      } else {
        throw cdpErr;
      }
    }
    tracingActive = true;

    const abortStopListeners = new Set<() => void>();
    active = {
      cdp,
      page,
      startedAt: Date.now(),
      categories,
      events,
      initScriptId,
      offCollected: () => cdp.off?.("Tracing.dataCollected", onCollected),
      onAbortStop: (cb) => {
        abortStopListeners.add(cb);
        return () => abortStopListeners.delete(cb);
      },
      abortStop: () => {
        for (const cb of [...abortStopListeners]) {
          try { cb(); } catch {}
        }
        abortStopListeners.clear();
      },
      ...(usedBuiltinTracing && host.builtinTracing
        ? {
            builtinStop: (opts?: { maxEvents?: number }) => host.builtinTracing!.stop(sessionId, opts),
            builtinCancel: () => host.builtinTracing!.cancel(sessionId),
          }
        : {}),
    };
    ref.perfTrace = active;

    if (reload) {
      await page.reload({ waitUntil: "domcontentloaded", timeout });
      if (active.disposed || page.isClosed?.()) {
        if (ref.perfTrace === active) ref.perfTrace = undefined;
        return textResult("性能 Trace 已因页面关闭或会话切换而中止", true);
      }
      await settleDomQuiet(page);
      if (active.disposed || page.isClosed?.()) {
        if (ref.perfTrace === active) ref.perfTrace = undefined;
        return textResult("性能 Trace 已因页面关闭或会话切换而中止", true);
      }
      await host.refreshPageInfo(ref, page);
    }

    if (autoStop) {
      if (waitMs > 0) await waitAbortableMs(waitMs, active);
      if (active.disposed || ref.perfTrace !== active || page.isClosed?.()) {
        if (ref.perfTrace === active) ref.perfTrace = undefined;
        return textResult("性能 Trace 已因页面关闭或会话切换而中止", true);
      }
      active.stopping = true;
      tracingActive = false;
      try {
        const report = await stopActiveTraceAndAnalyze(sessionId, ref, active, {});
        if (!report) {
          return textResult("性能 Trace 已因页面关闭或会话切换而中止", true);
        }
        const outText = JSON.stringify({ ok: true, autoStopped: true, ...report }, null, 2);
        return textResult(spillPerfText("performance_start_trace", outText, host.spill));
      } finally {
        if (ref.perfTrace === active) ref.perfTrace = undefined;
      }
    }

    return textResult(
      JSON.stringify({
        tracing: true,
        startedAt: active.startedAt,
        reload,
        categories,
      }),
    );
  } catch (err) {
    if (ref.perfTrace === active) ref.perfTrace = undefined;
    cdp.off?.("Tracing.dataCollected", onCollected);
    if (tracingActive && !active?.disposed && !active?.endSent) {
      if (active) active.endSent = true;
      await withTimeout(cdp.send("Tracing.end"), PERF_IO_CLOSE_TIMEOUT_MS, "Tracing.end 超时").catch(() => undefined);
    }
    const scriptId = active?.initScriptId ?? initScriptId;
    if (scriptId && !active?.disposed) {
      if (active) active.initScriptId = undefined;
      await withTimeout(
        cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }),
        PERF_IO_CLOSE_TIMEOUT_MS,
        "removeScriptToEvaluateOnNewDocument 超时",
      ).catch(() => undefined);
    }
    return textResult(`启动性能 Trace 失败：${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    if (cacheChanged) {
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => undefined);
    }
  }
}

export async function runPerformanceStopTrace(
  sessionId: string,
  ref: PageRef,
  args: Record<string, unknown>,
  approvedSavePath?: string,
  defaultSaveDir?: string,
  spillResult?: (tool: string, text: string) => string,
): Promise<PageToolResult> {
  const active = ref.perfTrace;
  if (!active) {
    return textResult("当前没有进行中的性能 Trace，请先调用 performance_start_trace", true);
  }
  if (active.stopping) {
    return textResult("当前性能 Trace 正在停止，请稍后再试", true);
  }
  active.stopping = true;
  active.abortWait?.();
  try {
    const report = await stopActiveTraceAndAnalyze(sessionId, ref, active, {
      approvedSavePath,
      saveRawTrace: args.saveRawTrace === true,
      defaultSaveDir,
    });
    if (!report) {
      return textResult("性能 Trace 已因页面关闭或会话切换而中止", true);
    }
    const outText = JSON.stringify({ ok: true, ...report }, null, 2);
    return textResult(spillPerfText("performance_stop_trace", outText, spillResult));
  } finally {
    if (ref.perfTrace === active) ref.perfTrace = undefined;
  }
}

export function runPerformanceAnalyzeInsight(
  ref: PageRef,
  args: Record<string, unknown>,
  spillResult?: (tool: string, text: string) => string,
): PageToolResult {
  const report = ref.lastPerfReport;
  if (!report) {
    return textResult("当前会话尚无已完成的性能 Trace 报告，请先调用 performance_start_trace / performance_stop_trace", true);
  }
  const section = typeof args.section === "string" ? args.section : "all";
  const limit = typeof args.limit === "number" ? args.limit : 15;
  let outText: string;
  switch (section) {
    case "cwv":
      outText = JSON.stringify({ traceId: report.traceId, url: report.url, cwv: report.cwv, ...(report.lcpBreakdown ? { lcpBreakdown: report.lcpBreakdown } : {}) }, null, 2);
      break;
    case "lcp-breakdown":
      outText = JSON.stringify({ traceId: report.traceId, url: report.url, lcpMs: report.cwv.lcpMs, lcpBreakdown: report.lcpBreakdown ?? null }, null, 2);
      break;
    case "long-tasks":
      outText = JSON.stringify({ traceId: report.traceId, tbtMs: report.cwv.tbtMs, longTasks: report.longTasks.slice(0, limit) }, null, 2);
      break;
    case "layout-shifts":
      outText = JSON.stringify({ traceId: report.traceId, cls: report.cwv.cls, layoutShifts: report.layoutShifts.slice(0, limit) }, null, 2);
      break;
    case "breakdown":
      outText = JSON.stringify({ traceId: report.traceId, durationMs: report.durationMs, mainThreadBreakdown: report.mainThreadBreakdown }, null, 2);
      break;
    case "network":
      outText = JSON.stringify({ traceId: report.traceId, networkSummary: report.networkSummary }, null, 2);
      break;
    case "critical-chain":
      outText = JSON.stringify({ traceId: report.traceId, criticalChain: report.criticalChain ?? null }, null, 2);
      break;
    case "insights":
      outText = JSON.stringify({ traceId: report.traceId, insights: report.insights.slice(0, limit) }, null, 2);
      break;
    default:
      outText = JSON.stringify(
        {
          ...report,
          longTasks: report.longTasks.slice(0, limit),
          layoutShifts: report.layoutShifts.slice(0, limit),
        },
        null,
        2,
      );
      break;
  }
  return textResult(spillPerfText("performance_analyze_insight", outText, spillResult));
}

export async function disposePerfTrace(ref: PageRef): Promise<void> {
  const active = ref.perfTrace;
  if (!active) return;
  ref.perfTrace = undefined;
  active.disposed = true;
  active.abortWait?.();
  active.abortStop?.();
  active.offCollected();
  if (!active.endSent) {
    active.endSent = true;
    if (active.builtinCancel) {
      await active.builtinCancel().catch(() => undefined);
    } else {
      await withTimeout(active.cdp.send("Tracing.end"), PERF_IO_CLOSE_TIMEOUT_MS, "Tracing.end 超时").catch(
        () => undefined,
      );
    }
  }
  if (active.initScriptId) {
    const scriptId = active.initScriptId;
    active.initScriptId = undefined;
    await withTimeout(
      active.cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }),
      PERF_IO_CLOSE_TIMEOUT_MS,
      "removeScriptToEvaluateOnNewDocument 超时",
    ).catch(() => undefined);
  }
}
