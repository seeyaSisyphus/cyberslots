/**
 * perfInsights —— Performance Trace 深度洞察纯计算叶子（LCP 四阶段拆解、
 * 网络 Timing / 阻塞关键链与 Web Vitals 洞察建议；零 CDP / Playwright 运行时依赖）。
 */

import { cutText } from "@shared/text";
import { redactUrlForTool } from "../util/urlRedact";
import { L } from "../i18n";

export interface PerfNavigationPhaseTiming {
  redirectMs?: number;
  dnsMs?: number;
  tcpMs?: number;
  tlsMs?: number;
  ttfbMs?: number;
  docDownloadMs?: number;
}

export interface PerfResourceTimingInput {
  url: string;
  initiatorType: string;
  durationMs: number;
  transferSize: number;
  startTimeMs?: number;
  responseEndMs?: number;
  encodedBodySize?: number;
  decodedBodySize?: number;
  protocol?: string;
  renderBlockingStatus?: string;
  timings?: {
    queueMs?: number;
    dnsMs?: number;
    tcpMs?: number;
    tlsMs?: number;
    ttfbMs?: number;
    downloadMs?: number;
  };
}

export interface PerfLiveInput {
  ttfbMs?: number;
  fcpMs?: number;
  lcpMs?: number;
  lcpLoadTimeMs?: number;
  lcpElement?: string;
  lcpUrl?: string;
  cls?: number;
  inpMs?: number;
  domContentLoadedMs?: number;
  loadMs?: number;
  navigationTiming?: PerfNavigationPhaseTiming;
  resources?: PerfResourceTimingInput[];
}

export interface PerfTraceEventInput {
  name?: string;
  ph?: string;
  ts?: number;
  dur?: number;
  pid?: number;
  tid?: number;
  args?: Record<string, unknown>;
}

export interface PerfLcpBreakdown {
  kind: "resource" | "text";
  url?: string;
  lcpMs: number;
  ttfbMs: number;
  resourceLoadDelayMs?: number;
  resourceLoadDurationMs?: number;
  elementRenderDelayMs?: number;
  dominantPhase?: "ttfb" | "resource-load-delay" | "resource-load-duration" | "element-render-delay";
  status?: "matched" | "resource-timing-unavailable" | "ambiguous-resource";
  note?: string;
}

export interface PerfBlockingResource {
  url: string;
  initiatorType: string;
  startTimeMs: number;
  responseEndMs: number;
  durationMs: number;
  transferSize: number;
  renderBlockingStatus: string;
}

export interface PerfCriticalChain {
  navigation?: PerfNavigationPhaseTiming;
  blockingResources: PerfBlockingResource[];
  totalBlockingDurationMs: number;
  longestBlockingChainMs: number;
  latestBlockingEndMs?: number;
}

export interface PerfInsightFinding {
  id: string;
  severity: "critical" | "warning" | "info";
  title: string;
  metric: string;
  recommendation: string;
}

export interface TraceNetworkHint {
  url: string;
  initiatorType: string;
  priority?: string;
  renderBlocking?: string;
  startOffsetMs: number;
  responseEndMs?: number;
  durationMs: number;
  transferSize: number;
}

function r1(n: number): number {
  return Math.round(n * 10) / 10;
}

function normUrlKey(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    return u.toString();
  } catch {
    return raw;
  }
}

/** 标准 CWV Session Window CLS 计算（1s 间隔、5s 最大窗口，取最大窗口之和）。 */
export function computeSessionWindowCls(
  shifts: ReadonlyArray<{ score: number; startOffsetMs: number; hadRecentInput: boolean }>,
): number {
  const eligible = shifts
    .filter((s) => !s.hadRecentInput && Number.isFinite(s.score) && s.score > 0 && Number.isFinite(s.startOffsetMs))
    .sort((a, b) => a.startOffsetMs - b.startOffsetMs);
  if (eligible.length === 0) return 0;
  let best = 0;
  let winStart = eligible[0]!.startOffsetMs;
  let prevEnd = winStart;
  let winSum = 0;
  for (const s of eligible) {
    if (s.startOffsetMs - prevEnd <= 1000 && s.startOffsetMs - winStart <= 5000) {
      winSum += s.score;
    } else {
      if (winSum > best) best = winSum;
      winStart = s.startOffsetMs;
      winSum = s.score;
    }
    prevEnd = s.startOffsetMs;
  }
  if (winSum > best) best = winSum;
  return Math.round(best * 10000) / 10000;
}

