import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CDPSession, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => join(tmpdir(), "cyberslots-perf-test") },
}));
vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { PageRef } from "./pageRef";
import {
  analyzeTraceEvents,
  disposePerfTrace,
  readTraceStream,
  runPerformanceAnalyzeInsight,
  runPerformanceStartTrace,
  runPerformanceStopTrace,
  VITALS_INIT_SCRIPT,
  type PerformanceToolHost,
  type TraceEventRaw,
} from "./performanceTool";
import { computeCriticalChain, computeLcpBreakdown, computeSessionWindowCls } from "./perfInsights";

function makeRef(): PageRef {
  return {
    page: undefined,
    creating: undefined,
    pageUrl: "https://perf.example/",
    pageTitle: "Perf",
    screenshot: undefined,
    screenshotAt: 0,
    sensitiveUids: new Set(),
    origin: "browser",
    ownsPage: true,
    appLabel: undefined,
    appConnId: undefined,
    appPages: new Set(),
    builtinPageMeta: new Map(),
    uidRegistry: { clear: vi.fn() } as unknown as PageRef["uidRegistry"],
    snapPage: undefined,
    lastSnapshotText: undefined,
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("analyzeTraceEvents CWV 与洞察引擎", () => {
  it("从真实 Chrome Trace 事件聚合 FCP/LCP/CLS/TBT、主线程分类、资源瀑布与诊断洞察", () => {
    const baseUs = 1_000_000;
    const events: TraceEventRaw[] = [
      { ph: "I", name: "TracingStartedInPage", ts: baseUs },
      { ph: "I", name: "firstContentfulPaint", ts: baseUs + 1_200_000 },
      { ph: "I", name: "largestContentfulPaint::Candidate", ts: baseUs + 3_100_000 },
      {
        ph: "I",
        name: "LayoutShift",
        ts: baseUs + 1_500_000,
        args: { data: { score: 0.18, had_recent_input: false } },
      },
      {
        ph: "I",
        name: "LayoutShift",
        ts: baseUs + 1_600_000,
        args: { data: { score: 0.5, had_recent_input: true } }, // had_recent_input=true 不计入 cls
      },
      { ph: "X", name: "RunTask", ts: baseUs + 200_000, dur: 290_000 },
      { ph: "X", name: "EvaluateScript", ts: baseUs + 210_000, dur: 220_000 },
      { ph: "X", name: "Layout", ts: baseUs + 450_000, dur: 45_000 },
      { ph: "X", name: "MajorGC", ts: baseUs + 600_000, dur: 120_000 },
    ];

    const report = analyzeTraceEvents(
      events,
      {
        ttfbMs: 850,
        inpMs: 260,
        resources: [
          {
            url: "https://perf.example/app.js?token=TOPSECRET",
            initiatorType: "script",
            durationMs: 420,
            transferSize: 120_000,
          },
        ],
      },
      "https://perf.example/dash?auth=KEY",
      3500,
    );

    expect(report.url).toContain("auth=***");
    expect(report.url).not.toContain("KEY");
    expect(report.cwv.ttfbMs).toBe(850);
    expect(report.cwv.fcpMs).toBe(1200);
    expect(report.cwv.lcpMs).toBe(3100);
    expect(report.cwv.cls).toBe(0.18);
    expect(report.cwv.inpMs).toBe(260);
    expect(report.cwv.tbtMs).toBe(240);
    expect(report.longTasks).toHaveLength(1);
    expect(report.layoutShifts).toHaveLength(2);
    expect(report.layoutShifts.filter((s) => !s.hadRecentInput)).toHaveLength(1);
    expect(report.mainThreadBreakdown.scriptingMs).toBeGreaterThanOrEqual(220);
    expect(report.mainThreadBreakdown.gcMs).toBe(120);
    expect(report.networkSummary.slowestRequests[0]?.url).toContain("token=***");
    expect(report.networkSummary.slowestRequests[0]?.url).not.toContain("TOPSECRET");

    const ids = report.insights.map((i) => i.id);
    expect(ids).toContain("lcp-needs-improvement");
    expect(ids).toContain("cls-needs-improvement");
    expect(ids).toContain("tbt-needs-improvement");
    expect(ids).toContain("ttfb-high");
    expect(ids).toContain("gc-pressure");
  });
});

describe("performance_start_trace / stop_trace / analyze_insight", () => {
  it("reload+ignoreCache 在 reload 失败时依然恢复 Network.setCacheDisabled(false) 与清理 initScript", async () => {
    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    const sent: Array<{ method: string; params?: unknown }> = [];
    cdp.send = vi.fn(async (method: string, params?: unknown) => {
      sent.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "v-1" };
      return {};
    });
    const page = {
      url: () => "https://perf.example/",
      evaluate: vi.fn(async () => ({})),
      reload: vi.fn(async () => {
        throw new Error("navigation timeout");
      }),
    } as unknown as Page;
    const host: PerformanceToolHost = {
      cdpSession: async () => cdp as unknown as CDPSession,
      refreshPageInfo: vi.fn(async () => {}),
    };
    const ref = makeRef();

    const res = await runPerformanceStartTrace(
      host,
      "s1",
      ref,
      page,
      { reload: true, ignoreCache: true },
      5000,
    );
    expect(res.isError).toBe(true);
    expect(ref.perfTrace).toBeUndefined();
    expect(sent).toContainEqual({ method: "Network.setCacheDisabled", params: { cacheDisabled: true } });
    expect(sent).toContainEqual({ method: "Network.setCacheDisabled", params: { cacheDisabled: false } });
    expect(sent).toContainEqual({
      method: "Page.removeScriptToEvaluateOnNewDocument",
      params: { identifier: "v-1" },
    });
  });

  it("完整 IO 流读回 trace、保存 rawTrace JSON 并支持 performance_analyze_insight 按 section 切片", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-perf-"));
    tempDirs.push(dir);
    const traceOut = join(dir, "raw-trace.json");

    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    const streamPayload = JSON.stringify([
      { ph: "I", name: "TracingStartedInPage", ts: 1000 },
      { ph: "I", name: "firstContentfulPaint", ts: 320_000 },
      { ph: "X", name: "RunTask", ts: 100_000, dur: 110_000 },
    ]);
    let ioReadCount = 0;
    cdp.send = vi.fn(async (method: string) => {
      if (method === "Tracing.end") {
        queueMicrotask(() => cdp.emit("Tracing.tracingComplete", { stream: "stream-1" }));
      }
      if (method === "IO.read") {
        ioReadCount++;
        return ioReadCount === 1
          ? { data: streamPayload.slice(0, 60), eof: false }
          : { data: streamPayload.slice(60), eof: true };
      }
      return {};
    });

    const page = {
      url: () => "https://perf.example/app",
      evaluate: vi.fn(async () => ({ ttfbMs: 42, fcpMs: 319 })),
    } as unknown as Page;
    const host: PerformanceToolHost = {
      cdpSession: async () => cdp as unknown as CDPSession,
      refreshPageInfo: vi.fn(async () => {}),
    };
    const ref = makeRef();

    const started = await runPerformanceStartTrace(host, "s1", ref, page, {}, 5000);
    expect(started.isError).toBeUndefined();
    expect(ref.perfTrace).toBeDefined();

    const dup = await runPerformanceStartTrace(host, "s1", ref, page, {}, 5000);
    expect(dup.isError).toBe(true);

    const stopped = await runPerformanceStopTrace("s1", ref, { saveRawTrace: true }, traceOut);
    expect(stopped.isError).toBeUndefined();
    const report = JSON.parse((stopped.content[0] as { text: string }).text);
    expect(report.ok).toBe(true);
    expect(report.cwv.fcpMs).toBe(319);
    expect(report.cwv.tbtMs).toBe(60);
    expect(report.rawTracePath).toBe(traceOut);
    expect(existsSync(traceOut)).toBe(true);
    expect(JSON.parse(readFileSync(traceOut, "utf8")).traceEvents).toHaveLength(3);

    const cwvSlice = JSON.parse((runPerformanceAnalyzeInsight(ref, { section: "cwv" }).content[0] as { text: string }).text);
    expect(cwvSlice.cwv.fcpMs).toBe(319);
    const ltSlice = JSON.parse((runPerformanceAnalyzeInsight(ref, { section: "long-tasks", limit: 5 }).content[0] as { text: string }).text);
    expect(ltSlice.tbtMs).toBe(60);
    expect(ltSlice.longTasks).toHaveLength(1);
    const insSlice = JSON.parse((runPerformanceAnalyzeInsight(ref, { section: "insights" }).content[0] as { text: string }).text);
    expect(insSlice.insights.length).toBeGreaterThanOrEqual(1);
  });

  it("disposePerfTrace 在无 trace 时幂等，活动时终止 Tracing.end", async () => {
    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    cdp.send = vi.fn(async () => ({}));
    const page = { url: () => "https://perf.example/", evaluate: vi.fn(async () => ({})) } as unknown as Page;
    const host: PerformanceToolHost = { cdpSession: async () => cdp as unknown as CDPSession, refreshPageInfo: async () => {} };
    const ref = makeRef();
    await runPerformanceStartTrace(host, "s1", ref, page, {}, 5000);
    await disposePerfTrace(ref);
    expect(ref.perfTrace).toBeUndefined();
    expect(cdp.send).toHaveBeenCalledWith("Tracing.end");
  });

  it("readTraceStream 正确拼合跨 chunk base64 多字节 UTF-8，且残缺流能恢复前缀并标 truncated", async () => {
    const payload = JSON.stringify({
      traceEvents: [
        { ph: "I", name: "TracingStartedInPage", ts: 1000, args: { msg: "性能测试UTF8" } },
        { ph: "X", name: "RunTask", ts: 2000, dur: 70_000 },
      ],
    });
    const rawBuf = Buffer.from(payload, "utf8");
    const splitAt = payload.indexOf("性") > 0 ? Buffer.byteLength(payload.slice(0, payload.indexOf("性")), "utf8") + 1 : 20;
    const cdpUtf8 = {
      send: vi
        .fn()
        .mockResolvedValueOnce({ data: rawBuf.subarray(0, splitAt).toString("base64"), base64Encoded: true, eof: false })
        .mockResolvedValueOnce({ data: rawBuf.subarray(splitAt).toString("base64"), base64Encoded: true, eof: true })
        .mockResolvedValue({}),
    } as unknown as CDPSession;
    const ok = await readTraceStream(cdpUtf8, "s-utf8");
    expect(ok.truncated).toBe(false);
    expect((ok.events[0]?.args as { msg?: string })?.msg).toBe("性能测试UTF8");

    const broken = '{"traceEvents":[{"ph":"I","name":"TracingStartedInPage","ts":1000},{"ph":"X","name":"RunTask","ts":1000,"dur":80000},{"ph":"X","nam';
    const cdpBroken = {
      send: vi
        .fn()
        .mockResolvedValueOnce({ data: broken, eof: true })
        .mockResolvedValue({}),
    } as unknown as CDPSession;
    const salvaged = await readTraceStream(cdpBroken, "s-broken");
    expect(salvaged.truncated).toBe(true);
    expect(salvaged.events).toHaveLength(2);
    expect(salvaged.events[1]?.name).toBe("RunTask");
  });

  it("analyzeTraceEvents 隔离线程、嵌套自耗时去重、不让无 navigationStart 的 trace LCP 覆盖 live", () => {
    const baseUs = 500_000;
    const events: TraceEventRaw[] = [
      { ph: "M", name: "thread_name", pid: 10, tid: 1, args: { name: "CrRendererMain" } },
      { ph: "M", name: "thread_name", pid: 10, tid: 2, args: { name: "DedicatedWorker" } },
      { ph: "X", name: "EvaluateScript", pid: 10, tid: 2, ts: baseUs, dur: 500_000 }, // 非主线程应忽略
      { ph: "X", name: "RunTask", pid: 10, tid: 1, ts: baseUs, dur: 100_000 },
      { ph: "X", name: "EvaluateScript", pid: 10, tid: 1, ts: baseUs, dur: 80_000, args: { data: { url: "https://a.test/main.js?token=SECRET" } } },
      { ph: "X", name: "FunctionCall", pid: 10, tid: 1, ts: baseUs + 10_000, dur: 60_000, args: { data: { functionName: "boot" } } },
      { ph: "X", name: "Layout", pid: 10, tid: 1, ts: baseUs + 20_000, dur: 30_000 },
      { ph: "I", name: "largestContentfulPaint::Candidate", pid: 10, tid: 1, ts: baseUs + 50_000 },
    ];
    const report = analyzeTraceEvents(
      events,
      { lcpMs: 1450, resources: [{ url: "https://a.test/slow", initiatorType: "fetch", durationMs: 1200, transferSize: 100 }] },
      "https://a.test/",
      200,
      { truncated: true, warning: "truncated test" },
    );
    expect(report.mainThreadBreakdown.scriptingMs).toBe(50);
    expect(report.mainThreadBreakdown.layoutMs).toBe(30);
    expect(report.mainThreadBreakdown.otherMs).toBe(20);
    expect(report.mainThreadBreakdown.totalMainThreadMs).toBe(100);
    expect(report.longTasks[0]?.url).toContain("token=***");
    expect(report.longTasks[0]?.functionName).toBe("boot");
    expect(report.cwv.lcpMs).toBe(1450);
    expect(report.insights.map((i) => i.id)).toContain("slow-resources");
    expect(report.insights.map((i) => i.id)).toContain("trace-truncated");
  });

  it("autoStop 等待期间被 disposePerfTrace 中止时立即退出且只发送一次 Tracing.end", async () => {
    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    let endCount = 0;
    cdp.send = vi.fn(async (method: string) => {
      if (method === "Tracing.end") endCount++;
      return {};
    });
    const page = { url: () => "https://perf.example/", evaluate: vi.fn(async () => ({})), isClosed: () => false } as unknown as Page;
    const host: PerformanceToolHost = { cdpSession: async () => cdp as unknown as CDPSession, refreshPageInfo: async () => {} };
    const ref = makeRef();

    const startPromise = runPerformanceStartTrace(host, "s1", ref, page, { autoStop: true, waitMs: 5000 }, 5000);
    await new Promise((r) => setTimeout(r, 20));
    await disposePerfTrace(ref);
    const res = await startPromise;
    expect(res.isError).toBe(true);
    expect(endCount).toBe(1);
  });

  it("LCP 四阶段拆解与关键阻塞渲染链（含 ResourceSendRequest renderBlocking）可切分提取", () => {
    const baseUs = 1_000_000;
    const events: TraceEventRaw[] = [
      { ph: "I", name: "navigationStart", ts: baseUs, args: { frame: "main-f" } },
      { ph: "I", name: "firstContentfulPaint", ts: baseUs + 1_100_000, args: { frame: "main-f" } },
      { ph: "I", name: "largestContentfulPaint::Candidate", ts: baseUs + 3_200_000, args: { frame: "main-f" } },
      {
        ph: "I",
        name: "ResourceSendRequest",
        ts: baseUs + 120_000,
        args: { data: { requestId: "r-css", url: "https://perf.example/app.css?token=SECRET", priority: "VeryHigh", renderBlocking: "blocking" } },
      },
      {
        ph: "I",
        name: "ResourceFinish",
        ts: baseUs + 820_000,
        args: { data: { requestId: "r-css", encodedDataLength: 42000 } },
      },
    ];
    const report = analyzeTraceEvents(
      events,
      {
        ttfbMs: 300,
        lcpUrl: "https://perf.example/hero.webp?sig=TOK",
        navigationTiming: { dnsMs: 12, tcpMs: 25, tlsMs: 40, ttfbMs: 300, docDownloadMs: 20 },
        resources: [
          {
            url: "https://perf.example/hero.webp?sig=TOK",
            initiatorType: "img",
            startTimeMs: 900,
            responseEndMs: 2800,
            durationMs: 1900,
            transferSize: 180000,
          },
        ],
      },
      "https://perf.example/",
      3500,
    );

    expect(report.lcpBreakdown).toEqual({
      kind: "resource",
      url: "https://perf.example/hero.webp?sig=***",
      lcpMs: 3200,
      ttfbMs: 300,
      resourceLoadDelayMs: 600,
      resourceLoadDurationMs: 1900,
      elementRenderDelayMs: 400,
      dominantPhase: "resource-load-duration",
    });
    expect(report.criticalChain?.navigation?.tlsMs).toBe(40);
    expect(report.criticalChain?.blockingResources[0]?.url).toContain("token=***");
    expect(report.criticalChain?.blockingResources[0]?.renderBlockingStatus).toBe("blocking");
    expect(report.criticalChain?.totalBlockingDurationMs).toBe(700);
    expect(report.insights.map((i) => i.id)).toContain("lcp-breakdown");
    expect(report.insights.map((i) => i.id)).toContain("render-blocking-resources");

    const ref = makeRef();
    ref.lastPerfReport = report;
    const lcpSlice = JSON.parse(
      (runPerformanceAnalyzeInsight(ref, { section: "lcp-breakdown" }).content[0] as { text: string }).text,
    );
    expect(lcpSlice.lcpBreakdown.dominantPhase).toBe("resource-load-duration");
    const chainSlice = JSON.parse(
      (runPerformanceAnalyzeInsight(ref, { section: "critical-chain" }).content[0] as { text: string }).text,
    );
    expect(chainSlice.criticalChain.longestBlockingChainMs).toBe(820);
  });

  it("M1/M2: 缺失或不唯一 LCP ResourceTiming 明确标注 status，绝不伪造阶段耗时", () => {
    const missing = computeLcpBreakdown(
      {
        ttfbMs: 200,
        lcpUrl: "https://perf.example/missing.webp",
        resources: [],
      },
      1800,
    );
    expect(missing).toMatchObject({
      kind: "resource",
      lcpMs: 1800,
      ttfbMs: 200,
      status: "resource-timing-unavailable",
    });
    expect(missing?.elementRenderDelayMs).toBeUndefined();
    expect(missing?.dominantPhase).toBeUndefined();

    // preload(link) + img 同 URL：优先匹配 img
    const preloadPlusImg = computeLcpBreakdown(
      {
        ttfbMs: 100,
        lcpUrl: "https://perf.example/hero.jpg",
        resources: [
          { url: "https://perf.example/hero.jpg", initiatorType: "link", startTimeMs: 120, responseEndMs: 300, durationMs: 180, transferSize: 50000 },
          { url: "https://perf.example/hero.jpg", initiatorType: "img", startTimeMs: 500, responseEndMs: 1200, durationMs: 700, transferSize: 50000 },
        ],
      },
      1500,
    );
    expect(preloadPlusImg?.resourceLoadDelayMs).toBe(400);
    expect(preloadPlusImg?.resourceLoadDurationMs).toBe(700);
    expect(preloadPlusImg?.elementRenderDelayMs).toBe(300);

    // 双 img 不同时序且无唯一 loadTime 锚定：ambiguous-resource
    const ambiguous = computeLcpBreakdown(
      {
        ttfbMs: 100,
        lcpUrl: "https://perf.example/hero.jpg",
        resources: [
          { url: "https://perf.example/hero.jpg", initiatorType: "img", startTimeMs: 200, responseEndMs: 600, durationMs: 400, transferSize: 100 },
          { url: "https://perf.example/hero.jpg", initiatorType: "img", startTimeMs: 900, responseEndMs: 1400, durationMs: 500, transferSize: 100 },
        ],
      },
      1600,
    );
    expect(ambiguous?.status).toBe("ambiguous-resource");
    expect(ambiguous?.elementRenderDelayMs).toBeUndefined();
  });

  it("M3/M4/M5/M6/M7/m3: 多导航原点/子frame隔离/pid隔离/url token区分/字体preload排除/并集阻塞/会话窗CLS", () => {
    const events: TraceEventRaw[] = [
      { name: "TracingStartedInPage", ph: "I", pid: 10, ts: 50_000, args: { data: { page: "F_MAIN" } } },
      // 首次旧导航（应被更晚的主文档 navigationStart 覆盖）
      { name: "navigationStart", ph: "R", pid: 10, ts: 100_000, args: { frame: "F_MAIN" } },
      { name: "ResourceSendRequest", ph: "I", pid: 10, ts: 110_000, args: { data: { requestId: "r-old", url: "https://perf.example/old.css", initiatorType: "css", renderBlocking: "blocking", frame: "F_MAIN" } } },
      { name: "ResourceFinish", ph: "I", pid: 10, ts: 150_000, args: { data: { requestId: "r-old", encodedDataLength: 1000 } } },
      // 子 frame 导航不应成为主文档起点
      { name: "navigationStart", ph: "R", pid: 10, ts: 999_000, args: { frame: "F_SUB" } },
      // 最新主文档导航 ts=500_000
      { name: "navigationStart", ph: "R", pid: 10, ts: 500_000, args: { frame: "F_MAIN" } },
      { name: "firstContentfulPaint", ph: "I", pid: 10, ts: 1_200_000, args: { frame: "F_MAIN" } },
      // 同 requestId "1" 在不同 pid 上隔离
      { name: "ResourceSendRequest", ph: "I", pid: 10, ts: 650_000, args: { data: { requestId: "1", url: "https://perf.example/a?token=SECRET1", initiatorType: "css", renderBlocking: "blocking", frame: "F_MAIN" } } },
      { name: "ResourceFinish", ph: "I", pid: 10, ts: 950_000, args: { data: { requestId: "1", encodedDataLength: 5000 } } },
      { name: "ResourceSendRequest", ph: "I", pid: 20, ts: 700_000, args: { data: { requestId: "1", url: "https://perf.example/a?token=SECRET2", initiatorType: "css", renderBlocking: "non_blocking", frame: "F_MAIN" } } },
      { name: "ResourceFinish", ph: "I", pid: 20, ts: 800_000, args: { data: { requestId: "1", encodedDataLength: 1000 } } },
      // 并行重叠阻塞 CSS：[100..400] 与 [200..600] → 并集总阻塞应为 500（不是 300+400=700）
      { name: "ResourceSendRequest", ph: "I", pid: 10, ts: 600_000, args: { data: { requestId: "b1", url: "https://perf.example/b1.css", renderBlocking: "blocking", frame: "F_MAIN" } } },
      { name: "ResourceFinish", ph: "I", pid: 10, ts: 900_000, args: { data: { requestId: "b1", encodedDataLength: 2000 } } },
      { name: "ResourceSendRequest", ph: "I", pid: 10, ts: 700_000, args: { data: { requestId: "b2", url: "https://perf.example/b2.css", renderBlocking: "blocking", frame: "F_MAIN" } } },
      { name: "ResourceFinish", ph: "I", pid: 10, ts: 1_100_000, args: { data: { requestId: "b2", encodedDataLength: 2000 } } },
      // LayoutShift：第一簇 [700ms]=0.08 + [900ms]=0.09 (sum=0.17)，间隔 >1s 后第二簇 [2500ms]=0.05
      { name: "LayoutShift", ph: "I", pid: 10, ts: 1_200_000, args: { data: { score: 0.08, had_recent_input: false, is_main_frame: true } } },
      { name: "LayoutShift", ph: "I", pid: 10, ts: 1_400_000, args: { data: { score: 0.09, had_recent_input: false, is_main_frame: true } } },
      { name: "LayoutShift", ph: "I", pid: 10, ts: 3_000_000, args: { data: { score: 0.05, had_recent_input: false, is_main_frame: true } } },
    ];
    const report = analyzeTraceEvents(
      events,
      {
        ttfbMs: 140,
        resources: [
          { url: "https://perf.example/a?token=SECRET1", initiatorType: "link", startTimeMs: 150, responseEndMs: 450, durationMs: 300, transferSize: 5000 },
          { url: "https://perf.example/a?token=SECRET2", initiatorType: "link", startTimeMs: 200, responseEndMs: 300, durationMs: 100, transferSize: 1000 },
          { url: "https://perf.example/b1.css", initiatorType: "link", startTimeMs: 100, responseEndMs: 400, durationMs: 300, transferSize: 2000 },
          { url: "https://perf.example/b2.css", initiatorType: "link", startTimeMs: 200, responseEndMs: 600, durationMs: 400, transferSize: 2000 },
          // 字体 preload(link) 不应被启发式误判为 render-blocking
          { url: "https://perf.example/font.woff2", initiatorType: "link", startTimeMs: 110, responseEndMs: 350, durationMs: 240, transferSize: 8000 },
        ],
      },
      "https://perf.example/",
      1200,
    );
    const urls = report.criticalChain!.blockingResources.map((r) => r.url);
    expect(urls.some((u) => u.includes("old.css"))).toBe(false);
    expect(urls.some((u) => u.includes("font.woff2"))).toBe(false);
    expect(urls.some((u) => u.includes("b1.css"))).toBe(true);
    expect(urls.filter((u) => u.includes("/a?token=***"))).toHaveLength(1);
    expect(report.criticalChain?.totalBlockingDurationMs).toBe(500);
    expect(report.criticalChain?.latestBlockingEndMs).toBe(600);
    expect(report.cwv.cls).toBe(0.17);

    // 纯 Session Window CLS 1s 间隔 + 5s 上限校验：[0..4800] 内 7 次 = 0.7，第 8 次在 5200ms 开新窗
    expect(
      computeSessionWindowCls([
        { score: 0.1, startOffsetMs: 0, hadRecentInput: false },
        { score: 0.1, startOffsetMs: 800, hadRecentInput: false },
        { score: 0.1, startOffsetMs: 1600, hadRecentInput: false },
        { score: 0.1, startOffsetMs: 2400, hadRecentInput: false },
        { score: 0.1, startOffsetMs: 3200, hadRecentInput: false },
        { score: 0.1, startOffsetMs: 4000, hadRecentInput: false },
        { score: 0.1, startOffsetMs: 4800, hadRecentInput: false },
        { score: 0.1, startOffsetMs: 5200, hadRecentInput: false },
      ]),
    ).toBe(0.7);

    // 非 reload 无 navigationStart 时不凭 trace 伪造跨导航阻塞链
    const noNavReport = analyzeTraceEvents(
      [{ name: "ResourceSendRequest", ph: "I", pid: 10, ts: 10_000, args: { data: { requestId: "stale", url: "https://perf.example/stale.css", renderBlocking: "blocking" } } }],
      {},
      "https://perf.example/",
      500,
    );
    expect(noNavReport.criticalChain).toBeUndefined();
  });

  it("B-M2/B-M3/B-m1/B-m2 IO 超时与并发清理、二次 Trace 重装 Observer、非法 LCP 与全量阻塞链并集", async () => {
    // 1) B-m1: 0/负/NaN ResourceTiming 不误匹配 LCP 拆解；0 duration 但 responseEndMs > 0 缓存命保留
    const badLcp = computeLcpBreakdown(
      {
        ttfbMs: 100,
        lcpUrl: "https://perf.example/hero.png",
        resources: [
          { url: "https://perf.example/hero.png", initiatorType: "img", startTimeMs: 0, responseEndMs: 0, durationMs: 0, transferSize: 0 },
          { url: "https://perf.example/hero.png", initiatorType: "img", startTimeMs: 200, responseEndMs: 100, durationMs: 0, transferSize: 0 },
          { url: "https://perf.example/hero.png", initiatorType: "img", startTimeMs: Number.NaN, responseEndMs: 250, durationMs: 0, transferSize: 0 },
        ],
      },
      600,
    );
    expect(badLcp?.status).toBe("resource-timing-unavailable");

    const zeroDurValid = computeLcpBreakdown(
      {
        ttfbMs: 100,
        lcpUrl: "https://perf.example/cached.png",
        resources: [
          { url: "https://perf.example/cached.png", initiatorType: "img", startTimeMs: 150, responseEndMs: 150, durationMs: 0, transferSize: 0 },
        ],
      },
      600,
    );
    expect(zeroDurValid?.resourceLoadDurationMs).toBe(0);
    expect(zeroDurValid?.elementRenderDelayMs).toBe(450);

    // 2) B-m2: 20 个阻塞资源先对全集算并集再截断 top 15
    const twentyResources = Array.from({ length: 20 }, (_, i) => ({
      url: `https://perf.example/b${i}.css`,
      initiatorType: "link",
      startTimeMs: 100 + i * 20,
      responseEndMs: 110 + i * 20,
      durationMs: 10,
      transferSize: 500,
      renderBlockingStatus: "blocking",
    }));
    const chain = computeCriticalChain({ ttfbMs: 50, resources: twentyResources }, [], 500);
    expect(chain?.blockingResources).toHaveLength(15);
    expect(chain?.totalBlockingDurationMs).toBe(200);

    // 3) B-M3: 第二次非 reload trace 断开旧 observer 并重新 buffered 采集
    const disconnected: number[] = [];
    const observedOpts: Array<{ type: string; buffered?: boolean }> = [];
    let instanceSeq = 0;
    class FakePO {
      private id = ++instanceSeq;
      private cb: (list: { getEntries: () => unknown[] }) => void;
      constructor(cb: (list: { getEntries: () => unknown[] }) => void) {
        this.cb = cb;
      }
      observe(opts: { type: string; buffered?: boolean }) {
        observedOpts.push(opts);
        if (opts.type === "largest-contentful-paint" && opts.buffered) {
          this.cb({ getEntries: () => [{ startTime: 432, loadTime: 300, url: "https://perf.example/h.png" }] });
        }
      }
      disconnect() {
        disconnected.push(this.id);
      }
    }
    const fakeWin: Record<string, unknown> = {};
    const runInit = new Function("window", "PerformanceObserver", VITALS_INIT_SCRIPT);
    runInit(fakeWin, FakePO);
    expect((fakeWin.__csVitals as { lcp: number | null }).lcp).toBe(432);
    runInit(fakeWin, FakePO);
    expect(disconnected.length).toBeGreaterThanOrEqual(4);
    expect((fakeWin.__csVitals as { lcp: number | null }).lcp).toBe(432);
    expect(observedOpts.length).toBe(8);

    // 4) B-M2: 停止阶段 IO.read/IO.close 挂起受超时收敛，且 disposePerfTrace 可立即中断正在 stop 的 trace
    vi.useFakeTimers();
    try {
      const closedStreams: string[] = [];
      const hangCdp = {
        send: vi.fn(async (m: string, params?: { handle?: string }) => {
          if (m === "IO.read") return new Promise(() => undefined);
          if (m === "IO.close") {
            closedStreams.push(params?.handle ?? "");
            return new Promise(() => undefined);
          }
          return {};
        }),
      } as unknown as CDPSession;
      const streamPending = readTraceStream(hangCdp, "h-hang");
      await vi.advanceTimersByTimeAsync(16_000);
      const streamOut = await streamPending;
      expect(streamOut.truncated).toBe(true);
      expect(streamOut.warning).toContain("超时");
      expect(closedStreams).toEqual(["h-hang"]);

      const stopCdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
      stopCdp.send = vi.fn(async () => ({}));
      const ref = makeRef();
      const page = {
        url: () => "https://perf.example/",
        evaluate: vi.fn(async () => ({})),
        isClosed: () => false,
      } as unknown as Page;
      await runPerformanceStartTrace(
        { cdpSession: async () => stopCdp as unknown as CDPSession, refreshPageInfo: vi.fn(async () => {}) },
        "s1",
        ref,
        page,
        {},
        5000,
      );
      const stopPromise = runPerformanceStopTrace("s1", ref, {});
      await Promise.resolve();
      await disposePerfTrace(ref);
      const stopRes = await stopPromise;
      expect(stopRes.isError).toBe(true);
      expect(ref.perfTrace).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
