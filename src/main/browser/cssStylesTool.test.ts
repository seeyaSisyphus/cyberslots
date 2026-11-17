import { describe, expect, it, vi } from "vitest";
import type { CDPSession, Page } from "playwright-core";

import { runGetCssStylesTool, summarizeCssStylesArgs, validateCssStylesArgs } from "./cssStylesTool";
import { formatCssStylesOutput } from "./cssStylesTool";
import type { PageRef } from "./pageRef";
import { UidRegistry } from "./snapshot";

function makeRef(): PageRef {
  return {
    page: undefined,
    creating: undefined,
    pageUrl: undefined,
    pageTitle: undefined,
    screenshot: undefined,
    screenshotAt: 0,
    origin: "browser",
    ownsPage: true,
    appLabel: undefined,
    appConnId: undefined,
    appPages: new Set(),
    builtinPageMeta: new Map(),
    uidRegistry: new UidRegistry(),
    snapPage: undefined,
    lastSnapshotText: undefined,
    sensitiveUids: new Set(),
  };
}

describe("cssStylesTool — validate & summarize", () => {
  it("参数校验拦截非法 uid / pageSize / pageIdx，放行合法参数", () => {
    expect(validateCssStylesArgs({})).toContain("uid");
    expect(validateCssStylesArgs({ uid: 0 })).toContain("uid");
    expect(validateCssStylesArgs({ uid: 1.5 })).toContain("uid");
    expect(validateCssStylesArgs({ uid: 1, pageSize: 0 })).toContain("pageSize");
    expect(validateCssStylesArgs({ uid: 1, pageSize: 501 })).toContain("pageSize");
    expect(validateCssStylesArgs({ uid: 1, pageIdx: -1 })).toContain("pageIdx");
    expect(validateCssStylesArgs({ uid: 2, pageSize: 50, pageIdx: 1 })).toBeUndefined();
    expect(summarizeCssStylesArgs({ uid: 3, pageIdx: 2 })).toBe("uid=3 page=2");
    expect(summarizeCssStylesArgs({ uid: 3 })).toBe("uid=3");
  });
});