export interface ExtractTraceNetworkOptions {
  originTs: number;
  mainFrameId?: string;
  requireNavWindow?: boolean;
}

export interface TraceNetworkHintEntry {
  hint: TraceNetworkHint;
  rawUrlKey: string;
}

function eventFrame(ev: PerfTraceEventInput, data?: Record<string, unknown>): string | undefined {
  if (typeof data?.frame === "string" && data.frame) return data.frame;
  if (typeof ev.args?.frame === "string" && ev.args.frame) return ev.args.frame;
  return undefined;
}

/** 内部提取带未脱敏 canonical key 的网络提示，避免 redacted/truncated URL 碰撞。 */
export function extractTraceNetworkHintsWithKeys(
  events: readonly PerfTraceEventInput[],
  originOrOpts: number | ExtractTraceNetworkOptions,
): TraceNetworkHintEntry[] {
  const opts: ExtractTraceNetworkOptions =
    typeof originOrOpts === "number" ? { originTs: originOrOpts } : originOrOpts;
  const { originTs, mainFrameId, requireNavWindow } = opts;
  interface PendingReq {
    url?: string;
    priority?: string;
    renderBlocking?: string;
    mimeType?: string;
    startTs?: number;
    endTs?: number;
    encodedLen?: number;
    excluded?: boolean;
  }
  const byId = new Map<string, PendingReq>();
  for (const ev of events) {
    const data = ev.args?.data as Record<string, unknown> | undefined;
    const reqId = typeof data?.requestId === "string" ? data.requestId : undefined;
    const ts = typeof ev.ts === "number" ? ev.ts : 0;
    if (!reqId || ts <= 0) continue;
    const scopedId = `${ev.pid ?? 0}:${reqId}`;
    const cur = byId.get(scopedId) ?? {};
    if (ev.name === "ResourceSendRequest") {
      const frame = eventFrame(ev, data);
      if ((requireNavWindow && originTs > 0 && ts < originTs) || (mainFrameId && frame && frame !== mainFrameId)) {
        cur.excluded = true;
      } else if (!cur.excluded) {
        if (typeof data?.url === "string") cur.url = data.url;
        if (typeof data?.priority === "string") cur.priority = data.priority;
        if (typeof data?.renderBlocking === "string") cur.renderBlocking = data.renderBlocking;
        if (cur.startTs === undefined || ts < cur.startTs) cur.startTs = ts;
      }
    } else if (ev.name === "ResourceReceiveResponse") {
      const frame = eventFrame(ev, data);
      if (mainFrameId && frame && frame !== mainFrameId) cur.excluded = true;
      if (!cur.excluded) {
        if (typeof data?.mimeType === "string") cur.mimeType = data.mimeType;
        if (typeof data?.renderBlocking === "string") cur.renderBlocking = data.renderBlocking;
        if (typeof data?.encodedDataLength === "number") cur.encodedLen = data.encodedDataLength;
      }
    } else if (ev.name === "ResourceFinish") {
      if (!cur.excluded) {
        if (requireNavWindow && originTs > 0 && ts < originTs) {
          cur.excluded = true;
        } else {
          cur.endTs = ts;
          if (typeof data?.encodedDataLength === "number" && !cur.encodedLen) {
            cur.encodedLen = data.encodedDataLength;
          }
        }
      }
    }
    byId.set(scopedId, cur);
  }

  const out: TraceNetworkHintEntry[] = [];
  for (const req of byId.values()) {
    if (req.excluded || !req.url || req.startTs === undefined) continue;
    if (requireNavWindow && originTs > 0 && req.startTs < originTs) continue;
    const startOffsetMs = originTs > 0 && req.startTs >= originTs ? r1((req.startTs - originTs) / 1000) : 0;
    const durationMs = req.endTs && req.endTs >= req.startTs ? r1((req.endTs - req.startTs) / 1000) : 0;
    const responseEndMs =
      req.endTs && originTs > 0 && req.endTs >= originTs ? r1((req.endTs - originTs) / 1000) : undefined;
    const mime = (req.mimeType ?? "").toLowerCase();
    const initiatorType = mime.includes("css")
      ? "link"
      : mime.includes("javascript") || mime.includes("ecmascript")
        ? "script"
        : mime.includes("image")
          ? "img"
          : "other";
    out.push({
      rawUrlKey: normUrlKey(req.url),
      hint: {
        url: cutText(redactUrlForTool(req.url), 240),
        initiatorType,
        ...(req.priority ? { priority: req.priority } : {}),
        ...(req.renderBlocking ? { renderBlocking: req.renderBlocking } : {}),
        startOffsetMs,
        ...(responseEndMs !== undefined ? { responseEndMs } : {}),
        durationMs,
        transferSize: req.encodedLen ?? 0,
      },
    });
  }
  return out;
}

