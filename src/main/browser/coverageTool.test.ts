import { EventEmitter } from "node:events";
import type { CDPSession, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import {
  harvestCoverageBeforeSwap,
  resumePendingCoverageIfSameOrigin,
  withNavCoverageMigration,
} from "./coverageMigration";
import {
  computeCssUsedBytes,
  computeJsUsedBytes,
  disposeCodeCoverage,
  mergeCarryoverResourcesIntoReport,
  runCodeCoverageTool,
  summarizeCoverageArgs,
  validateCoverageArgs,
  type CoverageToolHost,
} from "./coverageTool";
import type { PageRef } from "./pageRef";

function makeRef(): PageRef {
  return {
    page: undefined,
    creating: undefined,
    pageUrl: "https://cov.example/",
    pageTitle: "Cov",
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

describe("coverageTool 纯函数区间精确归并", () => {
  it("computeJsUsedBytes 精确扣减嵌套函数内部未执行块，不重复计费", () => {
    const res = computeJsUsedBytes([
      {
        functionName: "outer",
        isBlockCoverage: true,
        ranges: [
          { startOffset: 0, endOffset: 1000, count: 1 },
          { startOffset: 200, endOffset: 500, count: 0 },
          { startOffset: 250, endOffset: 300, count: 2 },
        ],
      },
      {
        functionName: "dead",
        ranges: [{ startOffset: 1000, endOffset: 1200, count: 0 }],
      },
    ]);
    // [0,200) 200 + [250,300) 50 + [500,1000) 500 = 750
    expect(res.usedBytes).toBe(750);
    expect(res.maxEndOffset).toBe(1200);
    expect(res.rangesCount).toBe(4);
  });

  it("computeCssUsedBytes 合并重叠样式规则已用字节数", () => {
    const res = computeCssUsedBytes([
      { startOffset: 0, endOffset: 100, used: true },
      { startOffset: 50, endOffset: 180, used: true },
      { startOffset: 180, endOffset: 300, used: false },
    ]);
    expect(res.usedBytes).toBe(180);
    expect(res.maxEndOffset).toBe(300);
  });

  it("validateCoverageArgs 与 summarizeCoverageArgs 参数口径严谨", () => {
    expect(validateCoverageArgs({})).toBeUndefined();
    expect(validateCoverageArgs({ action: "bogus" })).toMatch(/action/);
    expect(validateCoverageArgs({ js: false, css: false })).toMatch(/false/);
    expect(validateCoverageArgs({ limit: 0 })).toMatch(/limit/);
    expect(summarizeCoverageArgs({ action: "start", reload: true })).toContain("start");
    expect(summarizeCoverageArgs({ action: "start", reload: true })).toContain("reload");
  });
});

describe("runCodeCoverageTool CDP 全链路", () => {
  it("snapshot(reload=true) 采集 JS+CSS 覆盖率、脱敏 URL 并自动停域", async () => {
    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    const sent: string[] = [];
    cdp.send = vi.fn(async (method: string) => {
      sent.push(method);
      if (method === "Debugger.enable") {
        cdp.emit("Debugger.scriptParsed", {
          scriptId: "s-1",
          url: "https://cov.example/app.js?token=SECRET123",
          length: 1000,
        });
      }
      if (method === "CSS.enable") {
        cdp.emit("CSS.styleSheetAdded", {
          header: { styleSheetId: "css-1", sourceURL: "https://cov.example/site.css?auth=KEY", length: 500 },
        });
      }
      if (method === "Profiler.takePreciseCoverage") {
        return {
          result: [
            {
              scriptId: "s-1",
              url: "https://cov.example/app.js?token=SECRET123",
              functions: [{ ranges: [{ startOffset: 0, endOffset: 600, count: 1 }] }],
            },
          ],
        };
      }
      if (method === "CSS.stopRuleUsageTracking") {
        return {
          ruleUsage: [{ styleSheetId: "css-1", startOffset: 0, endOffset: 250, used: true }],
        };
      }
      return {};
    });

    const page = {
      url: () => "https://cov.example/?sid=TOK",
      reload: vi.fn(async () => {}),
      evaluate: vi.fn(async () => undefined),
    } as unknown as Page;
    const host: CoverageToolHost = {
      cdpSession: async () => cdp as unknown as CDPSession,
      refreshPageInfo: vi.fn(async () => {}),
    };
    const ref = makeRef();

    const res = await runCodeCoverageTool(host, ref, page, { action: "snapshot", reload: true }, 5000);
    expect(res.isError).toBeUndefined();
    const out = JSON.parse((res.content[0] as { text: string }).text) as {
      ok: boolean;
      summary: { js: { usedBytes: number; unusedBytes: number }; css: { usedBytes: number; unusedBytes: number } };
      resources: Array<{ url: string }>;
    };
    expect(out.ok).toBe(true);
    expect(out.summary.js.usedBytes).toBe(600);
    expect(out.summary.js.unusedBytes).toBe(400);
    expect(out.summary.css.usedBytes).toBe(250);
    expect(out.summary.css.unusedBytes).toBe(250);
    expect(out.resources[0]?.url).toContain("token=***");
    expect(JSON.stringify(out)).not.toContain("SECRET123");
    expect(JSON.stringify(out)).not.toContain("KEY");
    expect(sent.filter((m) => m === "CSS.stopRuleUsageTracking")).toHaveLength(1);
    expect(sent).toContain("Profiler.stopPreciseCoverage");
    expect(ref.coverage).toBeUndefined();
  });

  it("支持 start/stop 交互分段覆盖率，禁止重复 start 并通过 disposeCodeCoverage 安全清理", async () => {
    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    cdp.send = vi.fn(async (method: string) => {
      if (method === "Profiler.takePreciseCoverage") {
        return {
          result: [{ scriptId: "2", url: "https://cov.example/chunk.js", functions: [{ ranges: [{ startOffset: 0, endOffset: 200, count: 1 }] }] }],
        };
      }
      if (method === "CSS.stopRuleUsageTracking") return { ruleUsage: [] };
      return {};
    });
    const page = { url: () => "https://cov.example/" } as unknown as Page;
    const host: CoverageToolHost = {
      cdpSession: async () => cdp as unknown as CDPSession,
      refreshPageInfo: vi.fn(async () => {}),
    };
    const ref = makeRef();

    const emptyStop = await runCodeCoverageTool(host, ref, page, { action: "stop" }, 5000);
    expect(emptyStop.isError).toBe(true);

    const started = await runCodeCoverageTool(host, ref, page, { action: "start", css: false }, 5000);
    expect(JSON.parse((started.content[0] as { text: string }).text).capturing).toBe(true);
    expect(ref.coverage).toBeDefined();

    const dup = await runCodeCoverageTool(host, ref, page, { action: "start" }, 5000);
    expect(dup.isError).toBe(true);

    const stopped = await runCodeCoverageTool(host, ref, page, { action: "stop" }, 5000);
    expect(stopped.isError).toBeUndefined();
    expect(ref.coverage).toBeUndefined();

    await runCodeCoverageTool(host, ref, page, { action: "start" }, 5000);
    await disposeCodeCoverage(ref);
    expect(ref.coverage).toBeUndefined();
  });

  it("C-B2/C-M2/C-M3/C-M4/C-m1: 不关共享域、reload 清快照、UTF-16→UTF-8、自定义URL脱敏与交叉区间异常", async () => {
    // 1) UTF-16→UTF-8 换算与非嵌套交叉区间 protocolAnomaly
    // "😀" 在 UTF-16 占 2 码元，在 UTF-8 占 4 字节；"中" 在 UTF-16 占 1 码元，在 UTF-8 占 3 字节
    const jsSrc = "const x='😀';const y='中';";
    const jsUtf8 = computeJsUsedBytes(
      [
        {
          ranges: [
            { startOffset: 0, endOffset: jsSrc.indexOf(";") + 1, count: 1 },
          ],
        },
      ],
      jsSrc,
    );
    expect(jsUtf8.usedBytes).toBe(Buffer.byteLength(jsSrc.slice(0, jsSrc.indexOf(";") + 1), "utf8"));
    expect(jsUtf8.totalSourceBytes).toBe(Buffer.byteLength(jsSrc, "utf8"));

    const cross = computeJsUsedBytes([
      { ranges: [{ startOffset: 0, endOffset: 100, count: 1 }, { startOffset: 50, endOffset: 150, count: 0 }] },
    ]);
    expect(cross.protocolAnomaly).toBe(true);

    // 2) snapshot(reload=true): 不禁用共享域、清快照与 sensitiveUids、脱敏 data/blob/webpack token
    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    const sent: string[] = [];
    const cssSrc = ".a{content:'🎉'} .b{color:red}";
    cdp.send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      sent.push(method);
      if (method === "Profiler.takePreciseCoverage") {
        return {
          result: [
            {
              scriptId: "s-data",
              url: "data:text/javascript;base64,U0VDUkVUX1BBWUxPQUQ=",
              functions: [{ ranges: [{ startOffset: 0, endOffset: jsSrc.length, count: 1 }] }],
            },
            {
              scriptId: "s-webpack",
              url: "webpack:///app/main.js?token=SECRET_WP#frag",
              functions: [{ ranges: [{ startOffset: 0, endOffset: 10, count: 1 }] }],
            },
          ],
        };
      }
      if (method === "Debugger.getScriptSource" && params?.scriptId === "s-data") {
        return { scriptSource: jsSrc };
      }
      if (method === "CSS.stopRuleUsageTracking") {
        return {
          ruleUsage: [{ styleSheetId: "css-blob", startOffset: 0, endOffset: 16, used: true }],
        };
      }
      if (method === "CSS.getStyleSheetText" && params?.styleSheetId === "css-blob") {
        return { text: cssSrc };
      }
      return {};
    });
    cdp.on("newListener", () => undefined);
    const reload = vi.fn(async () => {
      cdp.emit("CSS.styleSheetAdded", { header: { styleSheetId: "css-blob", sourceURL: "blob:https://cov.example/abc?secret=B", length: cssSrc.length } });
    });
    const page = { url: () => "https://cov.example/", reload, evaluate: vi.fn(async () => undefined) } as unknown as Page;
    const host: CoverageToolHost = {
      cdpSession: async () => cdp as unknown as CDPSession,
      refreshPageInfo: vi.fn(async () => {}),
    };
    const ref = makeRef();
    ref.lastSnapshotText = "stale-snap";
    ref.snapPage = page;
    ref.sensitiveUids.add(7);

    const res = await runCodeCoverageTool(host, ref, page, { action: "snapshot", reload: true }, 5000);
    const out = JSON.parse((res.content[0] as { text: string }).text) as {
      resources: Array<{ url: string; unit?: string; usedBytes: number; totalBytes: number }>;
    };
    expect(ref.lastSnapshotText).toBeUndefined();
    expect(ref.snapPage).toBeUndefined();
    expect(ref.sensitiveUids.size).toBe(0);
    expect(ref.uidRegistry.clear).toHaveBeenCalledTimes(1);
    for (const forbidden of ["DOM.disable", "CSS.disable", "Debugger.disable", "Profiler.disable"]) {
      expect(sent).not.toContain(forbidden);
    }
    expect(JSON.stringify(out)).not.toContain("U0VDUkVUX1BBWUxPQUQ=");
    expect(JSON.stringify(out)).not.toContain("SECRET_WP");
    expect(JSON.stringify(out)).not.toContain("blob:https://cov.example");
    const dataEntry = out.resources.find((r) => r.url.startsWith("<data-script#"));
    const wpEntry = out.resources.find((r) => r.url.startsWith("webpack://"));
    const blobEntry = out.resources.find((r) => r.url.startsWith("<blob-style#"));
    expect(dataEntry?.unit).toBe("utf8-bytes");
    expect(dataEntry?.usedBytes).toBe(Buffer.byteLength(jsSrc, "utf8"));
    expect(wpEntry?.url).toContain("token=***");
    expect(blobEntry?.unit).toBe("utf8-bytes");
    expect(blobEntry?.totalBytes).toBe(Buffer.byteLength(cssSrc, "utf8"));
  });

  it("A-M1/A-m1/A-m2/A-m3 reload/stop 跨源中止、超 2000 资源截断汇总、越界 offset 与 file/javascript URL 脱敏", async () => {
    // 1) A-m2: 有源码时 range.endOffset > sourceText.length 仍标记 protocolAnomaly
    const srcShort = "const a=1;";
    const oobJs = computeJsUsedBytes([{ ranges: [{ startOffset: 0, endOffset: 500, count: 1 }] }], srcShort);
    expect(oobJs.protocolAnomaly).toBe(true);
    const oobCss = computeCssUsedBytes([{ startOffset: 0, endOffset: 500, used: false }], ".a{}");
    expect(oobCss.protocolAnomaly).toBe(true);

    // 2) A-M1: reload 触发跨源跳转时中断采集并停止追踪域
    const cdpStopSpy = vi.fn(async () => ({}));
    let currentUrl = "https://cov.example/";
    const redirPage = {
      url: () => currentUrl,
      reload: vi.fn(async () => {
        currentUrl = "https://evil.example/";
      }),
      evaluate: vi.fn(async () => undefined),
    } as unknown as Page;
    const redirCdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    redirCdp.send = cdpStopSpy;
    const redirRef = makeRef();
    const redirRes = await runCodeCoverageTool(
      { cdpSession: async () => redirCdp as unknown as CDPSession, refreshPageInfo: vi.fn(async () => {}) },
      redirRef,
      redirPage,
      { action: "snapshot", reload: true, css: false },
      5000,
    );
    expect(redirRes.isError).toBe(true);
    expect(cdpStopSpy).toHaveBeenCalledWith("Profiler.stopPreciseCoverage", undefined);
    expect(redirRef.coverage).toBeUndefined();

    // 3) A-M1: start -> stop 跨源拦截并清理活跃 session
    currentUrl = "https://cov.example/";
    const segCdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    segCdp.send = vi.fn(async () => ({}));
    const segRef = makeRef();
    await runCodeCoverageTool(
      { cdpSession: async () => segCdp as unknown as CDPSession, refreshPageInfo: vi.fn(async () => {}) },
      segRef,
      redirPage,
      { action: "start", css: false },
      5000,
    );
    currentUrl = "https://evil.example/new";
    const crossStop = await runCodeCoverageTool(
      { cdpSession: async () => segCdp as unknown as CDPSession, refreshPageInfo: vi.fn(async () => {}) },
      segRef,
      redirPage,
      { action: "stop" },
      5000,
    );
    expect(crossStop.isError).toBe(true);
    expect(segRef.coverage).toBeUndefined();

    // 4) A-m1 & A-m3: >2000 资源受控截断并准确置 resourcesTruncated；file:/javascript:/userinfo URL 彻底脱敏
    currentUrl = "https://cov.example/";
    const bigCdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    bigCdp.send = vi.fn(async (method: string) => {
      if (method === "Profiler.takePreciseCoverage") {
        const result = [
          {
            scriptId: "f-0",
            url: "file:///C:/Users/Alice/Desktop/secret.js",
            functions: [{ ranges: [{ startOffset: 0, endOffset: 50, count: 1 }] }],
          },
          {
            scriptId: "j-0",
            url: "javascript:fetch('https://secret.test')",
            functions: [{ ranges: [{ startOffset: 0, endOffset: 30, count: 1 }] }],
          },
          {
            scriptId: "w-0",
            url: "webpack://user:secretpass@host/src.js?token=SECRET#frag",
            functions: [{ ranges: [{ startOffset: 0, endOffset: 40, count: 1 }] }],
          },
        ];
        for (let i = 0; i < 2050; i++) {
          result.push({
            scriptId: `m-${i}`,
            url: `https://cov.example/m/${i}.js`,
            functions: [{ ranges: [{ startOffset: 0, endOffset: 100, count: i % 2 }] }],
          });
        }
        return { result };
      }
      if (method === "CSS.stopRuleUsageTracking") return { ruleUsage: [] };
      return {};
    });
    const bigRes = await runCodeCoverageTool(
      { cdpSession: async () => bigCdp as unknown as CDPSession, refreshPageInfo: vi.fn(async () => {}) },
      makeRef(),
      { url: () => currentUrl } as unknown as Page,
      { action: "snapshot", css: false, limit: 10 },
      5000,
    );
    const bigJson = JSON.parse((bigRes.content[0] as { text: string }).text) as {
      resourcesTruncated?: boolean;
      totalResources: number;
      resources: Array<{ url: string }>;
    };
    expect(bigJson.resourcesTruncated).toBe(true);
    expect(bigJson.totalResources).toBe(2000);
    expect(bigJson.resources.length).toBeLessThanOrEqual(10);
    const serialized = JSON.stringify(bigJson);
    expect(serialized).not.toContain("Alice");
    expect(serialized).not.toContain("secret.test");
    expect(serialized).not.toContain("secretpass");
  });

  it("Major #9/#10：同 URL 区间并集不重复计费、不同源版本独立核算、首段超 limit 全量保留，收割失败与 nav 异常不虚接", async () => {
    // 1) 同 URL + 同源版本重复执行 [0,60) 不从 60 翻倍为 120；补充 [40,85) 正确并集为 85
    const seg1 = computeJsUsedBytes([{ ranges: [{ startOffset: 0, endOffset: 60, count: 1 }] }], "a".repeat(100));
    const seg2Same = computeJsUsedBytes([{ ranges: [{ startOffset: 0, endOffset: 60, count: 1 }] }], "a".repeat(100));
    const seg2Ext = computeJsUsedBytes([{ ranges: [{ startOffset: 40, endOffset: 85, count: 1 }] }], "a".repeat(100));

    const mergedSame = mergeCarryoverResourcesIntoReport(
      [
        {
          url: "https://cov.example/1",
          durationMs: 10,
          resourcesCount: 1,
          resources: [
            {
              type: "js",
              url: "https://cov.example/app.js",
              totalBytes: 100,
              usedBytes: seg1.usedBytes,
              unusedBytes: 40,
              usedPct: 60,
              rangesCount: 1,
              unit: "utf8-bytes",
              usedIntervals: seg1.usedIntervals,
              sourceSig: "sha256:v1",
            },
          ],
        },
      ],
      [
        {
          type: "js",
          url: "https://cov.example/app.js",
          totalBytes: 100,
          usedBytes: seg2Same.usedBytes,
          unusedBytes: 40,
          usedPct: 60,
          rangesCount: 1,
          unit: "utf8-bytes",
          usedIntervals: seg2Same.usedIntervals,
          sourceSig: "sha256:v1",
        },
      ],
      10,
    );
    expect(mergedSame.jsTotals.usedBytes).toBe(60);
    expect(mergedSame.resources[0]).not.toHaveProperty("usedIntervals");
    expect(mergedSame.resources[0]).not.toHaveProperty("sourceSig");

    const mergedExt = mergeCarryoverResourcesIntoReport(
      [
        {
          url: "https://cov.example/1",
          durationMs: 10,
          resourcesCount: 1,
          resources: [
            {
              type: "js",
              url: "https://cov.example/app.js",
              totalBytes: 100,
              usedBytes: seg1.usedBytes,
              unusedBytes: 40,
              usedPct: 60,
              rangesCount: 1,
              unit: "utf8-bytes",
              usedIntervals: seg1.usedIntervals,
              sourceSig: "sha256:v1",
            },
          ],
        },
      ],
      [
        {
          type: "js",
          url: "https://cov.example/app.js",
          totalBytes: 100,
          usedBytes: seg2Ext.usedBytes,
          unusedBytes: 15,
          usedPct: 85,
          rangesCount: 1,
          unit: "utf8-bytes",
          usedIntervals: seg2Ext.usedIntervals,
          sourceSig: "sha256:v1",
        },
      ],
      10,
    );
    expect(mergedExt.jsTotals.usedBytes).toBe(85);

    // 2) 不同源版本不混算区间
    const mergedDiffVer = mergeCarryoverResourcesIntoReport(
      [
        {
          url: "https://cov.example/1",
          durationMs: 10,
          resourcesCount: 1,
          resources: [
            {
              type: "js",
              url: "https://cov.example/app.js",
              totalBytes: 100,
              usedBytes: 60,
              unusedBytes: 40,
              usedPct: 60,
              rangesCount: 1,
              unit: "utf8-bytes",
              usedIntervals: [[0, 60]],
              sourceSig: "sha256:old",
            },
          ],
        },
      ],
      [
        {
          type: "js",
          url: "https://cov.example/app.js",
          totalBytes: 120,
          usedBytes: 50,
          unusedBytes: 70,
          usedPct: 41.7,
          rangesCount: 1,
          unit: "utf8-bytes",
          usedIntervals: [[0, 50]],
          sourceSig: "sha256:new",
        },
      ],
      10,
    );
    expect(mergedDiffVer.totalResources).toBe(2);
    expect(mergedDiffVer.jsTotals.files).toBe(2);
    expect(mergedDiffVer.jsTotals.usedBytes).toBe(110);

    // 3) 首段资源数量大于 stop limit 时，不丢弃超 limit 资源
    let segIdx = 1;
    const segCdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    segCdp.send = vi.fn(async (method: string) => {
      if (method === "Profiler.takePreciseCoverage") {
        if (segIdx === 1) {
          return {
            result: Array.from({ length: 5 }, (_, i) => ({
              scriptId: `f-${i}`,
              url: `https://cov.example/mod-${i}.js`,
              functions: [{ ranges: [{ startOffset: 0, endOffset: 100 + i * 20, count: i === 0 ? 0 : 1 }] }],
            })),
          };
        }
        return {
          result: [
            {
              scriptId: "s-next",
              url: "https://cov.example/next.js",
              functions: [{ ranges: [{ startOffset: 0, endOffset: 50, count: 1 }] }],
            },
          ],
        };
      }
      if (method === "CSS.stopRuleUsageTracking") return { ruleUsage: [] };
      return {};
    });
    const covPage = { url: () => "https://cov.example/a", isClosed: () => false } as unknown as Page;
    const covHost: CoverageToolHost = {
      cdpSession: async () => segCdp as unknown as CDPSession,
      refreshPageInfo: vi.fn(async () => {}),
    };
    const carryRef = makeRef();
    carryRef.page = covPage;
    await runCodeCoverageTool(covHost, carryRef, covPage, { action: "start", css: false }, 5000);
    expect(await harvestCoverageBeforeSwap(carryRef)).toBe(true);
    expect(carryRef.pendingCoverageMigration?.segments[0]?.resources?.length).toBe(5);
    segIdx = 2;
    await resumePendingCoverageIfSameOrigin(covHost, carryRef, covPage);
    const smallLimitStop = JSON.parse(
      (
        (await runCodeCoverageTool(covHost, carryRef, covPage, { action: "stop", limit: 2 }, 5000))
          .content[0] as { text: string }
      ).text,
    ) as { totalResources: number; summary: { js: { files: number } } };
    expect(smallLimitStop.totalResources).toBe(6);
    expect(smallLimitStop.summary.js.files).toBe(6);

    // 4) 收割失败 fail-closed 记录 COVERAGE_LOST (swap-harvest-failed) 且返回 false
    const failHarvestCdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    failHarvestCdp.send = vi.fn(async (method: string) => {
      if (method === "Profiler.takePreciseCoverage") throw new Error("target crashed");
      return {};
    });
    const failRef = makeRef();
    failRef.page = covPage;
    await runCodeCoverageTool(
      { cdpSession: async () => failHarvestCdp as unknown as CDPSession, refreshPageInfo: vi.fn(async () => {}) },
      failRef,
      covPage,
      { action: "start", css: false },
      5000,
    );
    expect(await harvestCoverageBeforeSwap(failRef)).toBe(false);
    expect(failRef.pendingCoverageMigration).toBeUndefined();
    expect(failRef.lastCoverageLost?.reason).toBe("swap-harvest-failed");

    // 5) withNavCoverageMigration 导航抛错仍在 finally 中收敛 pending 到 COVERAGE_LOST（若跳到跨源/关页）
    const navFailRef = makeRef();
    navFailRef.page = covPage;
    await runCodeCoverageTool(covHost, navFailRef, covPage, { action: "start", css: false }, 5000);
    const crossPage = { url: () => "https://other.example/err", isClosed: () => false } as unknown as Page;
    await expect(
      withNavCoverageMigration(covHost, navFailRef, covPage, () => crossPage, async () => {
        throw new Error("nav failed");
      }),
    ).rejects.toThrow("nav failed");
    expect(navFailRef.pendingCoverageMigration).toBeUndefined();
    expect(navFailRef.lastCoverageLost?.reason).toBe("cross-origin-navigation");
  });

  it("Major #5 (复核)：同 URL、同长度但 getScriptSource 失败时不得按长度合并跨段覆盖率", async () => {
    let phase = 1;
    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    cdp.send = vi.fn(async (method: string) => {
      if (method === "Debugger.getScriptSource") {
        throw new Error("Script source unavailable");
      }
      if (method === "Profiler.takePreciseCoverage") {
        // 两段同 URL、同 totalBytes=100，但分别命中 [0,40) 与 [50,90) 且源码不可得
        return {
          result: [
            {
              scriptId: `s-unhashed-${phase}`,
              url: "https://cov.example/same-len.js",
              functions: [
                {
                  ranges: [
                    phase === 1
                      ? { startOffset: 0, endOffset: 40, count: 1 }
                      : { startOffset: 50, endOffset: 90, count: 1 },
                    { startOffset: 0, endOffset: 100, count: 0 },
                  ],
                },
              ],
            },
          ],
        };
      }
      if (method === "CSS.stopRuleUsageTracking") return { ruleUsage: [] };
      return {};
    });
    const page = { url: () => "https://cov.example/app", isClosed: () => false } as unknown as Page;
    const host: CoverageToolHost = {
      cdpSession: async () => cdp as unknown as CDPSession,
      refreshPageInfo: vi.fn(async () => {}),
    };
    const ref = makeRef();
    ref.page = page;
    await runCodeCoverageTool(host, ref, page, { action: "start", css: false }, 5000);
    expect(await harvestCoverageBeforeSwap(ref)).toBe(true);
    phase = 2;
    await resumePendingCoverageIfSameOrigin(host, ref, page);
    const report = JSON.parse(
      ((await runCodeCoverageTool(host, ref, page, { action: "stop" }, 5000)).content[0] as { text: string }).text,
    ) as {
      totalResources: number;
      summary: { js: { files: number; usedBytes: number } };
      resources: Array<{ url: string; totalBytes: number; usedBytes: number }>;
    };
    // 缺可靠内容哈希时两段必须独立记账，不能错误把不同版本的区间合并
    expect(report.totalResources).toBe(2);
    expect(report.summary.js.files).toBe(2);
    expect(report.resources).toHaveLength(2);
    expect(report.resources.map((r) => r.usedBytes)).toEqual([40, 40]);

    // 连同手构造 len:* 旧格式 signature 也不得合并
    const unhashedManual = mergeCarryoverResourcesIntoReport(
      [
        {
          url: "https://cov.example/1",
          durationMs: 10,
          resourcesCount: 1,
          resources: [
            {
              type: "js",
              url: "https://cov.example/app.js",
              totalBytes: 100,
              usedBytes: 40,
              unusedBytes: 60,
              usedPct: 40,
              rangesCount: 1,
              unit: "utf16-code-units",
              usedIntervals: [[0, 40]],
              sourceSig: "len:utf16-code-units:100",
            },
          ],
        },
      ],
      [
        {
          type: "js",
          url: "https://cov.example/app.js",
          totalBytes: 100,
          usedBytes: 40,
          unusedBytes: 60,
          usedPct: 40,
          rangesCount: 1,
          unit: "utf16-code-units",
          usedIntervals: [[50, 90]],
          sourceSig: "len:utf16-code-units:100",
        },
      ],
      10,
    );
    expect(unhashedManual.totalResources).toBe(2);
    expect(unhashedManual.jsTotals.files).toBe(2);
  });
});
