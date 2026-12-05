import { describe, expect, it } from "vitest";

import {
  classifyConsoleEntrySource,
  classifyNetworkInitiator,
  classifySourceUrl,
  matchesSourceFilter,
  summarizeSourceKinds,
} from "./consoleSourceKind";

describe("consoleSourceKind (B-17)", () => {
  it("classifySourceUrl 准确区分 eval / page（保留端口号）/ extension / browser / unknown", () => {
    expect(classifySourceUrl("cyberslots-eval.js:12:3")).toBe("eval");
    expect(classifySourceUrl("cyberslots-init.js:1:1")).toBe("eval");
    expect(classifySourceUrl("pptr:evaluateHandle")).toBe("eval");
    expect(classifySourceUrl("<anonymous>:5:10")).toBe("eval");
    expect(classifySourceUrl("VM42:1:5")).toBe("eval");
    expect(classifySourceUrl("eval")).toBe("eval");

    expect(classifySourceUrl("https://localhost:5173/src/App.tsx:42:9")).toBe("page");
    expect(classifySourceUrl("http://127.0.0.1:8080/assets/index.js:1:100")).toBe("page");
    expect(classifySourceUrl("file:///tmp/app/index.html:1:1")).toBe("page");
    expect(classifySourceUrl("pageerror")).toBe("page");

    expect(classifySourceUrl("chrome-extension://abcdefghijklmnop/content.js:10:2")).toBe("extension");
    expect(classifySourceUrl("moz-extension://1234/bg.js:1:1")).toBe("extension");
    expect(classifySourceUrl("devtools://devtools/bundled/inspector.js:3:4")).toBe("extension");

    expect(classifySourceUrl("chrome://settings/help")).toBe("browser");
    expect(classifySourceUrl("about:blank")).toBe("browser");
    expect(classifySourceUrl("electron://shell/init.js")).toBe("browser");
    expect(classifySourceUrl("browser")).toBe("browser");

    expect(classifySourceUrl(undefined)).toBe("unknown");
    expect(classifySourceUrl("   ")).toBe("unknown");
  });

  it("classifyConsoleEntrySource 优先 mappedSource，其次 source，最后兜底文本堆栈摘要", () => {
    expect(
      classifyConsoleEntrySource({
        mappedSource: "https://localhost:5173/src/main.ts:10:2",
        source: "chrome-extension://ext/bundle.js:1:1",
      }),
    ).toBe("page");
    expect(
      classifyConsoleEntrySource({
        source: "cyberslots-eval.js:2:1",
      }),
    ).toBe("eval");
    expect(
      classifyConsoleEntrySource({
        text: "Error: boom\n  at <anonymous>:1:1",
      }),
    ).toBe("eval");
    expect(
      classifyConsoleEntrySource({
        text: "injected from chrome-extension://aaa/inject.js:1:1",
      }),
    ).toBe("extension");
    expect(classifyConsoleEntrySource({ text: "plain log" })).toBe("unknown");
  });

  it("classifyNetworkInitiator、summarizeSourceKinds 与 matchesSourceFilter", () => {
    expect(
      classifyNetworkInitiator({ type: "script", url: "chrome-extension://ext123/bg.js" }),
    ).toEqual({ initiatorType: "script", initiatorSourceKind: "extension" });
    expect(
      classifyNetworkInitiator({ type: "parser" }),
    ).toEqual({ initiatorType: "parser", initiatorSourceKind: "page" });
    expect(
      classifyNetworkInitiator({ type: "script", stackTopUrl: "cyberslots-eval.js:4:1" }),
    ).toEqual({ initiatorType: "script", initiatorSourceKind: "eval" });
    expect(classifyNetworkInitiator(undefined)).toEqual({
      initiatorType: "other",
      initiatorSourceKind: "unknown",
    });

    expect(summarizeSourceKinds(["page", "eval", "page", "extension"])).toEqual({
      page: 2,
      eval: 1,
      extension: 1,
    });
    expect(matchesSourceFilter("eval", undefined)).toBe(true);
    expect(matchesSourceFilter("eval", "all")).toBe(true);
    expect(matchesSourceFilter("eval", "eval")).toBe(true);
    expect(matchesSourceFilter("page", "eval")).toBe(false);
  });
});