/** 从 Chromium Trace 提取 `ResourceSendRequest`/`ResourceReceiveResponse`/`ResourceFinish` 关键链提示。 */
export function extractTraceNetworkAndBlocking(
  events: readonly PerfTraceEventInput[],
  originOrOpts: number | ExtractTraceNetworkOptions,
): TraceNetworkHint[] {
  return extractTraceNetworkHintsWithKeys(events, originOrOpts).map((x) => x.hint);
}

/** 计算 Chrome DevTools Performance Insights 同口径 LCP 四阶段拆解。 */
export function computeLcpBreakdown(
  live: PerfLiveInput,
  lcpMs: number | undefined,
  traceTtfbMs?: number,
): PerfLcpBreakdown | undefined {
  if (typeof lcpMs !== "number" || !Number.isFinite(lcpMs) || lcpMs < 0) return undefined;
  const rawTtfb = live.ttfbMs ?? live.navigationTiming?.ttfbMs ?? traceTtfbMs ?? 0;
  const ttfbMs = r1(Math.max(0, Math.min(lcpMs, rawTtfb)));

  const lcpUrlRaw = typeof live.lcpUrl === "string" && live.lcpUrl.trim() ? live.lcpUrl.trim() : undefined;
  if (!lcpUrlRaw) {
    const elementRenderDelayMs = r1(Math.max(0, lcpMs - ttfbMs));
    const dominantPhase = elementRenderDelayMs >= ttfbMs ? "element-render-delay" : "ttfb";
    return {
      kind: "text",
      lcpMs: r1(lcpMs),
      ttfbMs,
      elementRenderDelayMs,
      dominantPhase,
    };
  }

  const targetKey = normUrlKey(lcpUrlRaw);
  const redactedUrl = cutText(redactUrlForTool(lcpUrlRaw), 240);
  const allMatched = (live.resources ?? []).filter(
    (res): res is PerfResourceTimingInput & { startTimeMs: number; responseEndMs: number } =>
      normUrlKey(res.url) === targetKey &&
      typeof res.startTimeMs === "number" &&
      typeof res.responseEndMs === "number" &&
      Number.isFinite(res.startTimeMs) &&
      Number.isFinite(res.responseEndMs) &&
      res.startTimeMs >= 0 &&
      res.responseEndMs > 0 &&
      res.responseEndMs >= res.startTimeMs &&
      res.responseEndMs <= lcpMs + 5,
  );

  let candidates = allMatched;
  if (candidates.length > 1) {
    const nonPreload = candidates.filter((r) => r.initiatorType !== "link");
    if (nonPreload.length > 0) candidates = nonPreload;
  }
  if (candidates.length > 1 && typeof live.lcpLoadTimeMs === "number" && live.lcpLoadTimeMs > 0) {
    const loadMatched = candidates.filter((r) => Math.abs(r.responseEndMs - live.lcpLoadTimeMs!) <= 2);
    if (loadMatched.length > 0) candidates = loadMatched;
  }

  if (candidates.length === 0) {
    return {
      kind: "resource",
      url: redactedUrl,
      lcpMs: r1(lcpMs),
      ttfbMs,
      status: "resource-timing-unavailable",
      note: L(
        "未能在 ResourceTiming 中匹配到 LCP 资源，无法拆分 Load Delay / Load Duration / Render Delay",
        "Failed to match LCP resource in ResourceTiming; cannot split Load Delay / Load Duration / Render Delay",
      ),
    };
  }

  if (candidates.length > 1) {
    const first = candidates[0]!;
    const differs = candidates.some(
      (c) => Math.abs(c.startTimeMs - first.startTimeMs) > 5 || Math.abs(c.responseEndMs - first.responseEndMs) > 5,
    );
    if (differs) {
      return {
        kind: "resource",
        url: redactedUrl,
        lcpMs: r1(lcpMs),
        ttfbMs,
        status: "ambiguous-resource",
        note: L(
          "同一 LCP 资源 URL 存在多条不同时序的请求记录，无法唯一归因阶段耗时",
          "Multiple timing records exist for the same LCP resource URL; cannot uniquely attribute phase durations",
        ),
      };
    }
  }

  const matchedRes = candidates[0]!;
  const startMs = Math.min(lcpMs, Math.max(ttfbMs, matchedRes.startTimeMs));
  const endMs = Math.min(lcpMs, Math.max(startMs, matchedRes.responseEndMs));
  const resourceLoadDelayMs = r1(Math.max(0, startMs - ttfbMs));
  const resourceLoadDurationMs = r1(Math.max(0, endMs - startMs));
  const elementRenderDelayMs = r1(Math.max(0, lcpMs - endMs));
  const phases: Array<[NonNullable<PerfLcpBreakdown["dominantPhase"]>, number]> = [
    ["ttfb", ttfbMs],
    ["resource-load-delay", resourceLoadDelayMs],
    ["resource-load-duration", resourceLoadDurationMs],
    ["element-render-delay", elementRenderDelayMs],
  ];
  phases.sort((a, b) => b[1] - a[1]);
  return {
    kind: "resource",
    url: redactedUrl,
    lcpMs: r1(lcpMs),
    ttfbMs,
    resourceLoadDelayMs,
    resourceLoadDurationMs,
    elementRenderDelayMs,
    dominantPhase: phases[0]![0],
  };
}

