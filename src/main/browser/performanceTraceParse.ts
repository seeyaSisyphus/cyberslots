/**
 * performanceTraceParse —— Chrome Performance Trace 事件解析与 IO 流读取叶子模块。
 *
 * 从 performanceTool.ts 拆出，承接 TraceEventRaw 解析（CWV / Long Tasks / Layout Shifts /
 * Main Thread 区间栈去重）与 CDP IO 流分块读取 / 前缀恢复，保持零浏览器宿主依赖。
 */

import { randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

import type { CDPSession, Page } from "playwright-core";

import { cutText } from "@shared/text";
import { withTimeout } from "../util/async";
import { redactUrlForTool } from "../util/urlRedact";
import { L } from "../i18n";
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
  type PerfResourceTimingInput,
} from "./perfInsights";

export const MAX_TRACE_EVENTS = 150_000;
export const MAX_TRACE_STREAM_CHARS = 48 * 1024 * 1024;
export const PERF_IO_CHUNK_TIMEOUT_MS = 3_000;
export const PERF_IO_STREAM_TIMEOUT_MS = 15_000;
export const PERF_IO_CLOSE_TIMEOUT_MS = 2_000;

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

export interface TraceStreamReadResult {
  events: TraceEventRaw[];
  truncated: boolean;
  warning?: string;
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

export function raceTraceAbort<T>(promise: Promise<T>, active?: ActivePerfTrace): Promise<T> {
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
            L("Trace IO.read 超时", "Trace IO.read timed out"),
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
      L("Trace IO.close 超时", "Trace IO.close timed out"),
    ).catch(() => undefined);
  }

  if (active?.disposed) {
    return {
      events: [],
      truncated: true,
      warning: L(
        "Trace 读取已因页面或会话中止而中断",
        "Trace reading aborted due to page or session closure",
      ),
    };
  }

  const joined = parts.join("");
  if (!joined.trim()) {
    return hitTimeout
      ? {
          events: [],
          truncated: true,
          warning: L(
            "Trace 流读取超时，已回退实时事件/探针数据",
            "Trace stream read timed out; fell back to live events/probe data",
          ),
        }
      : { events: [], truncated: false };
  }

  if (hitByteLimit || hitTimeout) {
    const salvaged = salvageTraceEventsFromPrefix(joined).slice(0, MAX_TRACE_EVENTS);
    return {
      events: salvaged,
      truncated: true,
      warning: hitByteLimit
        ? L(
            `Trace 流超过 ${Math.round(MAX_TRACE_STREAM_CHARS / (1024 * 1024))}MB 上限，已从前缀恢复 ${salvaged.length} 条完整事件`,
            `Trace stream exceeded ${Math.round(MAX_TRACE_STREAM_CHARS / (1024 * 1024))}MB limit; salvaged ${salvaged.length} complete events from prefix`,
          )
        : L(
            `Trace 流读取超时，已从已收前缀恢复 ${salvaged.length} 条完整事件`,
            `Trace stream read timed out; salvaged ${salvaged.length} complete events from received prefix`,
          ),
    };
  }

  try {
    const parsed = JSON.parse(joined) as TraceEventRaw[] | { traceEvents?: TraceEventRaw[] };
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.traceEvents) ? parsed.traceEvents : [];
    if (arr.length > MAX_TRACE_EVENTS) {
      return {
        events: arr.slice(0, MAX_TRACE_EVENTS),
        truncated: true,
        warning: L(
          `Trace 事件数（${arr.length}）超过 ${MAX_TRACE_EVENTS} 上限，已截断保留前 ${MAX_TRACE_EVENTS} 条`,
          `Trace event count (${arr.length}) exceeded ${MAX_TRACE_EVENTS} limit; truncated to first ${MAX_TRACE_EVENTS} events`,
        ),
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
          ? L(
              `Trace JSON 解析异常，已从前缀恢复 ${salvaged.length} 条完整事件`,
              `Trace JSON parse error; salvaged ${salvaged.length} complete events from prefix`,
            )
          : L(
              "Trace JSON 解析失败，已回退实时事件/探针数据",
              "Trace JSON parse failed; fell back to live events/probe data",
            ),
    };
  }
}
