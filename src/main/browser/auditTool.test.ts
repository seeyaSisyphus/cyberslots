import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright-core";

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  compositeRgba,
  evaluateAuditFacts,
  parseCssColor,
  runAuditPageTool,
  wcagContrastRatio,
  type AuditToolHost,
  type RawPageAuditFacts,
} from "./auditTool";
import type { PageRef } from "./pageRef";

function healthyFacts(overrides?: Partial<RawPageAuditFacts>): RawPageAuditFacts {
  return {
    url: "https://app.example/docs?token=SECRET",
    protocol: "https:",
    hostname: "app.example",
    title: "CyberSlots Accessible Demo Page",
    lang: "en",
    imgsWithoutAlt: [],
    inputsWithoutLabel: [],
    emptyInteractive: [],
    headingIssues: [],
    duplicateIds: [],
    positiveTabindex: [],
    clickableDivsWithoutRole: [],
    viewportZoomBlocked: false,
    contrastSamples: [
      {
        selector: "p",
        text: "Crisp dark text",
        color: "rgb(17, 24, 39)",
        backgrounds: ["rgb(255, 255, 255)"],
        fontSizePx: 16,
        fontWeight: 400,
      },
    ],
    deprecatedTags: [],
    mixedContentUrls: [],
    unsafeBlankLinks: [],
    oversizedImages: [],
    metaDescription: "A properly configured and accessible web application page.",
    hasViewportMeta: true,
    canonicalHref: "https://app.example/docs",
    h1Count: 1,
    robotsNoindex: false,
    domNodes: 120,
    domMaxDepth: 8,
    ttfbMs: 120,
    fcpMs: 650,
    ...overrides,
  };
}

describe("auditTool WCAG 对比度算法", () => {
  it("parseCssColor 与 compositeRgba 正确合成半透明前背景并计算 WCAG 对比度", () => {
    const white = parseCssColor("rgb(255, 255, 255)")!;
    const black = parseCssColor("#000000")!;
    expect(wcagContrastRatio(black, white)).toBeCloseTo(21, 1);

    const halfBlack = parseCssColor("rgba(0, 0, 0, 0.5)")!;
    const blended = compositeRgba(halfBlack, white);
    const ratio = wcagContrastRatio(blended, white);
    expect(ratio).toBeGreaterThan(3.5);
    expect(ratio).toBeLessThan(4.5);

    expect(parseCssColor("rgb(1.2.3, 0, 0)")).toBeNull();
    expect(parseCssColor("oklch(0.6 0.15 240)")).toBeNull();
  });
});

describe("evaluateAuditFacts 规则引擎", () => {
  it("健康页面五项全满分，URL 敏感参数被脱敏，includePasses 返回 pass 清单", () => {
    const report = evaluateAuditFacts(healthyFacts(), { includePasses: true });
    expect(report.url).toContain("token=***");
    expect(report.url).not.toContain("SECRET");
    expect(report.overallScore).toBe(100);
    expect(report.categories.accessibility?.score).toBe(100);
    expect(report.categories.contrast?.score).toBe(100);
    expect(report.categories["best-practices"]?.score).toBe(100);
    expect(report.categories.seo?.score).toBe(100);
    expect(report.categories.performance?.score).toBe(100);
    expect(report.categories.accessibility?.passes?.length).toBeGreaterThan(0);
  });

  it("检出 WCAG AA 对比度违规、可访问性、安全最佳实践、SEO 与运行时 console/network 错误", () => {
    const report = evaluateAuditFacts(
      healthyFacts({
        title: "",
        lang: "",
        imgsWithoutAlt: ["img#hero"],
        inputsWithoutLabel: ["input#email"],
        headingIssues: ["h1 -> h3 (skipped h2)"],
        duplicateIds: ["dup-id (2x)"],
        viewportZoomBlocked: true,
        contrastSamples: [
          {
            selector: "span.muted",
            text: "Too faint",
            color: "rgb(180, 180, 180)",
            backgrounds: ["rgb(255, 255, 255)"],
            fontSizePx: 14,
            fontWeight: 400,
          },
          {
            selector: "h2.large",
            text: "Large border pass",
            color: "rgb(148, 148, 148)",
            backgrounds: ["rgb(255, 255, 255)"],
            fontSizePx: 24,
            fontWeight: 400,
          },
        ],
        mixedContentUrls: ["http://cdn.example/s.js?token=SECRET"],
        unsafeBlankLinks: ["a.ext"],
        metaDescription: "",
        h1Count: 0,
        domNodes: 2000,
        ttfbMs: 1200,
        fcpMs: 3500,
      }),
      { consoleErrors: 3, networkErrors: 2 },
    );

    const a11yIds = report.categories.accessibility!.violations.map((v) => v.ruleId);
    expect(a11yIds).toContain("image-alt");
    expect(a11yIds).toContain("label");
    expect(a11yIds).toContain("html-has-lang");
    expect(a11yIds).toContain("heading-order");
    expect(a11yIds).toContain("duplicate-id");
    expect(a11yIds).toContain("meta-viewport");
    expect(a11yIds).toContain("document-title");

    const contrastViolations = report.categories.contrast!.violations;
    expect(contrastViolations).toHaveLength(1);
    expect(contrastViolations[0]?.nodes?.[0]).toContain("span.muted");

    const bpIds = report.categories["best-practices"]!.violations.map((v) => v.ruleId);
    expect(bpIds).toContain("mixed-content");
    expect(bpIds).toContain("unsafe-blank-links");
    expect(bpIds).toContain("errors-in-console");
    expect(JSON.stringify(report.categories["best-practices"])).not.toContain("SECRET");

    const seoIds = report.categories.seo!.violations.map((v) => v.ruleId);
    expect(seoIds).toContain("meta-description");
    expect(seoIds).toContain("h1-heading");

    const perfIds = report.categories.performance!.violations.map((v) => v.ruleId);
    expect(perfIds).toContain("dom-size");
    expect(perfIds).toContain("ttfb");
    expect(perfIds).toContain("fcp");
  });
});