function isTraceBlockingFlag(flag: string | undefined): boolean {
  return flag === "blocking" || flag === "in_body_parser_blocking";
}

function unionIntervalDurationMs(items: ReadonlyArray<{ startTimeMs: number; responseEndMs: number }>): number {
  const spans = items
    .map((x) => [x.startTimeMs, Math.max(x.startTimeMs, x.responseEndMs)] as [number, number])
    .filter(([, e]) => Number.isFinite(e))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (spans.length === 0) return 0;
  let total = 0;
  let [curS, curE] = spans[0]!;
  for (let i = 1; i < spans.length; i++) {
    const [s, e] = spans[i]!;
    if (s <= curE) {
      if (e > curE) curE = e;
    } else {
      total += curE - curS;
      curS = s;
      curE = e;
    }
  }
  total += curE - curS;
  return r1(total);
}

/** 汇总主文档导航分阶段 Timing 与渲染阻塞关键链。 */
export function computeCriticalChain(
  live: PerfLiveInput,
  traceHints: readonly (TraceNetworkHint | TraceNetworkHintEntry)[],
  fcpMs?: number,
  opts?: { hasNavWindow?: boolean },
): PerfCriticalChain | undefined {
  const nav = live.navigationTiming;
  const entries: TraceNetworkHintEntry[] = traceHints.map((item) =>
    "hint" in item ? item : { hint: item, rawUrlKey: normUrlKey(item.url) },
  );
  const hintsByKey = new Map<string, TraceNetworkHintEntry[]>();
  for (const entry of entries) {
    const list = hintsByKey.get(entry.rawUrlKey) ?? [];
    list.push(entry);
    hintsByKey.set(entry.rawUrlKey, list);
  }

  const consumed = new Set<TraceNetworkHintEntry>();
  const blockingResources: PerfBlockingResource[] = [];

  for (const r of live.resources ?? []) {
    const rawKey = normUrlKey(r.url);
    const list = hintsByKey.get(rawKey) ?? [];
    let bestHint: TraceNetworkHintEntry | undefined;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const cand of list) {
      if (consumed.has(cand)) continue;
      if (typeof r.startTimeMs === "number") {
        const d = Math.abs(cand.hint.startOffsetMs - r.startTimeMs);
        if (d < bestDist) {
          bestDist = d;
          bestHint = cand;
        }
      } else {
        bestHint = cand;
        break;
      }
    }
    if (bestHint) consumed.add(bestHint);

    const status = r.renderBlockingStatus ?? bestHint?.hint.renderBlocking;
    const isPreFcpStyle =
      status === undefined &&
      typeof r.startTimeMs === "number" &&
      typeof fcpMs === "number" &&
      r.startTimeMs <= fcpMs &&
      (r.initiatorType === "css" || (r.initiatorType === "link" && /\.css(?:$|\?)/i.test(r.url)));
    if (isTraceBlockingFlag(status) || isPreFcpStyle) {
      const startTimeMs = r1(r.startTimeMs ?? 0);
      const responseEndMs = r1(r.responseEndMs ?? startTimeMs + r.durationMs);
      blockingResources.push({
        url: cutText(redactUrlForTool(r.url), 240),
        initiatorType: r.initiatorType,
        startTimeMs,
        responseEndMs,
        durationMs: r1(r.durationMs),
        transferSize: r.transferSize,
        renderBlockingStatus: status ?? "inferred-pre-fcp-style",
      });
    }
  }

  // 仅当 Trace 与导航共有同一时间原点（如 reload=true 捕获到 navigationStart）时，才把 trace-only 条目并入导航时间线
  if (opts?.hasNavWindow !== false) {
    for (const entry of entries) {
      if (consumed.has(entry) || !isTraceBlockingFlag(entry.hint.renderBlocking)) continue;
      const th = entry.hint;
      blockingResources.push({
        url: th.url,
        initiatorType: th.initiatorType,
        startTimeMs: th.startOffsetMs,
        responseEndMs: r1(th.responseEndMs ?? th.startOffsetMs + th.durationMs),
        durationMs: th.durationMs,
        transferSize: th.transferSize,
        renderBlockingStatus: th.renderBlocking!,
      });
    }
  }

  blockingResources.sort((a, b) => b.responseEndMs - a.responseEndMs || b.durationMs - a.durationMs);
  const totalBlockingDurationMs = unionIntervalDurationMs(blockingResources);
  const maxBlockingEnd = blockingResources.reduce((acc, item) => Math.max(acc, item.responseEndMs), 0);
  const topBlocking = blockingResources.slice(0, 15);
  const navBaseTtfb = live.ttfbMs ?? nav?.ttfbMs;
  const navEndMs = navBaseTtfb !== undefined ? navBaseTtfb + (nav?.docDownloadMs ?? 0) : 0;
  const longestBlockingChainMs = r1(Math.max(navEndMs, maxBlockingEnd));

  if (!nav && topBlocking.length === 0) return undefined;
  return {
    ...(nav ? { navigation: nav } : {}),
    blockingResources: topBlocking,
    totalBlockingDurationMs,
    longestBlockingChainMs,
    latestBlockingEndMs: longestBlockingChainMs,
  };
}