describe("cssStylesTool — cascade formatting & redaction", () => {
  it("级联顺序与 [overloaded]/[invalid]/[disabled]、!important 及嵌套 at-rule 包装正确", () => {
    const headers = new Map([
      [
        "sheet-1",
        {
          styleSheetId: "sheet-1",
          sourceURL: "https://cdn.example.com/app.css?token=secret123#v1",
        },
      ],
    ]);

    const lines = formatCssStylesOutput({
      nodeLabel: "<button#submit.btn.primary>",
      headers,
      matched: {
        inlineStyle: {
          cssProperties: [
            { name: "color", value: "red" },
            { name: "padding", value: "8px", disabled: true },
          ],
        },
        matchedCSSRules: [
          // 最低优先级先来（Blink 顺序），invert 后展示在下方
          {
            matchingSelectors: [0],
            rule: {
              origin: "user-agent",
              selectorList: { selectors: [{ text: "button" }] },
              style: { cssProperties: [{ name: "display", value: "inline-block" }] },
            },
          },
          {
            matchingSelectors: [0],
            rule: {
              styleSheetId: "sheet-1",
              origin: "regular",
              selectorList: {
                selectors: [{ text: ".btn" }, { text: ".unused" }],
                range: { startLine: 9, startColumn: 4 },
              },
              ruleTypes: ["StyleRule", "MediaRule", "LayerRule"],
              nestingSelectors: ["& .inner"],
              media: [{ text: "(min-width: 768px)" }],
              layers: [{ text: "components" }],
              style: {
                cssProperties: [
                  { name: "color", value: "blue" },
                  { name: "background", value: "bogus", parsedOk: false },
                  { name: "font-size", value: "16px", important: true },
                ],
              },
            },
          },
          {
            matchingSelectors: [0],
            rule: {
              styleSheetId: "sheet-1",
              origin: "regular",
              selectorList: { selectors: [{ text: "#submit" }] },
              style: {
                cssProperties: [
                  { name: "color", value: "green", important: true },
                  { name: "font-size", value: "14px" },
                ],
              },
            },
          },
        ],
        inherited: [
          {
            matchedCSSRules: [
              {
                matchingSelectors: [0],
                rule: {
                  origin: "regular",
                  selectorList: { selectors: [{ text: "body" }] },
                  style: {
                    cssProperties: [
                      { name: "color", value: "black" },
                      { name: "margin", value: "0px" }, // 非继承属性应过滤
                      { name: "--theme-fg", value: "#111" },
                    ],
                  },
                },
              },
            ],
          },
        ],
        pseudoElements: [
          {
            pseudoType: "before",
            matches: [
              {
                matchingSelectors: [0],
                rule: {
                  origin: "regular",
                  selectorList: { selectors: [{ text: ".btn::before" }] },
                  style: { cssProperties: [{ name: "content", value: "''" }] },
                },
              },
            ],
          },
        ],
        cssKeyframesRules: [
          {
            animationName: { text: "fade" },
            keyframes: [{ keyText: { text: "from" }, style: { cssProperties: [{ name: "opacity", value: "0" }] } }],
          },
        ],
      },
      computed: [
        { name: "display", value: "inline-block" },
        { name: "color", value: "rgb(0, 128, 0)" },
      ],
    });

    const out = lines.join("\n");
    // inline 的 non-important color 被下方 !important green 覆盖
    expect(out).toContain("color: red; [overloaded]");
    expect(out).toContain("padding: 8px; [disabled]");
    expect(out).toContain("background: bogus; [invalid]");
    // regular .btn 的 color: blue 也被覆盖
    expect(out).toContain("color: blue; [overloaded]");
    // #submit 的 non-important font-size 被 .btn 的 font-size: 16px !important 覆盖
    expect(out).toContain("font-size: 14px; [overloaded]");
    expect(out).toContain("color: green !important;");
    // URL 查询参数脱敏
    expect(out).not.toContain("secret123");
    expect(out).toContain("https://cdn.example.com/app.css");
    // 最外层 @layer -> @media -> nesting
    const layerPos = out.indexOf("@layer components {");
    const mediaPos = out.indexOf("@media (min-width: 768px) {");
    const nestPos = out.indexOf("& .inner {");
    expect(layerPos).toBeGreaterThan(-1);
    expect(mediaPos).toBeGreaterThan(layerPos);
    expect(nestPos).toBeGreaterThan(mediaPos);
    // 继承链仅含可继承与 --* 属性，且 color 被子元素覆盖
    expect(out).toContain("## Inherited Styles");
    expect(out).not.toContain("margin: 0px");
    expect(out).toContain("--theme-fg: #111;");
    expect(out).toContain("color: black; [overloaded]");
    // 伪元素、keyframes、computed summary
    expect(out).toContain("::before");
    expect(out).toContain("@keyframes fade");
    expect(out).toContain("## Computed Styles Summary");
    expect(out).toContain("display: inline-block");
  });

  it("runGetCssStylesTool：pushNodes 首次空值时回落 DOM.getDocument 后重试并分页/overflow spill", async () => {
    const ref = makeRef();
    const uid = ref.uidRegistry.getOrAssign("frame1_42");
    let pushCalls = 0;
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const cdp = {
      on: (ev: string, fn: (p: unknown) => void) => {
        const s = listeners.get(ev) ?? new Set();
        s.add(fn);
        listeners.set(ev, s);
      },
      off: (ev: string, fn: (p: unknown) => void) => {
        listeners.get(ev)?.delete(fn);
      },
      send: vi.fn(async (method: string) => {
        if (method === "CSS.enable") {
          for (const cb of listeners.get("CSS.styleSheetAdded") ?? []) {
            cb({ header: { styleSheetId: "s1", sourceURL: "https://example.com/main.css?k=1" } });
          }
          return {};
        }
        if (method === "DOM.pushNodesByBackendIdsToFrontend") {
          pushCalls++;
          return pushCalls === 1 ? { nodeIds: [0] } : { nodeIds: [99] };
        }
        if (method === "CSS.getMatchedStylesForNode") {
          return {
            inlineStyle: {
              cssProperties: [
                { name: "color", value: "red" },
                { name: "display", value: "block" },
                { name: "margin", value: "4px" },
              ],
            },
          };
        }
        if (method === "CSS.getComputedStyleForNode") {
          return { computedStyle: [{ name: "display", value: "block" }] };
        }
        if (method === "DOM.describeNode") {
          return { node: { localName: "div", attributes: ["id", "hero", "class", "box"] } };
        }
        return {};
      }),
    } as unknown as CDPSession;

    const spillText = vi.fn((t: string) => t);
    const res = await runGetCssStylesTool(
      { cdpSession: async () => cdp, spillText },
      ref,
      {} as Page,
      { uid, pageSize: 3, pageIdx: 0 },
    );

    expect(res.isError).toBeUndefined();
    expect(pushCalls).toBe(2);
    expect(listeners.get("CSS.styleSheetAdded")?.size).toBe(0);
    expect(spillText).toHaveBeenCalledTimes(1);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain("[page 1/");
    expect(text).toContain("next: pageIdx=1");

    const missing = await runGetCssStylesTool(
      { cdpSession: async () => cdp },
      ref,
      {} as Page,
      { uid: 999 },
    );
    expect(missing.isError).toBe(true);
  });
});
