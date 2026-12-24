import { describe, expect, it } from "vitest";

import { parseCustomTracks, resolveMainThreadForTrace, sliceCustomTrackReport } from "./performanceCustomTrack";
import { analyzeTraceEvents, type TraceEventRaw } from "./performanceTraceParse";
import { PERF_ANALYZE_SECTIONS, runPerformanceAnalyzeInsight, validatePerfAnalyzeArgs } from "./performanceTool";
import type { PageRef } from "./pageRef";

describe("performanceCustomTrack & TracingStartedInBrowser disambiguation", () => {
  it("disambiguates duplicate frame records in TracingStartedInBrowser matching CrRendererMain", () => {
    const events: TraceEventRaw[] = [
      { ph: "M", name: "thread_name", pid: 90829, tid: 259, args: { name: "CrRendererMain" } },
      { ph: "M", name: "thread_name", pid: 90824, tid: 259, args: { name: "CrRendererMain" } },
      {
        ph: "I",
        name: "TracingStartedInBrowser",
        pid: 1,
        tid: 1,
        args: {
          data: {
            frames: [
              { frame: "F_MAIN", processId: 90829, url: "about:blank" },
              // Target renderer has no CrRendererMain record in this trace fixture
              { frame: "F_MAIN", processId: 90812, url: "https://web.dev/" },
              { frame: "F_CHILD", parent: "F_MAIN", processId: 90824, url: "https://iframe.example/" },
            ],
          },
        },
      },
    ];
    const resolved = resolveMainThreadForTrace(events, "https://web.dev/");
    expect(resolved.ambiguous).toBe(false);
    expect(resolved.mainThreadKey).toBe("90829:259");
    expect(resolved.mainFrameId).toBe("F_MAIN");
  });

  it("parses real console.timeStamp(ph:I) and blink.user_timing async b/e with id2 & redacts detail URLs", () => {
    const originTs = 1_000_000;
    const events: TraceEventRaw[] = [
      { ph: "M", name: "thread_name", pid: 10, tid: 1, args: { name: "CrRendererMain" } },
      { ph: "R", name: "navigationStart", cat: "blink.user_timing", pid: 10, tid: 1, ts: originTs },
      // Legacy TimeStamp without track must be skipped
      { ph: "I", cat: "devtools.timeline", name: "TimeStamp", pid: 10, tid: 1, ts: originTs + 1000, args: { data: { message: "legacy" } } },
      // Real custom track TimeStamp with start/end + JSON devtools detail
      {
        ph: "I",
        cat: "devtools.timeline",
        name: "TimeStamp",
        pid: 10,
        tid: 1,
        ts: originTs + 5000,
        args: {
          data: {
            message: "Hydration",
            start: originTs + 2000,
            end: originTs + 12000,
            track: "App",
            trackGroup: "Lifecycle",
            color: "primary",
            devtools: JSON.stringify({ url: "https://api.example/x?token=SECRET123" }),
          },
        },
      },
      // Instant TimeStamp (no end) on worker thread in same pid
      {
        ph: "I",
        cat: "devtools.timeline",
        name: "TimeStamp",
        pid: 10,
        tid: 9,
        ts: originTs + 15000,
        args: { data: { message: "WorkerReady", track: "Worker" } },
      },
      // Unresolvable string mark -> incompleteEntries
      {
        ph: "I",
        cat: "devtools.timeline",
        name: "TimeStamp",
        pid: 10,
        tid: 1,
        ts: originTs + 20000,
        args: { data: { message: "MarkRef", start: "some-mark", track: "App" } },
      },
      // blink.user_timing async b/e with id2.local & JSON args.detail
      {
        ph: "b",
        cat: "blink.user_timing",
        name: "FetchProfile",
        pid: 10,
        tid: 1,
        ts: originTs + 20000,
        id2: { local: "0x1" },
        args: {
          detail: JSON.stringify({
            devtools: { dataType: "track-entry", track: "Data", trackGroup: "API" },
            endpoint: "https://api.example/me?access_token=HIDE_ME",
          }),
        },
      },
      {
        ph: "e",
        cat: "blink.user_timing",
        name: "FetchProfile",
        pid: 10,
        tid: 1,
        ts: originTs + 35000,
        id2: { local: "0x1" },
      },
    ];

    const summary = parseCustomTracks(events, { originTs, mainPid: 10 });
    expect(summary.status).toBe("ok");
    expect(summary.incompleteEntries).toBe(1);
    expect(summary.tracks).toEqual(["App", "Data", "Worker"]);
    expect(summary.spans).toHaveLength(3);

    const hydration = summary.spans.find((s) => s.name === "Hydration")!;
    expect(hydration.durMs).toBe(10);
    expect(JSON.stringify(hydration.detail)).not.toContain("SECRET123");

    const worker = summary.spans.find((s) => s.name === "WorkerReady")!;
    expect(worker.instant).toBe(true);
    expect(worker.tid).toBe(9);

    const fetchSpan = summary.spans.find((s) => s.name === "FetchProfile")!;
    expect(fetchSpan.source).toBe("user-timing-async");
    expect(fetchSpan.durMs).toBe(15);
    expect(JSON.stringify(fetchSpan.detail)).not.toContain("HIDE_ME");

    const report = analyzeTraceEvents(events, {}, "https://app.example/", 50);
    expect(PERF_ANALYZE_SECTIONS).toContain("custom-track");
    expect(validatePerfAnalyzeArgs({ section: "custom-track", trackName: "Data", offset: 0 })).toBeUndefined();
    const res = runPerformanceAnalyzeInsight(
      { lastPerfReport: report } as PageRef,
      { section: "custom-track", trackName: "Data", limit: 10 },
    );
    const firstItem = res.content[0];
    const parsed = JSON.parse(firstItem?.type === "text" ? firstItem.text : "{}");
    expect(parsed.total).toBe(1);
    expect(parsed.spans[0].name).toBe("FetchProfile");
    expect(sliceCustomTrackReport(summary, { trackGroup: "API" }).total).toBe(1);
  });

  it("handles sync B/E inner plain nesting, OOPIF isInPrimaryMainFrame, proto pollution, key redaction, cross-pid id2.global, and slice clamping", () => {
    const originTs = 1_000_000;
    const events: TraceEventRaw[] = [
      { ph: "M", name: "thread_name", pid: 10, tid: 1, args: { name: "CrRendererMain" } },
      { ph: "M", name: "thread_name", pid: 20, tid: 1, args: { name: "CrRendererMain" } },
      {
        ph: "I",
        name: "TracingStartedInBrowser",
        pid: 1,
        tid: 1,
        args: {
          data: {
            frames: [
              { frame: "F_MAIN", processId: 10, url: "about:blank" },
              { frame: "F_CHILD", parent: "F_MAIN", isInPrimaryMainFrame: true, processId: 20, url: "https://sub.example/" },
            ],
          },
        },
      },
      // Child OOPIF navigationStart must NOT hijack main frame when TracingStartedInPage is absent
      { ph: "R", name: "navigationStart", pid: 20, tid: 1, ts: originTs + 9000, args: { frame: "F_CHILD" } },
      // Sync B/E nesting: outer track B + inner plain B/E + outer track E
      {
        ph: "B",
        cat: "blink.user_timing",
        name: "OuterTrack",
        pid: 10,
        tid: 1,
        ts: originTs,
        args: {
          detail: JSON.stringify({
            devtools: { dataType: "track-entry", track: "T?token=TRACK_SECRET", trackGroup: "G?key=GRP_SECRET" },
            "https://x.example/?secret=KEY_SECRET": "val",
            ["__proto__"]: { pollutedByTrace: "yes" },
          }),
        },
      },
      { ph: "B", cat: "blink.user_timing", name: "InnerPlain", pid: 10, tid: 1, ts: originTs + 2000 },
      { ph: "E", cat: "blink.user_timing", name: "InnerPlain", pid: 10, tid: 1, ts: originTs + 4000 },
      { ph: "E", cat: "blink.user_timing", name: "OuterTrack", pid: 10, tid: 1, ts: originTs + 20000 },
      // Cross-pid id2.global async b/e
      {
        ph: "b",
        cat: "blink.user_timing",
        name: "GlobalSpan",
        pid: 10,
        tid: 1,
        ts: originTs + 1000,
        id2: { global: "g1" },
        args: { detail: { devtools: { dataType: "track-entry", track: "CrossPid" } } },
      },
      {
        ph: "e",
        cat: "blink.user_timing",
        name: "GlobalSpan",
        pid: 20,
        tid: 1,
        ts: originTs + 11000,
        id2: { global: "g1" },
      },
    ];

    const resolved = resolveMainThreadForTrace(events, "https://app.example/");
    expect(resolved.ambiguous).toBe(false);
    expect(resolved.mainPid).toBe(10);
    expect(resolved.mainFrameId).toBe("F_MAIN");

    const summary = parseCustomTracks(events, { originTs, mainPid: 10 });
    const outer = summary.spans.find((s) => s.name === "OuterTrack")!;
    expect(Object.getPrototypeOf(outer.detail)).toBeNull();
    expect((outer.detail as Record<string, unknown>).pollutedByTrace).toBeUndefined();
    expect(outer.durMs).toBe(20);
    expect(outer.trackName).not.toContain("TRACK_SECRET");
    expect(outer.trackGroup).not.toContain("GRP_SECRET");
    expect(JSON.stringify(outer.detail)).not.toContain("KEY_SECRET");
    const global = summary.spans.find((s) => s.name === "GlobalSpan")!;
    expect(global.durMs).toBe(10);

    // TimeStamp omitting start with relative ms end must not trigger false unit mismatch
    const bigOrigin = 2_000_000_000;
    const noStartSummary = parseCustomTracks(
      [
        {
          ph: "I",
          cat: "devtools.timeline",
          name: "TimeStamp",
          pid: 10,
          tid: 1,
          ts: bigOrigin + 5_000,
          args: { data: { message: "NoStart", end: 12, track: "App" } },
        },
      ],
      { originTs: bigOrigin, mainPid: 10 },
    );
    expect(noStartSummary.incompleteEntries).toBe(0);
    expect(noStartSummary.spans[0]?.durMs).toBe(7);

    // MAX_OPEN_ASYNC plain global entries must not starve a devtools meta span
    const floodEvents: TraceEventRaw[] = [];
    for (let i = 0; i < 2050; i++) {
      floodEvents.push({
        ph: "b",
        cat: "blink.user_timing",
        name: `plain-${i}`,
        pid: 10,
        tid: 1,
        ts: originTs + i,
        id2: { global: `p-${i}` },
      });
    }
    floodEvents.push(
      {
        ph: "b",
        cat: "blink.user_timing",
        name: "ImportantSpan",
        pid: 10,
        tid: 1,
        ts: originTs + 5000,
        id2: { global: "imp" },
        args: { detail: { devtools: { dataType: "track-entry", track: "Important" } } },
      },
      {
        ph: "e",
        cat: "blink.user_timing",
        name: "ImportantSpan",
        pid: 20,
        tid: 1,
        ts: originTs + 15000,
        id2: { global: "imp" },
      },
    );
    const floodSummary = parseCustomTracks(floodEvents, { originTs, mainPid: 10 });
    expect(floodSummary.spans.some((s) => s.name === "ImportantSpan")).toBe(true);
    expect(floodSummary.omittedEntries).toBe(0);

    // Multi-tab ambiguity when two top-level frames compete without same-origin hit
    const multiTabEvents: TraceEventRaw[] = [
      { ph: "M", name: "thread_name", pid: 10, tid: 1, args: { name: "CrRendererMain" } },
      { ph: "M", name: "thread_name", pid: 20, tid: 1, args: { name: "CrRendererMain" } },
      {
        ph: "I",
        name: "TracingStartedInBrowser",
        pid: 1,
        tid: 1,
        args: {
          data: {
            frames: [
              { frame: "F_TAB1", processId: 10, url: "about:blank" },
              { frame: "F_TAB2", processId: 20, url: "https://other.example/" },
            ],
          },
        },
      },
    ];
    const multiResolved = resolveMainThreadForTrace(multiTabEvents, "https://target.example/");
    expect(multiResolved.ambiguous).toBe(true);
    const multiReport = analyzeTraceEvents(multiTabEvents, {}, "https://target.example/", 10);
    expect(multiReport.warning).toContain("ambiguous-main-thread");

    // sliceCustomTrackReport clamps NaN/negative/zero on both summary and !summary
    const clampedEmpty = sliceCustomTrackReport(undefined, { limit: -5, offset: -2 });
    expect(clampedEmpty.limit).toBe(1);
    expect(clampedEmpty.offset).toBe(0);
    const clampedNan = sliceCustomTrackReport(summary, { limit: Number.NaN, offset: Number.NaN });
    expect(clampedNan.limit).toBe(15);
    expect(clampedNan.offset).toBe(0);
    expect(validatePerfAnalyzeArgs({ section: "custom-track", trackName: "x".repeat(201) })).toBeDefined();
  });
});