describe("runAuditPageTool 集成", () => {
  it("拉取页内事实并融合 builtin console/network 运行时错误计数", async () => {
    const ref = { page: undefined } as unknown as PageRef;
    const page = {
      evaluate: vi.fn(async () => healthyFacts()),
    } as unknown as Page;
    const host: AuditToolHost = {
      payloadSpill: {
        spillPayloadResult: () => undefined,
      } as unknown as AuditToolHost["payloadSpill"],
      builtinWebBrowser: () =>
        ({
          agentDebugSnapshot: async () => ({
            consoleErrors: ["err1"],
            consoleErrorEntries: [{ text: "err1", ts: 1 }],
            netErrors: ["net1", "net2"],
            netErrorEntries: [{ text: "net1", ts: 1 }, { text: "net2", ts: 2 }],
          }),
        }) as unknown as ReturnType<AuditToolHost["builtinWebBrowser"]>,
      builtinTabIdForPage: async () => "tab-1",
    };

    const res = await runAuditPageTool(host, "s1", ref, page, { categories: ["best-practices"] });
    expect(res.isError).toBeUndefined();
    const parsed = JSON.parse((res.content[0] as { text: string }).text);
    const bpViolations = parsed.categories["best-practices"].violations as Array<{ ruleId: string; nodes: string[] }>;
    const errV = bpViolations.find((v) => v.ruleId === "errors-in-console");
    expect(errV?.nodes).toEqual(["consoleErrors=1", "networkErrors=2"]);
    expect(Object.keys(parsed.categories)).toEqual(["best-practices"]);
  });

  it("未转译的 oklch 背景视为 indeterminate 不误报对比度失败；真实采集脚本 numeric viewport max-scale<=1 才阻拦", async () => {
    const contrastReport = evaluateAuditFacts(
      healthyFacts({
        contrastSamples: [
          {
            selector: "p.modern",
            text: "Modern bg",
            color: "rgb(180, 180, 180)",
            backgrounds: ["oklch(0.95 0.02 240)"],
            fontSizePx: 14,
            fontWeight: 400,
          },
        ],
      }),
    );
    expect(contrastReport.categories.contrast?.violations).toHaveLength(0);

    const runWithViewport = async (vpContent: string): Promise<boolean> => {
      const ref = { page: undefined } as unknown as PageRef;
      const stubPage = {
        evaluate: vi.fn(async (script: string) => {
          const fakeDoc = {
            title: "Demo",
            lang: "en",
            documentElement: { lang: "en", getAttribute: (k: string) => (k === "lang" ? "en" : null) },
            body: {},
            querySelector: (sel: string) =>
              sel === 'meta[name="viewport"]' ? { getAttribute: () => vpContent } : null,
            querySelectorAll: () => [],
            createElement: () => ({ getContext: () => null }),
            createTreeWalker: () => ({ nextNode: () => null }),
          };
          const fn = new Function(
            "document",
            "location",
            "performance",
            "NodeFilter",
            `return (${script});`,
          );
          return fn(fakeDoc, { href: "https://a.test/", protocol: "https:", hostname: "a.test" }, { getEntriesByType: () => [] }, { SHOW_TEXT: 4 });
        }),
      } as unknown as Page;
      const host: AuditToolHost = {
        payloadSpill: { spillPayloadResult: () => undefined } as unknown as AuditToolHost["payloadSpill"],
        builtinWebBrowser: () => undefined,
        builtinTabIdForPage: async () => undefined,
      };
      const r = await runAuditPageTool(host, "s1", ref, stubPage, { categories: ["accessibility"] });
      const parsed = JSON.parse((r.content[0] as { text: string }).text) as {
        categories: { accessibility: { violations: Array<{ ruleId: string }> } };
      };
      return parsed.categories.accessibility.violations.some((v) => v.ruleId === "meta-viewport");
    };

    expect(await runWithViewport("width=device-width, maximum-scale=1.5")).toBe(false);
    expect(await runWithViewport("width=device-width, maximum-scale=0.5")).toBe(true);
  });

  it("B-M4/B-M5 大 DOM 事实采集抽样封顶且 count 保留真实总数；半透明遮罩未知祖先不假通过且全不确定评分为 null", async () => {
    // 1) B-M5a: 半透明白覆盖 oklch 祖先仍为 indeterminate；全不确定时 contrast score=null 且无 color-contrast pass
    const halfOverOklch = evaluateAuditFacts(
      healthyFacts({
        contrastSamples: [
          {
            selector: "p.glass",
            text: "Glass",
            color: "rgb(17, 24, 39)",
            backgrounds: ["oklch(0.6 0.15 240)", "rgba(255, 255, 255, 0.5)"],
            fontSizePx: 14,
            fontWeight: 400,
          },
          {
            selector: "div.photo",
            text: "Hero",
            color: "rgb(17, 24, 39)",
            backgrounds: ["rgb(255, 255, 255)"],
            fontSizePx: 14,
            fontWeight: 400,
            hasBgImage: true,
          },
        ],
      }),
      { includePasses: true },
    );
    expect(halfOverOklch.categories.contrast?.score).toBeNull();
    expect(halfOverOklch.categories.contrast?.inconclusive).toBe(true);
    expect(halfOverOklch.categories.contrast?.passedCount).toBe(0);
    expect(halfOverOklch.categories.contrast?.indeterminateCount).toBe(2);
    expect(halfOverOklch.categories.contrast?.passes).toEqual([]);

    // 全不确定单类别审计 overallScore 也应为 null
    const contrastOnly = evaluateAuditFacts(
      healthyFacts({
        contrastSamples: [
          {
            selector: "p.glass",
            text: "Glass",
            color: "rgb(17, 24, 39)",
            backgrounds: ["oklch(0.6 0.15 240)", "rgba(255, 255, 255, 0.5)"],
            fontSizePx: 14,
            fontWeight: 400,
          },
        ],
      }),
      { categories: ["contrast"], includePasses: true },
    );
    expect(contrastOnly.overallScore).toBeNull();

    // 不透明背景盖住 oklch 后恢复确定性计算
    const opaqueOverOklch = evaluateAuditFacts(
      healthyFacts({
        contrastSamples: [
          {
            selector: "p.solid",
            text: "Solid",
            color: "rgb(17, 24, 39)",
            backgrounds: ["oklch(0.6 0.15 240)", "rgb(255, 255, 255)"],
            fontSizePx: 14,
            fontWeight: 400,
          },
        ],
      }),
      { includePasses: true },
    );
    expect(opaqueOverOklch.categories.contrast?.score).toBe(100);
    expect(opaqueOverOklch.categories.contrast?.passes).toContain("color-contrast");

    // 2) B-M4: 大量问题节点在页内只保留前 50 样本，同时 factCounts/count 保留真实 120 条
    const manyImgs = Array.from({ length: 120 }, (_, i) => ({
      tagName: "IMG",
      id: `img-${i}`,
      className: "",
      naturalWidth: 100,
      naturalHeight: 100,
      getBoundingClientRect: () => ({ width: 100, height: 100 }),
      hasAttribute: (k: string) => k !== "alt" && k === "id",
      getAttribute: (k: string) => (k === "id" ? `img-${i}` : null),
    }));
    let capturedFacts: RawPageAuditFacts | undefined;
    const ref = { page: undefined } as unknown as PageRef;
    const bigPage = {
      evaluate: vi.fn(async (script: string) => {
        const fakeDoc = {
          title: "Huge DOM",
          documentElement: {
            getAttribute: (k: string) => (k === "lang" ? "en" : null),
            firstElementChild: null,
            nextElementSibling: null,
          },
          body: {},
          querySelector: () => null,
          querySelectorAll: (sel: string) => (sel === "img" ? manyImgs : []),
          createElement: () => ({ getContext: () => null }),
          createTreeWalker: () => ({ nextNode: () => null }),
        };
        const fn = new Function(
          "document",
          "location",
          "performance",
          "NodeFilter",
          `return (${script});`,
        );
        capturedFacts = fn(fakeDoc, { href: "https://a.test/", protocol: "https:", hostname: "a.test" }, { getEntriesByType: () => [] }, { SHOW_TEXT: 4 }) as RawPageAuditFacts;
        return capturedFacts;
      }),
    } as unknown as Page;
    const host: AuditToolHost = {
      payloadSpill: { spillPayloadResult: () => undefined } as unknown as AuditToolHost["payloadSpill"],
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
    };
    const res = await runAuditPageTool(host, "s1", ref, bigPage, { categories: ["accessibility"], maxNodes: 5 });
    const parsed = JSON.parse((res.content[0] as { text: string }).text) as {
      categories: { accessibility: { violations: Array<{ ruleId: string; count: number; nodes: string[] }> } };
    };
    expect(capturedFacts?.imgsWithoutAlt.length).toBeLessThanOrEqual(50);
    expect(capturedFacts?.factCounts?.imgsWithoutAlt).toBe(120);
    const imgAltViolation = parsed.categories.accessibility.violations.find((v) => v.ruleId === "image-alt")!;
    expect(imgAltViolation.count).toBe(120);
    expect(imgAltViolation.nodes).toHaveLength(5);
  });
});