export function buildPerfInsights(report: {
  eventCount: number;
  truncated?: boolean;
  warning?: string;
  cwv: { ttfbMs?: number; fcpMs?: number; lcpMs?: number; lcpElement?: string; cls: number; inpMs?: number; tbtMs: number };
  lcpBreakdown?: PerfLcpBreakdown;
  criticalChain?: PerfCriticalChain;
  longTasks: readonly unknown[];
  mainThreadBreakdown: { gcMs: number; totalMainThreadMs: number };
  networkSummary: { slowestRequests: ReadonlyArray<{ url: string; durationMs: number }> };
}): PerfInsightFinding[] {
  const out: PerfInsightFinding[] = [];
  const { cwv, lcpBreakdown, criticalChain, longTasks, mainThreadBreakdown, networkSummary } = report;
  if (typeof cwv.lcpMs === "number") {
    if (cwv.lcpMs > 4000) {
      out.push({
        id: "lcp-poor",
        severity: "critical",
        title: L("LCP 过慢（> 4000ms）", "LCP too slow (> 4000ms)"),
        metric: `LCP=${cwv.lcpMs}ms${cwv.lcpElement ? ` (${cwv.lcpElement})` : ""}`,
        recommendation: L(
          "优化首屏主资源加载链路，预加载 LCP 图片或内联关键 CSS、消除阻塞渲染的 JS。",
          "Optimize the above-the-fold loading critical path: preload the LCP image, inline critical CSS, and remove render-blocking JS.",
        ),
      });
    } else if (cwv.lcpMs > 2500) {
      out.push({
        id: "lcp-needs-improvement",
        severity: "warning",
        title: L("LCP 待优化（> 2500ms）", "LCP needs improvement (> 2500ms)"),
        metric: `LCP=${cwv.lcpMs}ms`,
        recommendation: L(
          "检查 LCP 资源服务端响应与阻塞渲染资源优先级。",
          "Check server response time for the LCP resource and prioritize against render-blocking assets.",
        ),
      });
    }
  }
  if (lcpBreakdown && lcpBreakdown.dominantPhase && lcpBreakdown.lcpMs > 1200) {
    const recMap: Record<NonNullable<PerfLcpBreakdown["dominantPhase"]>, string> = {
      ttfb: L(
        "主文档 TTFB 占 LCP 主导耗时，优先排查后端响应、CDN 缓存与重定向。",
        "Document TTFB dominates LCP; investigate backend latency, CDN caching, and redirects.",
      ),
      "resource-load-delay": L(
        "LCP 资源发现太晚（Load Delay 主导），避免 CSS 背景图或懒加载，添加 <link rel='preload' fetchpriority='high'>。",
        "LCP resource discovered too late (Load Delay dominant); avoid CSS background images or lazy loading, and add <link rel='preload' fetchpriority='high'>.",
      ),
      "resource-load-duration": L(
        "LCP 资源下载偏慢（Load Duration 主导），优先压缩图片（AVIF/WebP）与合理设置尺寸。",
        "LCP resource download is slow (Load Duration dominant); compress images (AVIF/WebP) and serve appropriately sized assets.",
      ),
      "element-render-delay": L(
        "LCP 资源就绪后渲染被延迟（Render Delay 主导），排查阻塞渲染脚本/样式与客户端水合长任务。",
        "Rendering delayed after LCP resource loaded (Render Delay dominant); inspect render-blocking scripts/CSS and client hydration long tasks.",
      ),
    };
    out.push({
      id: "lcp-breakdown",
      severity: lcpBreakdown.lcpMs > 2500 ? "warning" : "info",
      title: L(`LCP 主导阶段为 ${lcpBreakdown.dominantPhase}`, `Dominant LCP phase: ${lcpBreakdown.dominantPhase}`),
      metric:
        `TTFB=${lcpBreakdown.ttfbMs}ms` +
        (lcpBreakdown.resourceLoadDelayMs !== undefined ? `, loadDelay=${lcpBreakdown.resourceLoadDelayMs}ms` : "") +
        (lcpBreakdown.resourceLoadDurationMs !== undefined ? `, loadDur=${lcpBreakdown.resourceLoadDurationMs}ms` : "") +
        (lcpBreakdown.elementRenderDelayMs !== undefined ? `, renderDelay=${lcpBreakdown.elementRenderDelayMs}ms` : ""),
      recommendation: recMap[lcpBreakdown.dominantPhase],
    });
  }
  if (criticalChain && criticalChain.blockingResources.length > 0 && criticalChain.totalBlockingDurationMs > 200) {
    const top = criticalChain.blockingResources[0]!;
    out.push({
      id: "render-blocking-resources",
      severity: criticalChain.totalBlockingDurationMs > 600 ? "warning" : "info",
      title: L(
        `存在 ${criticalChain.blockingResources.length} 个阻塞渲染关键资源`,
        `${criticalChain.blockingResources.length} render-blocking critical resource(s)`,
      ),
      metric: `totalBlocking=${criticalChain.totalBlockingDurationMs}ms, longestChain=${criticalChain.longestBlockingChainMs}ms (top: ${top.url})`,
      recommendation: L(
        "内联首屏关键 CSS、非关键样式改 media/异步加载，阻塞脚本加 defer/async。",
        "Inline critical above-the-fold CSS, load non-critical styles asynchronously or with media queries, and add defer/async to blocking scripts.",
      ),
    });
  }
  if (typeof cwv.fcpMs === "number") {
    if (cwv.fcpMs > 3000) {
      out.push({
        id: "fcp-poor",
        severity: "critical",
        title: L("FCP 过慢（> 3000ms）", "FCP too slow (> 3000ms)"),
        metric: `FCP=${cwv.fcpMs}ms`,
        recommendation: L(
          "减少首屏渲染阻塞脚本与外链样式数量，内联关键首屏 CSS。",
          "Reduce render-blocking scripts and external stylesheets; inline critical CSS.",
        ),
      });
    } else if (cwv.fcpMs > 1800) {
      out.push({
        id: "fcp-needs-improvement",
        severity: "warning",
        title: L("FCP 待优化（> 1800ms）", "FCP needs improvement (> 1800ms)"),
        metric: `FCP=${cwv.fcpMs}ms`,
        recommendation: L(
          "优化阻塞关键渲染路径与字体加载策略（font-display: swap）。",
          "Optimize the critical rendering path and font loading strategy (font-display: swap).",
        ),
      });
    }
  }
  if (cwv.cls > 0.25) {
    out.push({
      id: "cls-poor",
      severity: "critical",
      title: L("累积布局偏移 CLS 严重（> 0.25）", "Poor CLS (> 0.25)"),
      metric: `CLS=${cwv.cls}`,
      recommendation: L(
        "为图片、广告位与异步组件显式预留 width/height 或 aspect-ratio，避免首屏上方动态插节点。",
        "Reserve explicit width/height or aspect-ratio for images, ads, and async components; avoid inserting content above existing content.",
      ),
    });
  } else if (cwv.cls > 0.1) {
    out.push({
      id: "cls-needs-improvement",
      severity: "warning",
      title: L("累积布局偏移 CLS 偏高（> 0.1）", "CLS needs improvement (> 0.1)"),
      metric: `CLS=${cwv.cls}`,
      recommendation: L(
        "检查字体替换（font-display）与异步渲染占位稳定性。",
        "Check webfont fallback shifts (font-display) and async placeholder dimensions.",
      ),
    });
  }
  if (typeof cwv.inpMs === "number") {
    if (cwv.inpMs > 500) {
      out.push({
        id: "inp-poor",
        severity: "critical",
        title: L("交互响应延迟 INP 严重（> 500ms）", "Poor INP (> 500ms)"),
        metric: `INP=${cwv.inpMs}ms`,
        recommendation: L(
          "拆分交互回调中的同步重计算与强制重排，延后非关键 UI 更新。",
          "Break up heavy synchronous handlers and forced reflows during interactions; defer non-critical UI updates.",
        ),
      });
    } else if (cwv.inpMs > 200) {
      out.push({
        id: "inp-needs-improvement",
        severity: "warning",
        title: L("交互响应延迟 INP 偏高（> 200ms）", "INP needs improvement (> 200ms)"),
        metric: `INP=${cwv.inpMs}ms`,
        recommendation: L(
          "降低输入事件处理函数执行耗时，必要时让出主线程。",
          "Reduce input event handler work and yield to the main thread when necessary.",
        ),
      });
    }
  }
  if (cwv.tbtMs > 600) {
    out.push({
      id: "tbt-poor",
      severity: "critical",
      title: L("主线程阻塞时间 TBT 过高（> 600ms）", "High main-thread blocking TBT (> 600ms)"),
      metric: `TBT=${cwv.tbtMs}ms (${longTasks.length} long tasks)`,
      recommendation: L(
        "拆分超过 50ms 的同步 JS 长任务、减少水合/重计算脚本体积。",
        "Split synchronous JS long tasks (> 50ms) and reduce hydration or heavy computation bundle size.",
      ),
    });
  } else if (cwv.tbtMs > 200) {
    out.push({
      id: "tbt-needs-improvement",
      severity: "warning",
      title: L("主线程存在阻塞长任务（TBT > 200ms）", "Main-thread blocking long tasks (TBT > 200ms)"),
      metric: `TBT=${cwv.tbtMs}ms`,
      recommendation: L(
        "考虑按路由代码分割或延后非关键初始化脚本。",
        "Consider route-based code splitting or deferring non-critical initialization scripts.",
      ),
    });
  }
  if (typeof cwv.ttfbMs === "number" && cwv.ttfbMs > 800) {
    out.push({
      id: "ttfb-high",
      severity: "warning",
      title: L("首字节响应时间 TTFB 偏长（> 800ms）", "High TTFB (> 800ms)"),
      metric: `TTFB=${cwv.ttfbMs}ms`,
      recommendation: L(
        "排查服务端渲染耗时、重定向链或缓存命中策略。",
        "Investigate server rendering latency, redirect chains, or cache hit policies.",
      ),
    });
  }
  if (mainThreadBreakdown.totalMainThreadMs > 0 && mainThreadBreakdown.gcMs / mainThreadBreakdown.totalMainThreadMs > 0.15) {
    out.push({
      id: "gc-pressure",
      severity: "warning",
      title: L("V8 垃圾回收耗时占比较高（> 15%）", "High V8 GC overhead (> 15%)"),
      metric: `GC=${mainThreadBreakdown.gcMs}ms / ${mainThreadBreakdown.totalMainThreadMs}ms`,
      recommendation: L(
        "排查高频短生命周期对象分配或事件循环中的重复克隆。",
        "Investigate frequent short-lived allocations or repeated object cloning in hot loops.",
      ),
    });
  }
  const slowReqs = networkSummary.slowestRequests.filter((r) => r.durationMs > 1000);
  const topSlow = slowReqs[0];
  if (topSlow) {
    out.push({
      id: "slow-resources",
      severity: "warning",
      title: L("存在耗时超过 1000ms 的慢网络资源", "Slow network resource(s) > 1000ms"),
      metric: `${slowReqs.length} slow request(s), max=${topSlow.durationMs}ms (${topSlow.url})`,
      recommendation: L(
        "优化慢请求接口响应、静态资源压缩或缓存与预加载策略。",
        "Optimize slow API endpoints, static asset compression, or caching and preload strategies.",
      ),
    });
  }
  if (report.truncated) {
    out.push({
      id: "trace-truncated",
      severity: "warning",
      title: L(
        "Trace 采样数据已截断，分析结果仅涵盖前缀窗口",
        "Trace data truncated; analysis covers only the prefix window",
      ),
      metric: report.warning ?? `eventCount=${report.eventCount}`,
      recommendation: L(
        "可减少 trace categories 或缩短录制窗口后复测以获取完整时间线。",
        "Reduce trace categories or shorten the recording window for a complete timeline.",
      ),
    });
  }
  if (out.length === 0) {
    out.push({
      id: "perf-healthy",
      severity: "info",
      title: L(
        "核心 Web Vitals 与主线程指标处于良好区间",
        "Core Web Vitals and main-thread metrics look healthy",
      ),
      metric: `TBT=${cwv.tbtMs}ms, CLS=${cwv.cls}`,
      recommendation: L(
        "可继续关注真实用户长尾交互耗时。",
        "Continue monitoring tail-latency real-user interactions.",
      ),
    });
  }
  return out;
}
